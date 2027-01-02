import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

import extension, { goalArgumentCompletions, loadGoalExtension, toolContext } from "./extension-fixture.js";
import { continuationStateEntry, createContinuationState, createGoalSnapshot, currentGoalSnapshot, goalSetEntry, type ContinuationState } from "../src/goal-state.js";
import { goalPreferencesPath } from "../src/preferences.js";
import type { PermissionHold } from "../src/permission-hold.js";
import { GOAL_PANEL_START_EVENT, TASK_CONTEXT_EVENT, type GoalPanelStartRequest, type TaskContextRequest } from "../src/task-context.js";
import type { BackgroundProviderSnapshot, BackgroundTerminalResult } from "../src/types.js";
import { harnessProducerSource, installedHarnessFixture, registeredProducerTools } from "./permission-producer-fixture.js";
import { invokeBeforeAgentStart } from "./before-agent-start.js";
import { replayGoalDecision } from "../src/decision.js";

interface SessionEntry {
  type: string;
  customType?: string;
  data?: unknown;
}

interface CommandDefinition {
  getArgumentCompletions?(prefix: string): AutocompleteItem[] | null;
  handler(args: string, ctx: ExtensionContext): Promise<void> | void;
}

interface WidgetRecord {
  content: unknown;
  options?: { placement?: string };
}

test("goal action completions expose selectable actions with context", () => {
  assert.deepEqual(goalArgumentCompletions(""), [
    { value: "pause", label: "pause", description: "Pause work on the current Goal and Todo" },
    { value: "resume", label: "resume", description: "Start or resume work on the current Goal and Todo" },
    { value: "recheck", label: "recheck", description: "Inspect the original operation without resuming it" },
    { value: "clear", label: "clear", description: "Remove the current goal" },
    { value: "complete", label: "complete", description: "Mark the current goal complete" },
    { value: "settings", label: "settings", description: "Inspect or persist goal continuation, resume, Escape pause, and automatic execution settings" },
  ]);
  assert.deepEqual(
    goalArgumentCompletions("  c")?.map((entry) => entry.value),
    ["clear", "complete"],
  );
  assert.equal(goalArgumentCompletions("ship the release"), null);
  assert.deepEqual(goalArgumentCompletions("settings ")?.map((item) => item.value), [
    "settings auto-continue", "settings conversational-resume", "settings pause-on-escape", "settings auto-run",
  ]);
  assert.deepEqual(goalArgumentCompletions("settings auto-continue o")?.map((item) => item.value), [
    "settings auto-continue on", "settings auto-continue off",
  ]);
  assert.deepEqual(goalArgumentCompletions("settings pause-on-escape o")?.map((item) => item.value), [
    "settings pause-on-escape on", "settings pause-on-escape off",
  ]);
});

test("active background work adds completion-audit guidance to the agent prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const entries: SessionEntry[] = [];
  const commands = new Map<string, CommandDefinition>();
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  const events = new EventEmitter();
  const ctx = {
    hasUI: false,
    isIdle: () => true,
    cwd: "/tmp/project",
    sessionManager: { getBranch: () => entries, getSessionId: () => "session-plan-coordination" },
    ui: { notify() {}, setStatus() {}, setWidget() {} },
  } as unknown as ExtensionContext;
  const pi = {
    events,
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage() {},
    registerCommand(name: string, command: CommandDefinition) {
      commands.set(name, command);
    },
    registerTool() {},
    on(event: string, handler: (event: any, context: ExtensionContext) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;

  extension(pi);
  events.emit("pi-better-goal:register-provider", {
    id: "fixture",
    getActivity: () => ({
      providerId: "fixture",
      items: [{ id: "worker-1", label: "review", status: "running", active: true }],
    }),
  });
  await commands.get("goal")?.handler("ship coordinated work", ctx);

  const update = await invokeBeforeAgentStart(handlers, ctx, "base prompt");
  assert.equal(update.systemPrompt, "base prompt");
  assert.deepEqual(update.sections, {});
  assert.match(update.message?.content ?? "", /keep any structured plan current/);
  assert.match(update.message?.content ?? "", /do not mark verification, the plan, or the goal complete/);
  assert.match(update.message?.content ?? "", /inspected and integrated/);

  await handlers.get("session_shutdown")?.({}, ctx);
});

test("notifying providers sleep between real activity changes even while running", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const events = new EventEmitter();
  let activityChanged: (() => void) | undefined;
  let active = false;
  let collections = 0;
  const ctx = {
    hasUI: false,
    isIdle: () => true,
    cwd: "/tmp/project",
    sessionManager: { getBranch: () => [], getSessionId: () => "session-idle" },
    ui: { notify() {}, setStatus() {}, setWidget() {} },
  } as unknown as ExtensionContext;
  const pi = {
    events,
    appendEntry() {},
    sendMessage() {},
    registerCommand() {},
    registerTool() {},
    registerShortcut() {},
    on(event: string, handler: (event: unknown, context: ExtensionContext) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;

  extension(pi);
  events.emit("pi-better-goal:register-provider", {
    id: "fixture",
    getActivity: () => {
      collections += 1;
      return {
        providerId: "fixture",
        items: active ? [{ id: "work", status: "running", active: true }] : [],
      };
    },
    onActivityChanged(notify: () => void) {
      activityChanged = notify;
      return () => { activityChanged = undefined; };
    },
  });

  await handlers.get("session_start")?.({}, ctx);
  const afterStartup = collections;
  assert.ok(afterStartup >= 1, "startup establishes one activity snapshot");
  t.mock.timers.tick(10_000);
  await Promise.resolve();
  assert.equal(collections, afterStartup, "an idle session performs no periodic provider reads");

  active = true;
  activityChanged?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const afterWake = collections;
  assert.ok(afterWake > afterStartup, "provider changes wake one immediate collection");
  t.mock.timers.tick(2_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(collections, afterWake, "owned notifying work does not need polling");

  active = false;
  activityChanged?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const afterDrain = collections;
  t.mock.timers.tick(10_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(collections, afterDrain, "polling stops after owned work drains");
});

test("only the slash command creates a goal and installs an observability-safe widget", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const entries: SessionEntry[] = [];
  const commands = new Map<string, CommandDefinition>();
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const widgets = new Map<string, WidgetRecord>();

  const ctx = {
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    sessionManager: { getBranch: () => entries },
    ui: {
      confirm: async () => true,
      notify: () => undefined,
      setStatus: () => undefined,
      setWidget(key: string, content: unknown, options?: { placement?: string }) {
        widgets.set(key, { content, ...(options ? { options } : {}) });
      },
    },
  } as unknown as ExtensionContext;

  const pi = {
    events: new EventEmitter(),
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage: () => undefined,
    registerCommand(name: string, command: CommandDefinition) {
      commands.set(name, command);
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
    },
    registerShortcut() {
      // Not asserted in this test.
    },
    on(event: string, handler: (event: unknown, context: ExtensionContext) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;

  extension(pi);

  assert.equal(tools.has("create_goal"), false);
  let providerReads = 0;
  pi.events.emit("pi-better-goal:register-provider", { id: "subagents", activityVersion: 1,
    onActivityChanged: () => () => {}, getActivity: () => {
      providerReads++;
      return { providerId: "subagents", items: [], nextDeadline: null };
    },
  });
  assert.equal(tools.has("get_goal"), true);
  assert.equal(tools.has("update_goal"), true);

  const sessionStart = handlers.get("session_start");
  assert.ok(sessionStart);
  await sessionStart({ reason: "startup" }, ctx);

  const widget = widgets.get("background-work-list");
  assert.equal(widget?.options?.placement, "aboveEditor");
  assert.equal(typeof widget?.content, "function");

  let renderRequests = 0;
  const forcedRenders: boolean[] = [];
  const factory = widget?.content as (
    tui: { requestRender(force?: boolean): void },
    theme: { fg(color: string, text: string): string },
  ) => { render(width: number): string[]; dispose?(): void };
  const component = factory(
    {
      requestRender: (force = false) => {
        renderRequests += 1;
        forcedRenders.push(force);
      },
    },
    { fg: (_color, text) => text },
  );
  assert.deepEqual(component.render(80), []);
  t.mock.timers.tick(30_000);
  assert.equal(renderRequests, 0, "an absent goal must not drive periodic full-screen renders");

  const goalCommand = commands.get("goal");
  assert.ok(goalCommand);
  await goalCommand.handler("Ship slash-only goals", ctx);
  assert.equal(renderRequests, 1, "setting a goal requests one immediate render");
  assert.equal(forcedRenders.at(-1), true, "absent → visible clock forces a full redraw");

  const getGoal = tools.get("get_goal");
  assert.ok(getGoal);
  const result = await getGoal.execute("test", {}, undefined, undefined, toolContext(ctx));
  assert.equal((result.details as { goal: { objective: string } }).goal.objective, "Ship slash-only goals");

  const rendered = component.render(80);
  assert.doesNotMatch(rendered.join("\n"), /Status: running|Continuation queued/, "a void send call is not host acceptance or start");
  const [line] = rendered;
  assert.match(line ?? "", /goal active \d+:\d{2} Ship slash-only goals/);


  const require = createRequire(import.meta.url);
  const fs = require("node:fs"), sqlite = require("node:sqlite"), net = require("node:net");
  const original = new Map(["readFileSync", "statSync", "openSync", "readdirSync"].map(name => [name, fs[name]]));
  const Database = sqlite.DatabaseSync, socketWrite = net.Socket.prototype.write;
  let io = 0;
  for (const [name, method] of original) fs[name] = (...args: any[]) => { io++; return method(...args); };
  sqlite.DatabaseSync = class extends Database { constructor(...args: any[]) { super(...args); io++; } };
  net.Socket.prototype.write = function(...args: any[]) { io++; return socketWrite.apply(this, args); };
  syncBuiltinESMExports();
  const readsBeforeTick = providerReads;
  try {
    component.render(80);
    t.mock.timers.tick(9_999);
  } finally {
    for (const [name, method] of original) fs[name] = method;
    sqlite.DatabaseSync = Database; net.Socket.prototype.write = socketWrite;
    syncBuiltinESMExports();
  }
  assert.equal(io, 0, "elapsed-only timer and render read no filesystem, SQLite or socket");
  assert.equal(providerReads, readsBeforeTick, "elapsed-only timer and render do not collect activity");
  assert.equal(renderRequests, 1, "active clock does not repaint every second");
  t.mock.timers.tick(1);
  assert.equal(renderRequests, 2, "active clock requests one coarse refresh");
  assert.equal(forcedRenders.at(-1), false, "clock ticks use differential paints");

  await goalCommand.handler("clear", ctx);
  assert.equal(renderRequests, 3, "clearing a goal requests one immediate render");
  assert.equal(forcedRenders.at(-1), true, "visible → absent clock forces a full redraw");
  assert.deepEqual(component.render(80), []);
  t.mock.timers.tick(30_000);
  assert.equal(renderRequests, 3, "cleared goal remains timer-free");
  component.dispose?.();

  const shutdown = handlers.get("session_shutdown");
  assert.ok(shutdown);
  await shutdown({}, ctx);
});

test("setting a goal while the agent is streaming avoids chat notify and confirm", async () => {
  const entries: SessionEntry[] = [];
  const commands = new Map<string, CommandDefinition>();
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const notifications: Array<{ message: string; type?: string }> = [];
  const statuses: Array<{ key: string; value: string | undefined }> = [];
  let confirms = 0;
  let idle = false;

  const ctx = {
    hasUI: true,
    isIdle: () => idle,
    sessionManager: { getBranch: () => entries },
    ui: {
      confirm: async () => {
        confirms += 1;
        return true;
      },
      notify(message: string, type?: string) {
        notifications.push({ message, ...(type ? { type } : {}) });
      },
      setStatus(key: string, value: string | undefined) {
        statuses.push({ key, value });
      },
      setWidget() {
        // Not needed for this regression.
      },
    },
  } as unknown as ExtensionContext;

  const pi = {
    events: new EventEmitter(),
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage: () => undefined,
    registerCommand(name: string, command: CommandDefinition) {
      commands.set(name, command);
    },
    registerTool() {
      // Not needed for this regression.
    },
    registerShortcut() {
      // Not asserted in this test.
    },
    on(event: string, handler: (event: unknown, context: ExtensionContext) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;

  extension(pi);
  await handlers.get("session_start")?.({}, ctx);
  await handlers.get("agent_start")?.({}, ctx);

  // Seed an incomplete goal so a mid-stream replace would normally confirm.
  idle = true;
  await commands.get("goal")?.handler("first objective", ctx);
  notifications.length = 0;
  statuses.length = 0;
  confirms = 0;

  idle = false;
  await commands.get("goal")?.handler("second objective", ctx);

  assert.equal(confirms, 0, "mid-stream goal replace must not open a confirm dialog");
  assert.equal(notifications.length, 0, "mid-stream goal feedback must not append chat status lines");
  assert.deepEqual(statuses, [], "mid-stream feedback does not write a status");
  assert.equal(latestGoal(entries)?.objective, "first objective");
  idle = true;
  await handlers.get("agent_settled")!({}, ctx);
  assert.equal(confirms, 1);
  assert.equal(latestGoal(entries)?.objective, "second objective");
  await handlers.get("session_shutdown")!({}, ctx);
});

test("external active background providers suppress declared goal continuation", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const entries: SessionEntry[] = [];
  const commands = new Map<string, CommandDefinition>();
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const tools = new Map<string, ToolDefinition>();
  const messages: unknown[] = [];

  const ctx = {
    hasUI: false,
    isIdle: () => true,
    sessionManager: { getBranch: () => entries },
    ui: {
      confirm: async () => true,
      notify: () => undefined,
      setStatus: () => undefined,
      setWidget: () => undefined,
    },
  } as unknown as ExtensionContext;

  const events = new EventEmitter();
  const pi = {
    events,
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message: unknown) {
      messages.push(message);
    },
    registerCommand(name: string, command: CommandDefinition) {
      commands.set(name, command);
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
    },
    registerShortcut() {
      // Not asserted in this test.
    },
    on(event: string, handler: (event: unknown, context: ExtensionContext) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;

  extension(pi);
  events.emit("pi-better-goal:register-provider", {
    id: "background-tasks",
    label: "Background Tasks",
    getActivity: () => ({
      providerId: "background-tasks",
      items: [{ id: "bg_watch", status: "running", active: true }],
    }),
  });

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  await handlers.get("agent_start")?.({}, ctx);
  await declareNextAction(tools, ctx);
  messages.length = 0;

  await handlers.get("agent_settled")?.({}, ctx);
  t.mock.timers.tick(60_000);
  await flushPromises();

  assert.equal(messages.length, 0, "active background tasks hold the declared continuation");
});

for (const unhealthy of [false, true]) {
  test(`background activity stays observable without a persistent Goal count footer (unhealthy=${unhealthy})`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const h = createContinuationHarness(undefined, { hasUI: true });
    let active = true;
    h.events.emit("pi-better-goal:register-provider", {
      id: "fixture",
      getActivity: () => ({
        providerId: "fixture",
        items: [{ id: "work", status: active ? (unhealthy ? "orphaned" : "running") : "succeeded", active, unhealthy }],
      }),
    });
    const activity = async () => {
      const result = await h.tools.get("get_background_activity")!.execute("inspect", {}, undefined, undefined, toolContext(h.ctx));
      return result.details as { activeBackgroundCount: number; unhealthyBackgroundCount: number };
    };

    try {
      await h.handlers.get("session_start")?.({}, h.ctx);
      const snapshot = await activity();
      assert.equal(snapshot.activeBackgroundCount, 1, "activity inspection retains running work");
      assert.equal(snapshot.unhealthyBackgroundCount, unhealthy ? 1 : 0);
      assert.deepEqual(h.statuses, [], "no-goal activity must not write a status");

      await h.commands.get("goal")?.handler("keep watching", h.ctx);
      h.statuses.length = 0;
      h.messages.length = 0;
      await settleNetworkFailure(h, h.declareNextAction);
      t.mock.timers.tick(60_000);
      await flushPromises();
      assert.deepEqual(h.statuses, [], "active goal activity must not write a status");
      assert.equal(h.messages.length, 0, "background work still suppresses autonomous continuation");

      await h.commands.get("goal")?.handler("pause", h.ctx);
      await activity();
      assert.deepEqual(h.statuses, []);
      await h.handlers.get("session_start")?.({}, h.ctx);
      assert.deepEqual(h.statuses, []);

      active = false;
      assert.equal((await activity()).activeBackgroundCount, 0);
      assert.deepEqual(h.statuses, []);
      await h.commands.get("goal")?.handler("clear", h.ctx);
      await activity();
      assert.deepEqual(h.statuses, []);
    } finally {
      await h.handlers.get("session_shutdown")?.({}, h.ctx);
    }
    assert.deepEqual(h.statuses, [], "shutdown does not write a status");
  });
}

test("declared goal continuation waits for the inactivity grace period", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  const { commands, handlers, messages, ctx } = h;

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  messages.length = 0;

  await settleNetworkFailure(h, h.declareNextAction);
  assert.equal(messages.length, 0);

  t.mock.timers.tick(59_999);
  await flushPromises();
  assert.equal(messages.length, 0);

  t.mock.timers.tick(1);
  await flushPromises();
  assert.equal(messages.length, 1);
});

test("declared goal continuation rechecks background activity before waking", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let active = false;
  const h = createContinuationHarness();
  const { commands, handlers, messages, ctx, events } = h;
  events.emit("pi-better-goal:register-provider", {
    id: "background-tasks",
    label: "Background Tasks",
    getActivity: () => ({
      providerId: "background-tasks",
      items: active ? [{ id: "bg_watch", status: "running", active: true }] : [],
    }),
  });

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  messages.length = 0;

  await settleNetworkFailure(h, h.declareNextAction);
  active = true;
  t.mock.timers.tick(60_000);
  await flushPromises();

  assert.equal(messages.length, 0, "new background activity during the grace period cancels the wake");
});

test("a zero retry limit holds on the first check without reporting a repeated outcome", async (t) => {
  const { default: factory } = await loadGoalExtension({
    PI_BETTER_GOAL_MAX_NO_PROGRESS_RETRIES: "0",
    PI_BETTER_GOAL_MAX_AUTOMATIC_CONTINUATIONS: "50",
  });
  const h = createContinuationHarness(undefined, { factory });
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("check the first result", h.ctx);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.declareNextAction();
  await h.handlers.get("agent_end")?.({ messages: [{ role: "toolResult", toolName: "read", content: [{ type: "text", text: "new result" }] }] }, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  const held = latestContinuationState(h.entries);
  assert.equal(held?.blocked, true);
  assert.equal(held?.noProgressRetries, 0);
  assert.equal(h.messages.length, 1);
  assert.match(held?.wake?.reason ?? "", /retry limit is (?:set to )?0/i);
  const update = await invokeBeforeAgentStart(h.handlers, h.ctx);
  assert.equal(update.systemPrompt, "base");
  assert.match(update.message?.content ?? "", /retry limit is (?:set to )?0/i);
  assert.doesNotMatch(update.message?.content ?? "", /held for no progress/);
});

test("legacy holds keep the evidence summary in /goal alongside both counters", async (t) => {
  const h = createContinuationHarness(undefined, { hasUI: true });
  const goal = createGoalSnapshot("check the build");
  h.entries.push(
    { type: "custom", customType: "pi-better-goal", data: goalSetEntry(goal, "command") },
    { type: "custom", customType: "pi-better-goal", data: continuationStateEntry({
      ...createContinuationState(goal.goalId), blocked: true, noProgressRetries: 10, lastEvidenceSummary: "bash, read",
    }) },
  );
  await h.handlers.get("session_start")?.({}, h.ctx);
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  await h.commands.get("goal")?.handler("", h.ctx);
  const text = h.notifications.at(-1)?.message ?? "";
  assert.match(text, /bash, read/);
  assert.match(text, /10\/10 identical retries/);
  assert.match(text, /0\/10 sends/);
});

test("fresh background results spend the automatic send allowance without consuming identical retries", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { default: factory } = await loadGoalExtension({
    PI_BETTER_GOAL_MAX_NO_PROGRESS_RETRIES: "3",
    PI_BETTER_GOAL_MAX_AUTOMATIC_CONTINUATIONS: "50",
  });
  const h = createContinuationHarness(undefined, { factory });
  const work = fixtureBackgroundWork(h);
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("inspect each result", h.ctx);
  for (let result = 1; result <= 51; result++) {
    work.start();
    await h.handlers.get("agent_start")?.({}, h.ctx);
    work.finish();
    await h.handlers.get("agent_end")?.({ messages: [] }, h.ctx);
    await h.handlers.get("agent_settled")?.({}, h.ctx);
    t.mock.timers.tick(60_000);
    await flushPromises();
    const state = latestContinuationState(h.entries);
    assert.equal(state?.noProgressRetries, 0);
    assert.equal(state?.wake?.sends, Math.min(result, 50), `result ${result}`);
    assert.equal(h.messages.length, 1 + Math.min(result, 50), "kickoff is not an automatic send");
  }
  const held = latestContinuationState(h.entries);
  assert.equal(held?.blocked, true);
  assert.equal(held?.wake?.reason, "Automatic continuation limit reached");
  const status = await h.tools.get("get_goal")!.execute("inspect", {}, undefined, undefined, toolContext(h.ctx));
  const text = (status.content[0] as { text: string }).text;
  assert.match(text, /50\/50 sends/);
  assert.match(text, /0\/3 identical retries/);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);

  const restored = createContinuationHarness(undefined, { factory });
  t.after(() => restored.handlers.get("session_shutdown")?.({}, restored.ctx));
  restored.entries.push(...structuredClone(h.entries));
  await restored.handlers.get("session_start")?.({ reason: "reload" }, restored.ctx);
  assert.deepEqual(latestContinuationState(restored.entries), held);
  assert.equal(restored.messages.length, 0);
  await restored.commands.get("goal")?.handler("resume", restored.ctx);
  assert.equal(restored.messages.length, 1);
  assert.equal(latestContinuationState(restored.entries)?.blocked, false);
  assert.equal(latestContinuationState(restored.entries)?.wake?.sends ?? 0, 0);
});

for (const [retries, sends, expectedReason] of [
  [3, 50, "Stopped after 3 identical retries"],
  [10, 3, "Automatic continuation limit reached"],
] as const) {
  test(`identical outcomes report the binding limit with ${retries} retries and ${sends} sends`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const { default: factory } = await loadGoalExtension({
      PI_BETTER_GOAL_MAX_NO_PROGRESS_RETRIES: String(retries),
      PI_BETTER_GOAL_MAX_AUTOMATIC_CONTINUATIONS: String(sends),
    });
    const h = createContinuationHarness(undefined, { factory });
    t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
    const nextStep = todoContinuationSteps(h.events, 4);
    await h.handlers.get("session_start")?.({}, h.ctx);
    await h.commands.get("goal")?.handler("check the build", h.ctx);
    for (let attempt = 0; attempt < 4; attempt++) {
      await settleNetworkFailure(h, nextStep);
      t.mock.timers.tick(240_000);
      await flushPromises();
    }
    const held = latestContinuationState(h.entries);
    assert.equal(h.messages.length, 4);
    assert.equal(held?.blocked, true);
    assert.equal(held?.wake?.sends, 3);
    assert.equal(held?.noProgressRetries, 3);
    assert.equal(held?.wake?.reason, expectedReason);
  });
}

test("identical autonomous outcomes hold continuation across conversation until explicit resume", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const { commands, handlers, messages, ctx, entries, events } = createContinuationHarness();
  const readyNextStep = todoContinuationSteps(events, 11);

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  assert.equal(messages.length, 1, "setting a goal starts its first autonomous turn");

  const identicalOutcome = {
    messages: [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call", name: "bash", arguments: { command: "git status --short" } }],
      },
      {
        role: "toolResult",
        toolCallId: "call",
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: "" }],
      },
    ],
  };

  // The first outcome is new evidence; each identical retry after it waits
  // one more 60s grace period than the last.
  for (let attempt = 0; attempt <= 10; attempt += 1) {
    await handlers.get("agent_start")?.({}, ctx);
    readyNextStep();
    await handlers.get("agent_end")?.(identicalOutcome, ctx);
    await handlers.get("agent_settled")?.({}, ctx);
    const delay = 60_000 * (attempt + 1);
    const before: number = messages.length;
    if (attempt === 10) break;
    t.mock.timers.tick(delay - 1);
    await flushPromises();
    assert.equal(messages.length, before, `retry ${attempt} waits the full ${delay}ms`);
    t.mock.timers.tick(1);
    await flushPromises();
    assert.equal(messages.length, before + 1, `retry ${attempt} fires after ${delay}ms`);
  }
  assert.equal(messages.length, 11, "the initial turn plus ten no-progress retries are allowed");
  t.mock.timers.tick(60_000 * 12);
  await flushPromises();
  assert.equal(messages.length, 11, "the eleventh identical outcome holds automatic continuation");

  const blocked = latestContinuationState(entries);
  assert.equal(blocked?.blocked, true);
  assert.equal(blocked?.noProgressRetries, 10);
  const heldMessages = messages.length;

  for (const text of ["what is blocked?", "what is needed from me?", "go"]) {
    await handlers.get("input")?.({ source: "interactive", text }, ctx);
    await handlers.get("agent_start")?.({}, ctx);
    await handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: [{ type: "text", text: `Answer to ${text}` }] }] }, ctx);
    await handlers.get("agent_settled")?.({}, ctx);
    assert.deepEqual(latestContinuationState(entries), blocked, "conversation must not replace the held evidence");
    t.mock.timers.tick(720_000);
    await flushPromises();
    assert.equal(messages.length, heldMessages, "conversation does not restart autonomous work");
  }
  await handlers.get("session_start")?.({ reason: "reload" }, ctx);
  t.mock.timers.tick(720_000);
  await flushPromises();
  assert.equal(messages.length, heldMessages, "reload retains the hold");
  await commands.get("goal")?.handler("settings auto-continue off", ctx);
  await commands.get("goal")?.handler("settings auto-continue on", ctx);
  t.mock.timers.tick(720_000);
  await flushPromises();
  assert.deepEqual(latestContinuationState(entries), blocked, "settings changes retain the hold");
  assert.equal(messages.length, heldMessages);
  await handlers.get("session_shutdown")?.({}, ctx);
  const restored = createContinuationHarness();
  t.after(() => restored.handlers.get("session_shutdown")?.({}, restored.ctx));
  restored.entries.push(...structuredClone(entries));
  await restored.handlers.get("session_start")?.({ reason: "reload" }, restored.ctx);
  t.mock.timers.tick(720_000);
  await flushPromises();
  assert.equal(restored.messages.length, 0, "a new extension instance also preserves the hold");
  assert.deepEqual(latestContinuationState(restored.entries), blocked);
  await restored.commands.get("goal")?.handler("resume", restored.ctx);
  assert.equal(latestContinuationState(restored.entries)?.blocked, false);
  assert.equal(restored.messages.length, 1, "explicit resume reopens the loop");
});

