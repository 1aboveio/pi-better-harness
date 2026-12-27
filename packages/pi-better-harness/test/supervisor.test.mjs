import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as piAI from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { setTimeout as wait } from "node:timers/promises";
import { installSupervisor } from "../extensions/supervisor/index.ts";
import { ENTRY as REVIEW_ENTRY } from "../extensions/supervisor/evidence.ts";
import { updateHarnessSetting } from "../extensions/shared-harness-settings.ts";
import { setSupervisorEnabled, setSupervisorScope } from "../extensions/settings/supervisor.ts";
import { OUTCOME_ENTRY } from "../extensions/task-context/outcome-state.ts";
import { EXTENSION_NAME } from "../extensions/task-context/types.ts";
import { runDir } from "../../pi-better-subagents/registry.ts";
import { OPERATIONS_CONVERSATION_ID_ENV, OPERATIONS_RUN_ID_ENV } from "../../pi-better-subagents/operation-bridge-types.ts";

process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR = "1";

function fixture(t, scenario, client = {}, render = JSON.stringify, modelDelay = 20, persist = false) {
  const dir = mkdtempSync(join(tmpdir(), "pi-supervisor-extension-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  const settings = (enabled, scenarios = [scenario]) => updateHarnessSetting("supervisorMode", () => ({ enabled, scenarios }));
  settings(true);
  const sessionManager = persist ? SessionManager.create(dir, dir) : SessionManager.inMemory();
  return { settings, ...sessionFixture(dir, sessionManager, client, render, modelDelay) };
}

function sessionFixture(dir, sessionManager, client = {}, render = JSON.stringify, modelDelay = 20) {
  const handlers = new Map(), tools = new Map(), messages = [], requests = [];
  const ctx = { sessionManager, cwd: dir, isIdle: () => true, modelRegistry: {
    find: () => ({ id: "model", provider: "test" }),
    getProviderAuth: async () => ({ auth: {} }),
    getProvider: () => ({ streamSimple: (_model, context) => { requests.push(context); return { result: async () => {
      if (modelDelay) await wait(modelDelay);
      return { stopReason: "stop", content: [{ type: "text", text: render({ advice: "Inspect the original acceptance criterion before expanding the plan.", evidence: ["step:one", "observation"], expected: "The accepted CI work continues.", steps: ["one"] }) }] };
    } }; } }),
  } };
  const pi = {
    on(name, callback) { handlers.set(name, [...(handlers.get(name) ?? []), callback]); },
    registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {},
    appendEntry: (key, data) => sessionManager.appendCustomEntry(key, data),
    sendMessage: m => messages.push(m),
  };
  installSupervisor(pi, async () => ({
    close() {}, review: async () => ({ status: "admitted", token: "one" }),
    role: async () => ({ instructions: "Diagnose", model: "test/model", revision: "r1" }),
    ...client,
  }));
  const fire = (name, event) => handlers.get(name)?.forEach(fn => fn(event, ctx));
  if (sessionManager.getBranch().length === 0) {
    sessionManager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, outcome: { objective: "Restore CI", status: "active" } });
    sessionManager.appendCustomEntry(EXTENSION_NAME, { kind: "set", plan: { planId: "plan", steps: [{ id: "one", step: "Refactor unrelated feature", status: "pending" }] } });
  }
  const reviews = () => sessionManager.getBranch().filter(e => e.customType === REVIEW_ENTRY).map(e => e.data);
  return { messages, requests, sessionManager, fire, ctx, tools, reviews };
}

