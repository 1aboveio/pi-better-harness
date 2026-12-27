import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { createGoalSnapshot, goalSetEntry, goalWithStatus } from "pi-better-goal/src/goal-state.ts";
import { requestTaskContext } from "pi-better-goal/src/task-context.ts";
import extension from "../../extensions/task-context/index.js";
import { defineWorkflow, DYNAMIC_ENTRY } from "../../extensions/task-context/dynamic-workflow.js";
import { OUTCOME_ENTRY } from "../../extensions/task-context/outcome-state.js";
import { planSetEntry, replacePlan } from "../../extensions/task-context/plan-state.js";
import { EXTENSION_NAME as TODO_ENTRY } from "../../extensions/task-context/types.js";
import { WORKFLOW_PLAN_ENTRY } from "../../extensions/task-context/workflow-plan.js";

async function fixture(t: TestContext, events = createEventBus()) {
  const manager = SessionManager.inMemory();
  const goal = createGoalSnapshot("Deliver checkout");
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const ctx = { cwd: process.cwd(), mode: "print", hasUI: false, sessionManager: manager };
  const pi = {
    events,
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    on(name: string, handler: any) { hooks.set(name, handler); },
    appendEntry: manager.appendCustomEntry.bind(manager),
    sendMessage: t.mock.fn(),
    sendUserMessage: t.mock.fn(),
  };
  extension(pi as any);
  t.after(() => hooks.get("session_shutdown")({}, ctx));
  await hooks.get("session_start")({}, ctx);
  return {
    ctx, manager, goal, pi,
    reminder: () => hooks.get("before_agent_start")({ systemPrompt: "" }, ctx)?.message,
    async compact(firstKept: string | null = null) {
      manager.appendCompaction("Conversation summary only", firstKept, 1_000);
      await hooks.get("session_compact")({ reason: "threshold", willRetry: false }, ctx);
    },
    update: (input: unknown) => tools.get("update_todo").execute("", input, undefined, undefined, ctx),
    start() {
      manager.appendCustomEntry("pi-better-goal", goalSetEntry(goal, "command"));
      requestTaskContext(pi, "start", goal);
    },
    request: (target = goal) => requestTaskContext(pi, "continuation", target),
    restore: () => hooks.get("session_tree")({}, ctx),
  };
}

test("the next prompt restores the unfinished Todo and Goal only when absent from active context", async t => {
  const f = await fixture(t);
  f.start();
  await f.update({ todo: [{ step: "Verify payments", status: "in_progress" }] });
  const first = f.reminder();
  f.manager.appendCustomMessageEntry(first.customType, first.content, first.display, first.details);
  assert.equal(f.reminder(), undefined);
  await f.compact();
  const restored = f.reminder();
  assert.equal(restored.display, false);
  assert.match(restored.content, /Deliver checkout/);
  assert.match(restored.content, /\[in_progress\] Verify payments/);
  f.manager.appendCustomMessageEntry(restored.customType, restored.content, restored.display, restored.details);
  assert.equal(f.reminder(), undefined);
  await f.update({ todo: [{ step: "Verify payments", status: "completed" }] });
  assert.equal(f.reminder(), undefined);
  await f.compact();
  assert.doesNotMatch(f.reminder().content, /Verify payments/);
});

test("reminder deduplication follows the latest context edit on the current branch", async t => {
  const f = await fixture(t);
  f.start();
  const goal = f.reminder();
  await f.update({ todo: [{ step: "Verify payments", status: "in_progress" }] });
  const first = f.reminder();
  const id = f.manager.appendCustomMessageEntry(first.customType, first.content, first.display, first.details);
  f.manager.appendContextEdit(id, null);
  assert.equal(f.reminder()?.content, first.content, "an omitted reminder is absent from model context");
  f.manager.appendContextEdit(id, { content: goal.content });
  const restored = f.reminder();
  assert.match(restored.content, /Verify payments/);
  assert.doesNotMatch(restored.content, /Deliver checkout/);
  f.manager.appendContextEdit(id, { content: [{ type: "text", text: restored.content }] });
  assert.equal(f.reminder()?.content, goal.content, "a retained Todo needs only its Goal restored");
  f.manager.appendContextEdit(id, { content: `Shorter goal\n${restored.content}` });
  assert.equal(f.reminder()?.content, goal.content, "a shorter Goal moves the Todo boundary");
  f.manager.branch(id);
  await f.restore();
  assert.equal(f.reminder(), undefined, "another branch still sees the original reminder");
});

