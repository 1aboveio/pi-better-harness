import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalCommandBinding } from "./command-binding.js";

import { EXTENSION_NAME, type GoalPauseReason, type GoalSnapshot, type GoalStatus } from "./types.js";

const LEGACY_GOAL_ENTRY_TYPE = "pi-codex-goal";
const MAX_OBJECTIVE_CHARS = 8000;

interface SessionEntryLike {
  type: string;
  customType?: string;
  data?: unknown;
}

interface GoalLike {
  goalId: string;
  objective: string;
  command?: unknown;
  workflowBinding?: { name?: unknown; path?: unknown } | null;
  status: GoalStatus;
  pauseReason?: unknown;
  handbackNeed?: unknown;
  reviewSummary?: unknown;
  reviewNextAction?: unknown;
  tokenBudget?: number | null;
  usage?: { tokensUsed?: number; activeSeconds?: number };
  createdAt?: number;
  updatedAt?: number;
  activeStartedAt?: number | null;
  completedAt?: number | null;
}

export type GoalEntrySource = "command" | "tool" | "runtime";

export interface ContinuationState {
  goalId: string;
  wake?: import("./wake.js").WakeState;
  lastEvidenceSignature: string | null;
  /** False retains the detached control target when the last step closes during a pause or hold. */
  awaitingDetachedStep?: boolean;
  lastEvidenceSummary: string;
  /** Millisecond timestamp of the last changed foreground or external evidence. */
  lastProgressAt?: number;
  noProgressRetries: number;
  blocked: boolean;
  updatedAt: number;
}

export type GoalCustomEntry =
  | {
      version: 1;
      kind: "set";
      source: GoalEntrySource;
      goal: GoalSnapshot;
      at: number;
    }
  | {
      version: 1;
      kind: "clear";
      source: GoalEntrySource;
      clearedGoalId: string | null;
      at: number;
    }
  | {
      version: 1;
      kind: "continuation-state";
      state: ContinuationState;
      at: number;
    };

function isGoalStatus(value: unknown): value is GoalStatus {
  return value === "active" || value === "paused" || value === "budgetLimited" || value === "complete";
}

function isPauseReason(value: unknown): value is GoalPauseReason {
  return value === "interrupt" || value === "handback";
}

/**
 * Goals persisted by older releases can carry `permission-blocker`. Reports no
 * longer pause a goal, so such a goal resumes like `/goal pause` (human-only
 * `/goal resume`); loading grants no permission and rewrites nothing.
 */
function normalizedPauseReason(value: unknown): GoalPauseReason | undefined {
  return isPauseReason(value) ? value : undefined;
}

function isGoalLike(value: unknown): value is GoalLike {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<GoalLike>;
  return (
    typeof candidate.goalId === "string" &&
    typeof candidate.objective === "string" &&
    isGoalStatus(candidate.status)
  );
}

function isContinuationState(value: unknown): value is ContinuationState {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<ContinuationState>;
  return (
    typeof candidate.goalId === "string" &&
    (candidate.lastEvidenceSignature === null || typeof candidate.lastEvidenceSignature === "string") &&
    (candidate.awaitingDetachedStep === undefined || typeof candidate.awaitingDetachedStep === "boolean") &&
    typeof candidate.lastEvidenceSummary === "string" &&
    (candidate.lastProgressAt === undefined || (typeof candidate.lastProgressAt === "number" && Number.isFinite(candidate.lastProgressAt))) &&
    typeof candidate.noProgressRetries === "number" &&
    Number.isInteger(candidate.noProgressRetries) &&
    candidate.noProgressRetries >= 0 &&
    typeof candidate.blocked === "boolean" &&
    typeof candidate.updatedAt === "number"
  );
}

function unixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function isCommandBinding(value: unknown): value is GoalCommandBinding {
  if (!value || typeof value !== "object") return false;
  const binding = value as Partial<GoalCommandBinding>;
  return typeof binding.name === "string" && binding.name.length > 0 &&
    (binding.source === "skill" || binding.source === "prompt" || binding.source === "extension") &&
    typeof binding.path === "string" && binding.path.length > 0 && typeof binding.args === "string";
}

