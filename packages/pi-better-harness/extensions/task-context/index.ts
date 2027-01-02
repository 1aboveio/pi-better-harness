import { withHarnessCommands } from "../settings/commands.ts";
import { supportsPromptSections, type PromptSectionTarget } from "../execution-policy.js";
import { registerDynamicWorkflow } from "./dynamic-workflow-runtime.js";
import { openWork, phase, readDynamic } from "./dynamic-workflow.js";
import type { WorkflowFrame } from "./workflow-view.js";
import { describeRun, renderDynamicFrame } from "./dynamic-workflow-view.js";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Text, type AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readHarnessSetting, updateHarnessSetting } from "../shared-harness-settings.js";
import { initializeNavigatorPanels, setNavigatorPanel } from "../shared-navigator-panels.ts";
import { commandAvailable } from "pi-better-goal/src/command-binding.ts";
import { currentWorkflowOwner, restoredWorkflowMatches, workflowOwnerFromSkill } from "pi-better-goal/src/workflow.ts";
import { reconstructDisplayGoal, reconstructGoalSnapshot } from "pi-better-goal/src/goal-state.ts";
import { GOAL_DECISION_CHANGED, GOAL_DECISION_WORK, GOAL_DECISION_WORK_CHANGED, readGoalDecision,
  type DecisionWorkRequest, type GoalActionView } from "pi-better-goal/src/decision.ts";
import { createDisplayBranch } from "pi-better-goal/src/display-branch.ts";
import { formatClockDuration, goalTiming } from "pi-better-goal/src/goal-clock.ts";
import { OUTCOME_ENTRY, prepareOutcome, restoreOutcome, formatOutcome, type Outcome, type OutcomeInput } from "./outcome-state.js";
import { changeLedgerPreference, parseOutcomeTodoPreferences } from "./preferences.js";
import { canRenderTaskRuntime, renderCompactTaskHeader, type CompactTaskHeader } from "./compact-task-header.js";
import type { GoalSnapshot } from "pi-better-goal/src/types.ts";
import { DETACHED_STEP_COMPLETED_EVENT, GOAL_PANEL_START_EVENT, type GoalPanelStartRequest, OUTCOME_ACCEPTED_EVENT, type OutcomeAcceptedEvent, SCOPE_CHANGE_EVENT, type BoundScopeRequest, type InitialScopeRequest, TASK_CONTEXT_EVENT, type TaskContextRequest } from "pi-better-goal/src/task-context.ts";

import {
  completedPlanClearDelay,
  planClearEntry,
  planDisplayEntry,
  planProgress,
  planSetEntry,
  projectPlanContinuation,
  reconstructPlanState,
  replacePlan,
} from "./plan-state.js";
import { renderCompactPlan } from "./plan-render.js";
import { createPlanWidget } from "./plan-widget.js";
import { goalAction, type GoalTarget } from "./goal-actions.js";
import type { GoalAction, GoalBar } from "./goal-bar.js";
import { AUTO_MODE_REFRESHED, publishAutoMode, readAutoMode, type AutoMode, type AutoModeRefresh } from "../user-proxy/settings.ts";
import { goalModeSnapshot, setGoalMode } from "../user-proxy/goal-mode.ts";
import { installLegacyPlanMask, type LegacyPlanMask } from "./legacy-plan-mask.js";
import { COMPACT_PLAN_ROWS, plainPlanTheme } from "./plan-presentation.js";
import {
  readRushPlan, renderRushFrame, renderRushPlan, workflowBinding,
  WORKFLOW_PLAN_ENTRY, visibleRushUnits, type RushPlan, type WorkflowPlanBinding,
} from "./workflow-plan.js";
import { cancelledRowsClearDelay, observeCancelledRows } from "./cancelled-rows.js";
import { applyRushPlanUpdate, type RushPlanUpdate } from "./workflow-plan-update.js";
import {
  EXTENSION_NAME,
  type PlanDisplayMode,
  type PlanSnapshot,
  type PlanStepInput,
} from "./types.js";
import {
  WORK_LEDGER_PROMPT_GUIDELINES,
  executeLedgerMutation,
  executeLedgerQuery,
  formatLedgerList,
  getTodoLedgerParameters,
  updateTodoLedgerParameters,
  type GetTodoLedgerInput,
  type UpdateTodoLedgerInput,
  type WorkLedgerSessionBinding,
} from "./work-ledger-actions.js";
import { openWorkLedgerStore, type WorkLedger } from "./work-ledger.js";
import {
  WORK_LEDGER_ASSOCIATION_ENTRY,
  WORK_LEDGER_REMINDER_MESSAGE,
  formatWorkLedgerReminder,
  formatWorkLedgerTodo,
  readAssociatedWorkLedger,
  restoreWorkLedgerAssociation,
  workLedgerAssociationEntry,
  workLedgerHeader,
  workLedgerTodoSummary,
} from "./work-ledger-session.js";

const PlanStepSchema = Type.Object({
  id: Type.Optional(Type.String({ description: "Stable step id used by dependsOn (letters, digits, underscore, hyphen; max 64 characters)." })),
  step: Type.String({ description: "Short, plain-language action label, usually 3-7 words, such as 'Add Todo toggle'. Keep methods and acceptance criteria outside the label." }),
  status: StringEnum(["pending", "in_progress", "completed", "blocked"] as const),
  dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Ids of prerequisite steps in this plan. All must be completed before this step starts." })),
});

const WorkflowRowChangeSchema = Type.Object({
  id: Type.Optional(Type.String({ description: "Unit id, component id (e.g. C1), or fleet stage (explore, implement, review, ci, canary). Omit for run-level fields." })),
  target: Type.Optional(StringEnum(["unit", "component", "fleet", "run"] as const, { description: "Required with add. Otherwise only needed when the same id names two kinds of row." })),
  set: Type.Optional(Type.Object({}, {
    additionalProperties: true,
    description: "Fields to set on that row, e.g. status, stage, attempt, retries, diagnoses, worker, clock, note, headSha, pr. Each value replaces the old one; null clears it. Keep title a short, plain-language action label, usually 3-7 words.",
  })),
  add: Type.Optional(Type.Object({}, {
    additionalProperties: true,
    description: "A new unit or component row for a scope change, with target unit or component. A unit needs id, title, stage, status; a component needs id and status. Use a short, plain-language action for title, usually 3-7 words. Send set or add, not both.",
  })),
});

const WorkflowUpdateSchema = Type.Object({
  path: Type.Optional(Type.String({ description: "Absolute path to .resolve-issues/rush/<run-id>/task-plan.json. Send with revision to bind or reload a workflow plan; omit event for a read-only bind." })),
  event: Type.Optional(Type.String({ description: "Short name for a saved transition, e.g. unit-validated. Required when sending changes, decision, or profiling; omit for a read-only bind." })),
  revision: Type.Optional(Type.Integer({ minimum: 0, description: "The planRevision you last saw. Required with path. The update is refused if the saved plan has a different revision." })),
  changes: Type.Optional(Type.Array(WorkflowRowChangeSchema, { maxItems: 50, description: "Every row this transition changes. All of them are saved together as one revision." })),
  decision: Type.Optional(Type.Object({
    id: Type.String({ description: "New, unique decision id." }),
    humanWords: Type.String({ description: "The human's words, quoted or closely paraphrased." }),
    changes: Type.String({ description: "What the decision changes: units, validation, forbidden actions." }),
    supersedes: Type.Optional(Type.String({ description: "Id of the earlier decision this one replaces." })),
    answers: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Answer-file keys resolved by this decision, e.g. results/127-impl-1.json." })),
    removedUnits: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "For source user, list the exact unit IDs or excluded issue references the user explicitly removed from this Goal." })),
    source: Type.Optional(Type.String({ minLength: 1, description: "Decision provenance, e.g. agent-recommendation." })),
  }, { description: "A human decision to record with this transition." })),
  profiling: Type.Optional(Type.Object({}, {
    additionalProperties: true,
    description: "Extra fields for this transition's profiling event, e.g. outcome, wallMs, waitMs, headSha.",
  })),
}, { description: "Bind, reload, or update a workflow-owned task plan. Send this instead of plan while a workflow owns planning." });

const OutcomeSchema = Type.Object({
  objective: Type.String({ minLength: 1 }),
  doneWhen: Type.Optional(Type.Array(Type.String())),
  boundaries: Type.Optional(Type.Array(Type.String())),
  source: Type.Optional(Type.String()),
  status: Type.Optional(StringEnum(["active", "paused", "complete", "cancelled"] as const)),
});
const UpdatePlanSchema = Type.Object({
  completeDetached: Type.Optional(Type.Object({
    goalId: Type.String({ minLength: 1 }),
    step: Type.String({ minLength: 1 }),
  }, { description: "Mark one exact open step of a detached Goal complete without changing the current Todo. Send alone." })),
  explanation: Type.Optional(Type.String()),
  newTask: Type.Optional(Type.Boolean({ description: "Start an unrelated task when no unfinished Goal is running, paused, or budget-limited. Omit for a correction or refinement of the current task." })),
  todo: Type.Optional(Type.Array(PlanStepSchema, { maxItems: 50 })),
  goal: Type.Optional(OutcomeSchema),
  outcome: Type.Optional(Type.Object(OutcomeSchema.properties, { description: "Legacy alias for goal. Send one field." })),
  workflow: Type.Optional(WorkflowUpdateSchema),
  ledger: Type.Optional(updateTodoLedgerParameters),
});

type WorkflowPlanInput = Omit<RushPlanUpdate, "event"> & { path?: string; event?: string };

const goalHeaderRuntime = (goal: GoalSnapshot) => ({ status: goal.status, clock: formatClockDuration(goalTiming(goal).activeSeconds) });
const PLAN_ACTIONS: readonly AutocompleteItem[] = [
  { value: "controls", label: "controls", description: "Open the current Goal’s actions and decision mode" },
  { value: "clear", label: "clear", description: "Remove the current Todo and keep its Goal" },
  { value: "hide", label: "hide", description: "Hide the Todo widget" },
  { value: "show", label: "show", description: "Restore automatic Todo display" },
  { value: "expand", label: "expand", description: "Show all steps in the Todo widget" },
  { value: "collapse", label: "collapse", description: "Show up to five relevant steps" },
  { value: "split ", label: "split", description: "Set workflow task and diagram widths, e.g. split 3:2 or split 1:1" },
  { value: "pin auto", label: "pin auto", description: "Use automatic Todo pinning" },
  { value: "pin on", label: "pin on", description: "Keep Todo pinned" },
  { value: "pin off", label: "pin off", description: "Keep Todo unpinned" },
];
const LEDGER_ACTIONS: readonly AutocompleteItem[] = [
  { value: "list", label: "list", description: "List this project's work ledgers" },
  { value: "attach ", label: "attach", description: "Associate an existing ledger with this session" },
  { value: "switch ", label: "switch", description: "Associate a different existing ledger" },
  { value: "detach", label: "detach", description: "Remove this session's ledger reference" },
  { value: "show", label: "show", description: "Show the associated ledger" },
];