test("/goal resume reopens an active no-progress hold without replacing the goal", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness(undefined, { hasUI: true });
  const readyNextStep = todoContinuationSteps(h.events, 11);
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("wait for network recovery", h.ctx);
  await exhaustNoProgressRetries(h, t, readyNextStep);
  assert.deepEqual(h.statuses, [], "the no-progress hold does not write a status");
  assert.equal(latestContinuationState(h.entries)?.blocked, true);
  const before = h.messages.length;

  await h.commands.get("goal")?.handler("resume", h.ctx);

  assert.equal(latestGoal(h.entries)?.status, "active");
  assert.equal(latestGoal(h.entries)?.objective, "wait for network recovery");
  assert.equal(latestContinuationState(h.entries)?.blocked, false);
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 0);
  assert.equal(h.messages.length, before + 1, "explicit resume queues one new turn");
  await settleNetworkFailure(h, h.declareNextAction);
  const afterResume = h.messages.length;
  t.mock.timers.tick(59_999);
  await flushPromises();
  assert.equal(h.messages.length, afterResume);
  t.mock.timers.tick(1);
  await flushPromises();
  assert.equal(h.messages.length, afterResume + 1, "resumed retry uses the base delay");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("interrupting held conversation still requires /goal resume to reopen the hold", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  const readyNextStep = todoContinuationSteps(h.events, 11);
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("wait for authorization", h.ctx);
  await exhaustNoProgressRetries(h, t, readyNextStep);
  const held = latestContinuationState(h.entries);
  const before = h.messages.length;
  await h.handlers.get("input")?.({ source: "interactive", text: "why is it blocked?" }, h.ctx);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: [], stopReason: "aborted" }] }, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.equal(latestGoal(h.entries)?.status, "paused");
  assert.ok(h.activeTools().includes("goal_resume"), "goal_resume stays statically registered");
  const refused = await h.tools.get("goal_resume")!.execute("resume", { reason: "go" }, undefined, undefined, toolContext(h.ctx));
  assert.equal((refused.details as { ok: boolean }).ok, false);
  assert.deepEqual(latestContinuationState(h.entries), held);
  t.mock.timers.tick(720_000);
  await flushPromises();
  assert.equal(h.messages.length, before);
  await h.commands.get("goal")?.handler("resume", h.ctx);
  assert.equal(latestGoal(h.entries)?.status, "active");
  assert.equal(latestContinuationState(h.entries)?.blocked, false);
  assert.equal(h.messages.length, before + 1);
});

test("a permission report stays diagnostic and does not pause or suppress continuation", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness(undefined, { hasUI: true });
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("verify fixture access before completing the goal", h.ctx);
  assert.equal(h.messages.length, 1, "goal creation starts the kickoff turn");

  await reportPermissionBlockers(h, fixtureBlockers());

  assert.equal(latestGoal(h.entries)?.status, "active", "a reported blocker does not pause the goal");
  assert.equal(latestGoal(h.entries)?.pauseReason, undefined);
  assert.equal(h.entries.filter((entry) => (entry.data as { kind?: string } | undefined)?.kind === "set").length, 1,
    "diagnostics do not write a goal status");
  assert.deepEqual((await inspectPermissionHold(h)).blockers, fixtureBlockers());
  assert.equal(permissionRecords(h).filter((record) => record.kind === "permission-hold").length, 2);
  assert.deepEqual(h.statuses, [], "diagnostics do not write a footer status");

  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.declareNextAction();
  await h.handlers.get("agent_end")?.(answeredOutcome, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  const before = h.messages.length;
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(h.messages.length, before + 1, "the ordinary continuation wake still fires");
  assert.equal(latestGoal(h.entries)?.status, "active");
  assert.deepEqual((await inspectPermissionHold(h)).blockers, fixtureBlockers(),
    "a later successful turn does not erase unknown remote evidence");
});

test("repeated unchanged permission evidence reaches the ordinary no-progress hold", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000_000 });
  const h = createContinuationHarness();
  const readyNextStep = todoContinuationSteps(h.events, 11);
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("verify fixture access before completing the goal", h.ctx);
  assert.equal(h.messages.length, 1, "explicit goal creation starts one turn");

  const rephrasings = [
    "Credential cache access and process inspection remain denied.",
    "Neither permission failure has been resolved; verification is blocked.",
  ];
  for (let attempt = 0; attempt <= 10; attempt += 1) {
    readyNextStep();
    await settlePermissionFailure(h, rephrasings[attempt % rephrasings.length]!);
    assert.equal(latestGoal(h.entries)?.status, "active", "unchanged permission failures never pause the goal");
    assert.equal(latestGoal(h.entries)?.pauseReason, undefined);
    if (attempt < 10) {
      const before: number = h.messages.length;
      t.mock.timers.tick(60_000 * (attempt + 1));
      await flushPromises();
      assert.equal(h.messages.length, before + 1, `unchanged evidence still runs retry ${attempt}`);
    }
  }

  const continuation = latestContinuationState(h.entries);
  assert.equal(continuation?.blocked, true, "the generic no-progress guard still holds the loop");
  assert.equal(continuation?.noProgressRetries, 10);
  assert.equal(latestGoal(h.entries)?.status, "active", "the no-progress hold is not a permission pause");
  const held = h.messages.length;
  t.mock.timers.tick(720_000);
  await flushPromises();
  assert.equal(h.messages.length, held, "the generic hold suppresses further autonomous turns");
  assert.deepEqual((await inspectPermissionHold(h)).blockers, fixtureBlockers(), "diagnostics survive the generic hold");
});

test("a permission diagnostic does not restrict resume after an ordinary interrupt", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000_000 });
  const h = createContinuationHarness(undefined, { hasUI: true });
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("verify fixture access", h.ctx);
  await settlePermissionFailure(h, "Blocked.");
  assert.equal(latestGoal(h.entries)?.status, "active");

  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
  assert.equal(latestGoal(h.entries)?.status, "paused");
  assert.equal(latestGoal(h.entries)?.pauseReason, "interrupt", "ordinary interrupts still pause the goal");
  const paused = h.messages.length;
  t.mock.timers.tick(720_000);
  await flushPromises();
  assert.equal(h.messages.length, paused, "a paused goal is never poked");

  assert.equal(h.activeTools().includes("goal_resume"), true, "interrupt pauses stay agent-resumable");
  const resumed = await h.tools.get("goal_resume")!.execute("resume", { reason: "proceed" }, undefined, undefined, toolContext(h.ctx));
  assert.equal((resumed.details as { ok: boolean }).ok, true);
  assert.equal(latestGoal(h.entries)?.status, "active");
  assert.equal(h.messages.length, paused + 1, "resume queues a continuation regardless of diagnostics");

  await reportPermissionBlockers(h, fixtureBlockers());
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
  assert.equal(latestGoal(h.entries)?.pauseReason, "interrupt");
  const resumedAgain = h.messages.length;
  await h.commands.get("goal")?.handler("resume", h.ctx);
  assert.equal(latestGoal(h.entries)?.status, "active");
  assert.equal(h.messages.length, resumedAgain + 1, "a repeated report does not limit later resumes to one retry");
  assert.deepEqual((await inspectPermissionHold(h)).blockers, fixtureBlockers());
});

test("a permission diagnostic does not cancel a pending timer or in-flight wake audit", async (t) => {
  for (const stage of ["timer", "audit"] as const) {
    await t.test(stage, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      const h = createContinuationHarness();
      subtest.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
      let delayed = false;
      const gates: Array<ReturnType<typeof deferred<ReturnType<typeof fixtureActivity>>>> = [];
      h.events.emit("pi-better-goal:register-provider", { id: "fixture", getActivity: () => {
        if (!delayed) return fixtureActivity(false);
        const gate = deferred<ReturnType<typeof fixtureActivity>>();
        gates.push(gate);
        return gate.promise;
      } });
      await h.handlers.get("session_start")?.({}, h.ctx);
      await h.commands.get("goal")?.handler("verify fixture access", h.ctx);
      await settleNetworkFailure(h, h.declareNextAction);
      if (stage === "audit") {
        subtest.mock.timers.tick(59_999);
        await flushPromises();
        delayed = true;
        subtest.mock.timers.tick(1);
        await flushPromises();
        assert.ok(gates.length > 0, "the real wake audit is waiting on the provider");
      }
      await reportPermissionBlockers(h, fixtureBlockers());
      delayed = false;
      for (const gate of gates) gate.resolve(fixtureActivity(false));
      subtest.mock.timers.tick(720_000);
      await flushPromises();
      assert.equal(h.messages.length, 2, "the scheduled wake still delivers one continuation");
      assert.equal(latestGoal(h.entries)?.status, "active");
      assert.deepEqual((await inspectPermissionHold(h)).blockers, fixtureBlockers());
    });
  }
});

test("prose-only denials retain the generic retry allowance without rewording progress", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000_000 });
  const h = createContinuationHarness();
  const readyNextStep = todoContinuationSteps(h.events, 11);
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("verify fixture access", h.ctx);
  const kickoff = h.messages.length;
  for (let attempt = 0; attempt <= 10; attempt += 1) {
    readyNextStep();
    await settlePermissionFailure(h, attempt % 2 ? "Neither permission is recovered." : "Both permissions remain denied.", false);
    if (attempt < 10) {
      t.mock.timers.tick(60_000 * (attempt + 1));
      await flushPromises();
    }
  }
  t.mock.timers.tick(720_000);
  await flushPromises();
  assert.equal(h.messages.length, kickoff + 10, "unchanged actions exhaust the existing ten retries despite prose changes");
  assert.equal(latestContinuationState(h.entries)?.blocked, true);
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 10);
  assert.equal(latestGoal(h.entries)?.status, "active", "EPERM prose is not a structured permission pause");
  assert.equal((await inspectPermissionHold(h)).blockers.length, 0);
});

