import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

import extension, { loadGoalExtension, toolContext } from "./extension-fixture.js";
import { continuationStateEntry, createContinuationState, currentContinuationState, currentGoalSnapshot, goalSetEntry, goalWithStatus } from "../src/goal-state.js";
import { currentWorkflowOwner } from "../src/workflow.js";
import { GOAL_DECISION_ENTRY, replayGoalDecision, type GoalDecision } from "../src/decision.js";
import { GOAL_DISPATCH_ENTRY, type DispatchReceipt } from "../src/dispatch-receipt.js";
import { completionGate, pauseGate, runScheduler, schedulerWaitUntil, waitUntil, workflowWake } from "../src/workflow-gates.js";

/** Stands in for resolve-issues' next-actions.mjs: prints the run's stub.json stdout and exits with its status. */
const STUB_SCHEDULER = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const run = process.argv[process.argv.indexOf("--run") + 1];
for (const flag of ["--slots", "--peek", "--json"]) if (!process.argv.includes(flag)) { process.stderr.write("missing " + flag); process.exit(2); }
const { exit, stdout, stderr } = JSON.parse(readFileSync(run + "/stub.json", "utf8"));
if (stderr) process.stderr.write(stderr);
if (stdout !== undefined) process.stdout.write(typeof stdout === "string" ? stdout : JSON.stringify(stdout));
process.exit(exit);
`;

interface Due { action: string; unit: string | null; detail: string; wakeAt?: string; settlement?: unknown[] }
type Unit = Record<string, unknown>;

const timersMocked = new WeakSet<TestContext>();

function setup(t: TestContext, skill = "rush-issues", install = extension) {
  if (!timersMocked.has(t)) {
    timersMocked.add(t);
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  }
  const dir = mkdtempSync(join(tmpdir(), "pi-goal-gates-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skillDir = join(dir, "skills", skill);
  mkdirSync(join(skillDir, "scripts"), { recursive: true });
  const skillPath = join(skillDir, "SKILL.md");
  writeFileSync(skillPath, `---\nname: ${skill}\nmetadata:\n  workflow-role: coordinator\n---\n# ${skill}\nCoordinate.\n`);
  writeFileSync(join(skillDir, "scripts", "next-actions.mjs"), STUB_SCHEDULER);
  chmodSync(join(skillDir, "scripts", "next-actions.mjs"), 0o755);
  const runDir = join(dir, ".resolve-issues", "rush", "run-1");
  mkdirSync(runDir, { recursive: true });
  const planPath = join(runDir, "task-plan.json");

  const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
  const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> | void }>();
  const tools = new Map<string, ToolDefinition>();
  const userMessages: string[] = [];
  const notices: string[] = [];
  const ctx = {
    cwd: dir, hasUI: false, isIdle: () => true,
    sessionManager: { getBranch: () => entries, getSessionId: () => "gates-session" },
    ui: { notify: (text: string) => notices.push(text), setStatus() {}, setWidget() {} },
  } as unknown as ExtensionContext;
  const pi = {
    events: new EventEmitter(),
    appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
    getCommands: () => [{ name: `skill:${skill}`, source: "skill", sourceInfo: { path: skillPath } }],
    sendMessage() {},
    sendUserMessage(content: string) { userMessages.push(content); pi.events.emit("test:sent", content); },
    registerCommand(name: string, command: { handler(args: string, ctx: ExtensionContext): Promise<void> | void }) { commands.set(name, command); },
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
    on(event: string, handler: (event: any, ctx: ExtensionContext) => any) { handlers.set(event, handler); },
  } as unknown as ExtensionAPI;
  install(pi);
  t.after(async () => { await handlers.get("session_shutdown")?.({}, ctx); });

  const scheduler = (due: Due[], exit = due.length > 0 ? 1 : 0) =>
    writeFileSync(join(runDir, "stub.json"), JSON.stringify({ exit, stdout: { due, waiting: [], mode: "full" } }));
  const plan = (units: Unit[]) => writeFileSync(planPath, JSON.stringify({ units }));
  const bindPlan = () => entries.push({ type: "custom", customType: "pi-better-workflow-plan", data: { version: 1, kind: "set", owner: skill, path: planPath, runId: "run-1" } });
  const run = (name: string, params: object = {}) => tools.get(name)!.execute(name, params, undefined, undefined, toolContext(ctx));
  const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content.map((block) => block.text ?? "").join("\n");
  const startGoal = async () => {
    await handlers.get("session_start")?.({ reason: "startup" }, ctx);
    await commands.get("goal")?.handler(`/skill:${skill} #1`, ctx);
    bindPlan();
  };
  const accept = (prompt = userMessages.at(-1)) => handlers.get("before_agent_start")?.({ prompt }, ctx);
  const start = async (prompt = userMessages.at(-1)) => {
    await handlers.get("agent_start")?.({}, ctx);
    await handlers.get("message_start")?.({ message: { role: "user", content: prompt } }, ctx);
  };
  return { pi, ctx, entries, handlers, commands, userMessages, notices, scheduler, plan, bindPlan, startGoal, accept, start, run, text, runDir, skillDir, events: pi.events };
}

function setupRealScheduler(t: TestContext) {
  const h = setup(t);
  cpSync(new URL("./fixtures/resolve-issues/scripts/", import.meta.url), join(h.skillDir, "scripts"), { recursive: true });
  cpSync(new URL("./fixtures/engineering-runtime/", import.meta.url), join(h.skillDir, "..", "engineering-runtime"), { recursive: true });
  const bin = join(h.ctx.cwd, "bin");
  mkdirSync(bin);
  const responsePath = join(bin, "response.json");
  const callsPath = join(bin, "calls.jsonl");
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const response = JSON.parse(readFileSync(${JSON.stringify(responsePath)}, "utf8"));
process.stdout.write(JSON.stringify(response.followupError && process.argv.includes("after=next")
  ? { errors: [{ message: "follow-up unavailable" }] } : response));
`);
  chmodSync(join(bin, "gh"), 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${process.platform === "win32" ? ";" : ":"}${previousPath ?? ""}`;
  t.after(() => { process.env.PATH = previousPath; });
  const rawIssue = (number: number, state: string, children: object[] = []) => ({
    number, state, title: `Issue ${number}`, repository: { nameWithOwner: "fixture/repo" },
    labels: { totalCount: 0, nodes: [] }, blockedBy: { totalCount: 0, nodes: [] },
    subIssues: { totalCount: children.length, nodes: children, pageInfo: { hasNextPage: false } },
  });
  const tree = (open = false, extra = false) => writeFileSync(responsePath, JSON.stringify({ data: {
    repository: { issue: rawIssue(1, open || extra ? "OPEN" : "CLOSED", [
      rawIssue(2, open ? "OPEN" : "CLOSED"), ...(extra ? [rawIssue(3, "OPEN")] : []),
    ]) },
  } }));
  const plan = (units: Unit[]) => writeFileSync(join(h.runDir, "task-plan.json"), JSON.stringify({
    skill: "rush-issues", spec: "fixture/repo#1", units,
  }));
  const script = join(h.skillDir, "scripts", "next-actions.mjs");
  const cli = (...args: string[]) => JSON.parse(execFileSync("node", [script, "--run", h.runDir, "--slots", "1", "--peek", "--json", ...args], { encoding: "utf8" }));
  const calls = () => existsSync(callsPath) ? readFileSync(callsPath, "utf8").trim().split("\n").length : 0;
  const failFetch = () => writeFileSync(responsePath, JSON.stringify({ errors: [{ message: "API rate limit exceeded" }] }));
  const partialFetch = () => {
    const response = { data: { repository: { issue: rawIssue(1, "CLOSED") } }, followupError: true };
    const root = response.data.repository.issue;
    Object.assign(root.subIssues.pageInfo, { hasNextPage: true, endCursor: "next" });
    // The real tree fetcher's follow-up fails, yielding a partial tree with errors.
    writeFileSync(responsePath, JSON.stringify(response));
  };
  return { ...h, plan, tree, cli, calls, failFetch, partialFetch, script };
}

function runFiles(runDir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string, prefix = "") => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const key = `${prefix}${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), `${key}/`);
      else files[key] = readFileSync(join(dir, entry.name), "utf8");
    }
  };
  walk(runDir);
  return files;
}

const FINISH: Due = { action: "finish", unit: null, detail: "every unit is delivered: write the handoff" };

test("/goal clear during release_workflow cannot resurrect a rush-issues Goal", async (t) => {
  const h = setup(t);
  await h.startGoal();
  h.scheduler([]);
  const release = h.run("release_workflow");
  await h.commands.get("goal")!.handler("clear", h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx), null);
  const result = await release;
  assert.equal(currentGoalSnapshot(h.ctx), null);
  assert.equal(currentWorkflowOwner(h.entries), null);
  assert.equal((result.details as { released: boolean }).released, false);
});

test("real scheduler: live settlement snapshots review and result records without copying review checkouts", async (t) => {
  const h = setupRealScheduler(t);
  await h.startGoal();
  h.plan([{ id: "2", status: "succeeded" }]);
  h.tree();
  const checkout = join(h.runDir, "reviews", "checkout");
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(checkout, "file.txt"), "checkout content");
  writeFileSync(join(h.runDir, "reviews", "2-r1.json"), "{}");
  mkdirSync(join(h.runDir, "results"));
  writeFileSync(join(h.runDir, "results", "2-worker.json"), "{}");
  const scheduler = readFileSync(h.script, "utf8");
  writeFileSync(h.script, scheduler.replace(/^#!.*\n/, `$&import { existsSync as liveExists } from "node:fs";
