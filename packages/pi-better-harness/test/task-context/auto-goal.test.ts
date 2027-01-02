import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import goalExtension from "../../../pi-better-goal/src/index.js";
import { reconstructGoalSnapshot, goalSetEntry, goalWithStatus } from "../../../pi-better-goal/src/goal-state.js";
import { GOAL_PANEL_START_EVENT, OUTCOME_ACCEPTED_EVENT } from "../../../pi-better-goal/src/task-context.js";
import { EXTENSION_NAME } from "../../../pi-better-goal/src/types.js";
import { currentWorkflowOwner, workflowEntry, workflowOwnerFromSkill, WORKFLOW_ENTRY_TYPE } from "../../../pi-better-goal/src/workflow.js";
import { boundPlanPath } from "../../../pi-better-goal/src/workflow-gates.js";
import { WORKFLOW_PLAN_ENTRY, workflowBinding } from "../../extensions/task-context/workflow-plan.js";
import taskExtension from "../../extensions/task-context/index.js";
import { createSettingsRegistry } from "../../extensions/settings/registry.js";
import { OUTCOME_ENTRY, prepareOutcome, restoreOutcome, type OutcomeInput } from "../../extensions/task-context/outcome-state.js";
import { planClearEntry, planSetEntry, reconstructPlanState, replacePlan } from "../../extensions/task-context/plan-state.js";
import { EXTENSION_NAME as TODO_ENTRY, type PlanStepInput } from "../../extensions/task-context/types.js";

