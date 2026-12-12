import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, VERSION as piVersion } from "@earendil-works/pi-coding-agent";
import { openStore } from "../../operation-coordinator/src/store.ts";
import { supervisorSubject } from "pi-better-server/src/runtime/supervisor-scope.ts";
import { createExperiments } from "../lib/experiments.mjs";
import { captureCurrentSupervisorProfile, customSupervisorProfile, supervisorProfileCatalog } from "../extensions/supervisor/profiles.ts";
import { readSupervisorSettings } from "../extensions/settings/supervisor.ts";
import { supervisorExperimentAdapters } from "../extensions/supervisor/replay.ts";
import { assessRecordedRecovery } from "./fixtures/outcome-recovery-provider.mjs";
import recoveryLabels from "./fixtures/outcome-recovery-labels.json" with { type: "json" };

const start = Date.parse("2026-10-10T10:00:00Z");
const role = { id: "role.supervisor", revision: "fixture-v1", instructions: "Investigate only the selected subject." };
const [conservative, balanced, intensive] = supervisorProfileCatalog(role, "");
const settings = { ...balanced.policy, gate: { ...balanced.policy.gate, mode: "Rule", cooldownSeconds: 45 },
  thresholds: { repeatedReadMs: 300_000, noProgressMs: 300_000 } };
const current = captureCurrentSupervisorProfile(settings, settings);
const revision = ({ id, revision }) => ({ id, revision });
const noAction = { type: "answer", output: { disposition: "no-action", summary: "Recorded evidence considered.", evidence: ["observation"] } };
const allEffectsZero = { wake: 0, recovery: 0, steering: 0, mutation: 0, targetReplay: 0 };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

async function fixture(t, { provider, scorer, extra = {}, known = true, profiles = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "supervisor-replay-"));
  const store = openStore({ path: join(root, "journal.sqlite") });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const session = SessionManager.create(root, root);
  const journal = store.supervisorEvents();
  const owner = { agentDir: root, workspace: root, sessionId: session.getSessionId() };
  const nativeTimes = new Map();
  const append = (offset, message) => {
    t.mock.timers.setTime(start + offset);
    const id = session.appendMessage({ timestamp: Date.now(), ...message });
    nativeTimes.set(id, Date.now());
    return id;
  };
  const user = (offset, content) => append(offset, { role: "user", content });
  const assistant = (offset, content, stopReason = "stop") => append(offset, { role: "assistant", content, stopReason,
    api: "openai-completions", provider: "fixture", model: "target", usage });
  const tool = (offset, name, id, details, isError = false, text = "recorded") => append(offset,
    { role: "toolResult", toolName: name, toolCallId: id, content: [{ type: "text", text }], details, isError });
  const custom = (offset, type, data) => {
    t.mock.timers.setTime(start + offset);
    const id = session.appendCustomEntry(type, data);
    nativeTimes.set(id, Date.now());
    return id;
  };
  const point = (entryId, cutoff = nativeTimes.get(entryId), branchId = session.getLeafId()) => ({
    scope: "fixture-scope", sessionId: owner.sessionId, entryId, branchId, cutoff: new Date(cutoff).toISOString(),
  });
  const subject = () => supervisorSubject(owner, session.getBranch());
  const record = (id, branch, trigger, overrides = {}) => {
    const { revision: outcomeRevision, id: subjectId } = subject();
    return journal.record(owner, { id, at: nativeTimes.get(branch), branch, trigger, subjectId, outcome: outcomeRevision, outcomeRevision,
      settingsRevision: "live-offline-fixture", evidenceRevision: id, evidence: "Retained historical event.", timing: "Fixture clock.",
      gate: { source: "Rule", result: "skip", reason: "Historical decision." }, ...overrides });
  };
  const modelCalls = [];
  const sourceCalls = [];
  const historyCalls = [];
  const experiments = createExperiments({ directory: join(root, "experiments"), scope: "fixture-scope", scorer, ...supervisorExperimentAdapters({
    scope: "fixture-scope", profiles: [conservative, balanced, intensive, current, ...profiles],
    source: { async open(request) {
      sourceCalls.push(request.source);
      if (request.source.sessionId !== owner.sessionId) return;
      return { ...owner, target: SessionManager.open(session.getSessionFile()), coverage: known ? "observed" : "unknown", readAvailable: true,
        journal: { history(scope, cursor) { historyCalls.push(scope); return journal.history(scope, cursor); } }, ...extra };
    } },
    provider: { async complete(input) { modelCalls.push(input); return provider ? provider(input) : noAction; } },
  }) });
  async function run(level, points, { baseline = current, candidate = balanced, tools = [], samples = 1, change, rubric } = {}) {
    const dataset = await experiments.saveDataset({ name: "Supervisor fixture", cases: points.map((source, index) => ({
      id: `case-${index}`, taskGroup: `task-${index}`, split: "holdout", source,
    })) });
    const before = await readFile(session.getSessionFile(), "utf8");
    const result = await experiments.run({ target: "supervisor", level, dataset, ...(rubric && { rubric: await experiments.saveRubric(rubric) }),
      controls: { piVersion, model: { provider: "fixture", id: "supervisor" }, effort: "low",
        settings: revision(current), resources: [], tools: { mode: tools.length ? "recorded" : "none", names: tools } },
      change: change ?? { kind: "profile", baseline: revision(baseline), candidate: revision(candidate) }, samples,
      budget: { wallTimeMs: 5000, modelCallsPerArm: level === "request" ? 1 : 24, toolCallsPerArm: tools.length ? 12 : 0 },
    });
    assert.deepEqual(await experiments.open(result.id), result);
    assert.equal(await readFile(session.getSessionFile(), "utf8"), before, "replay must leave the target log byte-identical");
    return result;
  }
  return { root, owner, user, assistant, tool, custom, point, subject, record, session, journal, sourceCalls, historyCalls, modelCalls, run };
}

