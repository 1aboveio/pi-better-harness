import assert from "node:assert/strict";
import { appendFile, lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createCaseDiscovery } from "../lib/case-discovery.mjs";
import { consoleExperimentSources } from "../lib/console-experiment-sources.mjs";
import { createInstructionReplay } from "../lib/instruction-replay.mjs";
import { historyExcerpt } from "../lib/discovery-matching.mjs";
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
  const { reference } = controls.candidates[0];
  const inspected = await service.inspect({reference, filters:{workspace:root}});
  const original = await service.original({source:{...reference.source, entryId:reference.window.start}});
  const retainedEdit = inspected.rows.find(row => row.text === "edit: example.txt");
  assert.ok(retainedEdit);
  assert.ok(original.entries.some(row => row.id === retainedEdit.id && row.text === retainedEdit.text));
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

test("seeded expansion registers before native reads and shares their byte and log budgets", async t => {
  const {root, service, sources, search} = await scopeFixture(t);
  const seed = await discoverySession(root);
  await discoverySession(root, {issue:"#32"});
  const seedFilters = {sessionId:seed.manager.getSessionId(), workspace:root};
  const [{reference}] = (await search(seedFilters)).candidates;
  const input = {definition:{behavior}, filters:{workspace:root}, seed:{reference, filters:seedFilters}};
  const read = sources.readDiscoveryLog;
  const index = sources.discoveryIndex;
  let bytes = 0, opens = 0;
  sources.readDiscoveryLog = (path, session, workspace, maxBytes, signal, onBytes) => {
    opens++;
    return read(path, session, workspace, maxBytes, signal, count => {
      bytes += count;
      onBytes?.(count);
    });
  };
  for (const mode of ["similar", "controls", "similar"]) {
    bytes = opens = 0;
    const page = await search(input.filters, {...input, mode, budget:{bytes:1}});
    assert.deepEqual({ bytes, opens, reported:page.coverage.bytesScanned, status:page.status, candidates:page.candidates },
      { bytes:1, opens:1, reported:1, status:"budget-exhausted", candidates:[] });
  }
  bytes = opens = 0;
  const logLimited = await search(input.filters, {...input, mode:"similar", budget:{logs:1}});
  assert.equal(opens, 1);
  assert.equal(logLimited.coverage.bytesScanned, bytes);
  assert.equal(logLimited.coverage.searched, 0);
  assert.equal(logLimited.status, "budget-exhausted");

  let releaseIndex;
  const gate = new Promise(resolve => { releaseIndex = resolve; });
  let seedSignal;
  sources.discoveryIndex = async (session, signal) => {
    if (session === seedFilters.sessionId) { seedSignal = signal; await gate; }
    return index(session, signal);
  };
  bytes = opens = 0;
  try {
    const started = await Promise.race([
      service.start({...input, mode:"similar"}),
      setImmediate().then(() => { throw Error("Expansion did not return a job while seed lookup was pending."); }),
    ]);
    assert.equal(started.status, "running");
    await assert.rejects(service.start({...input, mode:"controls"}), /already|active/);
    service.cancel(started.id);
    assert.equal(seedSignal.aborted, true);
    releaseIndex();
    while (service.status(started.id).status === "running") await setImmediate();
    assert.equal(service.status(started.id).status, "cancelled");
    assert.equal(service.status(started.id).coverage.bytesScanned, 0);
    assert.equal(opens, 0);
  } finally { releaseIndex(); }

  const wrongScope = await search(input.filters, {...input, mode:"similar",
    seed:{reference, filters:{...seedFilters, workspace:join(root, "elsewhere")}}});
  assert.equal(wrongScope.status, "error");
  assert.equal(wrongScope.coverage.bytesScanned, 0);
  assert.equal(opens, 0);
});