import { join as liveJoin } from "node:path";
if (process.argv.includes("--sync")) {
  const snapshot = process.argv[process.argv.indexOf("--run") + 1];
  if (liveExists(liveJoin(snapshot, "reviews", "checkout"))) throw new Error("copied an unrelated review checkout");
  if (!liveExists(liveJoin(snapshot, "reviews", "2-r1.json"))) throw new Error("missing review record");
  if (!liveExists(liveJoin(snapshot, "results", "2-worker.json"))) throw new Error("missing worker result");
}
`));

  const result = await h.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "complete", h.text(result));
  assert.equal(existsSync(join(h.runDir, "issue-tree.json")), false);
});

for (const tool of ["update_goal", "release_workflow"]) {
  test(`real scheduler: ${tool} closes a settled GitHub run after live finish without writing run inputs`, async (t) => {
    const h = setupRealScheduler(t);
    await h.startGoal();
    h.plan([{ id: "2", status: "succeeded" }]);
    h.tree();
    assert.deepEqual(h.cli("--sync").due.map((a: Due) => a.action), ["finish"]);
    assert.deepEqual(h.cli().due.map((a: Due) => a.action), ["sync"], "a prior live finish is not live evidence in a later call");
    const before = runFiles(h.runDir);
    const result = await h.run(tool, tool === "update_goal" ? { status: "complete" } : {});
    assert.equal(currentGoalSnapshot(h.ctx)?.status, tool === "update_goal" ? "complete" : "paused", h.text(result));
    assert.equal(currentWorkflowOwner(h.entries), null);
    assert.doesNotMatch(h.text(result), /Warning:/, "success comes from finish, not the fail-open fallback");
    assert.equal(h.calls(), 2, "one initial CLI fetch and one gate fetch");
    assert.deepEqual(runFiles(h.runDir), before, "live gate leaves task plan, tree, and scheduler bookkeeping unchanged");
  });
}


for (const tool of ["update_goal", "release_workflow"]) {
  for (const scenario of ["cached fallback", "partial live tree", "new issue", "missing tree"] as const) {
    test(`real scheduler: ${tool} refuses ${scenario} without a fail-open warning`, async (t) => {
      const h = setupRealScheduler(t);
      await h.startGoal();
      h.plan([{ id: "2", status: "succeeded" }]);
      h.tree();
      if (scenario !== "missing tree") h.cli("--sync");
      if (scenario === "new issue") h.tree(false, true);
      else if (scenario === "partial live tree") h.partialFetch();
      else h.failFetch();
      const before = runFiles(h.runDir);
      const result = await h.run(tool, tool === "update_goal" ? { status: "complete" } : {});
      assert.equal(currentGoalSnapshot(h.ctx)?.status, "active", h.text(result));
      assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
      assert.match(h.text(result), scenario === "new issue" ? /add-unit.*3/s : /sync.*issue tree/s);
      assert.doesNotMatch(h.text(result), /Warning:/);
      assert.equal(h.calls(), scenario === "missing tree" ? 1 : scenario === "partial live tree" ? 3 : 2);
      assert.deepEqual(runFiles(h.runDir), before);
    });
  }
}

test("real scheduler: a malformed task plan refuses completion instead of allowing it", async (t) => {
  const h = setupRealScheduler(t);
  await h.startGoal();
  h.plan([{ id: "2", status: "succeeded" }]);
  h.tree();
  h.cli("--sync");
  writeFileSync(join(h.runDir, "task-plan.json"), "{ not json");
  const before = runFiles(h.runDir);
  const result = await h.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  assert.match(h.text(result), /could not be checked \(the scheduler failed \(next-actions: cannot read /);
  assert.doesNotMatch(h.text(result), /Warning:/);
  assert.equal(h.calls(), 1, "the malformed plan never reaches a live fetch");
  assert.deepEqual(runFiles(h.runDir), before, "a refused completion leaves the run files alone");
});

for (const scenario of ["deleted", "unreadable"] as const)
test(`real scheduler: a ${scenario} bound plan refuses completion`, async (t) => {
  const h = setupRealScheduler(t);
  await h.startGoal();
  h.plan([{ id: "2", status: "succeeded" }]);
  h.tree();
  h.cli("--sync");
  const path = join(h.runDir, "task-plan.json");
  rmSync(path);
  if (scenario === "unreadable") mkdirSync(path); // A directory cannot be read as plan JSON on supported hosts.
  const result = await h.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  assert.match(h.text(result), /Goal not marked complete/);
  assert.doesNotMatch(h.text(result), /Warning:/);
  assert.equal(h.calls(), 1, "an unavailable plan must not reach a live fetch");
});

test("resolve-issues retains its Goal and owner when completion cannot be verified", async (t) => {
  const h = setup(t, "resolve-issues");
  await h.handlers.get("session_start")?.({ reason: "startup" }, h.ctx);
  await h.commands.get("goal")?.handler("/skill:resolve-issues #1", h.ctx);
  const unbound = await h.run("update_goal", { status: "complete" });
  assert.match(h.text(unbound), /no task plan is bound/);
  h.bindPlan();
  writeFileSync(join(h.runDir, "stub.json"), JSON.stringify({ exit: 2, stderr: "cannot read plan" }));
  const failed = await h.run("update_goal", { status: "complete" });
  assert.match(h.text(failed), /could not be checked/);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.equal(currentWorkflowOwner(h.entries)?.name, "resolve-issues");
});

test("real scheduler: cached due work and heartbeat probes never fetch GitHub", async (t) => {
  const h = setupRealScheduler(t);
  await h.startGoal();
  h.plan([{ id: "2", status: "pending" }]);
  h.tree(true);
  h.cli("--sync");
  const result = await h.run("update_goal", { status: "complete" });
  assert.match(h.text(result), /fill-slot/);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.match(h.text(await h.run("release_workflow")), /fill-slot/);
  h.plan([{ id: "2", status: "succeeded" }]);
  const owner = currentWorkflowOwner(h.entries)!;
  for (let probe = 0; probe < 3; probe++) {
    assert.equal(await schedulerWaitUntil(h.entries, owner), undefined);
    const cached = await runScheduler(h.script, h.runDir);
    assert.ok(cached.ok);
    assert.deepEqual(cached.due.map((a) => a.action), ["sync"]);
  }
  assert.equal(h.calls(), 1, "only the explicit setup sync used GitHub");
});

test("real scheduler: running workers still block completion and a genuine human hold can hand back", async (t) => {
  const h = setupRealScheduler(t);
  await h.startGoal();
  h.plan([{ id: "2", status: "in-flight", worker: "impl-2", workerKind: "implement" }]);
  h.tree(true);
  h.cli("--sync");
  assert.match(h.text(await h.run("update_goal", { status: "complete" })), /workers are still running/);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.equal(h.calls(), 1);
  h.plan([{ id: "2", status: "blocked", blockedReason: "human-decision", humanItem: 3, humanNeed: "Credentials unavailable" }]);
  const result = await h.run("release_workflow");
  assert.equal((result.details as { released: boolean }).released, true, h.text(result));
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
  assert.doesNotMatch(h.text(result), /Warning:/);
  assert.equal(h.calls(), 2);
});

test("real scheduler: retryable blocked work remains due after a live settlement check", async (t) => {
  const h = setupRealScheduler(t);
  await h.startGoal();
  h.plan([{ id: "2", status: "blocked", blockedReason: "retry-ci" }]);
  h.tree(true);
  h.cli("--sync");
  for (const tool of ["update_goal", "release_workflow"]) {
    const result = await h.run(tool, tool === "update_goal" ? { status: "complete" } : {});
    assert.match(h.text(result), /retry-blocked/);
    assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
    assert.doesNotMatch(h.text(result), /Warning:/);
  }
  assert.equal(h.calls(), 3);
});

test("update_goal complete is refused while the scheduler has work due, and the goal stays active", async (t) => {
  const h = setup(t);
  await h.startGoal();
  h.scheduler([{ action: "retry-blocked", unit: "261", detail: `unit 261 is blocked (retry-ci) and its cause may have cleared ${"x".repeat(400)}` }]);
  const result = await h.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.equal((result.details as { ok: boolean }).ok, false);
  const message = h.text(result);
  assert.match(message, /retry-blocked \(unit 261\): unit 261 is blocked \(retry-ci\)/);
  assert.ok(message.length < 700, "each detail is cut to about 200 characters");
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues", "a refused completion keeps the workflow bound");
});

for (const field of ["path", "runId"]) test("scheduler finish is refused after rebinding the plan " + field, async t => {
  const h = setup(t);
  await h.startGoal();
  h.scheduler([FINISH]);
  const pending = h.run("update_goal", {status:"complete"});
  h.entries.push({type:"custom", customType:"pi-better-workflow-plan", data:{
    version:1, kind:"set", owner:"rush-issues", path:join(h.runDir, "task-plan.json"), runId:"run-1", [field]:"replacement"
  }});
  const result = await pending;
  assert.match(h.text(result), /bound workflow run changed/);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
});

test("scheduler finish is refused after a revision change in the same bound run", async t => {
  const h = setup(t);
  await h.startGoal();
  h.scheduler([FINISH]);
  const save = (planRevision: number) => writeFileSync(join(h.runDir, "task-plan.json"),
    JSON.stringify({ runId: "run-1", planRevision, units: [] }));
  save(1);
  const pending = h.run("update_goal", { status: "complete" });
  save(2);
  assert.match(h.text(await pending), /bound workflow run changed/);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  assert.equal(h.text(await h.run("update_goal", { status: "complete" })), "Goal marked complete.");
});

test("a second invocation of the same skill cannot complete the original Goal", async t => {
  const h = setup(t);
  await h.startGoal();
  saveVerifiedPlan(h, [{ id: "1", status: "pending" }]);
  h.scheduler([{ action: "start-review", unit: "1", detail: "first run is unfinished" }]);
  const owner = currentWorkflowOwner(h.entries)!;
  h.entries.push({ type: "custom", customType: "pi-better-workflow", data: { version: 1, kind: "set", owner } });
  const second = join(h.runDir, "..", "run-2");
  mkdirSync(second);
  const path = join(second, "task-plan.json");
  writeFileSync(path, JSON.stringify({ runId: "run-2", units: [] }));
  writeFileSync(join(second, "stub.json"), JSON.stringify({ exit: 1, stdout: { due: [FINISH], waiting: [], mode: "full" } }));
  h.entries.push({ type: "custom", customType: "pi-better-workflow-plan",
    data: { version: 1, kind: "set", owner: owner.name, path, runId: "run-2" } });
  const result = await h.run("update_goal", { status: "complete" });
  assert.match(h.text(result), /different workflow run/);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.deepEqual(currentWorkflowOwner(h.entries), owner);
  await h.commands.get("goal")!.handler("pause", h.ctx);
  await h.commands.get("goal")!.handler("resume", h.ctx);
  assert.match(h.userMessages.at(-1)!, /first run is unfinished/);
  assert.match(h.text(await h.run("update_goal", { status: "complete" })), /first run is unfinished/);
  h.scheduler([FINISH]);
  assert.equal(h.text(await h.run("update_goal", { status: "complete" })), "Goal marked complete.");
});

for (const via of ["tool", "command"]) test("paused Goal completion preserves the newer run via " + via, async t => {
  const h = setup(t);
  await h.startGoal();
  await h.commands.get("goal")!.handler("pause", h.ctx);
  const owner = currentWorkflowOwner(h.entries)!;
  h.entries.push({ type: "custom", customType: "pi-better-workflow", data: { version: 1, kind: "set", owner } });
  if (via === "tool") await h.run("update_goal", { status: "complete" });
  else await h.commands.get("goal")!.handler("complete", h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "complete");
  assert.deepEqual(currentWorkflowOwner(h.entries), owner);
});

test("update_goal complete is allowed once the scheduler reports finish", async (t) => {
  const h = setup(t);
  await h.startGoal();
  h.scheduler([FINISH]);
  const result = await h.run("update_goal", { status: "complete" });
  assert.equal(h.text(result), "Goal marked complete.");
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "complete");
  assert.equal(currentWorkflowOwner(h.entries), null);
});

test("update_goal complete is refused when the scheduler prints nothing due, because workers are still running", async (t) => {
  const h = setup(t);
  await h.startGoal();
  h.scheduler([]);
  const result = await h.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.equal((result.details as { ok: boolean }).ok, false);
  assert.match(h.text(result), /workers are still running; the scheduler has not reported finish/);
});

test("update_goal complete is refused when the scheduler errors or prints invalid output", async (t) => {
  const failing = setup(t);
  await failing.startGoal();
  writeFileSync(join(failing.runDir, "stub.json"), JSON.stringify({ exit: 2, stderr: "next-actions: plan is corrupt" }));
  const errored = await failing.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(failing.ctx)?.status, "active");
  assert.equal((errored.details as { ok: boolean }).ok, false);
  assert.equal(currentWorkflowOwner(failing.entries)?.name, "rush-issues", "a refused completion keeps the workflow bound");
  const message = failing.text(errored);
  assert.match(message, /Goal not marked complete: the rush-issues run could not be checked \(the scheduler failed \(next-actions: plan is corrupt\)\)/);
  assert.match(message, /Fix the scheduler, or rebind the run with \/skill:rush-issues if its plan moved, then call update_goal again/);
  assert.doesNotMatch(message, /Goal marked complete/);

  const garbled = setup(t);
  await garbled.startGoal();
  writeFileSync(join(garbled.runDir, "stub.json"), JSON.stringify({ exit: 0, stdout: "not json" }));
  assert.equal(currentGoalSnapshot(garbled.ctx)?.status, "active");
  assert.match(garbled.text(await garbled.run("update_goal", { status: "complete" })), /could not be checked \(the scheduler printed output that is not JSON\)/);

  const malformed = setup(t);
  await malformed.startGoal();
  writeFileSync(join(malformed.runDir, "stub.json"), JSON.stringify({ exit: 1, stdout: { due: [FINISH, { unit: "261", detail: "no action here" }] } }));
  const dropped = await malformed.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(malformed.ctx)?.status, "active", "a malformed due entry invalidates the answer, so finish cannot pass");
  assert.equal(currentWorkflowOwner(malformed.entries)?.name, "rush-issues");
  assert.match(malformed.text(dropped), /due entry without an action/);
});

test("update_goal complete is refused when no plan is bound or the issue workflow's scheduler is missing", async (t) => {
  const unbound = setup(t);
  await unbound.handlers.get("session_start")?.({ reason: "startup" }, unbound.ctx);
  await unbound.commands.get("goal")?.handler("/skill:rush-issues #1", unbound.ctx);
  const unboundResult = await unbound.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(unbound.ctx)?.status, "active");
  assert.equal(currentWorkflowOwner(unbound.entries)?.name, "rush-issues");
  assert.match(unbound.text(unboundResult), /Goal not marked complete: no task plan is bound for rush-issues yet/);
  assert.match(unbound.text(unboundResult), /Bind the run's task plan with update_todo\(\{workflow:\{path,revision\}\}\), or rebind the run with \/skill:rush-issues/);

  const missing = setup(t);
  await missing.startGoal();
  rmSync(join(missing.skillDir, "scripts"), { recursive: true, force: true });
  const missingResult = await missing.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(missing.ctx)?.status, "active");
  assert.equal(currentWorkflowOwner(missing.entries)?.name, "rush-issues");
  assert.match(missing.text(missingResult), /Goal not marked complete: rush-issues ships no scheduler/);
  assert.match(missing.text(missingResult), /Restore the run's scheduler or rebind the run with \/skill:rush-issues/);
});

test("completion gate refuses a scheduler timeout", async (t) => {
  const h = setup(t);
  await h.startGoal();
  writeFileSync(join(h.skillDir, "scripts", "next-actions.mjs"), "setTimeout(() => {}, 30_000);\n");
  const owner = currentWorkflowOwner(h.entries)!;
  const result = await completionGate(h.entries, owner, { timeoutMs: 150 });
  assert.equal(result.allow, false);
  if (result.allow) assert.fail("a timed-out scheduler must not allow completion");
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  assert.match(result.message, /the scheduler timed out after 150 ms/);
});

test("a coordinator with no scheduler keeps the fail-open completion warning", async (t) => {
  const h = setup(t, "fixture");
  await h.handlers.get("session_start")?.({ reason: "startup" }, h.ctx);
  await h.commands.get("goal")?.handler("/skill:fixture #9", h.ctx);
  rmSync(join(h.skillDir, "scripts"), { recursive: true, force: true });
  h.bindPlan();
  const result = await h.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "complete");
  assert.match(h.text(result), /Goal marked complete\. Warning: fixture ships no scheduler, so the run was not checked\./);
});

test("an unrelated goal is never gated", async (t) => {
  const h = setup(t);
  await h.handlers.get("session_start")?.({ reason: "startup" }, h.ctx);
  await h.commands.get("goal")?.handler("write the docs", h.ctx);
  assert.equal(h.text(await h.run("update_goal", { status: "complete" })), "Goal marked complete.");
});

test("release_workflow is refused for a block the run retries itself, and allowed for a human hold", async (t) => {
  const retry = setup(t);
  await retry.startGoal();
  retry.plan([{ id: "261", status: "blocked", blockedReason: "retry-ci" }, { id: "a", status: "succeeded" }]);
  retry.scheduler([{ action: "retry-blocked", unit: "261", detail: "unit 261 is blocked (retry-ci)" }]);
  const refused = await retry.run("release_workflow");
  assert.match(retry.text(refused), /unit 261 is blocked retry-ci; the run retries it itself/);
  assert.equal((refused.details as { released: boolean }).released, false);
  assert.equal(currentGoalSnapshot(retry.ctx)?.status, "active");
  assert.equal(currentWorkflowOwner(retry.entries)?.name, "rush-issues");
  const status = await retry.run("get_goal");
  const projection = (status.details as { decision: GoalDecision }).decision;
  assert.equal(projection.owner, "rush-issues");
  assert.match(projection.reason, /remains bound.*not released/s);
  assert.match(projection.nextAction, /Check the bound workflow/);
  const files = runFiles(retry.runDir);
  const sends = retry.userMessages.slice();
  const saved = structuredClone(retry.entries);
  assert.deepEqual(replayGoalDecision(saved)?.decision, projection);
  assert.equal(replayGoalDecision(saved)?.legacy.status, "active");
  assert.deepEqual(retry.entries, saved);
  assert.deepEqual(retry.userMessages, sends);
  assert.deepEqual(runFiles(retry.runDir), files);

  const need = "Provide staging credentials";
  retry.plan([{ id: "7", status: "blocked", blockedReason: "human-decision", humanItem: 3, humanNeed: need }, { id: "a", status: "succeeded" }]);
  retry.scheduler([{ action: "unblock", unit: "7", detail: "unit 7 is blocked human-decision" }]);
  const released = await retry.run("release_workflow");
  assert.equal((released.details as { released: boolean }).released, true);
  assert.equal(currentGoalSnapshot(retry.ctx)?.status, "paused");
  assert.equal(currentGoalSnapshot(retry.ctx)?.pauseReason, "handback");
  assert.equal(currentWorkflowOwner(retry.entries), null);
  const accepted = (await retry.run("get_goal")).details as { decision: GoalDecision };
  assert.equal(accepted.decision.state, "needs-input");
  assert.equal(accepted.decision.owner, "You");
  assert.equal(accepted.decision.reason, need);
  assert.equal(accepted.decision.nextAction, need);
  await retry.handlers.get("session_tree")!({}, retry.ctx);
  assert.deepEqual(((await retry.run("get_goal")).details as { decision: GoalDecision }).decision, accepted.decision);
  assert.deepEqual(retry.userMessages, sends);

  const decision = setup(t);
  await decision.startGoal();
  decision.plan([{ id: "8", status: "blocked", blockedReason: "human-decision", humanItem: 1 }]);
  decision.scheduler([{ action: "unblock", unit: "8", detail: "decide it" }]);
  assert.match(decision.text(await decision.run("release_workflow")), /unit 8 is blocked human-decision item 1/);
  assert.equal(currentGoalSnapshot(decision.ctx)?.status, "active");
});

test("a runtime-paused Goal restores its missing command decision until the binding returns", async t => {
  const h = setup(t);
  await h.startGoal();
  const saved = goalWithStatus(currentGoalSnapshot(h.ctx)!, "paused");
  const getCommands = h.pi.getCommands;
  h.pi.getCommands = () => [];
  const decision: GoalDecision = {
    goalId: saved.goalId, revision: 5, actions: [], state: "stalled",
    reason: "/skill:rush-issues is no longer registered at its original source.", owner: "You",
    nextAction: "Restore the original command before resuming.",
  };
  const receipt: DispatchReceipt = { version: 1, goalId: saved.goalId, id: "original-dispatch", actionKey: "original-action", phase: "accepted" };
  h.entries.push({ type: "custom", customType: GOAL_DISPATCH_ENTRY, data: receipt },
    { type: "custom", customType: "pi-better-goal", data: goalSetEntry(saved, "runtime") },
    { type: "custom", customType: GOAL_DECISION_ENTRY, data: { version: 1, decision } });
  assert.deepEqual(replayGoalDecision(h.entries)?.decision, decision);
  const status = async () => ((await h.run("get_goal")).details as { decision: GoalDecision }).decision;
  for (const event of ["session_tree", "session_start"]) {
    await h.handlers.get(event)!({ reason: "reload" }, h.ctx);
    assert.deepEqual(await status(), decision);
  }
  const before = h.userMessages.slice();
  await h.commands.get("goal")!.handler("resume", h.ctx);
  assert.match(h.notices.at(-1)!, /no longer registered at its original source/);
  assert.deepEqual(h.userMessages, before);

  h.pi.getCommands = getCommands;
  await h.handlers.get("session_tree")!({}, h.ctx);
  const restored = await status();
  assert.equal(restored.state, "paused");
  assert.equal(restored.nextAction, "Use /goal resume.");
  await h.commands.get("goal")!.handler("resume", h.ctx);
  assert.match(h.notices.at(-1)!, /Waiting for the original start receipt/);
  assert.deepEqual(h.userMessages, before);
});

test("release_workflow lets a quiet unit through and fails open when the scheduler cannot run", async (t) => {
  const quiet = setup(t);
  await quiet.startGoal();
  quiet.plan([{ id: "9", status: "in-flight" }, { id: "7", status: "blocked", blockedReason: "human-decision", humanItem: 2 }]);
  quiet.scheduler([]);
  assert.equal(((await quiet.run("release_workflow")).details as { released: boolean }).released, true);

  const failing = setup(t);
  await failing.startGoal();
  failing.plan([{ id: "261", status: "blocked", blockedReason: "retry-ci" }]);
  writeFileSync(join(failing.runDir, "stub.json"), JSON.stringify({ exit: 2, stderr: "boom" }));
  const result = await failing.run("release_workflow");
  assert.equal((result.details as { released: boolean }).released, true);
  assert.match(failing.text(result), /Warning: could not check the rush-issues run/);
});

const HOLD = { id: "2", status: "blocked", blockedReason: "human-decision", humanItem: 3, humanNeed: "Provide staging credentials" };

test("a separate approval leaves scheduler retry and sync work with the coordinator", async t => {
  const h = setup(t);
  await h.startGoal();
  saveVerifiedPlan(h, [{ id: "1", status: "blocked", blockedReason: "retry-ci", blockedAt: new Date().toISOString() }, HOLD]);
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const retry = { action: "wait", unit: "1", detail: `unit 1 is blocked (retry-ci); its next automatic attempt is at ${deadline}: keep a heartbeat until then and do not finish` };
  const sync = { action: "sync", unit: null, detail: "Check the issue tree" };
  for (const due of [[retry, sync], [retry]]) {
    h.scheduler(due);
    const result = await h.run("release_workflow");
    assert.equal((result.details as { released: boolean }).released, false);
    assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
    assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
    assert.match(h.text(await h.run("get_goal")), /Provide staging credentials/);
  }
  await h.handlers.get("agent_settled")!({}, h.ctx);
  const { decision } = (await h.run("get_goal")).details as { decision: GoalDecision };
  assert.equal(decision.state, "waiting");
  assert.equal(decision.waitUntil, Date.parse(deadline));
  assert.match(decision.nextAction, new RegExp(deadline));
  assert.match(decision.resume?.approvals[0]!, /Provide staging credentials/);
});

const HANDOFF: Due = { action: "handoff", unit: null, detail: "write the handoff", settlement: [
  { unit: "2", status: "blocked", evidence: HOLD.humanNeed },
  { unit: "9", status: "delivered", evidence: "Acceptance check passed" },
] };

function saveVerifiedPlan(h: { runDir: string }, units: Unit[], planRevision = 1, extra = {}) {
  writeFileSync(join(h.runDir, "task-plan.json"), JSON.stringify({
    skill: "rush-issues", runId: "run-1", planRevision, units, ...extra,
  }));
}

test("an accepted human handoff takes priority over a saved automatic retry cap", async t => {
  const h = setup(t);
  await h.startGoal();
  const goalId = currentGoalSnapshot(h.ctx)!.goalId;
  saveVerifiedPlan(h, [{ id: "2", status: "blocked", blockedReason: "retry-ci" }, { id: "9", status: "succeeded" }]);
  h.scheduler([{ action: "retry-blocked", unit: "2", detail: "Retry CI" }]);
  h.entries.push({ type: "custom", customType: "pi-better-goal", data: continuationStateEntry({
    ...createContinuationState(goalId), noProgressRetries: 32,
  }) });
  const status = async () => (await h.run("get_goal")) as Awaited<ReturnType<typeof h.run>> & { details: { decision: GoalDecision } };
  await h.handlers.get("agent_settled")!({}, h.ctx);
  const capped = currentContinuationState(h.ctx, goalId);
  assert.equal(capped?.blocked, true);
  assert.match((await status()).details.decision.reason, /identical retries/);
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");

  const receipt: DispatchReceipt = { version: 1, goalId, id: "original-dispatch", actionKey: "original-action", phase: "accepted" };
  h.entries.push({ type: "custom", customType: GOAL_DISPATCH_ENTRY, data: receipt });
  saveVerifiedPlan(h, [HOLD, { id: "9", status: "succeeded" }], 2);
  h.scheduler([HANDOFF]);
  const sends = [...h.userMessages];
  assert.equal(((await h.run("release_workflow")).details as { released: boolean }).released, true);
  assert.equal(currentWorkflowOwner(h.entries), null);
  const live = await status();
  const branch = structuredClone(h.entries);
  const replay = replayGoalDecision(branch)?.decision;
  const withoutProjection = replayGoalDecision(branch.filter(entry => entry.customType !== GOAL_DECISION_ENTRY))?.decision;
  assert.deepEqual(replayGoalDecision(branch)?.dispatch, receipt);
  await h.handlers.get("session_tree")!({}, h.ctx);
  const reloaded = (await status()).details.decision;
  assert.deepEqual([live.details.decision, replay, withoutProjection, reloaded].map(view => [view?.state, view?.owner]),
    Array(4).fill(["needs-input", "You"]));
  assert.ok([live.details.decision, replay, withoutProjection, reloaded].every(view => view?.nextAction.includes(HOLD.humanNeed)));
  assert.doesNotMatch(h.text(live), /\/goal resume|say "go"/);
  assert.equal(currentContinuationState(h.ctx, goalId)?.blocked, true);
  assert.equal(currentContinuationState(h.ctx, goalId)?.noProgressRetries, capped?.noProgressRetries);
  assert.deepEqual(h.userMessages, sends);
});

// Minimal projection of issue-1372 revision 148. In-flight rows have kept code but no worker.
function reviewHandoff1372() {
  const delivered = ["1374", "1375", "1377", "1378", "1379", "1380"];
  const units: Unit[] = [
    ...delivered.map(id => ({ id, status: "succeeded", stage: "done" })),
    { id: "1373", status: "blocked", stage: "done", blockedReason: "review-handback", attempt: 6,
      headSha: "57f9ed4e201bfad1472afce3142690b67db040de", note: "PR #1387 review r6: empty option selection" },
    { id: "1376", status: "in-flight", stage: "implement", dependsOn: ["1373", "1374"] },
    { id: "1381", status: "in-flight", stage: "done", dependsOn: ["1378", "1379", "1376"] },
    { id: "1382", status: "pending", dependsOn: ["1380", "1381"] },
    ...["1383", "1384"].map(id => ({ id, status: "pending", dependsOn: ["1381"] })),
  ];
  const handoff = { action: "handoff", unit: null, detail: "write the handoff", reason: "review-handback",
    blockers: ["1373"], dependentUnits: ["1376", "1381", "1382", "1383", "1384"], resumeRequired: true,
    settlement: units.map(({ id, status }) => ({ unit: id, status: status === "succeeded" ? "delivered" : "blocked" })),
  };
  return { units, handoff };
}

for (const entry of ["release_workflow", "agent_settled"]) {
  test(`#1372 ${entry}: pause for review, retain the reason across reload and resume the same plan once`, async t => {
    const h = setup(t);
    await h.startGoal();
    const { units, handoff } = reviewHandoff1372();
    saveVerifiedPlan(h, units, 148);
    h.scheduler([handoff]);
    const before = h.userMessages.length;
    if (entry === "release_workflow") assert.equal(((await h.run(entry)).details as {released: boolean}).released, true);
    else await h.handlers.get(entry)!({}, h.ctx);
    assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
    assert.equal(currentWorkflowOwner(h.entries), null);
    await h.handlers.get("session_start")!({ reason: "reload" }, h.ctx);
    t.mock.timers.tick(24 * 3600_000);
    assert.equal(h.userMessages.length, before);
    const status = h.text(await h.run("get_goal"));
    assert.match(status, /review.*#1373/i);
    assert.match(status, /5 dependent/);
    assert.match(status, /6\/12 completed/);
    assert.match(status, /\/goal resume/);
    const snapshot = structuredClone(h.entries);
    assert.equal(replayGoalDecision(snapshot)?.decision.state, "stalled");
    const legacy = snapshot.filter(entry => entry.customType !== GOAL_DECISION_ENTRY);
    assert.equal(replayGoalDecision(legacy)?.legacy.pauseReason, "handback");
    assert.match(replayGoalDecision(legacy)!.decision.reason, /#1373/);
    assert.deepEqual(currentGoalSnapshot(h.ctx), currentGoalSnapshot({ ...h.ctx,
      sessionManager: { ...h.ctx.sessionManager, getBranch: () => legacy as ReturnType<ExtensionContext["sessionManager"]["getBranch"]> } }),
    "the lifecycle is identical with the presentation records removed");
    await h.commands.get("goal")!.handler("resume", h.ctx);
    assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
    const owner = currentWorkflowOwner(h.entries)!;
    assert.equal(owner.name, "rush-issues");
    assert.equal((await workflowWake(h.entries, owner, { reserveProbe: () => false })).milestones?.revision, 148);
    assert.equal(h.userMessages.length, before + 1);
    assert.match(h.userMessages.at(-1)!, /--resume/);
    assert.match(h.userMessages.at(-1)!, /#1373/);
  });
}

