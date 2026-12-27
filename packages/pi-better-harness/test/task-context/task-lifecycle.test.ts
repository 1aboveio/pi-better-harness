import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../../extensions/task-context/index.js";
import { OUTCOME_ENTRY } from "../../extensions/task-context/outcome-state.js";
import { planClearEntry } from "../../extensions/task-context/plan-state.js";
import { EXTENSION_NAME as TODO_ENTRY } from "../../extensions/task-context/types.js";

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "todo-lifecycle-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const entries: any[] = [];
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const events = new EventEmitter();
  let active = ["read"];
  let turns = 0;
  const ctx: any = { cwd: dir, mode: "print", hasUI: false, sessionManager: { getBranch: () => entries }, ui: { setWidget() {}, setStatus() {}, notify() {} } };
  extension({
    events,
    registerTool(tool: any) { tools.set(tool.name, tool); active.push(tool.name); },
    registerCommand() {},
    on(name: string, handler: any) { hooks.set(name, handler); },
    appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => { active = names; },
    sendMessage() { turns++; }, sendUserMessage() { turns++; },
  } as any);
  t.after(async () => {
    await hooks.get("session_shutdown")({}, ctx);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  await hooks.get("session_start")({}, ctx);
  const update = (input: unknown) => tools.get("update_todo").execute("update", input, undefined, undefined, ctx);
  const get = async () => (await tools.get("get_todo").execute("get", {}, undefined, undefined, ctx)).details;
  const trigger = (action: string, status: string) => {
    entries.push({ type: "custom", customType: "pi-better-goal", data: { kind: "set", goal: { goalId: "goal-one", objective: "Original user invocation", status } } });
    events.emit("pi-better-harness:task-context", { action, goalId: "goal-one", objective: "Original user invocation" });
  };
  return { entries, ctx, hooks, update, get, trigger, turns: () => turns };
}

test("refining a Goal outcome preserves its binding; branch restore reconciles completion", async t => {
  const f = await fixture(t);
  f.trigger("start", "active");
  await f.update({ outcome: { objective: "Customers can complete checkout", doneWhen: ["A payment succeeds"] } });
  assert.equal((await f.get()).outcome.goalId, "goal-one");
  f.trigger("pause", "paused");
  assert.equal((await f.get()).outcome.status, "paused");
  assert.match(f.hooks.get("before_agent_start")({}, f.ctx).message.content, /Goal \(paused\)/);
  f.trigger("resume", "active");
  assert.deepEqual((await f.get()).outcome.doneWhen, ["A payment succeeds"]);
  f.trigger("start", "active");
  assert.equal((await f.get()).outcome.objective, "Customers can complete checkout", "a replayed trigger must not replace the refined outcome");
  f.trigger("complete", "complete");
  await f.hooks.get("session_tree")({}, f.ctx);
  assert.equal((await f.get()).outcome.status, "complete");
  assert.match(f.hooks.get("before_agent_start")({}, f.ctx).message.content, /Goal \(complete\)/);
  assert.equal(f.turns(), 0, "restoring task memory must not start or resume an agent turn");
});

test("an old Goal cannot pause the unrelated task restored from a legacy switch", async t => {
  const f = await fixture(t);
  f.trigger("start", "active");
  await f.update({ todo: [{ id: "checkout", step: "Verify checkout", status: "completed" }] });
  assert.equal((await f.get()).outcome.status, "active", "checklist completion is not outcome completion");
  f.entries.push({ type: "custom", customType: TODO_ENTRY, data: planClearEntry() }, {
    type: "custom", customType: OUTCOME_ENTRY, data: { version: 1, newTask: true,
      outcome: { objective: "Investigate refunds", status: "active" },
      detached: { goalId: "goal-one", openSteps: [], ledgerId: null } },
  });
  await f.hooks.get("session_tree")({}, f.ctx);
  const task = await f.get();
  assert.equal(task.outcome.goalId, undefined);
  assert.equal(task.hasPlan, false);
  f.trigger("pause", "paused");
  assert.equal((await f.get()).outcome.status, "active");
  assert.equal((await f.get()).outcome.objective, "Investigate refunds");
});

test("a rejected checklist or workflow operation cannot partially replace the outcome", async t => {
  const f = await fixture(t);
  await f.update({ outcome: { objective: "Deliver checkout", boundaries: ["No production writes"] }, todo: [{ step: "Build", status: "in_progress" }] });
  const before = await f.get();
  const count = f.entries.length;
  await assert.rejects(f.update({ newTask: true, outcome: { objective: "Uncommitted change" }, todo: [{ step: "", status: "pending" }] }));
  await assert.rejects(f.update({ outcome: { objective: "Uncommitted change" }, workflow: { path: join(f.ctx.cwd, "missing.json"), revision: 1 } }));
  assert.equal(f.entries.length, count);
  assert.deepEqual(await f.get(), before);
});