function nextGoalId(): string {
  return `goal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeGoal(goal: GoalLike): GoalSnapshot {
  const now = unixSeconds();
  const createdAt = typeof goal.createdAt === "number" ? goal.createdAt : now;
  const updatedAt = typeof goal.updatedAt === "number" ? goal.updatedAt : createdAt;
  const pauseReason = goal.status === "paused" ? normalizedPauseReason(goal.pauseReason) : undefined;
  return {
    goalId: goal.goalId,
    objective: goal.objective,
    ...(isCommandBinding(goal.command) ? { command: goal.command } : {}),
    ...(goal.workflowBinding === null ? { workflowBinding: null } :
      typeof goal.workflowBinding?.name === "string" && typeof goal.workflowBinding.path === "string"
        ? { workflowBinding: { name: goal.workflowBinding.name, path: goal.workflowBinding.path } } : {}),
    status: goal.status,
    ...(pauseReason ? { pauseReason } : {}),
    ...(pauseReason === "handback" && typeof goal.handbackNeed === "string" && goal.handbackNeed.trim() && { handbackNeed: goal.handbackNeed }),
    ...(pauseReason === "handback" && typeof goal.reviewSummary === "string" && {
      reviewSummary: goal.reviewSummary,
      ...(typeof goal.reviewNextAction === "string" && goal.reviewNextAction.trim() && { reviewNextAction: goal.reviewNextAction }),
    }),
    tokenBudget: typeof goal.tokenBudget === "number" ? goal.tokenBudget : null,
    usage: {
      tokensUsed: typeof goal.usage?.tokensUsed === "number" ? goal.usage.tokensUsed : 0,
      activeSeconds: typeof goal.usage?.activeSeconds === "number" ? goal.usage.activeSeconds : 0,
    },
    createdAt,
    updatedAt,
    activeStartedAt:
      typeof goal.activeStartedAt === "number"
        ? goal.activeStartedAt
        : goal.status === "active"
          ? updatedAt
          : null,
    completedAt:
      typeof goal.completedAt === "number"
        ? goal.completedAt
        : goal.status === "complete"
          ? updatedAt
          : null,
  };
}

export function createGoalSnapshot(
  objective: string,
  tokenBudget: number | null = null,
  now = unixSeconds(),
  command?: GoalCommandBinding,
): GoalSnapshot {
  return {
    goalId: nextGoalId(),
    objective,
    ...(command ? { command } : {}),
    status: "active",
    tokenBudget,
    usage: { tokensUsed: 0, activeSeconds: 0 },
    createdAt: now,
    updatedAt: now,
    activeStartedAt: now,
    completedAt: null,
  };
}

export function validateObjective(objective: string): string | null {
  if (objective.trim().length === 0) {
    return "Goal objective cannot be empty.";
  }
  if (objective.length > MAX_OBJECTIVE_CHARS) {
    return `Goal objective is too long; limit is ${MAX_OBJECTIVE_CHARS} characters.`;
  }
  return null;
}

export function validateTokenBudget(tokenBudget: number | null | undefined): string | null {
  if (tokenBudget === null || tokenBudget === undefined) {
    return null;
  }
  if (!Number.isInteger(tokenBudget) || tokenBudget <= 0) {
    return "Token budget must be a positive integer when provided.";
  }
  return null;
}

export function goalSetEntry(goal: GoalSnapshot, source: GoalEntrySource): GoalCustomEntry {
  return { version: 1, kind: "set", source, goal, at: unixSeconds() };
}

export function goalClearEntry(clearedGoalId: string | null, source: GoalEntrySource): GoalCustomEntry {
  return { version: 1, kind: "clear", source, clearedGoalId, at: unixSeconds() };
}

export function createContinuationState(goalId: string, now = unixSeconds()): ContinuationState {
  return {
    goalId,
    lastEvidenceSignature: null,
    lastEvidenceSummary: "",
    lastProgressAt: now * 1000,
    noProgressRetries: 0,
    blocked: false,
    updatedAt: now,
  };
}

export function continuationStateEntry(state: ContinuationState): GoalCustomEntry {
  return { version: 1, kind: "continuation-state", state, at: unixSeconds() };
}

export function goalWithStatus(
  goal: GoalSnapshot,
  status: GoalStatus,
  now = unixSeconds(),
  pauseReason?: GoalPauseReason,
): GoalSnapshot {
  const { pauseReason: _previousReason, handbackNeed: _previousNeed, reviewSummary: _previousReview, reviewNextAction: _previousAction, ...rest } = goal;
  goal = rest;
  const accruedActiveSeconds =
    goal.status === "active" && goal.activeStartedAt !== null
      ? Math.max(0, now - goal.activeStartedAt)
      : 0;
  const usage = {
    ...goal.usage,
    activeSeconds: goal.usage.activeSeconds + accruedActiveSeconds,
  };

  if (status === "active") {
    return {
      ...goal,
      status,
      usage,
      updatedAt: now,
      activeStartedAt: goal.status === "active" ? goal.activeStartedAt : now,
      completedAt: null,
    };
  }

  return {
    ...goal,
    status,
    ...(status === "paused" && pauseReason ? { pauseReason } : {}),
    usage,
    updatedAt: now,
    activeStartedAt: null,
    completedAt: status === "complete" ? now : null,
  };
}

// Older records can omit timestamps. Their inferred "now" fields must stay
// live even when the display retains the restored Goal across frames.
function liveDisplayDates(goal: GoalSnapshot, dates: { updatedAt: boolean; activeStartedAt: boolean; completedAt: boolean }): void {
  Object.defineProperty(goal, "createdAt", { get: unixSeconds });
  for (const [key, inferred] of Object.entries(dates)) {
    if (inferred) Object.defineProperty(goal, key, { get: unixSeconds });
  }
}

function replayGoal(entries: Iterable<SessionEntryLike>, goal: GoalSnapshot | null, display: boolean): GoalSnapshot | null {
  for (const entry of entries) {
    if (
      entry.type !== "custom" ||
      (entry.customType !== EXTENSION_NAME && entry.customType !== LEGACY_GOAL_ENTRY_TYPE)
    ) {
      continue;
    }
    if (!entry.data || typeof entry.data !== "object") {
      continue;
    }
    const data = entry.data as { kind?: unknown; goal?: unknown; status?: unknown };
    if (data.kind === "clear") {
      goal = null;
      continue;
    }
    if (data.kind === "set" && isGoalLike(data.goal)) {
      const record = data.goal;
      goal = normalizeGoal(record);
      if (display && typeof record.createdAt !== "number") {
        const updated = typeof record.updatedAt !== "number";
        liveDisplayDates(goal, { updatedAt: updated,
          activeStartedAt: updated && goal.status === "active" && typeof record.activeStartedAt !== "number",
          completedAt: updated && goal.status === "complete" && typeof record.completedAt !== "number" });
      }
      continue;
    }
    if (data.kind === "usage" && goal && isGoalStatus(data.status)) {
      const created = display && !!Object.getOwnPropertyDescriptor(goal, "createdAt")?.get;
      const updated = created && !!Object.getOwnPropertyDescriptor(goal, "updatedAt")?.get;
      const active = updated && (goal.activeStartedAt === null || !!Object.getOwnPropertyDescriptor(goal, "activeStartedAt")?.get);
      goal = {
        ...goal,
        status: data.status,
        activeStartedAt:
          data.status === "active" ? (goal.activeStartedAt ?? goal.updatedAt) : null,
        completedAt: data.status === "complete" ? goal.updatedAt : null,
      };
      if (created) liveDisplayDates(goal, { updatedAt: updated,
        activeStartedAt: active && data.status === "active", completedAt: updated && data.status === "complete" });
    }
  }

  return goal;
}

export function reconstructGoalSnapshot(entries: Iterable<SessionEntryLike>): GoalSnapshot | null {
  return replayGoal(entries, null, false);
}

export function reconstructDisplayGoal(entries: Iterable<SessionEntryLike>, goal: GoalSnapshot | null = null): GoalSnapshot | null {
  return replayGoal(entries, goal, true);
}

export function currentGoalSnapshot(ctx: ExtensionContext): GoalSnapshot | null {
  return reconstructGoalSnapshot(ctx.sessionManager.getBranch() as Iterable<SessionEntryLike>);
}

export function currentContinuationState(ctx: ExtensionContext, goalId: string): ContinuationState | null {
  return reconstructContinuationState(ctx.sessionManager.getBranch(), goalId);
}

export function reconstructContinuationState(entries: Iterable<SessionEntryLike>, goalId: string): ContinuationState | null {
  let state: ContinuationState | null = null;
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== EXTENSION_NAME || !entry.data || typeof entry.data !== "object") {
      continue;
    }
    const data = entry.data as { kind?: unknown; state?: unknown };
    if (data.kind === "continuation-state" && isContinuationState(data.state) && data.state.goalId === goalId) {
      state = data.state;
    }
  }
  return state;
}