test("#1372: review exhaustion takes priority over the automatic retry cap in status and replay", async t => {
  const h = setup(t);
  await h.startGoal();
  const goalId = currentGoalSnapshot(h.ctx)!.goalId;
  saveVerifiedPlan(h, [{ id: "1373", status: "blocked", blockedReason: "retry-ci" }], 147);
  h.scheduler([{ action: "retry-blocked", unit: "1373", detail: "Retry CI" }]);
  h.entries.push({ type: "custom", customType: "pi-better-goal", data: continuationStateEntry({
    ...createContinuationState(goalId), noProgressRetries: 32,
  }) });
  await h.handlers.get("agent_settled")!({}, h.ctx);
  const capped = currentContinuationState(h.ctx, goalId)!;
  assert.equal(capped.blocked, true);

  const { units, handoff } = reviewHandoff1372();
  saveVerifiedPlan(h, units, 148);
  h.scheduler([handoff]);
  const sends = [...h.userMessages];
  assert.equal(((await h.run("release_workflow")).details as { released: boolean }).released, true);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
  assert.equal(currentWorkflowOwner(h.entries), null);
  const status = async () => ((await h.run("get_goal")).details as { decision: GoalDecision }).decision;
  const live = await status();
  const saved = structuredClone(h.entries);
  const legacy = saved.filter(entry => entry.customType !== GOAL_DECISION_ENTRY);
  const stale = [...legacy, { type: "custom", customType: GOAL_DECISION_ENTRY, data: {
    version: 1, decision: { ...live, state: "paused", owner: "You", nextAction: "Review outstanding work, then use /goal resume." },
  } }];
  await h.handlers.get("session_start")!({ reason: "reload" }, h.ctx);
  for (const view of [live, await status(), replayGoalDecision(saved)?.decision, replayGoalDecision(legacy)?.decision, replayGoalDecision(stale)?.decision]) {
    assert.equal(view?.state, "stalled");
    assert.equal(view.owner, "rush-issues");
    assert.match(view.reason, /Review stopped on #1373/);
    assert.match(view.nextAction, /Review the findings/);
  }
  const hold = currentContinuationState(h.ctx, goalId);
  assert.equal(hold?.blocked, true);
  assert.equal(hold?.noProgressRetries, capped.noProgressRetries);
  assert.deepEqual(h.userMessages, sends);
});

test("#1372: /goal resume on the old active hold rechecks and reenters once", { timeout: 5000 }, async t => {
  const h = setup(t);
  await h.startGoal();
  const { units, handoff } = reviewHandoff1372();
  saveVerifiedPlan(h, units, 148);
  h.scheduler([{ action: "handoff", unit: null, detail: "write the handoff", settlement: handoff.settlement }]);
  await h.handlers.get("agent_settled")!({}, h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
  assert.match(h.text(await h.run("get_goal")), /does not verify/);
  const before = h.userMessages.length;
  h.scheduler([handoff]);
  const sent = new Promise<void>(resolve => h.events.on("test:sent", () => resolve()));
  await h.commands.get("goal")!.handler("resume", h.ctx);
  await sent;
  await h.commands.get("goal")!.handler("resume", h.ctx);
  assert.equal(h.userMessages.length, before + 1);
  assert.match(h.userMessages.at(-1)!, /#1373.*--resume/);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
});

test("manual resume requires a fresh choice when publication joins a prompted repair", async t => {
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const h = setup(t);
  process.env.PI_CODING_AGENT_DIR = h.ctx.cwd;
  t.after(() => { if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir; });
  await h.startGoal();
  const command = (args: string) => h.commands.get("goal")!.handler(args, h.ctx);
  await command("settings auto-continue off");
  await command("pause");
  const units = [{ id: "1", status: "pending" }, { id: "2", status: "pending" }, { ...HOLD, id: "3" }];
  const repair = { action: "start-fix", unit: "1", detail: "Repair the failing check" };
  const publish = { action: "deliver", unit: "2", detail: "Publish the release" };
  saveVerifiedPlan(h, units);
  h.scheduler([repair]);
  const count = h.userMessages.length;
  const goal = currentGoalSnapshot(h.ctx)!;
  const before = currentContinuationState(h.ctx, goal.goalId);
  const status = async () => h.text(await h.run("get_goal"));
  await command("recheck");
  assert.match(await status(), /Repair the failing check/);
  assert.match(await status(), /Automatic continuation setting: off/);
  assert.equal(h.userMessages.length, count);
  assert.deepEqual(currentContinuationState(h.ctx, goal.goalId), before);
  const saved = structuredClone(h.entries);
  assert.equal(replayGoalDecision(saved, false)?.decision.resume?.choices.length, 1);
  assert.equal(replayGoalDecision(saved, false)?.legacy.status, "paused");
  await h.handlers.get("session_start")!({ reason: "reload" }, h.ctx);
  assert.match(await status(), /Automatic continuation setting: off/);
  h.scheduler([repair, publish]);
  await command("resume");
  assert.equal(h.userMessages.length, count);
  assert.match(h.notices.at(-1)!, /Choose one action/);
  assert.match(await status(), /choose/i);
  assert.match(await status(), /unit 1.*Repair the failing check/);
  assert.match(await status(), /unit 2.*Publish the release/);
  Object.assign(h.ctx, { hasUI: true, mode: "tui" });
  Object.assign(h.ctx.ui, { select: async (_title: string, options: string[]) => {
    assert.match(options[0]!, /cancel/i);
    assert.match(options[1]!, /unit 1.*Repair/);
    assert.match(options[2]!, /unit 2.*Publish/);
    return undefined;
  } });
  await command("resume");
  assert.equal(h.userMessages.length, count);
  Object.assign(h.ctx.ui, { select: async (_title: string, options: string[]) => {
    saveVerifiedPlan(h, units, 2);
    h.scheduler([publish, repair]);
    return options[1];
  } });
  await command("resume");
  assert.equal(h.userMessages.length, count);
  assert.deepEqual(currentGoalSnapshot(h.ctx), goal);
  assert.deepEqual(currentContinuationState(h.ctx, goal.goalId), before);
  assert.match(await status(), /Publish the release[\s\S]*Repair the failing check/);
  assert.match(await status(), /choose/i);
  Object.assign(h.ctx.ui, { select: async (_title: string, options: string[]) => options[2] });
  await command("resume");
  assert.equal(h.userMessages.length, count + 1);
  assert.match(h.userMessages.at(-1)!, /unit 1.*Repair the failing check/);
  assert.doesNotMatch(h.userMessages.at(-1)!, /Publish the release/);
  assert.match(await status(), /Provide staging credentials/);
  assert.equal(currentContinuationState(h.ctx, goal.goalId)?.wake?.used.length, 1);
  const replay = replayGoalDecision(structuredClone(h.entries), false)!;
  assert.equal(replay.dispatch?.phase, "reserved");
  assert.equal(replay.dispatch?.actionKey, `workflow:${replayGoalDecision(saved, false)!.decision.resume!.choices[0]!.key}`);
  assert.deepEqual(replay.decision.resume?.choices.map(choice => choice.reason), ["- deliver (unit 2): Publish the release"]);
  assert.match(replay.decision.resume?.approvals[0]!, /Provide staging credentials/);
  assert.match(await status(), /Automatic continuation setting: off/);
  await h.accept();
  await h.start();
  await h.handlers.get("agent_settled")!({}, h.ctx);
  t.mock.timers.tick(120_000);
  assert.equal(h.userMessages.length, count + 1);
  assert.match(await status(), /Provide staging credentials/);
  assert.match(await status(), /Automatic continuation setting: off/);
  for (const event of ["session_tree", "session_start"]) {
    await h.handlers.get(event)!({ reason: "reload" }, h.ctx);
    const { decision } = (await h.run("get_goal")).details as { decision: GoalDecision };
    assert.equal(decision.state, "paused");
    assert.match(decision.nextAction, /\/goal resume/);
    assert.match(await status(), /Publish the release/);
    assert.match(await status(), /Provide staging credentials/);
    assert.doesNotMatch(await status(), /Repair the failing check/);
    assert.equal(h.userMessages.length, count + 1);
  }
  await command("settings auto-continue on");
  await h.handlers.get("agent_settled")!({}, h.ctx);
  t.mock.timers.tick(120_000);
  assert.equal(h.userMessages.length, count + 1);
  assert.match(await status(), /Publish the release/);
  Object.assign(h.ctx.ui, { select: async (_title: string, options: string[]) => {
    assert.equal(options.length, 2);
    assert.match(options[1]!, /Publish the release/);
    return undefined;
  } });
  await command("resume");
  assert.equal(h.userMessages.length, count + 1);
  assert.match(await status(), /Provide staging credentials/);
});

for (const gap of ["empty", "unknown"] as const) {
  test(`scheduler observation (${gap}) cannot authorize an unselected publication`, async t => {
    const h = setup(t);
    const previousDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = h.ctx.cwd;
    t.after(() => {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
    });
    await h.startGoal();
    const command = (args: string) => h.commands.get("goal")!.handler(args, h.ctx);
    const status = async () => h.text(await h.run("get_goal"));
    const reservations = () => h.entries.filter(entry => entry.customType === GOAL_DISPATCH_ENTRY &&
      (entry.data as DispatchReceipt).phase === "reserved");
    await command("settings auto-continue off");
    await command("pause");
    saveVerifiedPlan(h, [{ id: "1", status: "pending" }, { id: "2", status: "pending" },
      { ...HOLD, id: "3" }, { id: "4", status: "pending" }]);
    const repair = { action: "start-fix", unit: "1", detail: "Repair the check" };
    const publish = { action: "deliver", unit: "2", detail: "Publish the release" };
    h.scheduler([repair, publish]);
    Object.assign(h.ctx, { hasUI: true, mode: "tui" });
    Object.assign(h.ctx.ui, { select: async (_title: string, options: string[]) => options[1] });
    const count = h.userMessages.length;
    await command("resume");
    await h.accept();
    await h.start();
    await h.handlers.get("agent_settled")!({}, h.ctx);
    assert.match(h.userMessages.at(-1)!, /Repair the check/);
    assert.match(await status(), /Publish the release/);
    await command("settings auto-continue on");
    h.scheduler([], gap === "empty" ? 0 : 2);
    await command("recheck");
    assert.doesNotMatch(await status(), /Publish the release/);
    assert.match(await status(), /Provide staging credentials/);
    if (gap === "unknown") await h.handlers.get("session_tree")!({}, h.ctx);
    h.scheduler([repair, publish]);
    await h.handlers.get("agent_start")!({}, h.ctx);
    await h.handlers.get("agent_end")!({ messages: [] }, h.ctx);
    await h.handlers.get("agent_settled")!({}, h.ctx);
    t.mock.timers.tick(600_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.userMessages.length, count + 1, `Only repair may send after ${gap}`);
    assert.equal(reservations().length, 1);
    assert.match(await status(), /Publish the release/);
    assert.match(await status(), /Provide staging credentials/);
    await command("recheck");
    assert.equal(h.userMessages.length, count + 1);
    Object.assign(h.ctx.ui, { select: async (_title: string, options: string[]) => {
      assert.match(options[1]!, /Publish the release/);
      return undefined;
    } });
    await command("resume");
    assert.equal(h.userMessages.length, count + 1);
    if (gap === "empty") {
      await h.handlers.get("session_tree")!({}, h.ctx);
      h.scheduler([publish, { action: "implement", unit: "4", detail: "Independent fix" }]);
      const sent = new Promise<void>(resolve => h.events.on("test:sent", () => resolve()));
      await h.handlers.get("agent_settled")!({}, h.ctx);
      t.mock.timers.tick(600_000);
      await sent;
      assert.equal(h.userMessages.length, count + 2);
      assert.match(h.userMessages.at(-1)!, /Independent fix/);
      assert.doesNotMatch(h.userMessages.at(-1)!, /Publish the release/);
    } else {
      Object.assign(h.ctx.ui, { select: async (_title: string, options: string[]) => options[1] });
      await command("resume");
      assert.equal(h.userMessages.length, count + 2);
      assert.match(h.userMessages.at(-1)!, /Publish the release/);
      assert.match(await status(), /Provide staging credentials/);
    }
  });
}

test("recover an accepted workflow continuation by origin through reload", async t => {
  const h = setup(t);
  await h.startGoal();
  await h.commands.get("goal")!.handler("pause", h.ctx);
  const goalId = currentGoalSnapshot(h.ctx)!.goalId;
  const wake = { sends: 2, used: ["earlier-action"], milestones: { runId: "run-1", revision: 3, open: ["1"] } };
  h.entries.push({ type: "custom", customType: "pi-better-goal",
    data: continuationStateEntry({ ...createContinuationState(goalId), wake }) });
  saveVerifiedPlan(h, [{ id: "1", status: "pending" }], 3);
  h.scheduler([{ action: "implement", unit: "1", detail: "Continue the recorded unit" }]);
  const checks = join(h.skillDir, "checks");
  writeFileSync(join(h.skillDir, "scripts", "next-actions.mjs"), STUB_SCHEDULER.replace(
    'import { readFileSync } from "node:fs";',
    `import { appendFileSync, readFileSync } from "node:fs"; appendFileSync(${JSON.stringify(checks)}, "check\\n");`,
  ));
  const files = runFiles(h.runDir);
  const count = h.userMessages.length;
  const command = (args: string) => h.commands.get("goal")!.handler(args, h.ctx);
  const view = async () => (await h.run("get_goal")).details as { decision: GoalDecision };
  await command("recheck");
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
  assert.deepEqual(currentContinuationState(h.ctx, goalId)?.wake, wake);
  assert.equal(h.userMessages.length, count);
  const pending = command("resume");
  await Promise.all([pending, command("resume"), command("recheck")]);
  assert.equal(readFileSync(checks, "utf8"), "check\ncheck\n", "one explicit read and one shared recovery read");
  assert.deepEqual(runFiles(h.runDir), files);
  assert.equal(h.userMessages.length, count + 1);
  const reservation = replayGoalDecision(h.entries)?.dispatch;
  assert.equal(reservation?.phase, "reserved");
  assert.doesNotMatch((await view()).decision.reason, /queued/i);
  await h.accept("different input");
  assert.equal(replayGoalDecision(h.entries)?.dispatch?.phase, "reserved");
  await h.accept();
  assert.equal((await view()).decision.state, "waiting");
  const saved = structuredClone(h.entries);
  assert.equal(replayGoalDecision(saved)?.dispatch?.id, reservation?.id);
  assert.equal(replayGoalDecision(saved)?.decision.state, "waiting");
  await h.handlers.get("session_start")!({ reason: "reload" }, h.ctx);
  await Promise.all([command("resume"), command("recheck"), h.handlers.get("agent_settled")!({}, h.ctx)]);
  t.mock.timers.tick(120_000);
  assert.equal(h.userMessages.length, count + 1);
  const recovered = currentContinuationState(h.ctx, goalId)?.wake;
  assert.equal(recovered?.sends, 2);
  assert.deepEqual(recovered?.used, ["earlier-action", reservation?.actionKey]);
  assert.deepEqual(recovered?.milestones, wake.milestones);
  await h.start();
  assert.equal((await view()).decision.state, "running");
  await command("pause");
  await h.handlers.get("agent_settled")!({}, h.ctx);
  assert.equal((await view()).decision.state, "paused");
  assert.equal(h.userMessages.length, count + 1);
});

test("read-only rollback keeps the original action available and spends no send", async t => {
  const { default: install } = await loadGoalExtension({ PI_BETTER_GOAL_DISABLE_WAKE: "1" });
  const h = setup(t, "rush-issues", install);
  await h.startGoal();
  const goalId = currentGoalSnapshot(h.ctx)!.goalId;
  saveVerifiedPlan(h, [{ id: "1", status: "pending" }]);
  h.scheduler([{ action: "implement", unit: "1", detail: "Continue the verified action" }]);
  const count = h.userMessages.length;
  const state = currentContinuationState(h.ctx, goalId);
  await h.commands.get("goal")!.handler("resume", h.ctx);
  assert.match(h.text(await h.run("get_goal")), /Continue the verified action/);
  assert.deepEqual(currentContinuationState(h.ctx, goalId), state);
  assert.equal(replayGoalDecision(h.entries)?.dispatch, undefined);
  assert.equal(h.userMessages.length, count);
});

test("a suppressed reservation stays settled across reload and retains its consumed action", async t => {
  const h = setup(t);
  await h.startGoal();
  const goalId = currentGoalSnapshot(h.ctx)!.goalId;
  const command = (args: string) => h.commands.get("goal")!.handler(args, h.ctx);
  saveVerifiedPlan(h, [{ id: "1", status: "pending" }, { id: "2", status: "pending" }]);
  h.scheduler([{ action: "implement", unit: "1", detail: "Original action" }]);
  await command("resume");
  const prompt = h.userMessages.at(-1)!;
  const original = replayGoalDecision(h.entries)!.dispatch!;
  const sent = h.userMessages.length;

  await command("pause");
  assert.deepEqual(await h.handlers.get("input")!({ source: "extension", text: prompt }, h.ctx), { action: "handled" });
  await h.handlers.get("session_start")!({ reason: "reload" }, h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
  assert.equal(replayGoalDecision(h.entries)?.dispatch, undefined);
  assert.deepEqual(currentContinuationState(h.ctx, goalId)?.wake?.used, [original.actionKey]);
  await command("resume");
  assert.match(h.notices.at(-1)!, /already consumed/);
  assert.equal(h.userMessages.length, sent);

  h.scheduler([{ action: "implement", unit: "2", detail: "New verified action" }]);
  await command("resume");
  assert.equal(h.userMessages.length, sent + 1);
  assert.match(h.userMessages.at(-1)!, /New verified action/);
  assert.notEqual(replayGoalDecision(h.entries)?.dispatch?.id, original.id);
});

for (const hold of ["manual pause", "accepted handoff", "retry cap"] as const) {
  test(`a repeated recheck shows recovery during ${hold} without lifting it`, async t => {
    const h = setup(t);
    await h.startGoal();
    const command = (args: string) => h.commands.get("goal")!.handler(args, h.ctx);
    const goalId = currentGoalSnapshot(h.ctx)!.goalId;
    saveVerifiedPlan(h, [HOLD, { id: "9", status: "succeeded" }]);
    h.scheduler([HANDOFF]);
    if (hold === "manual pause") await command("pause");
    if (hold === "accepted handoff") assert.equal(((await h.run("release_workflow")).details as { released: boolean }).released, true);
    if (hold === "retry cap") {
      h.entries.push({ type: "custom", customType: "pi-better-goal", data: continuationStateEntry({
        ...createContinuationState(goalId), blocked: true, noProgressRetries: 10,
      }) });
      await h.handlers.get("session_tree")!({}, h.ctx);
    }
    const savedGoal = currentGoalSnapshot(h.ctx);
    const savedContinuation = currentContinuationState(h.ctx, goalId);
    const sent = h.userMessages.length;
    const view = async () => (await h.run("get_goal")).details as { decision: GoalDecision };
    await command("recheck");
    const prior = (await view()).decision.state;
    const pending = command("recheck");
    const checking = (await view()).decision;
    assert.equal(checking.state, "recovering");
    assert.match(checking.reason, /Checking the original rush-issues operation \(run-1\)/);
    assert.deepEqual(currentGoalSnapshot(h.ctx), savedGoal);
    await pending;
    assert.equal((await view()).decision.state, prior);
    assert.deepEqual(currentGoalSnapshot(h.ctx), savedGoal);
    assert.deepEqual(currentContinuationState(h.ctx, goalId), savedContinuation);
    assert.equal(h.userMessages.length, sent);
  });
}

test("a newer run of the same workflow receives zero stale recovery sends", async t => {
  const h = setup(t);
  await h.startGoal();
  saveVerifiedPlan(h, [{ id: "1", status: "pending" }]);
  h.scheduler([{ action: "implement", unit: "1", detail: "Original work" }]);
  await h.commands.get("goal")!.handler("pause", h.ctx);
  const original = currentWorkflowOwner(h.entries)!;
  const count = h.userMessages.length;
  const pending = h.commands.get("goal")!.handler("resume", h.ctx);
  h.entries.push({ type: "custom", customType: "pi-better-workflow", data: { version: 1, kind: "set", owner: original } });
  const replacement = { version: 1, kind: "set", owner: original.name, path: join(h.runDir, "..", "replacement", "task-plan.json"), runId: "replacement" };
  h.entries.push({ type: "custom", customType: "pi-better-workflow-plan", data: replacement });
  await pending;
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
  assert.deepEqual(h.entries.filter(entry => entry.customType === "pi-better-workflow-plan").at(-1)?.data, replacement);
  assert.equal(h.userMessages.length, count);
});

test("#1372: reject false dependency claims, missing coverage and live work", async t => {
  const h = setup(t);
  await h.startGoal();
  const { units, handoff } = reviewHandoff1372();
  const owner = currentWorkflowOwner(h.entries)!;
  const wake = () => workflowWake(h.entries, owner, { reserveProbe: () => false });
  for (const changed of [{ dependsOn: [] }, { worker: 1 }, { acceptanceWait: { watch: "ci-1" } }]) {
    saveVerifiedPlan(h, units.map(u => u.id === "1381" ? { ...u, ...changed } : u), 148);
    h.scheduler([handoff]);
    assert.equal((await wake()).kind, "unknown");
    assert.equal((await pauseGate(h.entries, owner)).allow, false);
  }
  saveVerifiedPlan(h, units, 148);
  const incomplete = { ...handoff, dependentUnits: ["1376"] };
  h.scheduler([incomplete]);
  assert.equal((await wake()).kind, "unknown");
  h.scheduler([handoff, { action: "start-fix", unit: "1384", detail: "independent fix" }]);
  assert.equal((await wake()).kind, "ready");
  assert.equal((await pauseGate(h.entries, owner)).allow, false);
});

test("workflow wake and release agree on a verified sole human handoff", async (t) => {
  const h = setup(t);
  await h.startGoal();
  const owner = currentWorkflowOwner(h.entries)!;
  const wake = () => workflowWake(h.entries, owner, { reserveProbe: () => assert.fail("unexpected live probe") });
  saveVerifiedPlan(h, [HOLD, { id: "9", status: "succeeded" }], 7);
  h.scheduler([HANDOFF]);
  const human = await wake();
  assert.equal(human.kind, "human");
  assert.match(human.humanNeed!, /Provide staging credentials/);
  assert.equal(human.isCurrent(), true);
  assert.deepEqual(human.milestones, { runId: "run-1", revision: 7, open: ["2"], succeeded: ["9"] });
  assert.equal((await pauseGate(h.entries, owner)).allow, true);

  const action = { action: "start-review", unit: "9", detail: "review the changed HEAD" };
  h.scheduler([HANDOFF, action]);
  const mixed = await wake();
  assert.equal(mixed.kind, "ready");
  assert.match(mixed.reason, /start-review/);
  const release = await pauseGate(h.entries, owner);
  assert.equal(release.allow, false);
  assert.equal(!release.allow && release.wake?.key, mixed.key);

  h.scheduler([HANDOFF]);
  for (const units of [
    [{ ...HOLD, humanItem: 1 }], [{ ...HOLD, humanNeed: "   " }],
    [{ ...HOLD, blockedReason: "retry-ci" }], [HOLD, { id: "3", status: "pending" }],
  ]) {
    saveVerifiedPlan(h, [...units, { id: "9", status: "succeeded" }]);
    assert.equal((await wake()).kind, "unknown");
    assert.equal((await pauseGate(h.entries, owner)).allow, false);
  }
  saveVerifiedPlan(h, [HOLD, { id: "9", status: "succeeded" }]);
  h.scheduler([{ action: "handoff", unit: null, detail: "write the handoff" }]);
  assert.equal((await wake()).kind, "unknown");
  assert.equal((await pauseGate(h.entries, owner)).allow, false);
});

test("workflow ready keys track action prerequisites and finish allows one audit per bound run", async (t) => {
  const h = setup(t);
  await h.startGoal();
  const owner = currentWorkflowOwner(h.entries)!;
  const wake = () => workflowWake(h.entries, owner, { reserveProbe: () => assert.fail("unexpected live probe") });
  const subject = { id: "2", status: "in-flight", headSha: "head-a", dependsOn: ["9"] };
  const parent = { id: "9", status: "succeeded", headSha: "parent-a" };
  saveVerifiedPlan(h, [subject, parent]);
  h.scheduler([{ action: "deliver", unit: "2", detail: "Review passed, deliver when CI is green [printed 12m ago and still not done: do it now]" }]);
  const first = await wake();
  assert.equal(first.kind, "ready");
  saveVerifiedPlan(h, [parent, { ...subject, note: "Rephrased plan note" }], 2);
  h.scheduler([{ action: "deliver", unit: "2", detail: "Merge on green after review" }]);
  assert.equal((await wake()).key, first.key);
  assert.equal(first.isCurrent(), false);
  saveVerifiedPlan(h, [subject, { ...parent, headSha: "parent-b" }], 3);
  assert.notEqual((await wake()).key, first.key);

  h.scheduler([FINISH]);
  saveVerifiedPlan(h, [{ ...subject, status: "succeeded" }, parent], 4);
  const finish = await wake();
  assert.equal(finish.kind, "ready");
  assert.notEqual(finish.key, first.key);
  assert.match(finish.reason, /Audit the Goal/);
  saveVerifiedPlan(h, [parent, { ...subject, status: "succeeded" }], 5);
  assert.equal((await wake()).key, finish.key);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
});

test("workflow wake waits until the deadline, then rechecks independently of live probe history", async (t) => {
  const h = setup(t);
  await h.startGoal();
  const now = Date.now();
  const deadline = now + 60_000;
  const owner = currentWorkflowOwner(h.entries)!;
  const wake = () => workflowWake(h.entries, owner, { previousProbe: "old", reserveProbe: () => assert.fail("unexpected live probe") });
  saveVerifiedPlan(h, [{ id: "2", status: "blocked", blockedReason: "retry-ci", autoRetries: 1 }]);
  h.scheduler([{ action: "wait", unit: "2", wakeAt: new Date(deadline).toISOString(), detail: "retry on schedule" }]);
  const wait = await wake();
  assert.equal(wait.kind, "wait");
  assert.equal(wait.wakeAt, deadline);
  assert.equal(wait.isCurrent(), true);
  t.mock.method(Date, "now", () => deadline);
  assert.equal(wait.isCurrent(), false);
  assert.equal((await wake()).kind, "unknown", "an expired wait cannot authorize model work");
  h.scheduler([{ action: "retry-blocked", unit: "2", detail: "retry CI" }]);
  assert.equal((await wake()).kind, "ready");
});

test("workflow wake rejects missing, mismatched and stale plan evidence", async (t) => {
  const h = setup(t);
  await h.startGoal();
  const owner = currentWorkflowOwner(h.entries)!;
  let branch = [...h.entries];
  const wake = () => workflowWake(branch, owner, { getEntries: () => branch, reserveProbe: () => assert.fail("unexpected live probe") });
  h.scheduler([FINISH]);
  const missing = await wake();
  assert.equal(missing.kind, "unknown");
  assert.equal(missing.isCurrent(), true, "a current observation of missing evidence can be shown to the user");
  saveVerifiedPlan(h, [HOLD], 1, { runId: "other-run" });
  assert.equal(missing.isCurrent(), false);
  assert.equal((await wake()).kind, "unknown");
  saveVerifiedPlan(h, [HOLD], 1, { runId: undefined, runDir: h.runDir });
  assert.equal((await wake()).kind, "ready", "preflight may record runDir in place of runId");
  const pending = wake();
  branch = [...branch, { type: "custom", customType: "pi-better-workflow", data: { version: 1, kind: "clear" } }];
  const stale = await pending;
  assert.equal(stale.kind, "unknown");
  assert.equal(stale.isCurrent(), false);
  assert.match(stale.reason, /changed during/);
});

test("workflow wake reserves one isolated live probe per semantic input across repeated checks", async (t) => {
  const h = setupRealScheduler(t);
  await h.startGoal();
  const owner = currentWorkflowOwner(h.entries)!;
  const units = [{ id: "2", status: "succeeded" }];
  saveVerifiedPlan(h, units, 1, { spec: "fixture/repo#1" });
  h.failFetch();
  let previousProbe: string | undefined;
  let reservations = 0;
  const reserveProbe = (key: string, force = false) => {
    if (!force && previousProbe === key) return false;
    previousProbe = key;
    reservations++;
    return true;
  };
  const before = runFiles(h.runDir);
  const start = () => workflowWake(h.entries, owner, { reserveProbe });
  const results = await Promise.all([start(), start()]);
  assert.ok(results.every((result) => result.kind === "unknown" && /issue.tree/i.test(result.reason)));
  assert.equal(h.calls(), 1);
  assert.equal(reservations, 1);
  assert.deepEqual(runFiles(h.runDir), before);

  saveVerifiedPlan(h, units, 2, { spec: "fixture/repo#1", updatedAt: new Date().toISOString() });
  const reload = await workflowWake([...h.entries], owner, { previousProbe: previousProbe!, reserveProbe: () => assert.fail("reused probe") });
  assert.equal(reload.kind, "unknown");
  assert.equal(h.calls(), 1);
  saveVerifiedPlan(h, [{ ...units[0], headSha: "changed" }], 3, { spec: "fixture/repo#1" });
  assert.equal((await start()).kind, "unknown");
  assert.equal(h.calls(), 2);
  h.tree();
  const manual = await workflowWake(h.entries, owner, { previousProbe: previousProbe!, force: true, reserveProbe: (key) => reserveProbe(key, true) });
  assert.equal(manual.kind, "ready");
  assert.equal(h.calls(), 3);
  assert.equal(reservations, 3);
  assert.equal(existsSync(join(h.runDir, "issue-tree.json")), false);
});

test("workflow wake skips a reserved live probe when its bound plan changes", async (t) => {
  const h = setupRealScheduler(t);
  await h.startGoal();
  const owner = currentWorkflowOwner(h.entries)!;
  const units = [{ id: "2", status: "succeeded" }];
  saveVerifiedPlan(h, units, 1, { spec: "fixture/repo#1" });
  h.tree();
  let reserved = false;
  const stale = await workflowWake(h.entries, owner, { reserveProbe: () => {
    reserved = true;
    saveVerifiedPlan(h, [{ id: "2", status: "pending" }], 2, { spec: "fixture/repo#1" });
    return true;
  } });
  assert.equal(reserved, true);
  assert.equal(stale.kind, "unknown");
  assert.equal(stale.isCurrent(), false);
  assert.match(stale.reason, /changed during/);
  assert.equal(h.calls(), 0);
});

test("a refused release gives the caller its wake and probe key without another live check", async (t) => {
  const h = setupRealScheduler(t);
  await h.startGoal();
  const owner = currentWorkflowOwner(h.entries)!;
  saveVerifiedPlan(h, [{ id: "2", status: "succeeded" }], 1, { spec: "fixture/repo#1" });
  h.tree(false, true);
  const before = runFiles(h.runDir);
  const release = await pauseGate(h.entries, owner);
  assert.equal(release.allow, false);
  if (release.allow) assert.fail("new scope must block release");
  assert.ok(release.probeKey);
  assert.equal(release.wake?.kind, "ready");
  assert.equal(release.wake?.isCurrent(), true);
  assert.match(release.wake!.reason, /add-unit/);
  const wake = await workflowWake(h.entries, owner, { previousProbe: release.probeKey, reserveProbe: () => assert.fail("reused release probe") });
  assert.equal(wake.kind, "unknown");
  assert.equal(h.calls(), 1);
  assert.deepEqual(runFiles(h.runDir), before);
});

for (const [skill, status, source] of [
  ["rush-issues", "paused", "interactive"], ["resolve-issues", "active", "rpc"],
  ["rush-release", "budgetLimited", "interactive"], ["resolve-release", "paused", "rpc"],
] as const) test(`${skill} requires consent before replacing a ${status} Goal via ${source}`, async t => {
  const h = setup(t, skill);
  await h.startGoal();
  const old = currentGoalSnapshot(h.ctx)!;
  if (status !== "active") h.entries.push({ type: "custom", customType: "pi-better-goal",
    data: goalSetEntry(goalWithStatus(old, status, undefined, status === "paused" ? "interrupt" : undefined), "runtime") });
  const before = structuredClone(h.entries);
  const text = `/skill:${skill} #2`;
  const prompts: string[] = [];
  Object.assign(h.ctx, { hasUI: true });
  h.ctx.ui.confirm = async (_title, message) => {
    assert.deepEqual(h.entries, before);
    prompts.push(message);
    return prompts.length === 2;
  };
  const input = () => h.handlers.get("input")!({ source, text }, h.ctx);
  assert.deepEqual(await input(), { action: "handled" });
  assert.deepEqual(h.entries, before);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.includes(old.objective) && prompts[0]!.includes(text));
  assert.notEqual((await input())?.action, "handled");
  const next = currentGoalSnapshot(h.ctx)!;
  assert.notEqual(next.goalId, old.goalId);
  assert.equal(next.objective, text);
  assert.equal(next.status, "active");
  assert.equal(currentWorkflowOwner(h.entries)?.name, skill);
  assert.deepEqual(h.userMessages, [old.objective], "Pi already delivers the accepted input");
});

test("ordinary skill prompts do not inherit the Goal length limit", async t => {
  const h = setup(t, "summarize");
  writeFileSync(join(h.skillDir, "SKILL.md"), "---\nname: summarize\ndescription: Summarize\n---\nSummarize");
  for (const source of ["interactive", "rpc"]) {
    const result = await h.handlers.get("input")!({ source, text: `/skill:summarize ${"a".repeat(8000)}` }, h.ctx);
    assert.notEqual(result?.action, "handled");
  }
  assert.equal(currentGoalSnapshot(h.ctx), null);
  assert.equal(currentWorkflowOwner(h.entries), null);
});

test("headless switches require explicit replacement via /goal", async t => {
  const h = setup(t);
  await h.startGoal();
  const before = structuredClone(h.entries);
  const text = "/skill:rush-issues #2";
  assert.deepEqual(await h.handlers.get("input")!({ source: "interactive", text }, h.ctx), { action: "handled" });
  await h.commands.get("goal")!.handler(text, h.ctx);
  assert.deepEqual(h.entries, before);
  await h.commands.get("goal")!.handler(`--replace ${text}`, h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx)?.objective, text);
  assert.deepEqual(h.userMessages, ["/skill:rush-issues #1", text]);
});

test("busy skill input is consumed, confirmed when settled and sent once", async t => {
  const h = setup(t);
  await h.startGoal();
  const before = structuredClone(h.entries);
  let idle = false;
  Object.assign(h.ctx, { hasUI: true, isIdle: () => idle });
  let prompts = 0;
  h.ctx.ui.confirm = async () => { prompts++; return true; };
  const text = "/skill:rush-issues #2";
  assert.deepEqual(await h.handlers.get("input")!({ source: "interactive", text }, h.ctx), { action: "handled" });
  assert.deepEqual(h.entries, before);
  assert.equal(prompts, 0);
  idle = true;
  await h.handlers.get("agent_settled")!({}, h.ctx);
  assert.equal(prompts, 1);
  assert.deepEqual(h.userMessages, ["/skill:rush-issues #1", text]);
  assert.equal(currentGoalSnapshot(h.ctx)?.objective, text);
});

test("a second busy request is visibly refused without displacing the first", async t => {
  const h = setup(t);
  await h.startGoal();
  let idle = false;
  Object.assign(h.ctx, { hasUI: true, isIdle: () => idle });
  h.ctx.ui.confirm = async () => true;
  await h.commands.get("goal")!.handler("/skill:rush-issues #2", h.ctx);
  assert.deepEqual(await h.handlers.get("input")!({ source: "rpc", text: "/skill:rush-issues #3" }, h.ctx), { action: "handled" });
  idle = true;
  await h.handlers.get("agent_settled")!({}, h.ctx);
  assert.ok(h.notices.some(message => message.includes("pending")));
  assert.deepEqual(h.userMessages, ["/skill:rush-issues #1", "/skill:rush-issues #2"]);
});

test("a queued workflow still starts if its predecessor completes before settlement", async t => {
  const h = setup(t);
  await h.startGoal();
  let idle = false;
  Object.assign(h.ctx, { hasUI: true, isIdle: () => idle });
  const text = "/skill:rush-issues #2";
  assert.deepEqual(await h.handlers.get("input")!({ source: "interactive", text }, h.ctx), { action: "handled" });
  await h.commands.get("goal")!.handler("complete", h.ctx);
  idle = true;
  await h.handlers.get("agent_settled")!({}, h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx)?.objective, text);
  assert.deepEqual(h.userMessages, ["/skill:rush-issues #1", text]);
});

test("a command during manual compaction can switch when Pi becomes idle without a model turn", async t => {
  const h = setup(t);
  await h.startGoal();
  let idle = false;
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  Object.assign(h.ctx, { hasUI: true, isIdle: () => idle, waitForIdle: () => ready });
  const confirm = t.mock.fn(async () => true);
  h.ctx.ui.confirm = confirm;
  const command = h.commands.get("goal")!.handler("after compaction", h.ctx);
  assert.equal(confirm.mock.callCount(), 0);
  idle = true;
  finish();
  await command;
  assert.equal(confirm.mock.callCount(), 1);
  assert.equal(currentGoalSnapshot(h.ctx)?.objective, "after compaction");
});

test("repeating a coordinator with auto-start off leaves its plan bound", async t => {
  const h = setup(t, "rush-release");
  await h.handlers.get("session_start")!({}, h.ctx);
  await h.commands.get("goal")!.handler("settings auto-run off", h.ctx);
  const request = { source: "interactive", text: "/skill:rush-release v1" };
  await h.handlers.get("input")!(request, h.ctx);
  h.bindPlan();
  assert.equal(currentGoalSnapshot(h.ctx), null);
  const entries = structuredClone(h.entries);
  assert.deepEqual(await h.handlers.get("input")!(request, h.ctx), { action: "handled" });
  assert.deepEqual(h.entries, entries);
});

test("branch navigation drops a queued switch even when both branches have the same Goal", async t => {
  const h = setup(t);
  await h.startGoal();
  Object.assign(h.ctx, { hasUI: true, isIdle: () => false });
  h.ctx.ui.confirm = async () => assert.fail("a stale request must not open a dialog");
  await h.commands.get("goal")!.handler("switch tasks", h.ctx);
  await h.handlers.get("session_tree")!({}, h.ctx);
  Object.assign(h.ctx, { isIdle: () => true });
  await h.handlers.get("agent_settled")!({}, h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx)?.objective, "/skill:rush-issues #1");
  assert.deepEqual(h.userMessages, ["/skill:rush-issues #1"]);
});

