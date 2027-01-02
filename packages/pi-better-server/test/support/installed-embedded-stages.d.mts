import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export const targetedStages: readonly string[];
export function assertEmbeddedCancellationReply(reply: unknown, params: { id: string; request_id: string }, operationId: string): string;
export function assertEmbeddedCancellationReceipt(database: import("node:sqlite").DatabaseSync, operationId: string, requestKey: string): void;
export const foregroundReadyMs: number;
export function backgroundLaunchKind(reply: unknown): string;
export function embeddedFailureKind(error: unknown): string;
export function writeEmbeddedDiagnostic(layer: string, stage: string, kind: string, error?: unknown): void;
export function attestInstalledPackages(npm: string, generation: Record<string, string>, integrity: Record<string, string>, options?: {
  hidden?: boolean; goalPermissionSha256?: string; goalTarball?: string;
}): void;
export function fixtureStage(name: string): string;
export function fixtureDeadlineMs(stage: string): number;
type HostedCheck = "lifecycle" | "policy";
export function embeddedInvocation(options?: { scenario?: string; hostedCheck?: HostedCheck; nextPacks?: string[]; evidence?: string; approval?: string; approvalSha256?: string }): {
  stage: string; hosted: boolean; driverMs: number; launcherMs: number;
};
export function stageRun(name: string, now?: () => number, hostedCheck?: HostedCheck): {
  checkpoints: { phase: string; elapsedMs: number }[];
  remaining(limit?: number): number;
  needs(phase: string): boolean;
  mark(phase: string): void;
  assertLiveOwner(gate: { state: string } | undefined): void;
  finish(): void;
};
export function verifyCaptureSource(sourcePath: string, sourceSha256: string, attempt: string, stage: string, inputs: object): void;
export function stageResultRow(stage: string, attempt: string, sourceSha256: string, checkpoints: { phase: string }[]): string;
export function requireTargetedPasses(candidate: object, approvalPath: string, digest: string): string;
export function sampleActiveRpc(scenario: string, rpc: (operation: string) => unknown): Promise<{
  samples: number; median: number; max: number; samplingIntervalMs: number;
} | undefined>;

type NativeProcess = { ProcessId: number; ParentProcessId?: number; ExecutablePath?: string; CreationDate?: string };
type ProcessSample = { owned: NativeProcess[]; processes: NativeProcess[] };
export function waitForDetachedExit(initial: NativeProcess[], options: {
  timeoutMs: number; gone?(pid: number): boolean; sample(remainingMs: number): Promise<ProcessSample>;
  now?: () => number; pause?: (ms: number) => Promise<void>;
}): Promise<ProcessSample>;
export function windowsProcessSampler(launch?: (args: string[]) => ChildProcessByStdio<Writable, Readable, null>): {
  sample(timeout?: number): Promise<NativeProcess[]>;
  close(): Promise<void>;
};
type ObservedOwner = { pid: number; created: string | null; state: "unknown" | "absent" | "alive" | "reused" };
export function ownedProcessLedger(): {
  remember(owned: NativeProcess[]): void;
  observe(processes: NativeProcess[] | undefined): ObservedOwner[];
};
export function assertOwnedProcessesGone(sampled: boolean, known: ObservedOwner[]): void;
export function executableIdentity(role: string, pid: number, expected: string, processes: NativeProcess[] | undefined, resolve?: (path: string) => string): {
  role: string; pid: number | null; expected: string; actual: string | null; parentPid: number | null; created: string | null;
  status: "inaccessible" | "missing" | "mismatch" | "match";
};
