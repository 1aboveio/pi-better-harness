import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createGoalSnapshot, goalSetEntry } from "pi-better-goal/src/goal-state.ts";
import goalExtension from "../../../pi-better-goal/src/index.js";
import extension from "../../extensions/task-context/index.js";
import { planSetEntry, replacePlan } from "../../extensions/task-context/plan-state.js";
import { disposeBackgroundWorkNavigator, ensureBackgroundWorkNavigator, registerBackgroundWorkProvider } from "../../../navigator/index.ts";

async function fixture(t: TestContext, preferences?: { enabled: boolean; display: boolean }, withState = true) {
  const dir = mkdtempSync(join(tmpdir(), "todo-display-hooks-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const settingsPath = join(dir, "settings.json");
  if (preferences) writeFileSync(settingsPath, JSON.stringify({ quietStartup: true, piBetterHarness: { keep: 7, outcomeTodo: { version: 1, ...preferences } } }));
  const goal = createGoalSnapshot("/skill:resolve-issues #42", null);
  const outcome = { objective: "Customers can finish checkout", status: "active", goalId: goal.goalId, doneWhen: ["Payment succeeds"], boundaries: ["No production writes"] };
  const plan = replacePlan(null, [{ step: "Verify checkout", status: "in_progress" }]);
  const entries = [
    { type: "custom", customType: "pi-better-goal", data: goalSetEntry(goal, "command") },
    { type: "custom", customType: "pi-better-harness:outcome", data: { version: 1, outcome } },
    { type: "custom", customType: "pi-better-plan", data: planSetEntry(plan) },
  ];
  if (!withState) entries.length = 0;
  const events = new EventEmitter();
  const settings = new Map<string, any>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const hooks = new Map<string, any>();
  const widgets = new Map<string, any>();
  let active = ["read"];
  const theme = { fg: (_color: string, value: string) => value };
  events.on("harness-settings:register", control => settings.set(control.id, control));
  const ctx: any = { cwd: dir, hasUI: true, mode: "tui", isIdle: () => true, sessionManager: { getBranch: () => entries, getSessionId: () => "display-hooks" }, ui: {
    setStatus() {}, notify() {},
    setWidget(key: string, content: any) { widgets.set(key, content?.({ requestRender() {} }, theme)); },
  } };
  const pi: any = { events,
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    on(name: string, handler: any) { hooks.set(name, handler); },
    appendEntry(customType: string, data: any) { entries.push({ type: "custom", customType, data }); },
    getActiveTools: () => active, setActiveTools: (value: string[]) => { active = value; },
  };
  extension(pi);
  t.after(async () => {
    await hooks.get("session_shutdown")({}, ctx);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  await hooks.get("session_start")({}, ctx);
  return { dir, settingsPath, ctx, entries, goal, outcome, events, settings, tools, commands, hooks, pi, widgets,
    active: () => active, render: (width = 80) => widgets.get("background-work-list").render(width) };
}

test("saved work displays on startup without writing preferences or session entries", async t => {
  const f = await fixture(t);
  const before = structuredClone(f.entries);
  assert.equal(f.settings.has("outcome-todo-display"), false);
  assert.equal(f.settings.has("outcome-todo"), false);
  assert.deepEqual(f.active(), ["read", "update_todo", "get_todo"]);
  assert.equal(existsSync(f.settingsPath), false);
  for (const width of [40, 100]) {
    const lines = f.render(width);
    assert.match(lines[1], /^todo\s+0\/1 complete(?: · ●)?\s+goal active\s+\d+:\d\d$/);
    assert.equal(lines[2], "  Customers can finish checkout");
    assert.ok(lines.every((line: string) => visibleWidth(line) <= width));
    assert.doesNotMatch(lines.join("\n"), /resolve-issues|Outcome \(/);
  }
  assert.deepEqual(f.entries, before);
  await f.commands.get("harness-settings").handler("todo hide", f.ctx);
  assert.deepEqual(f.render(), []);
  await f.commands.get("harness-settings").handler("todo", f.ctx);
  assert.match(f.render().join("\n"), /Customers can finish checkout/,
    "/harness-settings todo reveals the compact overview with its accepted outcome");
});

test("an empty session stays invisible without placeholders, state writes, or implicit Goal ownership", async t => {
  const f = await fixture(t, undefined, false);
  assert.deepEqual(f.render(), []);
  assert.equal(f.entries.length, 0);
  assert.equal(existsSync(f.settingsPath), false);
  const request: any = { action: "inspect", goalId: f.goal.goalId };
  f.events.emit("pi-better-harness:task-context", request);
  assert.equal(request.display, false);
});

test("inspecting Harness availability only reads history for an eligible visual Goal", async t => {
  const f = await fixture(t);
  const history = t.mock.method(f.ctx.sessionManager, "getBranch");
  const inspect = (goalId: string, width?: number) => {
    const request: any = { action: "inspect", goalId, width };
    f.events.emit("pi-better-harness:task-context", request);
    assert.equal(request.enabled, true);
    return request.display;
  };
  for (let turn = 0; turn < 16; turn++) assert.equal(inspect(f.goal.goalId), false);
  f.ctx.hasUI = false;
  assert.equal(inspect(f.goal.goalId, 80), false);
  f.ctx.hasUI = true;
  assert.equal(inspect("unrelated", 80), false);
  assert.equal(history.mock.callCount(), 0);
  assert.equal(inspect(f.goal.goalId, 80), true);
  assert.equal(history.mock.callCount(), 1);
});

test("legacy display and tool flags cannot prevent saving or displaying a Goal", async t => {
  for (const display of [false, true]) for (const enabled of [false, true]) {
    await t.test(`display ${display}, hooks ${enabled}`, async t => {
      const f = await fixture(t, { display, enabled });
      const request: any = { action: "inspect", goalId: f.goal.goalId, width: 80 };
      f.events.emit("pi-better-harness:task-context", request);
      assert.equal(request.enabled, true);
      assert.equal(request.display, true);
      assert.equal(f.active().includes("update_todo"), true);
      assert.equal(f.render().length > 0, true);
      await f.tools.get("update_todo").execute("", { outcome: { objective: "Updated accepted outcome" } }, undefined, undefined, f.ctx);
      const update = f.hooks.get("before_agent_start")({}, f.ctx);
      assert.match(update.message.content, /Updated accepted outcome/);
    });
  }
});

test("display changes preserve hooks and unrelated preferences, and hidden Todo releases Goal ownership", async t => {
  const f = await fixture(t, { display: true, enabled: true });
  const originalSettings = readFileSync(f.settingsPath, "utf8");
  const inspect = (goalId = f.goal.goalId) => {
    const request: any = { action: "inspect", goalId, width: 80 };
    f.events.emit("pi-better-harness:task-context", request);
    return request;
  };
  assert.equal(inspect().display, true);
  assert.equal(inspect("another").display, false);
  await f.commands.get("harness-settings").handler("todo hide", f.ctx);
  assert.deepEqual(f.render(), []);
  assert.equal(inspect().display, false);
  await f.commands.get("harness-settings").handler("todo show", f.ctx);
  assert.equal(inspect().display, true);
  assert.equal(readFileSync(f.settingsPath, "utf8"), originalSettings);
});

test("both real extensions hand the clock back across narrow resize boundaries", async t => {
  const f = await fixture(t, { display: true, enabled: false });
  f.entries.push({ type: "custom", customType: "pi-better-goal", data: goalSetEntry({ ...f.goal, objective: "Original resume trigger" }, "command") });
  const goalHooks = new Map<string, any>();
  goalExtension({ ...f.pi, on(name: string, handler: any) { goalHooks.set(name, handler); } });
  t.after(async () => {
    f.widgets.get("background-work-list")?.dispose?.();
    await goalHooks.get("session_shutdown")({}, f.ctx);
  });
  await goalHooks.get("session_start")({}, f.ctx);
  for (const width of [40, 17, 40]) {
    const combined = f.render(width).join("\n");
    if (width === 17) {
      assert.match(combined, /^goal active \d+:\d\d/m);
    } else {
      assert.doesNotMatch(combined, /^goal /m);
      assert.match(combined, /active\s+\d+:\d\d/);
    }
    assert.equal((combined.match(/\d+:\d\d/g) ?? []).length, 1, "one shared surface owns the clock at every width");
  }
});

test("Goal, Todo, and background work reuse one native navigator", async t => {
  const f = await fixture(t, { display: true, enabled: false });
  let editorFactory: any;
  f.ctx.ui.getEditorComponent = () => editorFactory;
  f.ctx.ui.setEditorComponent = (factory: any) => { editorFactory = factory; };
  const unregister = registerBackgroundWorkProvider({
    id: "combined-test", label: "Background Tasks", priority: 20,
    visibleCount: () => 1,
    listRows: () => [{ providerId: "combined-test", id: "task-one", name: "Verify shared rendering", status: "running", statusTone: "running", kind: "process", elapsed: "1s", primary: "test", sortStartedAt: 1 }],
    detail: () => null, armCloseLabel: () => "stop", close: id => ({ action: "stopped", providerId: "combined-test", id }),
  });
  t.after(() => { disposeBackgroundWorkNavigator(f.ctx); unregister(); });
  ensureBackgroundWorkNavigator(f.ctx, {
    createDefaultEditor: () => ({ getText: () => "", handleInput() {}, render: () => [], invalidate() {} }),
    isOpenTrigger: data => data === "left", matchKey: (data, key) => data === key,
    truncate: (text, width) => text.slice(0, width),
  });
  const text = f.render().join("\n");
  assert.deepEqual([...f.widgets.keys()], ["background-work-list"], "all panels mount through the shared navigator");
  assert.match(text, /Customers can finish checkout/);
  assert.match(text, /Verify checkout/);
  assert.match(text, /Verify shared rendering/);
});