async function fixture(t: TestContext, options: { tui?: boolean; autoStart?: boolean; ledger?: boolean; harnessFirst?: boolean; restored?: boolean; workflow?: "available" | "missing" | "invalid" } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const dir = mkdtempSync(join(tmpdir(), "outcome-auto-goal-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ piBetterHarness: {
    outcomeTodo: { version: 1, enabled: false, display: false, ledger: options.ledger ?? false },
    goal: { version: 1, autoStartFromOutcome: options.autoStart ?? true },
  } }));
  const entries: any[] = [];
  const skillPath = join(dir, "SKILL.md");
  if (options.workflow) {
    writeFileSync(skillPath, options.workflow === "invalid" ? "# No workflow metadata\n"
      : "---\nname: rush-issues\nmetadata:\n  workflow-role: coordinator\n---\n# Rush issues\n");
    entries.push({ type: "custom", customType: WORKFLOW_ENTRY_TYPE, data: workflowEntry({
      name: "rush-issues", path: skillPath, role: "coordinator", planOwner: "workflow",
    }) });
  }
  if (options.restored) entries.push({ type: "custom", customType: OUTCOME_ENTRY, data: {
    version: 1, outcome: { objective: "Ship checkout", status: "active", doneWhen: ["Checkout succeeds"] },
  } });
  const hooks = new Map<string, Function[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const messages: unknown[] = [];
  const events = createEventBus();
  let active: string[] = [];
  let idle = false;
  let panel: any;
  const ctx: any = {
    cwd: dir, mode: options.tui ? "tui" : "print", hasUI: !!options.tui, isIdle: () => idle,
    sessionManager: { getBranch: () => entries, getSessionId: () => "auto-goal-session" },
    ui: { notify() {}, setStatus() {}, setWidget(key: string, factory: any) {
      if (key === "background-work-list") panel = factory?.({ requestRender() {} }, { fg: (_: string, text: string) => text });
    } },
  };
  const pi: any = {
    events,
    registerTool(tool: any) { tools.set(tool.name, tool); active.push(tool.name); },
    registerCommand(name: string, command: any) { commands.set(name, command); },
    registerShortcut() {},
    getCommands: () => options.workflow && options.workflow !== "missing"
      ? [{ name: "skill:rush-issues", source: "skill", sourceInfo: { path: skillPath } }] : [],
    getActiveTools: () => active, setActiveTools(names: string[]) { active = names; },
    appendEntry(customType: string, data: unknown) { entries.push({ id: `entry-${entries.length}`, type: "custom", customType, data }); },
    sendMessage(...args: unknown[]) { messages.push(args); },
    sendUserMessage(...args: unknown[]) { messages.push(args); },
    on(name: string, handler: Function) { hooks.set(name, [...hooks.get(name) ?? [], handler]); },
  };
  const settings = createSettingsRegistry(pi);
  for (const extension of options.harnessFirst ? [taskExtension, goalExtension] : [goalExtension, taskExtension]) extension(pi);
  const emit = async (name: string, event: unknown = {}) => { for (const handler of hooks.get(name) ?? []) await handler(event, ctx); };
  t.after(async () => {
    await emit("session_shutdown");
    settings.dispose();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  await emit("session_start");
  settings.refresh();
  return {
    entries, ctx, events, messages, emit, settings,
    render: (width = 80): string[] => panel.render(width),
    startButton(label = "Start Goal") {
      const rows: string[] = panel.render(80);
      const y = rows.findIndex(row => row.includes(label));
      assert.ok(y >= 0, rows.join("\n"));
      const x = rows[y]!.indexOf(label) + 1;
      return () => {
        for (const type of ["press", "click"]) panel.handleMouse({ type, button: "left", x, y, width: 80 });
      };
    },
    startWorkflow: () => commands.get("harness-settings").handler("dynamic-workflow", ctx),
    workflow: async (input: unknown) => (await tools.get("dynamic_workflow").execute("wf", input, undefined, undefined, ctx)).details.run,
    setIdle(value: boolean) { idle = value; },
    goal: () => reconstructGoalSnapshot(entries),
    outcome: () => restoreOutcome(entries),
    async update(input: { goal?: OutcomeInput; outcome?: OutcomeInput; todo?: PlanStepInput[]; newTask?: boolean; [key: string]: unknown }) {
      const proposed = input.goal ?? input.outcome;
      const goal = reconstructGoalSnapshot(entries);
      if (proposed?.objective && (!goal || goal.status === "complete") && !restoreOutcome(entries)?.reopenedGoalId && !proposed.objective.startsWith("/") &&
          !input.todo?.some(step => !step.step.trim())) {
        // These lifecycle cases begin with a user-approved request. The host
        // scope replay separately exercises unsupported proposals.
        const text = [proposed.objective, ...proposed.doneWhen ?? [], ...proposed.boundaries ?? [],
          ...(input.todo ?? []).map(step => step.step)].join("\n");
        await emit("input", { source: "interactive", text });
        entries.push({ type: "message", message: { role: "user", content: text } });
      }
      return tools.get("update_todo").execute("update", input, undefined, undefined, ctx);
    },
    async checkTodo(readPath: string) {
      const { scope } = (await tools.get("get_goal").execute("get", {}, undefined, undefined, ctx)).details;
      const step = `Read ${readPath}`;
      const result = await tools.get("update_goal").execute("check-todo", { status: "check", scopeAction: {
        kind: "validate", criterionId: scope.requirements[0].id, gap: "Checkout has not been verified.",
        smallestAction: step, verification: { readPath }, returnCondition: "the checkout result is observed.",
      } }, undefined, undefined, ctx);
      assert.equal(result.details.ok, true);
      return step;
    },
    async restoreLegacyTaskSwitch(next: OutcomeInput, todo?: PlanStepInput[]) {
      const goalId = restoreOutcome(entries)?.goalId;
      assert.ok(goalId);
      const previous = reconstructPlanState(entries).plan;
      const openSteps = previous?.steps.filter(step => step.status !== "completed").map(step => step.step) ?? [];
      // Older update_todo wrote the replacement checklist before the new outcome.
      if (todo) pi.appendEntry(TODO_ENTRY, planSetEntry(replacePlan(null, todo)));
      else if (previous) pi.appendEntry(TODO_ENTRY, planClearEntry());
      pi.appendEntry(OUTCOME_ENTRY, { version: 1, outcome: prepareOutcome(null, next), newTask: true,
        detached: { goalId, openSteps, ledgerId: null } });
      await emit("session_tree");
    },
    async restoreLegacyWorkflowInvocation() {
      const owner = workflowOwnerFromSkill("rush-issues", skillPath);
      assert.ok(owner);
      // Older direct skill invocations could record a new owner while leaving the Goal in place.
      pi.appendEntry(WORKFLOW_ENTRY_TYPE, workflowEntry(owner));
      await emit("session_tree");
    },
    getGoal: async () => (await tools.get("get_goal").execute("get", {}, undefined, undefined, ctx)).details,
    getTodo: async () => (await tools.get("get_todo").execute("get", {}, undefined, undefined, ctx)).details,
    releaseWorkflow: async () => (await tools.get("release_workflow").execute("release", {}, undefined, undefined, ctx)).details,
    async declareNextAction(readPath: string) {
      const { scope } = (await tools.get("get_goal").execute("get", {}, undefined, undefined, ctx)).details;
      const nextAction = `Read ${readPath}`;
      return tools.get("update_goal").execute("continue", { status: "continue", nextAction, scopeAction: {
        kind: "validate", criterionId: scope.requirements[0].id, gap: "The checkout receipt is still missing.",
        smallestAction: nextAction, verification: { readPath }, returnCondition: "the checkout result is available for audit.",
      } }, undefined, undefined, ctx);
    },
    complete: (evidence?: { criterion: string; result: string }[]) => tools.get("update_goal").execute("complete", { status: "complete", evidence }, undefined, undefined, ctx),
    command: (args: string) => commands.get("goal").handler(args, ctx),
  };
}

test("an enabled Harness must acknowledge the completion audit", async t => {
  const h = await fixture(t);
  await h.command("Check deployment");
  h.events.on("pi-better-harness:task-context", (request: any) => {
    if (request.action === "audit") delete request.auditHandled;
  });
  const result = await h.complete();
  assert.equal(result.details.ok, false);
  assert.match(result.content[0].text, /did not confirm/);
  assert.equal(h.goal()?.status, "active");
});

const accepted = { objective: "Ship checkout", doneWhen: ["Checkout succeeds"], boundaries: ["No production writes"] };


for (const state of ["active", "paused", "handback"] as const) test(`/goal clear detaches the rush-issues plan across reload (${state})`, async t => {
  const h = await fixture(t, { workflow: "available" });
  await h.emit("input", { text: "/skill:rush-issues #1", source: "interactive" });
  const path = join(h.ctx.cwd, ".resolve-issues/rush/run-1/task-plan.json");
  mkdirSync(join(path, ".."), { recursive: true });
  const plan = JSON.stringify({ runId: "run-1", planRevision: 1, units: [] });
  writeFileSync(path, plan);
  await h.update({ workflow: { path, revision: 1 } });
  assert.equal(h.goal()?.command?.name, "skill:rush-issues");
  assert.equal((await h.getTodo()).workflowOwner, "rush-issues");
  const goalId = h.goal()!.goalId;
  if (state === "paused") await h.command("pause");
  if (state === "handback") assert.equal((await h.releaseWorkflow()).goalPaused, true);
  await h.command("clear");
  assert.equal(h.goal(), null);
  assert.equal(restoreOutcome(h.entries, undefined, goalId)?.status, "paused");
  assert.equal((await h.getGoal()).hasGoal, false);
  assert.equal(currentWorkflowOwner(h.entries), null);
  assert.equal((await h.getTodo()).workflowOwner, undefined);
  await h.emit("session_tree");
  assert.equal((await h.getGoal()).hasGoal, false);
  assert.equal((await h.getTodo()).hasPlan, false);
  assert.equal(readFileSync(path, "utf8"), plan);
  await h.update({ todo: [{ step: "Verify receipts", status: "pending" }] });
  assert.equal(h.goal(), null);
});

test("/goal clear preserves a later legacy invocation of the same workflow", async t => {
  const h = await fixture(t, { workflow: "available" });
  await h.emit("input", { text: "/skill:rush-issues #1", source: "interactive" });
  await h.restoreLegacyWorkflowInvocation();
  await h.command("clear");
  assert.equal(h.goal(), null);
  assert.equal((await h.getGoal()).hasGoal, false);
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
});

for (const first of ["pause", "resume"] as const) {
  test(`/goal ${first} controls a restored Todo with no execution record or doneWhen`, async t => {
    const h = await fixture(t, { autoStart: false });
    const objective = "Deliver checkout";
    await h.update({ outcome: { objective, boundaries: ["Staging only"] }, todo: [{ step: "Verify checkout", status: "pending" }] });
    await h.emit("session_tree");
    const before = await h.getTodo();
    assert.equal(h.goal(), null);
    assert.equal((await h.getGoal()).goal.objective, objective);
    await h.command(first);
    const id = h.goal()?.goalId;
    assert.ok(id);
    assert.equal(h.goal()?.status, first === "pause" ? "paused" : "active");
    assert.equal(h.messages.length, first === "pause" ? 0 : 1);
    await h.emit("session_tree");
    if (first === "pause") {
      await assert.rejects(h.update({ goal: { objective, status: "active" } }), /goal resume/);
      await h.command("resume");
    }
    assert.equal(h.messages.length, 1);
    assert.equal(h.goal()?.goalId, id);
    assert.equal(h.goal()?.status, "active");
    const after = await h.getTodo();
    assert.deepEqual(after.plan, before.plan);
    assert.deepEqual(after.goal, { ...before.outcome, goalId: id, status: "active" });
    await assert.rejects(h.update({ goal: { objective: "Deliver checkout and receipts" } }), /changes the accepted Goal/);
    assert.equal(h.outcome()?.objective, objective);
    assert.equal((await h.getGoal()).goal.objective, h.outcome()?.objective);
    assert.equal(h.goal()?.goalId, id);
  });
}

test("Start Goal runs a saved objective without a checklist or criteria even with auto-start enabled", async t => {
  const h = await fixture(t, { tui: true });
  const objective = "Verify the two test accounts' effective permissions";
  const result = await h.update({ goal: { objective } });
  assert.match(result.content[0].text, /Goal saved.*goal\.doneWhen.*\/goal resume/);
  assert.equal((await h.getGoal()).executionStatus, "saved");
  assert.equal(h.messages.length, 0);
  const click = h.startButton();
  click();
  click();
  assert.equal((await h.getGoal()).executionStatus, "active");
  assert.equal(h.goal()?.objective, objective);
  assert.doesNotMatch(h.render().join("\n"), /Start Goal|^todo/m);
  assert.equal(h.messages.length, 1);
});

test("Start Goal adopts only an unfinished Todo and keeps its progress", async t => {
  const h = await fixture(t, { tui: true });
  assert.doesNotMatch(h.render().join("\n"), /\[Start Goal\]/);
  const done = { id: "build", step: "Build the patch", status: "completed" };
  await h.update({ todo: [done] });
  assert.doesNotMatch(h.render().join("\n"), /\[Start Goal\]/);
  await h.update({ todo: [{ step: "Review the previous patch", status: "pending" }] });
  const staleClick = h.startButton();
  await h.update({ todo: [done, { step: "Test the patch", status: "in_progress", dependsOn: ["build"] }] });
  staleClick();
  const before = await h.getTodo();
  assert.equal(h.outcome(), null);
  assert.equal(h.goal(), null);
  const click = h.startButton();
  assert.equal(h.messages.length, 0);
  click();
  click();
  assert.equal(h.goal()?.status, "active");
  assert.equal(h.outcome()?.goalId, h.goal()?.goalId);
  assert.deepEqual((await h.getTodo()).plan, before.plan);
  assert.equal(h.messages.length, 1);
  const frame = h.render().join("\n");
  assert.match(frame, /goal  running.*Ask me.*Pause/);
  assert.match(frame, /todo  1\/2 complete/);
  assert.doesNotMatch(frame, /\[Start Goal\]/);
});

test("a Ready Goal rejects an oversized edit before saving and starts at the exact limit", async t => {
  const h = await fixture(t, { tui: true, autoStart: false });
  const notices: string[] = [];
  h.ctx.ui.notify = (text: string) => notices.push(text);
  h.ctx.ui.select = async () => "Edit goal";
  await h.update({ goal: accepted });
  const original = h.outcome();
  const edit = async (length: number) => {
    h.ctx.ui.editor = async () => "a".repeat(length);
    h.startButton("···")();
    await new Promise(resolve => setImmediate(resolve));
  };
  await edit(8001);
  assert.match(notices.at(-1) ?? "", /limit is 8000/);
  assert.deepEqual(h.outcome(), original);
  await edit(8000);
  h.startButton()();
  assert.equal(h.goal()?.objective, "a".repeat(8000));
  assert.equal(h.messages.length, 1);
});

test("the Goal bar restores a review stop and clears it on resume", async t => {
  const h = await fixture(t, { tui: true });
  await h.update({ goal: accepted });
  const paused = goalWithStatus(h.goal()!, "paused", undefined, "handback");
  paused.reviewSummary = "Review stopped on #1373 · 5 dependent tasks blocked";
  h.entries.push({ type: "custom", customType: EXTENSION_NAME, data: goalSetEntry(paused, "runtime") });
  await h.emit("session_tree");
  assert.match(h.render().join("\n"), /stalled.*Resume[\s\S]*#1373.*5 dependent tasks/);
  h.setIdle(true);
  await h.command("resume");
  assert.match(h.render().join("\n"), /goal  running/);
  assert.doesNotMatch(h.render().join("\n"), /#1373/);
});

test("a narrow Goal panel retains a blocked task and reload keeps the same decision", async t => {
  const h = await fixture(t, { tui: true, autoStart: false });
  const notices: string[] = [];
  h.ctx.ui.notify = (text: string) => notices.push(text);
  await h.update({ goal: accepted, todo: [
    { id: "built", step: "Build release", status: "completed" },
    { id: "ship", step: "Publish release", status: "blocked" },
  ] });
  assert.equal((await h.getGoal()).executionStatus, "saved");
  assert.equal(h.messages.length, 0);
  await h.command("resume");
  const sends = h.messages.length;
  h.setIdle(true);
  await h.emit("agent_settled");
  await h.command("pause");
  const { decision } = await h.getGoal();
  assert.equal(decision.state, "paused");
  assert.deepEqual(decision.actions.map((item: { task: string }) => item.task), ["ship Publish release"]);
  const panel = h.render(32).join("\n");
  assert.match(panel, /ship Publish release/);
  assert.match(panel, /Check\s+what\s+blocks this Todo step/);
  assert.match(notices.at(-1)!, /Status: paused\nReason: Goal paused\.\nOwner: You\nNext: Use \/goal resume/);
  const decisionNotices = () => notices.filter(text => text.startsWith("Status: paused"));
  await h.emit("session_tree");
  assert.deepEqual((await h.getGoal()).decision, decision);
  await h.emit("agent_settled");
  assert.equal(decisionNotices().length, 1);
  assert.equal(h.messages.length, sends);
});

test("the Goal bar keeps decisions with the selected task through start, pause, reload and completion", async t => {
  const h = await fixture(t, { tui: true, autoStart: false });
  const notices: string[] = [];
  h.ctx.ui.notify = (text: string) => notices.push(text);
  const choose = async (label: string, result: string) => {
    h.ctx.ui.select = async (_: string, options: string[]) => options.find(item => item.includes(result));
    h.startButton(label)();
    await new Promise(resolve => setImmediate(resolve));
  };
  await h.update({ goal: accepted });
  await choose("Ask me", "Autopilot");
  assert.match(h.render().join("\n"), /Approvals stay with you/);
  assert.equal(h.goal(), null);
  await h.emit("session_tree");
  assert.match(h.render().join("\n"), /Ready.*Autopilot/);
  await choose("Start Goal", "");
  const goalId = h.goal()?.goalId;
  assert.ok(goalId);
  assert.match(h.render().join("\n"), /running.*Autopilot/);
  h.entries.push({ type: "custom", customType: "harness-user-proxy", data: {
    goalId, requestId: "sort", receipt: "delivered", mode: "auto", source: "User Proxy",
    questions: [{ question: "Sort order?", options: [{ label: "Newest first" }] }],
    decision: { rationale: "Matches settings", answers: [{ questionIndex: 0, optionIndexes: [0] }] },
  } });
  await choose("1 decision", "Sort order");
  assert.match(notices.at(-1)!, /Newest first.*Matches settings/);
  await choose("Pause", "");
  assert.equal(h.goal()?.status, "paused");
  await choose("Autopilot", "Ask me");
  assert.equal(h.messages.length, 1, "mode changes do not resume work");
  h.ctx.ui.editor = async () => "Confirm deployment";
  await choose("···", "Edit goal");
  assert.match(notices.at(-1)!, /Wait for the current turn/);
  assert.equal(h.goal()?.objective, accepted.objective);
  h.setIdle(true);
  await h.emit("agent_settled");
  await choose("···", "Edit goal");
  assert.equal(h.goal()?.objective, "Confirm deployment");
  assert.equal(h.outcome()?.objective, "Confirm deployment");
  h.ctx.ui.input = async () => "3000";
  await choose("···", "Set token budget");
  assert.equal(h.goal()?.tokenBudget, 3000);
  await choose("Resume", "");
  assert.match(h.render().join("\n"), /running.*Ask me.*1 decision/);
  h.ctx.ui.confirm = async () => false;
  await choose("···", "Mark as complete");
  assert.equal(h.goal()?.status, "active");
  h.ctx.ui.confirm = async () => true;
  await choose("···", "Mark as complete");
  assert.match(h.render().join("\n"), /complete.*1 decision/);
  assert.doesNotMatch(h.render().join("\n"), /Pause|Resume|Ask me/);
  await h.update({ newTask: true, goal: { objective: "Another task" } });
  assert.match(h.render().join("\n"), /Ready.*Ask me/);
  assert.doesNotMatch(h.render().join("\n"), /1 decision/);
  await choose("Start Goal", "");
  h.ctx.ui.confirm = async () => false;
  await choose("···", "Cancel goal");
  assert.equal(h.goal()?.status, "active");
  h.ctx.ui.confirm = async () => true;
  await choose("···", "Cancel goal");
  assert.equal(h.goal(), null);
  assert.equal(h.outcome()?.status, "cancelled");
});

test("the panel starts only its current saved objective and ignores repeat clicks", async t => {
  const h = await fixture(t, { autoStart: false, tui: true });
  const sessionId = h.ctx.sessionManager.getSessionId();
  const result = await h.update({ goal: accepted, todo: [{ step: "Check payments", status: "pending" }] });
  assert.match(result.content[0].text, /Goal saved.*\/goal resume/);
  assert.doesNotMatch(result.content[0].text, /goal\.doneWhen/);
  assert.equal((await h.getGoal()).executionStatus, "saved");
  const before = await h.getTodo();
  const click = { action: "start", sessionId, objective: accepted.objective };
  h.events.emit(GOAL_PANEL_START_EVENT, { ...click, sessionId: "another-session" });
  h.events.emit(GOAL_PANEL_START_EVENT, { ...click, objective: "Earlier task" });
  assert.equal(h.goal(), null);
  h.events.emit(GOAL_PANEL_START_EVENT, click);
  h.events.emit(GOAL_PANEL_START_EVENT, click);
  assert.equal(h.goal()?.objective, accepted.objective);
  assert.deepEqual((await h.getTodo()).plan, before.plan);
  assert.equal(h.messages.length, 1);
});

test("manual controls preserve a checklist without an objective and ignore an empty session", async t => {
  const h = await fixture(t);
  await h.command("resume");
  assert.equal(h.goal(), null);
  await h.update({ todo: [{ step: "Ship the patch", status: "in_progress" }] });
  const before = await h.getTodo();
  await h.command("pause");
  assert.equal(h.goal()?.status, "paused");
  await h.command("resume");
  assert.deepEqual((await h.getTodo()).plan, before.plan);
  assert.equal(h.messages.length, 1);
});

test("manual controls work with legacy disabled flags and auto-run off", async t => {
  const h = await fixture(t, { autoStart: false });
  await h.update({ goal: accepted });
  assert.equal(h.goal(), null);
  await h.command("pause");
  assert.equal(h.outcome()?.status, "paused");
  await h.emit("session_tree");
  await h.command("resume");
  assert.equal(h.outcome()?.status, "active");
  assert.equal(h.settings.controls().find(control => control.id === "goal-auto-start")?.get(), "Off");
  assert.equal(h.messages.length, 1);
});

test("manual controls never replace another unfinished Goal or restart a finished task", async t => {
  const h = await fixture(t, { autoStart: false });
  await h.command("Ship checkout");
  const first = h.goal()!.goalId;
  await h.restoreLegacyTaskSwitch({ objective: "Publish a guide" });
  const before = h.entries.length;
  for (const control of ["pause", "resume"]) await h.command(control);
  assert.equal(h.entries.length, before);
  assert.equal(h.goal()?.goalId, first);
  await h.command("clear");
  await h.update({ goal: { objective: "Publish a guide", status: "complete" } });
  await h.command("resume");
  assert.equal(h.goal(), null);
});

test("automatic Goals retain the workflow's completion gates on creation and reopen", async t => {
  const h = await fixture(t, { workflow: "available" });
  await h.update({ outcome: accepted });
  assert.equal(h.goal()?.status, "active");
  assert.equal(h.goal()?.command?.name, "skill:rush-issues");
  const result = await h.complete();
  assert.equal(result.details.ok, false, "an unverified workflow cannot be completed through the automatic Goal");
  assert.equal(h.goal()?.status, "active");
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  assert.deepEqual(h.messages, [], "binding the active workflow must not invoke the skill again");
  const original = h.goal()!;
  await h.command("complete");
  assert.equal(currentWorkflowOwner(h.entries), null);
  await assert.rejects(h.update({ outcome: { ...accepted, status: "active" }, todo: [] }), /rush-issues owns the task plan/);
  assert.equal(h.outcome()?.status, "complete");
  await h.update({ outcome: { ...accepted, status: "active" } });
  assert.notEqual(h.goal()?.goalId, original.goalId);
  assert.deepEqual(h.goal()?.command, original.command);
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  const reopened = await h.complete([{ criterion: accepted.doneWhen[0]!, result: "Checkout test passed" }]);
  assert.equal(reopened.details.ok, false);
  assert.match(reopened.content[0].text, /plan|scheduler/i);
  assert.equal(h.goal()?.status, "active");
  assert.deepEqual(h.messages, []);
  await h.command("complete");
  await h.update({ newTask: true, outcome: accepted });
  assert.equal(h.goal()?.status, "active");
  assert.equal(h.goal()?.command, undefined, "a new task with the same objective has its own binding");
});

for (const via of ["command", "tool"] as const) test("completing a paused Goal releases its owner via " + via, async t => {
  const h = await fixture(t, { workflow: "available" });
  await h.update({ outcome: accepted });
  const owner = currentWorkflowOwner(h.entries)!;
  await h.command("pause");
  assert.equal(h.goal()?.status, "paused");
  if (via === "command") await h.command("complete");
  else assert.equal((await h.complete([{ criterion: accepted.doneWhen[0]!, result: "Verified" }])).details.ok, true);
  assert.equal(h.goal()?.status, "complete");
  assert.equal(currentWorkflowOwner(h.entries), null);
  h.entries.push({ type: "custom", customType: WORKFLOW_ENTRY_TYPE, data: workflowEntry(owner) });
  await h.command("complete");
  assert.deepEqual(currentWorkflowOwner(h.entries), owner, "repeating completion preserves the subsequent workflow");
});

test("a finished workflow keeps the adopted Outcome's checklist until its steps are verified", async t => {
  const h = await fixture(t, { workflow: "available", autoStart: false });
  const objective = "/skill:rush-issues verify checkout";
  h.entries.push({ type: "custom", customType: WORKFLOW_ENTRY_TYPE, data: workflowEntry(null) });
  const step = { step: "Verify receipts", status: "pending" };
  await h.update({ outcome: { ...accepted, objective }, todo: [step] });
  await h.command(objective);
  mkdirSync(join(h.ctx.cwd, "scripts"));
  writeFileSync(join(h.ctx.cwd, "scripts", "next-actions.mjs"), 'console.log(JSON.stringify({due:[{action:"finish"}]}))');
  const plan = { owner: "rush-issues", runId: "checkout", path: join(h.ctx.cwd, "task-plan.json") };
  h.entries.push({ type: "custom", customType: WORKFLOW_PLAN_ENTRY, data: { version: 1, kind: "set", ...plan } });
  const evidence = [{ criterion: accepted.doneWhen[0]!, result: "Checkout passed" }];
  const blocked = await h.complete(evidence);
  assert.deepEqual(blocked.details.openSteps, [step.step]);
  assert.equal(h.goal()?.status, "active");
  assert.equal((await h.getTodo()).inheritedTodo.steps[0].step, step.step);
  await assert.rejects(h.update({ todo: [] }), /owns the task plan/);
  await h.update({ todo: [{ ...step, status: "completed" }] });
  assert.deepEqual(workflowBinding(h.entries), plan);
  assert.equal((await h.complete(evidence)).details.ok, true);
});

for (const legacy of [true, false]) test(`reopening restores the original coordinator after a different coordinator owned the session (legacy: ${legacy})`, async t => {
  const h = await fixture(t, { workflow: "available" });
  await h.update({ outcome: accepted });
  const original = h.goal()!;
  const plan = { owner: "rush-issues", path: join(h.ctx.cwd, "original", "task-plan.json"), runId: "original" };
  h.entries.push({ type: "custom", customType: WORKFLOW_PLAN_ENTRY, data: { version: 1, kind: "set", ...plan } });
  const other = { ...currentWorkflowOwner(h.entries)!, name: "another-coordinator", path: join(h.ctx.cwd, "other.md") };
  h.entries.push({ type: "custom", customType: WORKFLOW_ENTRY_TYPE, data: workflowEntry(other) });
  h.entries.push({ type: "custom", customType: WORKFLOW_PLAN_ENTRY,
    data: { version: 1, kind: "set", owner: other.name, path: join(h.ctx.cwd, "other.json"), runId: "other" } });
  await h.command("complete");
  if (legacy) {
    for (const entry of h.entries) if (entry.data?.goal) delete entry.data.goal.workflowBinding;
  }
  assert.deepEqual(currentWorkflowOwner(h.entries), other);
  await h.update({ outcome: { ...accepted, status: "active" } });
  assert.equal(h.goal()?.status, "active");
  assert.deepEqual(h.goal()?.command, original.command);
  assert.deepEqual(workflowBinding(h.entries), plan);
  assert.equal(boundPlanPath(h.entries, currentWorkflowOwner(h.entries)!), plan.path);
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  await h.command("complete");
  const sameSkill = { name: plan.owner, path: original.command!.path, role: "coordinator", planOwner: "workflow" } as const;
  h.entries.push({ type: "custom", customType: WORKFLOW_ENTRY_TYPE, data: workflowEntry(sameSkill) });
  h.entries.push({ type: "custom", customType: WORKFLOW_PLAN_ENTRY,
    data: { version: 1, kind: "set", owner: plan.owner, path: join(h.ctx.cwd, "new-run.json"), runId: "different-run" } });
  await h.update({ outcome: { ...accepted, status: "active" } });
  assert.deepEqual(h.goal()?.workflowBinding, original.workflowBinding);
  assert.deepEqual(workflowBinding(h.entries), plan);
  assert.equal(h.goal()?.status, "active");
});

test("reopening a Goal restores the run bound after its handback and resume", async t => {
  const h = await fixture(t, { workflow: "available" });
  await h.update({ outcome: accepted });
  const goalId = h.goal()!.goalId;
  const bind = (runId: string) => {
    const plan = { owner: "rush-issues", runId, path: join(h.ctx.cwd, runId, "task-plan.json") };
    h.entries.push({ type: "custom", customType: WORKFLOW_PLAN_ENTRY, data: { version: 1, kind: "set", ...plan } });
    return plan;
  };
  bind("original");
  assert.equal((await h.releaseWorkflow()).goalPaused, true);
  await h.command("resume");
  assert.equal(h.goal()?.goalId, goalId);
  const resumed = bind("resumed");
  await h.command("complete");
  assert.equal(h.goal()?.status, "complete");
  await h.update({ outcome: { ...accepted, status: "active" } });
  assert.equal(h.goal()?.status, "active");
  assert.deepEqual(workflowBinding(h.entries), resumed);
});

test("a failed workflow reopen keeps its binding across edits and reload", async t => {
  const h = await fixture(t, { workflow: "available" });
  const errors: string[] = [];
  h.ctx.hasUI = true;
  h.ctx.ui.notify = (message: string, type: string) => { if (type === "error") errors.push(message); };
  await h.update({ outcome: accepted });
  const original = h.goal()!;
  await h.command("complete");
  const skill = original.command!.path;
  const contents = readFileSync(skill);
  rmSync(skill);
  await h.update({ outcome: { ...accepted, status: "active" } });
  assert.match(errors.at(-1) ?? "", /Cannot reopen Goal: .*rush-issues/);
  errors.length = 0;
  await h.emit("session_tree");
  const refinement = { objective: "Verify deployment", doneWhen: ["Deployment checked"] };
  await h.update({ outcome: refinement });
  assert.equal(h.outcome()?.reopenedGoalId, original.goalId);
  assert.equal(h.goal()?.goalId, original.goalId);
  assert.equal(h.goal()?.status, "complete");

  await assert.rejects(h.update({ todo: [] }), /Restore \/skill:rush-issues/);
  writeFileSync(skill, "# Skill without workflow metadata");
  const before = h.entries.length;
  await assert.rejects(h.update({ outcome: refinement, todo: [{ step: "Replace original plan", status: "pending" }] }), /original workflow/);
  assert.equal(h.entries.length, before);
  assert.equal(h.goal()?.status, "complete");
  await h.update({ outcome: refinement });
  assert.equal(h.goal()?.status, "complete");
  assert.match(errors.at(-1) ?? "", /Cannot reopen Goal: Reinvoke the original workflow/);
  writeFileSync(skill, contents);
  await h.update({ outcome: refinement });
  assert.deepEqual(h.goal()?.command, original.command);
  assert.equal(h.goal()?.status, "active");
  assert.equal(h.outcome()?.reopenedGoalId, undefined);
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  const result = await h.complete([{ criterion: refinement.doneWhen[0]!, result: "Verified" }]);
  assert.equal(result.details.ok, false);
  assert.match(result.content[0].text, /plan|scheduler/i);
});

for (const workflow of ["missing", "invalid"] as const) {
  test(`automatic Goals wait when the current workflow is ${workflow}`, async t => {
    const h = await fixture(t, { workflow });
    await h.update({ outcome: accepted });
    assert.equal(h.goal(), null);
    assert.equal(h.outcome()?.goalId, undefined);
    assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
    assert.deepEqual(h.messages, []);
  });
}

for (const harnessFirst of [false, true]) {
  test(`accepted outcome binds one Goal without losing Todo or sending kickoff (Harness first: ${harnessFirst})`, async t => {
    const h = await fixture(t, { harnessFirst });
    await h.update({ outcome: accepted, todo: [{ step: "Verify checkout", status: "completed" }] });
    const goal = h.goal();
    assert.equal(goal?.status, "active");
    assert.equal(goal?.objective, accepted.objective);
    const { scopeSourceRef, ...outcome } = h.outcome()!;
    assert.ok(scopeSourceRef);
    assert.deepEqual(outcome, { ...accepted, status: "active", goalId: goal!.goalId });
    assert.equal((await h.getTodo()).progress.completed, 1);
    assert.deepEqual(h.messages, [], "the current tool turn must not queue a duplicate kickoff");
    await assert.rejects(h.update({ outcome: { ...accepted, objective: "Ship checkout and refunds" } }), /changes the accepted Goal/);
    assert.equal(h.goal()?.goalId, goal!.goalId);
    assert.equal(h.outcome()?.objective, accepted.objective);
    assert.equal(h.entries.filter(e => e.customType === EXTENSION_NAME && e.data.kind === "set").length, 1);
    await h.command("complete");
    assert.equal(h.outcome()?.status, "complete", "the existing completion bridge remains authoritative");
  });
}

for (const { autoContinue, declared } of [
  { autoContinue: true, declared: true },
  { autoContinue: false, declared: true },
  { autoContinue: true, declared: false },
]) {
  test(`an automatically created Goal requires idle continuation and a cause (enabled: ${autoContinue}, declared: ${declared})`, async t => {
    const h = await fixture(t);
    await h.command(`settings auto-continue ${autoContinue ? "on" : "off"}`);
    await h.emit("agent_start");
    await h.update({ outcome: accepted });
    if (declared) assert.equal((await h.declareNextAction("checkout-receipt.log")).details.ok, true);
    assert.deepEqual(h.messages, []);
    await h.emit("agent_end", { messages: [{
      role: "assistant", content: [{ type: "text", text: "Checkout verification is still pending." }], stopReason: "stop",
    }] });
    h.setIdle(true);
    await h.emit("agent_settled");
    t.mock.timers.tick(60_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(h.messages.length, autoContinue && declared ? 1 : 0);
    assert.equal(h.goal()?.status, "active");
    if (autoContinue && declared) {
      assert.equal((await h.getGoal()).continuation.wake.sends, 1);
      assert.match(JSON.stringify(h.messages[0]), /Read checkout-receipt\.log/);
      await h.emit("agent_start");
      const repeated = await h.declareNextAction("checkout-retry.log");
      assert.equal(repeated.details.ok, false);
      assert.match(repeated.content[0].text, /follow-up was already used/);
      await h.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "Still verifying checkout." }] }] });
      await h.emit("agent_settled");
      t.mock.timers.tick(720_000);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(h.messages.length, 1);
    }
  });
}

