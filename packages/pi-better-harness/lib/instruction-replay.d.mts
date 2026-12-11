import type { ModelRuntime, ReadonlySessionManager } from "@earendil-works/pi-coding-agent";
import type { EvidenceRef, ExperimentControls, ExperimentScorer, Json, NativeReconstructionAdapter, NativeSource, ReplayExecutor, Revision } from "./experiments.mjs";
import type { VerifiedInstructionRequest } from "./native-instruction-evidence.mjs";

type TextRevision = { before: string; after: string };
export type InstructionRevision = TextRevision & (
  | { kind: "model-template" | "harness" | "system-addendum" | "role" }
  | { kind: "agents-md"; scope: "global" | "project" | "directory"; path: string }
  | { kind: "skill-selection" | "skill-content"; path: string }
);
type Awaitable<T> = T | Promise<T>;

export interface InstructionSource {
  manager: Pick<ReadonlySessionManager, "getSessionId" | "getCwd" | "getEntry">;
  workspace: string;
  /** Historical identities from an authorized source. Never read as live paths. */
  projectRoot?: string;
  agentDirectory?: string;
  verifiedRequest?: VerifiedInstructionRequest;
}

export interface InstructionCheckpoint {
  /** Produced by checkpoint() in prompt-task.mjs, authorized for this task start. */
  head: string;
  root: string;
  store: string;
  entries: Json[];
  spec: { turns: number; required: string[]; checks: InstructionFileCheck[]; omit?: string[]; independentTurns?: number[] };
}

export interface InstructionFileCheck { path: string; equals: string }
export interface InstructionDecision {
  text: string;
  calls: { name: string; args: Json }[];
  finish: string;
  usage?: Json;
}
export interface InstructionTurn {
  replies: InstructionDecision[];
  tools: { name: string; args?: Json; content?: Json; isError?: boolean; reason?: string }[];
}
export type InstructionOutput =
  | { level: "request"; decision: InstructionDecision }
  | { level: "context" | "session"; turns: InstructionTurn[]; checkpoint?: string;
      diff?: { path: string; before: string; after: string }[]; files?: Record<string, string> };

export function instructionRevisionDigest(revision: InstructionRevision): string;
type RetainedSection = { name: string; text: string; entryId: string };
export function retainedAgentsFile(input: Pick<InstructionSource, "workspace" | "projectRoot" | "agentDirectory"> & { sections: RetainedSection[] },
  scope: Extract<InstructionRevision, { kind: "agents-md" }>["scope"], path?: string): { section: RetainedSection; path: string; loaded: string };
export function createInstructionReplay(options: {
  /** Authorize the principal and resolve session/workspace membership before exposing a native manager. */
  openSource(source: NativeSource, signal: AbortSignal): Awaitable<InstructionSource | undefined>;
  /** Resolve only pre-existing authorized task starts, never take a snapshot of today's source tree. */
  openCheckpoint?(source: NativeSource, signal: AbortSignal): Awaitable<InstructionCheckpoint | undefined>;
  /** Read the selected immutable revision. The adapter verifies its content address. */
  readRevision(revision: Revision, source: NativeSource, signal: AbortSignal): Awaitable<InstructionRevision | undefined>;
  /** Supply a fresh provider runtime for the pinned settings/resources and this private agent directory. */
  createModelRuntime(controls: ExperimentControls, signal: AbortSignal, agentDir: string): Awaitable<ModelRuntime>;
}): { reconstruction: NativeReconstructionAdapter; execution: ReplayExecutor };

/** ReviewedExpectation.criteria is { files: InstructionFileCheck[] }. */
export const instructionArtifactScorer: ExperimentScorer;

/** native-entry IDs refer to entries in the scoped native source. verified-request IDs refer to host-verified captures. */
export type InstructionEvidenceRef = EvidenceRef & { kind: "native-entry" | "verified-request" };