test("a confirmation cannot replace a Goal cleared while the dialog was open", async t => {
  const h = setup(t);
  await h.startGoal();
  Object.assign(h.ctx, { hasUI: true });
  h.ctx.ui.confirm = async () => { await h.commands.get("goal")!.handler("clear", h.ctx); return true; };
  await h.commands.get("goal")!.handler("new objective", h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx), null);
  assert.equal(h.userMessages.length, 1);
});

test("invoking rush-issues or resolve-issues with no goal binds one without re-running the skill", async (t) => {
  const h = setup(t);
  await h.handlers.get("session_start")?.({ reason: "startup" }, h.ctx);
  await h.commands.get("goal")!.handler("settings auto-run off", h.ctx);
  await h.handlers.get("input")?.({ source: "interactive", text: "/skill:rush-issues #300" }, h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx), null);
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  await h.commands.get("goal")!.handler("settings auto-run on", h.ctx);
  await h.handlers.get("input")?.({ source: "interactive", text: "  /skill:rush-issues #312 --fast  " }, h.ctx);
  const goal = currentGoalSnapshot(h.ctx);
  assert.equal(goal?.status, "active");
  assert.equal(goal?.objective, "/skill:rush-issues #312 --fast");
  assert.equal(goal?.command?.name, "skill:rush-issues");
  assert.equal(goal?.command?.source, "skill");
  assert.equal(currentWorkflowOwner(h.entries)?.name, "rush-issues");
  assert.deepEqual(h.userMessages, [], "the user's own message already runs the skill");

  await h.handlers.get("input")?.({ source: "interactive", text: "/skill:rush-issues #400" }, h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx)?.goalId, goal?.goalId, "an active goal is kept, not replaced");

  await h.commands.get("goal")?.handler("pause", h.ctx);
  await h.handlers.get("input")?.({ source: "interactive", text: "/skill:rush-issues #401" }, h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx)?.goalId, goal?.goalId, "a paused goal stays paused and is not replaced");
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "paused");
});