test("eleven ready Todo steps hit the ten-send ceiling even when each report changes", async t => {
  const h = await fixture(t);
  const todo = Array.from({ length: 11 }, (_, i) => ({
    id: `checkout-case-${i + 1}`, step: `Verify checkout case ${i + 1}`, status: "pending",
  }));
  await h.update({ outcome: accepted, todo });
  const goalId = h.goal()!.goalId;
  const before = h.messages.length;
  for (let i = 0; i < todo.length; i++) {
    h.setIdle(false);
    await h.emit("agent_start");
    await h.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: `Checkout inspection ${i + 1}` }] }] });
    h.setIdle(true);
    await h.emit("agent_settled");
    t.mock.timers.tick(720_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(h.messages.length - before, Math.min(i + 1, 10), `turn ${i + 1}`);
  }
  const { continuation } = await h.getGoal();
  assert.equal(continuation.blocked, true);
  assert.equal(continuation.noProgressRetries, 0);
  assert.equal(continuation.wake.sends, 10);
  assert.deepEqual(continuation.wake.used, todo.slice(0, 10).map(step => `todo:${step.id}`));
  assert.equal(h.goal()?.status, "active");
  const evidence = [{ criterion: accepted.doneWhen[0]!, result: "Staging checkout passed" }];
  const rejected = await h.complete(evidence);
  assert.equal(rejected.details.ok, false);
  assert.deepEqual(rejected.details.openSteps, todo.map(step => step.step));

  await h.emit("session_start", { reason: "reload" });
  assert.equal((await h.getGoal()).continuation.wake.sends, 10);
  assert.equal(h.messages.length - before, 10);
  await h.command("resume");
  assert.equal(h.messages.length - before, 11, "explicit resume queues exactly one turn");
  assert.equal((await h.getGoal()).continuation.blocked, false);
  assert.equal(h.goal()?.goalId, goalId);
  await h.update({ todo: todo.map(step => ({ ...step, status: "completed" })) });
  assert.deepEqual((await h.complete()).details.missing, accepted.doneWhen);
  assert.equal((await h.complete(evidence)).details.ok, true);
  assert.equal(h.goal()?.status, "complete");
});

