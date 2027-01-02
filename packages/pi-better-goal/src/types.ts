import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalCommandBinding } from "./command-binding.js";

export const EXTENSION_NAME = "pi-better-goal";
export const EXTENSION_VERSION = "0.1.0";

export const EVENT_READY = "pi-better-goal:ready";
export const EVENT_REGISTER_PROVIDER = "pi-better-goal:register-provider";
export const EVENT_ACTIVITY = "pi-better-goal:activity";
export const EVENT_TERMINAL_ATTENTION = "pi-better-goal:terminal-attention";

/** Session-local transition and synchronous inspection of verified foreground/worker idleness. */
export const sessionIdleEvent = (sessionId: string) => `pi-better-goal:idle:${sessionId}`;
export type SessionIdleState = boolean | "checking";
export interface SessionIdleInspection { idle?: SessionIdleState; verify?: boolean }

export type ActivityCategory =
  | "foreground-running"
  | "background-running"
  | "unverified"
  | "idle-waiting"
  | "complete";

export type BackgroundWorkStatus =
  | "running"
  | "orphaned"
  | "completed"
  | "failed"
  | "killed"
  | "lost"
  | "exited"
  | string;

export interface BackgroundTerminalResult {
  /** Immutable identity of the source's recorded terminal result. */
  id: string;
  callback: false;
  /** Captured owner, or the exact launch entry when the source captured only that anchor. */
  goalId?: string;
  launchBranchId?: string;
}

export interface BackgroundWorkItem {
  id: string;
  label?: string;
  status: BackgroundWorkStatus;
  active: boolean;
  unhealthy?: boolean;
  terminal?: boolean;
  attention?: boolean;
  startedAt?: number;
  endedAt?: number;
  terminalResult?: BackgroundTerminalResult;
  details?: Record<string, unknown>;
}

export interface BackgroundProviderSnapshot {
  providerId: string;
  /** Omitted by legacy providers; unverified observations cannot prove drain. */
  coverage?: "verified" | "unverified";
  label?: string;
  items: BackgroundWorkItem[];
  waits?: readonly BackgroundWait[];
  /** Absolute milliseconds; null means no time-dependent change is owed. */
  nextDeadline?: number | null;
  /** Legacy providers cost at most one collection per compatibility interval. */
  compatibilityIntervalMs?: number;
}

export interface BackgroundWait {
  waitId: string;
  generation: number;
  phase: "waiting" | "ready";
  goalAnchor: string | null;
  owner: { sessionId: string; workspace: string; branchId: string | null; goalId: string | null };
  observer: string;
  automatic: boolean;
  dependencies: readonly { id: string; label?: string | undefined; running?: boolean; terminalRevision: number; terminalOutcome: string | null }[];
}

export interface BackgroundActivityProvider {
  id: string;
  /** v1 requires notifications and an explicit nextDeadline (including null). */
  activityVersion?: 1;
  label?: string;
  /** Passive foreground updates can use existing subscriptions without opening a connection. */
  getActivity(ctx: ExtensionContext, options?: { cachedOnly?: boolean }): BackgroundProviderSnapshot | Promise<BackgroundProviderSnapshot>;
  onActivityChanged?(notify: () => void, ctx?: ExtensionContext): () => void;
}

export interface ActivitySnapshot {
  version: 1;
  coverage?: "verified" | "unverified";
  category: ActivityCategory;
  foregroundRunning: boolean;
  backgroundRunning: boolean;
  activeBackgroundCount: number;
  unhealthyBackgroundCount: number;
  terminalAttentionCount: number;
  providers: BackgroundProviderSnapshot[];
  generatedAt: number;
}

export type GoalStatus = "active" | "paused" | "budgetLimited" | "complete";

/**
 * Why a paused goal is paused. `interrupt` marks a pause from escape (or any
 * other abort of the running turn). Every pause is sticky: user messages never
 * resume a goal on their own. An `interrupt` pause may be resumed by the agent
 * with `goal_resume` when the user clearly says to proceed. A paused goal
 * without a reason (`/goal pause`, an unavailable command or workflow) resumes
 * only through `/goal resume`. Permission failure reports
 * are diagnostics and never create a pause reason.
 */
/** Why a goal paused: escape, or a workflow handing back unfinished work for the user's answer. */
export type GoalPauseReason = "interrupt" | "handback";

export interface GoalUsage {
  tokensUsed: number;
  activeSeconds: number;
}

export interface GoalSnapshot {
  goalId: string;
  objective: string;
  command?: GoalCommandBinding;
  /** Canonical coordinator of a skill at creation; older Goals predate this field. */
  workflowBinding?: { name: string; path: string } | null;
  status: GoalStatus;
  /** Present only while `status` is "paused". */
  pauseReason?: GoalPauseReason;
  /** Named input from an accepted workflow handback. */
  handbackNeed?: string;
  reviewSummary?: string;
  tokenBudget: number | null;
  usage: GoalUsage;
  createdAt: number;
  updatedAt: number;
  activeStartedAt: number | null;
  completedAt: number | null;
}