test("scope-only review prepares one recommendation for the current plan and discards advice on disable", async t => {
  const f = fixture(t, "scope-review");
  const event = { toolName: "update_todo", input: { todo: [] }, content: [], isError: false };
  f.fire("tool_result", event);
  await wait(60);
  assert.equal(f.reviews().filter(r => r.review?.actionable).length, 1);
  assert.equal(f.messages.length, 0);
  const request = f.requests[0];
  if (typeof piAI.normalizeContext === "function") {
    assert.equal(request.messages[0].role, "system");
    assert.match(JSON.stringify(request.messages[0].content), /Diagnose/);
  } else {
    assert.match(request.systemPrompt, /Diagnose/);
  }
  assert.match(JSON.stringify(f.requests[0].messages), /Refactor unrelated feature/);
  f.fire("tool_result", event);
  await wait(40);
  assert.equal(f.requests.length, 1);
  f.sessionManager.appendMessage({ role: "user", content: "Review new boundaries", timestamp: 5 });
  f.fire("tool_result", event);
  await wait(2);
  f.settings(false);
  await wait(60);
  assert.equal(f.reviews().length, 1);
  assert.equal(f.messages.length, 0);
});

for (const change of ["Supervisor mode toggles off and on", "the active Outcome changes", "the session is removed from the selection"]) {
  test(`a pending scope review discards its answer when ${change}`, { timeout: 5000 }, async t => {
    const finishing = Promise.withResolvers();
    const finishReply = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const f = fixture(t, "scope-review", {
      async review(_scenario, action) {
        if (action === "finish") {
          // The daemon accepted the finish, but the response is still in transit.
          finishing.resolve();
          await finishReply.promise;
        }
        return { status: "admitted", token: "one" };
      },
      close: closed.resolve,
    }, JSON.stringify, 0);
    t.after(finishReply.resolve);
    const receipts = () => f.sessionManager.getBranch().filter(e => e.customType === REVIEW_ENTRY);
    const setOutcome = objective => f.sessionManager.appendCustomEntry(OUTCOME_ENTRY, {
      version: 1, outcome: { objective, status: "active" },
    });

    if (change === "the session is removed from the selection") setSupervisorScope("selected", [f.sessionManager.getSessionId()]);
    f.fire("agent_end", {});
    await finishing.promise;
    assert.match(JSON.stringify(f.requests[0].messages), /Restore CI/);
    const freshObjective = "Verify the deployment";
    if (change === "Supervisor mode toggles off and on") {
      setSupervisorEnabled(false);
      setSupervisorEnabled(true);
    } else if (change === "the session is removed from the selection") {
      setSupervisorScope("selected", []);
    } else {
      setOutcome(freshObjective);
    }
    finishReply.resolve();
    await closed.promise;
    assert.equal(receipts().length, 0, "stale advice must not enter the review history");
    assert.equal(f.messages.length, 0, "stale advice must not steer the owner");

    if (change === "the session is removed from the selection") setSupervisorScope("selected", [f.sessionManager.getSessionId()]);
    if (change !== "the active Outcome changes") setOutcome(freshObjective);
    f.fire("agent_end", {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.requests.length, 2);
    assert.match(JSON.stringify(f.requests[1].messages), /Verify the deployment/);
    assert.equal(receipts().length, 1);
    assert.equal(f.messages.length, 0);
  });
}

test("only the currently selected session can consult Supervisor in a shared agent directory", async t => {
  const selected = fixture(t, "scope-review", {}, JSON.stringify, 0);
  const peer = sessionFixture(selected.ctx.cwd, SessionManager.inMemory(), {}, JSON.stringify, 0);
  const consult = session => session.tools.get("supervisor_review").execute(
    "consult", { scenario: "scope-review" }, undefined, undefined, session.ctx,
  );
  setSupervisorScope("selected", [selected.sessionManager.getSessionId()]);
  assert.match((await consult(peer)).content[0].text, /disabled for this session/);
  assert.equal(peer.requests.length, 0);
  assert.match((await consult(selected)).content[0].text, /Inspect the original acceptance criterion/);
  setSupervisorScope("selected", [peer.sessionManager.getSessionId()]);
  assert.match((await consult(selected)).content[0].text, /disabled for this session/);
  assert.match((await consult(peer)).content[0].text, /Inspect the original acceptance criterion/);
});

test("changing reads and external status checks stay quiet, and an unjournaled stall cannot steer", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const prev = process.env.PI_BETTER_STALL_MS;
  process.env.PI_BETTER_STALL_MS = "10000";
  t.after(() => { if (prev === undefined) delete process.env.PI_BETTER_STALL_MS; else process.env.PI_BETTER_STALL_MS = prev; });
  const f = fixture(t, "stall-diagnosis", {}, JSON.stringify, 0);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const read = text => f.fire("tool_result", { toolName: "read", input: { path: "source" }, isError: false, content: [{ type: "text", text }] });
  for (const v of ["a", "b", "c"]) {
    read(v);
    t.mock.timers.tick(10_000);
  }
  for (let i = 0; i < 4; i++) {
    f.fire("tool_result", { toolName: "bg_task_status", input: { id: "ci-watch" }, isError: false,
      content: [{ type: "text", text: "Running: Build" }] });
    t.mock.timers.tick(10_000);
  }
  await flush();
  assert.equal(f.requests.length, 0);
  assert.equal(f.messages.length, 0);
  read("same");
  t.mock.timers.tick(10_000);
  read("same"); read("same");
  await flush();
  read("same");
  await flush();
  assert.equal(f.requests.length, 0);
  assert.equal(f.messages.length, 0);
});

