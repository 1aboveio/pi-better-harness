import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SessionManager, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";

import { createGoalGuidancePublisher, GOAL_GUIDANCE_UPDATE } from "../src/prompt.js";
import type { TaskContextRequest } from "../src/task-context.js";
import { invokeBeforeAgentStart } from "./before-agent-start.js";
import extension from "./extension-fixture.js";

const abortedOutcome = { messages: [{ role: "assistant", content: [], stopReason: "aborted" }] };

function toolContext(ctx: ExtensionContext) {
  return ctx as unknown as Parameters<ToolDefinition["execute"]>[4];
}

function createCacheHarness(options: { providerEnabled?: boolean } = {}) {
  const sessionManager = SessionManager.inMemory();
  const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> | void }>();
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  const tools = new Map<string, ToolDefinition>();
  const events = new EventEmitter();
  const messages: unknown[] = [];
  let active = ["read", "bash"];
  let setActiveToolsCalls = 0;

  if (options.providerEnabled !== undefined) {
    const enabled = options.providerEnabled;
    events.on("pi-better-harness:task-context", (request: TaskContextRequest) => {
      request.enabled = enabled;
    });
  }

  const ctx = {
    mode: "tui",
    hasUI: false,
    isIdle: () => true,
    cwd: "/tmp/project",
    sessionManager,
    ui: { notify() {}, setStatus() {}, setWidget() {} },
  } as unknown as ExtensionContext;

  const pi = {
    events,
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) {
      setActiveToolsCalls += 1;
      active = [...names];
    },
    appendEntry(customType: string, data: unknown) {
      sessionManager.appendCustomEntry(customType, data);
    },
    sendMessage(message: unknown) {
      messages.push(message);
    },
    registerCommand(name: string, command: { handler(args: string, ctx: ExtensionContext): Promise<void> | void }) {
      commands.set(name, command);
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
      active.push(tool.name);
    },
    on(event: string, handler: (data: any, context: ExtensionContext) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;

  extension(pi);

  return {
    sessionManager,
    commands,
    handlers,
    tools,
    events,
    messages,
    ctx,
    activeTools: () => [...active],
    setActiveToolsCalls: () => setActiveToolsCalls,
    async turn(base = "STATIC BASE PROMPT") {
      const result = await invokeBeforeAgentStart(handlers, ctx, base);
      if (result.message) {
        const { customType, content, display, details } = result.message;
        sessionManager.appendCustomMessageEntry(customType, content, display, details);
      }
      return result;
    },
    compact(summary = "summary") {
      sessionManager.appendCompaction(summary, null, 1000);
    },
  };
}

