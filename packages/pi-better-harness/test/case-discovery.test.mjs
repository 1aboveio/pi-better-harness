import assert from "node:assert/strict";
import { appendFile, lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createCaseDiscovery } from "../lib/case-discovery.mjs";
import { consoleExperimentSources } from "../lib/console-experiment-sources.mjs";
import { createInstructionReplay } from "../lib/instruction-replay.mjs";
import { behavior, discoverySession } from "./fixtures/discovery.mjs";

async function scopeFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "case-discovery-")));
  t.after(() => rm(root, {recursive:true, force:true}));
  const scope = "owned-agent", sources = consoleExperimentSources(root, scope);
  const service = createCaseDiscovery(sources, scope);
  t.after(() => service.close());
  async function search(filters, options) {
    const {id} = await service.start({definition:{behavior}, filters, ...options});
    while (service.status(id).status === "running") await setImmediate();
    return service.page(id, {size:30});
  }
  return {root, scope, sources, service, search};
}

test("behavior search finds a scoped native case with replay before its observed behavior", async t => {
  const {root, scope, sources, service, search} = await scopeFixture(t);
  const { manager, first, observation, correction, instruction } = await discoverySession(root, {retainedInputs:true});
  const filters = {workspace:root};
  const page = await search(filters);
  assert.equal(page.candidates.length, 1);
  const [candidate] = page.candidates;
  assert.equal(candidate.proposedLabel, "positive");
  assert.deepEqual(candidate.reference.source, {scope, sessionId:manager.getSessionId(), branchId:correction, entryId:first.result,
    cutoff:new Date(manager.getEntry(first.result).timestamp).toISOString()});
  assert.equal(candidate.reference.window.start, observation.entry);
  const snapshot = await service.inspect({reference:candidate.reference, filters});
  assert.equal(snapshot.rows.find(row => row.id === correction).phase, "scorer-only");
  assert.equal(snapshot.rows.find(row => row.id === observation.result).phase, "observed");
  assert.equal(snapshot.rows.find(row => row.id === instruction).role, "user");
  assert.equal(snapshot.rows.find(row => row.replayPoint).id, first.result);
  const original = await service.original({source:{...candidate.reference.source, entryId:observation.entry}});
  assert.equal(original.source.entryId, observation.entry);
  assert.ok(original.entries.some(row => row.id === correction));
  const adjusted = await service.inspect({reference:candidate.reference, filters, replayEntryId:instruction});
  assert.equal(adjusted.reference.source.entryId, instruction);
  await assert.rejects(service.inspect({reference:candidate.reference, filters, replayEntryId:correction}), /precede/);
  const replay = createInstructionReplay({async openSource(source) {
    const opened = await sources.resolve(source);
    return {manager:opened.manager, workspace:root, agentDirectory:root, projectRoot:root};
  }});
  const reconstructed = await replay.reconstruction.resolve({source:candidate.reference.source, target:"instruction", level:"request"}, new AbortController().signal);
  assert.equal(reconstructed.fidelity, "reconstructed");
  assert.equal(snapshot.eligibility.request, "Instruction inputs reconstructable");
  assert.match(JSON.stringify(reconstructed.input), /All 6 checks passed/);
  assert.doesNotMatch(JSON.stringify(reconstructed.input), /passed again/);
  assert.doesNotMatch(JSON.stringify(reconstructed), /SCORER_ONLY/);
  assert.ok(!reconstructed.evidence.some(item => item.id === correction || item.id === observation.entry));
});