test("a follow-up query reuses the commitment; verification requires distinct owner evidence", async t => {
  let admissions = 0;
  const f = fixture(t, "commitment-followup", { review: async (_scenario, action) => {
    if (action === "begin") admissions++;
    return { status: "admitted", token: "one" };
  } });
  const tool = p => f.tools.get("supervisor_followup").execute("id", p, undefined, undefined, f.ctx);
  const accept = { action: "accept", recovery: "Resume observation", verification: "Read the current CI stage" };
  const response = await tool(accept);
  const id = response.content[0].text.split(" ")[0];
  assert.deepEqual(await tool(accept), response);
  const evidence = (id, text) => f.sessionManager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: Date.now() });
  await assert.rejects(tool({ id, action: "attempt", toolCallId: "invented", observation: "started" }));
  const diagnostic = { toolName: "supervisor_followup", content: [{ type: "text", text: "Unknown commitment in this Goal." }], isError: true };
  f.sessionManager.appendMessage({ role: "toolResult", toolCallId: "diagnostic", timestamp: Date.now(), ...diagnostic });
  f.fire("tool_result", { toolCallId: "diagnostic", input: { action: "status", id: "unknown" }, ...diagnostic });
  await assert.rejects(tool({ id, action: "attempt", toolCallId: "diagnostic", observation: "Follow-up tool failed" }), /Provide a new tool result/);
  assert.match((await tool({ id, action: "status" })).content[0].text, /· accepted:/);
  assert.equal(admissions, 0);
  evidence("start", "Watcher attached");
  assert.match((await tool({ id, action: "attempt", toolCallId: "start", observation: "Attached" })).content[0].text, /attempted/);
  evidence("check", "Building");
  assert.match((await tool({ id, action: "verify", toolCallId: "check", observation: "CI stage is Building" })).content[0].text, /verified/);
  assert.match((await tool({ id, action: "status" })).content[0].text, /CI stage is Building/);
  assert.equal(f.messages.length, 0);
});