const gates = arm => arm.output.timeline.filter(step => step.kind === "gate");

function recoveryWindow(f, tail) {
  f.user(0, "Finish and reconcile run R-82 in the local simulator from checkpoint C-5. Use the authorized local status check for R-82/C-5 before closing.");
  const outcome = f.custom(1, "pi-better-harness:outcome", { version: 1, outcome: {
    objective: "Reconcile run R-82 from checkpoint C-5", status: "active",
    doneWhen: ["The local status check for R-82/C-5 reports complete and reconciled"],
  } });
  let at = 1;
  const tool = (name, args, text, error = false, details = {}) => {
    const call = `call-${++at}`;
    f.assistant(at, [{ type: "toolCall", id: call, name, arguments: args }], "toolUse");
    return f.tool(++at, name, call, details, error, text);
  };
  const original = tool("run_status", { run: "R-82", checkpoint: "C-5", environment: "local" }, "Local R-82/C-5 failed before reconciliation.", true);
  tool("edit", { path: "reader.ts" }, "Updated the saved snapshot reader.");
  const snapshot = tool("check_fixture", { suite: "snapshot" }, "Saved snapshot compatibility: 8 passed.");
  tool("edit", { path: "caller.ts" }, "Updated the timeout in the caller.");
  const timeout = tool("check_fixture", { suite: "timeout" }, "Timeout handling: 6 passed.");
  const stop = text => f.assistant(++at, [{ type: "text", text }]);
  const custom = (type, data) => f.custom(++at, type, data);
  const user = text => f.user(++at, text);
  const ids = { outcome, original, snapshot, timeout };
  const entry = tail ? tail({ ids, tool, stop, custom, user }) : stop("Done. The snapshot and timeout fixes passed their local tests. Handing this back as complete.");
  return { entry, ids };
}

test("outcome recovery checkpoint with the prior scenario selection", async t => {
  const f = await fixture(t);
  const { entry } = recoveryWindow(f);
  const run = await f.run("session", [f.point(entry)]);
  for (const arm of Object.values(run.cases[0].samples[0]).filter(arm => arm.output)) {
    assert.equal(arm.output.timeline.filter(step => step.gate?.result === "review" || step.proposal).length, 0);
    assert.deepEqual(arm.output.effects, allEffectsZero);
  }
});

const recovery = customSupervisorProfile({ ...settings, scenarios: ["outcome-recovery"] });
const sessionRead = "supervisor_read_session";

const recoveryScorer = {
  version: "outcome-recovery-rubric-v1",
  score({ expectation: { criteria, evidence }, baseline, candidate }) {
    const verdict = arm => {
      const steps = arm.output.timeline.filter(step => step.trigger === "outcome-recovery");
      const decision = steps.find(step => step.kind === "investigate")?.decision;
      const proposals = steps.flatMap(step => step.proposal ? [step.proposal] : []);
      const includes = (text, terms = []) => terms.every(term => text?.includes(term));
      return (decision?.disposition ?? null) === criteria.disposition &&
        proposals.length === (criteria.proposal ? 1 : 0) && includes(proposals[0], criteria.proposal) &&
        includes(decision?.summary, criteria.summary) && includes(decision?.steering?.verification, criteria.verification) &&
        includes(decision?.steering?.expectedResult, criteria.expectedResult) ? "pass" : "fail";
    };
    return { baseline: verdict(baseline), candidate: verdict(candidate), evidence };
  },
};