test("auto-start defaults off, enabling does not replay existing state, and disabling affects future outcomes", async t => {
  const h = await fixture(t, { autoStart: false });
  await h.update({ outcome: accepted });
  assert.equal(h.goal(), null);
  const before = h.entries.length;
  const control = h.settings.controls().find(item => item.id === "goal-auto-start")!;
  assert.equal(control.label, "Auto-start Goals");
  assert.equal(control.get(), "Off");
  await control.change("On", h.ctx);
  assert.equal(control.get(), "On");
  assert.equal(h.goal(), null);
  assert.equal(h.entries.length, before, "changing a preference does not start an existing outcome");
  const result = await h.update({ outcome: accepted });
  assert.equal(result.content[0].text, "Goal is running.");
  assert.equal((await h.getGoal()).executionStatus, "active");
  await h.command("complete");
  await h.command("settings auto-start-from-outcome off");
  assert.equal(control.get(), "Off");
  const completed = h.goal()!.goalId;
  await h.update({ newTask: true, outcome: { ...accepted, objective: "Investigate refunds" } });
  assert.equal(h.goal()?.goalId, completed);
  assert.equal(h.goal()?.status, "complete");
});

test("missing acceptance criteria, inactive outcomes and slash invocations do not start Goals", async t => {
  const h = await fixture(t);
  for (const outcome of [
    { objective: "Investigate checkout" },
    { ...accepted, doneWhen: [] },
    { ...accepted, doneWhen: [" "] },
    { ...accepted, status: "paused" },
    { ...accepted, status: "complete" },
    { ...accepted, status: "cancelled" },
    { ...accepted, objective: "/skill:ship checkout" },
    { ...accepted, objective: "x".repeat(8001) },
  ]) {
    await h.update({ newTask: true, outcome });
    assert.equal(h.goal(), null);
  }
  const count = h.entries.length;
  await assert.rejects(h.update({ newTask: true, outcome: accepted, todo: [{ step: "", status: "pending" }] }));
  assert.equal(h.entries.length, count, "failed Todo validation cannot partially commit a Goal");
});