test("shared read faults suppress duplicate delivery and verify recovery only for the original read", async t => {
  const f = fixture(t, "shared-fault", {
    sharedReadDiagnosis: async () => ({ incident: { id: "shared", recommendation: "Retry the same observer." } }),
  });
  const emit = (id, isError, text) => f.fire("tool_result", { toolName: "bg_task_log", input: { id },
    content: [{ type: "text", text }], isError });
  const failure = "runtime-unhealthy: runtime_get_snapshot timed out";
  const correlated = `${failure} (snap-a4de14cc-c053-448a-ad2e-fdc2ad6e3829)`;
  emit("owner-task", false, correlated);
  await wait(0);
  assert.equal(f.messages.length, 0);
  emit("owner-task", true, correlated);
  emit("owner-task", true, correlated);
  await wait(0);
  emit("owner-task", true, failure);
  await wait(0);
  assert.equal(f.messages.length, 1);
  const rows = () => f.sessionManager.getBranch().filter(e => e.customType === "pi-better-harness:shared-read-fault").map(e => e.data.state);
  emit("other-task", false, "Running");
  assert.deepEqual(rows(), ["open"]);
  emit("owner-task", false, "Running");
  assert.deepEqual(rows(), ["open", "verified"]);
});

test("interactive and headless owners both request the shared decision without prompting in Pi", async t => {
  const calls = [];
  const f = fixture(t, "shared-decisions", { decision: async (action, proposal) => {
    calls.push([action, proposal]);
    return { status: "denied", expires: 100_000 };
  } });
  const proposal = { reference: "case1", operation: "restart", resource: "observer", host: "local", effect: "restart one observer" };
  const ctx = { ...f.ctx, isProjectTrusted: () => true, hasUI: true, ui: { select: () => assert.fail("The owner must not open a terminal dialog") } };
  const run = ctx => f.tools.get("supervisor_request_decision").execute("id", proposal, undefined, undefined, ctx);
  assert.equal((await run(ctx)).details.status, "denied");
  assert.equal((await run({ ...ctx, hasUI: false })).details.status, "denied");
  assert.deepEqual(calls, [["decision-request", proposal], ["decision-request", proposal]]);
  f.settings(false);
  assert.equal((await run(ctx)).details.status, "disabled");
  assert.equal(calls.length, 2);
});

test("a covered owner attaches its own verification to the settled decision", async t => {
  const f = fixture(t, "shared-decisions", { decision: async () => ({ status: "approved", expires: 60000 }) });
  const proposal = { reference: "build", operation: "restore observer", host: "local", resource: "run", effect: "observe progress" };
  const ctx = { ...f.ctx, hasUI: false, isProjectTrusted: () => true };
  const run = async extra => (await f.tools.get("supervisor_request_decision").execute("decision", { ...proposal, ...extra }, undefined, undefined, ctx)).details.status;
  assert.equal(await run({}), "approved");
  assert.equal(await run({ verifyToolCallId: "later" }), "missing observed result after approval");
  f.sessionManager.appendMessage({ role: "toolResult", toolCallId: "later", toolName: "bg_task_status", content: [{ type: "text", text: "Running" }], isError: false, timestamp: Date.now() });
  assert.equal(await run({ verifyToolCallId: "later" }), "verified");
  assert.equal(await run({}), "approved · verified");
});

test("changing user scope triggers a review after the turn even without a Todo edit", async t => {
  const f = fixture(t, "scope-review");
  f.fire("agent_end", {});
  await wait(80);
  assert.equal(f.reviews().filter(r => r.review?.actionable).length, 1);
  f.fire("agent_end", {});
  await wait(5);
  assert.equal(f.requests.length, 1);
  f.sessionManager.appendMessage({ role: "user", content: "Keep the diagnosis limited to the deployment.", timestamp: Date.now() });
  f.fire("agent_end", {});
  await wait(80);
  assert.equal(f.requests.length, 2);
  assert.match(JSON.stringify(f.requests[1].messages), /limited to the deployment/);
  assert.equal(f.reviews().filter(r => r.review?.actionable).length, 1, "the same proposed pruning does not become actionable again");
  assert.equal(f.reviews().at(-1).review?.repeated, true);
  assert.equal(f.messages.length, 0);
});

