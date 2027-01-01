import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createGoalSnapshot, goalSetEntry, goalWithStatus } from "pi-better-goal/src/goal-state.ts";
import { requestTaskContext } from "pi-better-goal/src/task-context.ts";
import { captureLaunchContext } from "pi-better-subagents/launch-context.ts";
import { launchWorkflowAssignment } from "pi-better-subagents/workflow-assignment.ts";
import extension from "../../extensions/task-context/index.js";
import { updateHarnessSetting } from "../../extensions/shared-harness-settings.ts";
import { advanceWorkflow, defineWorkflow, phase, type Definition, type DynamicInput, type WorkflowRun } from "../../extensions/task-context/dynamic-workflow.js";
import { renderDynamic, renderDynamicFrame } from "../../extensions/task-context/dynamic-workflow-view.js";
import { createPlanWidget } from "../../extensions/task-context/plan-widget.js";

const report: Definition = {
  objective: "Deliver the interview report", criteria: ["Both interviewees are represented"],
  steps: [
    { id: "one", title: "Interview buyer", stage: "Research", output: "Buyer notes" },
    { id: "two", title: "Interview seller", stage: "Research", output: "Seller notes" },
    { id: "draft", title: "Draft report", dependsOn: ["one", "two"], output: "Report" },
    { id: "review", title: "Review draft", dependsOn: ["draft"], output: "Findings or approval", review: { artifact: "draft", revision: "fix" } },
    { id: "fix", title: "Revise draft", output: "Updated report" },
    { id: "ship", title: "Deliver report", dependsOn: ["review"], output: "Delivery receipt" },
  ],
};
const action = (run: WorkflowRun, input: DynamicInput) => advanceWorkflow(run, { runId: run.id, revision: run.revision, ...input });
const submit = (run: WorkflowRun, step: string, result = step + " output") => action(run, { action: "submit", step, result });
const states = (run: WorkflowRun) => run.steps.map(s => phase(run, s));

test("two independent tasks join, then versioned review either ships directly or loops through revision", () => {
  const initial = defineWorkflow(report, []);
  assert.deepEqual(states(initial), ["ready", "ready", "waiting", "waiting", "standby", "waiting"]);
  const first = submit(initial, "two");
  assert.throws(() => submit(first, "draft"), /waiting/);
  assert.throws(() => advanceWorkflow(first, { action: "submit", runId: initial.id, revision: 1, step: "one", result: "notes" }), /changed/);
  const draft = submit(submit(first, "one"), "draft");
  const review = (run: WorkflowRun, version: number, verdict: "passed" | "changes_requested") =>
    action(run, { action: "submit", step: "review", artifactVersion: version, verdict, result: verdict === "passed" ? "Sources verified" : "Add the missing quote" });
  assert.equal(states(review(draft, 1, "passed")).at(-1), "ready");
  const changes = review(draft, 1, "changes_requested");
  assert.deepEqual(states(changes).slice(-3), ["waiting", "ready", "waiting"]);
  const revised = action(changes, { action: "submit", step: "fix", artifactVersion: 1, result: "Report with quote" });
  assert.throws(() => review(revised, 1, "passed"), /current artifact/);
  assert.throws(() => submit(revised, "ship"), /waiting/);
  const delivered = submit(review(revised, 2, "passed"), "ship");
  assert.deepEqual(delivered.history.filter(h => h.verdict).map(h => [h.version, h.verdict]), [[1, "changes_requested"], [2, "passed"]]);
  assert.throws(() => action(delivered, { action: "finish" }), /Missing objective/);
  assert.ok(action(delivered, { action: "finish", evidence: [{ criterion: report.criteria[0]!, result: "Report contains both attributed interviews" }] }).evidence);
  for (const width of [18, 100]) {
    const lines = renderDynamic(first, width, { fg: (_, s) => s }, false, {});
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    const all = lines.join(" ");
    assert.match(all, /Research/);
    assert.match(all, /↺|┬/);
    assert.match(all, /○1/);
    assert.match(all, /✓1/);
    const expanded = renderDynamic(first, width, { fg: (_, s) => s }, true, {});
    assert.match(lines.join("\n"), /… 1 more/);
    assert.doesNotMatch(expanded.join("\n"), /… 1 more/);
    for (const step of report.steps) assert.ok(expanded.some(line => line.includes(step.title)));
    assert.doesNotMatch(all, /\b(?:ready|waiting|standby|complete|working)\b/);
  }
  assert.throws(() => defineWorkflow({ ...report, steps: report.steps.map(s => s.id === "fix" ? { ...s, dependsOn: ["ship"] } : s) }, []), /revision step/);
});