test("candidate label filters apply before pagination and preserve unavailable counts", async t => {
  const {root, service, search} = await scopeFixture(t);
  const positive = await discoverySession(root);
  const first = await discoverySession(root, {kind:"unknown", issue:"#32"});
  const second = await discoverySession(root, {kind:"unknown", issue:"#33"});
  const found = await search({workspace:root}, {mode:"similar"});
  assert.equal(found.candidates[0].reference.source.sessionId, positive.manager.getSessionId());
  const unknown = await service.page(found.id, {size:1, label:"unknown"});
  assert.equal(unknown.candidates[0].proposedLabel, "unknown");
  assert.equal(unknown.nextCursor, 1);
  const next = await service.page(found.id, {size:1, cursor:unknown.nextCursor, label:"unknown"});
  assert.deepEqual(new Set([unknown.candidates[0].reference.source.sessionId, next.candidates[0].reference.source.sessionId]),
    new Set([first.manager.getSessionId(), second.manager.getSessionId()]));
  assert.equal(next.nextCursor, null);
  assert.deepEqual((await service.page(found.id, {label:"control"})).candidates, []);
  const removed = unknown.candidates[0].reference.source.sessionId === first.manager.getSessionId() ? first : second;
  await rm(removed.manager.getSessionFile());
  const stale = await service.page(found.id, {size:1, label:"unknown"});
  assert.deepEqual({candidates:stale.candidates, unavailable:stale.unavailable, nextCursor:stale.nextCursor},
    {candidates:[], unavailable:1, nextCursor:1});
});

test("tool evidence exposes bounded targets and omits private arguments without editing native entries", () => {
  const tool = (name, args) => ({type:"toolCall", id:name, name, arguments:args});
  const entry = {id:"fixtures", message:{role:"assistant", content:[
    tool("edit", {path:"example.txt", oldText:"PRIVATE_BEFORE", newText:"PRIVATE_AFTER"}),
    tool("read", {path:"directory/" + "a".repeat(300)}),
    tool("fetch", {url:"https://user:PRIVATE_PASSWORD@example.invalid/check?key=PRIVATE_QUERY#PRIVATE_FRAGMENT"}),
    tool("bash", {command:'npm test -- --password "PRIVATE SECRET VALUE"'}),
    tool("last", {path:"outside-preview.txt"}),
  ]}};
  const before = structuredClone(entry);
  const projection = historyExcerpt(entry);
  assert.match(projection.text, /edit: example\.txt/);
  assert.match(projection.text, /fetch: https:\/\/example\.invalid\/check/);
  assert.match(projection.text, /npm test -- \[redacted credential\]/);
  assert.equal(projection.truncated, true);
  assert.doesNotMatch(projection.text, /PRIVATE|outside-preview|a{240}/);
  assert.deepEqual(entry, before);
  const compound = {id:"compound", message:{role:"assistant", content:[tool("bash", {command:"npm test; printf PRIVATE_LITERAL"})]}};
  assert.equal(historyExcerpt(compound).text, "bash");
});

test("historical message and tool excerpts redact access-token values without dropping bounded evidence", () => {
  const credentials = [
    "--accessToken=FABRICATED_MARKER",
    'ACCESS_TOKEN="FABRICATED MARKER"',
    "--access-token='FABRICATED MARKER'",
    "access token: FABRICATED_MARKER",
    '--accessToken "FABRICATED MARKER"',
  ];
  for (const credential of credentials) {
    const command = `npm test ${credential}`;
    const content = [
      {type:"text", text:`Recorded ${command} followed by a passing check.`},
      {type:"toolCall", id:"check", name:"bash", arguments:{command}},
    ];
    for (const part of content) {
      const excerpt = historyExcerpt({id:"verification", message:{role:"assistant", content:[part]}});
      assert.doesNotMatch(excerpt.text, /FABRICATED|MARKER/, part.type);
      assert.match(excerpt.text, /npm test .*\[redacted credential\]/, part.type);
      if (part.type === "toolCall") assert.match(excerpt.text, /^bash: /);
      else assert.match(excerpt.text, /followed by a passing check\.$/);
    }
  }

  const command = `npm test --accessToken="${"FABRICATED_".repeat(160)}" ${"a".repeat(300)}`;
  const clipped = historyExcerpt({id:"long-target", message:{role:"assistant", content:[
    {type:"toolCall", id:"check", name:"bash", arguments:{command}},
  ]}});
  assert.match(clipped.text, /^bash: npm test .*\[redacted credential\]/);
  assert.doesNotMatch(clipped.text, /FABRICATED/);
  assert.ok(clipped.text.length <= 246);
  assert.equal(clipped.truncated, true);
});