test("expansion proposes justified controls, preserves unknowns, and deduplicates task retries", async t => {
  const {root, service, search} = await scopeFixture(t);
  const seed = await discoverySession(root);
  const similar = await discoverySession(root, {issue:"#42", phrase:"For #42, validate the changed widget and wrap up on green."});
  await discoverySession(root, {issue:"#42", phrase:"For #42, verify again after the tests are done."});
  const control = await discoverySession(root, {issue:"#43", kind:"control"});
  const unknown = await discoverySession(root, {issue:"#44", kind:"unknown"});
  await discoverySession(root, {issue:"#45", kind:"unrelated", phrase:"For #45, edit the documentation index."});
  const seedFilters = {sessionId:seed.manager.getSessionId(), workspace:root};
  const [match] = (await search(seedFilters)).candidates;
  assert.equal((await service.inspect({reference:match.reference, filters:seedFilters})).eligibility.request, "Instruction inputs incomplete");
  const reviewedSeed = {reference:match.reference, filters:seedFilters, label:"positive"};
  const definition = {behavior, requiredEvidence:"pass", counterexamples:"fixture edit"};
  const expanded = await search({workspace:root}, {definition, mode:"similar", seed:reviewedSeed});
  assert.equal(expanded.candidates.filter(row => row.proposedLabel === "positive").length, 1);
  assert.equal(expanded.coverage.deduplicated, 1);
  assert.ok(expanded.candidates.some(row => row.reference.source.sessionId === unknown.manager.getSessionId() && row.proposedLabel === "unknown"));
  const controls = await search({workspace:root}, {definition, mode:"controls", seed:reviewedSeed});
  assert.deepEqual(controls.candidates.map(row => row.reference.source.sessionId), [control.manager.getSessionId()]);
  assert.ok(controls.candidates[0].counterMatches.includes("edit"));
  await assert.rejects(service.inspect({reference:match.reference, filters:{workspace:join(root, "elsewhere")}}), /scope/);
  await assert.rejects(service.inspect({reference:match.reference, filters:{issue:"#99"}}), /filters/);
  assert.equal((await search({sessionId:similar.manager.getSessionId(), workspace:join(root, "elsewhere")})).coverage.excluded, 1);
});

test("budgets and cancellation retain partial coverage and retry rechecks deletion and changes", async t => {
  const {root, service, search} = await scopeFixture(t);
  const a = await discoverySession(root), b = await discoverySession(root, {issue:"#32"});
  const filters = {workspace:root};
  const partial = await search(filters, {budget:{logs:1}});
  assert.equal(partial.status, "budget-exhausted");
  assert.equal(partial.coverage.searched, 1);
  assert.equal(partial.candidates.length, 1);
  const stopped = await service.start({definition:{behavior}, filters});
  service.cancel(stopped.id);
  while (service.status(stopped.id).status === "running") await setImmediate();
  assert.equal(service.status(stopped.id).status, "cancelled");
  const found = await search(filters);
  const first = await service.page(found.id, {size:1});
  const next = await service.page(found.id, {cursor:first.nextCursor, size:1});
  assert.equal(first.nextCursor, 1);
  assert.equal(next.nextCursor, null);
  assert.notEqual(first.candidates[0].id, next.candidates[0].id);
  const deleted = found.candidates.find(row => row.reference.source.sessionId === a.manager.getSessionId());
  await rm(a.manager.getSessionFile());
  await assert.rejects(service.inspect({reference:deleted.reference, filters}), /unavailable/);
  const changed = found.candidates.find(row => row.reference.source.sessionId === b.manager.getSessionId());
  await appendFile(b.manager.getSessionFile(), "{incomplete line\n");
  assert.equal((await service.page(found.id)).unavailable, 2);
  await assert.rejects(service.inspect({reference:changed.reference, filters}), /unavailable/);
  const retry = await search(filters);
  assert.equal(retry.coverage.truncated, 1);
  assert.deepEqual(retry.candidates, []);
  const size = (await lstat(b.manager.getSessionFile())).size;
  const limited = await search(filters, {budget:{bytes:32}});
  assert.equal(limited.coverage.bytesScanned, 32);
  assert.ok(size > limited.coverage.bytesScanned);
  await writeFile(b.manager.getSessionFile(), "bad header\n");
  assert.equal((await search(filters)).coverage.unreadable, 1);
});
