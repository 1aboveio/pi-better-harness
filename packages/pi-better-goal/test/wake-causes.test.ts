import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import extension, { loadGoalExtension, toolContext } from "./extension-fixture.js";
import { currentContinuationState, currentGoalSnapshot } from "../src/goal-state.js";
import { TASK_CONTEXT_EVENT } from "../src/task-context.js";

async function session(t: TestContext, name = "owner", factory = extension) {
  const entries: unknown[] = [];
  const handlers = new Map<string, Function>();
  const tools = new Map<string, ToolDefinition>();
  const events = new EventEmitter();
  const sends: string[] = [];
  const ctx = { cwd: process.cwd(), isIdle: () => true, hasUI: false,
    sessionManager: { getBranch: () => entries, getSessionId: () => name },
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
  await fire("goal", "Diagnose a failure");
  const id = currentGoalSnapshot(ctx)!.goalId;
  const settle = async (value: string) => {
    await fire("agent_end", { messages: [{ role: "toolResult", toolName: "codemode", content: [{ type: "text", text: value }] }] });
    await fire("agent_settled");
    t.mock.timers.tick(610_000);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { sends, fire, settle, events, state: () => currentContinuationState(ctx, id),
    declare: (nextAction: string) => tools.get("update_goal")!.execute("next", { status: "continue", nextAction }, undefined, undefined, toolContext(ctx)) };
}

test("idle alone cannot restart a Goal, manual recovery and a declared action each run once", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = await session(t);
  await h.fire("agent_start");
  await h.settle("waiting 2.7s");
  assert.equal(h.sends.length, 1);
  await h.fire("goal", "resume");
  assert.equal(h.sends.length, 2);
  await h.fire("agent_start");
  await h.declare("Inspect the failed build");
  await h.settle("waiting 3.1s");
  assert.equal(h.sends.length, 3);
  assert.match(h.sends[2]!, /Inspect the failed build/);
  await h.fire("agent_start");
  await h.declare("Check that same build again");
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