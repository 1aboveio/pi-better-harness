import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import extension from "../../extensions/task-context/index.js";
import { readRushPlan, workflowBinding } from "../../extensions/task-context/workflow-plan.js";

const agentDir = mkdtempSync(join(tmpdir(), "task-context-agent-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

for (const owner of ["rush-issues", "resolve-issues", "fixture-workflow"])
test(`${owner} plan projects revisions and restores its owner-bound session`, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rush-plan-"));
  const path = join(cwd, ".resolve-issues", "rush", "run-1", "task-plan.json");
  mkdirSync(join(cwd, ".resolve-issues", "rush", "run-1"), { recursive: true });
  const file = (revision: number, status: string) => writeFileSync(path, JSON.stringify({
    runId: "run-1", planRevision: revision, warehouseCanaryRequired: false,
    fleet: { explore: { status: "succeeded" }, implement: { status: "pending" } },
    issues: [
      { id: "214", title: "Extract shared core", stage: "self-review", status, dependsOn: [], note: "validated" },
      { id: "215", title: "Add mux support", stage: "pending", status: "pending", dependsOn: ["214"] },
    ],
  }));
  const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> | void }>();
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  let widget: any;
  let notification = "";
  const ctx = {
    cwd, mode: "tui", hasUI: true,
    sessionManager: { getBranch: () => entries },
    ui: {
      setStatus() {}, setWidget(_name: string, factory: unknown) { widget = factory; },
      notify(message: string) { notification = message; },
    },
  } as unknown as ExtensionContext;
  const events = new EventEmitter();
  const pi = {
    events,
    appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    on(event: string, handler: (event: any, ctx: ExtensionContext) => unknown) { handlers.set(event, handler); },
  } as unknown as ExtensionAPI;

  try {
    file(1, "in-flight");
    extension(pi);
    await handlers.get("session_start")?.({}, ctx);
    const update = tools.get("update_todo")!;
    await update.execute("generic", { todo: [{ step: "Old generic step", status: "in_progress" }] }, undefined, undefined, ctx);
    entries.push({ type: "custom", customType: "pi-better-workflow", data: {
      version: 1, kind: "set", owner: { name: owner, planOwner: "workflow" },
    } });
    pi.events.emit("pi-better-workflow:changed", { name: owner });
    const renderWidgetLines = (styled = false): string[] => widget(
      { requestRender() {} },
      { fg: (color: string, value: string) => styled ? `<${color}>${value}</${color}>` : value },
    ).render(140);
    const renderWidget = () => renderWidgetLines().join("\n");
    assert.equal(renderWidget(), "", "an unsynced Rush plan stays hidden");
    await assert.rejects(update.execute("conflict", { todo: [{ step: "Wrong", status: "pending" }] }, undefined, undefined, ctx), /owns the task plan/);
    const bind = (id: string, revision: number) => update.execute(id, { workflow: { path, revision } }, undefined, undefined, ctx);
    await assert.rejects(bind("stale", 2), /revision mismatch/);
    assert.doesNotMatch(renderWidget(), /Extract shared core/);
    await bind("bind", 1);
    assert.equal(renderWidgetLines()[0], "", "the Rush section is separated from the preceding widget");
    assert.match(renderWidgetLines(true)[1] ?? "", /^<warning>todo<\/warning><dim>  0\/2 complete/);
    assert.ok((renderWidgetLines(true)[2] ?? "").includes(`${owner} · rev 1`));
    assert.match(renderWidget(), /● +#214 Extract shared core +│ Implement/);
    assert.match(renderWidget(), /Add mux support/);
    const result = await tools.get("get_todo")!.execute("get", {}, undefined, undefined, ctx);
    assert.equal((result.details as any).workflowOwner, owner);
    assert.match((result.content[0] as { text: string }).text, /self-review · in-flight/);
    assert.match((result.content[0] as { text: string }).text, /after: #214/);
    assert.doesNotMatch((result.content[0] as { text: string }).text, /Old generic step/);
    assert.match((result.content[0] as { text: string }).text, new RegExp(`${owner} · rev 1`));
    assert.equal((result.details as any).plan.planRevision, 1);
    await commands.get("harness-settings")!.handler("todo clear", ctx);
    assert.match(notification, /workflow owns its plan/);

    file(2, "succeeded");
    await bind("advance", 2);
    assert.match(renderWidget(), /rev 2/);
    assert.match(renderWidget(), /✓\s+#214\s+Extract shared core/);
    file(3, "diagnosing");
    await assert.rejects(bind("wrong-revision", 2), /revision mismatch/);
    assert.equal(renderWidget(), "", "a plan rejected at sync stays hidden");
    await bind("reconciled", 3);
    await handlers.get("session_tree")?.({}, ctx);
    assert.match(renderWidget(), /rev 3/, "session restore reopens the bound run");
    entries.push({ type: "custom", customType: "pi-better-workflow-plan", data: {
      version: 1, kind: "set", owner: "different-workflow", path, runId: "run-1",
    } });
    await handlers.get("session_tree")?.({}, ctx);
    assert.equal(renderWidget(), "", "restore refuses a binding belonging to another owner");
    const mismatched = await tools.get("get_todo")!.execute("mismatched", {}, undefined, undefined, ctx);
    assert.equal((mismatched.details as any).hasPlan, false);
    await assert.rejects(update.execute("mismatched", {
      workflow: { event: "advance", changes: [{ id: "214", set: { note: "wrong owner" } }] },
    }, undefined, undefined, ctx), /No .* plan is bound/);
    await bind("rebind", 3);
    entries.push({ type: "custom", customType: "pi-better-workflow", data: {
      version: 1, kind: "set", owner: { name: owner, planOwner: "workflow" },
    } });
    pi.events.emit("pi-better-workflow:changed", { name: owner });
    await handlers.get("session_tree")?.({}, ctx);
    assert.equal(renderWidget(), "", "a new Rush invocation stays hidden and cannot inherit a previous run");
    await bind("new-run", 3);
    rmSync(path);
    const missing = await tools.get("get_todo")!.execute("missing", {}, undefined, undefined, ctx);
    assert.equal((missing.details as any).hasPlan, false);
    assert.equal(renderWidget(), "", "an unavailable persisted plan stays hidden");

    entries.push({ type: "custom", customType: "pi-better-workflow", data: { version: 1, kind: "clear" } });
    pi.events.emit("pi-better-workflow:changed", null);
    assert.equal(renderWidget(), "", "a missing released plan must not reveal the stale generic checklist");
    const released = await tools.get("get_todo")!.execute("released-missing", {}, undefined, undefined, ctx);
    assert.equal((released.details as any).readOnly, true);
    assert.equal((released.details as any).hasPlan, false);
    assert.match((released.content[0] as { text: string }).text, /read-only handoff unavailable/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

interface WorkflowSessionEntry {
  type: string;
  customType?: string;
  data?: unknown;
}

function workflowHarness(cwd: string, initialEntries: WorkflowSessionEntry[] = [], manager?: SessionManager) {
  let entries = initialEntries;
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> | void }>();
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
  const events = new EventEmitter();
  let widgetFactory: any;
  let redraws = 0;
  const tui = { requestRender() { redraws++; } };
  let notification = "";
  const ctx = {
    cwd, mode: "tui", hasUI: true,
    sessionManager: manager ?? { getBranch: () => entries },
    ui: {
      setStatus() {}, setWidget(_name: string, factory: unknown) { widgetFactory = factory; },
      notify(message: string) { notification = message; },
    },
  } as unknown as ExtensionContext;
  const appendEntry = (customType: string, data: unknown) => {
    if (manager) manager.appendCustomEntry(customType, data);
    else entries.push({ type: "custom", customType, data });
  };
  extension({
    events,
    appendEntry,
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    on(event: string, handler: (event: any, ctx: ExtensionContext) => unknown) { handlers.set(event, handler); },
  } as unknown as ExtensionAPI);
  return {
    ctx,
    entries: () => entries,
    start: async () => {
      await handlers.get("session_start")!({}, ctx);
    },
    shutdown: () => handlers.get("session_shutdown")!({}, ctx),
    redraws: () => redraws,
    navigate: async (branch: WorkflowSessionEntry[]) => {
      entries = branch;
      await handlers.get("session_tree")!({}, ctx);
    },
    restoreBranch: () => handlers.get("session_tree")!({}, ctx),
    owner: (name: string | null) => {
      appendEntry("pi-better-workflow", name === null
        ? { version: 1, kind: "clear" }
        : { version: 1, kind: "set", owner: { name, planOwner: "workflow" } });
      events.emit("pi-better-workflow:changed", name === null ? null : { name });
    },
    update: (params: unknown) => tools.get("update_todo")!.execute("update", params, undefined, undefined, ctx),
    get: async () => {
      const result = await tools.get("get_todo")!.execute("get", {}, undefined, undefined, ctx);
      return { ...result, details: result.details as { hasPlan: boolean; plan: { runId?: string; planRevision?: number } | null } };
    },
    command: (args: string, context = ctx) => commands.get("harness-settings")!.handler(`todo ${args}`, context),
    mount: () => widgetFactory(tui, { fg: (_color: string, value: string) => value }),
    widget: () => widgetFactory(tui, { fg: (_color: string, value: string) => value }).render(140).join("\n"),
    notification: () => notification,
  };
}

function writeLifecyclePlan(cwd: string, runId: string, revision = 1) {
  const runDir = join(cwd, ".resolve-issues", "rush", runId);
  mkdirSync(runDir, { recursive: true });
  const path = join(runDir, "task-plan.json");
  writeFileSync(path, JSON.stringify({
    runId, planRevision: revision, fleet: {},
    issues: [{ id: "U1", title: `Deliver ${runId}`, stage: "done", status: "succeeded", dependsOn: [] }],
  }));
  return path;
}

test("drag previews reuse the rendered branch until the session leaf changes", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "workflow-divider-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const session = SessionManager.inMemory(cwd);
  const h = workflowHarness(cwd, [], session);
  t.after(() => h.shutdown());
  await h.start();
  h.owner("fixture-workflow");
  await h.update({ workflow: { path: writeLifecyclePlan(cwd, "drag"), revision: 1 } });
  const history = t.mock.method(session, "getBranch");
  const panel = h.mount();
  const width = 100;
  const rows: string[] = panel.render(width);
  const y = rows.findIndex(row => row.includes(" │ "));
  assert.ok(y >= 0);
  const start = rows[y]!.indexOf(" │ ") + 1;
  const mouse = (type: string, x: number) => panel.handleMouse({ type, x, y, width, button: "left" });
  assert.equal(mouse("press", start)?.capture, true);
  const initialReads = history.mock.callCount();
  for (let move = 1; move <= 16; move++) {
    mouse("drag", start + move);
    assert.equal(panel.render(width)[y].indexOf(" │ ") + 1, start + move);
  }
  assert.equal(history.mock.callCount(), initialReads);
  mouse("release", start + 16);
  const boundLeaf = session.getLeafId()!;
  session.appendCustomEntry("pi-better-workflow", { version: 1, kind: "clear" });
  assert.deepEqual(panel.render(width), []);
  assert.equal(history.mock.callCount(), initialReads, "the ownership change is read from the appended suffix");

  session.branch(boundLeaf);
  await h.restoreBranch();
  const restored = panel.render(width);
  const divider = restored[y].indexOf(" │ ") + 1;
  const press = { type: "press", button: "left", x: divider, y, screenX: divider, screenY: y, width };
  const target = panel.handleMouse(press)?.target;
  assert.ok(target, "fullscreen mouse capture targets the mounted workflow widget");
  const pointer = { ...press, x: divider - 5, y: y - target.originY };
  target.component.handleMouse({ ...pointer, type: "drag" });
  session.resetLeaf();
  await h.restoreBranch();
  assert.deepEqual(panel.render(width), []);
  target.component.handleMouse({ ...pointer, type: "release" });
  assert.equal(session.getLeafId(), null, "a drag started on the old branch cannot persist in the new one");
});

function workflowText(result: Awaited<ReturnType<ReturnType<typeof workflowHarness>["get"]>>) {
  return (result.content[0] as { text: string }).text;
}

test("canceled rows disappear at 30 seconds, redraw automatically, and can be reactivated", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const cwd = mkdtempSync(join(tmpdir(), "plan-cancel-expiry-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = writeLifecyclePlan(cwd, "expiry");
  const harness = workflowHarness(cwd);
  t.after(() => harness.shutdown());
  await harness.start();
  harness.owner("fixture-workflow");
  await harness.update({ workflow: {
    path, revision: 1, event: "scope-added",
    changes: [{ target: "unit", add: { id: "U2", title: "Optional work", stage: "pending", status: "pending" } }],
  } });
  await harness.command("expand");
  assert.match(harness.widget(), /1\/2 complete/);
  await harness.update({ workflow: {
    event: "scope-cancelled", changes: [{ id: "U2", set: { status: "cancelled" } }],
  } });
  assert.match(workflowText(await harness.get()), /Optional work\s+cancelled/);
  assert.match(harness.widget(), /— +#U2 Optional work +│/);
  t.mock.timers.tick(29_999);
  // Reloading the file must not restart the row's display deadline.
  assert.match(workflowText(await harness.get()), /Optional work\s+cancelled/);
  const persisted = readFileSync(path, "utf8");
  const redraws = harness.redraws();
  t.mock.timers.tick(1);
  assert.ok(harness.redraws() > redraws, "expiry requests a render without another tool call");
  for (const view of [harness.widget(), workflowText(await harness.get())]) {
    assert.doesNotMatch(view, /Optional work|cancelled/);
    assert.match(view, /1\/1 complete/);
  }
  assert.equal(readFileSync(path, "utf8"), persisted, "display expiry does not mutate the workflow record");
  await harness.update({ workflow: {
    event: "scope-restored", changes: [{ id: "U2", set: { status: "pending" } }],
  } });
  assert.match(harness.widget(), /Optional work/);
  assert.match(harness.widget(), /1\/2 complete/);
  assert.match(workflowText(await harness.get()), /Optional work/);
  assert.match(workflowText(await harness.get()), /1\/2 complete/);
  await harness.update({ workflow: {
    event: "scope-cancelled-again", changes: [{ id: "U2", set: { status: "cancelled" } }],
  } });
  t.mock.timers.tick(29_999);
  assert.match(harness.widget(), /Optional work/);
  t.mock.timers.tick(1);
  assert.doesNotMatch(harness.widget(), /Optional work/);
  assert.doesNotMatch(workflowText(await harness.get()), /Optional work/);
});

test("cancellation expiry survives session restore and stays scoped to its plan", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
  const cwd = mkdtempSync(join(tmpdir(), "plan-cancel-restore-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = writeLifecyclePlan(cwd, "restore");
  const first = workflowHarness(cwd);
  await first.start();
  first.owner("fixture-workflow");
  await first.update({ workflow: {
    path, revision: 1, event: "cancelled", changes: [{ id: "U1", set: { status: "cancelled" } }],
  } });
  assert.match(first.widget(), /Deliver restore/);
  t.mock.timers.tick(20_000);
  await first.shutdown();
  const restored = workflowHarness(cwd, [...first.entries()]);
  t.after(() => restored.shutdown());
  await restored.start();
  assert.match(restored.widget(), /Deliver restore/);
  t.mock.timers.tick(9_999);
  assert.match(restored.widget(), /Deliver restore/);
  t.mock.timers.tick(1);
  assert.doesNotMatch(restored.widget(), /Deliver restore/);
  assert.match(restored.widget(), /0\/0 complete/);
  const other = writeLifecyclePlan(cwd, "other");
  await restored.update({ workflow: {
    path: other, revision: 1, event: "cancelled", changes: [{ id: "U1", set: { status: "cancelled" } }],
  } });
  assert.match(restored.widget(), /Deliver other/, "the same unit ID in a different plan gets its own deadline");
  t.mock.timers.tick(30_000);
  assert.doesNotMatch(restored.widget(), /Deliver other/);
});

test("a persisted cancellation updates completion counts across workflow views", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-counts-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = writeLifecyclePlan(cwd, "counts");
  const harness = workflowHarness(cwd);
  await harness.start();
  harness.owner("fixture-workflow");
  await harness.update({ workflow: {
    path, revision: 1, event: "scope-added",
    changes: [{ target: "unit", add: { id: "U2", title: "Optional work", stage: "pending", status: "pending" } }],
  } });
  assert.match(harness.widget(), /\b1\/2 complete\b/);
  await harness.update({ workflow: {
    revision: 2, event: "scope-cancelled",
    changes: [{ id: "U2", set: { status: "cancelled" } }],
  } });
  assert.match(harness.widget(), /\b1\/1 complete\b/);
  assert.match(workflowText(await harness.get()), /\b1\/1 complete\b/);
  assert.match(workflowText(await harness.get()), /Optional work\s+cancelled/);
  harness.owner(null);
  const restored = workflowHarness(cwd, [...harness.entries()]);
  await restored.start();
  assert.match(restored.widget(), /\b1\/1 complete\b/);
  assert.match(workflowText(await restored.get()), /read-only handoff/);
});

test("released workflow stays inspectable but cannot write; replacement and clear persist on their branches", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "released-plan-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = writeLifecyclePlan(cwd, "handoff");
  const otherPath = writeLifecyclePlan(cwd, "other");
  const profilingPath = join(cwd, ".resolve-issues", "rush", "handoff", "profiling.jsonl");
  writeFileSync(profilingPath, "");
  const harness = workflowHarness(cwd);
  await harness.start();
  await harness.update({ todo: [{ step: "Old generic", status: "in_progress" }] });
  harness.owner("fixture-workflow");
  await harness.update({ workflow: { path, revision: 1 } });
  harness.owner(null);
  const releasedBranch = [...harness.entries()];
  assert.match(harness.widget(), /read-only handoff/);
  assert.match(harness.widget(), /Deliver handoff/);
  assert.doesNotMatch(harness.widget(), /Old generic/);
  const released = await harness.get();
  assert.equal((released.details as any).workflowOwner, "fixture-workflow");
  assert.equal((released.details as any).readOnly, true);
  assert.equal((released.details as any).plan.runId, "handoff");
  assert.match(workflowText(released), /read-only handoff/);

  const savedFile = readFileSync(path, "utf8");
  const savedEntries = structuredClone(harness.entries());
  for (const workflow of [
    { event: "advance", revision: 1, changes: [{ id: "U1", set: { note: "must not save" } }] },
    { path, event: "advance", revision: 1, profiling: { outcome: "must not log" } },
    { changes: [{ id: "U1", set: { note: "must not save" } }] },
    { decision: { id: "D1", humanWords: "must not save", changes: "scope" } },
    { path: otherPath, revision: 1 },
  ]) {
    await assert.rejects(harness.update({ workflow }), /read-only handoff.*\/skill:fixture-workflow/);
  }
  assert.equal(readFileSync(path, "utf8"), savedFile);
  assert.equal(readFileSync(profilingPath, "utf8"), "");
  assert.deepEqual(harness.entries(), savedEntries);

  writeLifecyclePlan(cwd, "handoff", 2);
  await harness.update({ workflow: { path, revision: 2 } });
  assert.match(harness.widget(), /rev 2/);
  assert.match(harness.widget(), /read-only handoff/);
  assert.deepEqual(harness.entries(), savedEntries, "read-only reload does not rebind or write session state");
  const resumed = workflowHarness(cwd, [...releasedBranch]);
  await resumed.start();
  assert.match(resumed.widget(), /read-only handoff/);
  assert.equal((await resumed.get()).details.plan?.planRevision, 2);
  await resumed.shutdown();
  await harness.start();

  await assert.rejects(harness.update({ todo: [
    { step: "Same", status: "in_progress" },
    { step: " same ", status: "in_progress" },
  ] }), /duplicates an earlier step/);
  assert.match(harness.widget(), /read-only handoff/, "a rejected generic replacement preserves the handoff");
  await harness.update({ todo: [{ step: "New generic", status: "in_progress" }] });
  assert.match(harness.widget(), /New generic/);
  assert.doesNotMatch(workflowText(await harness.get()), /read-only handoff/);
  await harness.navigate([...harness.entries()]);
  assert.match(harness.widget(), /New generic/, "replacement survives branch reconstruction");
  await harness.navigate([...releasedBranch]);
  assert.match(harness.widget(), /read-only handoff/, "returning to the released branch restores its handoff");
  await harness.command("clear");
  assert.equal(harness.widget(), "");
  assert.equal((await harness.get()).details.hasPlan, false);
  await harness.navigate([...harness.entries()]);
  assert.equal((await harness.get()).details.hasPlan, false, "clearing a handoff is durable");
});

test("a different or newly invoked workflow invalidates a released binding without leaking it across branches", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "released-branches-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = writeLifecyclePlan(cwd, "old-run");
  const newPath = writeLifecyclePlan(cwd, "new-run");
  const harness = workflowHarness(cwd);
  await harness.start();
  harness.owner("fixture-workflow");
  await harness.update({ workflow: { path, revision: 1 } });
  const activeBranch = [...harness.entries()];
  harness.owner(null);
  const handoffBranch = [...harness.entries()];

  for (const owner of ["different-workflow", "fixture-workflow"]) {
    await harness.navigate([...handoffBranch]);
    harness.owner(owner);
    assert.equal(harness.widget(), "");
    assert.equal((await harness.get()).details.hasPlan, false);
    await assert.rejects(harness.update({ workflow: { event: "advance" } }), /No .* plan is bound/);
    harness.owner(null);
    await harness.navigate([...harness.entries()]);
    assert.equal((await harness.get()).details.hasPlan, false, "release of an unbound invocation cannot revive an old run");
  }
  await harness.navigate([...activeBranch]);
  assert.match(harness.widget(), /Deliver old-run/);
  assert.doesNotMatch(harness.widget(), /read-only handoff/);
  await harness.navigate([...handoffBranch]);
  assert.match(harness.widget(), /read-only handoff/);
  harness.owner("fixture-workflow");
  await harness.update({ workflow: { path: newPath, revision: 1 } });
  harness.owner(null);
  assert.equal((await harness.get()).details.plan?.runId, "new-run");
  assert.doesNotMatch(harness.widget(), /Deliver old-run/);
});

test("hidden generic completion cleanup does not clear a released workflow handoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const cwd = mkdtempSync(join(tmpdir(), "released-completion-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = writeLifecyclePlan(cwd, "handoff");
  const harness = workflowHarness(cwd);
  await harness.start();
  await harness.update({ todo: [{ step: "Old completed generic", status: "completed" }] });
  harness.owner("fixture-workflow");
  await harness.update({ workflow: { path, revision: 1 } });
  harness.owner(null);
  t.mock.timers.tick(30_000);
  assert.match(harness.widget(), /read-only handoff/);
  assert.equal((await harness.get()).details.plan?.runId, "handoff");
  await harness.navigate([...harness.entries()]);
  assert.match(harness.widget(), /read-only handoff/, "generic timer cleanup must not invalidate the persisted binding");
});

test("binding replay retains release, invalidates every invocation, and respects explicit display clearing", () => {
  const binding = { owner: "fixture-workflow", path: "/fixture/task-plan.json", runId: "run-1" };
  const bound: WorkflowSessionEntry = { type: "custom", customType: "pi-better-workflow-plan", data: { version: 1, kind: "set", ...binding } };
  const released: WorkflowSessionEntry = { type: "custom", customType: "pi-better-workflow", data: { version: 1, kind: "clear" } };
  assert.deepEqual(workflowBinding([bound, released]), binding);
  assert.deepEqual(workflowBinding([bound, released, released]), binding);
  for (const name of [binding.owner, "different-workflow"]) {
    const invoked: WorkflowSessionEntry = { type: "custom", customType: "pi-better-workflow", data: {
      version: 1, kind: "set", owner: { name, planOwner: "workflow" },
    } };
    assert.equal(workflowBinding([bound, released, invoked, released]), null);
    assert.deepEqual(workflowBinding([bound, released, invoked, bound, released]), binding);
  }
  assert.equal(workflowBinding([bound, released, { type: "custom", customType: "pi-better-workflow-plan", data: { version: 1, kind: "clear" } }]), null);
});

test("Rush plan reader rejects unrelated paths and invalid run identity", () => {
  const cwd = mkdtempSync(join(tmpdir(), "rush-plan-"));
  try {
    const runDir = join(cwd, ".resolve-issues", "rush", "run-2");
    mkdirSync(runDir, { recursive: true });
    const path = join(runDir, "task-plan.json");
    writeFileSync(path, JSON.stringify({ runId: "another-run", planRevision: 1, fleet: {}, issues: [] }));
    assert.throws(() => readRushPlan(path, cwd), /identity or revision/);
    const otherRunDir = join(cwd, "another-project", "run-2");
    mkdirSync(otherRunDir, { recursive: true });
    for (const patch of [
      { runDir: otherRunDir },
      { runDir: join(cwd, ".resolve-issues", "rush", "another-run") },
      { runDir: "run-2" },
      { planRevision: -1 },
      { fleet: null },
      { fleet: [] },
    ]) {
      writeFileSync(path, JSON.stringify({ runDir, planRevision: 0, units: [], ...patch }));
      assert.throws(() => readRushPlan(path, cwd), /Invalid Rush/, JSON.stringify(patch));
    }
    const unrelated = join(cwd, "task-plan.json");
    writeFileSync(unrelated, JSON.stringify({ runId: "run-2", planRevision: 1, fleet: {}, issues: [] }));
    assert.throws(() => readRushPlan(unrelated, cwd), /must be inside this project's/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const owner of ["rush-issues", "resolve-issues"])
test(`${owner} binds a revision-zero preflight plan without rewriting it and records a transition`, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "rush-preflight-"));
  const runId = "followups-20261108T102520Z";
  const runDir = join(cwd, ".resolve-issues", "rush", runId);
  const path = join(runDir, "task-plan.json");
  mkdirSync(runDir, { recursive: true });
  const original = JSON.stringify({
    skill: "rush-issues", runDir, repository: "fixture/repo", planRevision: 0,
    targetBranch: "main", deliveryMode: "per-unit", decisions: [],
    units: [{ id: "U1", title: "Fix plan binding", stage: "implement", status: "pending", dependsOn: [] }],
  }, null, 2) + "\n";
  writeFileSync(path, original);
  const h = workflowHarness(cwd);
  try {
    await h.start();
    h.owner(owner);
    await h.update({ workflow: { path, revision: 0 }, outcome: { objective: "Fix plan binding" } });
    assert.equal(readFileSync(path, "utf8"), original, "a read-only bind must not migrate the plan");
    assert.equal((await h.get()).details.plan?.runId, runId);
    assert.equal((await h.get()).details.plan?.planRevision, 0);
    assert.match(h.widget(), /Fix plan binding/);
    const afterBind = readFileSync(path, "utf8");
    await assert.rejects(h.update({ workflow: { event: "move-run", changes: [
      { target: "run", set: { runDir: join(cwd, "another-project", runId) } },
    ] } }), /runDir cannot be changed/);
    assert.equal(readFileSync(path, "utf8"), afterBind, "rejected identity changes leave the plan untouched");
    await h.update({ workflow: { event: "implementation-started", changes: [
      { id: "U1", set: { status: "in-flight" } },
    ] } });
    const persisted = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(persisted.planRevision, 1);
    assert.equal(persisted.units[0].status, "in-flight");
    assert.equal(Object.hasOwn(persisted, "runId"), false, "updates preserve the supported preflight shape");
    assert.equal(Object.hasOwn(persisted, "fleet"), false);
    assert.equal((await h.get()).details.plan?.planRevision, 1);
    await assert.rejects(h.update({ workflow: { path, revision: 0 } }), /revision mismatch/);
  } finally {
    h.shutdown();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Rush plan reader accepts live units and string fleet states", () => {
  const cwd = mkdtempSync(join(tmpdir(), "rush-plan-"));
  try {
    const runDir = join(cwd, ".resolve-issues", "rush", "issue-1147-20260923T094324Z");
    mkdirSync(runDir, { recursive: true });
    const path = join(runDir, "task-plan.json");
    writeFileSync(path, JSON.stringify({
      runId: "issue-1147-20260923T094324Z",
      planRevision: 1,
      warehouseCanaryRequired: false,
      fleet: { explore: "pending", implement: "pending", canary: "not-applicable" },
      units: [
        { id: "U1", title: "Explore contracts", stage: "explore", status: "in_progress", dependsOn: [] },
        { id: "U2", title: "Implement authority", stage: "pending", status: "pending", dependsOn: ["U1"] },
      ],
    }));

    const plan = readRushPlan(path, cwd);
    assert.equal(plan.planRevision, 1);
    assert.deepEqual(plan.fleet.explore, { status: "pending" });
    assert.deepEqual(plan.issues.map(({ id, dependsOn }) => ({ id, dependsOn })), [
      { id: "U1", dependsOn: [] },
      { id: "U2", dependsOn: ["U1"] },
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});