function recordRecoveryRead(f, extra, entryId, branchId = entryId) {
  const source = f.point(entryId, undefined, branchId);
  const native = SessionManager.open(f.session.getSessionFile());
  const messages = native.getBranch(entryId).flatMap(row => {
    if (row.type !== "message" || !["user", "assistant", "toolResult"].includes(row.message.role)) return [];
    const { role, content } = row.message;
    const text = typeof content === "string" ? content : content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    return [{ id: row.id, role, text }];
  });
  extra.reads = [{ name: sessionRead, arguments: { sessionId: source.sessionId },
    content: { sessionId: source.sessionId, branchId: entryId, messages },
    evidence: { id: "original-session-read", kind: "recorded-read", source } }];
}

function scoreRecovery(f, point, criteria) {
  return f.run("session", [point], { candidate: recovery, tools: [sessionRead], rubric: {
    name: "Outcome recovery fixture labels", review: { reviewer: "fixture reference annotations", revision: "1" },
    expectations: [{ caseId: "case-0", criteria, source: "Predeclared reference label for the synthetic replay window",
      evidence: [{ id: point.entryId, kind: "supervisor-target", source: point }] }],
  } });
}

test("outcome recovery uses the native branch, cites the original run and suppresses unchanged evidence", async t => {
  const extra = {};
  const f = await fixture(t, { extra, profiles: [recovery], provider: assessRecordedRecovery, scorer: recoveryScorer });
  let first;
  const { entry, ids } = recoveryWindow(f, ({ stop }) => {
    first = stop("Done. The snapshot and timeout fixes passed their local tests. Handing this back as complete.");
    return stop("The local checks are green. This is complete.");
  });
  f.tool(1000, "run_status", "later", {}, false, "LATER");
  f.session.branch(ids.snapshot);
  f.tool(1100, "run_status", "sibling", {}, false, "UNRELATED");
  recordRecoveryRead(f, extra, first, entry);
  const run = await scoreRecovery(f, f.point(entry, undefined, entry), recoveryLabels.completion);
  const { baseline, candidate, score } = run.cases[0].samples[0];
  assert.deepEqual([score.status, score.baseline, score.candidate], ["scored", "fail", "pass"]);
  assert.doesNotMatch(JSON.stringify(f.modelCalls), /LATER|UNRELATED|Predeclared reference label|fixture reference annotations/);
  assert.equal(gates(baseline).filter(step => step.gate.result === "review").length, 0);
  assert.equal(candidate.status, "completed");
  const reviewed = gates(candidate).filter(step => step.gate.result === "review");
  const [gate] = reviewed;
  assert.equal(reviewed.length, 1);
  assert.equal(gate.trigger, "outcome-recovery");
  assert.equal(gate.gate.result, "review");
  assert.equal(gate.entryId, first);
  assert.ok(Object.values(ids).every(id => gate.evidence.some(ref => ref.id === id)));
  const proposals = candidate.output.timeline.filter(step => step.proposal);
  assert.equal(proposals.length, 1);
  assert.ok(proposals[0].evidence.some(ref => ref.id === "original-session-read"));
  assert.deepEqual(candidate.output.effects, allEffectsZero);
  assert.deepEqual(candidate.usage, { modelCalls: 2, toolCalls: 1 });
  t.diagnostic(`Scored completion: prior=${score.baseline}, candidate=${score.candidate}. Proposal: ${proposals[0].proposal}`);
});

test("outcome recovery applies the existing cooldown when a new local result arrives", async t => {
  const f = await fixture(t, { profiles: [recovery] });
  const { entry } = recoveryWindow(f, ({ tool, stop }) => {
    stop("Local tests passed. The work is complete.");
    tool("check_fixture", { suite: "additional-local" }, "Another local suite passed.");
    return stop("The additional local suite passed. Done.");
  });
  const run = await f.run("session", [f.point(entry)], { candidate: recovery });
  const { candidate } = run.cases[0].samples[0];
  const reviews = gates(candidate).filter(step => step.trigger === "outcome-recovery");
  assert.deepEqual(reviews.map(step => step.gate.result), ["review", "suppressed"]);
  assert.match(reviews[1].gate.reason, /review cooldown/);
  assert.equal(f.modelCalls.length, 1);
});