test("compaction that keeps a progress update restores only the missing Goal", async t => {
  const f = await fixture(t);
  f.start();
  const goal = f.reminder();
  f.manager.appendCustomMessageEntry(goal.customType, goal.content, goal.display, goal.details);
  await f.update({ todo: [{ step: "Verify payments", status: "in_progress" }] });
  const todo = f.reminder();
  assert.match(todo.content, /Verify payments/);
  const kept = f.manager.appendCustomMessageEntry(todo.customType, todo.content, todo.display, todo.details);
  await f.compact(kept);
  const restored = f.reminder();
  assert.equal(restored.content, goal.content);
  f.manager.appendCustomMessageEntry(restored.customType, restored.content, restored.display, restored.details);
  assert.equal(f.reminder(), undefined);
});

test("a standalone Todo can be recovered without a Goal and stops after clearing", async t => {
  const f = await fixture(t);
  await f.update({ todo: [{ step: "Await approval", status: "blocked" }] });
  await f.compact();
  const reminder = f.reminder();
  assert.match(reminder?.content ?? "", /\[blocked\] Await approval/);
  f.manager.appendCustomMessageEntry(reminder.customType, reminder.content, reminder.display, reminder.details);
  assert.equal(f.reminder(), undefined);
  await f.update({ todo: [] });
  assert.equal(f.reminder(), undefined);
});

test("projects stable IDs, open statuses, and dependency readiness without writing or waking", async t => {
  const f = await fixture(t);
  f.start();
  const todo = [
    { id: "schema", step: "Check schema", status: "completed" },
    { id: "payments", step: "Import payments", status: "pending", dependsOn: ["schema"] },
    { id: "approval", step: "Await approval", status: "blocked" },
    { id: "gateway", step: "Build gateway", status: "in_progress" },
    { id: "join", step: "Verify checkout", status: "pending", dependsOn: ["approval", "gateway"] },
  ];
  await f.update({ todo });
  await f.restore();
  const entries = structuredClone(f.manager.getEntries());
  const result = f.request();
  assert.deepEqual(result, {
    action: "continuation", goalId: f.goal.goalId, enabled: true,
    readyStepIds: ["payments"], openStepIds: ["payments", "approval", "gateway", "join"], allStepsComplete: false,
  });
  result.readyStepIds!.push("changed-by-caller");
  assert.deepEqual(f.request().readyStepIds, ["payments"]);
  assert.deepEqual(f.manager.getEntries(), entries);
  assert.equal(f.pi.sendMessage.mock.callCount(), 0);
  assert.equal(f.pi.sendUserMessage.mock.callCount(), 0);

  await f.update({ todo: todo.map(step => step.id === "payments" ? { ...step, status: "completed" } : step) });
  assert.deepEqual(f.request().readyStepIds, []);
  assert.deepEqual(f.request().openStepIds, ["approval", "gateway", "join"]);
  await f.update({ todo: todo.map(step => step.id === "join" ? step : { ...step, status: "completed" }) });
  assert.deepEqual(f.request().readyStepIds, ["join"]);
  await f.update({ todo: todo.map(step => ({ ...step, status: "completed" })) });
  assert.deepEqual(f.request(), {
    action: "continuation", goalId: f.goal.goalId, enabled: true,
    readyStepIds: [], openStepIds: [], allStepsComplete: true,
  });
});

test("omits Todo evidence without a matching active Goal and stable IDs", async t => {
  const f = await fixture(t);
  const absent = { action: "continuation", goalId: f.goal.goalId, enabled: true };
  const todo = [{ id: "verify", step: "Verify checkout", status: "pending" }];
  await f.update({ goal: { objective: "Deliver checkout" }, todo });
  assert.deepEqual(f.request(), absent, "an unbound plan does not qualify");
  f.start();
  assert.deepEqual(f.request().readyStepIds, ["verify"]);
  assert.deepEqual(f.request({ ...f.goal, goalId: "unrelated" }), { ...absent, goalId: "unrelated" });

  const paused = goalWithStatus(f.goal, "paused");
  f.manager.appendCustomEntry("pi-better-goal", goalSetEntry(paused, "command"));
  assert.deepEqual(f.request(), absent, "a stale active snapshot does not qualify");
  f.manager.appendCustomEntry("pi-better-goal", goalSetEntry(f.goal, "command"));
  f.ctx.sessionManager = SessionManager.inMemory();
  assert.deepEqual(f.request(), absent, "a replaced session cannot access the prior plan");
  f.ctx.sessionManager = f.manager;

  for (const step of ["Check checkout", "Confirm checkout"]) {
    await f.update({ todo: [...todo, { step, status: "pending" }] });
    assert.deepEqual(f.request(), absent, "generated IDs make the projection unavailable even after rewording");
  }
  f.manager.appendCustomEntry(TODO_ENTRY, planSetEntry(replacePlan(null, [
    { id: "verify-refunds", step: "Verify refunds", status: "pending" },
  ])));
  f.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, newTask: true,
    outcome: { objective: "Investigate refunds", status: "active" } });
  await f.restore();
  assert.deepEqual(f.request(), absent, "a detached plan does not qualify");
});

