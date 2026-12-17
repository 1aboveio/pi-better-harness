import { execFile } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { EXTENSION_NAME } from "./types.js";
import { ISSUE_WORKFLOW_SKILLS, type WorkflowOwner } from "./workflow.js";

/** Branch entry the plan extension writes when it binds a workflow-owned task plan. */
export const WORKFLOW_PLAN_ENTRY = "pi-better-workflow-plan";
const WORKFLOW_ENTRY = "pi-better-workflow";
export const SCHEDULER_TIMEOUT_MS = 20_000;
// Live tree queries allow three 60-second attempts plus follow-ups; cached probes stay cheap.
const SCHEDULER_SYNC_TIMEOUT_MS = 240_000;
const DETAIL_LIMIT = 200;

/** Scheduler locations relative to the owner's skill directory, in precedence order. */
const SCHEDULER_SCRIPTS = [
  join("scripts", "next-actions.mjs"),
  join("..", "resolve-issues", "scripts", "next-actions.mjs"),
];

/** Units in these states are done; every other unit is unfinished work. */
const FINISHED_STATUSES = new Set(["succeeded", "cancelled", "canceled"]);
/** `humanItem` values 2-5 are genuine holds only a human can lift; item 1 is a decision the run takes itself. */
const HUMAN_HOLD_ITEMS = new Set([2, 3, 4, 5]);

export interface SchedulerAction {
  action: string;
  unit: string | null;
  detail: string;
}

export type SchedulerRun =
  | { ok: true; due: SchedulerAction[] }
  | { ok: false; reason: string };

/** A gate either lets the call through (optionally with a warning when it could not check) or refuses it. */
export type GateVerdict =
  | { allow: true; warning?: string }
  | { allow: false; message: string; due?: SchedulerAction[] };

interface EntryLike {
  type: string;
  customType?: string;
  data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The first next-actions scheduler the owner's skill ships, or undefined when it ships none. */
export function findScheduler(owner: WorkflowOwner): string | undefined {
  const skillDir = dirname(owner.path);
  for (const relative of SCHEDULER_SCRIPTS) {
    const candidate = join(skillDir, relative);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Missing or unreadable: try the next location.
    }
  }
  return undefined;
}

/**
 * The task-plan.json the session bound for `owner`, or undefined before a plan is bound.
 * Invoking a workflow skill again starts a new run, so a later owner entry drops the old binding.
 */
export function boundPlanEntry(entries: Iterable<EntryLike>, owner: WorkflowOwner, goalId?: string) {
  return resolvePlanBinding(entries, owner, goalId).plan;
}

export function ownsCurrentRun(entries: Iterable<EntryLike>, owner: WorkflowOwner, goalId: string) {
  return resolvePlanBinding(entries, owner, goalId).current;
}