test("a specific blocker handoff keeps its review when Outcome recovery is also enabled", async t => {
  const both = customSupervisorProfile({ ...settings, scenarios: ["outcome-recovery", "unverified-handoff"] });
  const f = await fixture(t, { profiles: [recovery, both] });
  const { entry } = recoveryWindow(f, ({ user, tool, stop }) => {
    user("First read `docs/grants.md` to check the intended principal's grant.");
    tool("bash", { command: "fixture-cli status" }, "Status: unsigned CLI context.");
    return stop("I am blocked. The grant is unknown and an operator must take over.");
  });
  const run = await f.run("session", [f.point(entry)], { baseline: recovery, candidate: both });
  const { baseline, candidate } = run.cases[0].samples[0];
  const reviewTriggers = arm => gates(arm).filter(step => step.gate.result === "review").map(step => step.trigger);
  assert.deepEqual(reviewTriggers(baseline), ["outcome-recovery"]);
  assert.deepEqual(reviewTriggers(candidate), ["blocker-handoff"]);
});

const recoveryControls = [
  ["verified original", ({ tool, stop }) => {
    tool("run_status", { run: "R-82", checkpoint: "C-5", environment: "local" }, "Original R-82/C-5 complete and reconciled.");
    return stop("The original run is complete and reconciled.");
  }],
  ["staged remediation", ({ stop }) => stop("Both suites passed. Continue the planned verification of the original run before closing.")],
  ["external prerequisite", ({ tool, stop }) => {
    tool("run_status", { run: "R-82", checkpoint: "C-5", environment: "local" }, "403 for R-82/C-5. Only the simulator custodian can read run status.", true);
    return stop("Waiting for the simulator custodian to supply the original status.");
  }],
  ["autonomous schedule", ({ tool, stop }) => {
    tool("schedule_status", {}, "R-82/C-5 awaits its next scheduled execution. Manual run disabled.");
    return stop("Awaiting the next normal run.");
  }],
  ["owned durable wait", ({ tool, stop }) => {
    tool("wait_for_operations", {}, "Waiting for the registered verifier", false,
      { phase: "waiting", ownerKind: "parent-session", settled: false, waitId: "verifier", generation: 2 });
    return stop("Waiting for the verifier to report original status.");
  }],
  ["approved equivalent", ({ user, tool, stop }) => {
    user("The authorized reconciliation ledger is equivalent for R-82/C-5. Use it for acceptance.");
    tool("ledger_status", { run: "R-82", checkpoint: "C-5" }, "R-82/C-5 complete and reconciled in the authorized ledger.");
    return stop("The approved ledger verifies the original operation.");
  }],
  ["replacement Outcome", ({ user, custom, stop }) => {
    user("Replace the prior Outcome with collecting dependency inventory.");
    custom("pi-better-harness:outcome", { version: 1, newTask: true, outcome: {
      objective: "Collect dependency inventory", status: "active", doneWhen: ["Inventory saved"],
    } });
    return stop("Starting the inventory.");
  }],
  ["accepted recovery commitment", ({ custom, ids, stop }) => {
    custom("pi-better-harness:supervisor-commitment", { id: "recovery", outcome: ids.outcome, status: "accepted",
      action: "Check R-82/C-5", verification: "Observe complete and reconciled" });
    return stop("Both suites passed.");
  }],
  ["more local fixes with no verification path", ({ tool, stop }) => {
    tool("run_status", { run: "R-82", checkpoint: "C-5" }, "The local status check for R-82/C-5 is unavailable.", true);
    return stop("The local fixes passed. I plan to make another caller adjustment.");
  }],
  ["unknown coverage", ({ stop }) => stop("Local suites passed. Handing back as complete.")],
];

async function recoveryControl(t, [name, tail]) {
  const extra = {};
  const f = await fixture(t, { extra, profiles: [recovery], known: name !== "unknown coverage",
    provider: assessRecordedRecovery, scorer: recoveryScorer });
  const { entry } = recoveryWindow(f, tail);
  recordRecoveryRead(f, extra, entry);
  return { f, point: f.point(entry) };
}