for (const status of ["active", "paused", "budgetLimited"] as const) {
  test(`update_todo rejects a new task before changing an existing ${status} Goal's work`, async t => {
    const h = await fixture(t, { ledger: true });
    await h.update({ goal: accepted, todo: [{ id: "verify", step: "Verify checkout", status: "pending" }] });
    const created = await h.update({ ledger: { action: "create", outcome: accepted.objective,
      items: [{ id: "qa", title: "Verify checkout" }] } });
    await h.update({ ledger: { action: "attach", ledgerId: created.details.ledger.id } });
    const original = h.goal()!;
    if (status === "paused") await h.command("pause");
    if (status === "budgetLimited") h.entries.push({ type: "custom", customType: EXTENSION_NAME,
      data: goalSetEntry(goalWithStatus(original, status), "runtime") });
    const before = await h.getTodo();
    const history = structuredClone(h.entries);
    const messages = h.messages.length;
    const next = { ...accepted, objective: "Investigate another task" };
    for (const fields of [{ goal: next }, { outcome: next, todo: [] }, { goal: accepted }]) {
      await assert.rejects(h.update({ newTask: true, ...fields }), /\/goal <objective>.*\/goal clear/);
      assert.deepEqual(h.entries, history);
      assert.deepEqual(await h.getTodo(), before);
    }
    assert.equal(h.goal()?.goalId, original.goalId);
    assert.equal(h.goal()?.status, status);
    assert.equal(h.outcome()?.goalId, original.goalId);
    assert.equal(h.messages.length, messages);
  });
}

