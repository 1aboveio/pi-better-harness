import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import extension, { loadGoalExtension, toolContext } from "./extension-fixture.js";
import { continuationStateEntry, createContinuationState, currentContinuationState, currentGoalSnapshot } from "../src/goal-state.js";
import { GOAL_DECISION_ENTRY, readGoalDecision, replayGoalDecision } from "../src/decision.js";
import { TASK_CONTEXT_EVENT } from "../src/task-context.js";
import { checkTodoScope, createScope, recordAction, recordObservation, reviseObjective, SCOPE_ENTRY } from "../src/scope.js";
import { EXTENSION_NAME } from "../src/types.js";

async function session(t: TestContext, name = "owner", factory = extension, saved?: unknown[], allEntries?: unknown[]) {
  const entries: unknown[] = saved?.slice() ?? [];
  const handlers = new Map<string, Function>();
  const tools = new Map<string, ToolDefinition>();
  const events = new EventEmitter();
  const sends: string[] = [];
  const ctx = { cwd: process.cwd(), isIdle: () => true, hasUI: false,
    sessionManager: { getBranch: () => entries, getEntries: () => allEntries ?? entries, getSessionId: () => name },
    ui: { notify() {}, setWidget() {}, setStatus() {} } } as unknown as ExtensionContext;
  factory({ events, getCommands: () => [],
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    on: (key: string, handler: Function) => handlers.set(key, handler),
    registerCommand: (key: string, cmd: { handler: Function }) => handlers.set(key, cmd.handler),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    sendMessage: (m: {content: string}) => sends.push(m.content),
  } as unknown as ExtensionAPI);
  const fire = (key: string, payload: unknown = {}) => handlers.get(key)!(payload, ctx);
  t.after(async () => { await fire("session_shutdown"); });
  await fire("session_start");
  if (!saved) await fire("goal", "Diagnose a failure");
  const id = currentGoalSnapshot(ctx)!.goalId;
  const settle = async (value: string) => {
    await fire("agent_end", { messages: [{ role: "toolResult", toolName: "codemode", content: [{ type: "text", text: value }] }] });
    await fire("agent_settled");
    t.mock.timers.tick(610_000);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { sends, fire, settle, events, entries, state: () => currentContinuationState(ctx, id), goal: () => currentGoalSnapshot(ctx),
    decision: () => readGoalDecision({ events } as unknown as ExtensionAPI, ctx),
    update: (input: unknown) => tools.get("update_goal")!.execute("scope", input, undefined, undefined, toolContext(ctx)),
    declare: (readPath: string) => tools.get("update_goal")!.execute("next", { status: "continue", nextAction: `Read ${readPath}`,
      scopeAction: { kind: "validate", criterionId: "objective", gap: "The failed build has not been inspected.",
        smallestAction: `Read ${readPath}`, verification: { readPath }, returnCondition: "the failed build output identifies the failing step." },
    }, undefined, undefined, toolContext(ctx)) };
}

test("scope comparison replays the launch decision without dispatch and preserves a paused Goal and its receipt", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const enforced = await session(t);
  await enforced.fire("agent_start");
  await enforced.declare("build.log");
  await enforced.settle("Build failed");
  assert.equal(enforced.state()?.wake?.sends, 1);
  await enforced.fire("goal", "pause");
  const { default: compare } = await loadGoalExtension({ PI_BETTER_GOAL_SCOPE_MODE: "compare" });
  const replay = await session(t, "owner", compare, enforced.entries);
  const before = replay.entries.length;
  const launch = { toolName: "bg_task_spawn", input: { command: "true" } };
  assert.match((await replay.fire("tool_call", launch)).reason, /read-only/);
  assert.equal(replay.goal()?.status, "paused");
  assert.deepEqual(replay.state()?.wake?.used, ["declared"]);
  assert.equal(replay.state()?.wake?.sends, 1);
  assert.equal(replay.entries.length, before);
  await replay.settle("Same build result");
  assert.deepEqual(replay.sends, []);

  const fresh = await session(t, "other", compare);
  const entries = fresh.entries.length;
  const invalid = await fresh.update({ status: "continue", nextAction: "Migrate test framework" });
  assert.match(JSON.stringify(invalid.content), /legacy would allow.*Candidate:/);
  const valid = await fresh.declare("build.log");
  assert.match(JSON.stringify(valid.content), /legacy would allow.*Candidate: allow/);
  assert.equal(fresh.entries.length, entries, "comparison writes no action or receipt");
  await fresh.settle("Build failed");
  assert.equal(fresh.sends.length, 1, "only the original kickoff ran");
});