test("a sequential run uses the full list width throughout execution", () => {
  const initial = defineWorkflow({ ...report, steps: [
    { id: "audit", title: "Audit issue acceptance criteria", output: "Findings" },
    { id: "save", title: "Save and verify criteria", dependsOn: ["audit"], output: "Receipt" },
  ] }, []);
  const audited = submit(initial, "audit");
  for (const run of [initial, audited, submit(audited, "save")]) {
    for (const width of [34, 36, 100]) {
      const frame = renderDynamicFrame(run, width, { fg: (_, text) => text }, false, {});
      const body = frame.lines.slice(-2);
      assert.ok(body[0]!.endsWith(run.steps[0]!.title));
      assert.ok(body[1]!.endsWith(run.steps[1]!.title));
      const y = frame.lines.length - 1;
      assert.equal(frame.stepAt(width - 1, y), "save");
      assert.equal(frame.resizeAt(Math.floor(width / 2), y), undefined);
    }
  }
});

test("parallel steps keep distinct short labels at their join as each step finishes", () => {
  const initial = defineWorkflow({ ...report, steps: [
    { id: "code", title: "Review the code for correctness", diagramLabel: "Code review", output: "Findings" },
    { id: "ux", title: "Review the interface for usability", diagramLabel: "UX review", output: "Findings" },
    { id: "publish", title: "Publish the review findings", dependsOn: ["code", "ux"], output: "Report" },
  ] }, []);
  const reviewed = submit(initial, "code");
  for (const run of [initial, reviewed, submit(reviewed, "ux")]) {
    const lines = renderDynamic(run, 150, { fg: (_, text) => text }, true, {});
    const columns = lines.filter(line => line.includes(" │ ")).map(line => line.split(" │ "));
    assert.deepEqual(columns.map(([list]) => list!.trimEnd().slice(2)), run.steps.map(step => step.title));
    assert.match(columns.map(([, graph]) => graph).join("\n"), /Code review \+ UX review → [·○] publish/);
  }
});

test("independent stages retain their individual edges at a join", () => {
  const steps = report.steps.slice(0, 3).map(s => ({ ...s, stage: undefined }));
  const run = defineWorkflow({ ...report, steps }, []);
  const graph = renderDynamic(run, 140, { fg: (_, text) => text }, false, {}).join("\n");
  assert.match(graph, /○ Interview buyer/);
  assert.match(graph, /○ Interview seller/);
  assert.match(graph, /Interview buyer \+ Interview seller → · Draft report/);
});

