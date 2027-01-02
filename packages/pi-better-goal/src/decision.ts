import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hasUnverifiedActivity } from "./activity.js";
import { dispatchDecision, readDispatch } from "./dispatch-receipt.js";
import { reconstructGoalSnapshot, reconstructContinuationState, type ContinuationState } from "./goal-state.js";
import { EXTENSION_NAME, type ActivitySnapshot, type GoalSnapshot } from "./types.js";
import { ordinaryCause, wakeState } from "./wake.js";

export const GOAL_DECISION_ENTRY = "pi-better-goal:decision";
export const GOAL_DECISION_CHANGED = "pi-better-goal:decision-changed";
export const GOAL_DECISION_WORK_CHANGED = "pi-better-goal:decision-work-changed";
export const GOAL_DECISION_WORK = "pi-better-goal:decision-work";
const INSPECT = "pi-better-goal:decision-inspect";

export type GoalDecisionState = "running" | "waiting" | "recovering" | "needs-input" | "stalled" | "paused" | "complete";
export interface GoalActionView {
  task: string;
  reason: string;
  nextAction: string;
}
export interface DecisionView {
  state: GoalDecisionState;
  reason: string;
  owner: string;
  nextAction: string;
  actionKey?: string;
  waitUntil?: number;
  handoffRefused?: true;
}
export interface GoalDecision extends DecisionView {
  resume?: ResumeOptions;
  goalId: string;
  revision: number;
  actions: readonly GoalActionView[];
}
export interface ResumeOptions {
  planRevision: number;
  // Unselected actions can disappear from the scheduler's current due list.
  manualKeys?: string[];
  choices: { key: string; reason: string; manual?: true }[];
  approvals: string[];
  requireChoice: boolean;
}
export interface DecisionWork {
  actions: readonly GoalActionView[];
  task?: Parameters<typeof ordinaryCause>[1];
}
export interface DecisionWorkRequest {
  session: ExtensionContext["sessionManager"];
  goalId: string;
  work?: DecisionWork;
}
export interface DecisionEvidence {
  resume?: ResumeOptions | undefined;
  continuation?: ContinuationState | null;
  autoContinue: boolean;
  foreground?: boolean;
  activity?: ActivitySnapshot | null;
  dispatch?: DecisionView | undefined;
  check?: string | undefined;
  observation?: DecisionView | undefined;
  work?: DecisionWork | undefined;
  completionSource?: "command" | "tool" | "runtime" | undefined;
}

/** A settled handback names the current prerequisite while the retry cap stays in effect. */
function acceptedHandback(goal: GoalSnapshot, continuation?: ContinuationState | null): DecisionView | undefined {
  if (goal.status !== "paused" || goal.pauseReason !== "handback") return;
  if (goal.reviewSummary) {
    const detail = continuation?.wake?.reason;
    return {
      state: "stalled",
      reason: detail?.startsWith(`${goal.reviewSummary}\n`) ? detail : goal.reviewSummary,
      owner: goal.workflowBinding?.name ?? "Current session",
      nextAction: "Review the findings before using /goal resume.",
    };
  }
  if (goal.handbackNeed) {
    return { state: "needs-input", reason: goal.handbackNeed, owner: "You", nextAction: goal.handbackNeed };
  }
}

