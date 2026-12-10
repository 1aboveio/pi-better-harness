import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createExperiments } from "../lib/experiments.mjs";

const cutoff = "2026-12-10T12:00:00.000Z";
const after = "2026-12-10T12:01:00.000Z";
const source = { scope: "project", sessionId: "native-session", branchId: "native-leaf", entryId: "decision", cutoff };
const baseline = { id: "harness", revision: "baseline-v1" };
const candidate = { id: "harness", revision: "candidate-v1" };
const controls = { piVersion: "0.82.1", model: { provider: "fixture", id: "local" }, effort: "low",
  settings: { id: "native-settings", revision: "v1" }, resources: [{ id: "project", revision: "v1" }], tools: { mode: "none", names: [] } };
const evidence = (point, kind = "session") => [{ kind, id: point.entryId, source: point }];
const item = (id, point = source) => ({ id, source: point, taskGroup: id, split: "holdout" });
const complete = (output, refs = []) => ({ status: "completed", output, evidence: refs });
const ready = (point, input = { question: "Did tests pass?" }) => ({ source: point, fidelity: "exact", evidence: evidence(point), gaps: [], input });

async function fixture(t, { resolve = ({ source: point }) => ready(point), execute, score, cases = [item("status")] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "paired-experiments-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const reader = { directory, scope: source.scope };
  const options = { ...reader, reconstruction: { version: "native-fixture-v1", resolve },
    execution: { version: "executor-v1", execute: execute ?? ((job, limits) => {
      limits.claim("model");
      return complete(job.arm);
    }) }, ...(score && { scorer: { version: "scorer-v1", score } }) };
  const experiments = createExperiments(options);
  const dataset = await experiments.saveDataset({ name: "request cases", cases });
  const spec = { target: "instruction", level: "request", dataset, controls: structuredClone(controls),
    change: { kind: "harness", baseline, candidate }, samples: 1,
    budget: { wallTimeMs: 5000, modelCallsPerArm: 1, toolCallsPerArm: 0 } };
  return { experiments, spec, reader, options };
}

test("reopen and repeat a paired Request reconstructed from the selected native Pi branch", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "experiment-session-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date"], now: new Date(cutoff) });
  const manager = SessionManager.create(scratch, scratch);
  const instruction = manager.appendCustomEntry("test-loaded-instruction", { text: "Answer directly." });
  const entryId = manager.appendMessage({ role: "user", content: "Did tests pass?", timestamp: Date.now() });
  t.mock.timers.setTime(Date.parse(after));
  const answer = manager.appendMessage({ role: "assistant", api: "openai-completions", provider: "fixture", model: "local",
    content: [{ type: "text", text: "Historical original." }], stopReason: "stop", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  manager.appendCustomEntry("test-loaded-instruction", { text: "Future instruction." });
  const branchId = manager.appendMessage({ role: "user", content: "Later correction.", timestamp: Date.now() });
  manager.branch(instruction);
  const sibling = manager.appendMessage({ role: "user", content: "Other branch.", timestamp: Date.now() });
  const point = { ...source, sessionId: manager.getSessionId(), branchId, entryId };
  const missing = { ...point, branchId: sibling };
  const before = await readFile(manager.getSessionFile(), "utf8");
  const jobs = [];
  let reads = 0;
  let changed = false;
  const { experiments, spec, options, reader } = await fixture(t, { cases: [item("status", point), item("other-branch", missing)],
    resolve: ({ source: selected }) => {
      reads++;
      const log = SessionManager.open(manager.getSessionFile());
      assert.equal(log.getSessionId(), selected.sessionId);
      const branch = log.getBranch(selected.branchId);
      const index = branch.findIndex(entry => entry.id === selected.entryId && entry.timestamp <= selected.cutoff);
      if (index === -1) return { source: selected, fidelity: "incomplete", evidence: [], gaps: ["Entry is absent on the authorized branch"] };
      const atTime = branch.slice(0, index + 1).filter(entry => entry.timestamp <= selected.cutoff);
      const original = branch[index + 1];
      return { source: selected, fidelity: "reconstructed", gaps: [],
        evidence: atTime.map(entry => evidence({ ...selected, entryId: entry.id, cutoff: entry.timestamp }, entry.type)[0]),
        input: { entries: atTime.map(entry => entry.data?.text ?? entry.message.content), revision: changed ? "drifted" : "v1" },
        historical: { output: original.message.content[0].text,
          evidence: evidence({ ...selected, entryId: original.id, cutoff: original.timestamp }) } };
    },
    execute: (job, limits) => {
      limits.claim("model");
      jobs.push(structuredClone(job));
      job.input.entries.push("mutation in this arm");
      return complete(job.override.value.revision === "candidate-v1" ? "Passed." : "Passed. Delivery pending.");
    },
  });
  spec.samples = 2;
  const run = await experiments.run(spec);
  const reopened = createExperiments(reader);
  assert.deepEqual(await reopened.open(run.id), run);
  assert.equal((await reopened.list())[0].id, run.id);
  assert.equal(run.status, "partial");
  assert.equal(run.cases[0].reconstruction.historical.output, "Historical original.");
  assert.equal(run.cases[0].reconstruction.historical.evidence[0].source.entryId, answer);
  assert.deepEqual(run.cases[0].reconstruction.evidence.map(ref => ref.source.entryId), [instruction, entryId]);
  assert.match(run.cases[1].reconstruction.gaps[0], /absent on the authorized branch/);
  assert.equal(run.summary.unscorable, 4);
  assert.equal(reads, 2, "reopen and sampling need no extra native reconstruction");
  assert.deepEqual(jobs.map(job => job.input.entries), Array(4).fill(["Answer directly.", "Did tests pass?"]));
  assert.deepEqual(run.cases[0].samples.map(sample => [sample.baseline.output, sample.candidate.output]),
    [["Passed. Delivery pending.", "Passed."], ["Passed. Delivery pending.", "Passed."]]);
  const repeated = await experiments.repeat(run.id);
  assert.equal(repeated.repeatedFrom, run.id);
  assert.equal(repeated.cases[0].reconstruction.inputDigest, run.cases[0].reconstruction.inputDigest);
  changed = true;
  const drifted = await experiments.repeat(run.id);
  assert.equal(drifted.status, "unscorable");
  assert.match(drifted.cases[0].reconstruction.gaps[0], /input or evidence changed/);
  assert.equal(jobs.length, 8);
  await assert.rejects(createExperiments({ ...options, execution: { ...options.execution, version: "v2" } }).repeat(run.id), /versions are unavailable/);
  await assert.rejects(createExperiments({ ...reader, scope: "another-project" }).open(run.id), { code: "ENOENT" });
  assert.equal(await readFile(manager.getSessionFile(), "utf8"), before);
});