test("a task click selects its diagram node in terminal cells without folding the list", () => {
  const run = defineWorkflow({ ...report, steps: report.steps.map(s => s.id === "draft" ? { ...s, title: "整理访谈记录", stage: "Draft" } : s) }, []);
  const theme = { fg: (_: string, text: string) => text, underline: (text: string) => "\x1b[4m" + text + "\x1b[24m" };
  let selected: string | undefined;
  let frame: ReturnType<typeof renderDynamicFrame>;
  const widget = createPlanWidget(width => {
    frame = renderDynamicFrame(run, width, theme, false, {}, selected);
    return frame.lines;
  }, () => false, () => false, () => assert.fail("a task click toggled disclosure"), (x, y) => {
    const id = frame.stepAt(x, y);
    return id ? () => { selected = id; } : undefined;
  });
  for (const width of [18, 35, 36, 61, 110, 161]) {
    const lines = widget.render(width);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    const y = lines.findIndex(line => line.includes("整理"));
    assert.ok(y > 0, lines.join("\n"));
    const click = { type: "click", button: "left", x: 2, y, width };
    if (width >= 36) {
      const leftWidth = Math.floor((width - 3) / 2);
      const divider = lines[y]!.indexOf(" │ ");
      assert.ok(divider >= 0);
      assert.equal(visibleWidth(lines[y]!.slice(0, divider)), leftWidth);
      click.x = leftWidth - 1;
      assert.equal(widget.handleMouse({ ...click, x: leftWidth }), undefined);
      assert.equal(widget.handleMouse({ ...click, x: width - 1 }), undefined);
    }
    assert.deepEqual(widget.handleMouse({ ...click, type: "press" }), { handled: true, render: false });
    assert.equal(selected, undefined);
    assert.deepEqual(widget.handleMouse(click), { handled: true, render: true });
    assert.equal(selected, "draft");
    const highlighted = widget.render(width).join("\n");
    assert.match(highlighted, /\x1b\[4m· Draft\x1b\[24m/);
    assert.match(highlighted, /draft · /);
    if (width >= 36) assert.match(highlighted, /Required: Report/);
    selected = undefined;
    widget.invalidate();
    assert.equal(widget.handleMouse(click), undefined);
  }
});

test("dragging the divider previews the split and saves it once on release", () => {
  const run = defineWorkflow(report, []);
  const saved: number[] = [];
  let frame!: ReturnType<typeof renderDynamicFrame>;
  const widget = createPlanWidget((width, _, preview) => {
    frame = renderDynamicFrame(run, width, { fg: (_color, text) => text }, false, {}, undefined, preview ?? saved.at(-1));
    return frame.lines;
  }, () => true, () => false, () => assert.fail("divider toggled the list"), undefined, {
    resizeAt: (x, y) => frame.resizeAt(x, y), save: share => saved.push(share),
  });
  const dividerX = (row: string) => visibleWidth(row.slice(0, row.indexOf(" │ "))) + 1;
  const width = 100;
  const rows = widget.render(width);
  const y = rows.findIndex(line => line.includes(" │ "));
  const x = dividerX(rows[y]!);
  const mouse = (type: string, at: number) => widget.handleMouse({ type, x: at, y, width, button: "left" });
  mouse("press", x);
  mouse("release", x);
  mouse("click", x);
  assert.deepEqual(saved, []);

  assert.equal(mouse("press", x)?.capture, true);
  for (const [at, expected] of [[-50, 13], [200, 86], [38, 38]] as const) {
    mouse("drag", at);
    assert.equal(dividerX(widget.render(width)[y]!), expected);
    assert.deepEqual(saved, []);
  }
  mouse("release", 38);
  assert.deepEqual(saved, [37 / 97]);
  assert.equal(dividerX(widget.render(width)[y]!), 38);
  assert.equal(frame.resizeAt(38, 0), undefined);
  assert.equal(widget.render(35).some(line => line.includes(" │ ")), false);
  assert.equal(frame.resizeAt(12, y), undefined);
});

async function harness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "dynamic-workflow-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved; rmSync(dir, { recursive: true, force: true }); });
  const entries: any[] = [];
  const hooks = new Map<string, any>(), tools = new Map<string, any>(), commands = new Map<string, any>(), settings = new Map<string, any>();
  const events = new EventEmitter();
  events.on("harness-settings:register", c => settings.set(c.id, c));
  const messages: any[] = [];
  const notices: Array<{ text: string; level: string }> = [];
  let active: string[] = [];
  const pi: any = { events, getActiveTools: () => active, setActiveTools: (a: string[]) => { active = a; },
    registerCommand: (n: string, c: any) => commands.set(n, c), registerTool: (c: any) => tools.set(c.name, c),
    on: (n: string, h: any) => hooks.set(n, h), sendMessage: (m: any) => messages.push(m), sendUserMessage: (m: any) => messages.push(m),
    appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }) };
  const ctx: any = { cwd: dir, hasUI: false, ui: { notify: (text: string, level: string) => notices.push({ text, level }) },
    sessionManager: { getBranch: () => entries, getSessionId: () => "test" } };
  extension(pi);
  await hooks.get("session_start")({}, ctx);
  t.after(() => hooks.get("session_shutdown")({}, ctx));
  const call = (n: string, input: any) => tools.get(n).execute("call", input, undefined, undefined, ctx);
  const start = (instructions = "") => commands.get("harness-settings").handler(`dynamic-workflow ${instructions}`.trim(), ctx);
  const setGoal = (goal: ReturnType<typeof createGoalSnapshot>) => pi.appendEntry("pi-better-goal", goalSetEntry(goal, "command"));
  const run = async (input: DynamicInput) => (await call("dynamic_workflow", input)).details.run as WorkflowRun;
  return { pi, ctx, hooks, entries, messages, notices, settings, active: () => active, start, setGoal, run, call, todo: async () => (await call("get_todo", {})).details.plan as WorkflowRun };
}
test("one-off activation, branch restore, dedicated owner and automatic modes share the command", async t => {
  const h = await harness(t);
  const control = h.settings.get("dynamic-workflow");
  assert.equal(control.get(), "off");
  assert.deepEqual(control.values, ["off", "on"]);
  assert.match(control.label, /\(Beta\)/);
  await assert.rejects(h.run({ action: "define", definition: report }), /off/);
  updateHarnessSetting("dynamicWorkflow", () => "adaptive");
  await h.hooks.get("session_start")({}, h.ctx);
  assert.equal(control.get(), "on");
  for (const mode of ["off", "on"]) {
    control.change(mode);
    const fork = h.entries.length;
    if (mode !== "off") {
      const options = { sections: {} as Record<string, string> };
      h.hooks.get("before_agent_start")({ systemPrompt: "", systemPromptOptions: options }, h.ctx);
      assert.match(options.sections.dynamic_workflow!, /single-action/);
      assert.equal((await h.run({ action: "define", definition: report })).objective, report.objective);
      h.entries.length = fork;
      await h.hooks.get("session_tree")({}, h.ctx);
    }
    await h.start();
    assert.equal(control.get(), mode);
    const accepted = await h.run({ action: "define", definition: report });
    await h.run({ action: "submit", step: "one", result: "Saved interview", runId: accepted.id, revision: 1 });
    await h.hooks.get("session_start")({}, h.ctx);
    const restored = await h.todo();
    assert.equal(restored.history[0]!.result, "Saved interview");
    assert.equal(states(restored)[0], "complete");
    h.entries.length = fork;
    await h.hooks.get("session_tree")({}, h.ctx);
    if (mode === "off") assert.ok(!h.active().includes("dynamic_workflow"));
  }
  h.pi.appendEntry("pi-better-workflow", { version: 1, kind: "set", owner: { name: "resolve-issues", planOwner: "workflow" } });
  const count = h.messages.length;
  await h.start();
  assert.equal(h.messages.length, count);
  await assert.rejects(h.run({ action: "define", definition: report }), /resolve-issues/);
});