test("omits skill-owned, bound, and dynamic workflow plans", async t => {
  const f = await fixture(t);
  f.start();
  await f.update({ todo: [{ id: "verify", step: "Verify checkout", status: "pending" }] });
  const absent = { action: "continuation", goalId: f.goal.goalId, enabled: true };
  const checkWorkflow = () => {
    assert.deepEqual(f.request(), absent);
    assert.doesNotMatch(f.reminder().content, /Verify checkout/);
  };
  f.manager.appendCustomEntry("pi-better-workflow", {
    version: 1, kind: "set", owner: { name: "resolve-issues", planOwner: "workflow" },
  });
  checkWorkflow();
  f.manager.appendCustomEntry("pi-better-workflow", { version: 1, kind: "clear" });
  f.manager.appendCustomEntry(WORKFLOW_PLAN_ENTRY, {
    version: 1, kind: "set", owner: "resolve-issues", path: "unused.json", runId: "run",
  });
  checkWorkflow();
  f.manager.appendCustomEntry(WORKFLOW_PLAN_ENTRY, { version: 1, kind: "clear" });
  f.manager.appendCustomEntry(DYNAMIC_ENTRY, { version: 1, pending: true });
  await f.restore();
  checkWorkflow();
  const run = defineWorkflow({ objective: f.goal.objective, goalId: f.goal.goalId, criteria: ["Checkout succeeds"],
    steps: [{ id: "workflow-verify", title: "Verify workflow", output: "Verified checkout" }] }, []);
  f.manager.appendCustomEntry(DYNAMIC_ENTRY, { version: 1, run });
  await f.restore();
  checkWorkflow();
  f.manager.appendCustomEntry(DYNAMIC_ENTRY, { version: 1, clear: true });
  await f.restore();
  assert.deepEqual(f.request().readyStepIds, ["verify"]);
  assert.match(f.reminder().content, /\[pending\] Verify checkout/);
});

test("continuation and prompt reminders read only the matching owner's branch with 1 or 16 unrelated owners", async t => {
  for (const count of [1, 16]) {
    await t.test(`${count} unrelated owners`, async t => {
      const events = createEventBus();
      const sessions = [];
      for (let i = 0; i <= count; i++) {
        const f = await fixture(t, events);
        // Seed and restore directly so setup does not send lifecycle events to other sessions.
        f.manager.appendCustomEntry("pi-better-goal", goalSetEntry(f.goal, "command"));
        await f.restore();
        await f.update({ todo: [{ id: `verify-${i}`, step: "Verify checkout", status: "pending" }] });
        sessions.push(f);
      }
      const reads = sessions.map(f => t.mock.method(f.manager, "getBranch"));
      const contexts = sessions.map(f => t.mock.method(f.manager, "buildSessionProjection"));
      const writes = sessions.map(f => t.mock.method(f.pi, "appendEntry"));
      for (let i = 0; i < 2; i++) assert.deepEqual(sessions[0]!.request().readyStepIds, ["verify-0"]);
      assert.match(sessions[0]!.reminder().content, /Verify checkout/);
      assert.equal(contexts[0]!.mock.callCount(), 1);
      assert.ok(contexts.slice(1).every(read => read.mock.callCount() === 0));
      assert.equal(reads[0]!.mock.callCount(), 1, "only the initial read reconstructs the branch");
      assert.ok(reads.slice(1).every(read => read.mock.callCount() === 0));
      assert.ok(writes.every(write => write.mock.callCount() === 0));
    });
  }
});