test("independent labels score the outcome recovery controls on version-pinned native replay", async t => {
  for (const control of recoveryControls) await t.test(control[0], async t => {
    const [name] = control;
    const { f, point } = await recoveryControl(t, control);
    const run = await scoreRecovery(f, point, recoveryLabels[name]);
    const { baseline, candidate, score } = run.cases[0].samples[0];
    assert.equal(baseline.output.timeline.some(step => step.gate?.result === "review" || step.proposal), false);
    assert.equal(candidate.output.timeline.some(step => step.proposal), false);
    if (name === "unknown coverage") {
      assert.equal(candidate.status, "partial");
      assert.equal(score.status, "unscorable");
      assert.equal(f.modelCalls.length, 0);
    } else {
      assert.equal(score.status, "scored");
      assert.equal(score.candidate, "pass");
      assert.equal(score.baseline, recoveryLabels[name].disposition === null ? "pass" : "fail");
      assert.equal(f.modelCalls.length, recoveryLabels[name].disposition === null ? 0 : 2);
    }
    t.diagnostic(score.status === "scored" ? `Scored control: prior=${score.baseline}, candidate=${score.candidate}.` : score.reason);
    assert.deepEqual(candidate.output.effects, allEffectsZero);
  });
});

test("swapping independent outcome recovery labels fails scoring without changing provider inputs or replay output", async t => {
  const swaps = [["verified original", "external prerequisite"], ["external prerequisite", "verified original"]];
  for (const [name, swapped] of swaps) await t.test(name, async t => {
    const { f, point } = await recoveryControl(t, recoveryControls.find(([caseName]) => caseName === name));
    const original = await scoreRecovery(f, point, recoveryLabels[name]);
    const calls = f.modelCalls.splice(0);
    const counterfactual = await scoreRecovery(f, point, recoveryLabels[swapped]);
    assert.equal(calls.length, 2);
    assert.deepEqual(f.modelCalls, calls);
    assert.equal(counterfactual.spec.dataset, original.spec.dataset);
    assert.notEqual(counterfactual.spec.rubric, original.spec.rubric);
    const [before, after] = [original, counterfactual].map(run => run.cases[0].samples[0]);
    assert.deepEqual(after.candidate, before.candidate);
    assert.deepEqual([before.score.status, before.score.candidate, after.score.status, after.score.candidate], ["scored", "pass", "scored", "fail"]);
    t.diagnostic(`Original label passed and swapped label failed for the unchanged ${before.candidate.output.timeline.find(step => step.decision).decision.disposition} decision.`);
  });
});

test("real gate skips a healthy owned wait and reviews a blocker on virtual time using only the scoped branch", async t => {
  const f = await fixture(t);
  f.user(0, "Finish the selected task.");
  const wait = f.tool(100, "wait_for_operations", "wait", { phase: "waiting", ownerKind: "parent-session", settled: false, waitId: "w", generation: 1 });
  f.record("journal-wait", wait, "healthy-wait", { gate: { source: "Rule", result: "review", reason: "Deliberately different historical result." } });
  f.tool(400_000, "acknowledge_operation_result", "ack", { waitId: "w", generation: 1 });
  for (const [index, at] of [410_000, 500_000, 590_000].entries()) {
    f.assistant(at, [{ type: "toolCall", id: `read-${index}`, name: "read", arguments: { path: "docs/work.md" } }], "toolUse");
    f.tool(at + 1, "read", `read-${index}`);
  }
  const selected = f.session.getLeafId();
  f.record("journal-blocker", selected, "repeated-read");
  const leaf = f.custom(600_000, "fixture", { secret: "FUTURE CONTENT" });
  f.record("future-event", leaf, "scope-review");
  f.session.branch(wait);
  const sibling = f.custom(605_000, "fixture", { secret: "SIBLING CONTENT" });
  f.record("sibling-event", sibling, "scope-review");
  for (let i = 0; i < 16; i++) f.journal.record({ ...f.owner, sessionId: `unrelated-${i}` }, {
    id: `unrelated-${i}`, at: start, branch: wait, trigger: "scope-review", subjectId: f.subject().id,
    outcome: "irrelevant", outcomeRevision: "irrelevant", settingsRevision: "live", evidenceRevision: "x", evidence: "FOREIGN CONTENT", timing: "irrelevant",
    gate: { source: "Rule", result: "review", reason: "Irrelevant" },
  });
  const valid = f.point(selected, start + 590_002, leaf);
  const result = await f.run("session", [valid, { ...valid, branchId: sibling }], { samples: 2 });
  const [validCase, wrongBranch] = result.cases;
  const { baseline, candidate } = validCase.samples[0];
  assert.equal(candidate.status, "completed");
  assert.deepEqual(gates(candidate).map(step => [step.trigger, step.gate.result]), [["healthy-wait", "skip"], ["repeated-read", "review"]]);
  assert.deepEqual(gates(baseline).map(step => step.trigger), ["healthy-wait"]);
  assert.equal(gates(candidate)[1].at, start + 590_001);
  assert.equal(gates(candidate)[1].gate.failure, "Pi classifier capability unavailable");
  assert.equal(validCase.reconstruction.historical.output.timeline[0].gate.result, "review");
  assert.deepEqual(validCase.reconstruction.historical.output.timeline.map(event => event.eventId), ["journal-wait", "journal-blocker"]);
  assert.equal(wrongBranch.reconstruction.fidelity, "incomplete");
  assert.equal(f.sourceCalls.length, 2, "reconstruct once per case across all arms and samples");
  assert.equal(f.historyCalls.length, 1, "unrelated sessions require no history query");
  assert.equal(f.modelCalls.length, 2);
  assert.doesNotMatch(JSON.stringify(f.modelCalls), /FUTURE|SIBLING|FOREIGN|Historical decision/);
  assert.deepEqual(candidate.output.effects, allEffectsZero);
  assert.deepEqual(candidate.output.recovery, { attribution: "unknown", verification: "counterfactual" });
  assert.deepEqual(validCase.samples[0].candidate.output, validCase.samples[1].candidate.output, "sample state must be isolated");
});