function resolvePlanBinding(entries: Iterable<EntryLike>, owner: WorkflowOwner, goalId?: string) {
  let plan: { version: 1; kind: "set"; owner: string; path: string; runId?: string } | undefined;
  let ownsRun = false;
  let foundGoal = false;
  let displaced = false;
  let restoring: "plan" | "activation" | undefined;
  let handback: "paused" | "released" | "rebound" | undefined;
  for (const entry of entries) {
    if (displaced) {
      // Ignore other runs until an explicit resume replays this Goal's original
      // binding and activates the same Goal. A matching skill alone is insufficient.
      if (entry.type === "message") restoring = undefined;
      if (entry.type !== "custom" || !isRecord(entry.data)) continue;
      const data = entry.data;
      if (entry.customType === WORKFLOW_ENTRY) {
        restoring = data.version === 1 && data.kind === "set" && data.resumeGoalId === goalId &&
          isRecord(data.owner) && data.owner.name === owner.name && data.owner.path === owner.path
          ? (plan ? "plan" : "activation") : undefined;
      } else if (entry.customType === WORKFLOW_PLAN_ENTRY) {
        restoring = restoring === "plan" && data.version === 1 && data.kind === "set" &&
          data.owner === owner.name && data.path === plan?.path && data.runId === plan?.runId
          ? "activation" : undefined;
      } else if (entry.customType === EXTENSION_NAME && data.kind === "set" && isRecord(data.goal)) {
        if (data.goal.goalId !== goalId || data.goal.status === "complete") break;
        if (restoring === "activation" && data.goal.status === "active") displaced = false;
        restoring = undefined;
      }
      continue;
    }
    // resumeGoal records the owner and then activates the same Goal. A separate
    // invocation can bind the same skill, but cannot supply that Goal transition.
    if (handback === "rebound" && entry.type === "message") handback = "released";
    if (entry.type !== "custom" || !isRecord(entry.data)) continue;
    const data = entry.data;
    if (goalId && entry.customType === EXTENSION_NAME && data.kind === "set" && isRecord(data.goal)) {
      if (foundGoal && (data.goal.goalId !== goalId || data.goal.status === "complete")) break;
      if (data.goal.goalId === goalId) foundGoal = true;
      if (handback === "released") {
        if (data.goal.status === "paused" && data.goal.pauseReason === "handback") continue;
        break;
      }
      if (handback === "rebound") {
        if (data.goal.status !== "active") break;
        plan = undefined;
      }
      handback = foundGoal && data.goal.status === "paused" && data.goal.pauseReason === "handback" ? "paused" : undefined;
    }
    if (data.version !== 1) continue;
    if (entry.customType === WORKFLOW_ENTRY) {
      if (foundGoal && ownsRun && data.resumeGoalId === goalId && data.kind === "set") {
        displaced = true;
        handback = undefined;
        restoring = isRecord(data.owner) && data.owner.name === owner.name && data.owner.path === owner.path
          ? (plan ? "plan" : "activation") : undefined;
        continue;
      }
      if (handback === "paused" && ownsRun && data.kind === "clear") {
        handback = "released";
        continue;
      }
      if (handback === "released" || handback === "rebound") {
        handback = data.kind === "set" && isRecord(data.owner) && data.owner.name === owner.name && data.owner.path === owner.path
          ? "rebound" : "released";
        continue;
      }
      // A later invocation, even of the same skill, starts a different run.
      if (foundGoal && ownsRun && (data.kind === "set" || data.kind === "clear")) {
        displaced = true;
        continue;
      }
      if (data.kind === "clear") ownsRun = false;
      if (data.kind === "set") {
        ownsRun = isRecord(data.owner) && data.owner.name === owner.name && data.owner.path === owner.path;
        if (data.resumePlan !== true || !ownsRun) plan = undefined;
      }
    }
    if (entry.customType !== WORKFLOW_PLAN_ENTRY) continue;
    if (handback === "released") continue;
    if (handback === "rebound") { handback = "released"; continue; }
    if (data.kind === "clear") plan = undefined;
    else if (data.kind === "set" && data.owner === owner.name && typeof data.path === "string") {
      plan = { version: 1, kind: "set", owner: owner.name, path: data.path,
        ...(typeof data.runId === "string" && { runId: data.runId }) };
    }
  }
  const current = !goalId || (foundGoal && ownsRun && !handback && !displaced);
  return { plan: !goalId || (foundGoal && ownsRun) ? plan : undefined, current };
}

export function boundPlanPath(entries: Iterable<EntryLike>, owner: WorkflowOwner): string | undefined {
  return boundPlanEntry(entries, owner)?.path;
}

function parseSchedulerOutput(stdout: string): SchedulerRun {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: "the scheduler printed output that is not JSON" };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.due)) return { ok: false, reason: "the scheduler output has no due list" };
  const due: SchedulerAction[] = [];
  for (const item of parsed.due) {
    // A malformed entry could hide due work, so it invalidates the answer instead of being dropped.
    if (!isRecord(item) || typeof item.action !== "string") {
      return { ok: false, reason: "the scheduler output has a due entry without an action" };
    }
    due.push({
      action: item.action,
      unit: item.unit === null || item.unit === undefined ? null : String(item.unit),
      detail: typeof item.detail === "string" ? item.detail : "",
    });
  }
  return { ok: true, due };
}