test("legacy permission state neither pauses an active goal nor gates resume of a paused one", async (t) => {
  const legacyGoal = (status: "active" | "paused", pauseReason?: string) => ({
    goalId: "goal_legacy_permission",
    objective: "legacy permission goal",
    status,
    ...(pauseReason ? { pauseReason } : {}),
    tokenBudget: null,
    usage: { tokensUsed: 0, activeSeconds: 0 },
    createdAt: 100,
    updatedAt: 100,
    activeStartedAt: status === "active" ? 100 : null,
    completedAt: null,
  });
  const legacyEntries = (status: "active" | "paused", pauseReason?: string) => [
    { type: "custom", customType: "pi-better-goal", data: { version: 1, kind: "set", source: "command", at: 100, goal: legacyGoal(status, pauseReason) } },
    { type: "custom", customType: "pi-better-goal", data: {
      version: 1, kind: "permission-hold", goalId: "goal_legacy_permission", blocker: fixtureBlockers()[0], at: 100,
    } },
  ] as SessionEntry[];

  await t.test("an active goal keeps running", async (subtest) => {
    subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const h = createContinuationHarness();
    const readyNextStep = todoContinuationSteps(h.events, 1);
    subtest.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
    h.entries.push(...legacyEntries("active"));
    await h.handlers.get("session_start")?.({}, h.ctx);
    assert.equal(latestGoal(h.entries)?.status, "active", "replay no longer pauses a held active goal");
    assert.equal(latestGoal(h.entries)?.pauseReason, undefined);
    assert.deepEqual((await inspectPermissionHold(h)).blockers, [fixtureBlockers()[0]]);
    await settleNetworkFailure(h, readyNextStep);
    const before = h.messages.length;
    subtest.mock.timers.tick(60_000);
    await flushPromises();
    assert.equal(h.messages.length, before + 1, "legacy permissions do not suppress the ordinary wake");
  });

  await t.test("a paused goal resumes by /goal resume", async (subtest) => {
    subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const h = createContinuationHarness();
    subtest.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
    h.entries.push(...legacyEntries("paused", "permission-blocker"));
    await h.handlers.get("session_start")?.({}, h.ctx);
    const inspected = await h.tools.get("get_goal")!.execute("inspect", {}, undefined, undefined, toolContext(h.ctx));
    const goal = (inspected.details as { goal: { status: string; pauseReason?: string } }).goal;
    assert.equal(goal.status, "paused");
    assert.equal(goal.pauseReason, undefined, "the obsolete reason resolves to an ordinary pause");
    subtest.mock.timers.tick(720_000);
    await flushPromises();
    assert.equal(h.messages.length, 0, "legacy paused goals are not auto-resumed");

    await h.commands.get("goal")?.handler("resume", h.ctx);

    assert.equal(latestGoal(h.entries)?.status, "active");
    assert.equal(h.messages.length, 1, "normal resume queues one continuation");
    assert.deepEqual((await inspectPermissionHold(h)).blockers, [fixtureBlockers()[0]], "resume neither grants nor erases diagnostics");
  });
});

test("permission diagnostics do not replace active guidance, settings, or Escape pause", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const h = createContinuationHarness(undefined, { hasUI: true, mode: "tui" });
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("verify fixture access", h.ctx);
  await reportPermissionBlockers(h, fixtureBlockers());
  const history = structuredClone(permissionRecords(h));
  for (const command of ["settings auto-continue off", "settings auto-continue on", "settings conversational-resume off", "settings conversational-resume on", "settings pause-on-escape off", "settings pause-on-escape on"]) {
    await h.commands.get("goal")?.handler(command, h.ctx);
  }
  const prompt = await invokeBeforeAgentStart(h.handlers, h.ctx, "base");
  assert.equal(prompt.systemPrompt, "base");
  assert.deepEqual(prompt.sections, {});
  assert.match(prompt.message?.content ?? "", /Keep working through clear low-risk next steps/, "ordinary active guidance remains");
  assert.doesNotMatch(prompt.message?.content ?? "", /do not advance goal or workflow work|ONE bounded retry|permission constraints override|fixture-cache-read/i,
    "diagnostics inject no work prohibition or retry scope");
  assert.equal(latestGoal(h.entries)?.status, "active");
  assert.deepEqual(permissionRecords(h), history, "settings changes do not rewrite diagnostics");
  assert.deepEqual(h.terminalInput("\x1b"), [undefined]);
  assert.equal(latestGoal(h.entries)?.status, "paused");
  assert.equal(latestGoal(h.entries)?.pauseReason, "interrupt", "Escape keeps its ordinary pause behavior");
  const paused = h.messages.length;
  t.mock.timers.tick(720_000);
  await flushPromises();
  assert.equal(h.messages.length, paused, "the Escape pause still suppresses autonomous wakes");
});

test("untrusted, malformed, foreground, and prose reports add no diagnostics", async (t) => {
  const cases = [
    { name: "wrong owner", producerPath: fileURLToPath(new URL("../src/index.ts", import.meta.url)), blockers: fixtureBlockers() },
    { name: "unknown tool", toolName: "pretend_subagent_result", blockers: fixtureBlockers() },
    { name: "invalid resource", blockers: [{ ...fixtureBlockers()[0], resource: "everything" }] },
    { name: "invalid version", blockers: [{ ...fixtureBlockers()[0], version: 2 }] },
    { name: "raw path operation", blockers: [{ ...fixtureBlockers()[0], operation: "/private/credential.json" }] },
    { name: "unknown success", blockers: [{ ...fixtureBlockers()[0], remoteOutcome: "success" }] },
    { name: "extra data", blockers: [{ ...fixtureBlockers()[0], command: "secret-command" }] },
    { name: "partial malformed batch", blockers: [fixtureBlockers()[0], { version: 1 }] },
    { name: "unsupported foreground transport", blockers: [{ ...fixtureBlockers()[0], context: "foreground" }] },
    { name: "oversized array", blockers: Array.from({ length: 33 }, () => fixtureBlockers()[0]) },
    { name: "not an array", blockers: fixtureBlockers()[0] },
    { name: "EPERM prose only", blockers: undefined },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      const h = createContinuationHarness(undefined, fixture.producerPath ? { producerPath: fixture.producerPath } : {});
      subtest.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
      await h.handlers.get("session_start")?.({}, h.ctx);
      await h.commands.get("goal")?.handler("verify fixture access", h.ctx);
      await reportPermissionBlockers(h, fixture.blockers, fixture.toolName);
      assert.equal(latestGoal(h.entries)?.status, "active");
      assert.equal((await inspectPermissionHold(h)).blockers.length, 0);
      assert.equal(permissionRecords(h).length, 0);
    });
  }
});

test("trusted harness producers record diagnostics without gating continuation", async (t) => {
  const fixture = installedHarnessFixture();
  t.after(fixture.cleanup);
  for (const source of [harnessProducerSource(fixture.installed), fixture.subagents]) {
    await t.test(source === fixture.subagents ? "standalone entry" : "Harness wrapper", async (subtest) => {
      const registeredTools = await registeredProducerTools(source, fixture.root);
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      const h = createContinuationHarness(undefined, { registeredTools });
      subtest.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
      await h.handlers.get("session_start")?.({}, h.ctx);
      await h.commands.get("goal")?.handler("verify fixture access", h.ctx);
      for (const toolName of ["subagent_result", "subagent_output"]) {
        assert.equal(registeredTools.find((tool) => tool.name === toolName)?.sourceInfo.path, source, "the SDK assigns the loaded entry, including the wrapper, as source owner");
        await reportPermissionBlockers(h, fixtureBlockers(), toolName);
        assert.equal(latestGoal(h.entries)?.status, "active");
        assert.deepEqual((await inspectPermissionHold(h)).blockers, fixtureBlockers());
      }
      await h.handlers.get("tool_result")?.({ toolName: "subagent_output", details: { permissionBlockersOmitted: 1 } }, h.ctx);
      assert.equal((await inspectPermissionHold(h)).saturated, true, "omitted reports remain visible as incomplete observation");
      await h.handlers.get("agent_start")?.({}, h.ctx);
      await h.declareNextAction();
      await h.handlers.get("agent_end")?.(answeredOutcome, h.ctx);
      await h.handlers.get("agent_settled")?.({}, h.ctx);
      const before = h.messages.length;
      subtest.mock.timers.tick(60_000);
      await flushPromises();
      assert.equal(h.messages.length, before + 1, "trusted diagnostics do not suppress the ordinary wake");
    });
  }
});

test("forged or altered harness sources add no diagnostics", async (t) => {
  const body = 'export { default } from "../../node_modules/pi-better-subagents/index.ts";';
  const retainedWrapper = readFileSync(new URL("../../pi-better-harness/extensions/subagents/index.ts", import.meta.url), "utf8");
  const cases = [
    { name: "forged wrapper without owner", owner: null },
    { name: "wrong owner", owner: "another-harness" },
    { name: "missing extension declaration", missingExtension: true },
    { name: "missing dependency declaration", missingDependency: true },
    { name: "missing bundle declaration", missingBundle: true },
    { name: "wrong wrapper path", path: "extensions/pretend-subagents/index.ts" },
    { name: "wrapper has executable suffix", body: `${body}\nthrow new Error("forged");` },
    { name: "generation-aware wrapper has altered source", body: `${retainedWrapper}\n// fixture alteration` },
    { name: "current wrapper resolves the wrong version", body: retainedWrapper, targetVersion: "0.13.2", missingBundle: true },
    { name: "reexport only in prose", body: `// ${body}` },
    { name: "dynamic import", body: 'export default (await import("../../node_modules/pi-better-subagents/index.ts")).default;' },
    { name: "different target", body: 'export { default } from "../../node_modules/pi-better-subagents/other.ts";' },
    { name: "wrong target owner", targetOwner: "another-subagents" },
    { name: "missing canonical target", missingTarget: true },
  ];
  for (const input of cases) {
    await t.test(input.name, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      const root = mkdtempSync(join(tmpdir(), "pi-goal-forged-wrapper-"));
      subtest.after(() => rmSync(root, { recursive: true, force: true }));
      const source = join(root, input.path ?? "extensions/subagents/index.ts");
      mkdirSync(join(source, ".."), { recursive: true });
      mkdirSync(join(root, "node_modules/pi-better-subagents"), { recursive: true });
      if (input.owner !== null) writeFileSync(join(root, "package.json"), JSON.stringify({
        name: input.owner ?? "pi-better-harness",
        pi: { extensions: input.missingExtension ? [] : ["extensions/subagents/index.ts"] },
        dependencies: input.missingDependency ? {} : { "pi-better-subagents": "0.13.1" },
        bundledDependencies: input.missingBundle ? [] : ["pi-better-subagents"],
      }));
      writeFileSync(source, input.body ?? body);
      writeFileSync(join(root, "node_modules/pi-better-subagents/package.json"), JSON.stringify({
        name: input.targetOwner ?? "pi-better-subagents", version: input.targetVersion ?? "0.13.1",
      }));
      if (!input.missingTarget) writeFileSync(join(root, "node_modules/pi-better-subagents/index.ts"), "export default function () {}\n");
      const h = createContinuationHarness(undefined, { producerPath: source });
      subtest.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
      await h.handlers.get("session_start")?.({}, h.ctx);
      await h.commands.get("goal")?.handler("verify fixture access", h.ctx);
      await h.handlers.get("tool_result")?.({ toolName: "subagent_result", details: {
        permissionBlockers: fixtureBlockers(), permissionBlockersOmitted: 1,
      } }, h.ctx);
      assert.equal(latestGoal(h.entries)?.status, "active");
      assert.deepEqual(permissionRecords(h), [], "untrusted source supplies neither blocker nor gap diagnostics");
    });
  }
});

test("omitted parent reports mark observation incomplete without pausing or blocking continuation", async (t) => {
  for (const blockers of [fixtureBlockers(), []]) {
    await t.test(blockers.length ? "partial scope" : "omitted-only scope", async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      const h = createContinuationHarness();
      subtest.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
      await h.handlers.get("session_start")?.({}, h.ctx);
      await h.commands.get("goal")?.handler("verify fixture access", h.ctx);
      await h.handlers.get("tool_result")?.({ toolName: "subagent_result", details: {
        permissionBlockers: blockers, permissionBlockersOmitted: 1,
      } }, h.ctx);
      const hold = await inspectPermissionHold(h);
      assert.deepEqual(hold.blockers, blockers);
      assert.equal(hold.saturated, true);
      assert.equal(latestGoal(h.entries)?.status, "active", "incomplete observation does not pause the goal");
      await h.handlers.get("agent_start")?.({}, h.ctx);
      await h.declareNextAction();
      await h.handlers.get("agent_end")?.(answeredOutcome, h.ctx);
      await h.handlers.get("agent_settled")?.({}, h.ctx);
      const before = h.messages.length;
      subtest.mock.timers.tick(60_000);
      await flushPromises();
      assert.equal(h.messages.length, before + 1, "incomplete diagnostics do not rearm or block continuation");
    });
  }
});

test("blocker scope saturation keeps prior diagnostics and does not gate continuation", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("verify fixture access", h.ctx);
  const blockers = Array.from({ length: 32 }, (_, index) => ({ ...fixtureBlockers()[0], operation: `operation-${index}` }));
  await reportPermissionBlockers(h, blockers);
  await reportPermissionBlockers(h, [{ ...blockers[0], operation: "operation-overflow" }]);
  const scope = await inspectPermissionHold(h);
  assert.deepEqual(scope.blockers, blockers, "prior scope evidence is retained");
  assert.equal(scope.saturated, true);
  assert.equal(latestGoal(h.entries)?.status, "active");
  assert.equal(permissionRecords(h).filter((record) => record.kind === "permission-hold").length, 32);
  assert.equal(permissionRecords(h).filter((record) => record.kind === "permission-gap").length, 1,
    "overflow records an incomplete-scope marker instead of dropping evidence");
  await settleNetworkFailure(h, h.declareNextAction);
  const before = h.messages.length;
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(h.messages.length, before + 1, "a saturated diagnostic still allows continuation");
  const serialized = JSON.stringify(permissionRecords(h));
  assert.doesNotMatch(serialized, /cache\.json|fixture-process-inspection --pid|EPERM:/, "durable records do not copy raw paths, argv, or output");
});

test("permission diagnostic history survives reload without pausing or blocking continuation", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000_000 });
  const first = createContinuationHarness();
  await first.handlers.get("session_start")?.({}, first.ctx);
  await first.commands.get("goal")?.handler("verify fixture access", first.ctx);
  await settlePermissionFailure(first, "Blocked.");
  const history = structuredClone(permissionRecords(first));
  const goalId = latestGoal(first.entries)!.goalId!;
  await first.handlers.get("session_shutdown")?.({}, first.ctx);

  const restored = createContinuationHarness();
  const readyNextStep = todoContinuationSteps(restored.events, 1);
  t.after(() => restored.handlers.get("session_shutdown")?.({}, restored.ctx));
  restored.entries.push(...structuredClone(first.entries));
  const legacyRelease = { version: 1, kind: "permission-release", goalId, at: 100 };
  restored.entries.push({ type: "custom", customType: "pi-better-goal", data: legacyRelease });
  await restored.handlers.get("session_start")?.({}, restored.ctx);
  assert.equal(latestGoal(restored.entries)?.status, "active", "replay no longer pauses on persisted diagnostics");
  assert.equal(latestGoal(restored.entries)?.pauseReason, undefined);
  assert.deepEqual(permissionRecords(restored), [...history, legacyRelease], "replay preserves append-only diagnostic history");
  assert.deepEqual((await inspectPermissionHold(restored)).blockers, fixtureBlockers());
  t.mock.timers.tick(720_000);
  await flushPromises();
  assert.equal(restored.messages.length, 0, "replay alone does not queue a continuation");
  await settleNetworkFailure(restored, readyNextStep);
  const before = restored.messages.length;
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(restored.messages.length, before + 1, "diagnostics do not suppress the ordinary wake after reload");
});

test("a fresh worker keeps logical diagnostic scope while updating evidence references", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("verify fixture access", h.ctx);
  await settlePermissionFailure(h, "Blocked.");
  const replacement = fixtureBlockers("worker-two", "policy-two").map((blocker) => ({ ...blocker, incidentId: "new-incident" }));
  await reportPermissionBlockers(h, replacement, "subagent_output");
  const hold = await inspectPermissionHold(h);
  assert.deepEqual(hold.blockers, replacement, "new run/policy/incident references replace evidence, not logical scope");
  assert.equal(latestGoal(h.entries)?.status, "active");
  assert.deepEqual(permissionRecords(h).filter((record) => record.kind === "permission-hold").slice(0, 2).map((record) => record.blocker), fixtureBlockers());
  await reportPermissionBlockers(h, [{ ...replacement[0], basis: "agent-reported" }]);
  const distinguished = (await inspectPermissionHold(h)).blockers;
  assert.equal(distinguished.length, 3, "agent-reported and runtime-observed evidence are not merged");
  assert.deepEqual(distinguished.map((blocker) => blocker.basis), ["os-permission-error", "os-permission-error", "agent-reported"]);
});

test("partial corrupt permission history stays incomplete without gating", async (t) => {
  const corruptions = [
    { name: "hold version", patch: { version: 2 } },
    { name: "hold blocker", patch: { blocker: { version: 2 } } },
    { name: "hold timestamp", patch: { at: "invalid" } },
    { name: "nonfinite timestamp", patch: { at: Infinity } },
    { name: "release version", patch: { kind: "permission-release", version: 2 } },
    { name: "release timestamp", patch: { kind: "permission-release", at: null } },
    { name: "retry-finished timestamp", patch: { kind: "permission-retry-finished", at: null } },
    { name: "gap version", patch: { kind: "permission-gap", version: 2 } },
  ];
  for (const corruption of corruptions) {
    await t.test(corruption.name, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      const first = createContinuationHarness();
      await first.handlers.get("session_start")?.({}, first.ctx);
      await first.commands.get("goal")?.handler("verify fixture access", first.ctx);
      await settlePermissionFailure(first, "Blocked.");
      await first.handlers.get("session_shutdown")?.({}, first.ctx);
      let corrupted = false;
      const history = structuredClone(first.entries).map((entry) => {
        const data = entry.data as { kind?: string; blocker?: { resource: string } } | undefined;
        if (data?.kind !== "permission-hold" || data.blocker?.resource !== "process-inspection") return entry;
        corrupted = true;
        return { ...entry, data: { ...data, ...corruption.patch } };
      });
      assert.equal(corrupted, true);
      const restored = createContinuationHarness();
      const readyNextStep = todoContinuationSteps(restored.events, 1);
      subtest.after(() => restored.handlers.get("session_shutdown")?.({}, restored.ctx));
      restored.entries.push(...history);
      const goalId = latestGoal(history)!.goalId;
      restored.entries.push({ type: "custom", customType: "pi-better-goal", data: { version: 1, kind: "permission-release", goalId, at: 100 } });
      await restored.handlers.get("session_start")?.({}, restored.ctx);
      const hold = await inspectPermissionHold(restored);
      assert.deepEqual(hold.blockers, [fixtureBlockers()[0]], "valid scope evidence survives the damaged sibling record");
      assert.equal(hold.saturated, true);
      assert.equal(latestGoal(restored.entries)?.status, "active", "damaged history does not pause the goal");
      assert.deepEqual(restored.entries.slice(0, history.length), history, "replay never repairs or rewrites history");
      await settleNetworkFailure(restored, readyNextStep);
      const before = restored.messages.length;
      subtest.mock.timers.tick(60_000);
      await flushPromises();
      assert.equal(restored.messages.length, before + 1, "incomplete diagnostics do not block continuation");
    });
  }
});