test("the command scopes instructions to the current Goal and continues its bound run", async t => {
  const h = await harness(t);
  const goal = createGoalSnapshot(report.objective);
  h.setGoal(goal);
  await h.start("Do the interviews in parallel");
  assert.ok(h.messages.at(-1).includes(goal.objective));
  assert.match(h.messages.at(-1), /Do the interviews in parallel/);
  assert.doesNotMatch(h.messages.at(-1), /\/goal <objective>/);
  const options = { sections: {} as Record<string, string> };
  const result = h.hooks.get("before_agent_start")({ systemPrompt: "Base", systemPromptOptions: options }, h.ctx);
  assert.match(options.sections.dynamic_workflow!, /\/goal <objective>/);
  assert.equal(result?.systemPrompt, undefined);

  const accepted = await h.run({ action: "define", definition: report });
  assert.equal(accepted.goalId, goal.goalId);
  const before = h.entries.length;
  await h.start();
  assert.match(h.messages.at(-1), /Continue the current dynamic workflow/);
  assert.equal(h.entries.length, before);
});

test("paused and budget-limited Goals block planning and command continuation", async t => {
  const h = await harness(t);
  h.settings.get("dynamic-workflow").change("on");
  const goal = createGoalSnapshot(report.objective);
  for (const [status, warning] of [["paused", /\/goal resume/], ["budgetLimited", /token budget/]] as const) {
    h.setGoal(goalWithStatus(goal, status));
    const before = h.entries.length;
    await h.start();
    assert.equal(h.entries.length, before);
    assert.equal(h.messages.length, 0);
    assert.equal(h.notices.at(-1)?.level, "warning");
    assert.match(h.notices.at(-1)!.text, warning);
    await assert.rejects(h.run({ action: "define", definition: report }), warning);
    await assert.rejects(h.run({ action: "define", definition: { ...report, goalId: goal.goalId } }), warning);
    assert.equal(h.entries.length, before);
  }

  h.setGoal(goal);
  const accepted = await h.run({ action: "define", definition: report });
  for (const status of ["paused", "budgetLimited"] as const) {
    h.setGoal(goalWithStatus(goal, status));
    const before = h.entries.length;
    await h.start();
    assert.equal(h.entries.length, before);
    assert.equal(h.messages.length, 0);
    assert.equal((await h.todo()).id, accepted.id);
  }
});