/** Presentation only. Every input is already observed by its owner. */
export function projectGoalDecision(goal: GoalSnapshot, evidence: DecisionEvidence): Omit<GoalDecision, "revision"> {
  const owner = goal.workflowBinding?.name ?? "Current session";
  const { continuation, observation, dispatch, work } = evidence;
  const reason = continuation?.wake?.reason;
  const actions = work?.actions ?? [];
  const view = (state: GoalDecisionState, reason: string, nextAction: string, actor = owner): DecisionView =>
    ({ state, reason, owner: actor, nextAction });
  const ordinary = !goal.workflowBinding && !observation
    ? ordinaryCause(wakeState(continuation?.wake), work?.task ?? { action: "continuation" }) : undefined;
  const fresh = ordinary && !continuation?.wake?.used.includes(ordinary.key) ? ordinary : undefined;
  const handback = acceptedHandback(goal, continuation);
  let result: DecisionView;
  if (goal.status === "complete") {
    result = view("complete", evidence.completionSource === "command" ? "Completed by the user." : "Goal completion accepted.", "Review the delivered results.");
  } else if (evidence.check) {
    const next = goal.status === "budgetLimited" ? "The token budget hold remains in effect during the check."
      : goal.status === "paused" ? "The Goal remains paused during the check."
      : continuation?.blocked ? "Automatic continuation remains on hold during the check."
      : "Wait for the check result. Inspect the original binding if it fails.";
    result = view("recovering", evidence.check, next);
  } else if (goal.status === "budgetLimited") {
    result = view("paused", "Token budget exhausted.", goal.command ? "Use the original command to review budget options." : "Set a higher token budget before resuming.", "You");
  } else if (goal.status === "paused" && goal.pauseReason !== "handback") {
    result = observation?.state === "stalled" ? observation : view("paused", goal.pauseReason === "interrupt" ? "Paused after interruption." : "Goal paused.", "Use /goal resume.", "You");
  } else if (handback) {
    result = handback;
  } else if (continuation?.blocked) {
    result = view("paused", reason || "Automatic continuation limit reached.", "Review outstanding work, then use /goal resume.", "You");
  } else if (goal.status === "paused") {
    result = (observation?.handoffRefused ? undefined : observation) ?? (reason
      ? view("needs-input", reason, reason, "You")
      : view("stalled", "Workflow handed back unfinished work.", "Review the handoff before using /goal resume."));
  } else if (observation?.handoffRefused) {
    result = observation;
  } else if (dispatch) {
    result = dispatch;
  } else if (evidence.foreground) {
    result = view("running", "Foreground execution started.", "Continue the current Goal work.");
  } else if (observation?.state === "needs-input") {
    result = observation;
  } else if (evidence.activity && !hasUnverifiedActivity(evidence.activity) && evidence.activity.backgroundRunning) {
    const active = evidence.activity.providers.flatMap(provider => provider.items.filter(item => item.active && !item.unhealthy));
    result = active.length ? view("waiting", `Waiting for ${active.map(item => item.id).join(", ")}.`,
      `Inspect their results in the owning session when they settle.`) : view("stalled", "Background supervision is unverified.", "Check the original operations.");
  } else if (evidence.activity && hasUnverifiedActivity(evidence.activity)) {
    result = view("stalled", "Background observation is unavailable. Existing operations may still be running.", "Check the original operations.");
  } else if (observation) {
    result = observation;
  } else if (evidence.resume?.choices.length && (!evidence.autoContinue || evidence.resume.choices.every(choice => choice.manual))) {
    result = view("paused", evidence.autoContinue ? "The remaining actions require your choice." : "Automatic continuation is off.",
      "Use /goal resume to choose the next action.", "You");
  } else if (fresh) {
    result = { ...view(evidence.autoContinue ? "stalled" : "paused",
      evidence.autoContinue ? "Next action is ready and has no acceptance receipt yet." : "Automatic continuation is off.",
      evidence.autoContinue ? fresh.reason : `/goal resume · ${fresh.reason}`, evidence.autoContinue ? owner : "You"), actionKey: fresh.key };
  } else {
    result = view("stalled", reason || "No executable next action or verified wait is recorded.", actions[0]?.nextAction ?? "Inspect the outstanding Goal work.");
  }
  const resume = goal.status !== "complete" && evidence.resume;
  const used = continuation?.wake?.used;
  if (resume && used?.length && resume.choices.length) {
    const consumed = new Set(used);
    const choices = resume.choices.filter(choice => !consumed.has(`workflow:${choice.key}`));
    if (choices.length !== resume.choices.length) {
      return { goalId: goal.goalId, ...result, actions, resume: { ...resume, choices } };
    }
  }
  return { goalId: goal.goalId, ...result, actions: goal.status === "complete" ? [] : actions,
    ...(resume && { resume }) };
}

export function describeGoalDecision(decision: GoalDecision): string[] {
  const resume = decision.resume;
  return [
    `Status: ${decision.state}`,
    `Reason: ${decision.reason}`,
    `Owner: ${decision.owner}`,
    `Next: ${decision.nextAction}`,
    ...(resume?.choices.length ? [resume.requireChoice ? "Choose one action with /goal resume. Only that action will continue." : "Available with /goal resume:",
      ...resume.choices.map(choice => choice.reason)] : []),
    ...(resume?.approvals.map(need => `Awaiting your decision: ${need}`) ?? []),
    ...decision.actions.map(action => `${action.task} · ${action.nextAction} · ${action.reason}`),
  ];
}

const layouts = new WeakMap<GoalDecision, { width: number; lines: string[] }>();