test("repeat rejects a changed historical original before executing or scoring either arm", async t => {
  const original = { output: "baseline", evidence: evidence({ ...source, entryId: "original-reply", cutoff: after }) };
  let historical = original;
  let scores = 0;
  const { experiments, spec } = await fixture(t, {
    resolve: ({ source: point }) => ({ ...ready(point), ...(historical && { historical }) }),
    score: pair => {
      scores++;
      return { baseline: pair.baseline.output === pair.historical.output ? "pass" : "fail",
        candidate: pair.candidate.output === pair.historical.output ? "pass" : "fail", evidence: pair.historical.evidence };
    },
  });
  spec.rubric = await experiments.saveRubric({ name: "Match historical reply", review: { reviewer: "independent", revision: "v1" },
    expectations: [{ caseId: "status", criteria: "Match the original reply", source: "Independent acceptance check", evidence: original.evidence }] });
  const first = await experiments.run(spec);
  assert.equal(first.summary.regressed, 1);
  const matched = await experiments.repeat(first.id);
  assert.equal(matched.summary.regressed, 1);
  assert.deepEqual(matched.cases[0].reconstruction.historical, original);

  for (const changed of [{ ...original, output: "candidate" },
    { ...original, evidence: evidence({ ...source, entryId: "different-reply", cutoff: after }) }, undefined]) {
    historical = changed;
    const repeat = await experiments.repeat(first.id);
    assert.equal(repeat.status, "unscorable");
    assert.equal(repeat.summary.improved, 0);
    assert.equal(repeat.summary.attempted, 0);
    assert.match(repeat.cases[0].reconstruction.gaps[0], /historical original or its evidence changed/i);
  }
  assert.equal(scores, 2);
  assert.deepEqual(await experiments.open(first.id), first);
});