test("system prompt stays byte-for-byte identical across background task and pause/resume transitions", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), "pi-goal-prompt-cache-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const h = createCacheHarness({ providerEnabled: true });
  let running: Array<{ id: string; label: string; status: string; active: boolean }> = [];
  h.events.emit("pi-better-goal:register-provider", {
    id: "fixture",
    getActivity: () => ({ providerId: "fixture", items: running }),
  });

  await h.handlers.get("session_start")?.({ reason: "startup" }, h.ctx);
  const base = "STATIC BASE PROMPT";
  const initialTools = h.activeTools();
  assert.ok(initialTools.includes("goal_resume"));

  await h.commands.get("goal")?.handler("ship caching fix", h.ctx);
  const activeEmpty = await h.turn(base);
  assert.equal(activeEmpty.systemPrompt, base);
  assert.deepEqual(activeEmpty.sections, {});
  assert.equal(activeEmpty.message, undefined);

  // Background task bgs_1 starts.
  running = [{ id: "bgs_1", label: "build", status: "running", active: true }];
  const withBg1 = await h.turn(base);
  assert.equal(withBg1.systemPrompt, base);
  assert.deepEqual(withBg1.sections, {});
  assert.equal(withBg1.message?.customType, GOAL_GUIDANCE_UPDATE);
  assert.equal(withBg1.message?.display, false);
  assert.match(withBg1.message?.content ?? "", /bgs_1/);

  // Unchanged turn does not duplicate the tail message.
  const withBg1Again = await h.turn(base);
  assert.equal(withBg1Again.systemPrompt, base);
  assert.deepEqual(withBg1Again.sections, {});
  assert.equal(withBg1Again.message, undefined);

  // Compaction drops the tail message; next turn re-emits it without mutating the prompt.
  h.compact();
  const afterCompact = await h.turn(base);
  assert.equal(afterCompact.systemPrompt, base);
  assert.match(afterCompact.message?.content ?? "", /bgs_1/);

  // Background task set changes to bgs_1 + bgs_2.
  running = [
    { id: "bgs_1", label: "build", status: "running", active: true },
    { id: "bgs_2", label: "test", status: "running", active: true },
  ];
  const withBg2 = await h.turn(base);
  assert.equal(withBg2.systemPrompt, base);
  assert.deepEqual(withBg2.sections, {});
  assert.match(withBg2.message?.content ?? "", /bgs_1/);
  assert.match(withBg2.message?.content ?? "", /bgs_2/);

  // Background tasks finish.
  running = [];
  const afterDrain = await h.turn(base);
  assert.equal(afterDrain.systemPrompt, base);
  assert.deepEqual(afterDrain.sections, {});
  assert.match(afterDrain.message?.content ?? "", /is active.*superseded/);
  assert.doesNotMatch(afterDrain.message!.content, /bgs_/);
  assert.equal((await h.turn()).message, undefined);

  // First Escape pause emits paused guidance as a tail message.
  await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
  const pause1 = await h.turn(base);
  assert.equal(pause1.systemPrompt, base);
  assert.deepEqual(pause1.sections, {});
  assert.equal(pause1.message?.customType, GOAL_GUIDANCE_UPDATE);
  assert.match(pause1.message?.content ?? "", /paused because the user pressed escape/);

  // Repeated turn while paused is deduplicated.
  const pause1Repeat = await h.turn(base);
  assert.equal(pause1Repeat.systemPrompt, base);
  assert.equal(pause1Repeat.message, undefined);

  // Toggling conversational-resume updates the tail message without mutating tools or prompt.
  await h.commands.get("goal")?.handler("settings conversational-resume off", h.ctx);
  const pauseDisabled = await h.turn(base);
  assert.equal(pauseDisabled.systemPrompt, base);
  assert.doesNotMatch(pauseDisabled.message?.content ?? "", /goal_resume/);
  assert.deepEqual(h.activeTools(), initialTools);

  await h.commands.get("goal")?.handler("settings conversational-resume on", h.ctx);
  const pauseReenabled = await h.turn(base);
  assert.equal(pauseReenabled.systemPrompt, base);
  assert.match(pauseReenabled.message?.content ?? "", /Call goal_resume only when/);
  assert.deepEqual(h.activeTools(), initialTools);

  // Resume then pause again within the same second still emits the new pause notice.
  await h.commands.get("goal")?.handler("resume", h.ctx);
  const resumed = await h.turn(base);
  assert.equal(resumed.systemPrompt, base);
  assert.match(resumed.message?.content ?? "", /is active.*superseded/);
  assert.equal((await h.turn()).message, undefined);

  await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
  const pause2 = await h.turn(base);
  assert.equal(pause2.systemPrompt, base);
  assert.deepEqual(pause2.sections, {});
  assert.match(pause2.message?.content ?? "", /paused because the user pressed escape/);

  // No provider request between the two changes, so the last visible text is identical.
  await h.commands.get("goal")?.handler("resume", h.ctx);
  await h.handlers.get("agent_end")?.(abortedOutcome, h.ctx);
  assert.equal((await h.turn()).message?.content, pause2.message!.content);
  assert.equal((await h.turn()).message, undefined);

  running = [{ id: "bgs_3", label: "test", status: "running", active: true }];
  await h.commands.get("goal")?.handler("resume", h.ctx);
  assert.match((await h.turn()).message?.content ?? "", /is active.*bgs_3/s);

  await h.commands.get("goal")?.handler("clear", h.ctx);
  assert.match((await h.turn()).message?.content ?? "", /has been cleared/);
  assert.equal((await h.turn()).message, undefined);
  assert.deepEqual(h.activeTools(), initialTools);
  assert.equal(h.setActiveToolsCalls(), 0);

  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});

