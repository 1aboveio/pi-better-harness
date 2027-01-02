import type { HostedInputEvidence, HostedInputStage } from "./hosted-input-store.ts";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { CancelRunCommand, RetrievedQueue } from "./protocol.ts";

export type ExecutionInput = "prompt" | "steer" | "follow_up";
export type ExecutionInputOptions = {
  expectedRunId?: string;
  images?: { type: "image"; data: string; mimeType: string }[];
  streamingBehavior?: "steer" | "followUp";
};
export type CancellationAction = CancelRunCommand["action"];
export type ExecutionCancellation = { status: "accepted" | "terminated"; queue?: RetrievedQueue };
export type ExecutionEvent = { type: string; message?: unknown; toolCallId?: string; runId?: string; queuedMessageIds?: string[];
  assistantMessageEvent?: unknown; toolName?: string; args?: unknown; partialResult?: unknown; result?: unknown; isError?: boolean;
  entry?: unknown; messages?: readonly unknown[]; steering?: readonly string[]; followUp?: readonly string[]; durationMs?: number; willRetry?: boolean };
type Manager = AgentSession["sessionManager"];

/** Optional read projection when the executor owns the transcript. */
export interface ExecutionTranscript {
  checkpoint: string;
  entries: ReturnType<Manager["getEntries"]>;
  messages: AgentSession["messages"];
  leafId: ReturnType<Manager["getLeafId"]>;
  queue: RetrievedQueue;
}

export interface ExecutionEvidence {
  sessionId: string;
  record<S extends HostedInputStage>(messageId: string, stage: S, evidence: HostedInputEvidence<S>): void;
  queued(messageId: string): void;
}

export interface ExecutionHooks {
  isClosed(): boolean;
  publish(event: ExecutionEvent): void;
  activity(): void;
  refuseQueued(error: string, messages: string[]): void;
}

/** Operations on an already-admitted live runtime. The host owns durable claims and event publication. */
export interface HostedExecutor {
  readonly transcript?: ExecutionTranscript;
  attach?(hooks: ExecutionHooks, evidence?: ExecutionEvidence): void;
  readonly runId: string;
  readonly isStreaming: boolean;
  readonly isCompacting: boolean;
  readonly isBashRunning: boolean;
  readonly turnActive: boolean;
  readonly recoveryTargetBusy: boolean;
  readonly cacheWarming: "unsupported" | "busy" | "idle";
  readonly persistenceSafe: boolean;
  readonly hasPendingWork: boolean;
  queuedMessageIds(): string[];
  matchesRunTarget(expected: string): boolean;
  matchesCancellationTarget(action: CancellationAction, expected: string): boolean;
  submit(kind: ExecutionInput, message: string, options: ExecutionInputOptions, messageId: string | undefined,
    onLateError: (error: string) => void): Promise<unknown>;
  cancel(action: CancellationAction, expected: string): Promise<ExecutionCancellation>;
  compact(instructions?: string): Promise<unknown>;
  bash(command: string, excludeFromContext: boolean | undefined, bashId: string | undefined, requestId: string | undefined): Promise<unknown>;
  abort(): Promise<void>;
  fence?(): void;
  shutdownExtensions(): Promise<void> | undefined;
  detach(): void;
  dispose(): void | Promise<void>;
}