export function planArgumentCompletions(argumentPrefix: string): AutocompleteItem[] | null {
  const prefix = argumentPrefix.trimStart().toLowerCase();
  const matches = PLAN_ACTIONS.filter((action) => action.value.startsWith(prefix));
  return matches.length > 0 ? [...matches] : null;
}

export function ledgerArgumentCompletions(argumentPrefix: string): AutocompleteItem[] | null {
  const prefix = argumentPrefix.trimStart().toLowerCase();
  const matches = LEDGER_ACTIONS.filter((action) => action.value.startsWith(prefix));
  return matches.length > 0 ? [...matches] : null;
}

function readWorkflowPlanOwner(entries: readonly SessionEntry[], owner: string | null = null): string | null {
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== "pi-better-workflow") continue;
    const data = entry.data as { version?: unknown; kind?: unknown; owner?: { name?: unknown; planOwner?: unknown } } | null;
    if (data?.version !== 1) continue;
    if (data.kind === "clear") owner = null;
    else if (data.kind === "set" && data.owner?.planOwner === "workflow" && typeof data.owner.name === "string") {
      owner = data.owner.name;
    }
  }
  return owner;
}

function workflowPlanOwner(ctx: ExtensionContext): string | null {
  return readWorkflowPlanOwner(ctx.sessionManager.getBranch());
}

type DisplayBranch = { goal: GoalSnapshot | null; owner: string | null; binding: WorkflowPlanBinding | null;
  mode?: AutoMode; decisions: string[] };

const OUTCOME_UPDATE = "pi-better-harness:outcome-update";
const TODO_UPDATE = "pi-better-harness:todo-update";

// Completion releases the coordinator but leaves its plan available for a reopen.
function reopeningPlanOwner(pi: ExtensionAPI, ctx: ExtensionContext, goal: GoalSnapshot): string | null {
  const command = goal.command;
  if (command?.source !== "skill") return null;
  const entries = ctx.sessionManager.getBranch();
  if (!commandAvailable(pi, command)) throw new Error(`Restore /${command.name} before changing its task plan.`);
  const owner = workflowOwnerFromSkill(command.name.slice("skill:".length), command.path,
    name => pi.getCommands().find(item => item.source === "skill" && item.name === `skill:${name}`)?.sourceInfo.path);
  if (!restoredWorkflowMatches(goal, entries, owner)) throw new Error("Reinvoke the original workflow before changing its Todo.");
  return workflowBinding(entries)?.owner ?? owner?.name ?? null;
}

