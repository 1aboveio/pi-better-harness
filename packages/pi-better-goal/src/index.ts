import { withHarnessCommands } from "./shared-harness-commands.ts";
import type { CustomEditor, ExtensionAPI, ExtensionCommandContext, ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { isKeyRelease, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { readFileSync } from "node:fs";
import { Type } from "typebox";
import { commandAvailable, commandInvocation, resolveGoalCommand } from "./command-binding.js";
import { goalPreferencesPath, readGoalPreferences, writeGoalPreference, type GoalPreferences } from "./preferences.js";
import { createGoalSettingsPage } from "./settings-page.js";
import { createBranchProjection } from "./display-branch.js";
import { randomUUID } from "node:crypto";
import { OPERATION_RESUME_ADMISSION, operationOwnerMatches, type OperationResumeRequest } from "./operation-admission.js";
import { dispatchDecision, dispatchMarker, dispatchMessageId, GOAL_DISPATCH_ENTRY, readDispatch, type DispatchReceipt } from "./dispatch-receipt.js";

import {
  collectActivitySnapshot,
  hasUnverifiedActivity,
  planBackgroundDrainWake,
  summarizeActiveBackground,
  terminalAttentionSignature,
  type BackgroundDrainTracker,
} from "./activity.js";
import {
  continuationStateEntry,
  createContinuationState,
  createGoalSnapshot,
  currentContinuationState,
  currentGoalSnapshot,
  goalClearEntry,
  goalSetEntry,
  goalWithStatus,
  reconstructDisplayGoal,
  validateObjective,
  validateTokenBudget,
  type GoalEntrySource,
  type ContinuationState,
} from "./goal-state.js";
import { describeGoalDecision, GOAL_DECISION_CHANGED, GOAL_DECISION_ENTRY, GOAL_DECISION_WORK, GOAL_DECISION_WORK_CHANGED,
  onGoalDecisionRead, projectGoalDecision, renderGoalDecision, replayGoalDecision, type DecisionEvidence, type DecisionView,
  type DecisionWorkRequest, type GoalDecision } from "./decision.js";
import { continuationEvidence, type ContinuationEvidence } from "./continuation.js";
import { currentPermissionHold, logicalPermissionBlockerKey, MAX_PERMISSION_BLOCKERS, MAX_PERMISSION_RECORDS, permissionGapRecord, permissionHoldRecord, reportedPermissionBlockers, reportedPermissionGap, type PermissionHold } from "./permission-hold.js";
import { createGoalGuidancePublisher } from "./prompt.js";
import { observeGoalStall } from "./stall.js";
import {
  flattenObjectiveForRail,
  goalClockRefreshDelayMs,
  goalTiming,
  isGoalClockVisible,
  renderGoalClockLine,
} from "./goal-clock.js";
import { createRenderScheduler } from "./shared-render-scheduler.js";
import { initializeNavigatorPanels, setNavigatorPanel } from "./shared-navigator-panels.js";
import { collectSubagentActivity } from "./subagents.js";
import { currentWorkflowOwner, restoredWorkflowMatches, ISSUE_WORKFLOW_SKILLS, skillCommandName, workflowEntry, workflowOwnerFromSkill, WORKFLOW_ENTRY_TYPE } from "./workflow.js";
import { boundPlanEntry, WORKFLOW_PLAN_ENTRY, SCHEDULER_TIMEOUT_MS, completionGate, ownsCurrentRun, completionPlan, pauseGate, workflowWake, operationResumeSchedulerGate, type WorkflowWake } from "./workflow-gates.js";
import { creditMilestones, ordinaryCause, wakeState, type Cause } from "./wake.js";
import { workflowRehydrateMessage, WORKFLOW_REHYDRATE_MESSAGE_TYPE } from "./rehydrate.js";
import { canStartGoalFromOutcome, DETACHED_STEP_COMPLETED_EVENT, GOAL_PANEL_START_EVENT, type GoalPanelStartRequest, inspectTaskContextDisplay, OUTCOME_ACCEPTED_EVENT, requestTaskContext, type OutcomeAcceptedEvent } from "./task-context.js";
import {
  EVENT_ACTIVITY,
  sessionIdleEvent,
  type SessionIdleInspection,
  type SessionIdleState,
  EVENT_READY,
  EVENT_REGISTER_PROVIDER,
  EVENT_TERMINAL_ATTENTION,
  EXTENSION_NAME,
  EXTENSION_VERSION,
  type ActivitySnapshot,
  type BackgroundActivityProvider,
  type BackgroundWorkItem,
  type BackgroundProviderSnapshot,
  type GoalSnapshot,
} from "./types.js";

const POLL_INTERVAL_MS = 2_000;
const IDLE_RECHECK_DELAY_MS = 1_000;
const DEFAULT_IDLE_CONTINUATION_DELAY_MS = 60_000;
const DEFAULT_MAX_NO_PROGRESS_RETRIES = 10;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** Never re-poll a workflow's scheduler sooner than this, even when its stated attempt time has passed. */
const MIN_WAIT_DELAY_MS = 5_000;
/** Workflow skills whose invocation binds a goal when none is active, so the run cannot stop silently. */
const AUTO_BIND_SKILLS = ISSUE_WORKFLOW_SKILLS;
const WAKE_DISABLED =
  process.env.PI_BETTER_GOAL_DISABLE_WAKE === "1" ||
  process.env.PI_BETTER_EXTENSION_DISABLE_WAKE === "1";
const IDLE_CONTINUATION_DELAY_MS = parseDurationEnv(
  process.env.PI_BETTER_GOAL_IDLE_CONTINUATION_DELAY_MS,
  DEFAULT_IDLE_CONTINUATION_DELAY_MS,
);
const MAX_NO_PROGRESS_RETRIES = parseRetryLimit(
  process.env.PI_BETTER_GOAL_MAX_NO_PROGRESS_RETRIES,
  DEFAULT_MAX_NO_PROGRESS_RETRIES,
);
const MAX_AUTOMATIC_CONTINUATIONS = parseRetryLimit(
  process.env.PI_BETTER_GOAL_MAX_AUTOMATIC_CONTINUATIONS,
  MAX_NO_PROGRESS_RETRIES,
);
const SEND_LIMIT_REASON = "Automatic continuation limit reached";
const ZERO_RETRY_REASON = "The no-progress retry limit is set to 0";

/**
 * Tools that block the foreground turn until the user answers. Background
 * completions that arrive meanwhile queue behind the answer (Pi only drains
 * steering after the whole tool batch, and callback batches are follow-ups
 * that wait for the entire run), so the goal harvests them explicitly.
 */
/**
 * Model-callable resume, statically registered in a fixed tool position so
 * pausing/resuming a goal never rewrites `sections.tools`. Runtime guards in
 * `execute` refuse calls unless conversational resume is enabled and the goal
 * is eligible to resume.
 */
export const GOAL_RESUME_TOOL = "goal_resume";

/** When the agent may call `goal_resume`; shared by the tool description and the paused prompt. */
const GOAL_RESUME_RULE =
  "Call goal_resume only when the user's latest message clearly says to proceed (for example \"go\", \"continue\", \"ok do it\", \"approved, proceed\"), " +
  "or answers a decision you explicitly asked for in your previous message with a choice that means proceed. Never call it for questions, \"why...\", \"what about...\", \"let me think\", or discussion.";

/** True when the agent may resume this goal with `goal_resume`. */
export function agentResumable(goal: GoalSnapshot | null, conversationalResume = true): boolean {
  return conversationalResume && goal?.status === "paused" &&
    (goal.pauseReason === "interrupt" || goal.pauseReason === "handback");
}

/** Footer status for a paused goal, telling the user how to resume it. */
export function pausedGoalStatus(goal: GoalSnapshot, conversationalResume = true): string {
  return agentResumable(goal, conversationalResume) ? 'goal paused · say "go" or /goal resume' : "goal paused · /goal resume";
}

function pausedGoalPrompt(goal: GoalSnapshot, conversationalResume: boolean, includeObjective = true): string {
  return [
    goal.pauseReason === "handback"
      ? `Pi Better Goal is paused because its workflow handed back unfinished work for the user's answer.${includeObjective ? ` Goal: ${goal.objective}` : ""}`
      : goal.pauseReason === "interrupt"
        ? `Pi Better Goal is paused because the user pressed escape.${includeObjective ? ` Goal: ${goal.objective}` : ""}`
        : `Pi Better Goal is paused.${includeObjective ? ` Goal: ${goal.objective}` : ""}`,
    "Treat the user's messages as ordinary conversation: answer them, but do not continue the goal's work until it is resumed.",
    agentResumable(goal, conversationalResume) ? GOAL_RESUME_RULE : "Only the user can resume this goal by running /goal resume. A conversational go-ahead does not resume it.",
  ].join("\n");
}

const BLOCKING_QUESTION_TOOLS: ReadonlySet<string> = new Set(["ask_user_question"]);

const GOAL_ACTIONS: readonly AutocompleteItem[] = [
  { value: "pause", label: "pause", description: "Pause work on the current Goal and Todo" },
  { value: "resume", label: "resume", description: "Start or resume work on the current Goal and Todo" },
  { value: "recheck", label: "recheck", description: "Inspect the original operation without resuming it" },
  { value: "clear", label: "clear", description: "Remove the current goal" },
  { value: "complete", label: "complete", description: "Mark the current goal complete" },
  { value: "settings", label: "settings", description: "Inspect or persist goal continuation, resume, Escape pause, and automatic execution settings" },
];

const GOAL_SETTINGS = ["auto-continue", "conversational-resume", "pause-on-escape", "auto-run"] as const;

export function goalArgumentCompletions(argumentPrefix: string): AutocompleteItem[] | null {
  const prefix = argumentPrefix.trimStart().toLowerCase();
  if (prefix.startsWith("settings ")) {
    const settingPrefix = prefix.slice("settings ".length);
    const choices = GOAL_SETTINGS.flatMap((setting) => settingPrefix.startsWith(`${setting} `)
      ? ["on", "off"].map((mode) => `settings ${setting} ${mode}`)
      : [`settings ${setting}`]);
    const matches = choices.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
    return matches.length > 0 ? matches : null;
  }
  const matches = GOAL_ACTIONS.filter((action) => action.value.startsWith(prefix));
  return matches.length > 0 ? [...matches] : null;
}

function parseDurationEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Linear backoff for no-progress retries: each identical outcome waits one more
 * grace period than the last (60s, 120s, 180s, ... by default).
 */
export function idleContinuationDelay(noProgressRetries: number, baseMs = IDLE_CONTINUATION_DELAY_MS): number {
  return Math.min(MAX_TIMER_DELAY_MS, baseMs * (1 + Math.max(0, noProgressRetries)));
}

function parseRetryLimit(raw: string | undefined, fallback: number): number {
  const text = raw?.trim();
  if (!text) return fallback;
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return fallback;

  // Number can round a fraction to an integer. Check the original digits after
  // applying the exponent so exact integer forms such as 30e-1 still work.
  const decimal = /^[+-]?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (decimal) {
    const [, whole = "", fraction = "", exponent = "0"] = decimal;
    const places = fraction.length - Number(exponent);
    if (places > 0 && /[1-9]/.test((whole + fraction).slice(-places))) return fallback;
  }
  return parsed;
}

/**
 * True when the agent loop ended because the running turn was interrupted
 * (escape / ctrl+c). An aborted run leaves a final assistant message whose
 * stopReason is "aborted".
 */
function wasTurnAborted(messages: readonly unknown[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== "object") {
      continue;
    }
    const candidate = message as { role?: unknown; stopReason?: unknown };
    if (candidate.role !== "assistant") {
      continue;
    }
    return candidate.stopReason === "aborted";
  }
  return false;
}

function activeItemsByKey(snapshot: ActivitySnapshot): Map<string, BackgroundWorkItem> {
  const items = new Map<string, BackgroundWorkItem>();
  for (const provider of snapshot.providers) {
    for (const item of provider.items) {
      if (item.active) items.set(`${provider.providerId}:${item.id}`, item);
    }
  }
  return items;
}

/** Items that were active when a question started and are no longer active now. */
export function finishedSinceQuestion(
  activeAtStart: ReadonlyMap<string, BackgroundWorkItem>,
  snapshot: ActivitySnapshot,
): BackgroundWorkItem[] {
  if (hasUnverifiedActivity(snapshot)) return [];
  const finished: BackgroundWorkItem[] = [];
  for (const provider of snapshot.providers) {
    for (const item of provider.items) {
      if (!item.active && item.terminal && item.terminalResult?.callback === false &&
          activeAtStart.has(`${provider.providerId}:${item.id}`)) finished.push(item);
    }
  }
  return finished;
}

function questionHarvestPrompt(finished: readonly BackgroundWorkItem[]): string {
  const rows = finished.map((item) => {
    const label = item.label ? `${item.label} (${item.id})` : item.id;
    return `- ${label}: ${item.status}`;
  });
  return [
    `${finished.length} background item${finished.length === 1 ? "" : "s"} finished while you were waiting on the user's answer:`,
    ...rows,
    "Inspect and integrate these results now (for example with subagent_result or bg_task_status) before acting on the answer; their completion notices may still arrive later as a batch.",
  ].join("\n");
}

function continuationPrompt(goal: GoalSnapshot, owner: ReturnType<typeof currentWorkflowOwner> = null): string {
  return [
    "Continue working toward the active thread goal.",
    "",
    `Goal: ${goal.objective}`,
    "",
    owner
      ? `Continue the ${owner.name} workflow as its coordinator. Its own task plan is authoritative; do not implement product code in the parent. Mark the goal complete only after the workflow's completion audit.`
      : "Keep working through clear low-risk next steps. Do not stop at a plan. Mark the goal complete only after an evidence-backed completion audit proves no required work remains.",
  ].join("\n");
}

function formatGoal(
  goal: GoalSnapshot | null,
  continuation: ReturnType<typeof currentContinuationState> = null,
  stall = observeGoalStall(goal, continuation),
  preferences: GoalPreferences = { autoContinue: true, conversationalResume: true, pauseOnEscape: true, autoStartFromOutcome: false },
  permissions?: PermissionHold | null,
  saved?: { objective: string; status: string },
  decision?: GoalDecision,
): string {
  const settings = formatPreferences(preferences);
  if (!goal) {
    if (saved) {
      const status = saved.status === "active" ? "saved" : saved.status;
      const control = status === "saved" || status === "paused" ? "\nUse /goal resume to work on its Todo." : "";
      return `Goal: ${saved.objective}\nStatus: ${status}${control}\n${settings}`;
    }
    return `No goal is set.\n${settings}`;
  }
  const budget = goal.tokenBudget === null ? "none" : String(goal.tokenBudget);
  const timing = goalTiming(goal);
  const counts = `${continuation?.wake?.sends ?? 0}/${MAX_AUTOMATIC_CONTINUATIONS} sends, ${continuation?.noProgressRetries ?? 0}/${MAX_NO_PROGRESS_RETRIES} identical retries`;
  const reason = continuation?.wake?.reason ?? (continuation?.blocked
    ? `Held for no progress${continuation.lastEvidenceSummary ? ` (${continuation.lastEvidenceSummary})` : ""}`
    : undefined);
  const needsInput = decision?.state === "needs-input";
  const continuationStatus = reason && !needsInput
    ? `Automatic continuation: ${reason} (${counts}). Use /goal resume.`
    : `Automatic continuation: ${counts}`;
  return [
    `Goal: ${goal.objective}`,
    ...(decision ? describeGoalDecision(decision) : [`Status: ${goal.status}`]),
    ...(goal.pauseReason ? [`Pause reason: ${goal.pauseReason}`] : []),
    ...(permissions?.blockers.length ? [
      `Permission diagnostics: ${permissions.blockers.length} scope(s); ${permissions.recordCount} history records`,
      ...(permissions.saturated ? ["Permission observation incomplete: history/scope limit reached. Diagnostics only; continuation is unaffected."] : []),
    ] : []),
    `Token budget: ${budget}`,
    `Tokens used: ${goal.usage.tokensUsed}`,
    `Active time: ${timing.activeSeconds}s`,
    `Elapsed time: ${timing.elapsedSeconds}s`,
    `Observable progress: ${stall?.state ?? "unknown"}`,
    continuationStatus,
    settings,
    ...(continuation?.blocked && goal.status === "active" ? ["Resume: /goal resume"] : []),
    ...(goal.status === "paused" && !needsInput
      ? [agentResumable(goal, preferences.conversationalResume)
        ? 'Resume: say "go" (the agent calls goal_resume) or use /goal resume'
        : "Resume: /goal resume"]
      : []),
  ].join("\n");
}

function formatPreferences(preferences: GoalPreferences): string {
  return [
    `Automatic continuation setting: ${preferences.autoContinue ? "on" : "off"}${WAKE_DISABLED ? " (disabled by environment)" : ""}`,
    `Conversational resume setting: ${preferences.conversationalResume ? "on" : "off"}`,
    `Pause on Esc setting: ${preferences.pauseOnEscape ? "on" : "off"}`,
    `Auto-start Goals setting: ${preferences.autoStartFromOutcome ? "on" : "off"}`,
  ].join("\n");
}

function formatSnapshot(snapshot: ActivitySnapshot): string {
  const providers = snapshot.providers.map((provider) => {
    const active = provider.items.filter((item) => item.active).length;
    const attention = provider.items.filter((item) => item.attention).length;
    return `${provider.label ?? provider.providerId}: ${active} active, ${attention} attention`;
  });
  return [
    `Activity: ${snapshot.category}`,
    `Foreground running: ${snapshot.foregroundRunning}`,
    `Background active: ${snapshot.activeBackgroundCount}`,
    `Background unhealthy: ${snapshot.unhealthyBackgroundCount}`,
    `Terminal attention: ${snapshot.terminalAttentionCount}`,
    ...providers,
  ].join("\n");
}

interface IdleContinuation {
  cause?: Cause;
  valid?: () => boolean;
  goalId: string;
  drainSnapshot: ActivitySnapshot | undefined;
  workflowWait: boolean;
  due: boolean;
  auditing: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function installGoal(pi: ExtensionAPI): void {
  initializeNavigatorPanels(pi);
  const providers = new Map<string, BackgroundActivityProvider>();
  const providerUnsubscribers = new Map<string, () => void>();
  const providerCache = new Map<string, BackgroundProviderSnapshot>();
  let launchGoals = new Map<string, string | undefined>();
  const providerCacheSequences = new Map<string, number>();
  const dirtyProviders = new Set<string>();
  const providerBindings = new Map<string, number>();
  const compatibilityReadAt = new Map<string, number>();
  let providerDeadline: ReturnType<typeof setTimeout> | undefined;
  providers.set("subagents", {
    id: "subagents",
    label: "Subagents",
    getActivity: () => collectSubagentActivity(),
  });

  let currentCtx: ExtensionContext | undefined;
  let executionGeneration = 0;
  let operationAdmissionRevision = 0;
  const operationAdmissionScope = {};
  let agentGeneration = -1;
  let turnGeneration = 0;
  let escapeAbortSuppression: { session: number; turn: number; execution: number } | undefined;
  let sessionGeneration = 0;
  let snapshotSequence = 0;
  let lastAppliedSnapshotSequence = 0;
  let foregroundRunning = false;
  /** True between agent_start and agent_end: the agent loop will call the model again without a new prompt. */
  let agentLoopActive = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let collecting = false;
  let collectionPending = false;
  let latestSnapshot: ActivitySnapshot | null = null;
  let idleChannel: string | undefined;
  let stopIdleInspection: (() => void) | undefined;
  let sessionIdle: SessionIdleState = false;
  let verifyIdleOnSettle = false;

  function setSessionIdle(idle: SessionIdleState) {
    if (!idleChannel || idle === sessionIdle) return;
    sessionIdle = idle;
    pi.events.emit(idleChannel, idle);
  }

  function updateSessionIdle(goal: GoalSnapshot | null) {
    if (foregroundRunning || (goal && goal.status !== "paused" && goal.status !== "complete")) {
      setSessionIdle(false);
    } else if (dirtyProviders.size || lastAppliedSnapshotSequence !== snapshotSequence) {
      setSessionIdle("checking");
    } else {
      setSessionIdle(latestSnapshot?.coverage === "verified" && !latestSnapshot.foregroundRunning && !latestSnapshot.backgroundRunning);
    }
  }

  let backgroundDrainTracker: BackgroundDrainTracker | null = null;
  let lastAttentionSignature = "";
  let continuationQueuedFor: string | null = null;
  let idleContinuation: IdleContinuation | undefined;
  let settlingExecution: number | undefined;
  let refreshGoalWidget: ((force?: boolean) => void) | undefined;
  let terminalInputUnsubscribe: (() => void) | undefined;
  let terminalInputIsEditor: (() => boolean) | undefined;
  let uiPromptDepth = 0;
  let lastAgentEvidence: ContinuationEvidence | null = null;
  let releaseCheck: { goalId: string; turn: number; result: Awaited<ReturnType<typeof workflowWake>> } | undefined;
  let decisionGeneration = 0;
  let preferences: GoalPreferences = { autoContinue: true, conversationalResume: true, pauseOnEscape: true, autoStartFromOutcome: false };
  const automaticContinuation = () => preferences.autoContinue && !WAKE_DISABLED;
  // The panel reads this on redraw. History is replayed only when loading a branch.
  let panelGoal: { goalId: string; held: boolean } | undefined;
  let budgetedGoal: string | undefined;
  // Pausing invalidates wake requests, but the run still owes its final usage.
  let runBudgetOwner: string | undefined;
  let dispatch: DispatchReceipt | undefined;
  let dispatchLive = false;
  let recovery: { execution: number; goalId: string; promise: Promise<WorkflowWake | undefined> } | undefined;
  let activityGeneration = 0;
  /** Background items active when each pending blocking question started, keyed by tool call id. */
  const pendingQuestions = new Map<string, { turn: number; session: number; items: Map<string, BackgroundWorkItem> }>();

  const getGoal = (ctx: ExtensionContext): GoalSnapshot | null => currentGoalSnapshot(ctx);
  const displayBranch = createBranchProjection<GoalSnapshot | null>(reconstructDisplayGoal);
  const publishGoalGuidance = createGoalGuidancePublisher();
  const getWorkflow = (ctx: ExtensionContext) => currentWorkflowOwner(ctx.sessionManager.getBranch());
  const registeredSkillPath = (name: string): string | undefined =>
    pi.getCommands?.().find((item) => item.name === `skill:${name}` && item.source === "skill")?.sourceInfo.path;
  const workflowAvailable = (owner: NonNullable<ReturnType<typeof currentWorkflowOwner>>): boolean => {
    if (registeredSkillPath(owner.name) !== owner.path) return false;
    try {
      return workflowOwnerFromSkill(owner.name, owner.path)?.planOwner === owner.planOwner;
    } catch {
      return false;
    }
  };
  const recordWorkflow = (owner: ReturnType<typeof currentWorkflowOwner>, plan?: ReturnType<typeof boundPlanEntry>, resumeGoalId?: string): void => {
    pi.appendEntry(WORKFLOW_ENTRY_TYPE, { ...workflowEntry(owner), ...(resumeGoalId && { resumeGoalId }) });
    if (plan) pi.appendEntry(WORKFLOW_PLAN_ENTRY, plan);
    pi.events.emit("pi-better-workflow:changed", owner);
  };

  /** Only active goals receive autonomous pokes; paused, complete, and budget-limited goals never do. */
  const isPokeable = (goal: GoalSnapshot | null): goal is GoalSnapshot => goal?.status === "active";

  const restorePanelGoal = (ctx: ExtensionContext, goal: GoalSnapshot | null): void => {
    runBudgetOwner = undefined;
    budgetedGoal = goal?.status === "active" && goal.tokenBudget ? goal.goalId : undefined;
    panelGoal = goal && ctx.hasUI && ctx.mode === "tui"
      ? { goalId: goal.goalId, held: currentContinuationState(ctx, goal.goalId)?.blocked === true }
      : undefined;
  };

  const appendContinuationState = (state: ReturnType<typeof createContinuationState>): void => {
    pi.appendEntry(EXTENSION_NAME, continuationStateEntry(state));
    if (panelGoal?.goalId === state.goalId) panelGoal.held = state.blocked;
    if (decisionGoal?.goalId === state.goalId) decisionContinuation = state;
  };

  const resetContinuationState = (goal: GoalSnapshot, awaitingDetachedStep = false): void => {
    appendContinuationState({ ...createContinuationState(goal.goalId), ...(awaitingDetachedStep && { awaitingDetachedStep }) });
  };

  const isForegroundBusy = (ctx: ExtensionContext): boolean =>
    foregroundRunning || !ctx.isIdle();

  /**
   * Chat `notify` appends lines above the Working/bash status region. While the
   * agent is streaming, that height change desyncs Pi main-screen differential
   * rendering and stacks "Working..." / "Elapsed Xs" into scrollback. Keep
   * mid-stream non-error feedback out of the transcript.
   */
  const notifyGoal = (
    ctx: ExtensionContext,
    message: string,
    type: "info" | "warning" | "error" = "info",
  ): void => {
    if (!ctx.hasUI) {
      return;
    }
    if (isForegroundBusy(ctx) && type !== "error") {
      return;
    }
    ctx.ui.notify(message, type);
  };

  let decisionGoal: GoalSnapshot | null = null;
  let decisionContinuation: ContinuationState | null = null;
  let decisionObservation: DecisionView | undefined;
  let resumeOptions: DecisionEvidence["resume"];
  let choosingResume = false;
  let decisionCheck: { reason: string } | undefined;
  let decisionSource: DecisionEvidence["completionSource"];
  let decisionWork: DecisionEvidence["work"];
  let decision: GoalDecision | undefined;
  let savedDecisionKey: string | undefined;
  let notifiedDecisionKey: string | undefined;
  let decisionKey: string | undefined;
  let decisionRevision = 0;
  const decisionIdentity = (view: Omit<GoalDecision, "revision">) => JSON.stringify([
    view.goalId, view.state, view.reason, view.owner, view.nextAction, view.actionKey, view.waitUntil,
    view.handoffRefused, view.actions, view.resume,
  ]);

  const unsubscribeDecision = onGoalDecisionRead(pi, (session, goalId) =>
    currentCtx?.sessionManager === session && (!goalId || goalId === decision?.goalId) ? decision : undefined);

  function readDecisionWork(ctx: ExtensionContext) {
    if (!decisionGoal) return;
    const request: DecisionWorkRequest = { session: ctx.sessionManager, goalId: decisionGoal.goalId };
    pi.events.emit(GOAL_DECISION_WORK, request);
    return request.work;
  }

  function refreshDecision(ctx: ExtensionContext, notify = false, redraw = true): void {
    if (!decisionGoal || ctx.sessionManager !== currentCtx?.sessionManager) return;
    const projected = projectGoalDecision(decisionGoal, {
      continuation: decisionContinuation, autoContinue: automaticContinuation(), foreground: agentLoopActive,
      activity: latestSnapshot, check: decisionCheck?.reason,
      dispatch: dispatch && !(dispatchLive && dispatch.phase === "started" && agentLoopActive)
        ? dispatchDecision(dispatch, dispatchLive, decisionGoal.workflowBinding?.name ?? "Current session") : undefined,
      observation: decisionObservation, work: decisionWork, completionSource: decisionSource, resume: resumeOptions,
    });
    const key = decisionIdentity(projected);
    if (key !== decisionKey || !decision) {
      decision = { ...projected, revision: ++decisionRevision };
      decisionKey = key;
      // In-flight work and checks need fresh runtime evidence after reload.
      if (decision.state !== "running" && decision.state !== "recovering" && key !== savedDecisionKey) {
        pi.appendEntry(GOAL_DECISION_ENTRY, { version: 1, decision });
        savedDecisionKey = key;
      }
      pi.events.emit(GOAL_DECISION_CHANGED, ctx.sessionManager);
      if (redraw) refreshGoalWidget?.();
    }
    if (notify && ctx.hasUI && !isForegroundBusy(ctx) && key !== notifiedDecisionKey) {
      notifyGoal(ctx, describeGoalDecision(decision).join("\n"), decision.state === "stalled" || decision.state === "needs-input" ? "warning" : "info");
      notifiedDecisionKey = key;
    }
  }

  function restoreDecision(ctx: ExtensionContext): void {
    const restored = replayGoalDecision(ctx.sessionManager.getBranch(), automaticContinuation());
    decisionGoal = restored?.goal ?? null;
    decisionContinuation = restored?.continuation ?? null;
    decisionCheck = undefined;
    dispatch = restored?.dispatch;
    dispatchLive = false;
    decisionSource = restored?.completionSource;
    decisionWork = readDecisionWork(ctx);
    decision = restored?.decision;
    resumeOptions = restored?.recorded?.resume;
    decisionRevision = decision?.revision ?? 0;
    decisionKey = decision && decisionIdentity(decision);
    savedDecisionKey = notifiedDecisionKey = restored?.recorded && decisionIdentity(restored.recorded);
    // Activity is refreshed by its provider. A runtime pause for a missing
    // command can be checked against the current registry without invoking it.
    const prior = restored?.recorded;
    const command = decisionGoal?.status === "paused" && !decisionGoal.pauseReason && decisionSource === "runtime"
      ? decisionGoal.command : undefined;
    decisionObservation = command && typeof pi.getCommands === "function" && !commandAvailable(pi, command) ? missingCommandDecision(command.name)
      : prior && (decisionGoal?.status === "active"
        ? prior.handoffRefused || (prior.waitUntil && prior.waitUntil > Date.now())
        : decisionGoal?.pauseReason === "handback" && !prior.handoffRefused)
      ? { state: prior.state, reason: prior.reason, owner: prior.owner, nextAction: prior.nextAction,
        ...(prior.actionKey && { actionKey: prior.actionKey }), ...(prior.waitUntil && { waitUntil: prior.waitUntil }),
        ...(prior.handoffRefused && { handoffRefused: true }) } : undefined;
    pi.events.emit(GOAL_DECISION_CHANGED, ctx.sessionManager);
  }

  function observeWorkflowDecision(owner: string, result: WorkflowWake, refusal?: string): void {
    const ready = result.kind === "ready";
    const review = result.kind === "human" && result.reviewSummary;
    const used = decisionContinuation?.wake?.used ?? [];
    const manualKeys = resumeOptions?.manualKeys ?? resumeOptions?.choices.filter(choice => choice.manual).map(choice => choice.key) ?? [];
    const manual = new Set(manualKeys);
    const choices: NonNullable<typeof resumeOptions>["choices"] = (ready || review ? result.actions ?? (result.key ? [{ key: result.key, reason: result.reason }] : []) : [])
      .filter(action => !used.includes(`workflow:${action.key}`))
      .map(action => manual.has(action.key) ? { ...action, manual: true as const } : action);
    const approvals = result.approvals ?? [];
    const planRevision = result.milestones?.revision ?? 0;
    const changed = resumeOptions?.choices.length && (resumeOptions.planRevision !== planRevision ||
      JSON.stringify(resumeOptions.choices) !== JSON.stringify(choices) || JSON.stringify(resumeOptions.approvals) !== JSON.stringify(approvals));
    if (result.kind === "unknown") {
      if (resumeOptions || approvals.length) {
        resumeOptions = { manualKeys, choices: [], approvals: result.approvals ?? resumeOptions?.approvals ?? [], planRevision, requireChoice: true };
      }
    } else {
      resumeOptions = { manualKeys, choices, approvals, planRevision,
        requireChoice: !!(changed || resumeOptions?.requireChoice || choices.length > 1 || choices.some(choice => choice.manual)) };
    }
    const manualOnly = ready && choices.length > 0 && choices.every(choice => choice.manual);
    const waiting = result.kind === "wait" && result.wakeAt !== undefined && result.wakeAt > Date.now();
    decisionObservation = {
      state: result.kind === "human" && !result.reviewSummary ? "needs-input" : waiting ? "waiting"
        : ready && choices.length && !refusal && (decisionGoal?.status === "paused" || manualOnly) ? "paused" : "stalled",
      owner: result.kind === "human" && !result.reviewSummary ? "You" : owner,
      reason: refusal ? `Workflow remains bound. ${refusal}` : result.kind === "unknown"
        ? `The coordinator cannot confirm the original workflow. Its work may still be running. ${result.reason}` : result.reason,
      nextAction: waiting ? `Recheck the scheduler at ${new Date(result.wakeAt!).toISOString()}.`
        : refusal ? "Check the bound workflow's remaining actions again before requesting handoff."
        : result.kind === "human" ? (result.humanNeed || result.reason)
        : manualOnly ? "Use /goal resume to choose the next action."
        : ready ? result.reason : "Use /goal recheck to inspect the original workflow and scheduler evidence.",
      ...(choices.length === 1 && { actionKey: choices[0]!.key }), ...(waiting && { waitUntil: result.wakeAt }),
      ...(refusal && { handoffRefused: true }),
    };
  }

  async function observeDecisionCheck<T>(ctx: ExtensionContext, reason: string, check: () => Promise<T>): Promise<T> {
    const pending = { reason };
    decisionCheck = pending;
    refreshDecision(ctx);
    try {
      return await check();
    } finally {
      if (decisionCheck === pending) decisionCheck = undefined;
    }
  }

  const unsubscribeDecisionWork = pi.events.on(GOAL_DECISION_WORK_CHANGED, session => {
    const ctx = currentCtx;
    if (!ctx || session !== ctx.sessionManager) return;
    const work = readDecisionWork(ctx);
    if (work === decisionWork) return;
    decisionWork = work;
    refreshDecision(ctx);
  });

  const setGoal = (goal: GoalSnapshot, ctx: ExtensionContext, source: GoalEntrySource, binding: "start" | "bind" | "adopt" = "start",
    observation?: DecisionView): void => {
    executionGeneration += 1;
    lastAgentEvidence = null;
    const previous = getGoal(ctx);
    const wasVisible = previous !== null && isGoalClockVisible(previous);
    pi.appendEntry(EXTENSION_NAME, goalSetEntry(goal, source));
    decisionGoal = goal;
    decisionSource = source;
    decisionCheck = undefined;
    if (previous?.goalId !== goal.goalId) {
      resumeOptions = undefined;
      decisionContinuation = null;
      dispatch = undefined;
      dispatchLive = false;
    }
    decisionObservation = observation;
    if (panelGoal?.goalId !== goal.goalId) panelGoal = { goalId: goal.goalId, held: false };
    budgetedGoal = goal.status === "active" && goal.tokenBudget ? goal.goalId : undefined;
    // Bridge lifecycle after the raw Goal entry is durable. Harness may own the
    // structured outcome, but Goal still owns its trigger, clocks, pauses, and wakes.
    if (!previous || previous.goalId !== goal.goalId) {
      requestTaskContext(pi, binding, goal);
    } else if (goal.status === "complete") {
      requestTaskContext(pi, "complete", goal);
    } else if (goal.status === "paused" || goal.status === "budgetLimited") {
      requestTaskContext(pi, "pause", goal, undefined, source === "command");
    } else if (goal.status === "active" && previous.status !== "active") {
      requestTaskContext(pi, "resume", goal, undefined, source === "command");
    }
    continuationQueuedFor = null;
    backgroundDrainTracker = null;
    clearIdleContinuation();
    decisionWork = readDecisionWork(ctx);
    refreshDecision(ctx, false, false);
    syncPollingState();
    updateSessionIdle(goal);
    // Force a full redraw when the dock height changes (absent ↔ visible clock).
    refreshGoalWidget?.(!wasVisible || !isGoalClockVisible(goal));
  };

  const clearGoal = (ctx: ExtensionContext, source: GoalEntrySource): void => {
    executionGeneration += 1;
    lastAgentEvidence = null;
    const current = getGoal(ctx);
    const wasVisible = current !== null && isGoalClockVisible(current);
    const owner = getWorkflow(ctx);
    // Use persisted provenance even if the skill has since been removed.
    const binding = current && (current.workflowBinding === undefined
      ? currentWorkflowOwner(ctx.sessionManager.getBranch(), current.goalId) : current.workflowBinding);
    const release = current && owner && binding?.name === owner.name && binding.path === owner.path &&
      ownsCurrentRun(ctx.sessionManager.getBranch(), owner, current.goalId);
    if (current) requestTaskContext(pi, binding ? {
      action: "pause", clearWorkflowGoal: true,
      detachPlan: !!release || (!owner && current.pauseReason === "handback"),
    } : "pause", current);
    pi.appendEntry(EXTENSION_NAME, goalClearEntry(current?.goalId ?? null, source));
    decisionGoal = null;
    resumeOptions = undefined;
    decision = undefined;
    dispatch = undefined;
    dispatchLive = false;
    decisionWork = undefined;
    pi.events.emit(GOAL_DECISION_CHANGED, ctx.sessionManager);
    panelGoal = undefined;
    budgetedGoal = undefined;
    if (release) recordWorkflow(null);
    continuationQueuedFor = null;
    backgroundDrainTracker = null;
    clearIdleContinuation();
    syncPollingState();
    updateSessionIdle(null);
    refreshGoalWidget?.(wasVisible);
  };

  /**
   * An interrupt (escape, or anything else that aborts the running turn) pauses
   * the goal. It stays paused while the user talks: messages are ordinary
   * conversation. It resumes through `/goal resume` or the agent's
   * `goal_resume` once the user clearly says to proceed.
   */
  const pauseGoalOnInterrupt = (ctx: ExtensionContext): void => {
    const goal = getGoal(ctx);
    if (!isPokeable(goal)) {
      return;
    }
    const held = currentContinuationState(ctx, goal.goalId)?.blocked === true;
    setGoal(goalWithStatus(goal, "paused", undefined, held ? undefined : "interrupt"), ctx, "runtime");
    refreshDecision(ctx, true);
  };

  const escapeAbortIsSuppressed = (): boolean =>
    escapeAbortSuppression?.session === sessionGeneration &&
    escapeAbortSuppression.turn === turnGeneration &&
    escapeAbortSuppression.execution === executionGeneration;

  /** Resolve and verify the saved coordinator once before recording it on resume. */
  const resolveResumeOwner = (goal: GoalSnapshot, ctx: ExtensionContext): ReturnType<typeof currentWorkflowOwner> | string => {
    if (!goal.command && skillCommandName(goal.objective)) {
      return "Invoke the skill directly; this legacy slash-command goal cannot resume as plain text.";
    }
    if (goal.command && !commandAvailable(pi, goal.command)) {
      return `Cannot resume: /${goal.command.name} is no longer registered at its original source.`;
    }
    if (goal.command?.source === "skill") {
      try {
        const restored = goalWorkflowOwner(goal);
        if (!restoredWorkflowMatches(goal, ctx.sessionManager.getBranch(), restored)) {
          return "Reinvoke the original workflow to continue its Todo.";
        }
        return restored;
      } catch (error) {
        return `Cannot resume: ${error instanceof Error ? error.message : String(error)} Reinvoke /${goal.command.name}.`;
      }
    }
    return null;
  };

  /** The workflow a skill-bound goal owns, re-resolved from its registered skill; null for other goals. */
  const goalWorkflowOwner = (goal: GoalSnapshot): ReturnType<typeof currentWorkflowOwner> =>
    goal.command?.source === "skill"
      ? workflowOwnerFromSkill(goal.command.name.slice("skill:".length), goal.command.path, registeredSkillPath)
      : null;

  const boundWorkflow = (goal: GoalSnapshot, ctx: ExtensionContext): NonNullable<ReturnType<typeof currentWorkflowOwner>> | null => {
    const owner = getWorkflow(ctx);
    if (!owner || goal.command?.source !== "skill") return null;
    try {
      const bound = goalWorkflowOwner(goal);
      if (goal.workflowBinding !== undefined &&
          (goal.workflowBinding?.name !== bound?.name || goal.workflowBinding?.path !== bound?.path)) return null;
      return bound?.name === owner.name && bound.path === owner.path ? owner : null;
    } catch {
      return null;
    }
  };

  type ResumeResult = { ok: true; goal: GoalSnapshot; pending?: Promise<ResumeResult> } | { ok: false; message: string };

  function reconcileWorkflow(goal: GoalSnapshot, ctx: ExtensionContext, owner: NonNullable<ReturnType<typeof getWorkflow>>,
    plan: NonNullable<ReturnType<typeof boundPlanEntry>>): Promise<WorkflowWake | undefined> {
    const execution = executionGeneration;
    if (recovery?.execution === execution && recovery.goalId === goal.goalId) return recovery.promise;
    const activity = activityGeneration;
    const preferencesRevision = operationAdmissionRevision;
    const goalEntry = JSON.stringify(goal);
    const current = () => currentCtx?.sessionManager === ctx.sessionManager && execution === executionGeneration &&
      activity === activityGeneration && preferencesRevision === operationAdmissionRevision && goalEntry === JSON.stringify(getGoal(ctx));
    const promise = observeDecisionCheck(ctx, `Checking the original ${owner.name} operation (${plan.runId ?? plan.path}).`, () =>
      workflowWake(ctx.sessionManager.getBranch(), owner, {
        originalPlan: plan, getEntries: () => ctx.sessionManager.getBranch(), readOnly: true, force: true, reserveProbe: () => false,
      })).then(result => {
        if (!current()) return;
        const valid = () => current() && result.isCurrent();
        if (result.kind === "unknown" || valid()) {
          observeWorkflowDecision(owner.name, result);
          return { ...result, isCurrent: valid };
        }
      }).finally(() => {
        if (recovery?.promise === promise) recovery = undefined;
        if (currentCtx?.sessionManager === ctx.sessionManager) refreshDecision(ctx, true);
      });
    recovery = { execution, goalId: goal.goalId, promise };
    return promise;
  }

  function resumeOriginalWorkflow(goal: GoalSnapshot, ctx: ExtensionContext, source: GoalEntrySource,
    owner: NonNullable<ReturnType<typeof getWorkflow>>, plan: NonNullable<ReturnType<typeof boundPlanEntry>>): ResumeResult {
    if (choosingResume || (recovery?.execution === executionGeneration && recovery.goalId === goal.goalId)) {
      return { ok: false, message: "The original workflow is already being checked. Read the result before resuming." };
    }
    decisionGeneration += 1;
    clearIdleContinuation();
    const execution = executionGeneration;
    const pending = reconcileWorkflow(goal, ctx, owner, plan).then(async (result): Promise<ResumeResult> => {
      const refuse = (message: string): ResumeResult => ({ ok: false, message });
      if (!result) return refuse("The original workflow evidence changed during recovery. Recheck the current Goal.");
      const review = result.kind === "human" && result.reviewSummary && result.key;
      if (result.kind !== "ready" && !review) return refuse(`${result.reason} Use /goal recheck to inspect the original operation.`);
      if (WAKE_DISABLED) return refuse("Read-only comparison is enabled. The original workflow remains available for inspection.");
      const options = resumeOptions;
      if (!options?.choices.length) return refuse("The original workflow action was already consumed. Recheck its result with the coordinator.");
      let fresh = options.choices[0]!;
      if (options.requireChoice) {
        const choiceRequired = `Choose one action with /goal resume. Only that action will continue.\n${options.choices.map(action => action.reason).join("\n")}`;
        if (source !== "command" || !ctx.hasUI || !ctx.ui.select) return refuse(choiceRequired);
        const shown = decision;
        const labels = options.choices.map((action, index) => `${index + 1}. ${action.reason}`);
        choosingResume = true;
        try {
          const selected = await ctx.ui.select("Choose one action to resume", ["Cancel", ...labels]);
          const index = labels.indexOf(selected ?? "");
          if (index < 0) return refuse("Resume cancelled. Use /goal resume to choose again.");
          fresh = options.choices[index]!;
          const stale = decision !== shown || !result.isCurrent();
          if (currentCtx?.sessionManager !== ctx.sessionManager || executionGeneration !== execution || getGoal(ctx)?.goalId !== goal.goalId) {
            return refuse("The Goal changed. Inspect the current Goal before resuming.");
          }
          result = await reconcileWorkflow(goal, ctx, owner, plan);
          if (stale || !result || !result.isCurrent() || !resumeOptions || JSON.stringify(resumeOptions) !== JSON.stringify(options)) {
            return refuse("The choice expired. Review the refreshed actions with /goal resume.");
          }
        } finally {
          choosingResume = false;
        }
      }
      const previous = currentContinuationState(ctx, goal.goalId) ?? createContinuationState(goal.goalId);
      const wake = wakeState(previous.wake);
      if (wake.used.includes(`workflow:${fresh.key}`)) return refuse("The action was already consumed. Use /goal recheck.");
      const branch = ctx.sessionManager.getBranch();
      const attached = ownsCurrentRun(branch, owner, goal.goalId);
      const restored = resolveResumeOwner(goal, ctx);
      if (!result.isCurrent() || dispatch?.goalId === goal.goalId || (getWorkflow(ctx) && !attached && goal.status !== "paused") ||
          !restored || typeof restored === "string" || restored.name !== owner.name || restored.path !== owner.path ||
          latestSnapshot?.backgroundRunning || (latestSnapshot && hasUnverifiedActivity(latestSnapshot)) ||
          (source !== "tool" && isForegroundBusy(ctx))) {
        return refuse("The original workflow is no longer eligible to dispatch. Recheck its owner, activity and current binding.");
      }
      if (previous.blocked) wake.sends = 0;
      const cause = { key: `workflow:${fresh.key}`, reason: fresh.reason };
      wake.used = [...wake.used, cause.key];
      const remaining = options.choices.filter(choice => choice.key !== fresh.key).map(choice => ({ ...choice, manual: true as const }));
      const manualKeys = new Set(options.manualKeys);
      manualKeys.delete(fresh.key);
      for (const choice of remaining) manualKeys.add(choice.key);
      resumeOptions = { ...options, manualKeys: [...manualKeys], choices: remaining, requireChoice: remaining.length > 0 };
      delete wake.reason;
      if (!attached) recordWorkflow(owner, plan, goal.goalId);
      const active = goal.status === "active" ? goal : goalWithStatus(goal, "active");
      setGoal(active, ctx, source);
      appendContinuationState({ ...previous, wake, blocked: false, noProgressRetries: 0, lastEvidenceSignature: null });
      continuationQueuedFor = goal.goalId;
      const next = review
        ? `${result.reviewSummary}. Resume this run with --resume. Inspect the prior findings and address the handback before scheduling more work.`
        : `Next action: ${cause.reason}`;
      const limit = "Resume only this action. Keep other actions paused and all outstanding approvals in place. Do not start other work or publish without separate authorization.";
      sendGoalContinuation(active, `${continuationPrompt(active, owner)}\n\n${next}\n${limit}`, "continuation", undefined, cause);
      return { ok: true, goal: active };
    });
    return { ok: true, goal, pending };
  }

  /** Reactivate a paused goal or reopen an active continuation hold. */
  const resumeGoal = (
    ctx: ExtensionContext,
    source: GoalEntrySource,
    current = getGoal(ctx),
    fromPanel = false,
  ): ResumeResult => {
    if (!current) return { ok: false, message: "No Goal is set." };
    if (current.status === "paused" && runBudgetOwner === current.goalId) {
      return { ok: false, message: "Wait for the current run to finish counting tokens before resuming." };
    }
    if (dispatch?.goalId === current.goalId) {
      if (current.command && !commandAvailable(pi, current.command)) {
        return { ok: false, message: missingCommandDecision(current.command.name).reason };
      }
      return { ok: false, message: dispatchDecision(dispatch, dispatchLive, current.workflowBinding?.name ?? "Current session").reason + " Use /goal recheck." };
    }
    if (fromPanel && continuationQueuedFor === current.goalId) {
      return { ok: false, message: "This Goal already has a resume in progress." };
    }
    const continuation = currentContinuationState(ctx, current.goalId);
    const held = current.status === "active" && continuation?.blocked === true;
    if ((current.status === "active" || current.status === "paused") && current.workflowBinding &&
        ISSUE_WORKFLOW_SKILLS.has(current.workflowBinding.name)) {
      if (source === "tool" && continuation?.blocked) return { ok: false, message: "Only /goal resume can reopen a continuation hold." };
      const owner = resolveResumeOwner(current, ctx);
      if (!owner || typeof owner === "string") return { ok: false, message: owner || "Restore the original workflow before resuming." };
      const branch = ctx.sessionManager.getBranch();
      if (current.status !== "paused" && getWorkflow(ctx) && !ownsCurrentRun(branch, owner, current.goalId)) {
        return { ok: false, message: "Another workflow run owns this session. The original binding remains available for read-only recheck." };
      }
      const plan = boundPlanEntry(branch, owner, current.goalId);
      if (!plan) return { ok: false, message: "The original workflow plan is unavailable. Restore its recorded binding before resuming." };
      return resumeOriginalWorkflow(current, ctx, source, owner, plan);
    }
    if (!automaticContinuation() && current.status === "active" && !held && source === "command" &&
        !isForegroundBusy(ctx) && continuationQueuedFor !== current.goalId && !current.workflowBinding && !boundWorkflow(current, ctx)) {
      if (!boundCommandReady(current, ctx)) return { ok: false, message: "Restore the bound command before continuing." };
      continuationQueuedFor = current.goalId;
      sendGoalContinuation(current, continuationPrompt(current, getWorkflow(ctx)), "continuation");
      return { ok: true, goal: current };
    }
    if (current.status === "active" && !held && continuation?.wake?.reason && source === "command" && !isForegroundBusy(ctx)) {
      if (current.workflowBinding || boundWorkflow(current, ctx)) {
        if (!boundWorkflow(current, ctx)) return { ok: false, message: "Restore the original workflow binding before resuming." };
        if (!preferences.autoContinue || WAKE_DISABLED) return { ok: false, message: "Enable automatic continuation to recheck the workflow." };
        void considerWake(current, ctx, true);
      } else if (continuationQueuedFor !== current.goalId && boundCommandReady(current, ctx)) {
        clearIdleContinuation();
        const wake = wakeState(continuation.wake);
        delete wake.reason;
        appendContinuationState({ ...continuation, wake });
        continuationQueuedFor = current.goalId;
        sendGoalContinuation(current, continuationPrompt(current, getWorkflow(ctx)), "continuation");
      }
      return { ok: true, goal: current };
    }
    if (current.status !== "paused" && !held) {
      return { ok: false, message: current.status === "active" ? "This Goal is already running." : `This Goal is ${current.status}.` };
    }
    if (source === "tool" && continuation?.blocked) {
      return { ok: false, message: "Only /goal resume can reopen a continuation hold." };
    }
    const owner = resolveResumeOwner(current, ctx);
    if (typeof owner === "string") return { ok: false, message: owner };
    const goal = held ? current : goalWithStatus(current, "active");
    // Resuming a skill-bound goal is explicit re-entry into its workflow: rebind the owner the
    // goal was created with (released by a handback) before the continuation runs.
    if (owner) {
      const branch = ctx.sessionManager.getBranch();
      if (!ownsCurrentRun(branch, owner, current.goalId)) {
        recordWorkflow(owner, boundPlanEntry(branch, owner, current.goalId), current.goalId);
      }
    }
    setGoal(goal, ctx, source);
    queueGoalContinuation(goal, ctx, continuation?.awaitingDetachedStep, current.reviewSummary, continuation);
    return { ok: true, goal };
  };

  function missingCommandDecision(name: string): DecisionView {
    return { state: "stalled", reason: `/${name} is no longer registered at its original source.`,
      owner: "You", nextAction: "Restore the original command before resuming." };
  }

  const boundCommandReady = (goal: GoalSnapshot, ctx: ExtensionContext): boolean => {
    if (!goal.command || commandAvailable(pi, goal.command)) return true;
    setGoal(goalWithStatus(goal, "paused"), ctx, "runtime", "start", missingCommandDecision(goal.command.name));
    if (decision) notifyGoal(ctx, describeGoalDecision(decision).join("\n"), "error");
    return false;
  };

  function recordDispatch(receipt: DispatchReceipt): void {
    pi.appendEntry(GOAL_DISPATCH_ENTRY, receipt);
    applyDispatchReceipt(receipt);
  }

  function applyDispatchReceipt(receipt: DispatchReceipt): void {
    if (receipt.phase !== "settled") {
      if (dispatch?.id !== receipt.id) dispatchLive = false;
      dispatch = receipt;
      return;
    }
    if (dispatch?.id !== receipt.id) return;
    dispatch = undefined;
    dispatchLive = false;
    if (continuationQueuedFor === receipt.goalId) continuationQueuedFor = null;
  }

  function observeDispatch(ctx: ExtensionContext, id: string | undefined, phase: "accepted" | "started"): void {
    if (!dispatch || dispatch.id !== id || currentCtx?.sessionManager !== ctx.sessionManager ||
        dispatch.phase === phase || dispatch.phase === "started") return;
    const goal = getGoal(ctx);
    const owner = goal && boundWorkflow(goal, ctx);
    if (!goal || goal.goalId !== dispatch.goalId || !owner || !ownsCurrentRun(ctx.sessionManager.getBranch(), owner, goal.goalId)) return;
    recordDispatch({ ...dispatch, phase });
    dispatchLive = true;
    refreshDecision(ctx);
  }

  const sendGoalContinuation = (goal: GoalSnapshot, content: string, kind: string, snapshot?: ActivitySnapshot, cause?: Cause): void => {
    const receipt = cause && goal.workflowBinding && ISSUE_WORKFLOW_SKILLS.has(goal.workflowBinding.name)
      ? { version: 1 as const, goalId: goal.goalId, id: randomUUID(), actionKey: cause.key, phase: "reserved" as const }
      : undefined;
    if (receipt) {
      recordDispatch(receipt);
      dispatchLive = true;
    }
    if (goal.command?.source === "skill" || goal.command?.source === "prompt") {
      const marker = receipt ? `\n\n${dispatchMarker(receipt.id)}` : "";
      pi.sendUserMessage(`${commandInvocation(goal.command, true)}\n\n${content}${marker}`, {
        deliverAs: "followUp", expandPromptTemplates: true,
      });
    } else {
      pi.sendMessage({
        customType: EXTENSION_NAME, content, display: false,
        details: { kind, goalId: goal.goalId, ...(snapshot && { snapshot }), ...(receipt && { dispatchId: receipt.id }) },
      }, { triggerTurn: true, deliverAs: "followUp" });
    }
    if (receipt && currentCtx) refreshDecision(currentCtx, false, false);
  };

  const queueGoalContinuation = (goal: GoalSnapshot, ctx: ExtensionContext, awaitingDetachedStep = false, reviewSummary?: string,
    previous?: ContinuationState | null): void => {
    if (!isPokeable(goal) || continuationQueuedFor === goal.goalId) {
      return;
    }
    if (!boundCommandReady(goal, ctx)) return;
    clearIdleContinuation();
    continuationQueuedFor = goal.goalId;
    if (previous?.wake) {
      const wake = wakeState(previous.wake);
      // Explicit resume can reopen an allowance held by the existing retry gate.
      // Keep the original consumed actions and credited milestones.
      if (previous.blocked) wake.sends = 0;
      delete wake.reason;
      appendContinuationState({ ...createContinuationState(goal.goalId), wake, awaitingDetachedStep });
    } else resetContinuationState(goal, awaitingDetachedStep);
    const owner = getWorkflow(ctx);
    const review = owner && reviewSummary ? `\n\n${reviewSummary}. Resume this run with --resume. Inspect the prior findings and address the handback before scheduling more work. Preserve review history and do not repeat a stopped review on an unchanged HEAD.` : "";
    sendGoalContinuation(goal, continuationPrompt(goal, owner) + review, "continuation");
  };

  function clearIdleContinuation(): void {
    if (idleContinuation?.timer !== undefined) clearTimeout(idleContinuation.timer);
    idleContinuation = undefined;
  }

  function armIdleContinuation(wake: IdleContinuation, delay: number): void {
    if (wake.timer !== undefined) return;
    wake.timer = setTimeout(() => {
      wake.timer = undefined;
      if (idleContinuation !== wake) return;
      wake.due = true;
      void tryIdleContinuation();
    }, delay);
    wake.timer.unref?.();
  }

  const scheduleIdleContinuation = (
    goal: GoalSnapshot,
    ctx: ExtensionContext,
    { drainSnapshot, waitDelayMs, cause, valid }: { drainSnapshot?: ActivitySnapshot; waitDelayMs?: number; cause?: Cause; valid?: () => boolean } = {},
  ): void => {
    if (WAKE_DISABLED || !preferences.autoContinue || !isPokeable(goal) || continuationQueuedFor === goal.goalId) {
      return;
    }
    if (currentContinuationState(ctx, goal.goalId)?.blocked) {
      return;
    }
    // A drain resets regular backoff but must respect a workflow scheduler's wait.
    if (waitDelayMs === undefined && idleContinuation?.goalId === goal.goalId && idleContinuation.cause?.key === cause?.key && !drainSnapshot) {
      return;
    }
    clearIdleContinuation();
    const wake: IdleContinuation = {
      goalId: goal.goalId, drainSnapshot, workflowWait: waitDelayMs !== undefined,
      ...(cause && { cause }), ...(valid && { valid }),
      due: false, auditing: false, timer: undefined,
    };
    idleContinuation = wake;
    const retries = drainSnapshot ? 0 : currentContinuationState(ctx, goal.goalId)?.noProgressRetries ?? 0;
    armIdleContinuation(wake, waitDelayMs ?? idleContinuationDelay(retries));
  };

  async function tryIdleContinuation(wakeObservation?: ActivitySnapshot): Promise<void> {
    const wake = idleContinuation;
    const ctx = currentCtx;
    const execution = executionGeneration;
    if (!wake?.due || wake.auditing || !ctx || foregroundRunning || switchDialog || settlingExecution === execution || decisionCheck ||
        continuationQueuedFor === wake.goalId || dispatch?.goalId === wake.goalId) return;
    const eligibleGoal = (): GoalSnapshot | null => {
      if (idleContinuation !== wake || execution !== executionGeneration || switchDialog || decisionCheck) return null;
      const goal = getGoal(ctx);
      if (isPokeable(goal) && goal.goalId === wake.goalId && !currentContinuationState(ctx, wake.goalId)?.blocked) return goal;
      clearIdleContinuation();
      return null;
    };
    const canWake = (snapshot: ActivitySnapshot | null): boolean => {
      // Activity notifications and provider deadlines will retry once this evidence changes.
      if (snapshot && (snapshot.foregroundRunning || snapshot.backgroundRunning || hasUnverifiedActivity(snapshot))) return false;
      if (ctx.isIdle()) return true;
      // Pi can be busy without an agent lifecycle event. Recheck only for this due wake.
      armIdleContinuation(wake, IDLE_RECHECK_DELAY_MS);
      return false;
    };
    const snapshot = latestSnapshot;
    if (!canWake(snapshot)) return;
    let goal = eligibleGoal();
    if (!goal) return;

    // A publication can satisfy the audit directly. A timer must verify current activity.
    if (snapshot !== wakeObservation) {
      wake.auditing = true;
      try {
        await publishSnapshot(ctx);
      } finally {
        wake.auditing = false;
      }
      goal = eligibleGoal();
      if (!goal || !canWake(latestSnapshot)) return;
    }
    if (!latestSnapshot || dirtyProviders.size || lastAppliedSnapshotSequence !== snapshotSequence || !boundCommandReady(goal, ctx)) return;
    const { drainSnapshot, cause } = wake;
    const state = currentContinuationState(ctx, goal.goalId) ?? createContinuationState(goal.goalId);
    const saved = wakeState(state.wake);
    if (!cause || !wake.valid?.() || saved.used.includes(cause.key) || saved.sends >= MAX_AUTOMATIC_CONTINUATIONS) {
      clearIdleContinuation();
      await considerWake(goal, ctx, false, undefined, undefined, wake.workflowWait);
      return;
    }
    const prompt = `${continuationPrompt(goal, getWorkflow(ctx))}\n\nNext action: ${cause.reason}`;
    const content = drainSnapshot
      ? "Background activity for the active goal is no longer running. Inspect any subagent callbacks or final results, then continue the completion audit before marking the goal complete.\n\n" + prompt
      : prompt;
    saved.used = [...new Set([...saved.used, ...(cause.keys ?? [cause.key])])];
    saved.sends++;
    delete saved.reason;
    delete saved.nextAction;
    if (saved.pending?.includes(cause.key)) {
      saved.used.push(...saved.pending.filter(key => key !== cause.key));
      delete saved.pending;
    }
    appendContinuationState({ ...state, wake: saved });
    continuationQueuedFor = goal.goalId;
    try {
      sendGoalContinuation(goal, content, drainSnapshot ? "background-drained" : "continuation", drainSnapshot, cause);
      if (idleContinuation === wake) clearIdleContinuation();
    } catch (error) {
      if (idleContinuation !== wake) return;
      continuationQueuedFor = null;
      notifyGoal(ctx, `Goal continuation could not be sent: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  type StartRequest = {
    objective: string;
    direct?: boolean;
    images?: InputEvent["images"];
    explicit?: boolean;
  };
  let deferredStart: { request: StartRequest; previous: string } | undefined;
  let switchDialog: AbortController | undefined;
  const cancelStart = () => {
    deferredStart = undefined;
    switchDialog?.abort();
    switchDialog = undefined;
  };

  // The caller consumes direct input unless Pi should expand and deliver it itself.
  const requestStart = async (ctx: ExtensionContext, request: StartRequest, deferredFrom?: string): Promise<boolean> => {
    const { objective, direct, images } = request;
    const command = resolveGoalCommand(pi, objective);
    if (command && !commandAvailable(pi, command)) {
      throw new Error(`Command /${command.name} is unavailable at its registered source.`);
    }
    const owner = command?.source === "skill"
      ? workflowOwnerFromSkill(command.name.slice("skill:".length), command.path, registeredSkillPath)
      : null;
    if (direct && !owner) return deferredFrom === undefined;
    const objectiveError = validateObjective(objective);
    if (objectiveError) throw new Error(objectiveError);
    const current = getGoal(ctx);
    const saved = requestTaskContext(pi, "saved").savedGoal;
    const unfinished = current && current.status !== "complete" ? current : undefined;
    const prior = unfinished ?? (saved && (saved.status === "active" || saved.status === "paused") ? saved : undefined);
    // Completing the original Goal while busy removes the conflict, not the request.
    const identity = prior?.goalId ?? prior?.objective ?? current?.goalId;
    if (deferredFrom !== undefined && deferredFrom !== identity) return false;
    if (switchDialog || deferredStart) {
      const message = "A Goal switch is already pending. This request was not queued. Try again after the first switch.";
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else console.error(message);
      return false;
    }
    if (owner && !unfinished) {
      const active = getWorkflow(ctx);
      if (active?.name === owner.name && active.path === owner.path && active.invocationArgs === command?.args &&
          boundPlanEntry(ctx.sessionManager.getBranch(), active)) {
        notifyGoal(ctx, "This workflow already owns the current plan.");
        return false;
      }
    }
    if (unfinished && (owner && unfinished.command?.source === "skill"
      ? unfinished.workflowBinding?.name === owner.name && unfinished.workflowBinding.path === owner.path &&
        unfinished.command.args === command?.args
      : unfinished.objective === objective)) {
      notifyGoal(ctx, unfinished.status === "paused" ? "Goal paused. Use /goal resume to continue." :
        unfinished.status === "budgetLimited" ? "Goal reached its token budget." : "This Goal is already running.");
      return false;
    }
    const switching = !!prior && (!!unfinished || prior.objective !== objective);
    if (switching) {
      if (!ctx.hasUI && !request.explicit) {
        console.error("Goal unchanged. Use /goal --replace <objective> to authorize a headless switch.");
        return false;
      }
      // A dialog swaps the editor. A model run settles via agent_settled, but manual
      // compaction has no such event. Only slash commands have waitForIdle().
      if (isForegroundBusy(ctx)) {
        const pending = { request, previous: prior.goalId ?? prior.objective };
        deferredStart = pending;
        if (!direct && !foregroundRunning && "waitForIdle" in ctx && typeof ctx.waitForIdle === "function") {
          try {
            await ctx.waitForIdle();
            if (deferredStart !== pending) return false;
          } finally {
            if (deferredStart === pending) deferredStart = undefined;
          }
          return requestStart(ctx, request, pending.previous);
        }
        return false;
      }
      if (ctx.hasUI) {
        const dialog = switchDialog = new AbortController();
        const generation = executionGeneration;
        try {
          const confirmed = await ctx.ui.confirm("Replace active goal?",
            `Current goal: ${flattenObjectiveForRail(prior.objective)}\nNew goal: ${flattenObjectiveForRail(objective)}`,
            { signal: dialog.signal });
          if (!confirmed || dialog.signal.aborted || generation !== executionGeneration || isForegroundBusy(ctx) ||
              getGoal(ctx)?.goalId !== current?.goalId || requestTaskContext(pi, "saved").savedGoal?.objective !== saved?.objective) return false;
          if (command && !commandAvailable(pi, command)) return false;
          if (owner && command) {
            const latest = workflowOwnerFromSkill(command.name.slice("skill:".length), command.path, registeredSkillPath);
            if (latest?.name !== owner.name || latest.path !== owner.path) return false;
          }
        } finally {
          if (switchDialog === dialog) {
            switchDialog = undefined;
            // A successful switch clears the old wake synchronously before this microtask.
            if (idleContinuation?.due) queueMicrotask(() => void tryIdleContinuation());
          }
        }
      }
    } else if (direct && deferredFrom === undefined && owner && command && (!preferences.autoStartFromOutcome || !AUTO_BIND_SKILLS.has(owner.name))) {
      recordWorkflow({ ...owner, invocationArgs: command.args });
      return true;
    }
    const goal = createGoalSnapshot(objective, null, undefined, command ?? undefined);
    if (command?.source === "skill") goal.workflowBinding = owner ? { name: owner.name, path: owner.path } : null;
    if (getWorkflow(ctx)) recordWorkflow(null);
    setGoal(goal, ctx, "command");
    if (command) {
      if (owner) recordWorkflow(owner);
      if (direct && deferredFrom === undefined) return true;
      const text = commandInvocation(command);
      pi.sendUserMessage(images?.length ? [{ type: "text", text }, ...images] : text,
        { deliverAs: "followUp", expandPromptTemplates: true });
      if (command.source === "extension") void considerWake(goal, ctx);
    } else {
      queueGoalContinuation(goal, ctx);
    }
    refreshDecision(ctx, true, false);
    return false;
  };

  const publishSnapshot = async (
    ctx: ExtensionContext, explicit = true,
    readMode: "cached" | "connect" = getGoal(ctx) || getWorkflow(ctx) ? "connect" : "cached",
    readOnly?: AbortSignal,
  ): Promise<ActivitySnapshot | null> => {
    const cachedOnly = readMode === "cached";
    bindProviderSubscriptions();
    const execution = executionGeneration;
    const sequence = ++snapshotSequence;
    const snapshot = await collectActivitySnapshot(ctx, [...providers.values()].map(provider => ({
      ...provider,
      getActivity: async () => {
        const cached = providerCache.get(provider.id);
        if (cached && !provider.onActivityChanged && !explicit && Date.now() < (compatibilityReadAt.get(provider.id) ?? 0)) return cached;
        if (cached && provider.onActivityChanged && !dirtyProviders.has(provider.id) &&
            !(typeof cached.nextDeadline === "number" && cached.nextDeadline <= Date.now())) return cached;
        if (sessionIdle === true) setSessionIdle("checking");
        dirtyProviders.delete(provider.id);
        let value: BackgroundProviderSnapshot;
        try {
          value = await provider.getActivity(ctx, { cachedOnly });
          if (provider.activityVersion === 1 && value.nextDeadline !== null &&
              (typeof value.nextDeadline !== "number" || !Number.isFinite(value.nextDeadline))) {
            throw new Error(`${provider.id}: activity v1 requires an explicit nextDeadline`);
          }
        } catch (error) {
          // A failed fresh read must not resurrect an older verified cache.
          if (execution === executionGeneration && providers.get(provider.id) === provider &&
              sequence >= (providerCacheSequences.get(provider.id) ?? 0)) {
            providerCacheSequences.set(provider.id, sequence);
            providerCache.delete(provider.id);
          }
          throw error;
        }
        // Explicit inspections may finish before an older notification read.
        if (!readOnly?.aborted && execution === executionGeneration && providers.get(provider.id) === provider &&
            sequence >= (providerCacheSequences.get(provider.id) ?? 0)) {
          providerCacheSequences.set(provider.id, sequence);
          if (cachedOnly && value.coverage === "unverified") providerCache.delete(provider.id);
          else providerCache.set(provider.id, value);
          if (!provider.onActivityChanged) compatibilityReadAt.set(provider.id, Date.now() + POLL_INTERVAL_MS);
        }
        return value;
      },
    })), foregroundRunning, Date.now(), launchGoals);
    if (execution !== executionGeneration || readOnly?.aborted) return null;
    if (sequence < lastAppliedSnapshotSequence) return latestSnapshot;
    lastAppliedSnapshotSequence = sequence;
    latestSnapshot = snapshot;
    armProviderDeadline();

    const goal = currentGoalSnapshot(ctx);
    const wakePlan = planBackgroundDrainWake(backgroundDrainTracker, goal, snapshot);
    if (!readOnly) backgroundDrainTracker = wakePlan.nextTracker;
    if (!readOnly && isPokeable(goal) && wakePlan.wakeSignature) {
      const state = currentContinuationState(ctx, goal.goalId);
      if (!state?.blocked) {
        // Persist external progress now: a foreground/callback turn may cancel its delayed wake.
        const wake = wakeState(state?.wake);
        const keys = (wakePlan.wakeSignatures ?? [wakePlan.wakeSignature]).map(key => `result:${key}`).filter(key => !wake.used.includes(key));
        if (keys.length) {
          wake.pending = [...new Set([...(wake.pending ?? []), ...keys])];
          wake.used = wake.used.filter(id => id !== "declared");
          appendContinuationState({ ...createContinuationState(goal.goalId), wake,
            ...(state?.awaitingDetachedStep && { awaitingDetachedStep: true }) });
        }
        lastAgentEvidence = null;
        if (!snapshot.foregroundRunning && !settlingExecution && keys.length) void considerWake(goal, ctx, false, snapshot);
      }
    }

    refreshDecision(ctx);
    updateSessionIdle(goal);
    if (readOnly) return snapshot;
    pi.events.emit(EVENT_ACTIVITY, snapshot);
    if (execution !== executionGeneration) return null;
    const attention = terminalAttentionSignature(snapshot);
    if (attention && attention !== lastAttentionSignature) {
      lastAttentionSignature = attention;
      pi.events.emit(EVENT_TERMINAL_ATTENTION, snapshot);
      if (execution !== executionGeneration) return null;
    }
    if (!readOnly && idleContinuation?.due) void tryIdleContinuation(snapshot);
    return snapshot;
  };

  const collectIfPossible = (): void => {
    const ctx = currentCtx;
    if (!ctx) {
      return;
    }
    if (collecting) {
      collectionPending = true;
      return;
    }
    collecting = true;
    const session = sessionGeneration;
    void publishSnapshot(ctx, false).finally(() => {
      if (session !== sessionGeneration) return;
      collecting = false;
      if (collectionPending) {
        collectionPending = false;
        collectIfPossible();
      } else {
        syncPollingState();
      }
    });
  };

  const startPolling = (): void => {
    if (pollTimer) {
      return;
    }
    pollTimer = setInterval(collectIfPossible, POLL_INTERVAL_MS);
    pollTimer.unref?.();
  };

  const stopPolling = (): void => {
    if (!pollTimer) {
      return;
    }
    clearInterval(pollTimer);
    pollTimer = undefined;
  };

  const syncPollingState = (): void => {
    bindProviderSubscriptions();
    armProviderDeadline();
    const ctx = currentCtx;
    const goal = ctx ? currentGoalSnapshot(ctx) : null;
    if (ctx && [...providers.values()].some(provider => !provider.onActivityChanged) &&
        (isPokeable(goal) || latestSnapshot?.backgroundRunning === true)) {
      startPolling();
    } else {
      stopPolling();
    }
  };

  function armProviderDeadline(): void {
    if (providerDeadline) clearTimeout(providerDeadline);
    providerDeadline = undefined;
    if (!currentCtx) return;
    const goal = getGoal(currentCtx);
    if (isForegroundBusy(currentCtx) || (goal && (!isPokeable(goal) || currentContinuationState(currentCtx, goal.goalId)?.blocked))) return;
    const deadlines = [...providerCache.values()].map(value => value.nextDeadline)
      .filter((value): value is number => typeof value === "number" && value > Date.now());
    if (!deadlines.length) return;
    const execution = executionGeneration;
    providerDeadline = setTimeout(() => {
      providerDeadline = undefined;
      if (execution === executionGeneration) collectIfPossible();
    }, Math.min(MAX_TIMER_DELAY_MS, Math.max(1, Math.min(...deadlines) - Date.now())));
    providerDeadline.unref?.();
  }

  function bindProviderSubscriptions(): void {
    for (const provider of providers.values()) {
      if (!provider.onActivityChanged || providerBindings.get(provider.id) === executionGeneration) continue;
      providerUnsubscribers.get(provider.id)?.();
      const execution = executionGeneration;
      providerBindings.set(provider.id, execution);
      providerUnsubscribers.set(provider.id, provider.onActivityChanged(() => {
        if (!currentCtx || execution !== executionGeneration || providers.get(provider.id) !== provider) return;
        activityGeneration += 1;
        dirtyProviders.add(provider.id);
        if (sessionIdle === true) setSessionIdle("checking");
        collectIfPossible();
      }, currentCtx));
    }
  }

  const installGoalWidget = (ctx: ExtensionContext): void => {
    if (!ctx.hasUI) {
      return;
    }
    setNavigatorPanel(
      ctx,
      EXTENSION_NAME,
      (tui, theme) => {
        const inputIsEditor = (): boolean => {
          const focus = tui as typeof tui & { getFocusedComponent?(): Partial<CustomEditor> | null };
          if (typeof focus.getFocusedComponent !== "function" || tui.hasOverlay()) return false;
          // Duck typing survives Pi's bundled/jiti module boundaries. Unknown
          // custom editors and dialog components keep ownership of Escape.
          const editor = focus.getFocusedComponent();
          return typeof editor?.onEscape === "function" &&
            typeof editor.isShowingAutocomplete === "function" && !editor.isShowingAutocomplete();
        };
        terminalInputIsEditor = inputIsEditor;
        const requestRender = (force = false): void => {
          try {
            tui.requestRender(force);
          } catch {
            // UI paint is best-effort only.
          }
        };
        const scheduler = createRenderScheduler(() => requestRender(false));
        const refresh = (force = false): void => {
          if (force) {
            scheduler.cancel();
            // Height transitions must reset main-screen differential state so
            // Working/Elapsed lines keep rewriting in place instead of stacking.
            requestRender(true);
            return;
          }
          scheduler.request();
        };
        refreshGoalWidget = refresh;

        return {
          dispose() {
            scheduler.dispose();
            if (terminalInputIsEditor === inputIsEditor) terminalInputIsEditor = undefined;
            if (refreshGoalWidget === refresh) {
              refreshGoalWidget = undefined;
            }
          },
          invalidate() {},
          render(width: number): string[] {
            const inspection = inspectTaskContextDisplay(pi, ctx, width);
            const goal = inspection.displayGoal === undefined
              ? displayBranch.read(ctx.sessionManager) : inspection.displayGoal;
            scheduler.cancel();
            if (!goal || !isGoalClockVisible(goal)) {
              return [];
            }
            const nextRenderDelay = goalClockRefreshDelayMs(goal);
            if (nextRenderDelay !== null) scheduler.schedule(nextRenderDelay);
            // Schedule before handing visual ownership to Harness so its header
            // keeps ticking. An absent display response preserves standalone Goal.
            const inTodo = inspection.displayGoal === undefined
              ? requestTaskContext(pi, "inspect", goal, width).display : inspection.display;
            if (inTodo === true) {
              return [];
            }
            const fg = typeof theme?.fg === "function"
              ? (color: string, value: string) => theme.fg(color as never, value)
              : undefined;
            const lines = [renderGoalClockLine(goal, width, undefined, fg)];
            if (decision?.goalId === goal.goalId && decisionGoal?.status === goal.status) {
              lines.push(...renderGoalDecision(decision, Math.max(1, width), wrapTextWithAnsi));
            } else if (goal.reviewSummary) lines.push(truncateToWidth(`${goal.reviewSummary} · /goal resume`, width));
            return lines;
          },
        };
      },
      { placement: "aboveEditor" },
    );
  };

  const unsubscribeOperationAdmission = pi.events.on(OPERATION_RESUME_ADMISSION, (value) => {
    const request = value as Partial<OperationResumeRequest> | undefined;
    if (request?.version !== 1 || !request.owner || typeof request.reply !== "function") return;
    const ctx = currentCtx;
    const revision = executionGeneration;
    const preferencesRevision = operationAdmissionRevision;
    const reply = request.reply;
    const held = (reason: string) => reply({ allowed: false, reason, revision: executionGeneration });
    if (!operationOwnerMatches(ctx, request.owner) || !ctx) { held("Owning parent session or branch is inactive"); return; }
    const goal = getGoal(ctx);
    if ((request.owner.goalId ?? null) !== (goal?.goalId ?? null)) { held("Owning Goal is no longer current"); return; }
    if (goal && !preferences.autoContinue) { held("Goal automatic continuation is disabled"); return; }
    if (goal && !isPokeable(goal)) { held("Goal is not active"); return; }
    if (goal && currentContinuationState(ctx, goal.goalId)?.blocked) { held("Goal continuation requires human resume"); return; }
    if (goal && !boundCommandReady(goal, ctx)) { held("Bound workflow is not ready"); return; }
    const workflow = getWorkflow(ctx);
    if (workflow) request.pending?.();
    void (workflow ? operationResumeSchedulerGate(ctx.sessionManager.getBranch(), workflow, {
      scope: operationAdmissionScope,
      revision: JSON.stringify([request.owner.sessionId, request.owner.workspace, request.owner.branchId, goal?.goalId, revision, preferencesRevision]),
      getEntries: () => ctx.sessionManager.getBranch(),
    }) : Promise.resolve({ ok: true as const, waitUntil: undefined, isCurrent: () => true })).then((gate) => {
      if (ctx !== currentCtx || revision !== executionGeneration || preferencesRevision !== operationAdmissionRevision || !operationOwnerMatches(currentCtx, request.owner!)) {
        held("Parent execution changed during resume admission"); return;
      }
      const latest = getGoal(ctx);
      if ((request.owner!.goalId ?? null) !== (latest?.goalId ?? null)) { held("Owning Goal changed during resume admission"); return; }
      if (latest && !preferences.autoContinue) { held("Goal automatic continuation is disabled"); return; }
      if (latest && (!isPokeable(latest) || currentContinuationState(ctx, latest.goalId)?.blocked)) {
        held("Goal became held during resume admission"); return;
      }
      if (!gate.ok) { held(gate.reason); return; }
      if (JSON.stringify(getWorkflow(ctx)) !== JSON.stringify(workflow) || !gate.isCurrent()) {
        held("Bound workflow changed during resume admission"); return;
      }
      if (gate.waitUntil && gate.waitUntil > Date.now()) { held("Workflow scheduler is waiting"); return; }
      // An in-process capability lets the dispatcher validate this admission
      // after its last await and immediately before releasing execution.
      const isCurrent = (): boolean => {
        if (ctx !== currentCtx || revision !== executionGeneration || preferencesRevision !== operationAdmissionRevision
          || !operationOwnerMatches(currentCtx, request.owner!)) return false;
        const active = getGoal(ctx);
        if ((request.owner!.goalId ?? null) !== (active?.goalId ?? null)) return false;
        if (JSON.stringify(getWorkflow(ctx)) !== JSON.stringify(workflow)) return false;
        if (!gate.isCurrent()) return false;
        return !active || (preferences.autoContinue && isPokeable(active)
          && !currentContinuationState(ctx, active.goalId)?.blocked && boundCommandReady(active, ctx));
      };
      reply({ allowed: true, revision, isCurrent });
    }, () => held("Workflow admission evidence is unavailable"));
  });

  pi.events.on(EVENT_REGISTER_PROVIDER, (provider) => {
    const candidate = provider as Partial<BackgroundActivityProvider> | undefined;
    if (!candidate || typeof candidate.id !== "string" || typeof candidate.getActivity !== "function") {
      return;
    }
    const accepted = candidate as BackgroundActivityProvider;
    if (accepted.activityVersion !== undefined && accepted.activityVersion !== 1) return;
    if (accepted.activityVersion === 1 && typeof accepted.onActivityChanged !== "function") return;
    providerUnsubscribers.get(accepted.id)?.();
    providerUnsubscribers.delete(accepted.id);
    providers.set(accepted.id, accepted);
    activityGeneration += 1;
    providerCache.delete(accepted.id);
    providerCacheSequences.set(accepted.id, ++snapshotSequence);
    dirtyProviders.add(accepted.id);
    if (sessionIdle === true) setSessionIdle("checking");
    providerBindings.delete(accepted.id);
    bindProviderSubscriptions();
    if (latestSnapshot) collectIfPossible();
  });

  // Both auto-start and manual resume must recover the same command and workflow checks.
  const prepareSavedGoal = (ctx: ExtensionContext, objective: string, previous?: GoalSnapshot, handoffOwner?: string) => {
    const invalid = validateObjective(objective);
    if (invalid) return invalid;
    const owner = getWorkflow(ctx);
    if (!previous && owner && !workflowAvailable(owner)) return `Restore /skill:${owner.name} before continuing its Todo.`;
    const restoredOwner = previous ? resolveResumeOwner(previous, ctx) : null;
    if (typeof restoredOwner === "string") return restoredOwner;
    if (objective.startsWith("/") && (!previous?.command || previous.objective.trim() !== objective)) {
      return "Reinvoke the original command to continue this Goal.";
    }
    const command = previous ? previous.command : owner ? resolveGoalCommand(pi, `/skill:${owner.name}`) : null;
    const goal = createGoalSnapshot(objective, null, undefined, command ?? undefined);
    if (handoffOwner && restoredOwner?.name !== handoffOwner) return "Reinvoke the original workflow to continue its Todo.";
    if (command?.source === "skill") {
      const binding = previous ? restoredOwner : owner;
      goal.workflowBinding = binding ? { name: binding.name, path: binding.path } : null;
    }
    const plan = restoredOwner && previous ? boundPlanEntry(ctx.sessionManager.getBranch(), restoredOwner, previous.goalId) : undefined;
    return { goal, restore: restoredOwner, plan };
  };

  const acceptOutcome = (ctx: ExtensionContext, event: OutcomeAcceptedEvent): string => {
    const saved = event.outcome;
    const current = getGoal(ctx);
    if (current && current.goalId === saved.goalId) {
      if (current.status === "active") return "Goal is running.";
      if (current.status === "budgetLimited") return "Goal reached its token budget.";
      return `Goal ${current.status}.`;
    }
    if (saved.status !== "active") return `Goal ${saved.status}.`;
    if (current && current.status !== "complete") return "Goal saved. Another Goal owns execution. Inspect it with /goal.";
    const reopenedGoal = current?.status === "complete" && current.goalId === event.reopenedGoalId ? current : undefined;
    if (saved.goalId || (event.reopenedGoalId && !reopenedGoal)) return "Goal saved. Reinvoke its original Goal or workflow to continue.";
    const objective = saved.objective.trim();
    if (!canStartGoalFromOutcome(saved, reopenedGoal)) {
      if (objective.startsWith("/")) return "Goal saved. Reinvoke the original command to continue.";
      if (preferences.autoStartFromOutcome) return "Goal saved. Auto-start requires completion criteria in goal.doneWhen. Use /goal resume to start it manually.";
    }
    if (!preferences.autoStartFromOutcome) return "Goal saved. Use /goal resume to start it.";
    const prepared = prepareSavedGoal(ctx, objective, reopenedGoal);
    if (typeof prepared === "string") {
      if (reopenedGoal) notifyGoal(ctx, `Cannot reopen Goal: ${prepared}`, "error");
      return `Goal saved. ${prepared}`;
    }
    if (prepared.restore) recordWorkflow(prepared.restore, prepared.plan);
    setGoal(prepared.goal, ctx, "runtime", "bind");
    resetContinuationState(prepared.goal);
    return "Goal is running.";
  };

  const unsubscribeOutcomeAccepted = pi.events.on(OUTCOME_ACCEPTED_EVENT, (value: unknown) => {
    const ctx = currentCtx;
    const event = value as OutcomeAcceptedEvent | null;
    if (!ctx || typeof event?.outcome?.objective !== "string" ||
        typeof event.sessionId !== "string" || event.sessionId !== ctx.sessionManager.getSessionId()) return;
    event.feedback = acceptOutcome(ctx, event);
  });

  const unsubscribeDetachedStep = pi.events.on(DETACHED_STEP_COMPLETED_EVENT, (value: unknown) => {
    const ctx = currentCtx;
    const event = value as { sessionId?: string; goalId?: string; hasRemaining?: boolean } | null;
    if (!ctx || !event?.goalId || event.sessionId !== ctx.sessionManager.getSessionId() || typeof event.hasRemaining !== "boolean") return;
    const goal = getGoal(ctx);
    if (!goal || goal.goalId !== event.goalId) return;
    const state = currentContinuationState(ctx, goal.goalId);
    if (!state?.awaitingDetachedStep) return;
    if (state.blocked || !isPokeable(goal)) {
      if (!event.hasRemaining) appendContinuationState({ ...state, awaitingDetachedStep: false });
      return;
    }
    appendContinuationState({ ...createContinuationState(goal.goalId), ...(state.wake && { wake: state.wake }),
      awaitingDetachedStep: event.hasRemaining });
  });

  const inspectGoal = (ctx: ExtensionContext, target?: GoalSnapshot) => {
    const current = target ?? getGoal(ctx);
    const savedGoal = requestTaskContext(pi, "saved").savedGoal;
    const saved = !target || savedGoal?.goalId === target.goalId ? savedGoal : undefined;
    const goal = current?.status === "complete" && saved && saved.goalId !== current.goalId ? null : current;
    const bound = saved && goal && saved.goalId === goal.goalId;
    const continuation = goal ? currentContinuationState(ctx, goal.goalId) : null;
    const permissionHold = goal ? currentPermissionHold(ctx, goal.goalId) : null;
    const stall = observeGoalStall(goal, continuation, { foregroundRunning, backgroundRunning: latestSnapshot?.backgroundRunning ?? false });
    const displayed = bound ? { ...goal, objective: saved.objective } : goal;
    const executionDecision = !goal ? undefined : goal.goalId === decision?.goalId && goal.status === decisionGoal?.status
      ? decision : replayGoalDecision(ctx.sessionManager.getBranch(), automaticContinuation())?.decision;
    return {
      content: [{ type: "text" as const, text: formatGoal(displayed, continuation, stall, preferences, permissionHold, saved, executionDecision) }],
      details: { goal: displayed ?? saved ?? null,
        executionStatus: goal?.status ?? (saved?.status === "active" ? "saved" : saved?.status ?? null),
        decision: executionDecision ?? null,
        continuation, permissionHold, stall, preferences: { ...preferences },
        timing: goal ? goalTiming(goal) : null, hasGoal: !!(goal || saved) },
    };
  };

  const finishGoalControl = (action: "pause" | "resume", ctx: ExtensionContext): void => {
    if (action === "pause" && isForegroundBusy(ctx)) ctx.abort?.();
    refreshDecision(ctx, true);
  };

  async function recheckGoal(ctx: ExtensionContext, goal = getGoal(ctx)) {
    if (!goal || goal.status === "complete") return;
    if (dispatch?.goalId === goal.goalId) {
      const receipt = readDispatch(ctx.sessionManager.getBranch(), goal.goalId);
      if (receipt) applyDispatchReceipt(receipt);
      refreshDecision(ctx);
      notifyGoal(ctx, dispatch
        ? dispatchDecision(dispatch, dispatchLive, goal.workflowBinding?.name ?? "Current session").reason
        : "The original dispatch is no longer pending.");
      return;
    }
    const owner = resolveResumeOwner(goal, ctx);
    if (typeof owner === "string") { notifyGoal(ctx, owner, "warning"); return; }
    if (owner && ISSUE_WORKFLOW_SKILLS.has(owner.name)) {
      const plan = boundPlanEntry(ctx.sessionManager.getBranch(), owner, goal.goalId);
      if (plan) {
        const result = await reconcileWorkflow(goal, ctx, owner, plan);
        if (result && decision) notifyGoal(ctx, `Check finished. ${describeGoalDecision(decision).join("\n")}`);
        else notifyGoal(ctx, "The original workflow changed during the check. Inspect the current Goal and use /goal recheck.", "warning");
      }
      else notifyGoal(ctx, "Restore the original workflow plan binding before checking it.", "warning");
      return;
    }
    if (decisionCheck) return;
    const execution = executionGeneration;
    const signal = AbortSignal.timeout(SCHEDULER_TIMEOUT_MS);
    await observeDecisionCheck(ctx, "Checking original background activity.", async () => {
      await Promise.race([
        publishSnapshot(ctx, true, "connect", signal),
        new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
    });
    if (execution !== executionGeneration) return;
    if (signal.aborted) decisionObservation = { state: "stalled", owner: "Current session",
      reason: "The coordinator could not confirm the original background operations. They may still be running.", nextAction: "Use /goal recheck when their observer is reachable." };
    refreshDecision(ctx, true);
  }

  const controlCurrentGoal = (action: "pause" | "resume", ctx: ExtensionContext, current: GoalSnapshot, fromPanel = false): boolean | Promise<boolean> => {
    if (action === "resume") {
      const result = resumeGoal(ctx, "command", current, fromPanel);
      if (!result.ok) {
        ctx.ui.notify(result.message, "warning");
        return false;
      }
      if (result.pending) {
        const pending = result.pending.then(outcome => {
          if (!outcome.ok && currentCtx?.sessionManager === ctx.sessionManager && getGoal(ctx)?.goalId === current.goalId &&
              !isForegroundBusy(ctx)) ctx.ui.notify(outcome.message, "warning");
          return outcome.ok;
        });
        return fromPanel ? true : pending;
      }
    } else {
      if (current.status !== "active") {
        ctx.ui.notify(`Goal is already ${current.status}.`, "warning");
        return false;
      }
      setGoal(goalWithStatus(current, "paused"), ctx, "command");
    }
    finishGoalControl(action, ctx);
    return true;
  };

  // Explicit controls can attach execution to a saved Goal or legacy checklist.
  // Pausing writes a paused snapshot directly, so it cannot queue a kickoff.
  const controlGoal = (action: "pause" | "resume", ctx: ExtensionContext, expectedSavedObjective?: string): GoalSnapshot | Promise<boolean> | undefined => {
    const current = getGoal(ctx);
    const { savedGoal, handoffOwner } = requestTaskContext(pi, "saved");
    if (expectedSavedObjective !== undefined &&
        (savedGoal?.objective !== expectedSavedObjective || savedGoal.status !== "active" || savedGoal.goalId)) return;
    const warn = (message: string) => ctx.ui.notify(message, "warning");
    // The explicit controls advertised by the retry hold target its execution, never a panel's saved task.
    const detachedControl = expectedSavedObjective === undefined && current && current.status !== "complete" &&
      savedGoal && current.goalId !== savedGoal.goalId && currentContinuationState(ctx, current.goalId)?.awaitingDetachedStep !== undefined;
    if (!detachedControl && savedGoal && (!current || current.goalId !== savedGoal.goalId)) {
      if (current && current.status !== "complete") {
        warn("A different Goal still owns execution. Inspect it with /goal. Use /goal clear to release it before switching tasks.");
        return;
      }
      if (savedGoal.status === "complete" || savedGoal.status === "cancelled") {
        warn(`This Goal is ${savedGoal.status}.`);
        return;
      }
      const previous = current?.status === "complete" && current.goalId === savedGoal.reopenedGoalId ? current : undefined;
      if (savedGoal.goalId || (savedGoal.reopenedGoalId && !previous)) {
        warn("This task has a previous execution or workflow binding. Reinvoke its original Goal or workflow to continue.");
        return;
      }
      const prepared = prepareSavedGoal(ctx, savedGoal.objective, previous, handoffOwner);
      if (typeof prepared === "string") { warn(prepared); return; }
      const { goal } = prepared;
      if (prepared.restore) recordWorkflow(prepared.restore, prepared.plan);
      setGoal(action === "pause" ? goalWithStatus(goal, "paused") : goal, ctx, "command", "adopt");
      if (action === "resume") queueGoalContinuation(goal, ctx);
      finishGoalControl(action, ctx);
      return goal;
    }
    if (current) {
      const result = controlCurrentGoal(action, ctx, current);
      if (result instanceof Promise) return result;
    }
    else warn(`No saved Goal or unfinished Todo to ${action}.`);
  };

  const completeGoalByCommand = (ctx: ExtensionContext, goal: GoalSnapshot): void => {
    const releaseOwner = goal.status !== "complete" ? boundWorkflow(goal, ctx) : null;
    const release = releaseOwner && ownsCurrentRun(ctx.sessionManager.getBranch(), releaseOwner, goal.goalId);
    setGoal(goalWithStatus(goal, "complete"), ctx, "command");
    if (release) recordWorkflow(null);
    refreshDecision(ctx, true);
  };

  const editGoal = (ctx: ExtensionContext, goal: GoalSnapshot, action: "edit" | "budget", value?: string): boolean => {
    const warn = (message: string): false => {
      ctx.ui.notify(message, "warning");
      return false;
    };
    if (goal.status !== "active" && goal.status !== "paused" && !(action === "budget" && goal.status === "budgetLimited")) return warn(`This Goal is ${goal.status}.`);
    if (goal.command || goal.workflowBinding || goal.objective.startsWith("/") ||
        (goal.workflowBinding === undefined && currentWorkflowOwner(ctx.sessionManager.getBranch(), goal.goalId))) {
      return warn("This Goal is bound to a command or workflow. Change it through the original command or workflow.");
    }
    if (isForegroundBusy(ctx) || continuationQueuedFor === goal.goalId) return warn("Wait for the current turn to finish before changing this Goal.");
    if (typeof value !== "string") return false;
    const text = value.trim();
    const updated = { ...goal, updatedAt: Math.floor(Date.now() / 1000) };
    if (action === "edit") {
      const invalid = validateObjective(text);
      if (invalid) return warn(invalid);
      if (text.startsWith("/")) return warn("Use /goal to start a command-bound Goal.");
      if (text === goal.objective) return false;
      updated.objective = text;
    } else {
      const budget = text === "" ? null : /^\d+$/.test(text) ? Number(text) : NaN;
      if (budget !== null && (!Number.isSafeInteger(budget) || validateTokenBudget(budget))) {
        return warn("Token budget must be a positive whole number, or empty to remove it.");
      }
      if (budget !== null && budget <= goal.usage.tokensUsed) return warn("Token budget must be greater than tokens already used.");
      if (budget === goal.tokenBudget) return false;
      updated.tokenBudget = budget;
      budgetedGoal = goal.status === "active" && budget ? goal.goalId : undefined;
      if (goal.status === "budgetLimited") {
        setGoal(goalWithStatus(updated, "paused"), ctx, "command");
        return true;
      }
    }
    // An edit on the same Goal leaves its pending wake, retry state, and clock intact.
    pi.appendEntry(EXTENSION_NAME, goalSetEntry(updated, "command"));
    decisionGoal = updated;
    if (action === "edit") requestTaskContext(pi, "edit", updated);
    refreshGoalWidget?.();
    return true;
  };

  const unsubscribePanel = pi.events.on(GOAL_PANEL_START_EVENT, value => {
    const request = value as GoalPanelStartRequest | undefined;
    if (request?.action === "probe") {
      request.available = true;
      return;
    }
    const ctx = currentCtx;
    if (!request || !ctx?.hasUI || (ctx.mode !== "tui" && request.action !== "start")) return;
    if (request.action === "state") {
      request.autoContinue = automaticContinuation();
      request.canContinue = !request.autoContinue && !isForegroundBusy(ctx) && continuationQueuedFor !== panelGoal?.goalId;
      if (panelGoal) Object.assign(request, panelGoal);
      else {
        delete request.goalId;
        delete request.held;
      }
      return;
    }
    if (typeof request.sessionId !== "string" || request.sessionId !== ctx.sessionManager.getSessionId?.()) return;
    if (request.action === "start") {
      delete request.startedGoalId;
      if (typeof request.objective === "string") {
        const started = controlGoal("resume", ctx, request.objective);
        if (started && !(started instanceof Promise)) request.startedGoalId = started.goalId;
      }
      return;
    }
    delete request.handled;
    const goal = getGoal(ctx);
    if (!goal || goal.goalId !== request.goalId) return;
    switch (request.action) {
      case "pause":
      case "resume":
        if (!controlCurrentGoal(request.action, ctx, goal, true)) return;
        break;
      case "recheck":
        void recheckGoal(ctx, goal);
        break;
      case "complete":
        if (goal.status === "complete") return;
        completeGoalByCommand(ctx, goal);
        break;
      case "cancel":
        clearGoal(ctx, "command");
        notifyGoal(ctx, "Goal cleared.");
        break;
      case "details":
        ctx.ui.notify(inspectGoal(ctx, goal).content[0]!.text, "info");
        break;
      case "edit":
      case "budget":
        if (!editGoal(ctx, goal, request.action, request.value)) return;
        break;
      default:
        return;
    }
    request.handled = true;
  });

  const changePreference = async (ctx: ExtensionCommandContext, key: keyof GoalPreferences, enabled: boolean): Promise<void> => {
    const previous = preferences;
    preferences = writeGoalPreference(key, enabled);
    operationAdmissionRevision += 1;
    if (previous.autoContinue !== preferences.autoContinue) clearIdleContinuation();
    refreshDecision(ctx);
    if (!previous.autoContinue && preferences.autoContinue) {
      const snapshot = await publishSnapshot(ctx);
      const goal = getGoal(ctx);
      if (snapshot && isPokeable(goal) && !isForegroundBusy(ctx) && !snapshot.backgroundRunning && !hasUnverifiedActivity(snapshot)) {
        await considerWake(goal, ctx);
      }
    }
  };
  const openSettings = async (ctx: ExtensionCommandContext): Promise<void> => {
    currentCtx = ctx;
    if (ctx.hasUI && ctx.mode !== "rpc" && typeof ctx.ui.custom === "function") {
      await ctx.ui.custom<void>((tui, theme, _kb, done) => createGoalSettingsPage(theme, {
        get: () => ({ ...preferences }),
        change: (key, enabled) => changePreference(ctx, key, enabled),
      }, () => tui.requestRender(), () => done(), () => tui.terminal?.rows ?? 32));
    } else {
      ctx.ui.notify(`${formatPreferences(preferences)}\nPreferences: ${goalPreferencesPath()}`, "info");
    }
  };
  const autoStartControl = {
    id: "goal-auto-start",
    label: "Auto-start Goals",
    values: ["Off", "On"],
    get: () => preferences.autoStartFromOutcome ? "On" : "Off",
    async change(value: string, ctx: ExtensionCommandContext) {
      if (value !== "On" && value !== "Off") throw new Error("Invalid Auto-start Goals mode.");
      await changePreference(ctx, "autoStartFromOutcome", value === "On");
    },
  };
  const registerSettings = () => pi.events.emit("harness-settings:register", autoStartControl);
  const unsubscribeSettingsRequest = pi.events.on("harness-settings:request", registerSettings);
  registerSettings();

  pi.registerCommand("goal", {
    description: "Create, inspect, pause, resume, recheck, clear, or complete the active goal; configure persistent goal settings",
    getArgumentCompletions: goalArgumentCompletions,
    handler: async (args, ctx) => {
      currentCtx = ctx;
      const trimmed = args.trim();
      const current = getGoal(ctx);

      if (trimmed === "settings" || trimmed.startsWith("settings ")) {
        if (trimmed === "settings") {
          await openSettings(ctx);
          return;
        }
        const [, name, mode, ...extra] = trimmed.split(/\s+/);
        const setting = name === "auto-start-from-outcome" ? "auto-run" : name;
        if (setting !== undefined && (!GOAL_SETTINGS.includes(setting as typeof GOAL_SETTINGS[number]) ||
            (mode !== "on" && mode !== "off") || extra.length > 0)) {
          notifyGoal(ctx, "Usage: /goal settings [auto-continue|conversational-resume|pause-on-escape|auto-run on|off]", "warning");
          return;
        }
        if (setting !== undefined) {
          try {
            const key = setting === "auto-continue" ? "autoContinue"
              : setting === "conversational-resume" ? "conversationalResume"
                : setting === "pause-on-escape" ? "pauseOnEscape" : "autoStartFromOutcome";
            await changePreference(ctx, key, mode === "on");
          } catch (error) {
            notifyGoal(ctx, error instanceof Error ? error.message : String(error), "error");
            return;
          }
        }
        ctx.ui.notify(`${formatPreferences(preferences)}\nPreferences: ${goalPreferencesPath()}`, "info");
        return;
      }

      if (!trimmed) {
        ctx.ui.notify(inspectGoal(ctx).content[0]!.text, "info");
        return;
      }

      if (trimmed === "recheck") {
        await recheckGoal(ctx);
        return;
      }
      if (trimmed === "pause" || trimmed === "resume") {
        await controlGoal(trimmed, ctx);
        return;
      }

      if (trimmed === "clear") {
        clearGoal(ctx, "command");
        notifyGoal(ctx, "Goal cleared.");
        return;
      }

      if (trimmed === "complete") {
        if (!current) {
          notifyGoal(ctx, "No goal is set.", "warning");
          return;
        }
        completeGoalByCommand(ctx, current);
        return;
      }

      try {
        const explicit = /^--replace(?:\s|$)/.test(trimmed);
        await requestStart(ctx, { objective: explicit ? trimmed.slice(9).trim() : trimmed, explicit });
      } catch (error) {
        notifyGoal(ctx, error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerTool({
    name: "get_goal",
    label: "Get Goal",
    description: "Inspect the current pi-better-goal objective, status, and timing.",
    promptSnippet: "Inspect the current goal, status, token budget, tokens used, active time, and total elapsed time.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      return inspectGoal(ctx);
    },
  });

  pi.registerTool({
    name: "update_goal",
    label: "Update Goal",
    description: "Mark the Goal complete after verifying the requested outcome. For each recorded doneWhen criterion, supply its exact text and observed result in evidence. If the Goal has no criteria, use its objective. A scheduler finish alone only confirms that workflow actions have settled. For a standalone Goal only, before yielding use continue with a concrete nextAction once, or human with the required user action. Never request a turn to poll.",
    promptSnippet: "Mark the current Codex-style goal complete after verification.",
    parameters: Type.Object({
      evidence: Type.Optional(Type.Array(Type.Object({
        criterion: Type.String(),
        result: Type.String({ description: "Observed result and its source, such as a test run, deployment receipt, or issue state." }),
      }))),
      status: Type.String({ description: "complete, continue or human" }),
      nextAction: Type.Optional(Type.String({ maxLength: 512 })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = params as { status: string; nextAction?: string; evidence?: Array<{ criterion: string; result: string }> };
      if (input.status === "continue" || input.status === "human") {
        const goal = getGoal(ctx);
        const action = input.nextAction?.trim();
        const prior = goal && currentContinuationState(ctx, goal.goalId);
        if (!isPokeable(goal) || getWorkflow(ctx) || goal.workflowBinding || prior?.blocked || !action || action.length > 512) {
          return { content: [{ type: "text", text: "A concrete nextAction and an active, unheld standalone Goal are required." }], details: { ok: false } };
        }
        const wake = wakeState(prior?.wake);
        if (input.status === "continue" && wake.used.includes("declared")) {
          return { content: [{ type: "text", text: "The declared follow-up was already used. Continue useful work now or report what is missing." }], details: { ok: false } };
        }
        delete wake.reason;
        if (input.status === "human") {
          delete wake.nextAction;
          wake.reason = action;
          setGoal(goalWithStatus(goal, "paused", undefined, "handback"), ctx, "tool");
        } else wake.nextAction = action;
        appendContinuationState({ ...(prior ?? createContinuationState(goal.goalId)), wake });
        refreshDecision(ctx, input.status === "human");
        return { content: [{ type: "text", text: input.status === "human" ? `Goal paused. ${action}` : `Next action recorded: ${action}` }], details: { ok: true } };
      }
      if (input.status !== "complete") {
        return {
          content: [{ type: "text", text: "Only status:'complete' is accepted." }],
          details: { ok: false, goal: getGoal(ctx) },
        };
      }
      const current = getGoal(ctx);
      if (!current) {
        return {
          content: [{ type: "text", text: requestTaskContext(pi, "saved").savedGoal
            ? "For a saved Goal, record verified completion with update_todo and goal.status set to complete."
            : "No goal is set." }],
          details: { ok: false, goal: null },
        };
      }
      if (current.status === "complete") {
        return {
          content: [{ type: "text", text: "Goal already complete." }],
          details: { ok: true, goal: current },
        };
      }
      const releaseOwner = boundWorkflow(current, ctx);
      const gated = current.status === "active" ? releaseOwner : null;
      if (gated && !ownsCurrentRun(ctx.sessionManager.getBranch(), gated, current.goalId)) {
        return { content: [{ type: "text", text: "Goal not marked complete. A different workflow run is active. Resume the original Goal's run." }],
          details: { ok: false, goal: current } };
      }
      const branch = ctx.sessionManager.getBranch();
      const checkedPlan = gated ? completionPlan(branch, gated) : undefined;
      const verdict = gated ? await completionGate(branch, gated) : null;
      if (verdict && !verdict.allow) {
        return {
          content: [{ type: "text", text: verdict.message }],
          details: { ok: false, goal: current, due: verdict.due },
        };
      }
      const latest = getGoal(ctx);
      if (latest?.goalId !== current.goalId || latest.status !== current.status) {
        return { content: [{ type: "text", text: "Goal changed during the completion check. Read the current Goal." }], details: { ok: false, goal: latest } };
      }
      const activeOwner = boundWorkflow(latest, ctx);
      if (releaseOwner?.name !== activeOwner?.name || releaseOwner?.path !== activeOwner?.path ||
          (gated && !ownsCurrentRun(ctx.sessionManager.getBranch(), gated, current.goalId))) {
        return { content: [{ type: "text", text: "Workflow changed during the completion check. Read the current Goal." }], details: { ok: false, goal: latest } };
      }
      const activePlan = gated && activeOwner ? completionPlan(ctx.sessionManager.getBranch(), activeOwner) : undefined;
      if (checkedPlan?.path !== activePlan?.path || checkedPlan?.runId !== activePlan?.runId ||
          checkedPlan?.revision !== activePlan?.revision) {
        return { content: [{ type: "text", text: "The bound workflow run changed during the completion check. Check the current run before completing the Goal." }],
          details: { ok: false, goal: latest } };
      }
      const audit = requestTaskContext(pi, "audit", current);
      if (audit.enabled && !audit.auditHandled) {
        return { content: [{ type: "text", text: "Harness did not confirm the Todo audit. Update Harness before completing this Goal." }],
          details: { ok: false, goal: current } };
      }
      const criteria = audit.doneWhen?.length ? audit.doneWhen : audit.objective ? [audit.objective] : [];
      const evidence = [...input.evidence ?? [], ...audit.evidence ?? []];
      const missing = criteria.filter(criterion => !evidence.some(item => item.criterion === criterion && item.result.trim()));
      if (audit.ledgerBlocker || audit.openSteps?.length || missing.length) {
        // Once verification is supplied, varying inspection output cannot clear an old checklist.
        if (audit.detachedTodoOpen && !missing.length && !releaseOwner && (current.status === "active" || current.status === "paused")) {
          const state = currentContinuationState(ctx, current.goalId);
          if (!state?.awaitingDetachedStep) {
            // A first audit can arrive during a hold. Only explicit resume may release it.
            if (state && (state.blocked || current.status === "paused")) {
              appendContinuationState({ ...state, awaitingDetachedStep: true });
            } else {
              appendContinuationState({ ...createContinuationState(current.goalId), ...(state?.wake && { wake: state.wake }), awaitingDetachedStep: true });
            }
          }
        }
        const message = [
          "Verify the requested outcome before completing the Goal.",
          ...(audit.ledgerBlocker ? [audit.ledgerBlocker] : []),
          ...(audit.openSteps ?? []).map(step => `Open Todo: ${step}`),
          ...missing.map(criterion => `Missing evidence: ${criterion}`),
        ].join("\n");
        return { content: [{ type: "text", text: message }], details: { ok: false, goal: current, missing, openSteps: audit.openSteps } };
      }
      const goal = goalWithStatus(latest, "complete");
      const release = releaseOwner && ownsCurrentRun(ctx.sessionManager.getBranch(), releaseOwner, latest.goalId);
      setGoal(goal, ctx, "tool");
      if (release) recordWorkflow(null);
      const warning = verdict?.allow ? verdict.warning : undefined;
      return {
        content: [{ type: "text", text: warning ? `Goal marked complete. ${warning}` : "Goal marked complete." }],
        details: { ok: true, goal, ...(warning ? { warning } : {}) },
      };
    },
  });

  pi.registerTool({
    name: GOAL_RESUME_TOOL,
    label: "Resume Goal",
    description:
      "Resume the goal the user paused with escape, or one its workflow handed back, exactly like /goal resume. " + GOAL_RESUME_RULE,
    promptSnippet: "Resume the escape-paused or handed-back goal, only on the user's clear go-ahead.",
    parameters: Type.Object({
      reason: Type.Optional(Type.String({ description: "Short quote or summary of the user's go-ahead." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const reason = (params as { reason?: string }).reason;
      const current = getGoal(ctx);
      if (!preferences.conversationalResume) {
        return {
          content: [{ type: "text", text: "Conversational goal resume is disabled. Only the user can resume with /goal resume." }],
          details: { ok: false, goal: current },
        };
      }
      if (!agentResumable(current, preferences.conversationalResume)) {
        const text = current?.status === "paused"
          ? "This goal was paused with /goal pause or by the runtime. Only the user can resume it, with /goal resume."
          : "No goal is paused, so there is nothing to resume.";
        return { content: [{ type: "text", text }], details: { ok: false, goal: current } };
      }
      const admission = resumeGoal(ctx, "tool");
      const result = admission.ok && admission.pending ? await admission.pending : admission;
      if (!result.ok) {
        return { content: [{ type: "text", text: `Goal stays paused. ${result.message}` }], details: { ok: false, goal: getGoal(ctx) } };
      }
      return {
        content: [{ type: "text", text: "Goal resumed. Check the original continuation's receipt for delivery status." }],
        details: { ok: true, goal: result.goal, ...(reason ? { reason } : {}) },
      };
    },
  });

  pi.registerCommand("better-activity", {
    description: "Show foreground/background activity known to pi-better-goal",
    handler: async (_args, ctx) => {
      currentCtx = ctx;
      const snapshot = await publishSnapshot(ctx, true, "connect");
      if (!snapshot) return;
      ctx.ui.notify(formatSnapshot(snapshot), "info");
    },
  });

  pi.registerCommand("workflow", {
    description: "Inspect or clear the active skill-owned workflow",
    handler: async (args, ctx) => {
      if (args.trim() === "clear") {
        recordWorkflow(null);
        notifyGoal(ctx, "Workflow ownership cleared.");
        return;
      }
      const owner = getWorkflow(ctx);
      notifyGoal(ctx, owner ? `Workflow: ${owner.name} (${owner.path}); plan owned by workflow.` : "No workflow owns this session.");
    },
  });

  pi.registerTool({
    name: "release_workflow",
    label: "Release Workflow",
    description: "Release the active skill-owned workflow when it hands back unfinished work (a blocked unit awaiting the human). Its bound active Goal pauses; /goal resume rebinds the workflow. When the workflow is done, call update_goal complete instead, which also releases it.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const owner = getWorkflow(ctx);
      if (!owner) return { content: [{ type: "text", text: "No workflow owns this session." }], details: { released: false } };
      const goal = getGoal(ctx);
      const gated = goal?.status === "active" ? boundWorkflow(goal, ctx) : null;
      const execution = executionGeneration;
      const verdict = gated ? await observeDecisionCheck(ctx, "Checking whether the bound workflow can hand off.",
        () => pauseGate(ctx.sessionManager.getBranch(), gated, { getEntries: () => ctx.sessionManager.getBranch() })) : null;
      if (goal && gated && (execution !== executionGeneration || !ownsCurrentRun(ctx.sessionManager.getBranch(), gated, goal.goalId))) {
        refreshDecision(ctx);
        return { content: [{ type: "text", text: "Goal or workflow changed during the release check. Read the current Goal." }],
          details: { released: false, goalPaused: false } };
      }
      if (verdict && !verdict.allow) {
        if (goal && verdict.wake) {
          releaseCheck = { goalId: goal.goalId, turn: turnGeneration, result: verdict.wake };
          const state = currentContinuationState(ctx, goal.goalId) ?? createContinuationState(goal.goalId);
          if (verdict.probeKey) appendContinuationState({ ...state, wake: { ...wakeState(state.wake), probe: verdict.probeKey } });
        }
        if (goal && gated) {
          observeWorkflowDecision(gated.name, verdict.wake ?? { kind: "unknown", reason: verdict.message, isCurrent: () => false }, verdict.message);
          refreshDecision(ctx, true);
        }
        return { content: [{ type: "text", text: verdict.message }], details: { released: false, goalPaused: false } };
      }
      const warning = verdict?.allow ? verdict.warning : undefined;
      const need = verdict?.allow ? verdict.humanNeed : undefined;
      let resumeCommand: string | undefined;
      let handbackNeed: string | undefined;
      if (goal && need) {
        if (verdict?.allow && verdict.wake) observeWorkflowDecision(owner.name, verdict.wake);
        const prior = currentContinuationState(ctx, goal.goalId) ?? createContinuationState(goal.goalId);
        appendContinuationState({ ...prior, wake: { ...wakeState(prior.wake), reason: need } });
      }
      if (goal?.status === "active" && goal.command?.source === "skill") {
        const boundOwner = workflowOwnerFromSkill(goal.command.name.slice("skill:".length), goal.command.path, registeredSkillPath);
        if (boundOwner?.name === owner.name && boundOwner.path === owner.path) {
          const paused = goalWithStatus(goal, "paused", undefined, "handback");
          if (verdict?.allow && verdict.reviewSummary) paused.reviewSummary = verdict.reviewSummary;
          else if (need) handbackNeed = paused.handbackNeed = need;
          const observation: DecisionView = paused.reviewSummary
            ? { state: "stalled", owner: owner.name, reason: need ?? paused.reviewSummary, nextAction: "Review the findings before using /goal resume." }
            : handbackNeed ? { state: "needs-input", owner: "You", reason: handbackNeed, nextAction: handbackNeed }
            : { state: "stalled", owner: owner.name, reason: warning ?? "Workflow handed back unfinished work.", nextAction: "Review the handoff before using /goal resume." };
          setGoal(paused, ctx, "tool", "start", observation);
          resumeCommand = goal.command.name;
        }
      }
      recordWorkflow(null);
      const next = handbackNeed ? " Its Goal is paused until the required input is provided."
        : resumeCommand ? ` Its Goal is paused, not complete; the user's go-ahead or /goal resume rebinds /${resumeCommand}.` : "";
      return {
        content: [{ type: "text", text: `Released ${owner.name} workflow ownership.${next}${warning ? ` ${warning}` : ""}${need ? `\n${need}` : ""}` }],
        details: { released: true, owner: owner.name, goalPaused: resumeCommand !== undefined },
      };
    },
  });

  pi.registerTool({
    name: "get_background_activity",
    label: "Get Background Activity",
    description: "Inspect foreground/background activity known to pi-better-goal.",
    promptSnippet: "Inspect active background work such as async subagents",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      currentCtx = ctx;
      const snapshot = await publishSnapshot(ctx, true, "connect");
      if (!snapshot) {
        return { content: [{ type: "text", text: "Activity changed during collection; inspect again." }], details: { stale: true } };
      }
      return {
        content: [{ type: "text", text: formatSnapshot(snapshot) }],
        details: snapshot,
      };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    cancelStart();
    launchGoals = new Map();
    releaseCheck = undefined;
    displayBranch.reset();
    terminalInputUnsubscribe?.();
    terminalInputUnsubscribe = undefined;
    terminalInputIsEditor = undefined;
    uiPromptDepth = 0;
    executionGeneration += 1;
    sessionGeneration += 1;
    escapeAbortSuppression = undefined;
    clearIdleContinuation();
    continuationQueuedFor = null;
    backgroundDrainTracker = null;
    lastAgentEvidence = null;
    collecting = false;
    collectionPending = false;
    providerCache.clear();
    dirtyProviders.clear();
    currentCtx = ctx;
    foregroundRunning = !ctx.isIdle();
    agentLoopActive = false;
    try {
      preferences = readGoalPreferences();
    } catch (error) {
      preferences = { ...preferences, autoStartFromOutcome: false };
      notifyGoal(ctx, error instanceof Error ? error.message : String(error), "error");
    }
    if (typeof stopIdleInspection === "function") stopIdleInspection();
    idleChannel = undefined;
    sessionIdle = false;
    verifyIdleOnSettle = false;
    latestSnapshot = null;
    const sessionId = ctx.sessionManager.getSessionId?.();
    if (ctx.hasUI && ctx.mode === "tui" && sessionId) {
      idleChannel = sessionIdleEvent(sessionId);
      stopIdleInspection = pi.events.on(idleChannel + ":inspect", (value) => {
        const request = value as SessionIdleInspection;
        request.idle = sessionIdle;
        // A plain conversation may only have a passive, unverified provider cache.
        if (!request.verify) return;
        if (foregroundRunning) {
          // The Recap settlement handler can run before Goal's handler.
          verifyIdleOnSettle = true;
          return;
        }
        if (!latestSnapshot || !hasUnverifiedActivity(latestSnapshot)) return;
        const goal = getGoal(ctx);
        if (!goal || goal.status === "paused" || goal.status === "complete") void publishSnapshot(ctx, true, "connect");
      });
    }
    const restoredGoal = getGoal(ctx);
    restorePanelGoal(ctx, restoredGoal);
    restoreDecision(ctx);
    if (restoredGoal?.status === "active" && !restoredGoal.command && skillCommandName(restoredGoal.objective)) {
      setGoal(goalWithStatus(restoredGoal, "paused"), ctx, "runtime");
      notifyGoal(ctx, "Goal paused: invoke its skill directly before resuming.", "error");
    }
    pi.events.emit(EVENT_READY, { version: EXTENSION_VERSION });
    installGoalWidget(ctx);
    if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui.onTerminalInput === "function") {
      const session = sessionGeneration;
      terminalInputUnsubscribe = ctx.ui.onTerminalInput((data) => {
        if (session === sessionGeneration && uiPromptDepth === 0 &&
            !isKeyRelease(data) && matchesKey(data, "escape") && terminalInputIsEditor?.()) {
          if (preferences.pauseOnEscape) {
            pauseGoalOnInterrupt(ctx);
          } else if (foregroundRunning) {
            // The original key reaches Pi next and may abort this run. Preserve
            // this keypress's choice through both abort notifications only.
            escapeAbortSuppression = { session, turn: turnGeneration, execution: executionGeneration };
          }
        }
        // Observe only: Pi must still interrupt streams or handle editor Escape.
        return undefined;
      });
    }
    const snapshot = await publishSnapshot(ctx, true, "cached");
    if (!snapshot) return;
    syncPollingState();
    if (restoredGoal?.status === "active") {
      const resumeIfIdle = (activity: ActivitySnapshot | null) => {
        if (activity && boundCommandReady(restoredGoal, ctx) && !foregroundRunning &&
            !activity.backgroundRunning && !hasUnverifiedActivity(activity)) {
          void considerWake(restoredGoal, ctx);
        }
      };
      if (hasUnverifiedActivity(snapshot)) {
        // A restored Goal still needs verified work evidence. Let Pi finish binding while it arrives.
        void publishSnapshot(ctx, true, "connect").then(resumeIfIdle);
      } else resumeIfIdle(snapshot);
    }
  });

  pi.on("ui_prompt_start", () => { uiPromptDepth += 1; });
  pi.on("session_tree", async (_event, ctx) => {
    cancelStart();
    launchGoals = new Map();
    releaseCheck = undefined;
    displayBranch.reset();
    executionGeneration += 1;
    clearIdleContinuation();
    backgroundDrainTracker = null;
    continuationQueuedFor = null;
    providerCache.clear();
    latestSnapshot = null;
    currentCtx = ctx;
    restorePanelGoal(ctx, getGoal(ctx));
    restoreDecision(ctx);
    setSessionIdle(false);
    await publishSnapshot(ctx);
    syncPollingState();
  });
  pi.on("ui_prompt_end", () => { uiPromptDepth = Math.max(0, uiPromptDepth - 1); });

  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") {
      if (dispatch && event.text?.trimEnd().endsWith(dispatchMarker(dispatch.id))) {
        const goal = getGoal(ctx);
        const owner = goal && boundWorkflow(goal, ctx);
        if (!isPokeable(goal) || goal.goalId !== dispatch.goalId || !owner || !goal.command ||
            !ownsCurrentRun(ctx.sessionManager.getBranch(), owner, goal.goalId) ||
            currentContinuationState(ctx, goal.goalId)?.blocked || !commandAvailable(pi, goal.command)) {
          // This hook stopped delivery before Pi accepted this reservation.
          if (dispatch.phase === "reserved") {
            recordDispatch({ ...dispatch, phase: "settled", outcome: "suppressed" });
            refreshDecision(ctx);
          }
          return { action: "handled" as const };
        }
      }
      return;
    }
    const skillName = skillCommandName(event.text ?? "");
    if (skillName) {
      const command = pi.getCommands?.().find((item) => item.name === `skill:${skillName}` && item.source === "skill");
      if (command) {
        try {
          const deliver = await requestStart(ctx, { objective: event.text.trim(), direct: true, images: event.images });
          if (!deliver) return { action: "handled" as const };
        } catch (error) {
          notifyGoal(ctx, error instanceof Error ? error.message : String(error), "error");
          return { action: "handled" as const };
        }
      }
    }
    // A paused goal stays paused while the user talks: the message is ordinary
    // conversation. Resume requires /goal resume or an eligible goal_resume call.
    const goal = getGoal(ctx);
    if (goal?.status === "active") {
      const state = currentContinuationState(ctx, goal.goalId);
      if (state?.blocked) return;
      executionGeneration += 1;
      clearIdleContinuation();
      lastAgentEvidence = null;
      appendContinuationState({ ...createContinuationState(goal.goalId), ...(state?.wake && { wake: state.wake }),
        ...(state?.awaitingDetachedStep && { awaitingDetachedStep: true }) });
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    currentCtx = ctx;
    if (dispatch) {
      if (typeof event.prompt === "string" && event.prompt.trimEnd().endsWith(dispatchMarker(dispatch.id))) observeDispatch(ctx, dispatch.id, "accepted");
    }
    const goal = currentGoalSnapshot(ctx);
    const owner = getWorkflow(ctx);
    // A defined `enabled` means a Harness runtime is present, even when
    // Outcome & Todo is off. Then Harness owns the structured outcome text.
    const harnessPresent = requestTaskContext(pi, "inspect", goal).enabled !== undefined;
    const snapshot = await publishSnapshot(ctx);
    if (!snapshot) return;

    const pausedInstruction = goal?.status === "paused"
      ? pausedGoalPrompt(goal, preferences.conversationalResume, !harnessPresent) : "";
    if (!isPokeable(goal) && !owner) {
      return publishGoalGuidance(ctx, goal, pausedInstruction);
    }

    const questionInstruction = snapshot.backgroundRunning
      ? " A blocking user question (ask_user_question) holds this whole turn until the user answers, and background completions wait behind it. Harvest finished background results before asking, and ask only when the answer is needed to proceed."
      : "";
    const continuation = goal?.status === "active" ? currentContinuationState(ctx, goal.goalId) : null;
    const savedReason = continuation?.wake?.reason;
    const heldReason = savedReason === SEND_LIMIT_REASON || savedReason === ZERO_RETRY_REASON
      ? savedReason : "Automatic Goal continuation is held for no progress";
    const heldInstruction = continuation?.blocked
      ? `${heldReason}. Answer the current user message or inspect delivered background results without restarting autonomous Goal work. Only /goal resume reopens this hold.`
      : "";

    if (owner) {
      if (!workflowAvailable(owner)) {
        if (isPokeable(goal)) setGoal(goalWithStatus(goal, "paused"), ctx, "runtime");
        recordWorkflow(null);
        return publishGoalGuidance(ctx, goal, `Workflow ${owner.name} is no longer a registered, valid skill. Stop work and ask the user to reinvoke the skill.`);
      }
      let instructions: string;
      try {
        instructions = readFileSync(owner.path, "utf8");
      } catch {
        if (isPokeable(goal)) setGoal(goalWithStatus(goal, "paused"), ctx, "runtime");
        return publishGoalGuidance(ctx, goal, `Workflow ${owner.name} is unavailable. Stop work and ask the user to restore or reinvoke the skill.`);
      }
      return publishGoalGuidance(
        ctx,
        goal,
        pausedInstruction &&
          `${pausedInstruction}\n` + "While the goal is paused, this overrides the workflow instructions below: do not advance the workflow until the goal is resumed.\n\n",
        `Active workflow: ${owner.name} (${owner.path}). Its task plan owns planning and the parent is a coordinator, not a product-code implementer. Follow the workflow instructions below, including on resumed turns:\n\n${instructions}`,
        isPokeable(goal) && (harnessPresent
          ? "Complete the goal only after the workflow completion audit and verification of every accepted Goal criterion."
          : `Active objective: ${goal.objective}. Complete it only after the workflow completion audit.`),
        questionInstruction && questionInstruction.trim(),
        heldInstruction,
      );
    }

    if (!isPokeable(goal)) return;
    const backgroundInstruction = hasUnverifiedActivity(snapshot)
      ? " Background activity is unverified. Do not infer completion or drained work from missing activity; inspect a verified observation before completing the goal."
      : snapshot.backgroundRunning
      ? ` The goal still has delegated background work running (${summarizeActiveBackground(snapshot)}). Foreground idleness alone is not goal completion; keep any structured plan current and do not mark verification, the plan, or the goal complete until every relevant delegated task reaches a terminal state and its result or failure has been inspected and integrated.`
      : "";
    if (harnessPresent) {
      // Harness owns the outcome text. Retain only the Goal-specific guidance
      // that the Outcome & Todo prompt cannot replace.
      return publishGoalGuidance(
        ctx,
        goal,
        !heldInstruction && backgroundInstruction && "Pi Better Goal is active. This replaces earlier pause, hold and background notices.",
        heldInstruction,
        backgroundInstruction.trim(),
        questionInstruction.trim(),
      );
    }
    return publishGoalGuidance(
      ctx,
      goal,
      `Pi Better Goal active objective: ${goal.objective}. ${heldInstruction || "Keep working through clear low-risk next steps, and mark complete only after an evidence-backed completion audit."}${backgroundInstruction}${questionInstruction}`,
    );
  });

  pi.on("agent_start", async (_event, ctx) => {
    runBudgetOwner = budgetedGoal;
    executionGeneration += 1;
    turnGeneration += 1;
    escapeAbortSuppression = undefined;
    agentGeneration = executionGeneration;
    currentCtx = ctx;
    foregroundRunning = true;
    verifyIdleOnSettle = false;
    setSessionIdle(false);
    agentLoopActive = true;
    refreshDecision(ctx);
    clearIdleContinuation();
    continuationQueuedFor = null;
    lastAgentEvidence = null;
    const turnSignal = ctx.signal;
    if (turnSignal) {
      const session = sessionGeneration;
      const turn = turnGeneration;
      const onAbort = (): void => {
        if (session !== sessionGeneration || turn !== turnGeneration) return;
        if (!escapeAbortIsSuppressed()) pauseGoalOnInterrupt(ctx);
      };
      if (turnSignal.aborted) {
        onAbort();
      } else {
        turnSignal.addEventListener("abort", onAbort, { once: true });
      }
    }
    await publishSnapshot(ctx);
  });

  pi.on("message_start", (event, ctx) => {
    if (!dispatch || !agentLoopActive) return;
    const message = event.message;
    if (message.role === "custom" && message.customType === EXTENSION_NAME) {
      observeDispatch(ctx, dispatchMessageId(message), "started");
    } else if (message.role === "user") {
      const last = typeof message.content === "string" ? message.content : message.content.at(-1);
      const text = typeof last === "string" ? last : last?.type === "text" ? last.text : undefined;
      if (text?.trimEnd().endsWith(dispatchMarker(dispatch.id))) observeDispatch(ctx, dispatch.id, "started");
    }
  });

  pi.on("agent_end", async (event, ctx) => {
    agentLoopActive = false;
    const owner = runBudgetOwner;
    runBudgetOwner = undefined;
    if (owner) {
      const active = getGoal(ctx);
      if (active?.goalId === owner && active.tokenBudget) {
        const used = event.messages.reduce((sum, message) => message.role === "assistant" && Number.isFinite(message.usage?.totalTokens)
          ? sum + Math.max(0, message.usage.totalTokens) : sum, 0);
        const tokensUsed = active.usage.tokensUsed + used;
        const updated = { ...active, usage: { ...active.usage, tokensUsed } };
        if (active.status !== "complete" && tokensUsed >= active.tokenBudget) setGoal(goalWithStatus(updated, "budgetLimited"), ctx, "runtime");
        else if (used) pi.appendEntry(EXTENSION_NAME, goalSetEntry(updated, "runtime"));
      }
    }
    lastAgentEvidence = agentGeneration === executionGeneration ? continuationEvidence(event.messages) : null;
    // Only an observed editor Escape with pause disabled exempts this abort.
    // Unknown interrupt sources retain the safety fallback on every host.
    if (wasTurnAborted(event.messages) && !escapeAbortIsSuppressed()) {
      pauseGoalOnInterrupt(ctx);
    }
    escapeAbortSuppression = undefined;
  });

  pi.on("tool_result", (event, ctx) => {
    const goal = getGoal(ctx);
    if (!goal || (goal.status !== "active" && goal.status !== "paused")) return;
    const reports = reportedPermissionBlockers(pi, event.toolName, event.details);
    const incomplete = reportedPermissionGap(pi, event.toolName, event.details);
    if (reports.length === 0 && !incomplete) return;
    let hold = currentPermissionHold(ctx, goal.goalId);
    for (const blocker of reports) {
      const previous = hold.blockers.find((item) => logicalPermissionBlockerKey(item) === logicalPermissionBlockerKey(blocker));
      if (previous && JSON.stringify(previous) === JSON.stringify(blocker)) continue;
      if (hold.saturated || (!previous && hold.blockers.length >= MAX_PERMISSION_BLOCKERS)) {
        if (!hold.saturated && hold.recordCount < MAX_PERMISSION_RECORDS) {
          pi.appendEntry(EXTENSION_NAME, permissionGapRecord(goal.goalId));
        }
        break;
      }
      pi.appendEntry(EXTENSION_NAME, permissionHoldRecord(goal.goalId, blocker));
      hold = currentPermissionHold(ctx, goal.goalId);
    }
    if (incomplete && !hold.saturated && hold.recordCount < MAX_PERMISSION_RECORDS) {
      pi.appendEntry(EXTENSION_NAME, permissionGapRecord(goal.goalId));
    }
    // Diagnostics only: the goal keeps running and continuation is unchanged.
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    if (!BLOCKING_QUESTION_TOOLS.has(event.toolName)) return;
    currentCtx = ctx;
    const snapshot = await publishSnapshot(ctx);
    if (!snapshot) return;
    const active = activeItemsByKey(snapshot);
    if (active.size > 0) pendingQuestions.set(event.toolCallId, { items: active, turn: turnGeneration, session: sessionGeneration });
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const activeAtStart = pendingQuestions.get(event.toolCallId);
    if (!activeAtStart) return;
    pendingQuestions.delete(event.toolCallId);
    currentCtx = ctx;
    const snapshot = await publishSnapshot(ctx);
    if (!snapshot) return;
    if (!agentLoopActive || activeAtStart.turn !== turnGeneration || activeAtStart.session !== sessionGeneration) return;
    const goal = getGoal(ctx);
    if (!isPokeable(goal)) return;
    const state = currentContinuationState(ctx, goal.goalId) ?? createContinuationState(goal.goalId);
    if (state.blocked) return;
    const wake = wakeState(state.wake);
    const keys = new Map(snapshot.providers.flatMap(p => p.items.map(item =>
      [item, `result:${JSON.stringify([goal.goalId, p.providerId, item.terminalResult?.id])}`] as const)));
    const finished = finishedSinceQuestion(activeAtStart.items, snapshot).filter(item =>
      item.terminalResult?.goalId === goal.goalId && !wake.used.includes(keys.get(item)!));
    if (finished.length === 0) return;
    wake.used = [...wake.used, ...finished.map(item => keys.get(item)!)];
    if (wake.pending) wake.pending = wake.pending.filter(key => !wake.used.includes(key));
    appendContinuationState({ ...state, wake });
    // Steering is drained right after this tool batch, so the model sees the
    // finished work together with the user's answer instead of after the run.
    pi.sendMessage({
      customType: EXTENSION_NAME,
      content: questionHarvestPrompt(finished),
      display: false,
      details: { kind: "question-harvest", toolCallId: event.toolCallId, finished: finished.map((item) => ({ id: item.id, status: item.status })) },
    }, { deliverAs: "steer", triggerTurn: true });
  });

  pi.on("agent_settled", async (_event, ctx) => {
    const execution = ++executionGeneration;
    settlingExecution = execution;
    escapeAbortSuppression = undefined;
    currentCtx = ctx;
    foregroundRunning = false;
    agentLoopActive = false;
    if (dispatchLive && dispatch?.phase === "started") recordDispatch({ ...dispatch, phase: "settled" });
    const verify = verifyIdleOnSettle;
    verifyIdleOnSettle = false;
    try {
      const pending = deferredStart;
      if (pending) {
        deferredStart = undefined;
        try {
          await requestStart(ctx, pending.request, pending.previous);
        } catch (error) {
          notifyGoal(ctx, error instanceof Error ? error.message : String(error), "error");
        }
        if (execution !== executionGeneration) return;
      }
      await scheduleAfterSettlement(ctx, verify);
    } finally {
      if (settlingExecution === execution) settlingExecution = undefined;
      if (execution === executionGeneration && idleContinuation?.due && latestSnapshot) {
        void tryIdleContinuation(latestSnapshot);
      }
    }
  });

  async function scheduleAfterSettlement(ctx: ExtensionContext, verify: boolean): Promise<void> {
    const snapshot = await publishSnapshot(ctx, true, verify ? "connect" : undefined);
    if (!snapshot) return;
    const goal = getGoal(ctx);
    if (!isPokeable(goal) || snapshot.backgroundRunning || hasUnverifiedActivity(snapshot)) {
      if (isPokeable(goal)) refreshDecision(ctx, true);
      return;
    }
    const pending = currentContinuationState(ctx, goal.goalId)?.wake?.pending;
    await considerWake(goal, ctx, false, pending?.length ? snapshot : undefined, lastAgentEvidence);
  }

  async function considerWake(goal: GoalSnapshot, ctx: ExtensionContext, force = false,
    drainSnapshot?: ActivitySnapshot, observed?: ContinuationEvidence | null, deadline = false): Promise<void> {
    if (WAKE_DISABLED || !preferences.autoContinue || !isPokeable(goal) || continuationQueuedFor === goal.goalId ||
        dispatch?.goalId === goal.goalId || decisionCheck || (recovery?.execution === executionGeneration && recovery.goalId === goal.goalId)) return;
    const execution = executionGeneration;
    const previous = currentContinuationState(ctx, goal.goalId) ?? createContinuationState(goal.goalId);
    if (previous.blocked) return;
    const decision = ++decisionGeneration;
    const wake = wakeState(previous.wake);
    const owner = boundWorkflow(goal, ctx);
    const current = () => decision === decisionGeneration && execution === executionGeneration && preferences.autoContinue && !WAKE_DISABLED &&
      currentCtx?.sessionManager === ctx.sessionManager && getGoal(ctx)?.goalId === goal.goalId &&
      !currentContinuationState(ctx, goal.goalId)?.blocked;
    let cause: Cause | undefined;
    let milestone = false;
    let reason = "No executable next action is recorded";
    let valid: () => boolean;
    if (owner && ISSUE_WORKFLOW_SKILLS.has(owner.name)) {
      const branch = ctx.sessionManager.getBranch();
      const observedActivity = activityGeneration;
      if (!ownsCurrentRun(branch, owner, goal.goalId)) {
        clearIdleContinuation();
        wake.reason = "Workflow binding unavailable";
        appendContinuationState({ ...previous, wake });
        decisionObservation = undefined;
        refreshDecision(ctx, true);
        return;
      }
      const reuse = !force && releaseCheck?.goalId === goal.goalId && releaseCheck.turn === turnGeneration && releaseCheck.result.isCurrent();
      const result = reuse ? releaseCheck!.result : await observeDecisionCheck(ctx, "Checking the bound workflow scheduler.", () => workflowWake(branch, owner, {
        getEntries: () => ctx.sessionManager.getBranch(),
        ...(wake.probe && { previousProbe: wake.probe }), force,
        reserveProbe(key) {
          if (!current()) return false;
          wake.probe = key;
          appendContinuationState({ ...previous, wake: { ...wake } });
          return true;
        },
      }));
      valid = () => current() && activityGeneration === observedActivity &&
        ownsCurrentRun(ctx.sessionManager.getBranch(), owner, goal.goalId) && result.isCurrent();
      if (!current() || (!valid() && result.kind !== "unknown")) {
        refreshDecision(ctx);
        return;
      }
      if (!reuse) observeWorkflowDecision(owner.name, result);
      if (result.milestones) milestone = creditMilestones(wake, result.milestones);
      reason = result.reason;
      if (result.kind === "human") {
        appendContinuationState({ ...previous, wake: { ...wake, reason } });
        const paused = goalWithStatus(goal, "paused", undefined, "handback");
        if (result.reviewSummary) paused.reviewSummary = result.reviewSummary;
        else paused.handbackNeed = result.humanNeed ?? result.reason;
        setGoal(paused, ctx, "runtime", "start", decisionObservation);
        recordWorkflow(null);
        refreshDecision(ctx, true);
        return;
      }
      if (result.kind === "wait" && result.wakeAt !== undefined && result.wakeAt > Date.now()) {
        delete wake.reason;
        appendContinuationState({ ...previous, wake, ...(milestone && { noProgressRetries: 0, lastEvidenceSignature: null }) });
        scheduleIdleContinuation(goal, ctx, { waitDelayMs: Math.min(MAX_TIMER_DELAY_MS, Math.max(MIN_WAIT_DELAY_MS, result.wakeAt - Date.now())) });
        refreshDecision(ctx, true);
        return;
      }
      if (result.kind === "ready" && result.key) {
        const manual = new Set(resumeOptions?.manualKeys);
        const actions = result.actions ?? [{ key: result.key, reason: result.reason }];
        const fresh = actions.filter(action => !manual.has(action.key) && !wake.used.includes(`workflow:${action.key}`));
        const keys = fresh.map(action => `workflow:${action.key}`);
        if (keys.length) cause = { key: keys[0]!, keys, reason: fresh.map(action => action.reason).join("\n") };
        else if (resumeOptions?.choices.length) {
          clearIdleContinuation();
          refreshDecision(ctx, true);
          return;
        } else reason = "No new workflow action";
      }
    } else if (goal.workflowBinding && ISSUE_WORKFLOW_SKILLS.has(goal.workflowBinding.name)) {
      reason = "Workflow binding unavailable";
      valid = () => false;
    } else {
      const next = () => ordinaryCause(wake, requestTaskContext(pi, "continuation", goal));
      cause = next();
      valid = () => current() && next()?.key === cause?.key;
    }
    if (cause && wake.used.includes(cause.key)) {
      reason = "No new evidence for the previous action";
      cause = undefined;
    }
    const awaitingStep = previous.awaitingDetachedStep === true;
    const evidence = awaitingStep
      ? { signature: "detached-todo-open", summary: "unchanged detached Todo" }
      : observed;
    const repeated = !milestone && evidence && previous.lastEvidenceSignature === evidence.signature;
    const noProgressRetries = repeated ? previous.noProgressRetries + 1 : !evidence && !milestone ? previous.noProgressRetries : 0;
    const retryLimitReached = noProgressRetries >= MAX_NO_PROGRESS_RETRIES;
    const sendLimitReached = wake.sends >= MAX_AUTOMATIC_CONTINUATIONS;
    const blocked = retryLimitReached || sendLimitReached;
    if (retryLimitReached) reason = MAX_NO_PROGRESS_RETRIES === 0
      ? ZERO_RETRY_REASON : `Stopped after ${noProgressRetries} identical retries`;
    else if (sendLimitReached) reason = SEND_LIMIT_REASON;
    if (blocked || !cause) wake.reason = reason;
    else delete wake.reason;
    const now = Date.now();
    appendContinuationState({
      ...previous, wake,
      goalId: goal.goalId,
      lastEvidenceSignature: evidence?.signature ?? previous.lastEvidenceSignature,
      lastEvidenceSummary: evidence?.summary ?? previous.lastEvidenceSummary,
      ...(awaitingStep && { awaitingDetachedStep: true }),
      ...(repeated || (!evidence && !milestone)
        ? (previous.lastProgressAt !== undefined ? { lastProgressAt: previous.lastProgressAt } : {})
        : { lastProgressAt: now }),
      noProgressRetries,
      blocked,
      updatedAt: Math.floor(now / 1000),
    });
    if (blocked || !cause) {
      clearIdleContinuation();
      syncPollingState();
      refreshGoalWidget?.();
      refreshDecision(ctx, true);
      return;
    }
    scheduleIdleContinuation(goal, ctx, { cause, valid, ...(drainSnapshot && { drainSnapshot }) });
    refreshDecision(ctx);
    if (deadline && idleContinuation?.cause === cause) {
      idleContinuation.due = true;
      await tryIdleContinuation();
    }
  }

  // A compaction summary keeps run state but drops the coordinator skill's rules. Re-inject them
  // (or the skill's own rehydrate script output) so the model sees them before its next step.
  pi.on("session_compact", async (event, ctx) => {
    displayBranch.reset();
    const owner = getWorkflow(ctx);
    if (!owner) return;
    const content = await workflowRehydrateMessage(owner, ctx.cwd);
    if (!content) return;
    // Inside a running agent loop (mid-run compaction or an overflow retry) steer it into the next
    // model call. Otherwise append it without triggering a turn: the next turn, whatever starts it,
    // sees it. Steering after the loop ended would start an unprompted continuation.
    const options = agentLoopActive || event.willRetry ? { deliverAs: "steer" as const } : { triggerTurn: false };
    try {
      pi.sendMessage({
        customType: WORKFLOW_REHYDRATE_MESSAGE_TYPE,
        content,
        display: true,
        details: { workflow: owner.name, path: owner.path, reason: event.reason },
      }, options);
    } catch {
      // Best effort: never fail or block the session over a rehydrate notice.
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    cancelStart();
    displayBranch.reset();
    if (typeof unsubscribeSettingsRequest === "function") unsubscribeSettingsRequest();
    if (typeof unsubscribeOperationAdmission === "function") unsubscribeOperationAdmission();
    if (typeof unsubscribePanel === "function") unsubscribePanel();
    if (typeof unsubscribeOutcomeAccepted === "function") unsubscribeOutcomeAccepted();
    if (typeof unsubscribeDetachedStep === "function") unsubscribeDetachedStep();
    if (typeof unsubscribeDecision === "function") unsubscribeDecision();
    if (typeof unsubscribeDecisionWork === "function") unsubscribeDecisionWork();

    executionGeneration += 1;
    sessionGeneration += 1;
    escapeAbortSuppression = undefined;
    terminalInputUnsubscribe?.();
    terminalInputUnsubscribe = undefined;
    terminalInputIsEditor = undefined;
    uiPromptDepth = 0;
    stopPolling();
    if (providerDeadline) clearTimeout(providerDeadline);
    providerDeadline = undefined;
    for (const off of providerUnsubscribers.values()) off();
    providerUnsubscribers.clear();
    providerCache.clear();
    foregroundRunning = false;
    pendingQuestions.clear();
    clearIdleContinuation();
    currentCtx = undefined;
    panelGoal = undefined;
    budgetedGoal = undefined;
    runBudgetOwner = undefined;
    latestSnapshot = null;
    if (typeof stopIdleInspection === "function") stopIdleInspection();
    stopIdleInspection = undefined;
    idleChannel = undefined;
    collectionPending = false;
    try {
      setNavigatorPanel(ctx, EXTENSION_NAME, undefined);
    } catch {
      // Best-effort cleanup.
    }
  });
}

export default withHarnessCommands(installGoal);