test("a launch admission survives reload, binds its arguments and is consumed once", async t => {
  const h = await session(t);
  await h.fire("agent_start");
  const scopeAction = { kind: "dispatch", criterionId: "objective", gap: "The failing exit path has not been verified.",
    smallestAction: "Run the existing build check in the background once", returnCondition: "the build result is recorded",
    dispatch: { tool: "bg_task_spawn", arguments: { command: "true" } } };
  const launch = { toolName: "bg_task_spawn", input: { command: "true" } };
  assert.equal((await h.fire("tool_call", launch)).block, true);
  assert.deepEqual((await h.update({ status: "check", scopeAction })).details, { ok: true });
  const restarted = await session(t, "owner", extension, h.entries);
  await restarted.fire("agent_start");
  assert.equal((await restarted.fire("tool_call", { ...launch, input: { command: "false" } })).block, true);
  assert.equal(await restarted.fire("tool_call", launch), undefined);
  const restoredClaim = await session(t, "owner", extension, restarted.entries);
  assert.match((await restoredClaim.fire("tool_call", launch)).reason, /already claimed/);
  const rewound = await session(t, "owner", extension, h.entries, restarted.entries);
  assert.match((await rewound.fire("tool_call", launch)).reason, /already claimed/);
  const clone = await session(t, "clone", extension, h.entries);
  assert.equal((await clone.fire("tool_call", launch)).block, true);
  const another = await restoredClaim.update({ status: "check", scopeAction: { ...scopeAction, kind: "validate", dispatch: undefined,
    smallestAction: "Read check.log", verification: { readPath: "check.log" } } });
  assert.match(JSON.stringify(another.content), /already has an admitted action/);
});

test("a validation label recorded by an earlier build can neither bind Todo nor wake after reload", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const old = await session(t);
  const goal = old.goal()!;
  const migration = "Move the whole suite to a new framework";
  const prior = recordAction(createScope(goal.goalId, goal.objective), {
    kind: "validate", criterionId: "objective", gap: "Raise coverage", smallestAction: migration, returnCondition: "the new suite passes",
  });
  assert.match(checkTodoScope(prior, [{ text: migration, reopened: false }]) ?? "", /needs an accepted criterion/);
  old.entries.push({ type: "custom", customType: SCOPE_ENTRY, data: prior }, { type: "custom", customType: EXTENSION_NAME,
    data: continuationStateEntry({ ...createContinuationState(goal.goalId), wake: {
      sends: 0, used: [], nextAction: migration, nextActionScope: { revision: 1, criterionId: "objective" },
    } }) });
  const restored = await session(t, "owner", extension, old.entries);
  for (const view of [restored.decision(), replayGoalDecision(old.entries as Parameters<typeof replayGoalDecision>[0])?.decision]) {
    assert.equal(view?.actionKey, undefined);
    assert.doesNotMatch(view!.nextAction, /new framework/);
  }
  await restored.settle("No build result yet");
  assert.deepEqual(restored.sends, []);
  assert.equal(restored.state()?.wake?.sends, 0);
  assert.deepEqual((await restored.declare("build.log")).details, { ok: true });
});

test("scope decisions keep a valid follow-up ready until its criterion has fresh passing evidence", async t => {
  const started = await session(t);
  const h = await session(t, "owner", extension, started.entries);
  assert.deepEqual((await h.declare("build.log")).details, { ok: true });
  const ready = h.decision();
  assert.equal(ready?.actionKey, "declared");
  assert.equal(ready?.nextAction, "Read build.log");

  const { default: compare } = await loadGoalExtension({ PI_BETTER_GOAL_SCOPE_MODE: "compare" });
  const compared = await session(t, "owner", compare, h.entries);
  assert.equal(compared.decision()?.actionKey, undefined);
  assert.deepEqual(compared.sends, []);

  h.entries.push({ type: "message", id: "build", message: { role: "toolResult", toolName: "read",
    content: [{ type: "text", text: "Build verified" }] } });
  assert.deepEqual((await h.update({ status: "observe", observation: {
    criterionId: "objective", evidenceRef: "build", excerpt: "Build verified", outcome: "passed",
  } })).details, { ok: true });
  const branch = h.entries as Parameters<typeof replayGoalDecision>[0];
  const lastDecision = branch.slice().reverse().find(entry => entry.customType === GOAL_DECISION_ENTRY);
  assert.equal(h.decision()?.actionKey, undefined);
  assert.equal(replayGoalDecision(branch)?.decision.actionKey, undefined);
  // A session can stop after persisting proof but before writing the updated decision.
  assert.equal(replayGoalDecision(branch.filter(entry => entry !== lastDecision))?.decision.actionKey, undefined);
});