function taskContextExtension(pi: ExtensionAPI): void {
  initializeNavigatorPanels(pi);
  let ledgerEnabled = false;
  let sessionContext: ExtensionContext | undefined;
  let displaySessionId: string | undefined;
  let outcome: Outcome | null = null;
  const taskTools = ["update_todo", "get_todo", "dynamic_workflow"] as const;
  const syncTools = (): void => {
    if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
    const active = pi.getActiveTools().filter(name => !taskTools.includes(name as typeof taskTools[number]));
    active.push("update_todo", "get_todo");
    if (dynamic.available()) active.push("dynamic_workflow");
    pi.setActiveTools(active);
  };
  type DetachedWork = { goalId: string; openSteps: string[]; ledgerId: string | null };
  const openSteps = (plan: PlanSnapshot | null) =>
    plan?.steps.filter(step => step.status !== "completed" && !step.verificationSupport).map(step => step.step) ?? [];
  const restoreDetachedWork = (entries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>, goalId: string) => {
    let boundary = entries.length;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entry.type !== "custom" || entry.customType !== OUTCOME_ENTRY) continue;
      const data = entry.data as { version?: number; outcome?: Outcome; detached?: DetachedWork } | undefined;
      if (data?.version !== 1) continue;
      if (data.outcome?.goalId === goalId) break;
      const work = data.detached;
      if (work?.goalId === goalId && Array.isArray(work.openSteps) && work.openSteps.every(step => typeof step === "string")
        && (work.ledgerId === null || typeof work.ledgerId === "string")) return work;
      if (data.outcome) boundary = i;
    }
    // Older switches wrote the replacement plan and detach before the new outcome.
    const skip = (type: string, ...kinds: string[]) => {
      const entry = entries[boundary - 1];
      if (entry?.type === "custom" && entry.customType === type &&
        kinds.includes((entry.data as { kind?: string })?.kind ?? "")) boundary--;
    };
    skip(WORK_LEDGER_ASSOCIATION_ENTRY, "detach");
    skip(EXTENSION_NAME, "clear", "set");
    skip(WORKFLOW_PLAN_ENTRY, "clear", "set");
    skip(WORK_LEDGER_ASSOCIATION_ENTRY, "detach");
    const previous = entries.slice(0, boundary);
    return { openSteps: openSteps(reconstructPlanState(previous).plan), ledgerId: restoreWorkLedgerAssociation(previous) };
  };
  const saveOutcome = (next: Outcome, newTask?: boolean, detached?: DetachedWork): void => {
    if (next.goalId) delete next.reopenedGoalId;
    if (next.goalId && next.pendingMode && sessionContext) {
      setGoalMode(pi, sessionContext, next.goalId, next.pendingMode);
      delete next.pendingMode;
    }
    outcome = next;
    pi.appendEntry(OUTCOME_ENTRY, { version: 1, outcome: next, ...(newTask && { newTask }), ...(detached && { detached }) });
    refresh(true);
  };
  let currentPlan: PlanSnapshot | null = null;
  const savedOrTodo = (): Outcome | null => outcome ?? (currentPlan?.steps.some(step => step.status !== "completed")
    ? { objective: "Complete the current Todo.", status: "active" } : null);
  let displayMode: PlanDisplayMode = "auto";
  let expanded = false;
  let leftShare = 0.5;
  let displayedWorkflowOwner: string | null = null;
  let rushBinding: WorkflowPlanBinding | null = null;
  let rushPlan: RushPlan | null = null;
  let rushError: string | null = null;
  let invalidateWidget: (() => void) | undefined;
  let refreshWidget: ((force?: boolean) => void) | undefined;
  let completedPlanClearTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelledRowsTimer: ReturnType<typeof setTimeout> | undefined;
  let ledgerId: string | null = null;
  let ledger: WorkLedger | null = null;
  let ledgerError: string | null = null;
  let agentLoopActive = false;
  let displayRevision = 0;
  let defaultMode: AutoMode = "off";
  let defaultModeAvailable = true;
  let modeFeedback: { task: Outcome; message: string } | undefined;
  let feedbackTimer: ReturnType<typeof setTimeout> | undefined;
  let dialogOpen = false;
  const questions = new Map<string, string>();
  const displayBranch = createDisplayBranch<DisplayBranch>((entries, previous) => {
    const goal = reconstructDisplayGoal(entries, previous?.goal);
    const owner = readWorkflowPlanOwner(entries, previous?.owner);
    const binding = workflowBinding(entries, previous?.binding);
    const prior = previous && previous.goal?.goalId === goal?.goalId ? previous : undefined;
    const delta = goal && goalModeSnapshot(entries, goal.goalId);
    const mode = delta?.mode ?? prior?.mode;
    const decisions = delta?.decisions.length ? [...prior?.decisions ?? [], ...delta.decisions] : prior?.decisions ?? [];
    return previous && previous.goal === goal && previous.owner === owner && previous.binding === binding &&
      previous.mode === mode && previous.decisions === decisions ? previous : { goal, owner, binding, mode, decisions };
  });
  const cancelCancelledRowsTimer = (): void => {
    if (cancelledRowsTimer !== undefined) clearTimeout(cancelledRowsTimer);
    cancelledRowsTimer = undefined;
  };
  const scheduleCancelledRowsClear = (): void => {
    cancelCancelledRowsTimer();
    if (!rushPlan) return;
    const delay = cancelledRowsClearDelay(rushPlan);
    if (delay === null) return;
    const timer = setTimeout(() => {
      if (cancelledRowsTimer !== timer) return;
      cancelledRowsTimer = undefined;
      refresh(true);
      scheduleCancelledRowsClear();
    }, delay);
    cancelledRowsTimer = timer;
    timer.unref?.();
  };
  const observeCancellations = (plan: RushPlan, binding: WorkflowPlanBinding, ctx: ExtensionContext): void => {
    observeCancelledRows(plan, binding, ctx.sessionManager.getBranch(), (type, data) => pi.appendEntry(type, data));
  };
  const unsubscribeWorkflow = pi.events.on("pi-better-workflow:changed", (owner) => {
    displayedWorkflowOwner = owner && typeof owner === "object" && "name" in owner && typeof owner.name === "string"
      ? owner.name : null;
    if (displayedWorkflowOwner) {
      cancelCancelledRowsTimer();
      rushBinding = null;
      rushPlan = null;
      rushError = null;
    }
    refresh(true);
  });

  const refresh = (force = false): void => {
    displayRevision++;
    refreshWidget?.(force);
    if (sessionContext) pi.events.emit(GOAL_DECISION_WORK_CHANGED, sessionContext.sessionManager);
  };
  const modeListeners = [
    pi.events.on("harness-user-proxy:recorded", event => {
      if (sessionContext?.hasUI && (event as { sessionId?: string })?.sessionId === displaySessionId) refresh();
    }),
    pi.events.on(AUTO_MODE_REFRESHED, event => {
      const settings = event as AutoModeRefresh | undefined;
      if (!settings || !sessionContext?.hasUI || settings.sessionId !== displaySessionId) return;
      settings.previousMode = defaultMode;
      if (defaultMode === settings.mode && defaultModeAvailable === settings.available) return;
      defaultMode = settings.mode;
      defaultModeAvailable = settings.available;
      refresh();
    }),
  ];

  const activeSessionEntries = (ctx: ExtensionContext): Array<{ type: string; customType?: string; data?: unknown; content?: string; details?: unknown }> => {
    const manager = ctx.sessionManager as unknown as {
      getBranch(): Array<{ type: string; customType?: string; data?: unknown; content?: string; details?: unknown }>;
      buildContextEntries?: () => Array<{ type: string; customType?: string; data?: unknown; content?: string; details?: unknown }>;
    };
    try {
      return manager.buildContextEntries?.() ?? manager.getBranch();
    } catch {
      return manager.getBranch();
    }
  };

  const restoreLedgerState = (ctx: ExtensionContext): void => {
    ledgerId = restoreWorkLedgerAssociation(ctx.sessionManager.getBranch());
    ledger = null;
    ledgerError = null;
    if (!ledgerId || !ledgerEnabled) return;
    try {
      ledger = readAssociatedWorkLedger(ctx.cwd, ledgerId);
    } catch (error) {
      ledgerError = error instanceof Error ? error.message : String(error);
    }
  };

  const ledgerHeaderText = (): string | undefined => {
    if (!ledgerEnabled) return undefined;
    if (ledger) return workLedgerHeader(ledger);
    return ledgerId ? `ledger ${ledgerId} unavailable` : undefined;
  };

  const ledgerTodoText = (full = false): string | null => {
    if (!ledgerEnabled) return null;
    if (ledger) return formatWorkLedgerTodo(ledger, full);
    return ledgerId ? `Associated work ledger ${ledgerId} is unavailable: ${ledgerError ?? "not found"}.` : null;
  };

  const rememberLedger = (ctx: ExtensionContext): void => {
    restoreLedgerState(ctx);
    refresh(true);
  };

  const sendLedgerReminder = (
    ctx: ExtensionContext,
    event?: { willRetry?: boolean },
  ): void => {
    if (!ledgerEnabled || !ledgerId) return;
    try {
      rememberLedger(ctx);
      if (!ledger) return;
      const content = formatWorkLedgerReminder(ledger);
      const previous = [...activeSessionEntries(ctx)].reverse().find((entry) =>
        entry.type === "custom_message" && entry.customType === WORK_LEDGER_REMINDER_MESSAGE);
      if (previous?.content === content) return;
      if (typeof pi.sendMessage !== "function") return;
      const options = agentLoopActive || event?.willRetry
        ? { deliverAs: "steer" as const }
        : { triggerTurn: false };
      pi.sendMessage({
        customType: WORK_LEDGER_REMINDER_MESSAGE,
        content,
        display: false,
        details: { ledgerId: ledger.id, revision: ledger.revision },
      }, options);
    } catch {
      // Recovery context is best effort; it must never block or start a turn.
    }
  };

  const attachLedger = (ctx: ExtensionContext, id: string): WorkLedger => {
    if (!ledgerEnabled) throw new Error("Project work ledger is off. Enable it in /harness-settings first.");
    const candidate = readAssociatedWorkLedger(ctx.cwd, id);
    if (ledgerId !== id) pi.appendEntry(WORK_LEDGER_ASSOCIATION_ENTRY, workLedgerAssociationEntry(id));
    ledgerId = id;
    ledger = candidate;
    ledgerError = null;
    refresh(true);
    sendLedgerReminder(ctx);
    return candidate;
  };

  const detachLedger = (ctx: ExtensionContext): void => {
    if (!ledgerId) return;
    pi.appendEntry(WORK_LEDGER_ASSOCIATION_ENTRY, workLedgerAssociationEntry(null));
    ledgerId = null;
    ledger = null;
    ledgerError = null;
    refresh(true);
  };

  const refreshAssociatedLedger = (ctx: ExtensionContext): void => {
    if (!ledgerId || !ledgerEnabled) return;
    try {
      ledger = readAssociatedWorkLedger(ctx.cwd, ledgerId);
      ledgerError = null;
    } catch (error) {
      ledger = null;
      ledgerError = error instanceof Error ? error.message : String(error);
    }
    displayRevision++;
  };

  const assertOutcomeCompletionAllowed = (ctx: ExtensionContext, nextOutcome: Outcome | null, id = ledgerId): void => {
    if (nextOutcome?.status !== "complete" || !id || !ledgerEnabled) return;
    let associated: WorkLedger;
    try {
      associated = readAssociatedWorkLedger(ctx.cwd, id);
    } catch (error) {
      throw new Error(`Goal completion is blocked: associated work ledger ${id} is unavailable `
        + `(${error instanceof Error ? error.message : String(error)}). Read it again or detach it before completing the Goal.`);
    }
    if (associated.status !== "active") return;
    const open = associated.items.filter((item) =>
      item.status === "pending" || item.status === "in_progress" || item.status === "blocked");
    if (open.length === 0) return;
    const examples = open.slice(0, 5).map((item) => `${item.id} (${item.status})`).join(", ");
    throw new Error(`Goal completion is blocked: work ledger ${associated.id} still has ${open.length} open `
      + `high-level item(s): ${examples}${open.length > 5 ? ", ..." : ""}. Complete or cancel them first; `
      + "Todo or execution-plan completion does not complete the overall work.");
  };

  const ledgerSessionBinding = (ctx: ExtensionContext): WorkLedgerSessionBinding => ({
    associatedLedgerId: () => ledgerId,
    associate: (id) => { attachLedger(ctx, id); },
    detach: () => { detachLedger(ctx); },
  });

  const loadRushPlan = (ctx: ExtensionContext): RushPlan | null => {
    const owner = workflowPlanOwner(ctx);
    const binding = workflowBinding(ctx.sessionManager.getBranch());
    displayedWorkflowOwner = owner;
    rushBinding = binding && (!owner || binding.owner === owner) ? binding : null;
    if (!rushBinding) {
      rushPlan = null;
      rushError = null;
      cancelCancelledRowsTimer();
      displayRevision++;
      return null;
    }
    try {
      const plan = readRushPlan(rushBinding.path, ctx.cwd);
      if (plan.runId !== rushBinding.runId) throw new Error("Rush run identity changed.");
      observeCancellations(plan, rushBinding, ctx);
      rushPlan = plan;
      rushError = null;
    } catch (error) {
      rushPlan = null;
      rushError = error instanceof Error ? error.message : String(error);
    }
    scheduleCancelledRowsClear();
    refresh(true);
    return rushPlan;
  };

  const displayWorkflowPlan = (plan: RushPlan, binding: WorkflowPlanBinding, ctx: ExtensionContext, readOnly = false): void => {
    if (!rushBinding || rushBinding.owner !== binding.owner || rushBinding.path !== binding.path || rushBinding.runId !== binding.runId) {
      pi.appendEntry(WORKFLOW_PLAN_ENTRY, { version: 1, kind: "set", ...binding });
    }
    displayedWorkflowOwner = readOnly ? null : binding.owner;
    rushBinding = binding;
    observeCancellations(plan, binding, ctx);
    rushPlan = plan;
    rushError = null;
    scheduleCancelledRowsClear();
    refresh(true);
  };

  const clearWorkflowPlan = (): void => {
    cancelCancelledRowsTimer();
    if (rushBinding) pi.appendEntry(WORKFLOW_PLAN_ENTRY, { version: 1, kind: "clear" });
    rushBinding = null;
    rushPlan = null;
    rushError = null;
    displayRevision++;
  };

  const cancelCompletedPlanClear = (): void => {
    if (completedPlanClearTimer) clearTimeout(completedPlanClearTimer);
    completedPlanClearTimer = undefined;
  };

  const clearPlan = (): void => {
    cancelCompletedPlanClear();
    currentPlan = null;
    pi.appendEntry(EXTENSION_NAME, planClearEntry());
    refresh(true);
  };

  const scheduleCompletedPlanClear = (): void => {
    cancelCompletedPlanClear();
    if (!currentPlan) return;
    const delay = completedPlanClearDelay(currentPlan);
    if (delay === null) return;
    const completedPlan = currentPlan;
    const timer = setTimeout(() => {
      if (completedPlanClearTimer !== timer) return;
      completedPlanClearTimer = undefined;
      if (currentPlan?.planId !== completedPlan.planId || currentPlan.revision !== completedPlan.revision) return;
      clearPlan();
    }, delay);
    completedPlanClearTimer = timer;
    timer.unref?.();
  };

  const dynamic = registerDynamicWorkflow(pi, ctx => workflowPlanOwner(ctx) ?? workflowBinding(ctx.sessionManager.getBranch())?.owner ?? null,
    () => { syncTools(); refresh(true); });

  const unsubscribeDecisionWork = pi.events.on(GOAL_DECISION_WORK, value => {
    const request = value as DecisionWorkRequest;
    if (request?.session !== sessionContext?.sessionManager || !request.goalId) return;
    const run = !rushBinding && !displayedWorkflowOwner ? dynamic.run() : undefined;
    if (request.goalId !== (run?.goalId ?? outcome?.goalId)) return;
    const actions: GoalActionView[] = [];
    if (run) {
      for (const step of run.steps) {
        const state = phase(run, step);
        if (state === "complete" || state === "standby") continue;
        actions.push({ task: `${step.id} ${step.title}`, reason: state,
          nextAction: state === "failed" ? "Inspect the failed step before retrying." : state === "ready" ? "Advance this workflow step." : "Check its dependencies or worker result." });
      }
    } else if (rushPlan) {
      for (const row of rushPlan.issues) {
        if (["succeeded", "cancelled", "canceled"].includes(row.status)) continue;
        actions.push({ task: `#${row.id} ${row.title}`, reason: row.note || `${row.status} · ${row.stage}`,
          nextAction: row.dependsOn.length ? `Check prerequisites ${row.dependsOn.map(id => `#${id}`).join(", ")}.` : "Inspect the original workflow action." });
      }
    } else if (currentPlan) {
      for (const step of currentPlan.steps) {
        if (step.status === "completed" || step.verificationSupport) continue;
        actions.push({ task: step.id ? `${step.id} ${step.step}` : step.step, reason: step.status,
          nextAction: step.status === "blocked" ? "Check what blocks this Todo step." : "Continue this Todo step when its dependencies are ready." });
      }
    }
    const task = currentPlan && outcome?.status === "active" && !run && !rushBinding && !displayedWorkflowOwner && !dynamic.pending()
      ? { action: "continuation" as const, ...projectPlanContinuation(currentPlan) } : undefined;
    request.work = { actions, task };
  });
  const unsubscribeDecision = pi.events.on(GOAL_DECISION_CHANGED, session => {
    if (session === sessionContext?.sessionManager) refreshWidget?.(true);
  });

  const projectDisplay = (branch: DisplayBranch) => {
    const { goal, owner, binding } = branch;
    const hasWorkflow = !!(displayedWorkflowOwner || rushBinding);
    const run = hasWorkflow ? undefined : dynamic.run();
    const visible = displayMode !== "hidden" && displayedWorkflowOwner === owner;
    const boundGoal = goal && goal.goalId === (run ? run.goalId : outcome?.goalId) ? goal : null;
    const workflow = rushBinding && binding && rushBinding.owner === binding.owner &&
      rushBinding.path === binding.path && rushBinding.runId === binding.runId &&
      (!owner || rushBinding.owner === owner) && rushPlan
      ? { plan: rushPlan, owner: rushBinding.owner, readOnly: !owner } : null;
    const startTarget = hasWorkflow || run ? outcome : savedOrTodo();
    return { goal, boundGoal, visible, hasWorkflow, workflow, run, outcome, currentPlan, expanded, startTarget,
      mode: (boundGoal ? (defaultModeAvailable ? branch.mode : "off") : outcome?.pendingMode) ?? defaultMode,
      decisions: boundGoal ? branch.decisions : [],
      ledger: ledgerHeaderText() };
  };
  let displaySnapshot: { branch: DisplayBranch; revision: number; value: ReturnType<typeof projectDisplay> } | undefined;
  const readDisplay = (manager: ExtensionContext["sessionManager"]) => {
    if (manager !== sessionContext?.sessionManager || manager.getSessionId?.() !== displaySessionId) return undefined;
    const branch = displayBranch.read(manager);
    if (displaySnapshot?.branch !== branch || displaySnapshot.revision !== displayRevision) {
      displaySnapshot = { branch, revision: displayRevision, value: projectDisplay(branch) };
    }
    return displaySnapshot.value;
  };

  const restore = (ctx: ExtensionContext): void => {
    displayBranch.reset();
    questions.clear();
    modeFeedback = undefined;
    if (ctx.hasUI) {
      const settings = readAutoMode(ctx);
      defaultMode = settings.mode;
      defaultModeAvailable = settings.revision !== "unavailable";
    }
    invalidateWidget?.();
    const entries = ctx.sessionManager.getBranch();
    sessionContext = ctx;
    displaySessionId = ctx.sessionManager.getSessionId?.();
    dynamic.restore(ctx);
    syncTools();
    const trigger = reconstructGoalSnapshot(entries);
    outcome = restoreOutcome(entries, trigger);
    restoreLedgerState(ctx);
    if (!outcome && trigger && trigger.status !== "complete") {
      outcome = { objective: trigger.objective, source: "goal", goalId: trigger.goalId, status: trigger.status === "active" ? "active" : "paused" };
    } else if (outcome?.goalId && outcome.status !== "complete" && outcome.status !== "cancelled") {
      const status = trigger?.goalId !== outcome.goalId ? "paused"
        : trigger.status === "complete" ? "complete" : trigger.status === "active" ? "active" : "paused";
      outcome = { ...outcome, status };
    }
    cancelCompletedPlanClear();
    cancelCancelledRowsTimer();
    const state = reconstructPlanState(ctx.sessionManager.getBranch());
    currentPlan = state.plan;
    displayedWorkflowOwner = workflowPlanOwner(ctx);
    const binding = workflowBinding(ctx.sessionManager.getBranch());
    rushBinding = binding && (!displayedWorkflowOwner || binding.owner === displayedWorkflowOwner) ? binding : null;
    rushPlan = null;
    rushError = null;
    if (rushBinding) loadRushPlan(ctx);
    displayMode = state.displayMode;
    expanded = state.expanded;
    leftShare = state.leftShare;
    refresh(true);
    scheduleCompletedPlanClear();
  };

  const inheritedChecklist = (ctx: ExtensionContext): PlanSnapshot | null => {
    if (!currentPlan || !outcome?.goalId) return null;
    const entries = ctx.sessionManager.getBranch();
    const goal = reconstructGoalSnapshot(entries);
    if (goal?.goalId !== outcome.goalId || goal.status !== "active") return null;
    if (!goal.command) return currentPlan;
    if (goal.command.source !== "skill") return null;
    const owner = currentWorkflowOwner(entries);
    const binding = goal.workflowBinding === undefined ? currentWorkflowOwner(entries, goal.goalId) : goal.workflowBinding;
    return owner && binding?.name === owner.name && binding.path === owner.path ? currentPlan : null;
  };

  const persistPlan = (plan: PlanSnapshot): void => {
    currentPlan = plan;
    pi.appendEntry(EXTENSION_NAME, planSetEntry(plan));
    refresh(true);
    scheduleCompletedPlanClear();
  };

  const setDisplayMode = (mode: PlanDisplayMode): void => {
    displayMode = mode;
    pi.appendEntry(EXTENSION_NAME, planDisplayEntry(mode));
    refresh(true);
  };

  const setExpanded = (value: boolean): void => {
    expanded = value;
    pi.appendEntry(EXTENSION_NAME, { version: 1, kind: "expansion", expanded, at: Math.floor(Date.now() / 1_000) });
    refresh(true);
  };

  const saveWorkflowSplit = (share: number): void => {
    if (share === leftShare) return;
    pi.appendEntry(EXTENSION_NAME, { version: 1, kind: "workflow-split", leftShare: share, at: Math.floor(Date.now() / 1_000) });
    leftShare = share;
    refresh(true);
  };

  type PanelSnapshot = ReturnType<typeof projectDisplay>;
  const executionState = (snapshot: PanelSnapshot) => {
    const state: GoalPanelStartRequest = { action: "state", goalId: snapshot.boundGoal?.goalId };
    pi.events.emit(GOAL_PANEL_START_EVENT, state);
    return state;
  };
  const activate = async (ctx: ExtensionContext, snapshot: PanelSnapshot, action: GoalAction) => {
    const task = snapshot.startTarget;
    if (dialogOpen || !task) return;
    const current = () => sessionContext?.sessionManager === ctx.sessionManager && displaySessionId === ctx.sessionManager.getSessionId() &&
      snapshot.outcome === outcome && (snapshot.outcome !== null || snapshot.currentPlan === currentPlan) && displayMode !== "hidden";
    if (!current()) return;
    const goal = snapshot.boundGoal;
    const target: GoalTarget = {
      task, goal, mode: snapshot.mode, decisions: snapshot.decisions, current, manual: executionState(snapshot).autoContinue === false,
      save: next => {
        if (current() || (goal && outcome?.goalId === goal.goalId && next.status === "cancelled")) saveOutcome(next);
      },
      changeMode(mode) {
        if (goal) setGoalMode(pi, ctx, goal.goalId, mode);
        else saveOutcome({ ...task, pendingMode: mode });
        if (feedbackTimer) clearTimeout(feedbackTimer);
        if (outcome) modeFeedback = { task: outcome, message: mode === "auto"
          ? "AI handles routine questions. Approvals stay with you." : "You answer questions for this goal." };
        feedbackTimer = setTimeout(() => { modeFeedback = undefined; refresh(true); }, 4000);
        feedbackTimer.unref?.();
        refresh(true);
      },
    };
    dialogOpen = true;
    try { await goalAction(pi, ctx, target, action); }
    catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    finally { dialogOpen = false; }
  };

  const installWidget = (ctx: ExtensionContext): void => {
    if (!ctx.hasUI) return;
    const startControl: GoalPanelStartRequest = { action: "probe" };
    pi.events.emit(GOAL_PANEL_START_EVENT, startControl);
    setNavigatorPanel(ctx,
      EXTENSION_NAME,
      (tui, theme) => {
        const localRefresh = (force = false): void => { tui.requestRender(force); };
        refreshWidget = localRefresh;
        let workflowFrame: WorkflowFrame | undefined;
        let renderedRun: string | undefined;
        let selectedStep: string | undefined;
        const buttons: { y: number; left: number; right: number; action: GoalAction; snapshot: PanelSnapshot }[] = [];
        const buttonAt = (x: number, y: number) => buttons.find(b => b.y === y && x >= b.left && x < b.right);
        const widget = createPlanWidget(
          (width: number, disclosure?: string, previewShare = leftShare): string[] => {
            workflowFrame = undefined;
            buttons.length = 0;
            if (displayMode === "hidden") return [];
            const snapshot = readDisplay(ctx.sessionManager);
            if (!snapshot?.visible) return [];
            const { goal, boundGoal, outcome: saved, run } = snapshot;
            const header: CompactTaskHeader = {
              subtitle: saved?.objective, disclosure,
              runtime: boundGoal ? goalHeaderRuntime(boundGoal)
                : saved ? { status: saved.status === "active" ? "saved" : saved.status } : undefined,
              ledger: snapshot.ledger,
              decision: boundGoal ? readGoalDecision(pi, ctx, boundGoal.goalId) : undefined,
            };
            const target = snapshot.startTarget;
            const ready = target?.status === "active" && !target.goalId && (!goal || goal.status === "complete");
            const button: GoalBar["button"] = (action, y, left, right) => { buttons.push({ action, y, left, right, snapshot }); };
            if (startControl.available && saved && (ready || (boundGoal && canRenderTaskRuntime(width, header.runtime)))) {
              const state = executionState(snapshot);
              header.goalBar = {
                status: !boundGoal ? "ready" : boundGoal.status === "active" && state.held ? "held" : boundGoal.status,
                clock: header.runtime?.clock, auto: snapshot.mode === "auto", manual: state.autoContinue === false,
                canContinue: !!state.canContinue && !boundGoal?.workflowBinding && !snapshot.hasWorkflow,
                waiting: !!boundGoal && [...questions.values()].includes(boundGoal.goalId),
                decisions: snapshot.decisions.length, feedback: modeFeedback?.task === saved ? modeFeedback.message : boundGoal?.reviewSummary, button,
              };
            } else if (startControl.available && ready && !saved) {
              header.onStartButton = (y, left, right) => button("start", y, left, right);
            }
            const heading = () => saved || snapshot.ledger
              ? renderCompactTaskHeader(undefined, width, theme as never, header) : [];
            if (snapshot.hasWorkflow) {
              const workflow = snapshot.workflow;
              if (!workflow) return heading();
              const fg = typeof theme?.fg === "function"
                ? (color: string, value: string) => theme.fg(color as never, value)
                : plainPlanTheme.fg;
              workflowFrame = renderRushFrame(workflow.plan, width, { fg }, workflow.owner, workflow.readOnly, snapshot.expanded, header, previewShare);
              return workflowFrame.lines;
            }
            if (run) {
              if (renderedRun !== run.id) selectedStep = undefined;
              renderedRun = run.id;
              workflowFrame = renderDynamicFrame(run, width, theme, snapshot.expanded, {
                disclosure, ledger: header.ledger, runtime: boundGoal ? goalHeaderRuntime(boundGoal) : undefined, decision: header.decision,
                goalBar: boundGoal ? header.goalBar : undefined,
              }, selectedStep, previewShare);
              return workflowFrame.lines;
            }
            return snapshot.currentPlan ? renderCompactPlan(snapshot.currentPlan, width, theme as never, snapshot.expanded, header) : heading();
          },
          () => {
            const run = dynamic.run();
            if (!rushBinding && !displayedWorkflowOwner && run) return run.steps.length > COMPACT_PLAN_ROWS;
            return (rushBinding && rushPlan ? visibleRushUnits(rushPlan).length : currentPlan?.steps.length ?? 0) > COMPACT_PLAN_ROWS;
          },
          () => expanded,
          () => setExpanded(!expanded),
          (x, y) => {
            const button = buttonAt(x, y);
            if (button) return () => { void activate(ctx, button.snapshot, button.action); };
            const step = workflowFrame?.stepAt(x, y);
            if (!step || dynamic.run()?.id !== renderedRun) return undefined;
            return () => { selectedStep = selectedStep === step ? undefined : step; };
          },
          { resizeAt: (x, y) => workflowFrame?.resizeAt(x, y), save: saveWorkflowSplit },
          tui,
          buttonAt,
        );
        invalidateWidget = widget.invalidate;
        return {
          ...widget,
          dispose() {
            buttons.length = 0;
            widget.invalidate();
            if (refreshWidget === localRefresh) { refreshWidget = undefined; invalidateWidget = undefined; }
          },
        };
      },
      { placement: "aboveEditor" },
    );
  };

  pi.registerTool({
    name: "update_todo",
    label: "Update Todo",
    description: "Manage the accepted Goal, Todo, workflow canonical task plan, and optional durable long-term work ledger through one interface. Existing workflow and ledger revision checks apply.",
    promptSnippet: "Remember the accepted Goal and update Todo, workflow, or durable ledger progress",
    promptGuidelines: [
      "Capture the accepted Goal before substantive implementation, delegation, or investigation. A goal-only update is valid. Derive observable goal.doneWhen criteria from the requested result. For an already scoped Goal, bind a new authorized requirement with update_goal before adding it here. After saving, continue the work the user already authorized in this turn.",
      "Use update_todo with newTask:true and its goal when the user switches to unrelated work and the session has no unfinished Goal execution. Omit newTask for a correction or refinement of the same task. To switch away from a running, paused, or budget-limited Goal, ask the user to run /goal <objective> (/goal --replace <objective> in headless mode) or /goal clear.",
      "For a running Goal, call update_goal after verifying delivery. For a saved Goal, set goal.status to complete after verification.",
      "Use a Todo checklist when several meaningful milestones help track delivery. For generic plans, call update_todo as each step finishes, becomes blocked, or changes scope so the display stays current. Do not wait to batch several completions.",
      "Write each Todo label as a short action in plain language, usually 3-7 English words or a similarly short phrase in the task's language. For example: 'Add Todo toggle' or 'Test keyboard controls'. Put methods, file paths, rationale, and acceptance criteria in the goal, explanation, or workflow records, not the label. Apply this to workflow titles too; do not copy long issue headings.",
      "For generic plans only, mark distinct milestones in_progress when work is actually underway. Do not mark a delegated step completed until its result or failure has been inspected and integrated.",
      "For generic plans with prerequisites, give steps stable ids and dependsOn edges for actual dependencies, not list order. Start ready independent steps concurrently under the Harness execution policy; subagent delegation mode controls subagents, not background-command concurrency.",
      "For generic plans, follow the active delegation mode for subagents. Manual forbids proactive subagent delegation even in plan mode; adaptive favors substantial independent work; coordinator delegates nontrivial role-owned tasks after agents_catalog discovery.",
      "Use a generic plan as a milestone ledger only when no workflow owns planning. Otherwise follow the workflow's task plan and foreground role.",
      "For generic plans, use separate steps for distinct deliverables, not one step per worker process. Before completing verification or the plan, inspect and integrate every relevant delegated result or failure.",
      "While a workflow owns planning, bind its persisted task plan with update_todo({workflow:{path,revision}}). Record transitions with workflow event and changes rather than editing task-plan.json or its profiling log.",
      "When a durable work ledger is associated with this session, completing the overall Goal is refused while high-level items remain open. Completing the Todo or an execution plan does not complete the associated ledger; reconcile the ledger explicitly.",
      ...WORK_LEDGER_PROMPT_GUIDELINES,
    ],
    parameters: UpdatePlanSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const raw = params as {
        completeDetached?: { goalId: string; step: string };
        explanation?: string; newTask?: boolean; todo?: PlanStepInput[]; goal?: OutcomeInput; outcome?: OutcomeInput;
        workflow?: WorkflowPlanInput; ledger?: UpdateTodoLedgerInput;
      };
      if (raw.goal !== undefined && raw.outcome !== undefined) throw new Error("Send goal once. The outcome field is its legacy alias.");
      const input = { ...raw, goal: raw.goal ?? raw.outcome };
      if (raw.completeDetached !== undefined) {
        if (Object.keys(raw).some(key => key !== "completeDetached")) throw new Error("Send completeDetached alone.");
        const { goalId, step } = raw.completeDetached;
        const entries = ctx.sessionManager.getBranch();
        const goal = reconstructGoalSnapshot(entries);
        if (!goalId || !goal || goal.goalId !== goalId || goal.status === "complete" ||
            outcome?.goalId === goalId || !restoreOutcome(entries, undefined, goalId)) {
          throw new Error("No matching unfinished detached Goal on this branch.");
        }
        const work = restoreDetachedWork(entries, goalId);
        const remaining = [...work.openSteps];
        const index = remaining.indexOf(step);
        if (index < 0) throw new Error("That step is not open on the detached Goal.");
        remaining.splice(index, 1);
        const detached = { goalId, openSteps: remaining, ledgerId: work.ledgerId };
        pi.appendEntry(OUTCOME_ENTRY, { version: 1, detached });
        pi.events.emit(DETACHED_STEP_COMPLETED_EVENT, { sessionId: ctx.sessionManager.getSessionId(), goalId, hasRemaining: remaining.length > 0 });
        return { content: [{ type: "text", text: `Completed detached Todo step: ${step}` }], details: detached };
      }
      if (input.ledger !== undefined) {
        if (input.goal !== undefined || input.todo !== undefined || input.workflow !== undefined ||
            input.newTask !== undefined || input.explanation !== undefined) {
          throw new Error("Send update_todo ledger alone; ledger changes are not combined with goal, Todo, or workflow changes.");
        }
        if (!ledgerEnabled) throw new Error("Project work ledger is off. Enable it in /harness-settings first.");
        const result = executeLedgerMutation(input.ledger, ctx.cwd, ledgerSessionBinding(ctx));
        if (result.details.ledger && result.details.ledger.id === ledgerId) {
          ledger = result.details.ledger;
          ledgerError = null;
          refresh(true);
        }
        return result;
      }
      const entries = ctx.sessionManager.getBranch();
      if (input.newTask) {
        const goal = reconstructGoalSnapshot(entries);
        if (goal && goal.status !== "complete") {
          throw new Error("The current Goal is unfinished. Ask the user to replace it with /goal <objective> (/goal --replace <objective> in headless mode) or run /goal clear before starting a new task.");
        }
      }
      const owner = readWorkflowPlanOwner(entries);
      const activeRun = dynamic.run();
      if (!owner && activeRun && !activeRun.evidence && (input.newTask || input.todo || input.workflow || input.goal?.status === "complete")) {
        throw new Error("Dynamic workflow owns this Todo. Record its output using dynamic_workflow.");
      }
      if (!input.goal && input.todo === undefined && !input.workflow) {
        throw new Error("Send goal, todo, or workflow; add ledger only as its own payload.");
      }
      if (input.newTask && !input.goal) throw new Error("A new task requires its goal.");
      if (input.todo !== undefined && input.workflow !== undefined) throw new Error("Send either todo or workflow, not both.");
      let todoOwner = owner;
      const nextOutcome = input.goal ? prepareOutcome(outcome, input.goal, input.newTask) : null;
      if (!input.newTask) assertOutcomeCompletionAllowed(ctx, nextOutcome);
      if (nextOutcome?.goalId) {
        const goal = reconstructGoalSnapshot(ctx.sessionManager.getBranch());
        if (goal?.goalId === nextOutcome.goalId) {
          if (nextOutcome.status === "complete" && goal.status !== "complete") {
            throw new Error("Verify the running Goal’s acceptance criteria and use update_goal to complete it.");
          }
          if (goal.status !== "complete" && input.goal?.status !== undefined &&
              nextOutcome.status !== (goal.status === "budgetLimited" ? "paused" : goal.status)) {
            throw new Error("Use /goal pause or /goal resume to change execution. Use /goal clear to release this Goal.");
          }
          if (nextOutcome.status === "active" && goal.status === "complete") {
            nextOutcome.reopenedGoalId = nextOutcome.goalId;
            delete nextOutcome.goalId;
            if (nextOutcome.source === "goal") delete nextOutcome.source;
          }
        }
      }
      // A reopened workflow keeps its plan while waiting for manual resume.
      const reopenedGoalId = input.newTask ? undefined : nextOutcome?.reopenedGoalId ?? outcome?.reopenedGoalId;
      if (input.todo !== undefined && reopenedGoalId && !todoOwner) {
        const prior = reconstructGoalSnapshot(ctx.sessionManager.getBranch());
        if (prior?.goalId === reopenedGoalId) todoOwner = reopeningPlanOwner(pi, ctx, prior);
      }
      const inherited = input.todo && owner && !input.newTask && !input.goal ? inheritedChecklist(ctx) : null;
      let steps = input.todo;
      if (steps && todoOwner) {
        if (!inherited || steps.length !== inherited.steps.length || !steps.every((step, i) => {
          const saved = inherited.steps[i]!;
          return step.step === saved.step && (step.id === undefined || step.id === saved.id)
            && (step.dependsOn === undefined || JSON.stringify(step.dependsOn) === JSON.stringify(saved.dependsOn ?? []));
        })) throw new Error(`${todoOwner} owns the task plan. Send workflow instead of todo.`);
        steps = steps.map((step, i) => ({ ...inherited.steps[i]!, status: step.status }));
      }
      const replacement = steps?.length ? replacePlan(input.newTask ? null : currentPlan, steps, input.explanation ?? inherited?.explanation) : null;
      if (!todoOwner && !activeRun && !input.workflow && (nextOutcome || input.todo)) {
        const difference = (left?: string[], right?: string[]) => {
          const present = new Set(right?.map(text => text.trim()));
          return (left ?? []).map(text => text.trim()).filter(text => text && !present.has(text));
        };
        const previousSteps = new Map(currentPlan?.steps.map(step => [step.id, step]));
        const completedText = new Set(currentPlan?.steps.filter(step => step.status === "completed").map(step => step.step.toLowerCase()));
        const addedOpenSteps = (replacement?.steps ?? []).flatMap(step => {
          const prior = previousSteps.get(step.id);
          if (step.status === "completed" || prior?.status !== "completed" && prior?.step === step.step &&
              JSON.stringify(prior.dependsOn ?? []) === JSON.stringify(step.dependsOn ?? [])) return [];
          return [{ text: step.step, reopened: prior?.status === "completed" || completedText.has(step.step.toLowerCase()) }];
        });
        if (outcome?.goalId && !input.newTask) {
          const proposed = nextOutcome ?? outcome;
          const change: BoundScopeRequest = { kind: "bound", goalId: outcome.goalId, objective: proposed.objective,
            addedCriteria: difference(proposed.doneWhen, outcome.doneWhen), removedCriteria: difference(outcome.doneWhen, proposed.doneWhen),
            removedBoundaries: difference(outcome.boundaries, proposed.boundaries), addedOpenSteps };
          pi.events.emit(SCOPE_CHANGE_EVENT, change);
          if (change.refused) throw new Error(change.refused);
          const support = new Set(change.verificationSupport);
          for (const step of replacement?.steps ?? []) {
            const prior = previousSteps.get(step.id);
            if (support.has(step.step) || (prior?.step === step.step && prior.verificationSupport)) step.verificationSupport = true;
          }
          const supportIds = new Set(replacement?.steps.filter(step => step.verificationSupport && step.status !== "completed").map(step => step.id));
          const dependent = replacement?.steps.find(step => !step.verificationSupport && step.dependsOn?.some(id => supportIds.has(id)));
          if (dependent) throw new Error(`Required Todo '${dependent.step}' cannot depend on an optional verification step.`);
        } else if (nextOutcome?.status === "active" && !nextOutcome.reopenedGoalId && !nextOutcome.objective.startsWith("/")) {
          const unchanged = !input.newTask && outcome?.scopeSourceRef && outcome.objective === nextOutcome.objective &&
            !difference(nextOutcome.doneWhen, outcome.doneWhen).length && !difference(nextOutcome.boundaries, outcome.boundaries).length;
          const terms = [...nextOutcome.doneWhen ?? [], ...nextOutcome.boundaries ?? [],
            ...openSteps(input.todo === undefined && !input.newTask ? currentPlan : replacement)];
          if (!unchanged || addedOpenSteps.length) {
            delete nextOutcome.scopeSourceRef;
            const change: InitialScopeRequest = { kind: "initial", objective: nextOutcome.objective, terms };
            pi.events.emit(SCOPE_CHANGE_EVENT, change);
            if (change.refused) throw new Error(change.refused);
            if (change.sourceRef) nextOutcome.scopeSourceRef = change.sourceRef;
          }
        }
      }
      const detachOnCommit = input.newTask && ledgerId !== null;
      const detached = input.newTask && outcome?.goalId
        ? { goalId: outcome.goalId, openSteps: openSteps(currentPlan), ledgerId } : undefined;
      // Commit task memory only after the requested checklist or workflow operation succeeds.
      const commitOutcome = (summary = ""): string => {
        if (activeRun?.evidence && (input.newTask || input.todo || input.workflow)) dynamic.clear();
        if (!nextOutcome) return summary;
        if (detachOnCommit) detachLedger(ctx);
        if (input.newTask && input.todo === undefined) {
          if (!input.workflow) clearWorkflowPlan();
          if (currentPlan) clearPlan();
        }
        saveOutcome(nextOutcome, input.newTask, detached);
        const sessionId = ctx.sessionManager.getSessionId?.();
        let feedback = "Goal saved.";
        if (typeof sessionId === "string") {
          const event: OutcomeAcceptedEvent = { sessionId, reopenedGoalId: nextOutcome.reopenedGoalId, outcome: { ...nextOutcome } };
          pi.events.emit(OUTCOME_ACCEPTED_EVENT, event);
          feedback = event.feedback ?? feedback;
        }
        return summary ? `${feedback}\n${summary}` : feedback;
      };
      if (!input.workflow && input.todo === undefined) {
        const text = commitOutcome();
        return { content: [{ type: "text", text }], details: { ok: true, goal: outcome, outcome } };
      }
      if (input.workflow !== undefined) {
        const savedBinding = workflowBinding(ctx.sessionManager.getBranch());
        if (!owner && (input.workflow.event !== undefined || input.workflow.changes !== undefined ||
            input.workflow.decision !== undefined || input.workflow.profiling !== undefined || !savedBinding)) {
          throw new Error(savedBinding
            ? `${savedBinding.owner} plan is a read-only handoff. Reinvoke /skill:${savedBinding.owner} before updating its workflow plan.`
            : "No workflow owns the task plan; send plan instead of workflow.");
        }
        if (input.todo !== undefined) throw new Error("Send either todo or workflow, not both.");
        const { path, ...transition } = input.workflow;
        if (transition.event === undefined && (transition.changes !== undefined || transition.decision !== undefined || transition.profiling !== undefined)) {
          throw new Error("workflow.event is required when sending changes, decision, or profiling.");
        }
        let binding = savedBinding && (!owner || savedBinding.owner === owner) ? savedBinding : null;
        if (path !== undefined) {
          if (!owner && path !== binding?.path) {
            throw new Error(`${binding!.owner} plan is a read-only handoff; only its bound path can be reloaded. Reinvoke /skill:${binding!.owner} to bind a workflow plan.`);
          }
          if (transition.revision === undefined) throw new Error("workflow.revision is required with workflow.path.");
          const plan = readRushPlan(path, ctx.cwd);
          if (!owner && plan.runId !== binding!.runId) throw new Error("Rush run identity changed.");
          if (plan.planRevision !== transition.revision) {
            if (transition.event === undefined) {
              rushPlan = null;
              rushError = `revision mismatch: expected ${transition.revision}, found ${plan.planRevision}`;
              refresh(true);
            }
            throw new Error(`Rush plan revision mismatch: expected ${transition.revision}, found ${plan.planRevision}.`);
          }
          binding = { owner: owner ?? binding!.owner, path, runId: plan.runId };
          if (transition.event === undefined) {
            displayWorkflowPlan(plan, binding, ctx, !owner);
            const text = commitOutcome(`Showing ${binding.owner} rev ${plan.planRevision}: ${plan.issues.length} units.${owner ? "" : " Read-only handoff."}`);
            return { content: [{ type: "text", text }], details: { ok: true, runId: plan.runId, revision: plan.planRevision, ...(!owner ? { readOnly: true } : {}) } };
          }
        }
        if (!binding) throw new Error(`No ${owner} plan is bound; send workflow.path and workflow.revision to update_todo first.`);
        if (transition.event === undefined) throw new Error("workflow.path is required to bind or reload a plan; otherwise send workflow.event and changes.");
        const result = applyRushPlanUpdate(binding.path, ctx.cwd, binding.runId, { ...transition, event: transition.event });
        displayWorkflowPlan(result.plan, binding, ctx);
        const rows = result.changed.map(({ target, id, added }) =>
          `${added ? "+" : ""}${id === null ? "run" : target === "unit" ? `#${id}` : id}`);
        const logNote = result.logAheadRevision === undefined ? ""
          : ` The profiling log already held rev ${result.logAheadRevision} (an earlier write stopped after logging); this event supersedes it.`;
        const text = commitOutcome(`Saved ${owner} rev ${result.revision} (${transition.event.trim()})${rows.length ? `: ${rows.join(", ")}` : ""}${input.workflow.decision ? `${rows.length ? ";" : ":"} decision ${input.workflow.decision.id}` : ""}. Profiling: ${result.profilingPath}.${logNote}`);
        return {
          content: [{ type: "text", text }],
          details: {
            ok: true, runId: result.plan.runId, revision: result.revision, changed: result.changed, profilingPath: result.profilingPath,
            ...(result.logAheadRevision === undefined ? {} : { logAheadRevision: result.logAheadRevision }),
          },
        };
      }
      if (input.todo === undefined) throw new Error("todo is required: send the full list of steps.");
      if (!replacement) {
        clearWorkflowPlan(); clearPlan();
        const text = commitOutcome("Todo cleared.");
        return { content: [{ type: "text", text }], details: { ok: true, goal: outcome, outcome } };
      }
      const plan = replacement;
      if (!inherited) clearWorkflowPlan();
      persistPlan(plan);
      const progress = planProgress(plan);
      const text = commitOutcome(formatProgress(plan));
      return {
        content: [{ type: "text", text }],
        details: { ok: true, plan, progress, goal: outcome },
      };
    },
    renderCall(args, theme) {
      return new Text(
        theme.fg("toolTitle", theme.bold("update_todo ")) + theme.fg("muted", args.ledger
          ? `ledger ${args.ledger.action}`
          : args.workflow
            ? `workflow ${args.workflow.event ?? "bind"}`
            : args.todo === undefined && (args.goal || args.outcome) ? "goal" : `${args.todo?.length ?? 0} steps`),
        0,
        0,
      );
    },
    renderResult(result, _options, theme) {
      const text = result.content[0];
      return new Text(theme.fg("success", "✓ ") + theme.fg("muted", text?.type === "text" ? text.text : "Todo updated"), 0, 0);
    },
  });

  const getTodoParameters = Type.Object({
    ledger: Type.Optional(getTodoLedgerParameters),
  });
  pi.registerTool({
    name: "get_todo",
    label: "Get Todo",
    description: "Inspect the accepted Goal, Todo progress, any bound workflow task plan, and the associated work ledger.",
    promptSnippet: "Inspect the common work plan: Goal, Todo or workflow rows, and the associated durable ledger",
    parameters: getTodoParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = params as { ledger?: GetTodoLedgerInput };
      if (input.ledger !== undefined && !ledgerEnabled) {
        throw new Error("Project work ledger is off. Enable it in /harness-settings first.");
      }
      refreshAssociatedLedger(ctx);
      const ledgerText = ledgerTodoText();
      const ledgerFields = ledgerEnabled
        ? { ledger: ledger ? workLedgerTodoSummary(ledger) : null, ledgerId, ...(ledgerError ? { ledgerError } : {}) }
        : {};
      const owner = workflowPlanOwner(ctx);
      const binding = workflowBinding(ctx.sessionManager.getBranch());
      let view: { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> };
      if (owner || binding) {
        const workflowPlan = loadRushPlan(ctx);
        const planOwner = owner ?? binding!.owner;
        view = {
          content: [{ type: "text", text: `${formatOutcome(outcome)}\n${workflowPlan
            ? renderRushPlan(workflowPlan, 160, true, undefined, planOwner, !owner).join("\n")
            : owner ? `${owner} owns the task plan; ${rushError ?? "consult its persisted workflow state"}.`
              : `${planOwner} read-only handoff unavailable: ${rushError ?? "not bound"}.`}${ledgerText ? `\n${ledgerText}` : ""}` }],
          details: { goal: outcome, outcome, hasPlan: !!workflowPlan, plan: workflowPlan, progress: null, workflowOwner: planOwner, ...ledgerFields, ...(!owner ? { readOnly: true } : {}) },
        };
      } else if (dynamic.run()) {
        const run = dynamic.run()!;
        view = { content: [{ type: "text", text: [describeRun(run), ledgerText].filter(Boolean).join("\n") }],
          details: { goal: outcome, outcome, hasPlan: true, workflowOwner: "dynamic-workflow", plan: run, ...ledgerFields } };
      } else if (!currentPlan) {
        view = {
          content: [{ type: "text", text: `${formatOutcome(outcome)}\nNo todo is set.${ledgerText ? `\n${ledgerText}` : ""}` }],
          details: { goal: outcome, outcome, hasPlan: false, plan: null, progress: null, ...ledgerFields },
        };
      } else {
        const progress = planProgress(currentPlan);
        view = {
          content: [{ type: "text", text: `${formatOutcome(outcome)}\n${formatPlan(currentPlan)}${ledgerText ? `\n${ledgerText}` : ""}` }],
          details: { goal: outcome, outcome, hasPlan: true, plan: currentPlan, progress, ...ledgerFields },
        };
      }
      const inherited = owner && inheritedChecklist(ctx);
      if (inherited) {
        view.content[0]!.text += `\nOutcome checklist (use todo to update step status)\n${formatPlan(inherited)}`;
        view.details.inheritedTodo = inherited;
      }
      if (input.ledger === undefined) return view;
      const query = executeLedgerQuery(input.ledger, ctx.cwd, ledgerId);
      return {
        content: [{ type: "text", text: `${view.content[0]!.text}\n${query.content[0]!.text}` }],
        details: { ...view.details, ledgerQuery: query.details },
      };
    },
  });

  pi.registerCommand("todo", {
    description: "Inspect, show, hide, or clear the current Todo and inspect its Goal",
    getArgumentCompletions: planArgumentCompletions,
    handler: async (args, ctx) => {
      const input = args.trim().toLowerCase();
      if (input === "controls") {
        const snapshot = readDisplay(ctx.sessionManager);
        if (ctx.mode !== "tui" || !snapshot?.visible || !snapshot.outcome || (!snapshot.boundGoal &&
            (snapshot.outcome.status !== "active" || snapshot.outcome.goalId || (snapshot.goal && snapshot.goal.status !== "complete")))) {
          ctx.ui.notify("No visible Goal to manage. Use /goal to check its status.", "warning");
          return;
        }
        return activate(ctx, snapshot, "more");
      }
      if (!input) {
        setDisplayMode("auto");
        return;
      }
      if (input === "clear") {
        if (workflowPlanOwner(ctx)) {
          ctx.ui.notify("The workflow owns its plan; /harness-settings todo clear cannot change it.", "warning");
          return;
        }
        const run = dynamic.run();
        const goal = run?.goalId ? reconstructGoalSnapshot(ctx.sessionManager.getBranch()) : null;
        if (run && !run.evidence && goal && goal.goalId === run.goalId && goal.status !== "complete") {
          ctx.ui.notify("This Goal still has an active workflow.", "warning");
          return;
        }
        if (run || dynamic.pending()) dynamic.clear();
        clearWorkflowPlan();
        clearPlan();
        ctx.ui.notify("Todo cleared.", "info");
        return;
      }
      if (input === "hide") {
        setDisplayMode("hidden");
        return;
      }
      if (input === "show") {
        setDisplayMode("auto");
        return;
      }
      if (input === "expand" || input === "collapse") {
        setExpanded(input === "expand");
        return;
      }
      if (/^split(?:\s|$)/.test(input)) {
        const ratio = /^split\s+(\d+)\s*:\s*(\d+)$/.exec(input);
        const left = Number(ratio?.[1]), right = Number(ratio?.[2]);
        if (!Number.isSafeInteger(left + right) || left <= 0 || right <= 0) {
          ctx.ui.notify("Use /harness-settings todo split LEFT:RIGHT with positive integers, e.g. /harness-settings todo split 3:2.", "warning");
          return;
        }
        saveWorkflowSplit(left / (left + right));
        return;
      }
      const pinMode = input.match(/^pin\s+(auto|on|off)$/)?.[1] as PlanDisplayMode | undefined;
      if (pinMode) {
        setDisplayMode(pinMode);
        ctx.ui.notify(`Todo display: ${pinMode}.`, "info");
        return;
      }
      ctx.ui.notify("Usage: /harness-settings todo [clear|hide|show|expand|collapse|split LEFT:RIGHT|pin auto|pin on|pin off]", "warning");
    },
  });

  pi.registerCommand("ledger", {
    description: "List, associate, switch, detach, or inspect a durable work ledger",
    getArgumentCompletions: ledgerArgumentCompletions,
    handler: async (args, ctx) => {
      const [action = "", value = ""] = args.trim().split(/\s+/, 2);
      if (!ledgerEnabled && (action === "" || action === "list" || action === "show")) {
        ctx.ui.notify("Project work ledger is off. Enable it in /harness-settings to view ledgers.", "warning");
        return;
      }
      const store = openWorkLedgerStore({ cwd: ctx.cwd });
      if (!action || action === "list") {
        ctx.ui.notify(formatLedgerList(store.list(), ledgerId), "info");
        return;
      }
      if (action === "show") {
        if (!ledgerId) { ctx.ui.notify("This session has no associated work ledger.", "warning"); return; }
        try {
          ctx.ui.notify(formatWorkLedgerTodo(readAssociatedWorkLedger(ctx.cwd, ledgerId), true), "info");
        } catch (error) {
          ctx.ui.notify(`Associated work ledger ${ledgerId} is unavailable: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }
      if (action === "detach") {
        if (!ledgerId) { ctx.ui.notify("This session has no associated work ledger.", "info"); return; }
        detachLedger(ctx);
        ctx.ui.notify("Work ledger detached. The ledger, completed items, and history remain stored.", "info");
        return;
      }
      if (action !== "attach" && action !== "switch") {
        ctx.ui.notify("Usage: /harness-settings ledger [list|attach <ledger-id>|switch <ledger-id>|detach|show]", "warning");
        return;
      }
      if (!ledgerEnabled) {
        ctx.ui.notify("Project work ledger is off. Enable it in /harness-settings before associating a ledger.", "warning");
        return;
      }
      if (!value) {
        ctx.ui.notify(`Usage: /harness-settings ledger ${action} <ledger-id>${store.list().length ? ` (ledger ids: ${store.list().map((item) => item.id).join(", ")})` : ""}`, "warning");
        return;
      }
      if (action === "attach" && ledgerId && ledgerId !== value) {
        ctx.ui.notify(`This session is already associated with ${ledgerId}. Use /harness-settings ledger switch ${value} to replace it.`, "warning");
        return;
      }
      if (action === "switch" && !ledgerId) {
        ctx.ui.notify("No work ledger is associated. Use /harness-settings ledger attach <ledger-id> first.", "warning");
        return;
      }
      if (ledgerId === value) {
        ctx.ui.notify(`This session is already associated with ${value}. No copy was made.`, "info");
        return;
      }
      try {
        const associated = attachLedger(ctx, value);
        ctx.ui.notify(`Associated with work ledger ${associated.id} rev ${associated.revision} (${associated.status}). `
          + "This only restores the reference; it does not start a Goal or authorize work.", "info");
      } catch (error) {
        ctx.ui.notify(`Cannot associate ${value}: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  const ledgerSetting = {
    id: "outcome-todo-ledger",
    label: "Long-term work ledger",
    values: ["Off", "On"],
    get: () => ledgerEnabled ? "On" : "Off",
    async change(value: string, ctx: ExtensionContext) {
      if (value !== "On" && value !== "Off") throw new Error("Invalid work ledger mode.");
      const preferences = updateHarnessSetting("outcomeTodo", current => changeLedgerPreference(current, value === "On"));
      ledgerEnabled = preferences.ledger;
      rememberLedger(ctx);
      if (ledgerEnabled) sendLedgerReminder(ctx);
    },
  };
  const controls = [dynamic.setting, ledgerSetting];
  const registerSettings = () => controls.forEach(control => pi.events.emit("harness-settings:register", control));
  const unsubscribeSettings = pi.events.on("harness-settings:request", registerSettings);
  registerSettings();
  const unsubscribeTask = pi.events.on(TASK_CONTEXT_EVENT, (event: unknown) => {
    if (!event || typeof event !== "object") return;
    const request = event as TaskContextRequest;
    request.enabled = true;
    if (request.action === "edit") {
      if (outcome && request.goalId && request.goalId === outcome.goalId && request.objective?.trim()) {
        saveOutcome({ ...outcome, objective: request.objective.trim() });
      }
      return;
    }
    if (request.action === "continuation") {
      const manager = sessionContext?.sessionManager;
      if (!request.goalId || outcome?.goalId !== request.goalId || outcome.status !== "active" || !currentPlan ||
          !manager || manager.getSessionId?.() !== displaySessionId ||
          displayedWorkflowOwner || rushBinding || dynamic.run() || dynamic.pending()) return;
      const { goal, owner, binding } = displayBranch.read(manager);
      if (goal?.goalId !== request.goalId || goal.status !== "active" || goal.workflowBinding || owner || binding) return;
      Object.assign(request, projectPlanContinuation(currentPlan));
      return;
    }
    if (request.action === "pause" && request.clearWorkflowGoal && request.goalId) {
      if (outcome?.goalId === request.goalId) {
        saveOutcome({ ...outcome, status: "paused" });
        pi.appendEntry(OUTCOME_ENTRY, { version: 1, clearedGoalId: request.goalId });
        outcome = null;
      }
      if (request.detachPlan) clearWorkflowPlan();
      refresh(true);
      return;
    }
    if (request.action === "saved" || request.action === "adopt") {
      const saved = savedOrTodo();
      if (saved) request.savedGoal = saved;
      if (rushBinding && !displayedWorkflowOwner) request.handoffOwner = rushBinding.owner;
      if (request.action === "adopt" && saved && !saved.goalId && request.goalId && request.objective === saved.objective &&
          (saved.status === "active" || saved.status === "paused") && (request.status === "active" || request.status === "paused")) {
        saveOutcome({ ...saved, goalId: request.goalId, status: request.status });
      }
      return;
    }
    if (request.action === "scope") {
      if (!request.goalId || !sessionContext) return;
      request.workflowOwnsPlan = !!(displayedWorkflowOwner || rushBinding || dynamic.run() || dynamic.pending());
      if (outcome?.goalId !== request.goalId || request.workflowOwnsPlan) return;
      const source = [...sessionContext.sessionManager.getBranch()].reverse().find(entry => entry.type === "custom" && entry.customType === OUTCOME_ENTRY &&
        (entry.data as { outcome?: Outcome })?.outcome?.goalId === request.goalId);
      request.scopeSourceRef = outcome.scopeSourceRef ?? source?.id ?? request.goalId;
      request.objective = outcome.objective;
      request.doneWhen = outcome.doneWhen;
      return;
    }
    if (request.action === "audit") {
      if (request.goalId && sessionContext) {
        const entries = sessionContext.sessionManager.getBranch();
        const current = outcome?.goalId === request.goalId;
        const bound = current ? outcome : restoreOutcome(entries, undefined, request.goalId);
        if (bound) {
          request.objective = bound.objective;
          request.doneWhen = bound.doneWhen?.filter(criterion => criterion.trim());
          const work = current ? { openSteps: openSteps(currentPlan), ledgerId }
            : restoreDetachedWork(entries, request.goalId);
          try {
            assertOutcomeCompletionAllowed(sessionContext, { ...bound, status: "complete" }, work.ledgerId);
          } catch (error) {
            request.ledgerBlocker = error instanceof Error ? error.message : String(error);
          }
          request.openSteps = work.openSteps;
          if (!current && work.openSteps.length && !request.ledgerBlocker) {
            request.detachedTodoOpen = true;
            request.ledgerBlocker = `After doing each detached step, call update_todo({completeDetached:{goalId:${JSON.stringify(request.goalId)},step:"exact step text"}}).`;
          }
        }
      }
      const state = request.goalId && sessionContext && readDynamic(sessionContext.sessionManager.getBranch(), request.goalId);
      if (state && "run" in state) {
        const run = state.run;
        request.workflowOwnsPlan = true;
        request.openSteps = [...request.openSteps ?? [], ...openWork(run),
          ...(run.evidence ? [] : ["Finish the workflow with evidence for its objective"])];
        const originalCriteria = request.doneWhen?.length ? request.doneWhen
          : request.objective && request.objective !== run.objective ? [request.objective] : [];
        request.doneWhen = [...new Set([...originalCriteria, ...run.criteria])];
        request.evidence = run.evidence;
      }
      request.auditHandled = true;
      return;
    }
    if (request.action === "inspect") {
      request.display = false;
      if (!sessionContext?.hasUI ||
          typeof request.width !== "number" || !Number.isFinite(request.width) || request.width <= 0) return;
      if (!request.displaySession) {
        // Older Goal clients send only the id when checking visual ownership.
        const run = !displayedWorkflowOwner && !rushBinding ? dynamic.run() : undefined;
        if (displayMode === "hidden" || !request.goalId || request.goalId !== (run ? run.goalId : outcome?.goalId)) return;
      }
      const snapshot = readDisplay(request.displaySession ?? sessionContext.sessionManager);
      if (!snapshot) return;
      if (request.displaySession) request.displayGoal = snapshot.goal;
      const goal = snapshot.boundGoal;
      request.display = snapshot.visible && !!goal && (!!request.displaySession || request.goalId === goal.goalId)
        && canRenderTaskRuntime(request.width, goalHeaderRuntime(goal));
      return;
    }
    if (request.action === "bind") {
      if (request.goalId && request.objective?.trim() === outcome?.objective && outcome?.status === "active" && !outcome.goalId) {
        saveOutcome({ ...outcome, goalId: request.goalId });
      }
    } else if (request.action === "start" && request.goalId && request.objective?.trim()) {
      if (outcome?.goalId === request.goalId) return;
      if (outcome?.status === "active" && !outcome.goalId && outcome.objective === request.objective.trim()) {
        saveOutcome({ ...outcome, goalId: request.goalId });
        return;
      }
      if (dynamic.run() || dynamic.pending()) dynamic.clear();
      if (outcome && ledgerId && sessionContext) detachLedger(sessionContext);
      clearWorkflowPlan();
      if (currentPlan) clearPlan();
      saveOutcome({ objective: request.objective.trim(), status: "active", goalId: request.goalId, source: "goal" });
    } else if (outcome && request.goalId && outcome.goalId === request.goalId) {
      const status = request.action === "pause" ? "paused" : request.action === "resume" ? "active" : request.action === "complete" ? "complete" : null;
      if (status) saveOutcome({ ...outcome, status });
    }
  });
  let legacyPlanMask: LegacyPlanMask | undefined;
  const onSessionStart = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
    // Retire a separately installed pi-better-plan before installing our Todo widget.
    await legacyPlanMask?.cleanup(ctx);
    try {
      dynamic.loadMode();
      const preferences = parseOutcomeTodoPreferences(readHarnessSetting("outcomeTodo"));
      ledgerEnabled = preferences.ledger;
    } catch (error) {
      ledgerEnabled = false;
      if (ctx.hasUI) ctx.ui.notify(String(error), "warning");
    }
    installWidget(ctx);
    restore(ctx);
    registerSettings();
    sendLedgerReminder(ctx);
  };
  legacyPlanMask = installLegacyPlanMask(getTodoParameters);
  pi.on("session_start", onSessionStart);
  pi.on("session_tree", async (_event, ctx) => {
    restore(ctx);
    sendLedgerReminder(ctx);
  });
  pi.on("agent_start", (_event, ctx) => {
    agentLoopActive = true;
    if (ctx?.hasUI) publishAutoMode(pi, ctx);
  });
  pi.on("tool_execution_start", event => {
    if (event.toolName === "ask_user_question" && outcome?.goalId) {
      questions.set(event.toolCallId, outcome.goalId);
      refresh();
    }
  });
  pi.on("tool_execution_end", (event, ctx) => {
    if (!questions.delete(event.toolCallId)) return;
    if (ctx?.hasUI) publishAutoMode(pi, ctx);
    refresh();
  });
  pi.on("agent_end", () => {
    agentLoopActive = false;
    if (questions.size) { questions.clear(); refresh(); }
  });
  pi.on("session_compact", async (event, ctx) => {
    displayBranch.reset();
    sendLedgerReminder(ctx, event as { willRetry?: boolean });
  });
  pi.on("context", (event) => {
    const messages = event.messages;
    let lastReminder = -1;
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index] as { role?: string; customType?: string; details?: unknown };
      if (message.role === "custom" && message.customType === WORK_LEDGER_REMINDER_MESSAGE) lastReminder = index;
    }
    const kept = ledgerEnabled && ledgerId && lastReminder >= 0 &&
      ((messages[lastReminder] as { details?: { ledgerId?: unknown } }).details)?.ledgerId === ledgerId
      ? lastReminder : -1;
    const filtered = messages.filter((message, index) => {
      const custom = message as { role?: string; customType?: string };
      return custom.role !== "custom" || custom.customType !== WORK_LEDGER_REMINDER_MESSAGE || index === kept;
    });
    if (filtered.length === messages.length) return undefined;
    return { messages: filtered };
  });
  pi.on("before_agent_start", (event, ctx) => {
    const guidance = dynamic.guidance();
    const openPlan = (!outcome || outcome.status === "active") && !dynamic.run() && !dynamic.pending()
      && currentPlan?.steps.some(step => step.status !== "completed") ? currentPlan : null;
    const branch = guidance || openPlan ? displayBranch.read(ctx.sessionManager) : undefined;
    const workflow = rushBinding || branch?.owner || branch?.binding;
    const guide = workflow ? undefined : guidance;
    const sections = supportsPromptSections(event.systemPromptOptions) ? (event.systemPromptOptions as PromptSectionTarget).sections : undefined;
    if (guide && sections) sections.dynamic_workflow = guide;
    const goal = outcome ? formatOutcome(outcome) : "";
    const todo = openPlan && !workflow
      ? `${formatPlan(openPlan)}\nUse update_todo as each step finishes. Mark work in_progress when it starts. Clear or replace this Todo if it no longer applies.`
      : "";
    if (!goal && !todo) return;

    // Pi applies context edits after compaction. Older hosts only expose the retained entries.
    const entries = typeof ctx.sessionManager.buildSessionProjection === "function"
      ? ctx.sessionManager.buildSessionProjection().messages : activeSessionEntries(ctx);
    let previousGoal = "";
    let previousTodo = "";
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (!("customType" in entry)) continue;
      if ("role" in entry ? entry.role !== "custom" : entry.type !== "custom_message") continue;
      if (entry.customType !== TODO_UPDATE && entry.customType !== OUTCOME_UPDATE) continue;
      const content = typeof entry.content === "string" ? entry.content
        : entry.content?.map(block => block.type === "text" ? block.text : "").join("");
      if (!content) continue;
      // Context edits keep the original type and metadata even when only the Todo remains.
      if (entry.customType === TODO_UPDATE || content === todo) {
        previousTodo ||= content;
      } else {
        // A rewritten Goal can move the start of an unchanged Todo.
        const originalLength = (entry.details as { goalLength?: number } | undefined)?.goalLength;
        const split = originalLength !== undefined && todo && content.endsWith(`\n${todo}`)
          ? content.length - todo.length - 1 : originalLength;
        previousGoal ||= content.slice(0, split);
        if (split !== undefined) previousTodo ||= content.slice(split + 1);
      }
      if ((!goal || previousGoal) && (!todo || previousTodo)) break;
    }
    const goalUpdate = goal !== previousGoal ? goal : "";
    const todoUpdate = todo !== previousTodo ? todo : "";
    if (!goalUpdate && !todoUpdate) return;
    return { message: {
      customType: goalUpdate ? OUTCOME_UPDATE : TODO_UPDATE,
      display: false,
      content: [goalUpdate, todoUpdate].filter(Boolean).join("\n"),
      ...(goalUpdate && todoUpdate ? { details: { goalLength: goalUpdate.length } } : {}),
    } };
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    if (feedbackTimer) clearTimeout(feedbackTimer);
    for (const dispose of modeListeners) if (typeof dispose === "function") dispose();
    cancelCompletedPlanClear();
    cancelCancelledRowsTimer();
    dynamic.dispose();
    if (typeof unsubscribeWorkflow === "function") unsubscribeWorkflow();
    if (typeof unsubscribeSettings === "function") unsubscribeSettings();
    if (typeof unsubscribeTask === "function") unsubscribeTask();
    if (typeof unsubscribeDecision === "function") unsubscribeDecision();
    if (typeof unsubscribeDecisionWork === "function") unsubscribeDecisionWork();
    invalidateWidget?.();
    invalidateWidget = undefined;
    refreshWidget = undefined;
    sessionContext = undefined;
    displayBranch.reset();
    displaySnapshot = undefined;
    try {
      setNavigatorPanel(ctx, EXTENSION_NAME, undefined);
    } catch { /* best-effort cleanup */ }
    legacyPlanMask?.dispose();
    legacyPlanMask = undefined;
  });
}


function formatProgress(plan: PlanSnapshot): string {
  const progress = planProgress(plan);
  const current = progress.activeIndex === null ? null : plan.steps[progress.activeIndex];
  const status = [`Todo updated: ${progress.completed}/${progress.total} steps completed`];
  if (progress.blocked > 0) status.push(`${progress.blocked} blocked`);
  if (progress.inProgress > 1) status.push(`${progress.inProgress} steps in progress`);
  else if (current) status.push(`Current step: ${current.step}`);
  if (plan.steps.some((item) => item.dependsOn?.length)) status.push(`${progress.readyIndices.length} ready`);
  return status.join(". ") + ".";
}

function stepLine(item: PlanSnapshot["steps"][number], index: number, showId: boolean): string {
  const after = item.dependsOn?.length ? ` (after: ${item.dependsOn.join(", ")})` : "";
  return `${index + 1}. [${item.status}] ${item.step}${after}${showId ? ` (id: ${item.id})` : ""}`;
}

function formatPlan(plan: PlanSnapshot): string {
  const progress = planProgress(plan);
  const hasDependencies = plan.steps.some(item => item.dependsOn?.length);
  return [
    `Todo: ${progress.completed}/${progress.total} steps completed${progress.blocked ? `, ${progress.blocked} blocked` : ""}`,
    ...plan.steps.map((item, index) => stepLine(item, index, hasDependencies)),
    ...(hasDependencies
      ? [`Ready: ${progress.readyIndices.map((index) => plan.steps[index]!.step).join(", ") || "none"}`]
      : []),
  ].join("\n");
}

export default withHarnessCommands(taskContextExtension);