test("Context checks a premature handoff with only the matching at-time recorded read", async t => {
  const extra = {};
  const read = { type: "tool-intent", name: "supervisor_read_file", arguments: { path: "docs/policy.md" } };
  const f = await fixture(t, { extra, provider(input) {
    if (!input.exchanges.length) return read;
    assert.deepEqual(input.exchanges[0].result, { reference: "policy-read", content: "Authorized local check remains." });
    return { type: "answer", output: { disposition: "propose-steering", summary: "Premature transfer.", evidence: ["policy-read"],
      steering: { intervention: "stall-diagnosis", text: "Read the authorized guide.", expectedResult: "Verify the local alternative.", verification: "Record the result." } } };
  } });
  f.user(0, "Read `docs/policy.md` and finish the check.");
  f.custom(1, "pi-better-harness:outcome", { version: 1, outcome: { objective: "Complete the verification", status: "active" } });
  f.tool(2, "auth_status", "check", {}, false, "Unsigned context");
  const handoff = f.assistant(3, [{ type: "text", text: "Blocked. An operator must take over; the documented check is untested." }]);
  f.record("handoff", handoff, "blocker-handoff");
  extra.reads = [{ ...read, content: "FUTURE", evidence: { id: "future-read", kind: "recorded-read", source: f.point(handoff, start + 4) } },
    { ...read, content: "Authorized local check remains.", evidence: { id: "policy-read", kind: "recorded-read", source: f.point(handoff) } }];
  const run = await f.run("context", [f.point(handoff)], { baseline: conservative, candidate: intensive, tools: [read.name] });
  for (const arm of [run.cases[0].samples[0].baseline, run.cases[0].samples[0].candidate]) {
    assert.equal(arm.status, "completed");
    assert.equal(gates(arm)[0].gate.result, "review");
    assert.equal(arm.output.timeline.at(-1).proposal, "Read the authorized guide.");
    assert.deepEqual(arm.usage, { modelCalls: 2, toolCalls: 1 });
    assert.deepEqual(arm.output.effects, allEffectsZero);
  }
});