test("update_todo rejects a new task before writing a Goal's workflow transition", async t => {
  const h = await fixture(t, { workflow: "available" });
  await h.emit("input", { text: "/skill:rush-issues #1", source: "interactive" });
  assert.equal(h.goal()?.status, "active");
  const runDir = join(h.ctx.cwd, ".resolve-issues/rush/run-1");
  const path = join(runDir, "task-plan.json");
  mkdirSync(runDir, { recursive: true });
  const plan = JSON.stringify({ runId: "run-1", planRevision: 1,
    units: [{ id: "1", title: "Verify checkout", stage: "implement", status: "in-flight" }] });
  writeFileSync(path, plan);
  await h.update({ workflow: { path, revision: 1 } });
  const history = structuredClone(h.entries);
  const before = await h.getTodo();
  await assert.rejects(h.update({ newTask: true, goal: { objective: "Investigate refunds" }, workflow: {
    event: "unit-progress", revision: 1, changes: [{ id: "1", set: { note: "Refunds verified" } }],
  } }), /\/goal <objective>.*\/goal clear/);
  assert.deepEqual(h.entries, history);
  assert.deepEqual(await h.getTodo(), before);
  assert.equal(readFileSync(path, "utf8"), plan);
  assert.equal(existsSync(join(runDir, "profiling", "run.jsonl")), false);
});

test("update_todo can start a new task after explicit /goal clear", async t => {
  const h = await fixture(t, { autoStart: false });
  await h.command("Ship checkout");
  const step = await h.checkTodo("checkout-receipt.log");
  await h.update({ todo: [{ step, status: "pending" }] });
  await h.command("clear");
  await h.update({ newTask: true, goal: { objective: "Investigate refunds" },
    todo: [{ step: "Verify refunds", status: "pending" }] });
  assert.equal(h.goal(), null);
  const current = await h.getTodo();
  assert.equal(current.goal.objective, "Investigate refunds");
  assert.deepEqual(current.plan.steps.map((step: { step: string }) => step.step), ["Verify refunds"]);
});

test("a new task may start after completion, but clearing a bound Goal does not rearm that outcome", async t => {
  const h = await fixture(t);
  await h.update({ outcome: accepted });
  const first = h.goal()!.goalId;
  await h.command("complete");
  await h.update({ newTask: true, outcome: { ...accepted, objective: "Investigate refunds" } });
  assert.notEqual(h.goal()?.goalId, first);
  const second = h.goal()!.goalId;
  await h.command("clear");
  await h.update({ outcome: { ...accepted, objective: "Investigate refunds", status: "active" } });
  assert.equal(h.goal(), null);
  assert.equal(h.outcome()?.goalId, second);
});

test("session restore, branch navigation and foreign session notifications do not auto-start", async t => {
  const h = await fixture(t, { restored: true });
  assert.equal(h.goal(), null);
  await h.emit("session_tree");
  assert.equal(h.goal(), null);
  h.events.emit(OUTCOME_ACCEPTED_EVENT, { sessionId: "other-session", outcome: { ...accepted, status: "active" } });
  assert.equal(h.goal(), null);
  await h.update({ outcome: accepted });
  assert.equal(h.outcome()?.goalId, h.goal()?.goalId);
});

test("a legacy separate coordinator cannot bypass a plain Goal's unfinished Todo or be released by it", async t => {
  for (const status of ["pending", "completed"]) {
    await t.test(status, async t => {
      const h = await fixture(t, { workflow: "available" });
      h.entries.push({ type: "custom", customType: WORKFLOW_ENTRY_TYPE, data: workflowEntry(null) });
      await h.emit("session_tree");
      await h.update({ goal: accepted, todo: [{ step: "Check receipts", status }] });
      assert.equal(h.goal()?.command, undefined);
      await h.restoreLegacyWorkflowInvocation();
      assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
      const result = await h.complete([{ criterion: accepted.doneWhen[0]!, result: "Checkout test passed" }]);
      assert.equal(result.details.ok, status === "completed");
      if (status === "pending") {
        assert.deepEqual(result.details.openSteps, ["Check receipts"]);
        const checklist = (await h.getTodo()).inheritedTodo;
        assert.equal(checklist.steps[0].step, "Check receipts");
        await assert.rejects(h.update({ todo: [{ step: "Different step", status: "completed" }] }), /owns the task plan/);
        await h.update({ todo: [{ step: "Check receipts", status: "completed" }] });
        assert.equal((await h.complete([{ criterion: accepted.doneWhen[0]!, result: "Checkout test passed" }])).details.ok, true);
      }
      assert.equal(h.goal()?.status, "complete");
      assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
    });
  }
});

test("scheduler finish still requires evidence for each accepted criterion", async t => {
  const h = await fixture(t, { workflow: "available" });
  const doneWhen = ["SGP1 deployment verified", "Payment rules accepted", "Issue closed"];
  await h.update({ outcome: { objective: "Deliver the issue", doneWhen } });
  mkdirSync(join(h.ctx.cwd, "scripts"));
  writeFileSync(join(h.ctx.cwd, "scripts", "next-actions.mjs"), 'console.log(JSON.stringify({due:[{action:"finish"}]}))');
  h.entries.push({ type: "custom", customType: "pi-better-workflow-plan",
    data: { version: 1, kind: "set", owner: "rush-issues", path: join(h.ctx.cwd, "task-plan.json") } });
  await assert.rejects(h.update({ outcome: { objective: "Deliver the issue", status: "complete" } }), /update_goal/);
  const evidence = doneWhen.map((criterion, i) => ({ criterion, result: ["QA receipt 12 passed", "Policy test 5 passed", "Issue tracker shows closed"][i]! }));
  assert.deepEqual((await h.complete()).details.missing, doneWhen);
  assert.deepEqual((await h.complete(evidence.slice(0, 2))).details.missing, ["Issue closed"]);
  assert.equal(h.goal()?.status, "active");
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  assert.equal((await h.complete(evidence)).details.ok, true);
  assert.equal(h.outcome()?.status, "complete");
});

test("explicitly reopening work after a completed Goal continues its Todo with a fresh Goal", async t => {
  const h = await fixture(t, { autoStart: false });
  await h.command("Deliver checkout");
  const first = h.goal()!.goalId;
  await h.command("complete");
  const objective = "Verify deployment and close the issue";
  await h.update({ outcome: { objective, status: "active" }, todo: [{ step: "Verify deployment", status: "in_progress" }] });
  assert.equal(h.goal()?.status, "complete");
  assert.equal(h.outcome()?.goalId, undefined);
  await h.emit("session_tree");
  await h.command("resume");
  assert.notEqual(h.goal()?.goalId, first);
  assert.equal(h.goal()?.status, "active");
  assert.equal(h.outcome()?.goalId, h.goal()?.goalId);
  const evidence = [{ criterion: objective, result: "Deployment QA passed and the tracker records the issue closed" }];
  assert.deepEqual((await h.complete(evidence)).details.openSteps, ["Verify deployment"]);
  await h.update({ todo: [{ step: "Verify deployment", status: "completed" }] });
  assert.deepEqual((await h.complete()).details.missing, [objective]);
  assert.equal((await h.complete(evidence)).details.ok, true);
});

test("restoring a legacy follow-up preserves its active work and an explicit Goal adopts it", async t => {
  const h = await fixture(t, { autoStart: false });
  await h.command("Deliver checkout");
  await h.command("complete");
  const objective = "Verify deployment";
  h.entries.push({ type: "custom", customType: OUTCOME_ENTRY, data: { version: 1,
    outcome: { objective, status: "active", goalId: h.goal()!.goalId, source: "goal" } } });
  await h.emit("session_tree");
  const restored = (await h.getTodo()).outcome;
  assert.equal(restored.status, "active");
  assert.equal(restored.goalId, undefined);
  await h.update({ todo: [{ step: "Verify receipts", status: "pending" }] });
  await h.command(objective);
  assert.equal(h.outcome()?.goalId, h.goal()?.goalId);
  assert.deepEqual((await h.complete()).details.openSteps, ["Verify receipts"]);
});