test("an objective edit needs new evidence while keeping the stable criterion ID", () => {
  const initial = createScope("goal", "Verify staging refresh");
  const revised = reviseObjective(initial, "Verify production refresh");
  const result = (id: string) => ({ type: "message", id, message: { role: "toolResult", toolName: "read",
    content: [{ type: "text", text: "Nickname persisted" }] } });
  const entries = [{ type: "custom", customType: SCOPE_ENTRY, data: initial }, result("staging"),
    { type: "custom", customType: SCOPE_ENTRY, data: revised }, result("production")] as unknown as Parameters<typeof recordObservation>[1];
  const observe = (evidenceRef: string) => recordObservation(revised, entries, {
    criterionId: "objective", evidenceRef, excerpt: "Nickname persisted", outcome: "passed",
  });
  assert.match(observe("staging") as string, /after the objective changed/);
  const observation = observe("production");
  assert.equal(typeof observation, "object");
  assert.deepEqual(typeof observation === "object" && observation.requirements[0]?.observation, { outcome: "passed", evidenceRef: "production" });
});

test("idle alone cannot restart a Goal, manual recovery and a declared action each run once", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = await session(t);
  await h.fire("agent_start");
  await h.settle("waiting 2.7s");
  assert.equal(h.sends.length, 1);
  await h.fire("goal", "resume");
  assert.equal(h.sends.length, 2);
  await h.fire("agent_start");
  await h.declare("build.log");
  await h.settle("waiting 3.1s");
  assert.equal(h.sends.length, 3);
  assert.match(h.sends[2]!, /Read build\.log/);
  await h.fire("agent_start");
  await h.declare("retry.log");
  await h.settle("waiting 0.5s");
  assert.equal(h.sends.length, 3);
});

async function runChangingSteps(h: Awaited<ReturnType<typeof session>>, steps: number) {
  const ids = Array.from({ length: steps }, (_, i) => `step-${i}`);
  let turn = 0;
  h.events.on(TASK_CONTEXT_EVENT, req => {
    if (req.action === "continuation") Object.assign(req, { readyStepIds: [ids[turn]], openStepIds: ids });
  });
  for (; turn < steps; turn++) {
    await h.fire("agent_start");
    await h.settle(`${turn % 2 ? "A" : "B"} wall time ${turn}`);
  }
}

for (const [retries, limit, expected] of [
  ["3", undefined, 3],
  ["3", "invalid", 3],
  ["3", "0", 0],
  ["3", "1.0000000000000001", 3],
  ["3", "9007199254740994", 3],
  ["9007199254740994", undefined, 10],
  ["30e-1", undefined, 3],
] as const) {
  test(`automatic send limit ${limit ?? "unset"} allows ${expected} sends with a configured retry limit of ${retries}`, async t => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const { default: factory } = await loadGoalExtension({
      PI_BETTER_GOAL_MAX_NO_PROGRESS_RETRIES: retries,
      ...(limit !== undefined && { PI_BETTER_GOAL_MAX_AUTOMATIC_CONTINUATIONS: limit }),
    });
    const h = await session(t, "owner", factory);
    await runChangingSteps(h, expected + 1);
    assert.equal(h.sends.length, 1 + expected);
    assert.equal(h.state()?.blocked, true);
    assert.equal(h.state()?.noProgressRetries, 0);
    assert.equal(h.state()?.wake?.reason, "Automatic continuation limit reached");
    await h.fire("goal", "resume");
    assert.equal(h.sends.length, 2 + expected, "manual resume remains available");
  });
}

for (const count of [1, 16]) test(`volatile evidence respects the ceiling with ${count} unrelated sessions`, async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = await session(t);
  const others = await Promise.all(Array.from({length: count}, (_, i) => session(t, `other-${i}`)));
  let unrelated = 0;
  for (const other of others) other.events.on(TASK_CONTEXT_EVENT, req => { if (req.action === "continuation") unrelated++; });
  await runChangingSteps(h, 11);
  assert.equal(h.sends.length, 11);
  assert.equal(h.state()?.wake?.sends, 10);
  assert.equal(h.state()?.noProgressRetries, 0);
  assert.equal(h.state()?.blocked, true);
  assert.equal(unrelated, 0);
  assert.ok(others.every(o => o.sends.length === 1));
});