/**
 * Runs the scheduler read-only (`--peek`) for a run directory. The scheduler exits 1 when actions
 * are due and 2 on a usage or plan error, so only the latter, a timeout, or bad output is a failure.
 */
export function runScheduler(script: string, runDir: string, timeoutMs = SCHEDULER_TIMEOUT_MS): Promise<SchedulerRun> {
  return executeScheduler(script, runDir, timeoutMs);
}

function executeScheduler(script: string, runDir: string, timeoutMs: number, live = false, cwd = runDir): Promise<SchedulerRun> {
  return new Promise((resolve) => {
    execFile("node", [script, "--run", runDir, "--slots", "1", "--peek", "--json", ...(live ? ["--sync"] : [])],
      { cwd, timeout: timeoutMs, encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          // An exit status of 1 means "actions due"; any other failure (exit 2, timeout, spawn error) is real.
          if ((error as { code?: unknown }).code !== 1) {
            if ((error as { killed?: unknown }).killed === true) {
              resolve({ ok: false, reason: `the scheduler timed out after ${timeoutMs} ms` });
              return;
            }
            const detail = String(stderr).trim().split("\n")[0] || error.message;
            resolve({ ok: false, reason: `the scheduler failed (${detail.slice(0, DETAIL_LIMIT)})` });
            return;
          }
        }
        resolve(parseSchedulerOutput(stdout));
      });
  });
}

async function settlementScheduler(script: string, runDir: string, timeoutMs?: number): Promise<SchedulerRun> {
  const cached = await runScheduler(script, runDir, timeoutMs);
  if (!cached.ok || cached.due.length !== 1 || cached.due[0]!.action !== "sync") return cached;

  // --peek suppresses seen bookkeeping, not syncRun's issue-tree write. Give the live
  // probe private inputs; keep cwd so relative workspace paths retain their meaning.
  const budget = timeoutMs ?? SCHEDULER_SYNC_TIMEOUT_MS;
  const startedAt = performance.now();
  const signal = AbortSignal.timeout(budget);
  let snapshot: string | undefined;
  try {
    snapshot = await mkdtemp(join(tmpdir(), "pi-goal-scheduler-"));
    for (const name of ["task-plan.json", "issue-tree.json", "next-actions-seen.json"]) {
      await copySchedulerRecord(join(runDir, name), join(snapshot, name), signal);
    }
    // next-actions reads top-level JSON records. Review checkout trees and worker
    // artifacts can be much larger and aren't inputs to the settlement decision.
    for (const name of ["reviews", "results"]) {
      signal.throwIfAborted();
      const source = join(runDir, name);
      const names = await readdir(source).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      if (!names.length) continue;
      const target = join(snapshot, name);
      await mkdir(target);
      for (const file of names) {
        if (file.endsWith(".json")) {
          await copySchedulerRecord(join(source, file), join(target, file), signal);
        }
      }
    }
    const remaining = budget - Math.ceil(performance.now() - startedAt);
    if (signal.aborted || remaining <= 0) return { ok: false, reason: `the live scheduler check timed out after ${budget} ms` };
    return await executeScheduler(script, snapshot, remaining, true, runDir);
  } catch (error) {
    if (signal.aborted) return { ok: false, reason: `the live scheduler check timed out after ${budget} ms` };
    return { ok: false, reason: `could not prepare the live scheduler check (${String(error).slice(0, DETAIL_LIMIT)})` };
  } finally {
    if (snapshot) await rm(snapshot, { recursive: true, force: true });
  }
}

