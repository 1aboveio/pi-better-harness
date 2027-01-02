import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, TuiAltScreen, VStack, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { createGoalSnapshot, goalSetEntry, goalWithStatus } from "pi-better-goal/src/goal-state.ts";
import { GOAL_PANEL_START_EVENT } from "pi-better-goal/src/task-context.ts";
import goalExtension from "../../../pi-better-goal/src/index.js";
import extension from "../../extensions/task-context/index.js";
import { planSetEntry, replacePlan } from "../../extensions/task-context/plan-state.js";
import { disposeBackgroundWorkNavigator, ensureBackgroundWorkNavigator, registerBackgroundWorkProvider } from "../../../navigator/index.ts";

async function fixture(t: TestContext, preferences?: { enabled: boolean; display: boolean }, withState = true, manager?: SessionManager, withHarness = true) {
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
  const ctx: any = { cwd: dir, hasUI: true, mode: "tui", isIdle: () => true, sessionManager: manager ?? { getBranch: () => entries, getSessionId: () => "display-hooks" }, ui: {
    setStatus() {}, notify() {},
    setWidget(key: string, content: any) { widgets.set(key, content?.({ requestRender() {} }, theme)); },
  } };
  const pi: any = { events,
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    on(name: string, handler: any) { hooks.set(name, handler); },
    appendEntry(customType: string, data: any) {
      if (manager) ctx.sessionManager.appendCustomEntry(customType, data);
      else entries.push({ type: "custom", customType, data });
    },
    getActiveTools: () => active, setActiveTools: (value: string[]) => { active = value; },
    sendMessage() {},
  };
  if (withHarness) extension(pi);
  t.after(async () => {
    await hooks.get("session_shutdown")?.({}, ctx);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  await hooks.get("session_start")?.({}, ctx);
  return { dir, settingsPath, ctx, entries, goal, outcome, events, settings, tools, commands, hooks, pi, widgets, theme,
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

async function mountGoal(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const hooks = new Map<string, any>();
  goalExtension({ ...f.pi, on(name: string, handler: any) { hooks.set(name, handler); } });
  t.after(async () => {
    await hooks.get("session_shutdown")?.({}, f.ctx);
  });
  await hooks.get("session_start")({}, f.ctx);
  return hooks;
}

test("1,000 real layout frames reuse Goal and Todo history on short and long branches", async t => {
  t.mock.method(Date, "now", () => 2_000_000_000_000);
  for (const length of [8, 10_000]) for (const status of ["absent", "active", "complete"] as const) {
    await t.test(`${length} messages, ${status} Goal`, async t => {
      const manager = SessionManager.inMemory();
      let goalReads = 0;
      const initial = createGoalSnapshot("Checkout release", null, Date.now() / 1_000 - 15);
      const goal = status === "complete" ? goalWithStatus(initial, "complete") : initial;
      manager.appendCustomEntry("pi-better-goal", {
        kind: "set",
        get goal() { goalReads++; return status === "absent" ? undefined : goal; },
      });
      if (status !== "absent") {
        manager.appendCustomEntry("pi-better-harness:outcome", { version: 1, outcome: { objective: "Checkout release", status, goalId: goal.goalId } });
      }
      manager.appendCustomEntry("pi-better-plan", planSetEntry(replacePlan(null, [{ step: "Verify checkout", status: "in_progress" }])));
      for (let i = 0; i < length; i++) manager.appendMessage({ role: "user", content: "Checkout details", timestamp: Date.now() });
      const f = await fixture(t, undefined, false, manager);
      await mountGoal(t, f);
      const noop = () => {};
      const terminal: Terminal = {
        columns: 80, rows: 12, kittyProtocolActive: false, write: noop, start: noop, stop: noop,
        drainInput: async () => {}, moveBy: noop, hideCursor: noop, showCursor: noop,
        clearLine: noop, clearFromCursor: noop, clearScreen: noop, setTitle: noop, setProgress: noop,
      };
      const tui = new TuiAltScreen(terminal);
      const panel = f.widgets.get("background-work-list");
      const render = t.mock.method(panel, "render");
      tui.setLayoutRoot(new VStack([panel]));
      tui.start();
      t.after(() => tui.stop());
      tui.renderNow();
      const screen = stripTerminalSequences(tui.getScreenLines().join("\n"));
      assert.match(screen, /Verify checkout/);
      if (status === "absent") assert.doesNotMatch(screen, /goal (active|complete)/);
      else assert.match(screen, new RegExp(`goal ${status}\\s+0:15`));

      render.mock.resetCalls();
      const history = t.mock.method(manager, "getBranch");
      goalReads = 0;
      const start = process.cpuUsage();
      for (let i = 0; i < 1_000; i++) tui.renderNow();
      const cpu = process.cpuUsage(start);
      const counts = { frames: render.mock.callCount(), branchReads: history.mock.callCount(), goalReads };
      t.diagnostic(JSON.stringify({ ...counts, cpuMicros: cpu.user + cpu.system }));
      assert.deepEqual(counts, { frames: 1_000, branchReads: 0, goalReads: 0 });
    });
  }
});

test("Goal and Todo display follows appends, edits, navigation, compaction and session replacement", async t => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const manager = SessionManager.inMemory();
  const root = manager.appendMessage({ role: "user", content: "Previous task", timestamp: now });
  const f = await fixture(t, undefined, false, manager);
  const goalHooks = await mountGoal(t, f);
  const runHook = async (name: string, event = {}) => {
    await f.hooks.get(name)?.(event, f.ctx);
    await goalHooks.get(name)?.(event, f.ctx);
  };
  const goalCommand = (args: string) => f.commands.get("goal").handler(args, f.ctx);
  const todo = (input: unknown) => f.tools.get("update_todo").execute("todo", input, undefined, undefined, f.ctx);
  const checkTodo = async (readPath: string) => {
    const smallestAction = `Read ${readPath}`;
    const result = await f.tools.get("update_goal").execute("check-todo", { status: "check", scopeAction: {
      kind: "validate", criterionId: "objective", gap: "Checkout evidence is missing.", smallestAction,
      verification: { readPath }, returnCondition: "checkout evidence is available for audit.",
    } }, undefined, undefined, f.ctx);
    assert.equal(result.details.ok, true);
  };
  const screen = () => f.render().join("\n");
  assert.deepEqual(f.render(), []);
  await goalCommand("Ship checkout");
  await runHook("agent_start");
  await runHook("agent_settled");
  await checkTodo("smoke-test.log");
  await todo({ todo: [{ step: "Read smoke-test.log", status: "in_progress" }] });
  const workLeaf = manager.getLeafId()!;
  assert.match(screen(), /goal active\s+0:00/);
  assert.match(screen(), /Read smoke-test\.log/);

  const history = t.mock.method(manager, "getBranch");
  const lookup = t.mock.method(manager, "getEntry");
  const appendCount = 129;
  for (let i = 0; i < appendCount; i++) manager.appendMessage({ role: "user", content: `Append ${i}`, timestamp: now });
  now += 11_000;
  assert.match(screen(), /goal active\s+0:11/);
  assert.equal(history.mock.callCount(), 0, "the shared panel and visual inspect reuse history after a burst");
  assert.ok(lookup.mock.callCount() <= appendCount + 3, "a frame inspects the appended suffix and the current leaf");
  f.theme.fg = (color, value) => color === "muted" ? `\x1b[35m${value}\x1b[39m` : value;
  assert.match(screen(), /\x1b\[35m.*Ship checkout/);

  await assert.rejects(todo({ todo: [{ id: "check", step: "Invalid step", status: "completed", dependsOn: ["missing"] }] }), /missing|unknown/i);
  assert.match(screen(), /Read smoke-test\.log/);
  assert.doesNotMatch(screen(), /Invalid step/);
  const edit = { action: "edit", sessionId: manager.getSessionId(), handled: false,
    goalId: (await f.tools.get("get_goal").execute("get", {}, undefined, undefined, f.ctx)).details.goal.goalId,
    value: "Checkout with receipts" };
  f.events.emit(GOAL_PANEL_START_EVENT, edit);
  assert.equal(edit.handled, true);
  await checkTodo("receipt.log");
  await todo({ todo: [{ step: "Read receipt.log", status: "in_progress" }] });
  assert.match(screen(), /Checkout with receipts/);
  assert.match(screen(), /Read receipt\.log/);
  await goalCommand("pause");
  assert.match(screen(), /goal paused\s+0:11/);
  await goalCommand("resume");
  assert.match(screen(), /goal active\s+0:11/);
  await goalCommand("complete");
  assert.match(screen(), /goal complete\s+0:11/);
  const completedLeaf = manager.getLeafId()!;

  manager.branch(root);
  await runHook("session_tree");
  assert.deepEqual(f.render(), []);
  await todo({ goal: { objective: "A different branch" }, todo: [{ step: "Verify invoice", status: "in_progress" }] });
  assert.match(screen(), /A different branch/);
  assert.doesNotMatch(screen(), /Checkout with receipts|Read receipt\.log/);
  manager.branch(workLeaf);
  await runHook("session_tree");
  assert.match(screen(), /Read smoke-test\.log/);
  assert.doesNotMatch(screen(), /Verify invoice/);
  manager.branch(completedLeaf);
  await runHook("session_tree");
  manager.appendCompaction("Checkout summary", root, 1_000);
  await runHook("session_compact", { reason: "manual", willRetry: false });
  assert.match(screen(), /goal complete\s+0:11/);
  assert.match(screen(), /Read receipt\.log/);

  await runHook("session_shutdown", { reason: "resume" });
  goalHooks.delete("session_shutdown");
  const replacement = SessionManager.inMemory();
  replacement.appendCustomEntry("pi-better-harness:outcome", { version: 1, outcome: { objective: "Resumed session", status: "active" } });
  f.ctx.sessionManager = replacement;
  // Pi installs fresh extension factories on session replacement and reload.
  f.hooks.clear();
  extension(f.pi);
  await f.hooks.get("session_start")({ reason: "resume" }, f.ctx);
  const replacementHooks = await mountGoal(t, f);
  assert.match(screen(), /Resumed session/);
  assert.doesNotMatch(screen(), /Read receipt\.log|goal complete/);
  f.ctx.ui.confirm = async () => false;
  await goalCommand("Cancelled switch");
  assert.match(screen(), /Resumed session/);
  assert.doesNotMatch(screen(), /Cancelled switch/);
  f.ctx.ui.confirm = async () => true;
  await goalCommand("Start resumed work");
  assert.match(screen(), /goal  ● Active.*Ask me.*Pause.*0:00/);
  await goalCommand("clear");
  assert.doesNotMatch(screen(), /goal  ● Active/);
  await replacementHooks.get("session_shutdown")({ reason: "reload" }, f.ctx);
  replacementHooks.delete("session_shutdown");
  await f.hooks.get("session_shutdown")({ reason: "reload" }, f.ctx);
  f.hooks.clear();
  extension(f.pi);
  await f.hooks.get("session_start")({ reason: "reload" }, f.ctx);
  await mountGoal(t, f);
  assert.match(screen(), /Start resumed work/);
  assert.doesNotMatch(screen(), /goal active|Read receipt\.log/);
});

test("standalone Goal falls back to fresh history when the leaf index is unavailable and caches again after recovery", async t => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const manager = SessionManager.inMemory();
  const goal = createGoalSnapshot("Standalone checkout", null, now / 1_000);
  manager.appendCustomEntry("pi-better-goal", goalSetEntry(goal, "command"));
  const f = await fixture(t, undefined, false, manager, false);
  await mountGoal(t, f);
  const screen = () => f.render().join("\n");
  assert.match(screen(), /goal active 0:00 Standalone checkout/);
  const history = t.mock.method(manager, "getBranch");
  for (let i = 0; i < 129; i++) manager.appendMessage({ role: "user", content: `Append ${i}`, timestamp: now });
  now += 9_000;
  assert.match(screen(), /goal active 0:09 Standalone checkout/);
  assert.equal(history.mock.callCount(), 0, "the standalone panel reuses history after a burst");

  const lookup = t.mock.method(manager, "getEntry", () => undefined);
  manager.appendCustomEntry("pi-better-goal", goalSetEntry(goalWithStatus(goal, "paused"), "command"));
  // Control sees the new record before any display refresh.
  const result = await f.tools.get("get_goal").execute("get", {}, undefined, undefined, f.ctx);
  assert.match(result.content[0].text, /Status: paused/);
  history.mock.resetCalls();
  assert.match(screen(), /goal paused 0:09/);
  assert.equal(history.mock.callCount(), 1);

  lookup.mock.restore();
  manager.appendCustomEntry("pi-better-goal", goalSetEntry(goalWithStatus(goal, "complete"), "command"));
  assert.match(screen(), /goal complete 0:09/);
  history.mock.resetCalls();
  now += 31_000;
  assert.deepEqual(f.render(), [], "completed Goal expiry still uses the live clock");
  assert.equal(history.mock.callCount(), 0);
});

test("a legacy visual bridge can still claim the clock at the widths it supports", async t => {
  const now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const manager = SessionManager.inMemory();
  const goal = createGoalSnapshot("Legacy bridge", null, now / 1_000);
  manager.appendCustomEntry("pi-better-goal", goalSetEntry(goal, "command"));
  const f = await fixture(t, undefined, false, manager, false);
  f.events.on("pi-better-harness:task-context", request => {
    request.enabled = true;
    if (request.action === "inspect") request.display = request.goalId === goal.goalId && request.width >= 40;
  });
  await mountGoal(t, f);
  assert.deepEqual(f.render(80), []);
  assert.match(f.render(39).join("\n"), /goal active 0:00 Legacy bridge/);
});

test("legacy Goal records keep their inferred clock behavior across paints and usage updates", async t => {
  let now = 2_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const manager = SessionManager.inMemory();
  manager.appendCustomEntry("pi-codex-goal", {
    kind: "set", goal: { goalId: "older-goal", objective: "Legacy checkout", status: "active" },
  });
  const f = await fixture(t, undefined, false, manager, false);
  await mountGoal(t, f);
  assert.match(f.render().join("\n"), /goal active 0:00/);
  const history = t.mock.method(manager, "getBranch");
  now += 60_000;
  assert.match(f.render().join("\n"), /goal active 0:00/);
  manager.appendCustomEntry("pi-codex-goal", { kind: "usage", status: "complete" });
  assert.match(f.render().join("\n"), /goal complete 0:00/);
  now += 60_000;
  assert.match(f.render().join("\n"), /goal complete 0:00/);
  assert.equal(history.mock.callCount(), 0);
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
