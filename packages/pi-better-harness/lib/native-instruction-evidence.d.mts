import type { ReadonlySessionManager } from "@earendil-works/pi-coding-agent";

export type NativeInstructionSource = { workspace: string; sessionId: string; branchId: string } &
  ({ entryId: string; at?: number } | { at: number; entryId?: never });

export type NativeInstructionEvidence = {
  source: NativeInstructionSource;
  entryId?: string;
  fidelity: "exact" | "reconstructed" | "incomplete";
  sections: { name: string; text: string; entryId: string; boundary?: string; captureId?: string;
    revision?: { tag: string; entryId: string } }[];
  tools: { declaration: { name: string; [key: string]: unknown }; entryId: string }[];
  model?: { provider: string; id: string; entryId: string };
  effort?: { level: string; entryId: string };
  gaps: { code: string; blocking: boolean; entryId?: string }[];
};

/** Optional original capture whose identity and contents the caller has already verified. */
export type VerifiedInstructionRequest = Omit<NativeInstructionSource, "at" | "entryId"> & {
  entryId: string;
  captureId: string;
  systemPrompt: string;
  tools: NativeInstructionEvidence["tools"][number]["declaration"][];
};

export function reconstructNativeInstructions(
  manager: Pick<ReadonlySessionManager, "getSessionId" | "getCwd" | "getEntry"> | undefined,
  source: NativeInstructionSource,
  verifiedRequest?: VerifiedInstructionRequest,
): NativeInstructionEvidence;