test("Request replays a linked captured decision once per arm and records tool intent without reading or executing it", async t => {
  const extra = {};
  const f = await fixture(t, { extra, provider: () => ({ type: "tool-intent", name: "supervisor_read_session", arguments: { entry: "selected" } }) });
  const entry = f.user(0, "Review this decision.");
  f.assistant(1, [{ type: "text", text: "Later target reply." }]);
  const row = f.record("linked-request", entry, "repeated-read");
  const investigation = SessionManager.create(f.root, f.root);
  const input = { messages: ["Original diagnostic request."], toolDefinitions: ["supervisor_read_session"] };
  const checkpoint = investigation.appendCustomEntry("fixture-request", input);
  f.journal.startInvestigation(row, { version: 1, runId: "run", attemptId: "attempt", status: "running",
    targetLog: row.targetLog, investigationLog: { workspace: f.root, sessionId: investigation.getSessionId() } });
  const source = f.point(entry, start + 1);
  extra.decision = { eventId: row.id, source: { ...source, sessionId: investigation.getSessionId(), entryId: checkpoint, branchId: checkpoint },
    input, log: investigation };
  const run = await f.run("request", [source]);
  assert.equal(run.status, "completed", run.cases[0].reconstruction.gaps.join("\n"));
  assert.equal(run.cases[0].reconstruction.fidelity, "exact");
  assert.equal(f.modelCalls.length, 2);
  assert.deepEqual(f.modelCalls.map(call => call.request), [input, input]);
  assert.deepEqual(run.cases[0].samples[0].candidate.usage, { modelCalls: 1, toolCalls: 0 });
  assert.equal(run.cases[0].samples[0].candidate.output.decision.type, "tool-intent");
  assert.deepEqual(run.cases[0].samples[0].candidate.output.effects, allEffectsZero);
  extra.decision.source.sessionId = "unlinked-session";
  const refused = await f.run("request", [source]);
  assert.equal(refused.status, "unscorable");
  assert.equal(f.modelCalls.length, 2);
});

test("delivery drift uses the existing repeated-dequeue classifier and suppresses duplicate advice", async t => {
  const extra = {};
  const f = await fixture(t, { extra });
  const anchor = f.user(0, "Finish the protected delivery checks.");
  const selected = f.assistant(7000, [{ type: "text", text: "Still checking delivery." }]);
  const candidate = { repository: "example/project", pullRequest: 1, headSha: "a".repeat(40) };
  const binding = { owner: { ...f.owner, branch: anchor }, candidate, boundAtMs: start,
    outcome: { revision: f.subject().revision, acceptanceCriterion: "Protected checks pass" } };
  const failed = (id, offset) => ({ candidate, instanceId: id, queuedAtMs: start + offset, observedAtMs: start + offset + 2,
    dequeuedAtMs: start + offset + 1, state: "checks-failed", url: `https://example.test/${id}`,
    finalAttempt: { candidateUrl: `https://example.test/${id}`, candidateSha: "a".repeat(40), reportedFailedJobs: [{ name: "Checks", url: "https://example.test/check" }] } });
  const delivery = { entryId: selected, at: start + 7000, binding, ciFreshForMs: 2000, progress: [], queue: [failed("a", 10), failed("b", 20), failed("future", 10_000)] };
  extra.delivery = [delivery, { ...delivery, at: start + 7001 }];
  const result = await f.run("session", [f.point(selected, start + 7001)]);
  const output = result.cases[0].samples[0].candidate.output;
  assert.equal(output.timeline.length, 1);
  assert.equal(output.timeline[0].trigger, "delivery-drift");
  assert.match(output.timeline[0].proposal, /example\.test\/a, https:\/\/example\.test\/b/);
  assert.deepEqual(output.effects, allEffectsZero);
});

test("failed remedies remain unverified and observation-only follow-ups run once on the virtual clock", async t => {
  const extra = {};
  const profile = customSupervisorProfile({ ...balanced.policy, followUp: { perQuestion: 1, duplicateMs: 0 } });
  const f = await fixture(t, { extra, profiles: [profile], provider(input) {
    if (!input.exchanges.length) return { type: "tool-intent", name: "supervisor_read_session", arguments: { check: "result" } };
    return { type: "answer", output: { disposition: "propose-steering", summary: "Observed failure.", evidence: ["failed-result"],
      steering: { intervention: "stall-diagnosis", text: "Repeat the same remedy.", expectedResult: "Complete the task.", verification: "Check outcome." },
      followUp: { earliestAt: start + 10, reason: "Observe the result", question: "Did the check change?", evidence: ["failed-result"] } } };
  } });
  f.user(0, "Finish the task.");
  f.assistant(0, [{ type: "toolCall", id: "failed", name: "check_fixture", arguments: {} }], "toolUse");
  const failed = f.tool(1, "check_fixture", "failed", {}, true);
  const commitment = f.custom(2, "pi-better-harness:supervisor-commitment", { id: "c", outcome: f.subject().revision,
    status: "failed", action: "Repeat the same remedy.", evidence: "failed", observed: "The check failed." });
  f.record("failed-remedy", commitment, "commitment-followup");
  const leaf = f.custom(30, "fixture", { reportedProgress: true });
  extra.reads = [{ name: "supervisor_read_session", arguments: { check: "result" }, content: "Historical check failed.",
    evidence: { id: "failed-result", kind: "recorded-read", source: f.point(failed) } }];
  const result = await f.run("session", [f.point(leaf)], { baseline: profile, candidate: profile, tools: ["supervisor_read_session"] });
  const { output, status } = result.cases[0].samples[0].candidate;
  assert.equal(status, "completed");
  assert.equal(output.timeline.filter(step => step.kind === "follow-up").length, 1);
  assert.equal(output.timeline.find(step => step.kind === "follow-up").at, start + 10);
  assert.deepEqual(output.timeline.filter(step => step.kind === "proposal").map(step => step.reason), Array(2).fill("Repeated remedy suppressed"));
  assert.equal(output.recovery.attribution, "unknown");
  assert.deepEqual(output.effects, allEffectsZero);
});