test("auto-bind skips other skills, synthetic input, and completed goals are replaced", async (t) => {
  const other = setup(t, "fixture");
  await other.handlers.get("session_start")?.({ reason: "startup" }, other.ctx);
  await other.handlers.get("input")?.({ source: "interactive", text: "/skill:fixture work" }, other.ctx);
  assert.equal(currentGoalSnapshot(other.ctx), null, "only the issue workflows bind a goal");

  const h = setup(t);
  await h.handlers.get("session_start")?.({ reason: "startup" }, h.ctx);
  await h.commands.get("goal")!.handler("settings auto-run on", h.ctx);
  await h.handlers.get("input")?.({ source: "extension", text: "/skill:rush-issues #1" }, h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx), null);
  await h.handlers.get("input")?.({ source: "interactive", text: "/skill:rush-issues #1" }, h.ctx);
  const first = currentGoalSnapshot(h.ctx);
  h.bindPlan();
  h.scheduler([FINISH]);
  await h.run("update_goal", { status: "complete" });
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "complete");
  await h.handlers.get("input")?.({ source: "interactive", text: "/skill:rush-issues #2" }, h.ctx);
  assert.notEqual(currentGoalSnapshot(h.ctx)?.goalId, first?.goalId);
  assert.equal(currentGoalSnapshot(h.ctx)?.status, "active");
});