test("unrelated goal corruption leaves valid diagnostics intact", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const first = createContinuationHarness();
  await first.handlers.get("session_start")?.({}, first.ctx);
  await first.commands.get("goal")?.handler("verify fixture access", first.ctx);
  await settlePermissionFailure(first, "Blocked.");
  await first.handlers.get("session_shutdown")?.({}, first.ctx);
  const restored = createContinuationHarness();
  const readyNextStep = todoContinuationSteps(restored.events, 1);
  t.after(() => restored.handlers.get("session_shutdown")?.({}, restored.ctx));
  restored.entries.push(...structuredClone(first.entries));
  for (const data of [
    { version: 2, kind: "permission-hold", goalId: "unrelated-goal", at: null },
    { version: 2, kind: "permission-release", goalId: "unrelated-goal", at: null },
    { version: 2, kind: "permission-hold", at: null },
    { version: 2, kind: "continuation-state", goalId: latestGoal(restored.entries)!.goalId, at: null },
  ]) restored.entries.push({ type: "custom", customType: "pi-better-goal", data });
  await restored.handlers.get("session_start")?.({}, restored.ctx);
  assert.equal((await inspectPermissionHold(restored)).saturated, false);
  assert.deepEqual((await inspectPermissionHold(restored)).blockers, fixtureBlockers());
  assert.equal(latestGoal(restored.entries)?.status, "active");
  await settleNetworkFailure(restored, readyNextStep);
  const before = restored.messages.length;
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(restored.messages.length, before + 1, "known matching diagnostics are unaffected by unrelated records");
});

test("held resumes preserve active time across repeated holds and later pause/completion", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000_000 });
  const h = createContinuationHarness();
  const readyNextStep = todoContinuationSteps(h.events, 22);
  const clock = async () => {
    const result = await h.tools.get("get_goal")!.execute("clock", {}, undefined, undefined, toolContext(h.ctx));
    return (result.details as { timing: { activeSeconds: number; elapsedSeconds: number } }).timing;
  };
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("preserve the clock", h.ctx);
  for (let cycle = 0; cycle < 2; cycle += 1) {
    await exhaustNoProgressRetries(h, t, readyNextStep);
    const before = await clock();
    assert.ok(before.activeSeconds > 0);
    assert.equal(before.activeSeconds, before.elapsedSeconds);
    await h.commands.get("goal")?.handler("resume", h.ctx);
    assert.deepEqual(await clock(), before, "reopening a hold is not an active-state transition");
  }
  const resumed = await clock();
  await h.commands.get("goal")?.handler("pause", h.ctx);
  t.mock.timers.tick(20_000);
  assert.deepEqual(await clock(), { activeSeconds: resumed.activeSeconds, elapsedSeconds: resumed.elapsedSeconds + 20 });
  await h.commands.get("goal")?.handler("resume", h.ctx);
  t.mock.timers.tick(5_000);
  await h.commands.get("goal")?.handler("complete", h.ctx);
  assert.deepEqual(await clock(), { activeSeconds: resumed.activeSeconds + 5, elapsedSeconds: resumed.elapsedSeconds + 25 });
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("/goal resume does not restart a non-held active or completed goal", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("keep working", h.ctx);
  const before = h.messages.length;
  await h.commands.get("goal")?.handler("resume", h.ctx);
  assert.equal(h.messages.length, before);
  await h.commands.get("goal")?.handler("complete", h.ctx);
  await h.commands.get("goal")?.handler("resume", h.ctx);
  assert.equal(latestGoal(h.entries)?.status, "complete");
  assert.equal(h.messages.length, before);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("background drain and callback results preserve an exhausted no-progress hold", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  const readyNextStep = todoContinuationSteps(h.events, 11);
  const work = fixtureBackgroundWork(h);
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("wait for recovery", h.ctx);
  await exhaustNoProgressRetries(h, t, readyNextStep);
  const held = latestContinuationState(h.entries);
  assert.equal(held?.blocked, true);
  const before = h.messages.length;

  work.start();
  await h.handlers.get("agent_start")?.({}, h.ctx);
  work.finish();
  await h.handlers.get("tool_execution_start")?.({ toolName: "ask_user_question", toolCallId: "question" }, h.ctx);
  assert.deepEqual(latestContinuationState(h.entries), held, "a drain is not explicit resume");
  await h.handlers.get("agent_end")?.({ messages: [{ role: "toolResult", toolName: "subagent_result", content: [{ type: "text", text: "completed" }] }] }, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  t.mock.timers.tick(720_000);
  await flushPromises();
  assert.deepEqual(latestContinuationState(h.entries), held, "a callback may be handled without reopening the loop");
  assert.equal(h.messages.length, before, "the drain does not schedule autonomous continuation");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("each confirmed background drain resets backoff even for the same task identity", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  const work = fixtureBackgroundWork(h);
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("watch recurring work", h.ctx);
  for (let cycle = 0; cycle < 2; cycle += 1) {
    await settleNetworkFailure(h);
    await settleNetworkFailure(h);
    assert.ok((latestContinuationState(h.entries)?.noProgressRetries ?? 0) > 0);
    work.start();
    await h.handlers.get("agent_start")?.({}, h.ctx);
    work.finish();
    await h.handlers.get("tool_execution_start")?.({ toolName: "ask_user_question", toolCallId: `question-${cycle}` }, h.ctx);
    assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 0, `cycle ${cycle} resets the durable ledger`);
    await h.handlers.get("agent_end")?.(networkFailureOutcome, h.ctx);
    await h.handlers.get("agent_settled")?.({}, h.ctx);
  }
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("an idle background drain keeps its base-delay harvest wake without resetting again at handoff", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000_000 });
  const h = createContinuationHarness();
  const work = fixtureBackgroundWork(h);
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("harvest completed work", h.ctx);
  await settleNetworkFailure(h);
  await settleNetworkFailure(h);
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 1);
  work.start();
  await invokeBeforeAgentStart(h.handlers, h.ctx, "base");
  work.finish();
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 0);
  const { wake: pendingWake, ...evidenceBeforeWake } = latestContinuationState(h.entries)!;
  const before = h.messages.length;
  t.mock.timers.tick(59_999);
  await flushPromises();
  assert.equal(h.messages.length, before);
  t.mock.timers.tick(1);
  await flushPromises();
  assert.equal(h.messages.length, before + 1);
  assert.equal((h.messages.at(-1) as { details: { kind: string } }).details.kind, "background-drained");
  const { wake: sentWake, ...evidenceAfterWake } = latestContinuationState(h.entries)!;
  assert.equal(sentWake?.sends, (pendingWake?.sends ?? 0) + 1, "the handoff records one send");
  assert.deepEqual(evidenceAfterWake, evidenceBeforeWake, "sending a wake must not reset evidence again");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("background drains do not resume explicitly paused goals", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  const work = fixtureBackgroundWork(h);
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("watch work", h.ctx);
  await settleNetworkFailure(h);
  await settleNetworkFailure(h);
  await h.commands.get("goal")?.handler("pause", h.ctx);
  const before = h.messages.length;
  work.start();
  await h.handlers.get("agent_start")?.({}, h.ctx);
  work.finish();
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  t.mock.timers.tick(360_000);
  await flushPromises();
  assert.equal(latestGoal(h.entries)?.status, "paused");
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 1);
  assert.equal(h.messages.length, before);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("changed evidence resets accumulated backoff to the base delay", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("wait for recovery", h.ctx);
  await settleNetworkFailure(h);
  await settleNetworkFailure(h);
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 1);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.declareNextAction();
  await h.handlers.get("agent_end")?.(answeredOutcome, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 0);
  const before = h.messages.length;
  t.mock.timers.tick(59_999);
  await flushPromises();
  assert.equal(h.messages.length, before);
  t.mock.timers.tick(1);
  await flushPromises();
  assert.equal(h.messages.length, before + 1);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

for (const recovery of ["before", "after"] as const) {
  test(`declared continuation survives unverified coverage that recovers ${recovery} its deadline`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100_000 });
    const h = createContinuationHarness();
    let coverage: "verified" | "unverified" = "verified";
    let notify = () => {};
    let reads = 0;
    h.events.emit("pi-better-goal:register-provider", {
      id: "subagents", activityVersion: 1,
      onActivityChanged: (changed: () => void) => { notify = changed; return () => {}; },
      getActivity: () => {
        reads += 1;
        return { providerId: "subagents", coverage, nextDeadline: null, items: [] };
      },
    });
    await h.handlers.get("session_start")?.({}, h.ctx);
    t.after(async () => { await h.handlers.get("session_shutdown")?.({}, h.ctx); });
    await h.commands.get("goal")?.handler("finish work", h.ctx);
    await settleNetworkFailure(h, h.declareNextAction);
    const before = h.messages.length;

    t.mock.timers.tick(20_000);
    coverage = "unverified";
    notify();
    await flushPromises();
    const unverifiedReads = reads;
    t.mock.timers.tick(recovery === "before" ? 20_000 : 60_000);
    await flushPromises();
    assert.equal(h.messages.length, before);
    assert.equal(reads, unverifiedReads, "waiting on coverage must not reread the provider");

    coverage = "verified";
    notify();
    await flushPromises();
    if (recovery === "before") {
      t.mock.timers.tick(19_999);
      await flushPromises();
      assert.equal(h.messages.length, before, "recovery must still respect the original deadline");
      t.mock.timers.tick(1);
      await flushPromises();
    }
    assert.equal(h.messages.length, before + 1, "verified empty coverage releases the original wake");
    notify();
    await flushPromises();
    t.mock.timers.tick(120_000);
    await flushPromises();
    assert.equal(h.messages.length, before + 1, "the wake is consumed once");
  });
}