/** Both TUI surfaces reuse the layout until the decision or terminal width changes. */
export function renderGoalDecision(decision: GoalDecision, width: number, wrap: (line: string, width: number) => string[]): readonly string[] {
  const cached = layouts.get(decision);
  if (cached?.width === width) return cached.lines;
  const lines = describeGoalDecision(decision).flatMap(line => wrap(line, width));
  layouts.set(decision, { width, lines });
  return lines;
}

interface DecisionInspection { session: ExtensionContext["sessionManager"]; goalId: string | undefined; decision?: GoalDecision | undefined }

export function readGoalDecision(pi: Pick<ExtensionAPI, "events">, ctx: ExtensionContext, goalId?: string): GoalDecision | undefined {
  const request: DecisionInspection = { session: ctx.sessionManager, goalId };
  pi.events.emit(INSPECT, request);
  return request.decision;
}

export function onGoalDecisionRead(pi: Pick<ExtensionAPI, "events">, read: (session: ExtensionContext["sessionManager"], goalId?: string) => GoalDecision | undefined) {
  return pi.events.on(INSPECT, value => {
    const request = value as DecisionInspection | undefined;
    if (request?.session) request.decision = read(request.session, request.goalId);
  });
}

interface EntryLike { type: string; customType?: string; data?: unknown }

export function recordedGoalDecision(value: unknown): GoalDecision | undefined {
  const record = value as { version?: number; decision?: GoalDecision } | undefined;
  const decision = record?.decision;
  const resume = decision?.resume;
  if (resume !== undefined && (!resume || !Number.isSafeInteger(resume.planRevision) || typeof resume.requireChoice !== "boolean" ||
      (resume.manualKeys !== undefined && (!Array.isArray(resume.manualKeys) || !resume.manualKeys.every(key => typeof key === "string"))) ||
      !Array.isArray(resume.approvals) || !resume.approvals.every(text => typeof text === "string") ||
      !Array.isArray(resume.choices) || !resume.choices.every(choice => choice && typeof choice.key === "string" && typeof choice.reason === "string"))) return;
  if (record?.version === 1 && decision && Number.isSafeInteger(decision.revision) && typeof decision.goalId === "string" &&
      ["running", "waiting", "recovering", "needs-input", "stalled", "paused", "complete"].includes(decision.state) &&
      [decision.owner, decision.reason, decision.nextAction].every(text => typeof text === "string") &&
      Array.isArray(decision.actions) && decision.actions.every(action => action && [action.task, action.reason, action.nextAction].every(text => typeof text === "string"))) return decision;
}

/** Replay one saved branch without a runtime, scheduler, or writer. */
export function replayGoalDecision(entries: readonly EntryLike[], autoContinue = true) {
  const goal = reconstructGoalSnapshot(entries);
  if (!goal) return;
  const continuation = reconstructContinuationState(entries, goal.goalId);
  let recorded: GoalDecision | undefined;
  let completionSource: DecisionEvidence["completionSource"];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "custom") continue;
    if (!recorded && entry.customType === GOAL_DECISION_ENTRY) {
      const decision = recordedGoalDecision(entry.data);
      if (decision?.goalId === goal.goalId) recorded = decision;
    }
    if (entry.customType !== EXTENSION_NAME && entry.customType !== "pi-codex-goal") continue;
    const data = entry.data as { kind?: string; source?: DecisionEvidence["completionSource"] } | undefined;
    if (data?.kind === "clear") break;
    if (data?.kind === "set") { completionSource = data.source; break; }
  }
  const handback = acceptedHandback(goal, continuation);
  const receipt = readDispatch(entries, goal.goalId);
  const dispatch = receipt?.phase === "settled" ? undefined : receipt;
  const staleDispatchDecision = receipt?.phase === "settled" && recorded?.actionKey === receipt.actionKey;
  const projected = projectGoalDecision(goal, { continuation, autoContinue, completionSource, resume: recorded?.resume,
    ...(dispatch && { dispatch: dispatchDecision(dispatch, false, goal.workflowBinding?.name ?? "Current session") }) });
  const decision = handback || staleDispatchDecision || (dispatch && goal.status === "active")
    ? { ...projected, actions: recorded?.actions ?? projected.actions, revision: recorded?.revision ?? 0 }
    : recorded ?? { ...projected, revision: 0 };
  return { goal, continuation, completionSource, recorded, dispatch, decision,
    legacy: { status: goal.status, pauseReason: goal.pauseReason, wakeReason: continuation?.wake?.reason,
      nextAction: continuation?.wake?.nextAction, used: continuation?.wake?.used ?? [] } };
}