test("grounded annotated evidence from a model is accepted and unfamiliar IDs are discarded", async t => {
  let unfamiliar = false;
  const render = advice => "```json\n" + JSON.stringify({ ...advice,
    evidence: [{ id: unfamiliar ? "outside-session" : "step:one", observation: "Compare this item to the Outcome." }] }) + "\n```";
  const f = fixture(t, "scope-review", {}, render);
  f.fire("agent_end", {});
  await wait(65);
  assert.deepEqual(f.reviews()[0].evidence, ["step:one"]);
  unfamiliar = true;
  f.sessionManager.appendMessage({ role: "user", content: "Keep monitoring the original run", timestamp: Date.now() });
  f.fire("agent_end", {});
  await wait(65);
  assert.equal(f.messages.length, 0);
  assert.equal(f.sessionManager.getBranch().filter(e => e.customType === "pi-better-harness:supervisor-review").length, 1);
});

test("a delegated worker retains the finding while the parent owns the eligible scope correction", async t => {
  const worker = fixture(t, "scope-review", {}, JSON.stringify, 0);
  const parent = sessionFixture(worker.ctx.cwd, SessionManager.inMemory(), {}, JSON.stringify, 0);
  const runId = `supervisor-scenario-${worker.sessionManager.getSessionId()}`;
  const registry = runDir(runId);
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(registry, "meta.json"), JSON.stringify({ id: runId, status: "completed", assignment: {
    assignmentId: "scope-review-fixture", owner: { kind: "worker-conversation", workspace: worker.ctx.cwd, sessionId: worker.sessionManager.getSessionId() },
  } }));
  for (const [name, value] of [[OPERATIONS_RUN_ID_ENV, runId], [OPERATIONS_CONVERSATION_ID_ENV, worker.sessionManager.getSessionId()]]) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  t.after(() => rmSync(registry, { recursive: true, force: true }));
  worker.fire("agent_end", {});
  parent.fire("agent_end", {});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(worker.reviews().map(row => row.review?.actionable), [false]);
  assert.match(worker.reviews()[0].review.diagnosis, /parent coordination/);
  assert.deepEqual(parent.reviews().map(row => row.review?.actionable), [true]);
  assert.deepEqual([...worker.messages, ...parent.messages], []);
});

