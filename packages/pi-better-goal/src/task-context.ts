import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalSnapshot } from "./types.js";

/** Synchronous request bus shared with an installed `pi-better-harness` runtime. */
export const TASK_CONTEXT_EVENT = "pi-better-harness:task-context";

export type TaskContextAction = "saved" | "adopt" | "inspect" | "audit" | "continuation" | "start" | "bind" | "pause" | "resume" | "complete" | "edit" | "scope";

export const SCOPE_CHANGE_EVENT = "pi-better-goal:scope-change";
export interface InitialScopeRequest {
  kind: "initial";
  objective: string;
  terms: readonly string[];
  sourceRef?: string;
  refused?: string;
}
export interface BoundScopeRequest {
  kind: "bound";
  goalId: string;
  objective: string;
  addedCriteria: readonly string[];
  removedCriteria: readonly string[];
  removedBoundaries: readonly string[];
  addedOpenSteps: readonly { text: string; reopened: boolean }[];
  verificationSupport?: readonly string[];
  refused?: string;
}
export type ScopeChangeRequest = InitialScopeRequest | BoundScopeRequest;

export const OUTCOME_ACCEPTED_EVENT = "pi-better-harness:outcome-accepted";
export const DETACHED_STEP_COMPLETED_EVENT = "pi-better-harness:detached-step-completed";

/** Synchronous requests from the Todo panel. Only state is read on redraw. */
export const GOAL_PANEL_START_EVENT = "pi-better-goal:panel-start";
export type GoalPanelStartRequest =
  | { action: "probe"; available?: boolean }
  | { action: "start"; sessionId: string; objective: string; startedGoalId?: string }
  | { action: "state"; autoContinue?: boolean; held?: boolean; goalId?: string; canContinue?: boolean }
  | {
      action: "pause" | "resume" | "complete" | "cancel" | "details" | "edit" | "budget";
      sessionId: string;
      goalId: string;
      /** Objective text or a token count. An empty budget removes the limit. */
      value?: string;
      /** True when Goal accepted the action for this target. */
      handled?: boolean;
    };

export interface OutcomeAcceptedEvent {
  sessionId: string;
  /** The Goal extension fills this in synchronously for the update_todo reply. */
  feedback?: string;
  reopenedGoalId?: string;
  outcome: {
    objective: string;
    doneWhen?: readonly string[];
    status: string;
    goalId?: string;
    scopeSourceRef?: string;
  };
}

/** Only explicit, actionable outcomes qualify; prose and restored state do not. */
export function canStartGoalFromOutcome(value: unknown, reopenedGoal?: Pick<GoalSnapshot, "objective" | "command">): value is OutcomeAcceptedEvent["outcome"] {
  if (!value || typeof value !== "object") return false;
  const outcome = value as Partial<OutcomeAcceptedEvent["outcome"]>;
  const objective = typeof outcome.objective === "string" ? outcome.objective.trim() : "";
  const retainsCommand = reopenedGoal?.command && reopenedGoal.objective.trim() === objective;
  return outcome.status === "active" && outcome.goalId === undefined &&
    !!objective && (!objective.startsWith("/") || !!retainsCommand) &&
    (reopenedGoal !== undefined || (Array.isArray(outcome.doneWhen) && outcome.doneWhen.length > 0 &&
      outcome.doneWhen.every(item => typeof item === "string" && !!item.trim())));
}

/**
 * Mutable request. A present Harness runtime sets `enabled` to a boolean even
 * when Outcome & Todo is off. Without Harness the field stays undefined, which
 * lets Goal retain its standalone behavior.
 */
export interface TaskContextRequest {
  action: TaskContextAction;
  clearWorkflowGoal?: boolean;
  detachPlan?: boolean;
  auditHandled?: boolean;
  detachedTodoOpen?: boolean;
  savedGoal?: { objective: string; status: string; goalId?: string; reopenedGoalId?: string };
  handoffOwner?: string;
  manual?: boolean;
  status?: GoalSnapshot["status"];
  doneWhen?: readonly string[];
  scopeSourceRef?: string;
  openSteps?: readonly string[];
  /** Continuation only. Absent when there is no eligible stable-ID Todo. */
  readyStepIds?: string[];
  /** All unfinished steps, including blocked and in-progress work. */
  openStepIds?: string[];
  allStepsComplete?: boolean;
  /** The Goal delegated its checklist to the workflow checked by the completion gate. */
  workflowOwnsPlan?: boolean;
  /** Evidence retained by a finished workflow bound to this Goal. */
  evidence?: readonly { criterion: string; result: string }[];
  ledgerBlocker?: string;
  goalId?: string;
  /** Current widget width on a visual ownership inspection. */
  width?: number;
  /** Optional visual read of the calling panel's session. */
  displaySession?: ExtensionContext["sessionManager"];
  /** Display-only Goal. Null is a known absence. Undefined keeps the local fallback. */
  displayGoal?: GoalSnapshot | null;
  /** Goal trigger or edited objective; returned as the refined objective on audit. */
  objective?: string;
  /** Hooks authority: a present Harness runtime sets this even when Outcome & Todo is off. */
  enabled?: boolean;
  /**
   * Visual ownership. A Harness runtime sets this on `inspect` responses when
   * its combined Todo header is rendering the requested `goalId`. It is
   * independent of `enabled` and stays undefined without Harness, so Goal keeps
   * its standalone clock widget whenever that header does not own the goal.
   */
  display?: boolean;
}

/**
 * Emit one task-context request and return it so the caller can inspect the
 * Harness-owned `enabled` field after synchronous listeners run.
 */
export function requestTaskContext(
  pi: Pick<ExtensionAPI, "events">,
  action: TaskContextAction | { action: "audit"; workflowOwnsPlan: boolean }
    | { action: "pause"; clearWorkflowGoal: true; detachPlan: boolean },
  goal?: GoalSnapshot | null,
  width?: number,
  manual = false,
): TaskContextRequest {
  const request: TaskContextRequest = typeof action === "string" ? { action } : { ...action };
  if (manual) request.manual = true;
  if (width !== undefined) request.width = width;
  if (goal) {
    request.goalId = goal.goalId;
    if (action === "adopt") request.status = goal.status;
    if (action === "start" || action === "bind" || action === "adopt" || action === "edit") request.objective = goal.objective;
  }
  pi.events.emit(TASK_CONTEXT_EVENT, request);
  return request;
}

export function inspectTaskContextDisplay(pi: Pick<ExtensionAPI, "events">, ctx: ExtensionContext, width: number): TaskContextRequest {
  const request: TaskContextRequest = { action: "inspect", displaySession: ctx.sessionManager, width };
  pi.events.emit(TASK_CONTEXT_EVENT, request);
  return request;
}