test("an active Goal rejects unrelated definitions and wrong IDs without changing the branch", async t => {
  const h = await harness(t);
  h.settings.get("dynamic-workflow").change("on");
  const goal = createGoalSnapshot("Repair checkout");
  h.setGoal(goal);
  const before = h.entries.length;
  await assert.rejects(h.run({ action: "define", definition: report }), /\/goal <objective>/);
  await assert.rejects(h.run({ action: "define", definition: { ...report, goalId: goal.goalId } }), /\/goal <objective>/);
  await assert.rejects(h.run({ action: "define", definition: { ...report, objective: goal.objective, goalId: "other" } }), /\/goal <objective>/);
  assert.equal(h.entries.length, before);
  assert.equal(await h.todo(), null);
  const accepted = await h.run({ action: "define", definition: { ...report, objective: goal.objective, goalId: goal.goalId } });
  assert.equal(accepted.goalId, goal.goalId);
  assert.equal(accepted.objective, goal.objective);
});

test("a workflow uses the saved refinement of its bound Goal", async t => {
  const h = await harness(t);
  const goal = createGoalSnapshot("Deliver the findings");
  h.setGoal(goal);
  requestTaskContext(h.pi, "start", goal);
  await h.call("update_todo", { goal: { objective: report.objective } });
  await h.start();
  assert.ok(h.messages.at(-1).includes(report.objective));
  const accepted = await h.run({ action: "define", definition: report });
  assert.equal(accepted.goalId, goal.goalId);
});

test("the command does not continue a previous task's workflow under a new active Goal", async t => {
  const h = await harness(t);
  const initial = createGoalSnapshot(report.objective);
  for (const bound of [false, true]) {
    h.entries.length = 0;
    h.messages.length = 0;
    if (bound) h.setGoal(initial);
    await h.start();
    const accepted = await h.run({ action: "define", definition: report });
    h.setGoal(createGoalSnapshot("Prepare lunch"));
    const before = h.entries.length;
    await h.start();
    assert.equal(h.messages.length, 1);
    assert.equal(h.entries.length, before);
    assert.match(h.notices.at(-1)!.text, /\/goal/);
    assert.equal((await h.todo()).id, accepted.id);
  }
});