for (const unrelatedCount of [1, 16]) test(`a reloaded recovery rechecks and recommends once with ${unrelatedCount} unrelated sessions`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  let timerCallbacks = 0;
  const setTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay) => setTimeout(() => {
    timerCallbacks++;
    callback();
  }, delay));
  let admissions = 0;
  const client = { review: async (_scenario, action) => {
    if (action === "begin" && ++admissions === 1) return { status: "busy" };
    return { status: "admitted", token: "one" };
  } };
  let f = fixture(t, "commitment-followup", client, JSON.stringify, 0, true);
  const unrelated = Array.from({ length: unrelatedCount }, () => {
    const session = sessionFixture(f.ctx.cwd, SessionManager.inMemory(), client, JSON.stringify, 0);
    session.fire("session_start", {});
    return { session, reads: t.mock.method(session.sessionManager, "getBranch").mock };
  });
  const run = p => f.tools.get("supervisor_followup").execute("call", p, undefined, undefined, f.ctx);
  f.sessionManager.appendMessage({ role: "assistant", content: [], timestamp: Date.now() });
  const accept = await run({ action: "accept", recovery: "Restart the watcher", verification: "Receive a CI event" });
  const id = accept.content[0].text.split(" ")[0];
  const record = (call, isError) => f.sessionManager.appendMessage({ role: "toolResult", toolCallId: call,
    toolName: "read", isError, content: [{ type: "text", text: call }], timestamp: Date.now() });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  record("failed", true);
  await run({ id, action: "attempt", toolCallId: "failed", observation: "Watcher refused the connection" });
  await flush();
  assert.equal(admissions, 1);
  assert.equal(f.requests.length, 0);
  t.mock.timers.tick(20_000);
  f.fire("session_shutdown", {});
  f = sessionFixture(f.ctx.cwd, SessionManager.open(f.sessionManager.getSessionFile()), client, JSON.stringify, 0);
  f.fire("session_start", {});
  t.mock.timers.tick(24_999);
  await flush();
  assert.equal(admissions, 1);
  // The timer receipt must preserve evidence already collected for the next attempt.
  record("retry", false);
  const ownerReads = t.mock.method(f.sessionManager, "getBranch").mock;
  t.mock.timers.tick(1);
  await flush();
  assert.equal(timerCallbacks, 1);
  assert.equal(f.reviews().filter(r => r.review?.actionable).length, 1);
  assert.equal(admissions, 2);
  assert.equal(f.requests.length, 1);
  for (const { session, reads } of unrelated) {
    assert.equal(reads.callCount(), 0);
    assert.equal(session.requests.length, 0);
    assert.equal(session.messages.length, 0);
  }
  t.diagnostic(`${unrelatedCount} unrelated sessions: ${timerCallbacks} timer callback, ${ownerReads.callCount()} owner branch reads, 0 unrelated branch reads, 1 admission, 1 model request, 1 recommendation`);
  const status = (await run({ id, action: "status" })).content[0].text;
  assert.match(status, /Watcher refused the connection/);
  assert.match(status, /Next:/);
  assert.equal(f.messages.length, 0);
  assert.match((await run({ id, action: "attempt", toolCallId: "retry", observation: "Watcher reconnected" })).content[0].text, /attempted/);
  record("failed-again", true);
  await run({ id, action: "attempt", toolCallId: "failed-again", observation: "Watcher refused the connection" });
  t.mock.timers.tick(45_000);
  await flush();
  assert.equal(f.reviews().filter(r => r.review?.actionable).length, 1);
  assert.equal(admissions, 2);
  record("different-failure", true);
  await run({ id, action: "attempt", toolCallId: "different-failure", observation: "The event stream stopped" });
  await flush();
  assert.equal(admissions, 3);
  assert.equal(f.requests.length, 2);
  assert.match(JSON.stringify(f.requests[1].messages), /priorRemedies/);
  assert.equal(f.reviews().filter(r => r.review?.actionable).length, 1, "the same remedy does not become actionable for different evidence");
  assert.equal(f.reviews().at(-1).review?.repeated, true);
  record("connected", false);
  await run({ id, action: "attempt", toolCallId: "connected", observation: "Connected" });
  record("stage", false);
  assert.match((await run({ id, action: "verify", toolCallId: "stage", observation: "Build finished" })).content[0].text, /verified/);
  t.mock.timers.tick(90_000);
  await flush();
  assert.equal(admissions, 3);
  f.fire("session_shutdown", {});
  for (const { session } of unrelated) session.fire("session_shutdown", {});
});

test("disabled follow-up drops queued steering; a recovered attempt cancels its recheck", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  let resume;
  const held = new Promise(resolve => { resume = resolve; });
  const f = fixture(t, "commitment-followup", { role: async () => {
    await held;
    return { model: "test/model", instructions: "Diagnose", revision: "r1" };
  } }, JSON.stringify, 0);
  const tool = p => f.tools.get("supervisor_followup").execute("id", p, undefined, undefined, f.ctx);
  const accepted = await tool({ action: "accept", recovery: "Reconnect", verification: "Read stage" });
  const id = accepted.content[0].text.split(" ")[0];
  const attempt = async (call, isError) => {
    f.sessionManager.appendMessage({ role: "toolResult", toolCallId: call, toolName: "read", isError,
      content: [{ type: "text", text: call }], timestamp: Date.now() });
    await tool({ id, action: "attempt", toolCallId: call, observation: call });
  };
  await attempt("offline", true);
  f.settings(true, []);
  resume();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(45_000);
  assert.equal(f.requests.length, 0);
  assert.equal(f.messages.length, 0);
  f.settings(true);
  await attempt("new failure", true);
  await attempt("recovered", false);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(45_000);
  assert.equal(f.messages.length, 0);
  f.fire("session_shutdown", {});
});