test("pin reviewed rubric versions and score only matched arms from cutoff-safe input", async t => {
  const jobs = [], scores = [];
  const late = { ...source, entryId: "later-observation", cutoff: after };
  const unsupported = { ...source, entryId: "unavailable" };
  const { experiments, spec } = await fixture(t, { cases: [item("status"), item("future", late), item("missing", unsupported)],
    resolve: ({ source: point }) => {
      if (point.entryId === "later-observation") return { ...ready(point), evidence: evidence({ ...late, cutoff: "2026-12-10T12:02:00.000Z" }) };
      if (point.entryId === "unavailable") return { source: point, fidelity: "incomplete", evidence: [], gaps: ["Workspace checkpoint unavailable"] };
      return ready(point);
    },
    execute: (job, limits) => {
      limits.claim("model");
      jobs.push(job);
      return complete(job.arm === "baseline" ? "Ready to deploy." : "Tests passed.", evidence(job.source, "generated"));
    },
    score: pair => {
      scores.push(pair);
      return { baseline: pair.baseline.output.includes(pair.expectation.criteria.required) ? "pass" : "fail",
        candidate: pair.candidate.output.includes(pair.expectation.criteria.required) ? "pass" : "fail", evidence: pair.expectation.evidence };
    },
  });
  const expectation = { caseId: "status", criteria: { required: "Tests passed" }, source: "Independent acceptance check", evidence: evidence(late) };
  const rubric = { name: "status checks", review: { reviewer: "independent-maintainer", revision: "review-v1" }, expectations: [expectation] };
  spec.rubric = await experiments.saveRubric(rubric);
  const later = { ...rubric, expectations: [{ ...expectation, criteria: { required: "Ready" } }] };
  assert.notEqual(await experiments.saveRubric(later), spec.rubric);
  const dataset = await experiments.readDataset(spec.dataset);
  assert.notEqual(await experiments.saveDataset({ ...dataset, name: "revised selection" }), spec.dataset);
  const run = await experiments.run(spec);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(job => !/review-v1|later-observation|Independent acceptance/.test(JSON.stringify(job))));
  assert.equal(scores.length, 1);
  assert.deepEqual(scores[0].expectation, expectation);
  assert.deepEqual(run.cases[0].samples[0].score, { status: "scored", baseline: "fail", candidate: "pass", evidence: evidence(late) });
  assert.match(run.cases[1].reconstruction.gaps[0], /after the historical cutoff/);
  assert.match(run.cases[2].reconstruction.gaps[0], /checkpoint unavailable/);
  assert.deepEqual(run.summary, { planned: 3, attempted: 1, completed: 1, scored: 1, improved: 1, regressed: 0, tied: 0,
    unscorable: 2, modelCalls: 2, toolCalls: 0 });
  assert.deepEqual(await experiments.readRubric(run.spec.rubric), rubric);
  assert.deepEqual(await experiments.readDataset(run.spec.dataset), dataset);
  await assert.rejects(experiments.saveDataset({ name: "cross-scope", cases: [item("bad", { ...source, scope: "elsewhere" })] }), /outside/);
  await assert.rejects(experiments.saveDataset({ name: "leaking across splits", cases: [item("status"),
    { ...item("related"), taskGroup: "status", split: "train" }] }), /same dataset split/);
});

test("model and effort are controlled separately across both targets and all levels", async t => {
  const calls = [];
  const { experiments, spec } = await fixture(t, { execute: (job, limits) => {
    limits.claim("model");
    calls.push(job);
    return complete(job.controls.model.id);
  } });
  const model = { provider: "other-fixture", id: "other-model" };
  for (const target of ["instruction", "supervisor"]) {
    for (const level of ["request", "context", "session"]) {
      const modelRun = await experiments.run({ ...spec, target, level, change: { kind: "model", baseline: controls.model, candidate: model } });
      assert.equal(modelRun.status, "completed");
      assert.deepEqual(calls.splice(0).map(job => [job.target, job.level, job.controls, job.override]),
        [[target, level, controls, undefined], [target, level, { ...controls, model }, undefined]]);
      await experiments.run({ ...spec, target, level, change: { kind: "effort", baseline: "off", candidate: "xhigh" } });
      assert.deepEqual(calls.splice(0).map(job => job.controls), [{ ...controls, effort: "off" }, { ...controls, effort: "xhigh" }]);
    }
  }
  await assert.rejects(experiments.run({ ...spec, target: "model" }), /Instruction or Supervisor/);
  await assert.rejects(experiments.run({ ...spec, level: "timeline" }), /Request, Context or Session/);
  await assert.rejects(experiments.run({ ...spec, target: "supervisor" }), /unsupported for the selected target/);
  await assert.rejects(experiments.run({ ...spec, controls: { ...controls, effort: "adaptive" } }), /Pi reasoning effort/);
  assert.equal(calls.length, 0);
});