test("catalog assignments use ordinary launch, record failures, and require verified output from the same run", async t => {
  const h = await harness(t);
  await h.start();
  const def = { ...report, steps: report.steps.map(s => s.id === "draft" ? { ...s, catalog: "role.writer" } : s) };
  const accepted = await h.run({ action: "define", definition: def });
  let launches = 0;
  const args = { workflow: { runId: accepted.id, step: "draft" }, role: "writer", prompt: "Compile interviews" };
  const spawn = (fails = false) => launchWorkflowAssignment(h.pi, captureLaunchContext(h.ctx), "spawn-" + launches, args, async p => {
    launches++;
    assert.equal(p.role, "writer");
    assert.equal("skills" in p, false);
    assert.equal("workflow" in p, false);
    assert.match(p.prompt, /buyer notes/);
    if (fails) throw new Error("Launch denied");
    return { details: { launched: true, runId: "worker-" + launches }, content: [] };
  });
  await assert.rejects(spawn(), /waiting/);
  assert.equal(launches, 0);
  const advance = async (input: DynamicInput) => {
    const curr = await h.todo();
    return h.run({ runId: curr.id, revision: curr.revision, ...input });
  };
  await advance({ action: "submit", step: "one", result: "buyer notes" });
  await advance({ action: "submit", step: "two", result: "seller notes" });
  assert.equal(states(await h.todo())[2], "failed");
  h.entries.push({ type: "message", message: { role: "toolResult", toolName: "agents_catalog",
    details: { view: { id: "role.writer", found: true, definitionValid: true, catalogLaunchable: true, skills: { effective: { mode: "explicit", paths: ["/skills/writing"] } } } } } });
  await advance({ action: "retry", step: "draft" });
  assert.deepEqual((await h.todo()).catalogChoices[0]!.skills, ["/skills/writing"]);
  const manual = (r: any) => { r.mode = "manual"; };
  h.pi.events.on("pi-better-subagents:delegation-mode-request", manual);
  await assert.rejects(spawn(), /manual/);
  h.pi.events.off("pi-better-subagents:delegation-mode-request", manual);
  await advance({ action: "retry", step: "draft" });
  await assert.rejects(spawn(true), /Launch denied/);
  assert.equal((await h.todo()).workers.draft!.error, "Launch denied");
  await advance({ action: "retry", step: "draft" });
  await spawn();
  await assert.rejects(spawn(), /working/);
  const observe = (id: string, state: string, verified: boolean, hasFinalAnswer = true) => h.hooks.get("tool_result")({
    toolName: "subagent_result", input: { id }, details: { hasFinalAnswer, assignment: { attemptId: id, state, verified, reason: state } }, content: [{ type: "text", text: "Full report" }],
  }, h.ctx);
  observe("worker-2", "failed", true);
  assert.equal(states(await h.todo())[2], "failed");
  await advance({ action: "retry", step: "draft" });
  await spawn();
  observe("foreign", "completed", true);
  observe("worker-3", "completed", false);
  await assert.rejects(advance({ action: "submit", step: "draft", result: "Report" }), /successful/);
  observe("worker-3", "completed", true, false);
  assert.match((await h.todo()).workers.draft!.error!, /without returning/);
  await advance({ action: "retry", step: "draft" });
  await spawn();
  observe("worker-4", "completed", true);
  const done = await advance({ action: "submit", step: "draft", result: "Report" });
  assert.equal(done.history.at(-1)?.worker?.result, "Full report");
  assert.equal(states(done)[3], "ready");
});

