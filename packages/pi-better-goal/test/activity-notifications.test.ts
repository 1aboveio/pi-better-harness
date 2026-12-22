import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "./extension-fixture.js";
import type { ActivitySnapshot, BackgroundWorkItem } from "../src/types.js";
import { currentGoalSnapshot, continuationStateEntry, createContinuationState } from "../src/goal-state.js";

function completedWorker(ctx: ExtensionContext): BackgroundWorkItem {
  const goal = currentGoalSnapshot(ctx);
  assert.ok(goal);
  return {
    id: "worker", status: "completed", active: false, terminal: true,
    terminalResult: { id: "worker-result", callback: false, goalId: goal.goalId },
  };
}

for (const failure of ["throw", "explicit"]) {
  test(`Goal preserves unverified ${failure} coverage until a verified notification`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 100_000 });
    const events = new EventEmitter(), handlers = new Map<string, any>(), commands = new Map<string, any>();
    const entries: any[] = [], messages: any[] = [], snapshots: ActivitySnapshot[] = [];
    const ctx = { hasUI: false, cwd: "/owner", isIdle: () => true,
      sessionManager: { getSessionId: () => "owner", getBranch: () => entries }, ui: { notify() {}, setWidget() {} } } as unknown as ExtensionContext;
    extension({ events, on: (key: string, handler: any) => handlers.set(key, handler),
      registerCommand: (key: string, command: any) => commands.set(key, command), registerTool() {},
      appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
      sendMessage: (message: any) => messages.push(message),
    } as unknown as ExtensionAPI);
    let state = "running", reads = 0, notify = () => {};
    let completion: BackgroundWorkItem | undefined;
    events.on("pi-better-goal:activity", value => snapshots.push(value));
    events.emit("pi-better-goal:register-provider", { id: "subagents", activityVersion: 1,
      onActivityChanged: (changed: () => void) => { notify = changed; return () => {}; },
      getActivity: () => {
        reads++;
        if (state === "unknown" && failure === "throw") throw new Error("scope rebuilding");
        return { providerId: "subagents", nextDeadline: null, coverage: state === "unknown" ? "unverified" : "verified",
          items: completion ? [completion] : state === "running" ? [{ id: "worker", status: "running", active: true }] : [] };
      },
    });
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    await handlers.get("session_start")({}, ctx);
    t.after(() => handlers.get("session_shutdown")({}, ctx));
    await commands.get("goal").handler("finish", ctx);
    await handlers.get("agent_start")({}, ctx);
    await handlers.get("agent_settled")({}, ctx);
    const before = messages.length;
    state = "unknown"; notify(); await flush();
    assert.equal(snapshots.at(-1)?.coverage, "unverified");
    await commands.get("harness-settings").handler("better-activity", ctx);
    assert.equal(snapshots.at(-1)?.coverage, "unverified", "a failed read must not resurrect a verified cache");
    await handlers.get("agent_settled")({}, ctx);
    const unknownReads = reads;
    t.mock.timers.tick(60_000); await flush();
    assert.equal(messages.length, before, "unknown activity cannot drain or send an idle continuation");
    assert.equal(reads, unknownReads, "no polling or retry timer is added");
    completion = completedWorker(ctx);
    state = "completed"; notify(); await flush();
    assert.equal(snapshots.at(-1)?.coverage, "verified");
    t.mock.timers.tick(60_000); await flush();
    assert.equal(messages.length, before + 1, "verified completion wakes the Goal once");
    t.mock.timers.tick(60_000); await flush();
    assert.equal(messages.length, before + 1);
  });
}