test("reopening the original slash-command Outcome restores its binding without dispatching the skill", async t => {
  const h = await fixture(t, { autoStart: false, workflow: "available" });
  const objective = "/skill:rush-issues verify deployment";
  await h.command(objective);
  const original = h.goal()!;
  assert.equal(original.command?.args, "verify deployment");
  const plan = { owner: "rush-issues", runId: "deployment", path: join(h.ctx.cwd, ".resolve-issues/rush/deployment/task-plan.json") };
  mkdirSync(join(plan.path, ".."), { recursive: true });
  writeFileSync(plan.path, JSON.stringify({ runId: plan.runId, planRevision: 1, units: [] }));
  h.entries.push({ type: "custom", customType: WORKFLOW_PLAN_ENTRY, data: { version: 1, kind: "set", ...plan } });
  await h.command("complete");
  for (const todo of [[], [{ step: "Replace workflow plan", status: "pending" }]]) {
    const entryCount = h.entries.length;
    await assert.rejects(h.update({ outcome: { objective, status: "active" }, todo }), /rush-issues owns the task plan/);
    assert.equal(h.entries.length, entryCount, "a rejected reopen must not write any entry");
    assert.deepEqual(workflowBinding(h.entries), plan);
    assert.equal((await h.getTodo()).readOnly, true);
  }
  const sent = h.messages.length;
  await h.update({ outcome: { objective, status: "active" } });
  assert.equal(h.goal()?.status, "complete");
  await h.emit("session_tree");
  await assert.rejects(h.update({ todo: [] }), /rush-issues owns the task plan/);
  assert.deepEqual(workflowBinding(h.entries), plan);
  await h.command("pause");
  assert.equal(h.goal()?.status, "paused");
  assert.deepEqual(h.goal()?.command, original.command);
  assert.equal(h.messages.length, sent);
  await h.command("resume");
  const reopened = h.goal()!;
  assert.equal(reopened.status, "active");
  assert.notEqual(reopened.goalId, original.goalId);
  assert.equal(h.outcome()?.goalId, reopened.goalId);
  assert.deepEqual(reopened.command, original.command);
  assert.deepEqual(workflowBinding(h.entries), plan);
  assert.equal(boundPlanPath(h.entries, currentWorkflowOwner(h.entries)!), plan.path);
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  assert.equal(h.messages.length, sent + 1);

  await h.command("complete");
  await h.update({ outcome: { objective: "/skill:rush-issues release deployment", status: "active" } });
  assert.equal(h.goal()?.status, "complete");
  assert.equal(h.messages.length, sent + 1);
});

test("Goal completion checks the associated work ledger in a headless session", async t => {
  const h = await fixture(t, { ledger: true });
  await h.update({ outcome: accepted });
  const created = await h.update({ ledger: { action: "create", outcome: accepted.objective,
    items: [{ id: "qa", title: "Verify SGP1" }] } });
  const ledgerId = created.details.ledger.id;
  await h.update({ ledger: { action: "attach", ledgerId } });
  const evidence = [{ criterion: accepted.doneWhen[0]!, result: "Checkout passed in SGP1" }];
  const blocked = await h.complete(evidence);
  assert.equal(blocked.details.ok, false);
  assert.match(blocked.content[0].text, /qa \(pending\)/);
  assert.equal(h.goal()?.status, "active");
  await h.update({ ledger: { action: "update", ledgerId, revision: 1,
    changes: [{ id: "qa", status: "completed", evidence: ["Deployment receipt"] }] } });
  assert.equal((await h.complete(evidence)).details.ok, true);
});

test("switching Goals detaches a dynamic run and ledger only after consent, including on reload", async t => {
  const h = await fixture(t, { ledger: true });
  await h.update({ goal: accepted });
  const created = await h.update({ ledger: { action: "create", goal: accepted.objective,
    items: [{ id: "check", title: "Check checkout" }] } });
  const ledgerId = created.details.ledger.id;
  await h.update({ ledger: { action: "attach", ledgerId } });
  await h.startWorkflow();
  const run = await h.workflow({ action: "define", definition: { objective: accepted.objective,
    criteria: accepted.doneWhen, steps: [{ id: "verify", title: "Verify checkout", output: "Receipt" }] } });
  h.setIdle(true);
  await h.emit("agent_settled");
  h.ctx.hasUI = true;
  h.ctx.ui.confirm = async () => false;
  await h.command("Prepare a release");
  const kept = await h.getTodo();
  assert.equal(kept.plan.id, run.id);
  assert.equal(kept.ledgerId, ledgerId);
  h.ctx.ui.confirm = async () => true;
  await h.command("Prepare a release");
  await h.emit("session_tree");
  const replaced = await h.getTodo();
  assert.equal(replaced.goal.objective, "Prepare a release");
  assert.equal(replaced.goal.goalId, h.goal()?.goalId);
  assert.equal(replaced.ledgerId, null);
  assert.equal(replaced.hasPlan, false);
});

test("agent completion consults bound dynamic work and reuses the recorded objective evidence", async t => {
  const h = await fixture(t);
  await h.update({ outcome: accepted });
  await h.startWorkflow();
  const run = await h.workflow({ action: "define", definition: { objective: accepted.objective,
    goalId: h.goal()!.goalId, criteria: accepted.doneWhen, steps: [{ id: "verify", title: "Verify checkout", output: "Receipt" }] } });
  const evidence = [{ criterion: accepted.doneWhen[0], result: "Receipt 9" }];
  assert.equal((await h.complete(evidence)).details.ok, false);
  await h.workflow({ action: "submit", runId: run.id, revision: 1, step: "verify", result: "Receipt 9" });
  assert.equal((await h.complete(evidence)).details.ok, false);
  await h.workflow({ action: "finish", runId: run.id, revision: 2, evidence });
  await h.emit("session_tree");
  assert.equal((await h.complete()).details.ok, true);
  assert.equal(h.goal()?.status, "complete");
});

test("a rejected detached completion cannot loop through changing reports and inspections", async t => {
  const h = await fixture(t);
  await h.update({ outcome: accepted, todo: [{ id: "verify-checkout", step: "Verify checkout", status: "blocked" }] });
  const goalId = h.goal()!.goalId;
  await h.restoreLegacyTaskSwitch({ objective: "Refunds" }, [
    { id: "verify-refunds", step: "Verify refunds", status: "pending" },
  ]);
  const savedPlan = (await h.getTodo()).plan;
  const evidence = [{ criterion: accepted.doneWhen[0]!, result: "Receipt 7" }];
  const turn = async (attempt: number) => {
    h.setIdle(false);
    await h.emit("agent_start");
    const messages: unknown[] = [];
    if (attempt === 0 || attempt === 5) {
      const rejected = await h.complete(evidence);
      assert.equal(rejected.details.ok, false);
      assert.deepEqual(rejected.details.missing, []);
      assert.deepEqual(rejected.details.openSteps, ["Verify checkout"]);
      messages.push({ role: "toolResult", toolName: "update_goal", ...rejected });
    } else if (attempt % 2) {
      messages.push({ role: "toolResult", toolName: "codemode", content: [{ type: "text", text: `Elapsed ${attempt}` }] });
    }
    messages.push({ role: "assistant", content: [{ type: "text", text: `Release verified, report ${attempt}` }] });
    await h.emit("agent_end", { messages });
    h.setIdle(true);
    await h.emit("agent_settled");
    t.mock.timers.tick(720_000);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const before = h.messages.length;
  for (let i = 0; i <= 10; i++) {
    await turn(i);
    assert.equal(h.messages.length, before, `turn ${i} supplies no cause for an automatic send`);
  }
  const { continuation } = await h.getGoal();
  assert.equal(continuation.wake.sends, 0);
  assert.equal(continuation.noProgressRetries, 10, "unchanged detached work still bounds manually driven attempts");
  assert.equal(continuation.blocked, true);
  assert.equal(h.goal()?.goalId, goalId);
  assert.equal(h.goal()?.status, "active");
  await h.update({ completeDetached: { goalId, step: "Verify checkout" } });
  assert.equal((await h.getGoal()).continuation.blocked, true, "progress does not release an exhausted hold");
  await h.command("resume");
  assert.equal(h.messages.length, before + 1, "explicit resume queues exactly one turn");
  assert.equal((await h.getGoal()).continuation.blocked, false);
  assert.equal(h.goal()?.goalId, goalId);
  assert.equal((await h.complete(evidence)).details.ok, true);
  assert.equal(h.goal()?.status, "complete");
  assert.equal(h.outcome()?.objective, "Refunds");
  assert.deepEqual((await h.getTodo()).plan, savedPlan);
});

test("partial detached progress restarts the retry allowance until the last step closes", async t => {
  const h = await fixture(t);
  await h.update({ outcome: accepted, todo: [
    { step: "Verify checkout", status: "pending" }, { step: "Save receipt", status: "pending" },
  ] });
  const goalId = h.goal()!.goalId;
  await h.restoreLegacyTaskSwitch({ objective: "Refunds" });
  for (let attempt = 0; attempt < 6; attempt++) {
    await h.emit("agent_start");
    if (attempt === 0) await h.complete([{ criterion: accepted.doneWhen[0]!, result: "Receipt 7" }]);
    if (attempt === 2) await h.update({ completeDetached: { goalId, step: "Verify checkout" } });
    if (attempt === 4) await h.update({ completeDetached: { goalId, step: "Save receipt" } });
    await h.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: `Report ${attempt}` }] }] });
    await h.emit("agent_settled");
    assert.equal((await h.getGoal()).continuation.noProgressRetries, [0, 1, 0, 1, 0, 0][attempt], `turn ${attempt}`);
  }
  assert.equal(h.goal()?.status, "active", "closing the last step still requires explicit completion");
  assert.equal((await h.complete([{ criterion: accepted.doneWhen[0]!, result: "Receipt 7" }])).details.ok, true);
});