test("workflow-only acceptance reaches admitted implement, review and revision workers after restore and retry", async t => {
  const h = await harness(t);
  await h.start();
  const redirect = "Opening a protected page with an expired session redirects to sign-in.";
  const notes = "Release notes describe the session change.";
  h.entries.push({ type: "message", message: { role: "toolResult", toolName: "agents_catalog",
    details: { view: { id: "role.worker", found: true, definitionValid: true, catalogLaunchable: true } } } });
  const steps = [
    { id: "draft", title: "Update session handling", output: "Candidate behavior" },
    { id: "notes", title: "Write release notes", output: "Release note" },
    { id: "review", title: "Review session behavior", output: "Observation", dependsOn: ["draft"], review: { artifact: "draft", revision: "fix" } },
    { id: "fix", title: "Revise session handling", output: "Revised behavior" },
  ];
  const run = await h.run({ action: "define", definition: { objective: "Ship session changes", criteria: [redirect, notes],
    steps: steps.map(s => ({ ...s, catalog: "role.worker" })) } });
  const advance = async (input: DynamicInput) => h.run({ runId: run.id, revision: (await h.todo()).revision, ...input });
  let attempt = 0;
  async function dispatch(step: string, caller: string, worker: (prompt: string) => string) {
    const id = "attempt-" + ++attempt;
    let result = "";
    await launchWorkflowAssignment(h.pi, captureLaunchContext(h.ctx), id,
      { role: "worker", prompt: caller, workflow: { runId: run.id, step } }, async input => {
        result = worker(input.prompt);
        return { details: { launched: true, runId: id }, content: [] };
      });
    h.hooks.get("tool_result")({ toolName: "subagent_result", input: { id },
      details: { hasFinalAnswer: true, assignment: { attemptId: id, state: "completed", verified: true } },
      content: [{ type: "text", text: result }] }, h.ctx);
    return result;
  }
  const draft = await dispatch("draft", "Implement the candidate.", prompt => {
    assert.ok(prompt.includes(redirect));
    return "Candidate shows an expired-session error.";
  });
  await advance({ action: "submit", step: "draft", result: draft });
  await dispatch("notes", notes, prompt => {
    assert.equal(prompt.split(notes).length, 2);
    assert.match(prompt, /Required output: Release note\n/);
    assert.ok(!prompt.includes(draft));
    return "Release note written.";
  });
  const review = (prompt: string) => {
    if (!prompt.includes(redirect)) return "Missing review source.";
    return prompt.includes("fix: Redirected to sign-in.") ? "Redirect observed." : "Redirect missing in candidate.";
  };
  const first = await dispatch("review", "Inspect the candidate.", review);
  assert.equal(first, "Redirect missing in candidate.");
  await advance({ action: "submit", step: "review", verdict: "changes_requested", artifactVersion: 1, result: first });
  await assert.rejects(dispatch("fix", "Revise.", () => { throw new Error("Launch interrupted"); }), /Launch interrupted/);
  await h.hooks.get("session_start")({}, h.ctx);
  await advance({ action: "retry", step: "fix" });
  const fix = await dispatch("fix", "Revise.", prompt => {
    assert.ok(prompt.includes(redirect) && prompt.includes(first));
    return "Redirected to sign-in.";
  });
  await advance({ action: "submit", step: "fix", artifactVersion: 1, result: fix });
  const second = await dispatch("review", "Inspect the revision.", review);
  assert.equal(second, "Redirect observed.");
  const done = await advance({ action: "submit", step: "review", verdict: "passed", artifactVersion: 2, result: second });
  assert.equal(done.history.at(-1)?.worker?.result, second);
});

test("Goal audit restores its bound run, requires objective evidence, and ignores standalone runs", async t => {
  const h = await harness(t);
  const goal = createGoalSnapshot("Deliver notes", null);
  h.setGoal(goal);
  const audit = () => requestTaskContext(h.pi, "audit", goal);
  await h.start();
  const def = { objective: goal.objective, criteria: ["Readable"], steps: [{ id: "notes", title: "Write notes", output: "notes.md" }] };
  const run = await h.run({ action: "define", definition: def });
  assert.equal(run.goalId, goal.goalId);
  assert.match(audit().openSteps!.join(" "), /Write notes/);
  const done = await h.run({ action: "submit", runId: run.id, revision: 1, step: "notes", result: "notes.md" });
  assert.match(audit().openSteps!.join(" "), /evidence/);
  await h.run({ action: "finish", runId: run.id, revision: done.revision, evidence: [{ criterion: "Readable", result: "Opened notes.md" }] });
  await h.hooks.get("session_start")({}, h.ctx);
  assert.deepEqual(audit().openSteps, []);
  assert.deepEqual(audit().doneWhen, ["Readable"]);
  await h.start();
  const before = h.entries.length;
  await assert.rejects(h.run({ action: "define", definition: { ...def, objective: "Prepare lunch" } }), /\/goal <objective>/);
  assert.equal(h.entries.length, before);
  h.setGoal(goalWithStatus(goal, "complete"));
  await h.start();
  const standalone = await h.run({ action: "define", definition: { ...def, objective: "Prepare lunch" } });
  assert.equal(standalone.goalId, undefined);
  assert.deepEqual(audit().openSteps, []);
});