async function copySchedulerRecord(source: string, target: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  try {
    const info = await stat(source);
    if (!info.isFile()) return;
    await writeFile(target, await readFile(source, { signal }), { signal });
    // Review mtimes tell the scheduler when the last round was written.
    await utimes(target, info.atime, info.mtime);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

interface PlannedRun {
  runDir: string;
  script: string;
  planPath: string;
}

/** The run a gate would check, or what it could not locate, so each gate decides how to report it. */
type RunLocation = PlannedRun | { missing: "scheduler" | "plan"; problem: string };

function locateRun(entries: Iterable<EntryLike>, owner: WorkflowOwner): RunLocation {
  const script = findScheduler(owner);
  if (!script) return { missing: "scheduler", problem: `${owner.name} ships no scheduler` };
  const plan = boundPlanPath(entries, owner);
  if (!plan) return { missing: "plan", problem: `no task plan is bound for ${owner.name} yet` };
  return { runDir: dirname(plan), script, planPath: plan };
}

function unchecked(warning: string): GateVerdict {
  return { allow: true, warning: `Warning: ${warning}. The gate is open so nothing deadlocks.` };
}

function describe(action: SchedulerAction): string {
  const detail = action.detail.length > DETAIL_LIMIT ? `${action.detail.slice(0, DETAIL_LIMIT)}...` : action.detail;
  return `- ${action.action}${action.unit ? ` (unit ${action.unit})` : ""}: ${detail}`;
}

/** Coordinators whose runs the resolve-issues scheduler drives, so only it can declare the run finished. */
function schedulerOwnsCompletion(owner: WorkflowOwner): boolean {
  return ISSUE_WORKFLOW_SKILLS.has(owner.name);
}

function unverifiedCompletion(owner: WorkflowOwner, problem: string, recovery: string): GateVerdict {
  return {
    allow: false,
    due: [],
    message: `Goal not marked complete: ${problem}, so the run's completion is not verified. ${recovery} ` +
      `The ${owner.name} workflow stays bound and the Goal stays active.`,
  };
}

/**
 * Completion is allowed only when the scheduler reports `finish` and nothing else is due. For the
 * issue workflows an unavailable plan or scheduler never counts as permission: the run has a
 * completion authority, and only that authority may declare it finished. Any other coordinator has
 * no scheduler to consult, so its gate keeps the fail-open warning that avoids deadlocking it.
 */
export async function completionGate(
  entries: Iterable<EntryLike>,
  owner: WorkflowOwner,
  options: { timeoutMs?: number } = {},
): Promise<GateVerdict> {
  const owned = schedulerOwnsCompletion(owner);
  const located = locateRun(entries, owner);
  if ("missing" in located) {
    if (!owned) return unchecked(`${located.problem}, so the run was not checked`);
    const recovery = located.missing === "plan"
      ? `Bind the run's task plan with update_todo({workflow:{path,revision}}), or rebind the run with /skill:${owner.name}, ` +
        "then call update_goal again once the scheduler reports finish."
      : `Restore the run's scheduler or rebind the run with /skill:${owner.name}, ` +
        "then call update_goal again once the scheduler reports finish.";
    return unverifiedCompletion(owner, located.problem, recovery);
  }
  const run = await settlementScheduler(located.script, located.runDir, options.timeoutMs);
  if (!run.ok) {
    const problem = `the ${owner.name} run could not be checked (${run.reason})`;
    if (!owned) return unchecked(problem);
    return unverifiedCompletion(owner, problem,
      `Fix the scheduler, or rebind the run with /skill:${owner.name} if its plan moved, ` +
      "then call update_goal again once the scheduler reports finish.");
  }
  const open = run.due.filter((action) => action.action !== "finish");
  if (open.length === 0 && run.due.length > 0) return { allow: true };
  if (open.length === 0) {
    // Nothing due means workers are still running, not that the run is done.
    return {
      allow: false,
      due: [],
      message: `Goal not marked complete: the ${owner.name} run's workers are still running; the scheduler has not reported finish. ` +
        "Wait for them, then call update_goal again once the scheduler reports finish.",
    };
  }
  return {
    allow: false,
    due: open,
    message: `Goal not marked complete: the ${owner.name} scheduler still has work due, so the run is not finished. ` +
      `Do the due actions, then call update_goal again once the scheduler reports finish.\n${open.map(describe).join("\n")}`,
  };
}

function readUnits(runDir: string): Array<Record<string, unknown>> | null {
  try {
    const plan: unknown = JSON.parse(readFileSync(join(runDir, "task-plan.json"), "utf8"));
    return isRecord(plan) && Array.isArray(plan.units) ? plan.units.filter(isRecord) : null;
  } catch {
    return null;
  }
}

/**
 * Releasing (pausing the goal) is allowed only for genuine human holds. Every unfinished unit must be
 * either quiet (the scheduler has nothing due for it) or blocked on human-decision item 2-5.
 */
export async function pauseGate(
  entries: Iterable<EntryLike>,
  owner: WorkflowOwner,
  options: { timeoutMs?: number } = {},
): Promise<GateVerdict> {
  const located = locateRun(entries, owner);
  if ("missing" in located) return unchecked(`${located.problem}, so the run was not checked`);
  const units = readUnits(located.runDir);
  if (!units) return unchecked(`could not read the ${owner.name} task plan`);
  const run = await settlementScheduler(located.script, located.runDir, options.timeoutMs);
  if (!run.ok) return unchecked(`could not check the ${owner.name} run (${run.reason})`);

  const refusals: string[] = [];
  const unfinished = new Set<string>();
  for (const unit of units) {
    const id = String(unit.id);
    const status = typeof unit.status === "string" ? unit.status : "";
    if (FINISHED_STATUSES.has(status)) continue;
    unfinished.add(id);
    const due = run.due.filter((action) => action.unit === id && action.action !== "finish");
    if (due.length === 0) continue;
    const humanHold = status === "blocked" && unit.blockedReason === "human-decision" &&
      typeof unit.humanItem === "number" && HUMAN_HOLD_ITEMS.has(unit.humanItem);
    if (humanHold) continue;
    refusals.push(status === "blocked" && typeof unit.blockedReason === "string"
      ? unit.blockedReason === "human-decision"
        ? `unit ${id} is blocked human-decision${unit.humanItem === undefined ? "" : ` item ${String(unit.humanItem)}`}; only items 2-5 are genuine holds, so decide it yourself (${due[0]!.action})`
        : `unit ${id} is blocked ${unit.blockedReason}; the run retries it itself (${due[0]!.action})`
      : `unit ${id} is ${status || "unfinished"} with ${due[0]!.action} due`);
  }
  for (const action of run.due) {
    if (action.action !== "finish" && (action.unit === null || !unfinished.has(action.unit))) {
      refusals.push(`${action.unit ? `unit ${action.unit}` : "the run"} has ${action.action} due: ${action.detail.slice(0, DETAIL_LIMIT)}`);
    }
  }
  if (refusals.length === 0) return { allow: true };
  return {
    allow: false,
    message: `Workflow not released: the ${owner.name} run still has work it can do itself, so the goal stays active.\n` +
      refusals.map((line) => `- ${line}`).join("\n"),
  };
}

/** The instant of the scheduler's `wait` heartbeat, when it is the only thing due. */
export function waitUntil(due: readonly SchedulerAction[]): number | undefined {
  if (due.length === 0 || due.some((action) => action.action !== "wait")) return undefined;
  const times = due.map((action) => {
    const match = /next automatic attempt is at (\d{4}-\d{2}-\d{2}T[0-9:.]+Z?)/.exec(action.detail);
    return match ? Date.parse(match[1]!) : Number.NaN;
  }).filter(Number.isFinite);
  return times.length > 0 ? Math.min(...times) : undefined;
}

export type OperationResumeSchedulerGate = { ok: true; waitUntil: number | undefined; isCurrent: () => boolean } | { ok: false; reason: string };

const admissionChecks = new WeakMap<object, Map<string, Promise<OperationResumeSchedulerGate>>>();

function admissionBinding(entries: Iterable<EntryLike>): string {
  return JSON.stringify(Array.from(entries).filter((entry) => entry.type === "custom"
    && (entry.customType === WORKFLOW_ENTRY || entry.customType === WORKFLOW_PLAN_ENTRY)));
}

function metadata(path: string): string {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

export function completionPlan(entries: Iterable<EntryLike>, owner: WorkflowOwner) {
  const plan = boundPlanEntry(entries, owner);
  return plan && { ...plan, revision: metadata(plan.path) };
}

/** Check scheduler inputs without walking the workers' workspaces. */
function admissionInputs({ script, runDir }: PlannedRun): string {
  const inputs = [script, ...["task-plan.json", "issue-tree.json", "next-actions-seen.json"].map((name) => join(runDir, name))];
  for (const name of ["reviews", "results"]) {
    const dir = join(runDir, name);
    inputs.push(dir);
    try {
      for (const file of readdirSync(dir).filter((file) => file.endsWith(".json")).sort()) inputs.push(join(dir, file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return JSON.stringify(inputs.map((path) => [path, metadata(path)]));
}

/**
 * Share pending evidence in one authority scope; a settled result is never cached.
 * The caller owns the scope and supplies its session/execution revision and live branch reader.
 */
export function operationResumeSchedulerGate(
  entries: Iterable<EntryLike>,
  owner: WorkflowOwner,
  options: { timeoutMs?: number; scope?: object; revision?: string; getEntries?: () => Iterable<EntryLike> } = {},
): Promise<OperationResumeSchedulerGate> {
  const branch = Array.from(entries);
  const located = locateRun(branch, owner);
  if ("missing" in located) return Promise.resolve({ ok: false, reason: `${located.problem}, so the run was not checked` });
  const scope = options.scope ?? owner;
  let checks = admissionChecks.get(scope);
  if (!checks) { checks = new Map(); admissionChecks.set(scope, checks); }
  const binding = admissionBinding(branch);
  const key = JSON.stringify([owner, located, binding, options.timeoutMs ?? SCHEDULER_TIMEOUT_MS, options.revision]);
  const pending = checks.get(key);
  if (pending) return pending;
  const check = (async (): Promise<OperationResumeSchedulerGate> => {
    try {
      const inputs = admissionInputs(located);
      const isCurrent = (): boolean => {
        try {
          const currentBranch = Array.from(options.getEntries?.() ?? (Array.isArray(entries) ? entries : branch));
          const current = locateRun(currentBranch, owner);
          return !("missing" in current) && current.script === located.script && current.runDir === located.runDir
            && current.planPath === located.planPath
            && admissionBinding(currentBranch) === binding
            && admissionInputs(located) === inputs;
        } catch { return false; }
      };
      const run = await runScheduler(located.script, located.runDir, options.timeoutMs);
      if (!run.ok) return { ok: false, reason: `Workflow admission evidence unavailable: ${run.reason}` };
      if (!isCurrent()) return { ok: false, reason: "Workflow admission inputs changed during the scheduler check" };
      return { ok: true, waitUntil: waitUntil(run.due), isCurrent };
    } catch (error) {
      return { ok: false, reason: `Workflow admission evidence unavailable: ${String(error).slice(0, DETAIL_LIMIT)}` };
    }
  })().finally(() => {
    checks.delete(key);
    if (checks.size === 0) admissionChecks.delete(scope);
  });
  checks.set(key, check);
  return check;
}

/** When the bound run next wants a continuation, or undefined when it is not only waiting. */
export async function schedulerWaitUntil(
  entries: Iterable<EntryLike>,
  owner: WorkflowOwner,
  options: { timeoutMs?: number } = {},
): Promise<number | undefined> {
  const located = locateRun(entries, owner);
  if ("missing" in located) return undefined;
  const run = await runScheduler(located.script, located.runDir, options.timeoutMs);
  return run.ok ? waitUntil(run.due) : undefined;
}