for (const inspection of ["command", "tool", "registration", "replacement"]) {
  test(`Goal keeps newer provider cache after overlapping ${inspection}`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 100_000 });
    const registering = inspection === "registration" || inspection === "replacement";
    const events = new EventEmitter(), handlers = new Map<string, any>();
    const commands = new Map<string, any>(), tools = new Map<string, any>();
    const entries: any[] = [], messages: any[] = [], snapshots: ActivitySnapshot[] = [];
    const ctx = { hasUI: false, cwd: "/owner", isIdle: () => true,
      sessionManager: { getSessionId: () => "owner", getBranch: () => entries },
      ui: { notify() {}, setWidget() {} } } as unknown as ExtensionContext;
    extension({ events, on: (key: string, handler: any) => handlers.set(key, handler),
      registerCommand: (key: string, command: any) => commands.set(key, command),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
      sendMessage: (message: any) => messages.push(message),
    } as unknown as ExtensionAPI);
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    let notify = () => {}, defer = false, reads = 0;
    let completion: BackgroundWorkItem | undefined;
    let resolveOld!: (value: any) => void;
    const provider = { id: "subagents", activityVersion: 1,
      onActivityChanged: (changed: () => void) => { notify = changed; return () => {}; },
      getActivity: () => {
        reads++;
        const value = { providerId: "subagents", coverage: "verified", nextDeadline: registering && !completion ? 100_001 : null,
          items: [completion ?? { id: "worker", status: "running", active: true }] };
        return defer ? new Promise(resolve => { resolveOld = resolve; }) : value;
      },
    };
    events.on("pi-better-goal:activity", value => snapshots.push(value));
    events.emit("pi-better-goal:register-provider", provider);
    await handlers.get("session_start")({}, ctx);
    await commands.get("goal").handler("finish", ctx);
    await handlers.get("agent_start")({}, ctx);
    await handlers.get("agent_settled")({}, ctx);
    t.after(() => handlers.get("session_shutdown")({}, ctx));
    defer = true;
    let oldInspection: Promise<void> | undefined;
    if (registering) {
      // Expire the cache without firing timers, then start an explicit read.
      t.mock.timers.setTime(100_001);
      oldInspection = commands.get("harness-settings").handler("better-activity", ctx);
    } else notify(); // A captures running, then waits while the task completes.
    assert.equal(typeof resolveOld, "function");
    defer = false;
    completion = completedWorker(ctx);
    notify();
    if (registering) {
      // Re-registering even the same object invalidates its in-flight reads.
      events.emit("pi-better-goal:register-provider", inspection === "replacement" ? { ...provider } : provider);
      await flush();
    } else if (inspection === "command") await commands.get("harness-settings").handler("better-activity", ctx);
    else await tools.get("get_background_activity").execute("inspect", {}, undefined, undefined, ctx);
    if (inspection !== "registration") assert.equal(snapshots.at(-1)?.backgroundRunning, false);
    resolveOld({ providerId: "subagents", nextDeadline: null,
      items: [{ id: "worker", status: "running", active: true }] });
    await oldInspection;
    await flush();
    if (registering) await commands.get("harness-settings").handler("better-activity", ctx);
    assert.equal(snapshots.at(-1)?.backgroundRunning, false, "pending pass must not reuse the older running result");
    const settledReads = reads, beforeWake = messages.length;
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(messages.length, beforeWake + 1, "completion still drains exactly once");
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(messages.length, beforeWake + 1);
    assert.equal(reads, settledReads, "null-deadline cache stays warm after completion");
  });
}

for (const transition of ["pause", "resume", "hold", "complete", "clear", "session_tree", "agent_start", "session_shutdown"]) {
  test(`Goal fences activity callbacks and deadlines across ${transition}`, async t => {
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 100_000 });
    const events = new EventEmitter();
    const handlers = new Map<string, any>();
    const commands = new Map<string, any>();
    const entries: any[] = [];
    let busy = false, calls = 0, wakes = 0;
    let callback = () => {};
    const ctx = { hasUI: false, cwd: "/owner", isIdle: () => !busy,
      sessionManager: { getSessionId: () => "owner", getBranch: () => entries }, ui: { notify() {}, setWidget() {} } } as unknown as ExtensionContext;
    extension({ events, on: (key: string, handler: any) => handlers.set(key, handler),
      registerCommand: (key: string, command: any) => commands.set(key, command), registerTool() {},
      appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
      sendMessage: () => wakes++,
    } as unknown as ExtensionAPI);
    events.emit("pi-better-goal:register-provider", { id: "subagents", activityVersion: 1,
      onActivityChanged: (notify: () => void) => { callback = notify; return () => {}; },
      getActivity: () => { calls++; return { providerId: "subagents", items: [], nextDeadline: Date.now() + 5_000 }; },
    });
    await handlers.get("session_start")({}, ctx);
    await commands.get("goal").handler("finish", ctx);
    const oldCallback = callback;
    if (transition === "resume") {
      await commands.get("goal").handler("pause", ctx);
      await commands.get("goal").handler("resume", ctx);
    } else if (transition === "hold") {
      const state = { ...createContinuationState(currentGoalSnapshot(ctx)!.goalId), blocked: true };
      entries.push({ type: "custom", customType: "pi-better-goal", data: continuationStateEntry(state) });
      await handlers.get("agent_settled")({}, ctx);
    } else if (["pause", "complete", "clear"].includes(transition)) await commands.get("goal").handler(transition, ctx);
    else {
      if (transition === "agent_start") busy = true;
      await handlers.get(transition)({}, ctx);
    }
    const before = calls, beforeWakes = wakes;
    oldCallback();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls, before, "old callback cannot query a replacement generation");
    t.mock.timers.tick(5_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (!["session_tree", "clear", "resume"].includes(transition)) assert.equal(calls, before, "held or busy scope cancels its deadline");
    assert.equal(wakes, beforeWakes, "observation does not authorize a model turn");
    if (transition !== "session_shutdown") await handlers.get("session_shutdown")({}, ctx);
  });
}