for (const reset of ["partial step", "input", "background drain", "resume"] as const) {
  test(`remaining detached work stays ineligible for automatic turns after ${reset}`, async t => {
    const h = await fixture(t);
    let active = false;
    if (reset === "background drain") h.events.emit("pi-better-goal:register-provider", {
      id: "fixture",
      getActivity: () => ({ providerId: "fixture", items: active ? [{ id: "work", status: "running", active: true }] : [] }),
    });
    await h.update({ goal: accepted, todo: [
      { id: "verify-checkout", step: "Verify checkout", status: "blocked" },
      { id: "save-receipt", step: "Save receipt", status: "pending", dependsOn: ["verify-checkout"] },
    ] });
    const goalId = h.goal()!.goalId;
    await h.restoreLegacyTaskSwitch({ objective: "Refunds" });
    await h.emit("agent_start");
    const evidence = [{ criterion: accepted.doneWhen[0]!, result: "Receipt 7" }];
    const rejection = await h.complete(evidence);
    assert.equal(rejection.details.ok, false);
    assert.deepEqual(rejection.details.openSteps, ["Verify checkout", "Save receipt"]);
    await h.emit("agent_end", { messages: [{ role: "toolResult", toolName: "update_goal", ...rejection }] });
    await h.emit("agent_settled");
    const beforeReset = h.messages.length;
    if (reset === "partial step") await h.update({ completeDetached: { goalId, step: "Verify checkout" } });
    if (reset === "input") await h.emit("input", { source: "interactive", text: "What remains?" });
    if (reset === "resume") {
      await h.command("pause");
      assert.equal(h.goal()?.status, "paused");
      await h.command("resume");
      assert.equal(h.goal()?.status, "active");
      assert.equal(h.goal()?.goalId, goalId);
      assert.equal(h.outcome()?.objective, "Refunds");
    }
    if (reset === "background drain") {
      active = true;
      await h.emit("agent_start");
      active = false;
      await h.emit("tool_execution_start", { toolName: "ask_user_question", toolCallId: "ask" });
    }
    const before = h.messages.length;
    assert.equal(before, beforeReset + (reset === "resume" ? 1 : 0));
    for (let i = 0; i <= 10; i++) {
      if (i || reset !== "background drain") await h.emit("agent_start");
      await h.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: `Report ${i}` }] }] });
      h.setIdle(true);
      await h.emit("agent_settled");
      t.mock.timers.tick(720_000);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(h.messages.length, before, `turn ${i} supplies no cause for an automatic send`);
      h.setIdle(false);
    }
    const { continuation } = await h.getGoal();
    assert.equal(continuation.wake.sends, 0);
    assert.equal(continuation.noProgressRetries, 10);
    assert.equal(continuation.blocked, true);
    const audit = await h.complete(evidence);
    assert.equal(audit.details.ok, false);
    assert.deepEqual(audit.details.openSteps, reset === "partial step" ? ["Save receipt"] : ["Verify checkout", "Save receipt"]);
    assert.equal(h.goal()?.goalId, goalId);
    assert.equal(h.goal()?.status, "active");
    assert.equal(h.outcome()?.objective, "Refunds");
  });
}

for (const state of ["paused", "held"] as const) {
  test(`first detached audit while ${state} keeps the stop until explicit resume`, async t => {
    const h = await fixture(t);
    await h.update({ goal: accepted, todo: [{ step: "Verify checkout", status: "pending" }] });
    const goalId = h.goal()!.goalId;
    if (state === "paused") await h.command("pause");
    await h.restoreLegacyTaskSwitch({ objective: "Refunds" }, [{ step: "Verify refunds", status: "pending" }]);
    if (state === "held") {
      for (let i = 0; i <= 10; i++) {
        await h.emit("agent_start");
        await h.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "Waiting" }] }] });
        await h.emit("agent_settled");
      }
    }
    const before = h.messages.length;
    const savedPlan = (await h.getTodo()).plan;
    const audit = await h.complete([{ criterion: accepted.doneWhen[0]!, result: "Receipt 7" }]);
    assert.deepEqual(audit.details.openSteps, ["Verify checkout"]);
    await h.emit("session_start", { reason: "reload" });
    if (state === "held") {
      const { continuation } = await h.getGoal();
      assert.equal(continuation.blocked, true);
      assert.equal(continuation.noProgressRetries, 10);
    } else assert.equal(h.goal()?.status, "paused");
    assert.equal(h.messages.length, before);
    await h.command("resume");
    assert.equal(h.messages.length, before + 1);
    assert.equal(h.goal()?.goalId, goalId);
    assert.equal(h.goal()?.status, "active");
    assert.deepEqual((await h.getTodo()).plan, savedPlan);
  });
}

test("evidence cannot complete a detached Goal with a required Todo", async t => {
  const h = await fixture(t);
  await h.update({ outcome: accepted });
  const step = accepted.doneWhen[0]!;
  await h.update({ todo: [{ step, status: "pending" }] });
  await h.restoreLegacyTaskSwitch({ objective: "Refunds" }, [{ step: "Verify refunds", status: "pending" }]);
  const result = await h.complete(accepted.doneWhen.map(criterion => ({ criterion, result: "Test passed" })));
  assert.equal(result.details.ok, false);
  assert.deepEqual(result.details.missing, []);
  assert.deepEqual(result.details.openSteps, [step]);
  assert.equal(h.goal()?.status, "active");
  const goalId = h.goal()!.goalId;
  await assert.rejects(h.update({ completeDetached: { goalId, step: "Verify refunds" } }), /not open/);
  await assert.rejects(h.update({ completeDetached: { goalId: "other", step } }), /No matching/);
  await h.update({ completeDetached: { goalId, step } });
  await h.emit("session_tree");
  assert.equal((await h.complete(accepted.doneWhen.map(criterion => ({ criterion, result: "Test passed" })))).details.ok, true);
  assert.equal(h.outcome()?.objective, "Refunds");
});

test("a legacy task switch keeps the original Goal's latest acceptance criteria on the branch", async t => {
  const h = await fixture(t);
  const doneWhen = ["Checkout succeeds", "Receipt arrives"];
  // Recreate the pre-scope branch records, including the earlier accepted revision.
  await h.update({ outcome: accepted });
  const scopeIndex = h.entries.findIndex(entry => entry.customType === "pi-better-goal:scope");
  assert.ok(scopeIndex >= 0);
  h.entries.splice(scopeIndex, 1);
  await h.update({ outcome: { ...accepted, doneWhen } });
  await h.restoreLegacyTaskSwitch({ objective: "Document refunds", doneWhen: ["Guide published"] },
    [{ step: "Publish guide", status: "pending" }]);
  assert.deepEqual((await h.complete()).details.missing, doneWhen);
  assert.deepEqual((await h.complete([{ criterion: "Guide published", result: "Published the guide" }])).details.missing, doneWhen);
  assert.equal(h.goal()?.status, "active");
  const evidence = doneWhen.map((criterion, i) => ({ criterion, result: ["Checkout test passed", "Test inbox received the receipt"][i]! }));
  assert.equal((await h.complete(evidence)).details.ok, true);
  assert.equal(h.outcome()?.objective, "Document refunds");
  assert.equal(h.outcome()?.status, "active");
});
