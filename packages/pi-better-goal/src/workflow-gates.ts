import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

import { EXTENSION_NAME } from "./types.js";
import { currentWorkflowOwner, ISSUE_WORKFLOW_SKILLS, type WorkflowOwner } from "./workflow.js";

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
  wakeAt?: number | string;
  settlement?: unknown[];
  reviewHold?: { blockers: unknown; dependentUnits: unknown };
  prerequisites?: string[];
}

export type SchedulerRun =
  | { ok: true; due: SchedulerAction[]; activeWork?: string }
  | { ok: false; reason: string };

/** A gate either lets the call through (optionally with a warning when it could not check) or refuses it. */
export type GateVerdict =
  | { allow: true; warning?: string; humanNeed?: string; wake?: WorkflowWake }
  | { allow: false; message: string; due?: SchedulerAction[]; probeKey?: string; wake?: WorkflowWake };

export interface WorkflowWake {
  actions?: { key: string; reason: string }[];
  kind: "ready" | "human" | "wait" | "unknown";
  key?: string;
  reason: string;
  wakeAt?: number;
  humanNeed?: string;
  reviewSummary?: string;
  nextAction?: string;
  isCurrent: () => boolean;
  milestones?: { runId: string; revision: number; open: string[]; succeeded: string[] };
}

interface EntryLike {
  type: string;
  customType?: string;
  data?: unknown;
}

export interface WorkflowWakeOptions {
  previousProbe?: string;
  /** Atomically claim this key for the current Goal before the live check starts. */
  reserveProbe: (key: string) => boolean;
  force?: boolean;
  /** Supply a live branch reader when entries is a session snapshot. */
  getEntries?: () => Iterable<EntryLike>;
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
  const activeWork = parsed.busy ? "The scheduler reports active workers."
    : parsed.waiting && (!Array.isArray(parsed.waiting) || parsed.waiting.length > 0)
      ? "The scheduler reports outstanding waits or work queued for capacity." : undefined;
  const due: SchedulerAction[] = [];
  for (const item of parsed.due) {
    // A malformed entry could hide due work, so it invalidates the answer instead of being dropped.
    if (!isRecord(item) || typeof item.action !== "string" || !item.action.trim()) {
      return { ok: false, reason: "the scheduler output has a due entry without an action" };
    }
    const prerequisites = [item.issue, item.blocker, item.dependsOn, item.blockers].flat()
      .filter((value): value is string => typeof value === "string").sort();
    due.push({
      action: item.action,
      unit: item.unit === null || item.unit === undefined ? null : String(item.unit),
      detail: typeof item.detail === "string" ? item.detail : "",
      ...((typeof item.wakeAt === "string" || typeof item.wakeAt === "number") && { wakeAt: item.wakeAt }),
      ...(Array.isArray(item.settlement) && { settlement: item.settlement }),
      ...(item.action === "handoff" && item.reason === "review-handback" && item.resumeRequired === true &&
        { reviewHold: { blockers: item.blockers, dependentUnits: item.dependentUnits } }),
      ...(prerequisites.length > 0 && { prerequisites }),
    });
  }
  return { ok: true, due, ...(activeWork && { activeWork }) };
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
  return liveScheduler(script, runDir, timeoutMs);
}

async function liveScheduler(script: string, runDir: string, timeoutMs?: number): Promise<SchedulerRun> {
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
  runId?: string;
}

/** The run a gate would check, or what it could not locate, so each gate decides how to report it. */
type RunLocation = PlannedRun | { missing: "scheduler" | "plan"; problem: string };

