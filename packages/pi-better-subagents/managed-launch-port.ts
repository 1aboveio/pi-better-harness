import type { SubagentConfig } from "./config.ts";
import type { CatalogHost } from "./catalog-runtime.ts";
import type { CatalogSnapshot } from "./catalog-store.ts";
import type { RunMeta } from "./registry.ts";
import type { SupervisorEvidenceScope } from "./supervisor-evidence.ts";

/** Fixed server adapter port; never deserialized from a socket request. */
export interface ManagedLaunchPort {
    observeHealth?(reconcile: (ids: readonly string[]) => void): () => void;
    activeProviders?(): Record<string, string>;
    scheduleRegistryCleanup(config: Pick<SubagentConfig, "cleanupTerminalRunRetentionMs" | "cleanupSessionRetentionMs" | "maxRegistryBytes">, onRemoved: (id: string) => void): void;
    backgroundTools(): readonly string[];
    readonly owner: { pid: number; start?: string };
    readonly identity: { root: string; instance: string; epoch: number };
    continuationContext?(): import("@earendil-works/pi-coding-agent").ExtensionContext | undefined;
    authorizeConversation?(meta: RunMeta): void;
    /** Execution belongs to the shared Embedded host, regardless of the client's tool protocol. */
    readonly shared?: boolean;
    /** Set only by the in-process managed host for a runtime-owned invocation. */
    readonly supervisorScope?: SupervisorEvidenceScope;
    readonly supervisorBudget?: { modelRounds: number; toolCalls: number };
    dispatchContinuation?(park: import("./worker-waits.ts").ParkedWait, run: () => Promise<"resumed" | "held" | "skipped">): Promise<"resumed" | "held" | "skipped">;
    supervised(): RunMeta[];
    owns(meta: Partial<RunMeta>): boolean;
    assertCurrent(): void;
    capacity(countRunning: () => number): { readonly pending: number; readonly refusal?: string; tryReserve(count: number, cap: number): boolean; commit(count?: number): void; release(count?: number): void };
    snapshot(host: CatalogHost): Promise<CatalogSnapshot>;
    attempt(): string;
    chargeDelegation?(id: string, prior?: RunMeta, rootRunId?: string): RunMeta["delegation"];
    workerCommand(args: string[]): { file: string; fileArgs: string[] };
    beforeSpawn(input: { id: string; sessionId: string; lease: string; leasePath: string; preflightPath: string; policyPath?: string; permissions: unknown; recoveryMeta: RunMeta; recipe: NonNullable<RunMeta["recipe"]> }): Record<string, string>;
    spawned(id: string, pid: number): void;
    spawnRefused?(id: string): void;
    published?(meta: RunMeta): void;
    /** Private fixture/owner observation, never a serialized execution capability. */
    observeExit?(id: string, completion: Promise<void>): void;
}