test("new activity providers cannot silently enter legacy compatibility polling", async () => {
  const events = new EventEmitter();
  const handlers = new Map<string, any>();
  let calls = 0;
  const ctx = { hasUI: false, cwd: "/owner", isIdle: () => true,
    sessionManager: { getSessionId: () => "owner", getBranch: () => [] }, ui: { setWidget() {} } } as unknown as ExtensionContext;
  extension({ events, on: (key: string, handler: any) => handlers.set(key, handler), registerCommand() {}, registerTool() {} } as unknown as ExtensionAPI);
  events.emit("pi-better-goal:register-provider", { id: "bad-v1", activityVersion: 1,
    getActivity: () => { calls++; return { providerId: "bad-v1", items: [] }; },
  });
  await handlers.get("session_start")({}, ctx);
  assert.equal(calls, 0, "v1 without notifications is refused, not treated as a legacy scanner");
  await handlers.get("session_shutdown")({}, ctx);
});

test("notification bursts do not exceed the explicit legacy compatibility budget", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 100_000 });
  const events = new EventEmitter(), handlers = new Map<string, any>();
  let legacyReads = 0, notify = () => {};
  let latest: ActivitySnapshot | undefined;
  const ctx = { hasUI: false, cwd: "/owner", isIdle: () => true,
    sessionManager: { getSessionId: () => "owner", getBranch: () => [] }, ui: { setWidget() {} } } as unknown as ExtensionContext;
  extension({ events, on: (key: string, handler: any) => handlers.set(key, handler), registerCommand() {}, registerTool() {} } as unknown as ExtensionAPI);
  events.on("pi-better-goal:activity", value => { latest = value; });
  events.emit("pi-better-goal:register-provider", { id: "subagents", activityVersion: 1,
    onActivityChanged: (changed: () => void) => { notify = changed; return () => {}; },
    getActivity: () => ({ providerId: "subagents", items: [{ id: "worker", status: "running", active: true }], nextDeadline: null }),
  });
  events.emit("pi-better-goal:register-provider", { id: "legacy", getActivity: () => {
    legacyReads++; return { providerId: "legacy", items: [] };
  } });
  await handlers.get("session_start")({}, ctx);
  assert.equal(latest?.providers.find(provider => provider.providerId === "legacy")?.compatibilityIntervalMs, 2_000);
  const initial = legacyReads;
  for (let i = 0; i < 10; i++) notify();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(legacyReads, initial);
  t.mock.timers.tick(1_999);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(legacyReads, initial);
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(legacyReads, initial + 1);
  await handlers.get("session_shutdown")({}, ctx);
});

test("Goal observes notifications and exact deadlines without polling a warmed provider", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 100_000 });
  const events = new EventEmitter();
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
  const commands = new Map<string, any>();
  const entries: any[] = [];
  const messages: any[] = [];
  const snapshots: ActivitySnapshot[] = [];
  const ctx = {
    hasUI: false, cwd: "/owned", isIdle: () => true,
    sessionManager: { getBranch: () => entries, getSessionId: () => "owner" },
    ui: { notify() {}, setWidget() {} },
  } as unknown as ExtensionContext;
  extension({
    events, on: (name: string, handler: any) => handlers.set(name, handler),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    registerTool() {}, appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
    sendMessage: (message: any) => messages.push(message),
  } as unknown as ExtensionAPI);
  let notify = () => {};
  let calls = 0;
  let completion: BackgroundWorkItem | undefined;
  let deadline: number | null = 110_000;
  events.emit("pi-better-goal:register-provider", {
    id: "subagents", onActivityChanged: (changed: () => void) => { notify = changed; return () => {}; },
    getActivity: () => {
      calls++;
      if (deadline !== null && Date.now() >= deadline) deadline = null;
      return { providerId: "subagents", coverage: "verified", nextDeadline: deadline,
        items: [completion ?? { id: "worker", status: "running", active: true }] };
    },
  });
  events.on("pi-better-goal:activity", value => snapshots.push(value));
  await handlers.get("session_start")!({}, ctx);
  await commands.get("goal").handler("finish work", ctx);
  await handlers.get("agent_start")!({}, ctx);
  await handlers.get("agent_settled")!({}, ctx);
  const warmed = calls;
  t.mock.timers.tick(9_999);
  await Promise.resolve();
  assert.equal(calls, warmed, "elapsed time must not query a notifying provider");
  t.mock.timers.tick(1);
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(calls, warmed + 1, "one collection at the exact provider deadline");
  deadline = 120_000;
  notify();
  for (let i = 0; i < 12; i++) await Promise.resolve();
  deadline = 130_000;
  notify();
  for (let i = 0; i < 12; i++) await Promise.resolve();
  const rearmed = calls;
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(calls, rearmed, "a replaced deadline must not collect at its old time");
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(calls, rearmed + 1, "the replacement deadline fires exactly once");
  completion = completedWorker(ctx);
  notify();
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(snapshots.at(-1)?.backgroundRunning, false);
  const beforeWake = messages.length;
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(messages.length, beforeWake + 1, "owner gets one drained continuation");
  const settledCalls = calls;
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(calls, settledCalls);
  assert.equal(messages.length, beforeWake + 1, "no duplicate wake");
  await handlers.get("session_shutdown")!({}, ctx);
});