test("human handoff requires no follow-up even after reload", async t => {
  const h = setup(t);
  await h.startGoal();
  saveVerifiedPlan(h, [HOLD, { id: "9", status: "succeeded" }], 28);
  h.scheduler([HANDOFF]);
  const before = h.userMessages.length;
  await h.handlers.get("agent_settled")!({}, h.ctx);
  assert.equal(currentGoalSnapshot(h.ctx)?.pauseReason, "handback");
  await h.handlers.get("session_start")!({ reason: "reload" }, h.ctx);
  t.mock.timers.tick(24 * 3600_000);
  assert.equal(h.userMessages.length, before);
  assert.match(h.text(await h.run("get_goal")), /Provide staging credentials/);
});

test("removing a sibling does not authorize a second send for an unchanged action", async t => {
  const h = setup(t);
  await h.startGoal();
  saveVerifiedPlan(h, [{ id: "2", status: "pending" }, { id: "9", status: "pending" }]);
  const actions = ["2", "9"].map(unit => ({ action: "start-review", unit, detail: "review" }));
  const before = h.userMessages.length;
  for (const due of [actions, actions.slice(1)]) {
    h.scheduler(due);
    await h.handlers.get("agent_start")!({}, h.ctx);
    await h.handlers.get("agent_end")!({ messages: [] }, h.ctx);
    await h.handlers.get("agent_settled")!({}, h.ctx);
    t.mock.timers.tick(600_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(h.userMessages.length, before + 1);
  }
});

test("a scheduler deadline rechecks work before sending one continuation", { timeout: 10000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });
  timersMocked.add(t);
  const h = setup(t);
  let activity: "idle" | "unverified" | "running" = "idle";
  let notify = () => {};
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  h.events.emit("pi-better-goal:register-provider", {
    id: "subagents", activityVersion: 1,
    onActivityChanged: (changed: () => void) => { notify = changed; return () => {}; },
    getActivity: () => ({
      providerId: "subagents", nextDeadline: null,
      coverage: activity === "unverified" ? "unverified" : "verified",
      items: activity === "running" ? [{ id: "worker", status: "running", active: true }] : [],
    }),
  });
  await h.startGoal();
  const waitingUntil = () => new Date(Date.now() + 600_000).toISOString();
  const waiting = () => h.scheduler([{ action: "wait", unit: "261", detail: `unit 261 is blocked (retry-ci); its next automatic attempt is at ${waitingUntil()}: keep a heartbeat` }]);
  const goalId = currentGoalSnapshot(h.ctx)!.goalId;
  const before = h.userMessages.length;

  for (const [cycle, interruption] of ["idle", "unverified", "running"].entries()) {
    saveVerifiedPlan(h, [{ id: "261", status: "blocked", blockedReason: "retry-ci", autoRetries: cycle }], cycle + 1);
    waiting();
    await h.handlers.get("agent_settled")?.({}, h.ctx);
    t.mock.timers.tick(120_000);
    if (interruption === "unverified" || interruption === "running") {
      activity = interruption;
      notify();
      await flush();
      activity = "idle";
      notify();
      await flush();
    }
    t.mock.timers.tick(479_999);
    await flush();
    assert.equal(h.userMessages.length, before + cycle, `${interruption}: nothing is sent before the stated time`);
    h.scheduler([{ action: "retry-blocked", unit: "261", detail: "retry CI" }]);
    const sent = new Promise<void>(resolve => { const off = h.events.on("test:sent", () => { if (typeof off === "function") off(); resolve(); }); });
    t.mock.timers.tick(1);
    await sent;
    assert.equal(h.userMessages.length, before + cycle + 1, `${interruption}: the wake sends one continuation at the deadline`);
    assert.match(h.userMessages.at(-1) ?? "", /Continue the existing goal/);
    await h.accept();
    await h.start();
    await h.handlers.get("agent_end")?.({ messages: [] }, h.ctx);
  }
  const state = currentContinuationState(h.ctx, goalId);
  assert.equal(state?.noProgressRetries ?? 0, 0);
  assert.notEqual(state?.blocked, true);
});