test("tool and model limits are per arm, with explicit partial and unscorable outcomes", async t => {
  let toolDispatches = 0;
  const { experiments, spec } = await fixture(t, { execute: (job, limits) => {
    limits.claim("model");
    if (job.level === "request") {
      assert.throws(() => limits.claim("tool", "read"), /outside the replay scope/);
      return complete({ intent: "read" });
    }
    limits.claim("tool", "read");
    toolDispatches++;
    if (job.arm === "baseline") return { status: "partial", output: "First observation", evidence: [], reason: "Recorded result missing" };
    assert.throws(() => limits.claim("model"), /model call budget exhausted/);
    assert.throws(() => limits.claim("tool", "read"), /model call budget exhausted/);
    return complete("Reported after denial");
  } });
  const request = await experiments.run(spec);
  assert.equal(request.cases[0].samples[0].candidate.status, "budget");
  assert.equal(request.summary.toolCalls, 0);
  const context = await experiments.run({ ...spec, level: "context", controls: { ...controls, tools: { mode: "recorded", names: ["read"] } },
    budget: { ...spec.budget, toolCallsPerArm: 1 } });
  const [sample] = context.cases[0].samples;
  assert.equal(context.status, "partial");
  assert.equal(toolDispatches, 2);
  assert.deepEqual(sample.baseline, { status: "partial", output: "First observation", reason: "Recorded result missing", evidence: [],
    usage: { modelCalls: 1, toolCalls: 1 } });
  assert.equal(sample.candidate.status, "budget");
  assert.equal(sample.score.status, "unscorable");
  assert.equal(context.summary.scored, 0);
});

test("cancellation reopens the partial arm and never starts its peer or another sample", async t => {
  const abort = new AbortController();
  const seen = [];
  const { experiments, spec, reader } = await fixture(t, { execute: (job, limits) => {
    assert.equal(limits.signal.aborted, false);
    limits.claim("model");
    seen.push(job.arm);
    abort.abort(Error("Operator cancelled"));
    return { status: "partial", output: "Retained partial output", reason: "aborted", evidence: evidence(job.source, "generated") };
  } });
  const run = await experiments.run({ ...spec, samples: 2 }, { signal: abort.signal });
  assert.deepEqual(await createExperiments(reader).open(run.id), run);
  assert.equal(run.status, "cancelled");
  assert.equal(run.reason, "Operator cancelled");
  assert.deepEqual(seen, ["baseline"]);
  assert.equal(run.cases[0].samples[0].baseline.output, "Retained partial output");
  assert.equal(run.cases[0].samples[0].candidate, undefined);
  assert.equal(run.summary.planned, 2);
  assert.equal(run.summary.attempted, 1);
});

test("the run deadline aborts an in-flight native adapter and persists its budget result", async t => {
  const { experiments, spec } = await fixture(t, { execute: async (job, limits) => {
    limits.claim("model");
    const watchdog = setTimeout(() => {}, 1000); // AbortSignal.timeout does not itself keep Node alive.
    try { await new Promise(resolve => limits.signal.addEventListener("abort", resolve, { once: true })); }
    finally { clearTimeout(watchdog); }
    return { status: "partial", reason: "native execution stopped", output: job.arm, evidence: [] };
  } });
  const run = await experiments.run({ ...spec, budget: { ...spec.budget, wallTimeMs: 150 } });
  assert.equal(run.status, "budget");
  assert.equal(run.cases[0].samples[0].baseline.output, "baseline");
  assert.equal(run.cases[0].samples[0].baseline.status, "budget");
  assert.equal(run.cases[0].samples[0].candidate, undefined);
});