for (const transition of ["idle", "pause", "session switch"] as const) {
  test(`declared continuation deferred by a busy host handles ${transition}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100_000 });
    const h = createContinuationHarness();
    let reads = 0;
    h.events.emit("pi-better-goal:register-provider", {
      id: "subagents", activityVersion: 1, onActivityChanged: () => () => {},
      getActivity: () => { reads += 1; return { providerId: "subagents", nextDeadline: null, items: [] }; },
    });
    let current = h.ctx;
    await h.handlers.get("session_start")?.({}, current);
    t.after(async () => { await h.handlers.get("session_shutdown")?.({}, current); });
    await h.commands.get("goal")?.handler("finish work", h.ctx);
    // The other session shares the Goal history up to the point it branched.
    const replacementEntries = [...h.entries];
    await settleNetworkFailure(h, h.declareNextAction);
    const before = h.messages.length;
    const settledReads = reads;

    // Pi can report busy before any new agent lifecycle event arrives.
    h.setBusy(true);
    t.mock.timers.tick(60_000);
    await flushPromises();
    t.mock.timers.tick(3_000);
    await flushPromises();
    assert.equal(h.messages.length, before, "busy Pi must not receive a Goal wake");
    assert.equal(reads, settledReads, "busy Pi must not cause a provider read");

    if (transition === "pause") await h.commands.get("goal")?.handler("pause", h.ctx);
    h.setBusy(false);
    if (transition === "session switch") {
      await h.handlers.get("session_shutdown")?.({ reason: "resume" }, h.ctx);
      current = {
        ...h.ctx,
        sessionManager: { getSessionId: () => "replacement", getBranch: () => replacementEntries },
      } as ExtensionContext;
      await h.handlers.get("session_start")?.({ reason: "resume" }, current);
    }
    t.mock.timers.tick(10_000);
    await flushPromises();
    const expected = transition === "idle" ? before + 1 : before;
    assert.equal(h.messages.length, expected, "only a still-current Goal can use the deferred wake");
    t.mock.timers.tick(120_000);
    await flushPromises();
    assert.equal(h.messages.length, expected);
  });
}

test("enlarged backoff is cancelled by background work or an interrupt", async (t) => {
  for (const cause of ["background", "interrupt"] as const) {
    await t.test(cause, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      const controller = new AbortController();
      const h = createContinuationHarness(controller.signal);
      let active = false;
      h.events.emit("pi-better-goal:register-provider", {
        id: "fixture",
        getActivity: () => ({ providerId: "fixture", items: active ? [{ id: "work", status: "running", active: true }] : [] }),
      });
      await h.handlers.get("session_start")?.({}, h.ctx);
      await h.commands.get("goal")?.handler("wait for recovery", h.ctx);
      await settleNetworkFailure(h);
      await settleNetworkFailure(h, h.declareNextAction);
      assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 1);
      const before = h.messages.length;
      if (cause === "background") active = true;
      else controller.abort();
      subtest.mock.timers.tick(120_000);
      await flushPromises();
      assert.equal(h.messages.length, before);
      assert.equal(latestGoal(h.entries)?.status, cause === "interrupt" ? "paused" : "active");
      await h.handlers.get("session_shutdown")?.({}, h.ctx);
    });
  }
});

test("a drain invalidates cached evidence until a fresh post-drain turn settles", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  const work = fixtureBackgroundWork(h);
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("harvest fresh evidence", h.ctx);
  await settleNetworkFailure(h);
  work.start();
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.handlers.get("agent_end")?.(answeredOutcome, h.ctx);
  work.finish();
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.equal(latestContinuationState(h.entries)?.lastEvidenceSignature, null);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.equal(latestContinuationState(h.entries)?.lastEvidenceSignature, null, "missing evidence cannot establish a synthetic baseline");
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 0);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.handlers.get("agent_end")?.(answeredOutcome, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.equal(typeof latestContinuationState(h.entries)?.lastEvidenceSignature, "string");
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 0);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("a wake due during confirmation waits and runs once on cancellation", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness(undefined, { hasUI: true });
  await h.handlers.get("session_start")!({}, h.ctx);
  await h.commands.get("goal")!.handler("original", h.ctx);
  await settleNetworkFailure(h, h.declareNextAction);
  const count = h.messages.length;
  const answer = deferred<boolean>();
  h.ctx.ui.confirm = () => answer.promise;
  const switching = h.commands.get("goal")!.handler("new objective", h.ctx);
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(h.messages.length, count);
  answer.resolve(false);
  await switching;
  await flushPromises();
  assert.equal(latestGoal(h.entries)?.objective, "original");
  assert.equal(h.messages.length, count + 1);
  await h.handlers.get("session_shutdown")!({}, h.ctx);
});

test("an outcome from the replaced goal cannot become the new goal's baseline", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness(undefined, { hasUI: true });
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("old objective", h.ctx);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("new objective", h.ctx);
  await h.handlers.get("agent_end")?.(answeredOutcome, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.equal(latestGoal(h.entries)?.objective, "new objective");
  assert.equal(latestContinuationState(h.entries)?.lastEvidenceSignature, null);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.handlers.get("agent_end")?.(answeredOutcome, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 0);
  assert.equal(typeof latestContinuationState(h.entries)?.lastEvidenceSignature, "string");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("drain reset is durable before activity listeners can pause the goal", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  const work = fixtureBackgroundWork(h);
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("harvest work", h.ctx);
  await settleNetworkFailure(h);
  await settleNetworkFailure(h);
  work.start();
  await invokeBeforeAgentStart(h.handlers, h.ctx, "base");
  let observedReset = false;
  h.events.once("pi-better-goal:activity", () => {
    observedReset = latestContinuationState(h.entries)?.noProgressRetries === 0;
    void h.commands.get("goal")?.handler("pause", h.ctx);
  });
  work.finish();
  const before = h.messages.length;
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.equal(observedReset, true);
  assert.equal(latestGoal(h.entries)?.status, "paused");
  t.mock.timers.tick(300_000);
  await flushPromises();
  assert.equal(h.messages.length, before);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("obsolete concurrent provider results neither publish nor rearm a drain", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  const pending = deferred<ReturnType<typeof fixtureActivity>>();
  let holdNext = false;
  h.events.emit("pi-better-goal:register-provider", {
    id: "fixture", getActivity: () => {
      if (!holdNext) return fixtureActivity(false);
      holdNext = false;
      return pending.promise;
    },
  });
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("compare snapshots", h.ctx);
  await settleNetworkFailure(h);
  await settleNetworkFailure(h);
  const published: boolean[] = [];
  h.events.on("pi-better-goal:activity", (snapshot) => published.push(snapshot.backgroundRunning));
  holdNext = true;
  const tool = h.tools.get("get_background_activity")!;
  const first = tool.execute("old", {}, undefined, undefined, toolContext(h.ctx));
  await flushPromises();
  const second = await tool.execute("new", {}, undefined, undefined, toolContext(h.ctx));
  assert.equal((second.details as { backgroundRunning: boolean }).backgroundRunning, false);
  pending.resolve(fixtureActivity(true));
  assert.equal(((await first).details as { backgroundRunning: boolean }).backgroundRunning, false);
  await tool.execute("fresh", {}, undefined, undefined, toolContext(h.ctx));
  assert.ok(published.length > 0 && published.every((active) => !active));
  assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 1);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

for (const flag of ["PI_BETTER_GOAL_DISABLE_WAKE", "PI_BETTER_EXTENSION_DISABLE_WAKE"]) {
  test(`${flag} leaves an idle standalone Goal one manual turn per click`, async t => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    isolatePreferences(t);
    const fresh = await loadGoalExtension({ [flag]: "1" });
    const h = createContinuationHarness(undefined, { factory: fresh.default, hasUI: true, mode: "tui" });
    const sessionId = "manual";
    Object.assign(h.ctx.sessionManager, { getSessionId: () => sessionId });
    t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
    const goal = createGoalSnapshot("Check the patch");
    h.entries.push({ type: "custom", customType: "pi-better-goal", data: goalSetEntry(goal, "runtime") });
    await h.handlers.get("session_start")?.({}, h.ctx);
    const state = panelRequest(h.events, { action: "state" });
    assert.equal(state.autoContinue, false);
    assert.equal(state.canContinue, true);
    const request = { action: "resume", sessionId, goalId: goal.goalId } as const;
    assert.equal(panelRequest(h.events, request).handled, true);
    assert.equal(panelRequest(h.events, request).handled, undefined);
    await settleNetworkFailure(h);
    t.mock.timers.tick(120_000);
    await flushPromises();
    assert.equal(h.messages.length, 1);
    await h.commands.get("goal")!.handler("resume", h.ctx);
    assert.equal(h.messages.length, 2);
  });
}

test("wake-disabled observation preserves an exhausted hold without automatic handoffs", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const first = createContinuationHarness();
  const readyNextStep = todoContinuationSteps(first.events, 11);
  await first.handlers.get("session_start")?.({}, first.ctx);
  await first.commands.get("goal")?.handler("observe without waking", first.ctx);
  await exhaustNoProgressRetries(first, t, readyNextStep);
  const held = latestContinuationState(first.entries);
  assert.equal(held?.blocked, true);
  assert.equal(held?.noProgressRetries, 10);
  await first.handlers.get("session_shutdown")?.({}, first.ctx);

  const fresh = await loadGoalExtension({
    PI_BETTER_GOAL_DISABLE_WAKE: "1",
    PI_BETTER_GOAL_IDLE_CONTINUATION_DELAY_MS: "0",
  });
  const h = createContinuationHarness(undefined, { factory: fresh.default, hasUI: true, mode: "tui" });
  t.after(() => h.handlers.get("session_shutdown")?.({}, h.ctx));
  const work = fixtureBackgroundWork(h);
  h.entries.push(...structuredClone(first.entries));
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("settings auto-continue on", h.ctx);
  assert.equal(panelRequest(h.events, { action: "state" }).autoContinue, false, "the environment overrides the saved preference");
  assert.deepEqual(latestContinuationState(h.entries), held);
  work.start();
  await invokeBeforeAgentStart(h.handlers, h.ctx, "base");
  work.finish();
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.deepEqual(latestContinuationState(h.entries), held);
  const before = h.messages.length;
  t.mock.timers.tick(10_000);
  await flushPromises();
  assert.equal(h.messages.length, before);
});

test("in-flight wake audits cannot survive pause, Escape, resume, replacement, completion, interactive input, foreground start, session replacement, settings disable or shutdown", async (t) => {
  for (const cause of ["pause", "escape", "resume", "replace", "complete", "input", "foreground", "session", "settings", "shutdown"] as const) {
    await t.test(cause, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      if (cause === "settings") isolatePreferences(subtest);
      const h = createContinuationHarness(undefined, cause === "escape" ? { hasUI: true, mode: "tui" } : {});
      let delayed = false;
      const pending: Array<ReturnType<typeof deferred<ReturnType<typeof fixtureActivity>>>> = [];
      h.events.emit("pi-better-goal:register-provider", {
        id: "fixture", getActivity: () => {
          if (!delayed) return fixtureActivity(false);
          const gate = deferred<ReturnType<typeof fixtureActivity>>();
          pending.push(gate);
          return gate.promise;
        },
      });
      await h.handlers.get("session_start")?.({}, h.ctx);
      await h.commands.get("goal")?.handler("original objective", h.ctx);
      await settleNetworkFailure(h, h.declareNextAction);
      subtest.mock.timers.tick(59_999);
      await flushPromises();
      delayed = true;
      subtest.mock.timers.tick(1);
      await flushPromises();
      assert.ok(pending.length > 0, "the audit must be awaiting an external provider");
      let changed: unknown;
      if (cause === "foreground" || cause === "session") {
        changed = h.handlers.get(cause === "session" ? "session_start" : "agent_start")?.({}, h.ctx);
      } else if (cause === "input") {
        await h.handlers.get("input")?.({ text: "new instruction", source: "interactive" }, h.ctx);
      } else if (cause === "settings") {
        await h.commands.get("goal")?.handler("settings auto-continue off", h.ctx);
      } else if (cause === "shutdown") {
        await h.handlers.get("session_shutdown")?.({}, h.ctx);
        Object.defineProperty(h.ctx, "isIdle", { value: () => { throw new Error("stale context read"); } });
      } else if (cause === "escape") {
        h.terminalInput("\x1b");
      } else {
        await h.commands.get("goal")?.handler(cause === "replace" ? "--replace replacement objective" : cause === "complete" ? "complete" : "pause", h.ctx);
        if (cause === "resume") await h.commands.get("goal")?.handler("resume", h.ctx);
      }
      await flushPromises();
      const afterChange = h.messages.length;
      const goalAfterChange = latestGoal(h.entries);
      assert.ok(goalAfterChange?.goalId);
      delayed = false;
      for (const gate of pending) gate.resolve(fixtureActivity(false));
      await changed;
      await flushPromises();
      assert.equal(h.messages.length, afterChange, "an obsolete audit cannot enqueue a turn");
      assert.equal(latestGoal(h.entries)?.goalId, goalAfterChange?.goalId);
      assert.equal(latestGoal(h.entries)?.status, goalAfterChange?.status);
      if (cause !== "shutdown") await h.handlers.get("session_shutdown")?.({}, h.ctx);
    });
  }
});

test("an aborted run pauses the active goal and suppresses pokes while paused", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, messages, ctx, entries } = createContinuationHarness();

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  assert.equal(messages.length, 1, "setting a goal starts its first autonomous turn");
  messages.length = 0;

  const abortedOutcome = { messages: [{ role: "assistant", content: [], stopReason: "aborted" }] };
  await handlers.get("agent_end")?.(abortedOutcome, ctx);
  assert.equal(latestGoal(entries)?.status, "paused");

  await handlers.get("agent_start")?.({}, ctx);
  await handlers.get("agent_settled")?.({}, ctx);
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(messages.length, 0, "paused goals are never poked");
});

test("terminal Escape pauses an idle goal, cancels its wake, and passes through unchanged", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000_000 });
  const h = createContinuationHarness(undefined, { hasUI: true, mode: "tui" });
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.declareNextAction();
  await h.handlers.get("agent_end")?.(answeredOutcome, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  t.mock.timers.tick(5_000);
  const timing = async () => (await h.tools.get("get_goal")!.execute("clock", {}, undefined, undefined, toolContext(h.ctx))).details as { timing: { activeSeconds: number } };
  const before = await timing();
  const messagesBefore = h.messages.length;

  assert.equal(h.terminalListeners.size, 1);
  assert.deepEqual(h.terminalInput("\x1b"), [undefined], "the observer neither consumes nor rewrites Escape");
  assert.equal(h.getAborts(), 0, "Pi, not the observer, owns interrupting the agent");
  assert.equal(latestGoal(h.entries)?.status, "paused");
  assert.equal(latestGoal(h.entries)?.pauseReason, "interrupt");
  assert.ok(h.activeTools().includes("goal_resume"));
  await h.handlers.get("input")?.({ source: "interactive", text: "why this step?" }, h.ctx);
  t.mock.timers.tick(120_000);
  await flushPromises();
  assert.equal(h.messages.length, messagesBefore, "Escape cancels the scheduled between-turn continuation");
  assert.equal(latestGoal(h.entries)?.status, "paused", "an ordinary question does not resume it");
  assert.equal((await timing()).timing.activeSeconds, before.timing.activeSeconds, "the active clock stops");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("Escape pause Off preserves idle wakes, manual pauses, and toggles back On immediately", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const h = createContinuationHarness(undefined, { hasUI: true, mode: "tui" });
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  await settleNetworkFailure(h, h.declareNextAction);
  await h.commands.get("goal")?.handler("settings pause-on-escape off", h.ctx);
  const before = h.entries.length;
  assert.deepEqual(h.terminalInput("\x1b"), [undefined]);
  assert.equal(h.entries.length, before, "idle Off does not mutate the goal");
  assert.equal(latestGoal(h.entries)?.status, "active");
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(h.messages.length, 2, "Escape Off leaves automatic continuation enabled");
  assert.ok(h.activeTools().includes("goal_resume"), "goal_resume stays statically registered");
  await h.commands.get("goal")?.handler("pause", h.ctx);
  h.terminalInput("\x1b");
  assert.equal(latestGoal(h.entries)?.status, "paused", "Off never overrides a manual pause");
  assert.equal(latestGoal(h.entries)?.pauseReason, undefined);
  await h.commands.get("goal")?.handler("resume", h.ctx);
  await h.commands.get("goal")?.handler("settings pause-on-escape on", h.ctx);
  assert.equal(latestGoal(h.entries)?.status, "active", "changing the option itself does not pause");
  assert.deepEqual(h.terminalInput("\x1b"), [undefined]);
  assert.equal(latestGoal(h.entries)?.pauseReason, "interrupt");
  assert.ok(h.activeTools().includes("goal_resume"), "Escape pause does not disable conversational resume");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("streaming Escape Off exempts its signal and aborted agent_end, not the next unrelated abort", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const controller = new AbortController();
  const h = createContinuationHarness(controller.signal, { hasUI: true, mode: "tui" });
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  await h.commands.get("goal")?.handler("settings pause-on-escape off", h.ctx);
  h.setBusy(true);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  assert.deepEqual(h.terminalInput("\x1b[27u"), [undefined]);
  assert.equal(h.getAborts(), 0, "the observer leaves native interruption to Pi");
  // A later setting change must not reclassify an already-observed Escape.
  await h.commands.get("goal")?.handler("settings pause-on-escape on", h.ctx);
  controller.abort();
  assert.equal(latestGoal(h.entries)?.status, "active", "the associated signal cannot pause");
  await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
  assert.equal(latestGoal(h.entries)?.status, "active", "the associated final message cannot pause either");
  h.setBusy(false);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("settings pause-on-escape off", h.ctx);
  const next = new AbortController();
  Object.assign(h.ctx, { signal: next.signal });
  h.setBusy(true);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  next.abort();
  assert.equal(latestGoal(h.entries)?.status, "paused", "Off does not disable unrelated signal interrupts");
  await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
  assert.equal(latestGoal(h.entries)?.pauseReason, "interrupt");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("idle Escape Off and unavailable focus inspection do not suppress unknown abort fallbacks", async (t) => {
  for (const cause of ["idle", "unknown-editor", "menu", "prompt", "overlay"] as const) {
    await t.test(cause, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      isolatePreferences(subtest);
      const h = createContinuationHarness(undefined, { hasUI: true, mode: "tui" });
      await h.handlers.get("session_start")?.({}, h.ctx);
      await h.commands.get("goal")?.handler("keep watching", h.ctx);
      await h.commands.get("goal")?.handler("settings pause-on-escape off", h.ctx);
      if (cause !== "idle") {
        h.setBusy(true);
        await h.handlers.get("agent_start")?.({}, h.ctx);
      }
      if (cause === "unknown-editor") h.setTerminalFocus({ render: () => [] });
      if (cause === "menu") h.setAutocomplete(true);
      if (cause === "prompt") await h.handlers.get("ui_prompt_start")?.({}, h.ctx);
      if (cause === "overlay") h.setOverlay(true);
      assert.deepEqual(h.terminalInput("\x1b"), [undefined]);
      assert.equal(latestGoal(h.entries)?.status, "active");
      await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
      assert.equal(latestGoal(h.entries)?.status, "paused", "an unassociated aborted outcome retains the safety fallback");
      await h.handlers.get("session_shutdown")?.({}, h.ctx);
    });
  }
});

test("Escape suppression and stale signal callbacks cannot leak across runs or sessions", async (t) => {
  for (const boundary of ["run", "session"] as const) {
    await t.test(boundary, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      isolatePreferences(subtest);
      const old = new AbortController();
      const h = createContinuationHarness(old.signal, { hasUI: true, mode: "tui" });
      await h.handlers.get("session_start")?.({}, h.ctx);
      await h.commands.get("goal")?.handler("keep watching", h.ctx);
      await h.commands.get("goal")?.handler("settings pause-on-escape off", h.ctx);
      h.setBusy(true);
      await h.handlers.get("agent_start")?.({}, h.ctx);
      h.terminalInput("\x1b");
      if (boundary === "session") await h.handlers.get("session_start")?.({}, h.ctx);
      const next = new AbortController();
      Object.assign(h.ctx, { signal: next.signal });
      if (boundary === "run") await h.handlers.get("agent_start")?.({}, h.ctx);
      old.abort();
      assert.equal(latestGoal(h.entries)?.status, "active", "an obsolete turn signal cannot pause current work");
      await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
      assert.equal(latestGoal(h.entries)?.status, "paused", "old Escape suppression cannot exempt a new aborted outcome");
      await h.handlers.get("session_shutdown")?.({}, h.ctx);
    });
  }
});

test("an abort after Escape Off cannot leak through a deferred replacement", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const controller = new AbortController();
  const h = createContinuationHarness(controller.signal, { hasUI: true, mode: "tui" });
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  await h.commands.get("goal")?.handler("settings pause-on-escape off", h.ctx);
  h.setBusy(true);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  h.terminalInput("\x1b");
  await h.commands.get("goal")?.handler("replacement goal", h.ctx);
  controller.abort();
  assert.equal(latestGoal(h.entries)?.objective, "keep watching");
  h.setBusy(false);
  await h.handlers.get("agent_settled")?.({ aborted: true }, h.ctx);
  assert.equal(latestGoal(h.entries)?.objective, "replacement goal");
  assert.equal(latestGoal(h.entries)?.status, "active");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("Escape observer ignores non-press input and menu/dialog input ownership", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness(undefined, { hasUI: true, mode: "tui" });
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  const before = h.entries.length;
  for (const data of ["x", "\x1b[A", "\x1bg", "\x1b[27;1:3u", "\x1b[200~\x1b\x1b[201~"]) {
    assert.deepEqual(h.terminalInput(data), [undefined]);
  }
  h.setAutocomplete(true);
  assert.deepEqual(h.terminalInput("\x1b"), [undefined]);
  h.setAutocomplete(false);
  h.setTerminalFocus(null);
  assert.deepEqual(h.terminalInput("\x1b"), [undefined]);
  h.setTerminalFocus({ render: () => [], invalidate() {}, handleInput() {} });
  assert.deepEqual(h.terminalInput("\x1b"), [undefined]);
  h.restoreEditorFocus();
  h.setOverlay(true);
  assert.deepEqual(h.terminalInput("\x1b"), [undefined]);
  h.setOverlay(false);
  await h.handlers.get("ui_prompt_start")?.({}, h.ctx);
  await h.handlers.get("ui_prompt_start")?.({}, h.ctx);
  await h.handlers.get("ui_prompt_end")?.({}, h.ctx);
  assert.deepEqual(h.terminalInput("\x1b"), [undefined], "nested prompts keep Escape dialog-owned");
  assert.equal(h.entries.length, before, "non-interrupt keys and modal cancellation do not change goal state");
  await h.handlers.get("ui_prompt_end")?.({}, h.ctx);
  assert.deepEqual(h.terminalInput("\x1b[27u"), [undefined], "Kitty Escape presses also pass through");
  assert.equal(latestGoal(h.entries)?.status, "paused");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("terminal Escape creates no goal and leaves manual/interrupt pauses and completion unchanged", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness(undefined, { hasUI: true, mode: "tui" });
  await h.handlers.get("session_start")?.({}, h.ctx);
  assert.deepEqual(h.terminalInput("\x1b"), [undefined]);
  assert.equal(h.entries.length, 0);
  for (const state of ["manual", "interrupt", "complete"] as const) {
    await h.commands.get("goal")?.handler(`keep watching ${state}`, h.ctx);
    if (state === "interrupt") h.terminalInput("\x1b");
    else await h.commands.get("goal")?.handler(state === "manual" ? "pause" : "complete", h.ctx);
    const before: number = h.entries.length;
    assert.deepEqual(h.terminalInput("\x1b"), [undefined]);
    assert.equal(h.entries.length, before, `${state} is unchanged by repeated Escape`);
    assert.equal(latestGoal(h.entries)?.status, state === "complete" ? "complete" : "paused");
    assert.equal(latestGoal(h.entries)?.pauseReason, state === "interrupt" ? "interrupt" : undefined);
  }
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("terminal observer detaches on restart/shutdown and does not attach outside the TUI", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness(undefined, { hasUI: true, mode: "tui" });
  await h.handlers.get("session_start")?.({}, h.ctx);
  const stale = [...h.terminalListeners][0]!;
  await h.handlers.get("session_start")?.({}, h.ctx);
  assert.equal(h.terminalListeners.size, 1, "session replacement never accumulates observers");
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  const before = h.entries.length;
  assert.equal(stale("\x1b"), undefined);
  assert.equal(h.entries.length, before, "an obsolete listener cannot change the new session");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
  assert.equal(h.terminalListeners.size, 0, "shutdown is idempotent");
  await h.handlers.get("session_start")?.({}, h.ctx);
  assert.equal(h.terminalListeners.size, 1, "a reloaded runtime attaches again");
  h.terminalInput("\x1b");
  assert.equal(latestGoal(h.entries)?.status, "paused");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
  for (const mode of ["rpc", "print", "json"] as const) {
    const other = createContinuationHarness(undefined, { hasUI: true, mode });
    await other.handlers.get("session_start")?.({}, other.ctx);
    assert.equal(other.terminalListeners.size, 0);
    await other.handlers.get("session_shutdown")?.({}, other.ctx);
  }
});

test("an aborted run cancels an already-scheduled declared continuation", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createContinuationHarness();
  const { commands, handlers, messages, ctx, entries } = h;

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  messages.length = 0;

  await settleNetworkFailure(h, h.declareNextAction);
  assert.equal(messages.length, 0, "the continuation waits for the grace period");

  const abortedOutcome = { messages: [{ role: "assistant", content: [], stopReason: "aborted" }] };
  await handlers.get("agent_end")?.(abortedOutcome, ctx);
  assert.equal(latestGoal(entries)?.status, "paused");

  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(messages.length, 0, "pausing before the grace period elapses cancels the poke");
});

test("an aborted run pauses the goal while the agent is running", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, ctx, entries, setBusy } = createContinuationHarness();

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);

  setBusy(true);
  const abortedOutcome = { messages: [{ role: "assistant", content: [], stopReason: "aborted" }] };
  await handlers.get("agent_end")?.(abortedOutcome, ctx);
  setBusy(false);

  assert.equal(latestGoal(entries)?.status, "paused");
});

test("aborting the active turn pauses the goal before agent_end", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const controller = new AbortController();
  const { commands, handlers, ctx, entries, setBusy } = createContinuationHarness(controller.signal);

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);

  setBusy(true);
  await handlers.get("agent_start")?.({}, ctx);
  controller.abort();

  assert.equal(
    latestGoal(entries)?.status,
    "paused",
    "Escape aborts the turn signal even when agent_end has no aborted assistant message yet",
  );
});

test("an aborted run without an active goal creates no goal", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { handlers, ctx, entries } = createContinuationHarness();

  await handlers.get("session_start")?.({}, ctx);
  const abortedOutcome = { messages: [{ role: "assistant", content: [], stopReason: "aborted" }] };
  await handlers.get("agent_end")?.(abortedOutcome, ctx);

  assert.equal(latestGoal(entries), undefined, "an abort without a goal creates nothing");
});

test("an escape pause stays paused while the user asks a question; no continuation runs", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, messages, ctx, entries } = createContinuationHarness();

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  messages.length = 0;

  await handlers.get("agent_start")?.({}, ctx);
  await handlers.get("agent_end")?.(abortedOutcome, ctx);
  assert.equal(latestGoal(entries)?.status, "paused");
  assert.equal(latestGoal(entries)?.pauseReason, "interrupt");

  await handlers.get("input")?.({ source: "interactive", text: "why is recipient-test failing?" }, ctx);
  assert.equal(latestGoal(entries)?.status, "paused", "a question does not resume the goal");

  await handlers.get("agent_start")?.({}, ctx);
  await handlers.get("agent_end")?.(answeredOutcome, ctx);
  await handlers.get("agent_settled")?.({}, ctx);
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(messages.length, 0, "the goal loop does not restart after the answer");
  assert.equal(latestGoal(entries)?.status, "paused");
});

test("goal_resume resumes an escape-paused goal and its continuation runs", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, messages, ctx, entries, tools, activeTools } = createContinuationHarness();

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  messages.length = 0;
  await handlers.get("agent_start")?.({}, ctx);
  await handlers.get("agent_end")?.(abortedOutcome, ctx);
  assert.ok(activeTools().includes("goal_resume"), "the model sees goal_resume while the goal is escape-paused");

  await handlers.get("input")?.({ source: "interactive", text: "go" }, ctx);
  await handlers.get("agent_start")?.({}, ctx);
  const result = await tools.get("goal_resume")!.execute("call", { reason: "user said go" }, undefined, undefined, toolContext(ctx));
  assert.equal((result.details as { ok: boolean }).ok, true);
  assert.equal(latestGoal(entries)?.status, "active");
  assert.equal(latestGoal(entries)?.pauseReason, undefined);
  assert.ok(activeTools().includes("goal_resume"), "goal_resume stays statically registered once the goal runs");
  assert.equal(messages.length, 1, "resuming queues the continuation, as /goal resume does");
  assert.match(String((messages[0] as { content?: unknown }).content), /Continue working toward the active thread goal/);
});

test("goal_resume stays statically registered and is refused unless the goal is escape-paused", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, messages, ctx, entries, tools, activeTools, setActiveToolsCalls } = createContinuationHarness();
  await handlers.get("session_start")?.({}, ctx);
  const goalResume = tools.get("goal_resume")!;
  assert.ok(activeTools().includes("goal_resume"), "no goal: tool stays statically registered");
  const noGoal = await goalResume.execute("call", {}, undefined, undefined, toolContext(ctx));
  assert.equal((noGoal.details as { ok: boolean }).ok, false);
  assert.match((noGoal.content[0] as { text: string }).text, /No goal is paused/);

  await commands.get("goal")?.handler("keep watching", ctx);
  assert.ok(activeTools().includes("goal_resume"), "active goal: tool stays statically registered");
  const whileActive = await goalResume.execute("call", {}, undefined, undefined, toolContext(ctx));
  assert.equal((whileActive.details as { ok: boolean }).ok, false);
  assert.match((whileActive.content[0] as { text: string }).text, /No goal is paused/);

  await commands.get("goal")?.handler("pause", ctx);
  messages.length = 0;
  assert.ok(activeTools().includes("goal_resume"), "/goal pause: tool stays statically registered");
  const afterPause = await goalResume.execute("call", {}, undefined, undefined, toolContext(ctx));
  assert.equal((afterPause.details as { ok: boolean }).ok, false);
  assert.match((afterPause.content[0] as { text: string }).text, /\/goal resume/);
  assert.equal(latestGoal(entries)?.status, "paused");
  assert.equal(messages.length, 0);
  assert.equal(setActiveToolsCalls(), 0, "Goal never rewrites the active tool list");
});

test("an escape pause persisted by an older version stays paused after reload until /goal resume", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const first = createContinuationHarness();
  await first.handlers.get("session_start")?.({}, first.ctx);
  await first.commands.get("goal")?.handler("keep watching", first.ctx);
  await first.handlers.get("agent_end")?.(abortedOutcome, first.ctx);
  await first.handlers.get("session_shutdown")?.({}, first.ctx);

  const second = createContinuationHarness();
  second.entries.push(...first.entries);
  await second.handlers.get("session_start")?.({}, second.ctx);
  assert.equal(latestGoal(second.entries)?.status, "paused");
  assert.ok(second.activeTools().includes("goal_resume"), "a restored escape pause offers goal_resume");
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(second.messages.length, 0, "a reloaded paused goal is not poked on its own");

  await second.handlers.get("input")?.({ source: "interactive", text: "continue" }, second.ctx);
  assert.equal(latestGoal(second.entries)?.status, "paused", "a message alone never resumes; the agent decides via goal_resume");

  await second.commands.get("goal")?.handler("resume", second.ctx);
  assert.equal(latestGoal(second.entries)?.status, "active");
  assert.equal(second.messages.length, 1, "/goal resume queues the continuation");
});

test("a manual pause stays paused on Alt+G and resumes by /goal resume", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, messages, ctx, entries, shortcuts, terminalInput } = createContinuationHarness(undefined, { hasUI: true, mode: "tui" });
  t.after(() => handlers.get("session_shutdown")?.({}, ctx));
  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  await commands.get("goal")?.handler("pause", ctx);
  messages.length = 0;

  assert.equal(shortcuts.has("alt+g"), false, "Goal does not register Alt+G with Pi");
  assert.deepEqual(terminalInput("\x1bg"), [undefined], "Goal leaves Alt+G terminal input to Pi");
  assert.equal(latestGoal(entries)?.status, "paused");
  assert.equal(messages.length, 0);

  await commands.get("goal")?.handler("resume", ctx);
  assert.equal(latestGoal(entries)?.status, "active");
  assert.equal(messages.length, 1);
});

test("interrupt and manual pause transitions do not write a status", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, ctx, statuses } = createContinuationHarness(undefined, { hasUI: true });
  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  await handlers.get("agent_start")?.({}, ctx);
  await handlers.get("agent_end")?.(abortedOutcome, ctx);
  await handlers.get("agent_settled")?.({}, ctx);
  assert.deepEqual(statuses, []);

  await commands.get("goal")?.handler("resume", ctx);
  await commands.get("goal")?.handler("pause", ctx);
  await handlers.get("agent_settled")?.({}, ctx);
  assert.deepEqual(statuses, []);

  await commands.get("goal")?.handler("resume", ctx);
  await handlers.get("agent_settled")?.({}, ctx);
  assert.deepEqual(statuses, []);
});

test("an escape-paused goal tells the agent to converse and when it may resume", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, ctx } = createContinuationHarness();
  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  await handlers.get("agent_end")?.(abortedOutcome, ctx);

  const update = await invokeBeforeAgentStart(handlers, ctx, "base");
  assert.equal(update.systemPrompt, "base");
  assert.deepEqual(update.sections, {});
  assert.match(update.message?.content ?? "", /paused because the user pressed escape/);
  assert.match(update.message?.content ?? "", /do not continue the goal's work/);
  assert.match(update.message?.content ?? "", /Call goal_resume only when the user's latest message clearly says to proceed/);
  assert.match(update.message?.content ?? "", /Never call it for questions/);

  await commands.get("goal")?.handler("resume", ctx);
  await commands.get("goal")?.handler("pause", ctx);
  const sticky = await invokeBeforeAgentStart(handlers, ctx, "base");
  assert.equal(sticky.systemPrompt, "base");
  assert.deepEqual(sticky.sections, {});
  assert.match(sticky.message?.content ?? "", /Only the user can resume this goal by running \/goal resume\./);
  assert.match(sticky.message?.content ?? "", /do not continue the goal's work until it is resumed/);
  assert.doesNotMatch(sticky.message?.content ?? "", /goal_resume|pressed escape/,
    "a manual pause requires human resume without inventing an interrupt");
});

test("an explicit /goal pause is not undone by later user messages", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, messages, ctx, entries } = createContinuationHarness();

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  await commands.get("goal")?.handler("pause", ctx);
  messages.length = 0;
  assert.equal(latestGoal(entries)?.status, "paused");
  assert.equal(latestGoal(entries)?.pauseReason, undefined, "an explicit pause is sticky");

  await handlers.get("input")?.({ source: "interactive", text: "quick question" }, ctx);
  assert.equal(latestGoal(entries)?.status, "paused");
  await handlers.get("agent_start")?.({}, ctx);
  await handlers.get("agent_end")?.(answeredOutcome, ctx);
  await handlers.get("agent_settled")?.({}, ctx);
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(messages.length, 0, "an explicitly paused goal is never poked");

  await handlers.get("agent_end")?.(abortedOutcome, ctx);
  await handlers.get("input")?.({ source: "interactive", text: "and another" }, ctx);
  assert.equal(latestGoal(entries)?.status, "paused", "an interrupt does not soften an explicit pause");

  await commands.get("goal")?.handler("resume", ctx);
  assert.equal(latestGoal(entries)?.status, "active");
});

test("extension-originated input does not resume an interrupted goal", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, ctx, entries } = createContinuationHarness();

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  await handlers.get("agent_end")?.(abortedOutcome, ctx);

  await handlers.get("input")?.({ source: "extension", text: "automated nudge" }, ctx);
  assert.equal(latestGoal(entries)?.status, "paused");
});

test("a completed goal stays complete after user messages and interrupts", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, messages, ctx, entries } = createContinuationHarness();

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  await commands.get("goal")?.handler("complete", ctx);
  messages.length = 0;

  await handlers.get("agent_end")?.(abortedOutcome, ctx);
  await handlers.get("input")?.({ source: "interactive", text: "thanks" }, ctx);
  await handlers.get("agent_settled")?.({}, ctx);
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(latestGoal(entries)?.status, "complete");
  assert.equal(messages.length, 0);
});

test("non-conversational commands leave an active goal and its continuation untouched", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, messages, ctx, entries, declareNextAction } = createContinuationHarness();

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  await handlers.get("agent_start")?.({}, ctx);
  await declareNextAction();
  await handlers.get("agent_end")?.(answeredOutcome, ctx);
  await handlers.get("agent_settled")?.({}, ctx);
  messages.length = 0;

  // Pi runs its built-ins (/settings, /model, /session) without an input event
  // or agent turn; extension commands likewise bypass input handlers.
  await commands.get("harness-settings")?.handler("better-activity", ctx);
  await commands.get("harness-settings")?.handler("workflow", ctx);
  await commands.get("goal")?.handler("", ctx);
  assert.equal(latestGoal(entries)?.status, "active");

  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(messages.length, 1, "the scheduled continuation still fires");
});

test("background work that finishes during a pending question is harvested right after the answer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, messages, sendOptions, ctx, events, tools, statuses, setBusy } = createContinuationHarness(undefined, { hasUI: true });
  let workerStatus = "running";
  events.emit("pi-better-goal:register-provider", {
    id: "fixture",
    getActivity: () => ({
      providerId: "fixture",
      items: [
        { id: "sa_1", label: "developer", status: workerStatus, active: workerStatus === "running", terminal: workerStatus === "completed",
          terminalResult: { callback: false, id: "question-result", goalId: currentGoalSnapshot(ctx)?.goalId } },
        { id: "sa_2", label: "reviewer", status: workerStatus, active: workerStatus === "running", terminal: workerStatus === "completed" },
      ],
    }),
  });

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  setBusy(true);
  await handlers.get("agent_start")?.({}, ctx);
  messages.length = 0;
  sendOptions.length = 0;

  await handlers.get("tool_execution_start")?.({ toolCallId: "q1", toolName: "ask_user_question", args: {} }, ctx);
  workerStatus = "completed";
  await tools.get("get_background_activity")!.execute("inspect", {}, undefined, undefined, toolContext(ctx));
  assert.deepEqual(statuses, [], "a pending question does not write a status");
  await handlers.get("tool_execution_end")?.({ toolCallId: "q1", toolName: "ask_user_question", result: {}, isError: false }, ctx);
  assert.deepEqual(statuses, [], "answering does not write a status");

  assert.equal(messages.length, 1, "one harvest message follows the answer");
  const harvest = messages[0] as { content: string; details: { kind: string; finished: Array<{ id: string }> } };
  assert.equal(harvest.details.kind, "question-harvest");
  assert.deepEqual(harvest.details.finished.map((item) => item.id), ["sa_1"], "only work that finished during the question is listed");
  assert.match(harvest.content, /developer \(sa_1\): completed/);
  assert.equal((sendOptions[0] as { deliverAs?: string }).deliverAs, "steer", "steering drains right after the tool batch, not after the run");
  setBusy(false);
  await handlers.get("agent_end")?.({ messages: [] }, ctx);
  await handlers.get("agent_settled")?.({}, ctx);
  t.mock.timers.tick(120_000);
  await flushPromises();
  assert.equal(messages.length, 1, "a result consumed during a question cannot also cause a drain wake");
});

test("a question with no background completions, or a non-question tool, adds nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, messages, ctx, events, setBusy } = createContinuationHarness();
  let status = "running";
  events.emit("pi-better-goal:register-provider", {
    id: "fixture",
    getActivity: () => ({ providerId: "fixture", items: [{ id: "sa_1", status, active: status === "running" }] }),
  });

  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);
  setBusy(true);
  await handlers.get("agent_start")?.({}, ctx);
  messages.length = 0;

  await handlers.get("tool_execution_start")?.({ toolCallId: "q1", toolName: "ask_user_question", args: {} }, ctx);
  await handlers.get("tool_execution_end")?.({ toolCallId: "q1", toolName: "ask_user_question", result: {}, isError: false }, ctx);
  assert.equal(messages.length, 0, "nothing finished while the question was pending");

  await handlers.get("tool_execution_start")?.({ toolCallId: "b1", toolName: "bash", args: {} }, ctx);
  status = "completed";
  await handlers.get("tool_execution_end")?.({ toolCallId: "b1", toolName: "bash", result: {}, isError: false }, ctx);
  assert.equal(messages.length, 0, "ordinary tools are left to the normal callback batch");
});

test("running background work warns the agent that a blocking question holds completions", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { commands, handlers, ctx, events } = createContinuationHarness();
  events.emit("pi-better-goal:register-provider", {
    id: "fixture",
    getActivity: () => ({ providerId: "fixture", items: [{ id: "sa_1", status: "running", active: true }] }),
  });
  await handlers.get("session_start")?.({}, ctx);
  await commands.get("goal")?.handler("keep watching", ctx);

  const update = await invokeBeforeAgentStart(handlers, ctx, "base");
  assert.equal(update.systemPrompt, "base");
  assert.deepEqual(update.sections, {});
  assert.match(update.message?.content ?? "", /ask_user_question\) holds this whole turn/);
  assert.match(update.message?.content ?? "", /Harvest finished background results before asking/);
});

const abortedOutcome = { messages: [{ role: "assistant", content: [], stopReason: "aborted" }] };
const answeredOutcome = { messages: [{ role: "assistant", content: [{ type: "text", text: "Here is the answer." }], stopReason: "stop" }] };
const networkFailureOutcome = { messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "fetch failed" }] };

test("TUI goal settings opens the interactive page and its toggles persist", async (t) => {
  isolatePreferences(t);
  const h = createContinuationHarness();
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    inverse: (text: string) => text,
  };
  let opened = false;
  let closed = false;
  Object.assign(h.ctx, { mode: "tui", hasUI: true });
  Object.assign(h.ctx.ui, {
    async custom(factory: Function) {
      opened = true;
      const page = factory({ requestRender() {} }, theme, {}, () => { closed = true; });
      assert.match(page.render(80).join("\n"), /Goal execution settings/);
      page.handleInput(" ");
      await new Promise<void>((resolve) => setImmediate(resolve));
      page.handleInput("\x1b[B");
      page.handleInput("\r");
      await new Promise<void>((resolve) => setImmediate(resolve));
      page.handleInput("\x1b[B");
      page.handleInput(" ");
      await new Promise<void>((resolve) => setImmediate(resolve));
      page.handleInput("\x1b");
    },
  });
  await h.commands.get("goal")?.handler("settings", h.ctx);
  assert.equal(opened, true);
  assert.equal(closed, true);
  const next = createContinuationHarness();
  await next.handlers.get("session_start")?.({}, next.ctx);
  const inspected = await next.tools.get("get_goal")!.execute("inspect", {}, undefined, undefined, toolContext(next.ctx));
  assert.deepEqual((inspected.details as { preferences: unknown }).preferences, { autoContinue: false, conversationalResume: false, pauseOnEscape: false, autoStartFromOutcome: false });
  assert.equal(h.entries.length, 0);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
  await next.handlers.get("session_shutdown")?.({}, next.ctx);
});

test("all settings persist across extension recreation without disabling kickoff or explicit resumes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const first = createContinuationHarness();
  await first.handlers.get("session_start")?.({}, first.ctx);
  await first.commands.get("goal")?.handler("settings auto-continue off", first.ctx);
  await first.commands.get("goal")?.handler("settings conversational-resume off", first.ctx);
  await first.commands.get("goal")?.handler("settings pause-on-escape off", first.ctx);
  assert.equal(first.entries.length, 0, "configuring controls does not create a goal");
  await first.handlers.get("session_shutdown")?.({}, first.ctx);

  const h = createContinuationHarness();
  const readyNextStep = todoContinuationSteps(h.events, 1);
  await h.handlers.get("session_start")?.({}, h.ctx);
  const inspected = await h.tools.get("get_goal")!.execute("settings", {}, undefined, undefined, toolContext(h.ctx));
  assert.deepEqual((inspected.details as { preferences: unknown }).preferences, { autoContinue: false, conversationalResume: false, pauseOnEscape: false, autoStartFromOutcome: false });
  await h.commands.get("goal")?.handler("settings", h.ctx);
  assert.match(h.notifications.at(-1)?.message ?? "", /Automatic continuation setting: off/);
  assert.match(h.notifications.at(-1)?.message ?? "", /Conversational resume setting: off/);
  assert.match(h.notifications.at(-1)?.message ?? "", /Pause on Esc setting: off/);
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  assert.equal(h.messages.length, 1, "goal kickoff remains explicit intent");
  const original = latestGoal(h.entries)?.goalId;
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  assert.ok(h.activeTools().includes("goal_resume"), "goal_resume stays statically registered");
  const refused = await h.tools.get("goal_resume")!.execute("disabled", {}, undefined, undefined, toolContext(h.ctx));
  assert.equal((refused.details as { ok: boolean }).ok, false);
  await h.commands.get("goal")?.handler("resume", h.ctx);
  assert.equal(h.messages.length, 2, "explicit resume queues a turn after an interrupt with the controls off");
  await h.commands.get("goal")?.handler("pause", h.ctx);
  await h.commands.get("goal")?.handler("resume", h.ctx);
  assert.equal(h.messages.length, 3, "explicit resume queues a turn after a manual pause with the controls off");
  assert.equal(latestGoal(h.entries)?.goalId, original);
  assert.equal(latestGoal(h.entries)?.status, "active");
  await settleNetworkFailure(h, readyNextStep);
  t.mock.timers.tick(120_000);
  await flushPromises();
  assert.equal(h.messages.length, 3, "explicit resume does not re-enable automatic idle continuation");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("Goal panel starts an exact saved Goal and applies lifecycle controls once in the current session", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 100_000 });
  isolatePreferences(t);
  const h = createPanelHarness(t);
  const readyNextStep = todoContinuationSteps(h.events, 1);
  let saved = { objective: "Ship the first change", status: "active" } as NonNullable<TaskContextRequest["savedGoal"]>;
  h.events.on(TASK_CONTEXT_EVENT, (request: TaskContextRequest) => {
    if (request.action === "adopt" && request.goalId) saved = { ...saved, goalId: request.goalId };
    if (request.action === "saved") request.savedGoal = saved;
  });
  await h.handlers.get("session_start")?.({}, h.ctx);
  assert.equal(panelRequest(h.events, { action: "probe" }).available, true);
  assert.equal(panelRequest(h.events, { action: "state" }).autoContinue, true);
  assert.equal(h.panel({ action: "start", objective: "Stale objective" }).startedGoalId, undefined);
  const start = h.panel({ action: "start", objective: saved.objective });
  const goalId = start.startedGoalId;
  assert.ok(goalId);
  assert.equal(currentGoalSnapshot(h.ctx)?.goalId, goalId);
  assert.equal(panelRequest(h.events, { action: "state" }).goalId, goalId);
  assert.equal(h.panel({ action: "start", objective: saved.objective }).startedGoalId, undefined);
  assert.equal(h.messages.length, 1, "a repeated start cannot send another kickoff");

  h.setBusy(true);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  assert.equal(panelRequest(h.events, { action: "pause", sessionId: "other-session", goalId }).handled, undefined);
  assert.equal(h.panel({ action: "pause", goalId: "older-goal" }).handled, undefined);
  assert.equal(h.panel({ action: "pause", goalId }).handled, true);
  assert.equal(h.panel({ action: "pause", goalId }).handled, undefined);
  assert.equal(h.getAborts(), 1);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
  h.setBusy(false);
  await h.handlers.get("agent_settled")?.({}, h.ctx);

  await h.commands.get("goal")?.handler("settings auto-continue off", h.ctx);
  assert.equal(panelRequest(h.events, { action: "state" }).autoContinue, false);
  const resume = { action: "resume", sessionId: h.ctx.sessionManager.getSessionId(), goalId } as const;
  assert.equal(panelRequest(h.events, resume).handled, true);
  assert.equal(panelRequest(h.events, resume).handled, undefined);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.equal(h.messages.length, 2, "manual resume sends one wake even with automatic continuation off");
  await settleNetworkFailure(h, readyNextStep);
  t.mock.timers.tick(120_000);
  await flushPromises();
  assert.equal(h.messages.length, 2);
  assert.equal(h.panel({ action: "details", goalId }).handled, true);
  const details = h.notifications.at(-1)?.message;
  await h.commands.get("goal")?.handler("", h.ctx);
  assert.equal(details, h.notifications.at(-1)?.message, "the panel shows the existing Goal status");

  assert.equal(h.panel({ action: "complete", goalId }).handled, true);
  assert.equal(h.panel({ action: "complete", goalId }).handled, undefined);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "complete");
  saved = { objective: "Ship the next change", status: "active" };
  const nextId = h.panel({ action: "start", objective: saved.objective }).startedGoalId;
  assert.ok(nextId && nextId !== goalId);
  h.setBusy(true);
  assert.equal(h.panel({ action: "cancel", goalId }).handled, undefined);
  assert.equal(currentGoalSnapshot(h.ctx)?.goalId, nextId);
  assert.equal(h.panel({ action: "cancel", goalId: nextId }).handled, true);
  assert.equal(h.panel({ action: "cancel", goalId: nextId }).handled, undefined);
  assert.equal(currentGoalSnapshot(h.ctx), null);
  assert.equal(panelRequest(h.events, { action: "state" }).goalId, undefined);
  assert.equal(h.getAborts(), 1, "clear releases the Goal without aborting the foreground turn");
});

for (const path of ["pause", "interrupt", "handback"] as const) {
  test(`budget debits the owning run across ${path}, excluding later paused conversation`, async t => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    isolatePreferences(t);
    const h = createPanelHarness(t);
    const goal = createGoalSnapshot("Verify the patch", 100);
    const { goalId } = goal;
    h.entries.push({ type: "custom", customType: "pi-better-goal", data: goalSetEntry(goal, "runtime") });
    await h.handlers.get("session_start")?.({}, h.ctx);
    await h.handlers.get("agent_start")?.({}, h.ctx);
    if (path === "pause") assert.equal(h.panel({ action: "pause", goalId }).handled, true);
    else if (path === "interrupt") h.terminalInput("\x1b");
    else await h.tools.get("update_goal")!.execute("handoff", { status: "human", nextAction: "Choose a target" }, undefined, undefined, toolContext(h.ctx));
    assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
    assert.equal(h.panel({ action: "resume", goalId }).handled, undefined, "unsettled usage cannot be bypassed");
    const result = { messages: [{ role: "assistant", content: [], usage: { totalTokens: 110 } }] };
    await h.handlers.get("agent_end")?.(result, h.ctx);
    await h.handlers.get("agent_settled")?.({}, h.ctx);
    assert.equal(currentGoalSnapshot(h.ctx)?.usage.tokensUsed, 110);
    assert.equal(currentGoalSnapshot(h.ctx)?.status, "budgetLimited");
    assert.equal(h.panel({ action: "resume", goalId }).handled, undefined);
    await h.handlers.get("agent_start")?.({}, h.ctx);
    await h.handlers.get("agent_end")?.(result, h.ctx);
    assert.equal(currentGoalSnapshot(h.ctx)?.usage.tokensUsed, 110);
    assert.equal(h.messages.length, 0);
  });
}

test("a paused Goal keeps its usage and a branch switch cannot debit the restored copy", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const h = createPanelHarness(t);
  const goal = createGoalSnapshot("Verify the patch", 100);
  const { goalId } = goal;
  h.entries.push({ type: "custom", customType: "pi-better-goal", data: goalSetEntry(goal, "runtime") });
  await h.handlers.get("session_start")?.({}, h.ctx);
  const end = async () => {
    await h.handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: [], usage: { totalTokens: 60 } }] }, h.ctx);
    await h.handlers.get("agent_settled")?.({}, h.ctx);
  };
  await h.handlers.get("agent_start")?.({}, h.ctx);
  assert.equal(h.panel({ action: "pause", goalId }).handled, true);
  await end();
  assert.equal(currentGoalSnapshot(h.ctx)?.usage.tokensUsed, 60);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await end();
  assert.equal(currentGoalSnapshot(h.ctx)?.usage.tokensUsed, 60);
  assert.equal(h.panel({ action: "resume", goalId }).handled, true);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  h.entries.splice(1);
  await h.handlers.get("session_tree")?.({}, h.ctx);
  await end();
  assert.equal(currentGoalSnapshot(h.ctx)?.usage.tokensUsed, 0);
});

test("a manual Goal continues once per click and stops at its foreground budget", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const h = createPanelHarness(t);
  const goal = createGoalSnapshot("Verify the deployment", 100);
  const { goalId } = goal;
  h.entries.push({ type: "custom", customType: "pi-better-goal", data: goalSetEntry(goal, "runtime") });
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("settings auto-continue off", h.ctx);
  for (const totalTokens of [60, 45]) {
    const count = h.messages.length;
    assert.equal(h.panel({ action: "resume", goalId }).handled, true);
    assert.equal(h.panel({ action: "resume", goalId }).handled, undefined);
    await h.handlers.get("agent_start")?.({}, h.ctx);
    await h.handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: [], usage: { totalTokens } }] }, h.ctx);
    await h.handlers.get("agent_settled")?.({}, h.ctx);
    t.mock.timers.tick(120_000);
    await flushPromises();
    assert.equal(h.messages.length, count + 1);
  }
  assert.equal(currentGoalSnapshot(h.ctx)?.usage.tokensUsed, 105);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "budgetLimited");
  assert.equal(h.panel({ action: "resume", goalId }).handled, undefined);
  assert.equal(h.panel({ action: "budget", goalId, value: "200" }).handled, true);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
  assert.equal(h.messages.length, 2);
  assert.equal(h.panel({ action: "resume", goalId }).handled, true);
  assert.equal(h.messages.length, 3);
});

test("a manual grouped wait survives reload and offers one interpretation when all results arrive", async t => {
  isolatePreferences(t);
  const h = createPanelHarness(t);
  const goal = createGoalSnapshot("Check CI and the database", null);
  h.entries.push({ type: "custom", customType: "pi-better-goal", data: goalSetEntry(goal, "runtime") });
  const wait: NonNullable<BackgroundProviderSnapshot["waits"]>[number] = {
    waitId: "wait-checks", generation: 3, phase: "waiting", observer: "Background Tasks", automatic: true, goalAnchor: null,
    owner: { sessionId: "panel-session", workspace: h.ctx.cwd, branchId: null, goalId: goal.goalId },
    dependencies: [
      { id: "ci", label: "CI", terminalRevision: 1, terminalOutcome: "failed" },
      { id: "database", label: "Database check", running: true, terminalRevision: 0, terminalOutcome: null },
    ],
  };
  let observed = wait;
  let notify = () => {};
  h.events.emit("pi-better-goal:register-provider", { id: "checks", activityVersion: 1,
    getActivity: () => ({ providerId: "checks", items: [], waits: [observed], nextDeadline: null }),
    onActivityChanged(fn: () => void) { notify = fn; return () => {}; },
  });
  const start = () => h.handlers.get("session_start")?.({}, h.ctx);
  await start();
  await h.commands.get("goal")!.handler("settings auto-continue off", h.ctx);
  const snapshot = structuredClone(h.entries);
  const replayed = replayGoalDecision(h.entries, false);
  assert.equal(replayed?.decision.state, "waiting");
  assert.deepEqual(replayed?.decision.waits?.[0], wait);
  assert.equal(replayed?.legacy.status, "active");
  assert.deepEqual(h.entries, snapshot);
  assert.equal(h.messages.length, 0);
  await start();
  assert.equal(panelRequest(h.events, { action: "state" }).canContinue, false);
  await h.commands.get("goal")!.handler("resume", h.ctx);
  assert.equal(h.messages.length, 0);

  observed = { ...wait, phase: "ready", dependencies: [wait.dependencies[0]!,
    { id: "database", terminalRevision: 1, terminalOutcome: "cancelled" }] };
  notify();
  await flushPromises();
  assert.equal(panelRequest(h.events, { action: "state" }).canContinue, true);
  assert.equal(h.panel({ action: "resume", goalId: goal.goalId }).handled, true);
  assert.match(JSON.stringify(h.messages[0]), /wait-checks generation 3/);
  await start();
  assert.equal(panelRequest(h.events, { action: "state" }).canContinue, false);
  assert.equal(panelRequest(h.events, { action: "state" }).autoContinue, false);
  assert.equal(h.messages.length, 1);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
});

test("Goal panel edits a held Goal and its budget without resetting usage or continuation", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const h = createPanelHarness(t);
  const goal = createGoalSnapshot("Check the original output", 900, 100);
  const { goalId } = goal;
  goal.usage = { tokensUsed: 500, activeSeconds: 20 };
  const hold = { ...createContinuationState(goalId, 100), blocked: true, noProgressRetries: 10 };
  h.entries.push({ type: "custom", customType: "pi-better-goal", data: goalSetEntry(goal, "runtime") },
    { type: "custom", customType: "pi-better-goal", data: continuationStateEntry(hold) });
  const startBranch = h.entries.slice();
  const edits: TaskContextRequest[] = [];
  h.events.on(TASK_CONTEXT_EVENT, (request: TaskContextRequest) => {
    if (request.action === "edit") edits.push({ ...request });
  });
  await h.handlers.get("session_start")?.({}, h.ctx);
  const reads = t.mock.method(h.ctx.sessionManager, "getBranch");
  for (let frame = 0; frame < 60; frame++) {
    const state = panelRequest(h.events, { action: "state" });
    assert.equal(state.goalId, goalId);
    assert.equal(state.held, true);
  }
  assert.equal(reads.mock.callCount(), 0, "redraws never replay session history");
  assert.equal(h.panel({ action: "edit", goalId, value: "/skill:other" }).handled, undefined);
  h.setBusy(true);
  assert.equal(h.panel({ action: "edit", goalId, value: "A competing objective" }).handled, undefined);
  h.setBusy(false);
  assert.equal(h.panel({ action: "edit", goalId, value: " Check the revised output " }).handled, true);
  assert.deepEqual(edits, [{ action: "edit", goalId, objective: "Check the revised output" }]);
  assert.equal(h.panel({ action: "budget", goalId, value: "500" }).handled, undefined);
  assert.equal(h.panel({ action: "budget", goalId, value: "1e3" }).handled, undefined);
  assert.equal(h.panel({ action: "budget", goalId, value: "1200" }).handled, true);
  const active = currentGoalSnapshot(h.ctx)!;
  assert.deepEqual(active.usage, goal.usage);
  assert.equal(active.activeStartedAt, goal.activeStartedAt);
  assert.equal(active.tokenBudget, 1200);
  assert.equal(active.status, "active");
  assert.equal(active.objective, "Check the revised output");
  assert.deepEqual(latestContinuationState(h.entries), hold);
  assert.equal(panelRequest(h.events, { action: "state" }).held, true);
  assert.equal(h.messages.length, 0);

  assert.equal(h.panel({ action: "pause", goalId }).handled, true);
  assert.equal(h.panel({ action: "edit", goalId, value: "Verify the updated result" }).handled, true);
  assert.equal(h.panel({ action: "budget", goalId, value: "" }).handled, true);
  assert.equal(currentGoalSnapshot(h.ctx)?.tokenBudget, null);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
  assert.deepEqual(latestContinuationState(h.entries), hold);

  assert.equal(h.panel({ action: "resume", goalId }).handled, true);
  assert.equal(h.panel({ action: "resume", goalId }).handled, undefined);
  assert.equal(panelRequest(h.events, { action: "state" }).held, false);
  assert.equal(h.messages.length, 1);
  assert.match((h.messages[0] as { content: string }).content, /Verify the updated result/);

  h.entries.splice(0, h.entries.length, ...startBranch);
  await h.handlers.get("session_tree")?.({}, h.ctx);
  assert.equal(panelRequest(h.events, { action: "state" }).held, true, "changing branch reloads the persisted hold");
});

test("Goal panel refuses edits and budget changes on a command-bound Goal", async (t) => {
  isolatePreferences(t);
  const h = createPanelHarness(t);
  const goal = createGoalSnapshot("/run check", null, 100, { name: "run", args: "check", path: "/fixture/run.ts", source: "extension" });
  h.entries.push({ type: "custom", customType: "pi-better-goal", data: goalSetEntry({ ...goal, status: "paused" }, "runtime") });
  await h.handlers.get("session_start")?.({}, h.ctx);
  assert.equal(h.panel({ action: "edit", goalId: goal.goalId, value: "Another objective" }).handled, undefined);
  assert.equal(h.panel({ action: "budget", goalId: goal.goalId, value: "1200" }).handled, undefined);
  assert.match(h.notifications.at(-1)?.message ?? "", /bound to a command or workflow/);
  assert.equal(h.entries.length, 1);
});

test("Goal panel edits preserve a scheduled automatic wake and use the new objective", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const h = createPanelHarness(t);
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("Review the build output", h.ctx);
  const goalId = currentGoalSnapshot(h.ctx)!.goalId;
  await settleNetworkFailure(h, h.declareNextAction);
  assert.equal(h.panel({ action: "edit", goalId, value: "Review the packaging output" }).handled, true);
  t.mock.timers.tick(120_000);
  await flushPromises();
  assert.equal(h.messages.length, 2, "the scheduled wake follows the initial kickoff exactly once");
  assert.match((h.messages[1] as { content: string }).content, /Review the packaging output/);
});

test("automatic continuation off cancels pending declared and drain wakes but preserves drain observation", async (t) => {
  for (const kind of ["declared", "drain"] as const) {
    await t.test(kind, async (subtest) => {
      subtest.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
      isolatePreferences(subtest);
      const h = createContinuationHarness();
      const work = fixtureBackgroundWork(h);
      await h.handlers.get("session_start")?.({}, h.ctx);
      await h.commands.get("goal")?.handler("watch recurring work", h.ctx);
      await settleNetworkFailure(h);
      await settleNetworkFailure(h, kind === "declared" ? h.declareNextAction : undefined);
      assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 1);
      if (kind === "drain") {
        work.start();
        await h.commands.get("harness-settings")?.handler("better-activity", h.ctx);
        work.finish();
        await h.commands.get("harness-settings")?.handler("better-activity", h.ctx);
        assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 0);
      }
      const before = h.messages.length;
      await h.commands.get("goal")?.handler("settings auto-continue off", h.ctx);
      subtest.mock.timers.tick(120_000);
      await flushPromises();
      assert.equal(h.messages.length, before, "already scheduled wakes are cancelled");
      assert.equal(latestGoal(h.entries)?.status, "active", "disabling automation does not pause or complete the goal");

      await settleNetworkFailure(h);
      await settleNetworkFailure(h);
      work.start();
      await h.commands.get("harness-settings")?.handler("better-activity", h.ctx);
      work.finish();
      await h.commands.get("harness-settings")?.handler("better-activity", h.ctx);
      assert.equal(latestContinuationState(h.entries)?.noProgressRetries, 0, "disabled wakes still observe background progress");
      subtest.mock.timers.tick(120_000);
      await flushPromises();
      assert.equal(h.messages.length, before, "new drains cannot wake while the control is off");

      await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
      assert.ok(h.activeTools().includes("goal_resume"), "automatic continuation does not control conversational resume");
      const resumed = await h.tools.get("goal_resume")!.execute("resume", {}, undefined, undefined, toolContext(h.ctx));
      assert.equal((resumed.details as { ok: boolean }).ok, true);
      assert.equal(h.messages.length, before + 1);
      await h.handlers.get("session_shutdown")?.({}, h.ctx);
    });
  }
});

test("conversational resume off refuses the tool without mutating active tools while retaining paused guidance", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const h = createContinuationHarness(undefined, { hasUI: true });
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
  const toolsBefore = h.activeTools();
  assert.ok(toolsBefore.includes("goal_resume"));
  await h.commands.get("goal")?.handler("settings conversational-resume off", h.ctx);
  assert.deepEqual(h.activeTools(), toolsBefore, "the control does not rewrite the active tool list");
  assert.equal(h.setActiveToolsCalls(), 0);
  assert.deepEqual(h.statuses, []);
  const before = h.messages.length;
  await h.handlers.get("input")?.({ source: "interactive", text: "go" }, h.ctx);
  const refused = await h.tools.get("goal_resume")!.execute("stale-call", { reason: "user said go" }, undefined, undefined, toolContext(h.ctx));
  assert.equal((refused.details as { ok: boolean }).ok, false, "stale or direct tool calls cannot bypass the control");
  assert.match((refused.content[0] as { text: string }).text, /Only the user can resume with \/goal resume\./);
  assert.equal(latestGoal(h.entries)?.status, "paused");
  assert.equal(h.messages.length, before);
  const prompt = await invokeBeforeAgentStart(h.handlers, h.ctx, "base");
  assert.equal(prompt.systemPrompt, "base");
  assert.deepEqual(prompt.sections, {});
  assert.match(prompt.message?.content ?? "", /do not continue the goal's work until it is resumed/);
  assert.doesNotMatch(prompt.message?.content ?? "", /goal_resume/, "the model is not invited to call a disabled tool");
  await h.commands.get("goal")?.handler("settings conversational-resume on", h.ctx);
  assert.deepEqual(h.activeTools(), toolsBefore);
  assert.equal(h.setActiveToolsCalls(), 0);
  assert.equal(h.messages.length, before, "enabling the control itself does not resume the goal");
  await h.commands.get("goal")?.handler("resume", h.ctx);
  await h.commands.get("goal")?.handler("settings conversational-resume off", h.ctx);
  await settleNetworkFailure(h, h.declareNextAction);
  const afterExplicit = h.messages.length;
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(h.messages.length, afterExplicit + 1, "conversational resume does not disable automatic continuation");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("re-enabling automatic continuation permits a declared wake that survives conversational settings changes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const h = createContinuationHarness();
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("settings auto-continue off", h.ctx);
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.handlers.get("agent_end")?.(answeredOutcome, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  const before = h.messages.length;
  await h.commands.get("goal")?.handler("settings auto-continue on", h.ctx);
  t.mock.timers.tick(60_000);
  await flushPromises();
  assert.equal(h.messages.length, before, "enabling continuation alone does not start work");

  await settleNetworkFailure(h, h.declareNextAction);
  t.mock.timers.tick(30_000);
  await flushPromises();
  await h.commands.get("goal")?.handler("settings conversational-resume off", h.ctx);
  await h.commands.get("goal")?.handler("settings", h.ctx);
  await h.commands.get("goal")?.handler("", h.ctx);
  t.mock.timers.tick(29_999);
  await flushPromises();
  assert.equal(h.messages.length, before);
  t.mock.timers.tick(1);
  await flushPromises();
  assert.equal(h.messages.length, before + 1, "unrelated setting changes and inspection leave the wake deadline alone");
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("invalid settings commands cannot replace the goal or modify preferences", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const h = createContinuationHarness();
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  const before = h.entries.length;
  for (const args of ["settings unknown off", "settings auto-continue", "settings auto-continue false", "settings conversational-resume on extra"]) {
    await h.commands.get("goal")?.handler(args, h.ctx);
  }
  assert.equal(h.entries.length, before);
  const inspected = await h.tools.get("get_goal")!.execute("inspect", {}, undefined, undefined, toolContext(h.ctx));
  assert.deepEqual((inspected.details as { preferences: unknown }).preferences, { autoContinue: true, conversationalResume: true, pauseOnEscape: true, autoStartFromOutcome: false });
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

test("preference save failures report an error without changing runtime settings or the goal", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  isolatePreferences(t);
  const h = createContinuationHarness(undefined, { hasUI: true });
  await h.handlers.get("session_start")?.({}, h.ctx);
  await h.commands.get("goal")?.handler("settings conversational-resume off", h.ctx);
  await h.commands.get("goal")?.handler("keep watching", h.ctx);
  await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
  const before = h.entries.length;
  writeFileSync(goalPreferencesPath(), "{not valid JSON");
  await h.commands.get("goal")?.handler("settings conversational-resume on", h.ctx);
  assert.equal(h.notifications.at(-1)?.type, "error");
  assert.match(h.notifications.at(-1)?.message ?? "", /not valid JSON/);
  assert.equal(h.entries.length, before);
  assert.ok(h.activeTools().includes("goal_resume"), "goal_resume stays statically registered");
  const inspected = await h.tools.get("get_goal")!.execute("inspect", {}, undefined, undefined, toolContext(h.ctx));
  assert.equal((inspected.details as { preferences: { conversationalResume: boolean } }).preferences.conversationalResume, false);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

function isolatePreferences(t: TestContext): void {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const root = mkdtempSync(join(tmpdir(), "pi-goal-preferences-"));
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
}

type PanelControlRequest = Extract<GoalPanelStartRequest, { goalId: string }>;
type PanelStartRequest = Extract<GoalPanelStartRequest, { action: "start" }>;

function panelRequest<A extends "probe" | "state">(events: EventEmitter, request: { action: A }): Extract<GoalPanelStartRequest, { action: A }>;
function panelRequest(events: EventEmitter, request: PanelStartRequest): PanelStartRequest;
function panelRequest(events: EventEmitter, request: PanelControlRequest): PanelControlRequest;
function panelRequest(events: EventEmitter, request: GoalPanelStartRequest): GoalPanelStartRequest {
  const response = { ...request };
  events.emit(GOAL_PANEL_START_EVENT, response);
  return response;
}

function createPanelHarness(t: TestContext) {
  const h = createContinuationHarness(undefined, { hasUI: true, mode: "tui" });
  const sessionId = "panel-session";
  Object.assign(h.ctx.sessionManager, { getSessionId: () => sessionId });
  t.after(async () => { await h.handlers.get("session_shutdown")?.({}, h.ctx); });
  function panel(request: Omit<PanelStartRequest, "sessionId">): PanelStartRequest;
  function panel(request: Omit<PanelControlRequest, "sessionId">): PanelControlRequest;
  function panel(request: Omit<PanelStartRequest, "sessionId"> | Omit<PanelControlRequest, "sessionId">) {
    if (request.action === "start") return panelRequest(h.events, { ...request, sessionId });
    return panelRequest(h.events, { ...request, sessionId });
  }
  return { ...h, panel };
}

async function declareNextAction(tools: Map<string, ToolDefinition>, ctx: ExtensionContext): Promise<void> {
  const result = await tools.get("update_goal")!.execute("declare", {
    status: "continue", nextAction: "Review the latest result and check the next step.",
  }, undefined, undefined, toolContext(ctx));
  assert.equal((result.details as { ok: boolean }).ok, true, JSON.stringify(result.content));
}

function todoContinuationSteps(events: EventEmitter, count: number): () => void {
  const openStepIds = Array.from({ length: count }, (_, index) => `step-${index + 1}`);
  let next = 0;
  let readyStepIds: string[] = [];
  events.on(TASK_CONTEXT_EVENT, (request: TaskContextRequest) => {
    if (request.action !== "continuation") return;
    Object.assign(request, { readyStepIds, openStepIds, allStepsComplete: false });
  });
  return () => {
    const id = openStepIds[next++];
    assert.ok(id, "the test Todo has an unused step");
    readyStepIds = [id];
  };
}

async function settleNetworkFailure(
  h: ReturnType<typeof createContinuationHarness>,
  cause?: () => Promise<void> | void,
): Promise<void> {
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await cause?.();
  await h.handlers.get("agent_end")?.(networkFailureOutcome, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
}

async function settlePermissionFailure(h: ReturnType<typeof createContinuationHarness>, assistantText: string, structured = true): Promise<void> {
  // These are message fixtures, not executed tools: no real credentials or
  // process inventory are read. Both failures are identical on every turn.
  const outcome = {
    messages: [
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "fixture-cache", name: "read", arguments: { path: "/__goal_issue_415_fixture__/credentials/cache.json" } },
          { type: "toolCall", id: "fixture-process", name: "bash", arguments: { command: "fixture-process-inspection --pid 4242" } },
        ],
      },
      {
        role: "toolResult", toolCallId: "fixture-cache", toolName: "read", isError: true,
        content: [{ type: "text", text: "EPERM: operation not permitted, open '/__goal_issue_415_fixture__/credentials/cache.json'" }],
      },
      {
        role: "toolResult", toolCallId: "fixture-process", toolName: "bash", isError: true,
        content: [{ type: "text", text: "Process inspection denied: operation not permitted (EPERM)." }],
      },
      { role: "assistant", content: [{ type: "text", text: assistantText }], stopReason: "stop" },
    ],
  };
  await h.handlers.get("agent_start")?.({}, h.ctx);
  if (structured) await h.handlers.get("tool_result")?.({
    toolName: "subagent_result", toolCallId: "fixture-result", input: { id: "worker-one" }, isError: false,
    content: [{ type: "text", text: assistantText }], details: { permissionBlockers: fixtureBlockers() },
  }, h.ctx);
  await h.handlers.get("agent_end")?.(outcome, h.ctx);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
}

async function exhaustNoProgressRetries(
  h: ReturnType<typeof createContinuationHarness>,
  t: TestContext,
  readyNextStep: () => void,
): Promise<void> {
  for (let attempt = 0; attempt <= 10; attempt += 1) {
    await settleNetworkFailure(h, readyNextStep);
    if (attempt < 10) {
      t.mock.timers.tick(60_000 * (attempt + 1));
      await flushPromises();
    }
  }
}

function createContinuationHarness(signal?: AbortSignal, options: { hasUI?: boolean; mode?: ExtensionContext["mode"]; factory?: typeof extension; producerPath?: string; registeredTools?: ReturnType<ExtensionAPI["getAllTools"]> } = {}) {
  const entries: SessionEntry[] = [];
  const tools = new Map<string, ToolDefinition>();
  let active: string[] = [];
  const statuses: Array<string | undefined> = [];
  const notifications: Array<{ message: string; type?: string }> = [];
  const commands = new Map<string, CommandDefinition>();
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const messages: unknown[] = [];
  const sendOptions: unknown[] = [];
  const events = new EventEmitter();
  const shortcuts = new Set<string>();
  let idle = true;
  let aborts = 0;
  let setActiveToolsCalls = 0;
  const terminalListeners = new Set<Parameters<ExtensionContext["ui"]["onTerminalInput"]>[0]>();
  let autocomplete = false;
  let overlay = false;
  const editor = { render: () => [], invalidate() {}, onEscape() {}, isShowingAutocomplete: () => autocomplete };
  let terminalFocus: unknown = editor;

  const ctx = {
    hasUI: options.hasUI ?? false,
    mode: options.mode,
    isIdle: () => idle,
    signal,
    abort: () => {
      aborts += 1;
    },
    sessionManager: { getBranch: () => entries },
    ui: {
      confirm: async () => true,
      notify: (message: string, type?: string) => notifications.push({ message, ...(type ? { type } : {}) }),
      setStatus: (_key: string, value: string | undefined) => {
        statuses.push(value);
      },
      setWidget(_key: string, factory: unknown) {
        if (options.mode === "tui" && typeof factory === "function") {
          factory({ requestRender() {}, getFocusedComponent: () => terminalFocus, hasOverlay: () => overlay }, { fg: (_color: string, text: string) => text });
        }
      },
      onTerminalInput(handler: Parameters<ExtensionContext["ui"]["onTerminalInput"]>[0]) {
        terminalListeners.add(handler);
        return () => { terminalListeners.delete(handler); };
      },
    },
  } as unknown as ExtensionContext;

  const pi = {
    events,
    getAllTools: () => options.registeredTools ?? ["subagent_result", "subagent_output"].map((name) => ({
      name, sourceInfo: { path: options.producerPath ?? fileURLToPath(new URL("../../pi-better-subagents/index.ts", import.meta.url)) },
    })),
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) {
      setActiveToolsCalls += 1;
      active = [...names];
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message: unknown, options?: unknown) {
      messages.push(message);
      sendOptions.push(options);
    },
    registerCommand(name: string, command: CommandDefinition) {
      commands.set(name, command);
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
      // Pi activates newly registered tools by default.
      active.push(tool.name);
    },
    registerShortcut(name: string) {
      shortcuts.add(name);
    },
    on(event: string, handler: (event: unknown, context: ExtensionContext) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;

  (options.factory ?? extension)(pi);
  return {
    commands,
    handlers,
    messages,
    sendOptions,
    ctx,
    entries,
    events,
    shortcuts,
    tools,
    declareNextAction: () => declareNextAction(tools, ctx),
    statuses,
    notifications,
    terminalListeners,
    terminalInput: (data: string) => [...terminalListeners].map((handler) => handler(data)),
    setAutocomplete: (value: boolean) => { autocomplete = value; },
    setOverlay: (value: boolean) => { overlay = value; },
    setTerminalFocus: (value: unknown) => { terminalFocus = value; },
    restoreEditorFocus: () => { terminalFocus = editor; },
    activeTools: () => [...active],
    setActiveToolsCalls: () => setActiveToolsCalls,
    setBusy: (busy: boolean) => {
      idle = !busy;
    },
    getAborts: () => aborts,
  };
}

function fixtureBlockers(runId = "worker-one", policySnapshotId = "policy-one") {
  return ["credential-files", "process-inspection"].map((resource) => ({
    version: 1, kind: "permission-blocker", context: "worker", resource, basis: "os-permission-error",
    operation: resource === "credential-files" ? "fixture-cache-read" : "fixture-process-inspect",
    remoteOutcome: "unknown", incidentId: `fixture-${resource}`, runId, policySnapshotId,
  }));
}

async function reportPermissionBlockers(h: ReturnType<typeof createContinuationHarness>, permissionBlockers: unknown, toolName = "subagent_result") {
  await h.handlers.get("tool_result")?.({ toolName, toolCallId: "fixture-result", input: { id: "worker-one" }, isError: false,
    content: [{ type: "text", text: "EPERM: fixture access is denied." }], details: { permissionBlockers } }, h.ctx);
}

async function inspectPermissionHold(h: ReturnType<typeof createContinuationHarness>): Promise<PermissionHold> {
  const result = await h.tools.get("get_goal")!.execute("inspect", {}, undefined, undefined, toolContext(h.ctx));
  return (result.details as { permissionHold: PermissionHold }).permissionHold;
}

function permissionRecords(h: ReturnType<typeof createContinuationHarness>) {
  return h.entries.filter((entry) => entry.type === "custom" && entry.customType === "pi-better-goal")
    .map((entry) => entry.data as { kind: string; blocker?: unknown })
    .filter((data) => data.kind.startsWith("permission-"));
}

function latestGoal(entries: SessionEntry[]) {
  let goal: { goalId?: string; status?: string; objective?: string; pauseReason?: string } | undefined;
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== "pi-better-goal" || !entry.data || typeof entry.data !== "object") {
      continue;
    }
    const data = entry.data as { kind?: unknown; goal?: unknown };
    if (data.kind === "set" && data.goal && typeof data.goal === "object") {
      goal = data.goal as { goalId?: string; status?: string; objective?: string; pauseReason?: string };
    }
  }
  return goal;
}

function latestContinuationState(entries: SessionEntry[]) {
  let state: ContinuationState | undefined;
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== "pi-better-goal" || !entry.data || typeof entry.data !== "object") {
      continue;
    }
    const data = entry.data as { kind?: unknown; state?: unknown };
    if (data.kind === "continuation-state" && data.state && typeof data.state === "object") {
      state = data.state as ContinuationState;
    }
  }
  return state;
}

function fixtureActivity(active: boolean) {
  return { providerId: "fixture", items: active ? [{ id: "work", status: "running", active: true }] : [] };
}

function fixtureBackgroundWork(h: ReturnType<typeof createContinuationHarness>) {
  let active = false;
  let attempt = 0;
  let terminalResult: BackgroundTerminalResult | undefined;
  h.events.emit("pi-better-goal:register-provider", {
    id: "fixture",
    getActivity(): BackgroundProviderSnapshot {
      if (active || !terminalResult) return fixtureActivity(active);
      return { providerId: "fixture", items: [{ id: "work", status: "succeeded", active: false, terminal: true, terminalResult }] };
    },
  });
  return {
    start() { active = true; },
    finish() {
      const goalId = latestGoal(h.entries)?.goalId;
      assert.ok(goalId);
      terminalResult = { id: `work-result-${++attempt}`, goalId, callback: false };
      active = false;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function flushPromises(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}