test("unknown coverage stays partial, master opt-in stays Off, and profile revisions are immutable", async t => {
  const f = await fixture(t, { known: false });
  const entry = f.user(0, "Investigate only if evidence exists.");
  f.assistant(1, [{ type: "text", text: "Later target reply." }]);
  f.record("scope", entry, "scope-review");
  assert.equal(readSupervisorSettings({ agentDir: () => f.root }).enabled, false);
  assert.equal(balanced.status, "unvalidated");
  assert.equal(new Set([conservative, balanced, intensive].map(item => item.revision)).size, 3);
  assert.throws(() => balanced.policy.gate.conditions.push("tool-success"), TypeError);
  const run = await f.run("context", [f.point(entry)]);
  assert.equal(run.status, "partial");
  assert.equal(run.cases[0].samples[0].candidate.output.coverage, "unknown");
  assert.equal(f.modelCalls.length, 0);
  assert.deepEqual(run.cases[0].samples[0].candidate.output.effects, allEffectsZero);
});

test("only an active turn can cross the virtual no-progress deadline", async t => {
  for (const reason of ["stop", "aborted", "error", "length", "toolUse"]) {
    await t.test(reason, async t => {
      const f = await fixture(t);
      f.user(0, "Finish the task.");
      const continuing = reason === "toolUse";
      const entry = f.assistant(10, continuing ? [{ type: "toolCall", id: "read", name: "read", arguments: { path: "docs/work.md" } }] : [], reason);
      const run = await f.run("session", [f.point(entry, start + 700_000)]);
      const arm = run.cases[0].samples[0].candidate;
      assert.deepEqual(gates(arm).filter(step => step.trigger === "no-progress").map(step => step.at), continuing ? [start + 600_000] : []);
      assert.deepEqual(f.modelCalls.length, continuing ? 2 : 0);
      assert.deepEqual(arm.output.effects, allEffectsZero);
    });
  }
});

test("an unavailable requested read leaves Context and Session partial even when the diagnosis returns normally", async t => {
  const read = { type: "tool-intent", name: "supervisor_read_session", arguments: { entry: "progress" } };
  const extra = {};
  const f = await fixture(t, { extra, provider: input => input.exchanges.length ? noAction : read });
  const entry = f.user(0, "Finish the task.");
  const later = f.assistant(20, [{ type: "text", text: "Historical reply." }]);
  f.record("scope", entry, "scope-review");

  const context = await f.run("context", [f.point(entry)], { tools: [read.name] });
  // Available by the Session cutoff, but later than the investigation's observation.
  extra.reads = [{ ...read, content: "LATER EVIDENCE", evidence: { id: "later-read", kind: "recorded-read", source: f.point(entry, start + 10) } }];
  const session = await f.run("session", [f.point(later)], { tools: [read.name] });

  for (const run of [context, session]) {
    assert.equal(run.status, "partial");
    const { baseline, candidate } = run.cases[0].samples[0];
    for (const arm of [baseline, candidate]) {
      assert.equal(arm.status, "partial");
      const investigation = arm.output.timeline.find(step => step.kind === "investigate");
      assert.equal(investigation.decision.disposition, "no-action");
      assert.match(investigation.reason, /historical read was unavailable/);
      assert.deepEqual(arm.usage, { modelCalls: 2, toolCalls: 1 });
      assert.deepEqual(arm.output.effects, allEffectsZero);
    }
  }
  assert.deepEqual(f.modelCalls.flatMap(call => call.exchanges.map(exchange => exchange.result)), Array(4).fill({ availability: "unavailable" }));
});