test("a wait with other due actions keeps the ordinary retry schedule", async (t) => {
  const h = setup(t);
  await h.startGoal();
  saveVerifiedPlan(h, [{ id: "261", status: "blocked" }, { id: "9", status: "pending" }]);
  const before = h.userMessages.length;
  h.scheduler([
    { action: "wait", unit: "261", detail: `its next automatic attempt is at ${new Date(Date.now() + 3_600_000).toISOString()}` },
    { action: "start-review", unit: "9", detail: "review it" },
  ]);
  await h.handlers.get("agent_settled")?.({}, h.ctx);
  t.mock.timers.tick(61_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(h.userMessages.length, before + 1, "other work due means the normal one-minute continuation");
});

test("waitUntil reads the earliest attempt time only when wait is the sole due action", () => {
  const wait = (iso: string): Due => ({ action: "wait", unit: "1", detail: `x; its next automatic attempt is at ${iso}: keep a heartbeat` });
  assert.equal(waitUntil([wait("2026-10-18T10:00:00.000Z"), wait("2026-10-18T09:00:00.000Z")]), Date.parse("2026-10-18T09:00:00.000Z"));
  assert.equal(waitUntil([wait("2026-10-18T10:00:00.000Z"), { action: "fill-slot", unit: "2", detail: "" }]), undefined);
  assert.equal(waitUntil([{ action: "wait", unit: "1", detail: "no time here" }]), undefined);
  assert.equal(waitUntil([]), undefined);
});