function locateRun(entries: Iterable<EntryLike>, owner: WorkflowOwner): RunLocation {
  const script = findScheduler(owner);
  if (!script) return { missing: "scheduler", problem: `${owner.name} ships no scheduler` };
  const plan = boundPlanEntry(entries, owner);
  if (!plan) return { missing: "plan", problem: `no task plan is bound for ${owner.name} yet` };
  return { runDir: dirname(plan.path), script, planPath: plan.path, ...(plan.runId !== undefined && { runId: plan.runId }) };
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
  if (open.length === 0 && run.due.length > 0) {
    if (owned) {
      const plan = readPlan(join(located.runDir, "task-plan.json"));
      const outstanding = plan && outstandingCancelledAcceptance(plan, planUnits(plan) ?? []);
      if (outstanding) return unverifiedCompletion(owner, outstanding, "Recheck acceptance with the scheduler.");
    }
    return { allow: true };
  }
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

function readPlan(path: string): Record<string, unknown> | null {
  try {
    const plan: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(plan) ? plan : null;
  } catch {
    return null;
  }
}

function planUnits(plan: Record<string, unknown> | null): unknown[] | null {
  return Array.isArray(plan?.units) ? plan.units : Array.isArray(plan?.issues) ? plan.issues : null;
}

function humanNeed(unit: Record<string, unknown> | undefined): string | undefined {
  if (unit?.status !== "blocked" || unit.blockedReason !== "human-decision" ||
    typeof unit.humanItem !== "number" || !HUMAN_HOLD_ITEMS.has(unit.humanItem) ||
    typeof unit.humanNeed !== "string") return undefined;
  return unit.humanNeed.trim() || undefined;
}

function cancelled(unit: Record<string, unknown>): boolean {
  return unit.status === "cancelled" || unit.status === "canceled";
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function planActiveWork(rows: Iterable<unknown>): string | undefined {
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = String(row.id ?? row.issue);
    if (row.worker != null && row.worker !== "") return `Unit ${id} still has a worker recorded.`;
    if (row.acceptanceStatus !== "failed" && isRecord(row.acceptanceWait) && text(row.acceptanceWait.gate) && text(row.acceptanceWait.watch)) {
      return `Unit ${id} is awaiting ${row.acceptanceWait.gate} on watch ${row.acceptanceWait.watch}.`;
    }
  }
}

function handoffActivity(plan: Record<string, unknown>, rows: Iterable<unknown>): string | undefined {
  return planActiveWork(rows) ?? (Array.isArray(plan.excluded) ? planActiveWork(plan.excluded) : undefined);
}

function hasReviewOrSplit(units: unknown[]): boolean {
  return units.some(unit => isRecord(unit) && (unit.blockedReason === "review-handback" || cancelled(unit)));
}

function refusedHandoff(reason: string, wake?: WorkflowWake, probeKey?: string): GateVerdict {
  return { allow: false, message: `Workflow not released. The Goal stays active. ${reason} Recheck the bound workflow before requesting handoff.`,
    ...(wake && { wake }), ...(probeKey && { probeKey }) };
}

/**
 * A verified review stop or human decision pauses the Goal. Keep the same verdict as idle wake.
 */
export async function pauseGate(
  entries: Iterable<EntryLike>,
  owner: WorkflowOwner,
  options: { timeoutMs?: number; getEntries?: () => Iterable<EntryLike> } = {},
): Promise<GateVerdict> {
  const branch = Array.from(entries);
  const located = locateRun(branch, owner);
  if ("missing" in located) {
    const binding = schedulerOwnsCompletion(owner) && boundPlanEntry(branch, owner);
    const saved = binding && readPlan(binding.path);
    const rows = saved && planUnits(saved);
    if (saved && rows && (hasReviewOrSplit(rows) || handoffActivity(saved, rows))) return refusedHandoff(`${located.problem}.`);
    return unchecked(`${located.problem}, so the run was not checked`);
  }
  const current = workflowInputs(located, branch, options.getEntries ?? (() => Array.isArray(entries) ? entries : branch), owner);
  const plan = readPlan(join(located.runDir, "task-plan.json"));
  const units = planUnits(plan);
  if (!plan || !units) {
    if (schedulerOwnsCompletion(owner)) return refusedHandoff(`Could not read the ${owner.name} task plan.`);
    return unchecked(`could not read the ${owner.name} task plan`);
  }
  const evidence = current && readWorkflowEvidence(located, branch, owner, plan, units, current);
  const { run, probeKey } = evidence
    ? await checkWorkflowScheduler(evidence, undefined, options.timeoutMs)
    : { run: await settlementScheduler(located.script, located.runDir, options.timeoutMs), probeKey: undefined };
  if (evidence && !evidence.isCurrent()) {
    return { allow: false, message: "Workflow not released: the bound workflow inputs changed during the release check." };
  }
  const activeWork = handoffActivity(plan, units);
  if (!run.ok) {
    if (activeWork || hasReviewOrSplit(units)) return refusedHandoff(activeWork ?? run.reason);
    return unchecked(`could not check the ${owner.name} run (${run.reason})`);
  }
  const activity = run.activeWork ?? activeWork;
  const wake = evidence && classifyWorkflowWake(evidence, run.due, activity);
  if (wake?.kind === "human") return { allow: true, wake, humanNeed: wake.reason };
  const hasAction = run.due.some(action => !NON_ACTIONABLE.has(action.action));
  if (!hasAction) {
    const finishing = schedulerOwnsCompletion(owner) && run.due.length > 0 && run.due.every(action => action.action === "finish");
    const outstanding = finishing ? outstandingCancelledAcceptance(plan, units) : undefined;
    if (activity || outstanding || run.due.some(action => action.action === "handoff") || (!run.due.length && hasReviewOrSplit(units))) {
      return refusedHandoff(activity ?? (outstanding && `${outstanding}.`) ?? wake?.reason ?? "The scheduler handoff does not verify the blockers for every open item.",
        outstanding ? undefined : wake || undefined, probeKey);
    }
  }

  const refusals: string[] = [];
  const needs = new Map<string, string>();
  const byId = evidence?.units ?? new Map(units.filter(isRecord).map(unit => [String(unit.id), unit]));
  const reported = new Set<string>();
  for (const action of run.due) {
    if (action.action === "finish") continue;
    const id = action.unit;
    const unit = id === null ? undefined : byId.get(id);
    const status = typeof unit?.status === "string" ? unit.status : "";
    if (!unit || id === null || FINISHED_STATUSES.has(status)) {
      refusals.push(`${id ? `unit ${id}` : "the run"} has ${action.action} due: ${action.detail.slice(0, DETAIL_LIMIT)}`);
      continue;
    }
    // Older schedulers could report an unblock for a single held unit.
    const need = action.action === "unblock" ? humanNeed(unit) : undefined;
    if (need !== undefined && id !== null) {
      needs.set(id, need);
      continue;
    }
    if (reported.has(id)) continue;
    reported.add(id);
    refusals.push(status === "blocked" && typeof unit.blockedReason === "string"
      ? unit.blockedReason === "human-decision"
        ? `unit ${id} is blocked human-decision${unit.humanItem === undefined ? "" : ` item ${String(unit.humanItem)}`}; ${action.action} is still due (a human handoff requires item 2-5 and a named human need)`
        : `unit ${id} is blocked ${unit.blockedReason}; the run retries it itself (${action.action})`
      : `unit ${id} is ${status || "unfinished"} with ${action.action} due`);
  }
  if (refusals.length === 0) {
    if (activity) return refusedHandoff(activity, wake || undefined, probeKey);
    return { allow: true, ...(needs.size > 0 && { humanNeed: [...needs.values()].join("\n") }) };
  }
  return {
    allow: false,
    message: `Workflow not released: the ${owner.name} run still has work it can do itself, so the goal stays active.\n` +
      refusals.map((line) => `- ${line}`).join("\n"),
    ...(probeKey && { probeKey }),
    ...(wake && { wake }),
  };
}

/** The instant of the scheduler's `wait` heartbeat, when it is the only thing due. */
export function waitUntil(due: readonly SchedulerAction[]): number | undefined {
  if (due.length === 0 || due.some((action) => action.action !== "wait")) return undefined;
  const times = due.map((action) => {
    if (action.wakeAt !== undefined) return typeof action.wakeAt === "number" ? action.wakeAt : Date.parse(action.wakeAt);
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
function schedulerInputs({ script, runDir }: PlannedRun): string[] {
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
  return inputs;
}

function admissionInputs(located: PlannedRun): string {
  return JSON.stringify(schedulerInputs(located).map((path) => [path, metadata(path)]));
}

interface WorkflowEvidence {
  located: PlannedRun;
  plan: Record<string, unknown>;
  units: Map<string, Record<string, unknown>>;
  milestones: NonNullable<WorkflowWake["milestones"]>;
  isCurrent: () => boolean;
}

function workflowInputs(
  located: RunLocation, branch: EntryLike[], getEntries: () => Iterable<EntryLike>, owner: WorkflowOwner,
): (() => boolean) | undefined {
  try {
    const binding = admissionBinding(branch);
    const inputs = "missing" in located ? undefined : admissionInputs(located);
    return () => {
      try {
        if (admissionBinding(getEntries()) !== binding) return false;
        const script = findScheduler(owner);
        if ("missing" in located) return located.missing === "plan" ? script !== undefined : script === undefined;
        return script === located.script && admissionInputs(located) === inputs;
      } catch { return false; }
    };
  } catch { return undefined; }
}

function readWorkflowEvidence(
  located: PlannedRun, branch: EntryLike[], owner: WorkflowOwner, plan: Record<string, unknown>, rows: unknown[],
  isCurrent: () => boolean,
): WorkflowEvidence | undefined {
  const { runId, planPath, runDir } = located;
  const active = currentWorkflowOwner(branch);
  if (active?.name !== owner.name || active.path !== owner.path || !runId || runId !== basename(runDir) ||
    !isAbsolute(planPath) || basename(planPath) !== "task-plan.json") return undefined;
  try {
    if (typeof plan.planRevision !== "number" || !Number.isSafeInteger(plan.planRevision) || plan.planRevision < 0) return undefined;
    if (plan.runId !== undefined ? plan.runId !== runId : plan.runDir === undefined) return undefined;
    if (plan.runDir !== undefined && (typeof plan.runDir !== "string" || !isAbsolute(plan.runDir) ||
      realpathSync(plan.runDir) !== realpathSync(runDir))) return undefined;
    const units = new Map<string, Record<string, unknown>>();
    const open: string[] = [];
    const succeeded: string[] = [];
    for (const unit of rows) {
      if (!isRecord(unit) || (typeof unit.id !== "string" && typeof unit.id !== "number") ||
        !String(unit.id).trim() || typeof unit.status !== "string" || !unit.status.trim()) return undefined;
      const id = String(unit.id);
      if (units.has(id)) return undefined;
      units.set(id, unit);
      if (unit.status === "succeeded") succeeded.push(id);
      if (!FINISHED_STATUSES.has(unit.status)) open.push(id);
    }
    return { located, plan, units, isCurrent, milestones: { runId, revision: plan.planRevision, open: open.sort(), succeeded: succeeded.sort() } };
  } catch { return undefined; }
}

function semanticKey(prefix: string, value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item) => isRecord(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
  return `${prefix}:${createHash("sha256").update(canonical).digest("hex")}`;
}

async function schedulerProbeKey(evidence: WorkflowEvidence): Promise<string> {
  const { located, plan } = evidence;
  const { planRevision: _revision, updatedAt: _updated, ...schedulerPlan } = plan;
  const records: Array<[string, unknown]> = [];
  const { script, runDir } = located;
  for (const path of schedulerInputs(located)) {
    if (path === script || path === located.planPath || path === join(runDir, "next-actions-seen.json") ||
      path === join(runDir, "reviews") || path === join(runDir, "results")) continue;
    try {
      if (!(await stat(path)).isFile()) continue;
      const text = await readFile(path, "utf8");
      let value: unknown = text;
      try { value = JSON.parse(text); } catch { /* Keep malformed evidence in the input identity. */ }
      if (path === join(runDir, "issue-tree.json") && isRecord(value)) {
        const { fetchedAt: _fetched, ...tree } = value;
        value = tree;
      }
      records.push([path, value]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return semanticKey("workflow-probe", [located, await readFile(script, "utf8"), schedulerPlan, records]);
}

async function checkWorkflowScheduler(
  evidence: WorkflowEvidence, options?: WorkflowWakeOptions, timeoutMs?: number,
): Promise<{ run: SchedulerRun; probeKey?: string }> {
  const { script, runDir } = evidence.located;
  const cached = await runScheduler(script, runDir, timeoutMs);
  if (!cached.ok || cached.due.length !== 1 || cached.due[0]!.action !== "sync" || !evidence.isCurrent()) return { run: cached };
  let probeKey: string | undefined;
  try {
    const key = await schedulerProbeKey(evidence);
    if (!evidence.isCurrent()) return { run: cached };
    if (options && ((!options.force && options.previousProbe === key) || !options.reserveProbe(key))) {
      return { run: { ok: false, reason: "Live issue-tree evidence is unavailable for the current scheduler inputs. Retry manually to check again." } };
    }
    if (!evidence.isCurrent()) return { run: cached };
    probeKey = key;
    return { run: await liveScheduler(script, runDir, timeoutMs), probeKey };
  } catch (error) {
    return { run: { ok: false, reason: `Could not check live issue-tree evidence (${String(error).slice(0, DETAIL_LIMIT)})` },
      ...(probeKey && { probeKey }) };
  }
}

// Match the scheduler's explicit scope-removal contract against the bound plan.
function removedUnits(plan: WorkflowEvidence["plan"]): Set<unknown> {
  const decisions = Array.isArray(plan.decisions) ? plan.decisions.filter(isRecord) : [];
  const superseded = new Set(decisions.map(decision => decision.supersedes));
  const removed = new Set<unknown>();
  for (const { id, source, humanWords, changes, removedUnits: units } of decisions) {
    if (source === "user" && text(id) && text(humanWords) && text(changes) && !superseded.has(id) && Array.isArray(units)) {
      for (const unit of units) removed.add(unit);
    }
  }
  return removed;
}

function outstandingCancelledAcceptance(plan: WorkflowEvidence["plan"], units: unknown[]): string | undefined {
  const cancelledIds = units.filter(isRecord).filter(cancelled).map(unit => String(unit.id));
  if (!cancelledIds.length) return undefined;
  const removed = removedUnits(plan);
  const outstanding = cancelledIds.filter(id => !removed.has(id));
  if (outstanding.length) return `acceptance remains open for ${outstanding.map(id => `#${id}`).join(", ")}`;
}

function qualifiedIssueRef(value: unknown) {
  if (typeof value !== "string") return undefined;
  const ref = value.trim();
  return /^([^/\s#]+\/[^/\s#]+)#(\d+)$/.exec(ref) ??
    /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)\b/.exec(ref) ?? undefined;
}

/** Follow the scheduler's issue, ref, id order. Keep the raw ID for settlement. */
function excludedPrerequisiteId(item: Record<string, unknown>, id: string, repo?: string): string | undefined {
  for (const value of [item.issue, item.ref, item.id]) {
    if (value == null) continue;
    const text = String(value).trim();
    const qualified = qualifiedIssueRef(text);
    if (qualified && qualified[1] !== repo) return undefined;
    const digits = qualified?.[2] ?? (repo ? /^#?(\d+)$/.exec(text)?.[1] : undefined);
    if (digits === undefined) continue;
    const number = Number(digits);
    return Number.isSafeInteger(number) && number > 0 ? String(number) : undefined;
  }
  // A plan without a repository can still name an exclusion by a local number.
  return /^#\d+$/.test(id) ? id.slice(1) : undefined;
}

function handoffNeed(evidence: WorkflowEvidence, action: SchedulerAction): Pick<WorkflowWake, "reason" | "reviewSummary" | "nextAction"> | undefined {
  if (action.unit !== null || !action.settlement?.length) return undefined;
  const covered = new Map<string, string>();
  const needs: string[] = [];
  const roots = new Set<string>();
  const reviews: string[] = [];
  const dependents = new Map<string, unknown[]>();
  const acceptance = new Set<string>();
  const removed = removedUnits(evidence.plan);
  const excluded = new Map<string, Record<string, unknown>>();
  const excludedAliases = new Map<string, string>();
  if (action.reviewHold && Array.isArray(evidence.plan.excluded)) {
    const { specLocator, spec, specUrl } = evidence.plan;
    const repo = (qualifiedIssueRef(specLocator) ?? qualifiedIssueRef(spec) ?? qualifiedIssueRef(specUrl))?.[1];
    for (const item of evidence.plan.excluded) {
      if (!isRecord(item)) return undefined;
      const id = String(item.issue ?? item.id);
      if (excluded.has(id) || evidence.units.has(id)) return undefined;
      excluded.set(id, item);
      const bare = excludedPrerequisiteId(item, id, repo);
      if (bare !== undefined && bare !== id) {
        if (excludedAliases.has(bare) || evidence.units.has(bare)) return undefined;
        excludedAliases.set(bare, id);
      }
    }
  }
  for (const row of action.settlement) {
    if (!isRecord(row) || !text(row.unit) || !text(row.status) || covered.has(row.unit)) return undefined;
    covered.set(row.unit, row.status);
    const unit = evidence.units.get(row.unit);
    if (row.status === "delivered" || row.status === "removed") {
      if (unit && (row.status === "delivered" ? unit.status !== "succeeded" : !cancelled(unit) || !removed.has(row.unit))) return undefined;
      if (!unit && action.reviewHold) {
        const item = excluded.get(row.unit);
        if (!item || (row.status === "delivered"
          ? item.acceptanceStatus !== "passed" || !text(item.acceptanceEvidence)
          : !removed.has(row.unit))) return undefined;
      }
      continue;
    }
    const item = unit ?? excluded.get(row.unit);
    if (row.status !== "blocked" || !item || item.acceptanceWait ||
      (item.worker != null && item.worker !== "")) return undefined;
    const need = humanNeed(unit ?? { ...item, status: "blocked" });
    if (need) {
      roots.add(row.unit);
      needs.push(`Unit ${row.unit} (item ${String(item.humanItem)}): ${need}`);
    } else if (!action.reviewHold || !unit) return undefined;
    else if (unit.status === "blocked" && unit.blockedReason === "review-handback") {
      roots.add(row.unit);
      reviews.push(`#${row.unit}`);
    } else {
      if ((unit.status !== "pending" && unit.status !== "in-flight" && !cancelled(unit)) || !Array.isArray(unit.dependsOn)) return undefined;
      if (cancelled(unit)) acceptance.add(row.unit);
      dependents.set(row.unit, unit.dependsOn);
    }
  }
  for (const [id, unit] of evidence.units) if ((action.reviewHold || unit.status !== "succeeded") && !covered.has(id)) return undefined;
  if (!action.reviewHold) return needs.length ? { reason: `Workflow awaits human action:\n${needs.join("\n")}` } : undefined;
  const matches = (ids: unknown, expected: { size: number; has(id: string): boolean }) => Array.isArray(ids) && ids.length === expected.size &&
    new Set(ids).size === ids.length && ids.every(id => expected.has(id));
  if (!reviews.length || !matches(action.reviewHold.blockers, roots) || !matches(action.reviewHold.dependentUnits, dependents)) return undefined;
  for (const id of excluded.keys()) if (!covered.has(id) || excludedAliases.has(id)) return undefined;

  // Every open dependency must resolve to a verified root through the actual plan edges.
  const children = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  const edges = new Map<string, string>();
  for (const [id, parents] of dependents) {
    if (!parents.every(parent => text(parent) || Number.isSafeInteger(parent))) return undefined;
    const blocked: string[] = [];
    for (const parent of new Set(parents.map(String))) {
      if (roots.has(parent) || dependents.has(parent)) {
        blocked.push(parent);
        const downstream = children.get(parent) ?? [];
        downstream.push(id);
        children.set(parent, downstream);
      } else {
        const status = covered.get(parent);
        // Only a delivered exclusion can satisfy a bare prerequisite through this alias.
        const exclusion = excludedAliases.get(parent);
        if (status !== "delivered" && status !== "removed" && (exclusion === undefined || covered.get(exclusion) !== "delivered")) return undefined;
      }
    }
    if (!blocked.length) return undefined;
    remaining.set(id, blocked.length);
    edges.set(id, `#${id}${acceptance.has(id) ? " acceptance" : ""} depends on ${blocked.map(parent => `#${parent}`).join(", ")}.`);
  }
  const chain: string[] = [];
  for (const prerequisite of roots) {
    for (const child of children.get(prerequisite) ?? []) {
      const count = remaining.get(child)! - 1;
      if (count) remaining.set(child, count);
      else {
        remaining.delete(child);
        roots.add(child);
        chain.push(edges.get(child)!);
      }
    }
  }
  if (remaining.size) return undefined;
  const { succeeded, open } = evidence.milestones;
  const progress = `${succeeded.length}/${succeeded.length + open.length + acceptance.size} completed`;
  const reviewSummary = `Review stopped on ${reviews.join(", ")} · ${dependents.size} dependent task${dependents.size === 1 ? "" : "s"} blocked · ${progress}`;
  const recheck = [...acceptance].map(id => `#${id}`).join(", ");
  return { reviewSummary, reason: [reviewSummary, ...chain, ...needs].join("\n"), ...(recheck && {
    nextAction: `Use /goal resume to address the review findings on ${reviews.join(", ")}, then recheck acceptance for ${recheck} once its dependencies clear.`,
  }) };
}

const NON_ACTIONABLE = new Set(["handoff", "finish", "wait", "sync"]);

function actionIdentity(evidence: WorkflowEvidence, { action, unit, detail, prerequisites: reported }: SchedulerAction): string {
  const row = unit === null ? undefined : evidence.units.get(unit);
  const dependencies = Array.isArray(row?.dependsOn) ? row.dependsOn.map(String).sort() : [];
  const parents = Array.isArray(row?.stacksOn) ? row.stacksOn.map(String) : [];
  const prerequisites = [...new Set([...dependencies, ...parents])].map((id) => {
    const parent = evidence.units.get(id);
    return [id, parent?.status, parent?.stage, parent?.headSha];
  });
  // The scheduler prints these record identities in its instructions. Ignore prose and elapsed time.
  const records = [...new Set(detail.match(/(?:reviews|results)\/[^\s"';,()]+\.json\b|\bround \d+\b/g) ?? [])].sort();
  const retry = action === "retry-blocked" ? [row?.blockedReason, row?.blockedAt, row?.autoRetries ?? 0] : [];
  const owner = row?.implementationOwner;
  const implementation = action.startsWith("owner-") && isRecord(owner) ? [owner.sessionId, owner.runId, owner.kind] : null;
  return JSON.stringify([action, unit, row?.headSha, row?.pr, row?.worker, implementation,
    dependencies, parents, prerequisites, reported, records, retry]);
}

function classifyWorkflowWake(evidence: WorkflowEvidence, due: SchedulerAction[], activeWork?: string): WorkflowWake {
  const { located, isCurrent, milestones } = evidence;
  const run = [located.planPath, located.runId];
  const wake = { isCurrent, milestones };
  if (due.length === 1 && due[0]!.action === "handoff") {
    if (activeWork) return { ...wake, kind: "unknown", reason: activeWork };
    const need = handoffNeed(evidence, due[0]!);
    return need ? { ...wake, kind: "human", ...need, humanNeed: need.reason }
      : { ...wake, kind: "unknown", reason: "The scheduler handoff does not verify the blockers for every open item." };
  }
  const actionable = due.filter((action) => !NON_ACTIONABLE.has(action.action));
  if (actionable.length > 0) {
    const actions = actionable.map(action => ({ key: semanticKey("workflow-ready", [run, actionIdentity(evidence, action)]), reason: describe(action) }));
    return { ...wake, kind: "ready", key: actions[0]!.key, actions,
      reason: actionable.map(describe).join("\n") };
  }
  if (due.length === 1 && due[0]!.action === "finish" && due[0]!.unit === null) {
    return { ...wake, kind: "ready", key: semanticKey("workflow-audit", run), reason: "The scheduler reports finish. Audit the Goal before requesting completion." };
  }
  if (due.some((action) => action.action === "sync")) {
    return { ...wake, kind: "unknown", reason: `Live issue-tree evidence is unavailable. ${due.filter((action) => action.action === "sync").map(describe).join("\n")}` };
  }
  const wakeAt = waitUntil(due);
  if (wakeAt !== undefined && wakeAt > Date.now()) {
    return { ...wake, kind: "wait", wakeAt, reason: "The scheduler is waiting for its next automatic attempt.",
      isCurrent: () => Date.now() < wakeAt && isCurrent() };
  }
  if (due.length === 0) return { ...wake, kind: "wait", reason: "The scheduler reports no work due." };
  return { ...wake, kind: "unknown", reason: "The scheduler reports no actionable work or verified retry deadline." };
}

/** Read the bound run for automatic continuation. The caller owns probe reservations and wake consumption. */
export async function workflowWake(
  entries: Iterable<EntryLike>, owner: WorkflowOwner, options: WorkflowWakeOptions,
): Promise<WorkflowWake> {
  const branch = Array.from(entries);
  const located = locateRun(branch, owner);
  const unknown = (reason: string, isCurrent = () => false): WorkflowWake => ({ kind: "unknown", reason, isCurrent });
  const current = workflowInputs(located, branch, options.getEntries ?? (() => Array.isArray(entries) ? entries : branch), owner);
  if ("missing" in located) return unknown(located.problem, current);
  const plan = readPlan(located.planPath);
  const rows = planUnits(plan);
  const evidence = plan && rows && current && readWorkflowEvidence(located, branch, owner, plan, rows, current);
  if (!evidence) return unknown(`Could not verify the bound ${owner.name} task plan.`, current);
  const { run } = await checkWorkflowScheduler(evidence, options);
  if (!evidence.isCurrent()) return unknown("The bound workflow inputs changed during the scheduler check.");
  if (!run.ok) return { kind: "unknown", reason: run.reason, isCurrent: evidence.isCurrent };
  const activeWork = run.activeWork ?? (run.due.length === 1 && run.due[0]!.action === "handoff"
    ? handoffActivity(plan, rows) : undefined);
  return classifyWorkflowWake(evidence, run.due, activeWork);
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