for (const action of ["resume", "clear", "complete", "drain"] as const) {
  test(`a compacted Goal notice is superseded once after ${action}`, async t => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const h = createCacheHarness({ providerEnabled: true });
    const command = (args: string) => h.commands.get("goal")!.handler(args, h.ctx);
    let running = false;
    h.events.emit("pi-better-goal:register-provider", {
      id: "fixture",
      getActivity: () => ({ providerId: "fixture", items: running
        ? [{ id: "bgs_1", label: "build", status: "running", active: true }] : [] }),
    });
    await h.handlers.get("session_start")!({ reason: "startup" }, h.ctx);
    t.after(async () => { await h.handlers.get("session_shutdown")!({}, h.ctx); });
    await command("ship caching fix");
    h.compact("The user asked about caching.");
    assert.equal((await h.turn()).message, undefined, "no prior guidance to correct");

    if (action === "drain") running = true;
    else await command("pause");
    const prior = (await h.turn()).message!;
    assert.match(prior.content, running ? /bgs_1/ : /is paused/);
    h.compact(prior.content);
    if (action === "drain") running = false;
    else await command(action);

    const update = await h.turn();
    assert.equal(update.systemPrompt, "STATIC BASE PROMPT");
    const expected = action === "clear" ? /has been cleared/ : action === "complete" ? /is complete/ : /is active.*superseded/;
    assert.match(update.message?.content ?? "", expected);
    assert.equal((await h.turn()).message, undefined);
  });
}

test("guidance reads only appended entries until a branch switch, edit or compaction", t => {
  const manager = SessionManager.inMemory();
  const ctx = { sessionManager: manager };
  const publish = createGoalGuidancePublisher();
  for (let i = 0; i < 1000; i++) manager.appendMessage({ role: "user", content: "history", timestamp: i });
  const root = manager.getLeafId()!;
  const first = publish(ctx, null, "Active workflow: fixture")!.message;
  const id = manager.appendCustomMessageEntry(first.customType, first.content, first.display, first.details);
  const branch = t.mock.method(manager, "getBranch");
  const projection = t.mock.method(manager, "buildSessionProjection");
  for (let i = 0; i < 3; i++) {
    manager.appendMessage({ role: "user", content: "continue", timestamp: i });
    assert.equal(publish(ctx, null, first.content), undefined);
  }
  assert.equal(branch.mock.callCount(), 0);
  assert.equal(projection.mock.callCount(), 0);
  manager.appendContextEdit(id, null);
  assert.equal(publish(ctx, null, first.content)?.message.content, first.content);
  manager.branch(id);
  assert.equal(publish(ctx, null, first.content), undefined);
  manager.appendCompaction("summary", null, 1000);
  assert.equal(publish(ctx, null, first.content)?.message.content, first.content);
  const legacy = { sessionManager: { getBranch: () => manager.getBranch() } } as unknown as ExtensionContext;
  assert.equal(publish(legacy, null, first.content)?.message.content, first.content);
  manager.branch(root);
  assert.equal(publish(ctx, null, ""), undefined);
});

test("goal_resume stays statically registered and is a safe no-op when no goal is paused", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = createCacheHarness();
  await h.handlers.get("session_start")?.({ reason: "startup" }, h.ctx);

  const initialTools = h.activeTools();
  assert.ok(initialTools.includes("goal_resume"));
  const goalResume = h.tools.get("goal_resume")!;
  const entriesBefore = h.sessionManager.getEntries().length;
  const messagesBefore = h.messages.length;

  const noGoal = await goalResume.execute("call-1", {}, undefined, undefined, toolContext(h.ctx));
  assert.equal((noGoal.details as { ok: boolean }).ok, false);
  assert.match((noGoal.content[0] as { text: string }).text, /No goal is paused/);
  assert.equal(h.sessionManager.getEntries().length, entriesBefore);
  assert.equal(h.messages.length, messagesBefore);
  assert.deepEqual(h.activeTools(), initialTools);
  assert.equal(h.setActiveToolsCalls(), 0);

  await h.handlers.get("session_shutdown")?.({}, h.ctx);
});
