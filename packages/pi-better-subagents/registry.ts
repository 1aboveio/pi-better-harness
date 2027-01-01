import { reclaimWorkspace } from "./isolated-workspace.ts";
import { retainResult } from "./retained-result.ts";
/**
 * Run registry — durable metadata for each spawned subagent.
 *
 * The authoritative record for every run is a `meta.json` sidecar on disk, so
 * `list` / `output` / `result` keep working across foreground turns, `/reload`,
 * and even a full pi restart. In-memory state holds only the live exit handlers
 * for runs this process spawned.
 *
 * Catalog launches may attach an optional immutable `catalog` snapshot to that
 * same record. Display-label reservations live under `{baseDir()}/labels`
 * (see catalog-identity.ts). They are not a second registry, and removing a
 * run directory does not delete them.
 */

import { taskDeadline } from "./shared-operation-coordinator/src/task-lifetime.ts";
import type { RunTiming } from "./timing.ts";
import { assignmentRetainsEvidence } from "./assignment-outcomes.ts";
import type { SkillExposureSource } from "./skills.ts";
import { processStartToken } from "./process-identity.mjs";
export { processStartToken } from "./process-identity.mjs";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { readFile, readdir } from "node:fs/promises";
import { setImmediate as yieldToIO } from "node:timers/promises";
import { tmpdir } from "node:os";
import { directStorage, sharedSubagentStorage, sharedTaskWorkspaceRoot } from "./session-store.ts";
import { basename, dirname, join } from "node:path";
import { processExists } from "./spawn.ts";
import type { LifecycleClassification } from "./lifecycle.ts";
import {
    archiveCompletedAttempt,
    durableSessionsDir,
    listArchivedAttempts,
    readArchivedAttempt,
    recordArchiveStatusTombstone, retainedLogPath,
} from "./session-store.ts";
import { failureIdentity, observeFailures, readFailureState } from "./shared-failure-observations.ts";

/**
 * Terminal + live statuses as recorded on disk. `orphaned` is durable and
 * NON-terminal (supervision broke, but related processes may still be alive);
 * `lost` is durable and terminal (no related process evidence remains).
 */
export type RunStatus = "running" | "completed" | "failed" | "killed" | "orphaned" | "lost";

export interface RunCallbackOrigin {
    cwd: string;
    sessionId?: string;
    branchId?: string | null;
}

/**
 * JSON value inside a catalog launch snapshot. The snapshot is structurally
 * flexible: known sections are identity, effective configuration, and
 * provenance, and callers may add further JSON fields without a schema bump.
 */
export type CatalogJson =
    | null
    | boolean
    | number
    | string
    | CatalogJson[]
    | { [key: string]: CatalogJson | undefined };

/**
 * Launch-time catalog record stored on the run. Every section is optional so
 * a partial snapshot still round-trips; legacy metadata simply omits `catalog`.
 * Once `writeMeta` has persisted a snapshot, later writes keep that value.
 */
export interface CatalogLaunchSnapshot {
    /** Role/agent identity, display label, and alias captured at launch. */
    identity?: CatalogJson;
    /** Effective instructions, model, effort, and related launch configuration. */
    effective?: CatalogJson;
    /** Why the definition, model, and effort won. */
    provenance?: CatalogJson;
    [key: string]: CatalogJson | undefined;
}

/**
 * True when coherent child-exit evidence may finalize a run in this status.
 * `running` is the normal path; `orphaned`/`lost` are PROVISIONAL
 * reconciliation verdicts (a health tick can observe the just-exited pid
 * before the close handler runs) that the real exit — the stronger evidence —
 * supersedes. True terminal records are never overwritten: finalization is
 * idempotent (`completed`/`failed`) and a deliberate `subagent_stop` kill
 * (`killed`) is not undone by the resulting exit.
 */
export function canExitFinalize(status: RunStatus): boolean {
    return status === "running" || status === "orphaned" || status === "lost";
}

/**
 * Effective launch recipe captured at spawn, sufficient to reconstruct a
 * continuation attempt. Attempt identity and conversation identity are
 * separate: `attemptId` is this record's run id, `sessionId` is the native
 * conversation shared by every attempt of the same owner.
 *
 * The recipe freezes what was actually launched (resolved tools, exclusions,
 * clean/nesting/approval intent, confinement, effective model and effort), not
 * the configuration that happened to be set later. A continuation re-applies
 * current mandatory human permissions and never re-resolves the catalog.
 */
export interface LaunchRecipe {
    version: 1;
    /** Attempt that first recorded this recipe. */
    attemptId: string;
    /** Native conversation identity shared by every continuation attempt. */
    sessionId: string;
    /** Directory holding the saved conversation JSONL. */
    sessionDir: string;
    /** Canonical workspace the attempt ran in. */
    cwd: string;
    model?: string;
    effort?: string;
    /** Effective tool allowlist (already adjusted for confinement). */
    tools: string;
    /** Inherited trusted tools may be registered but inactive in the child. Older recipes are strict. */
    optionalTrustedTools?: string[];
    excludeTools?: string;
    /**
     * Effective skill exposure: absent means discovery of the user catalog,
     * `[]` means none, and paths mean exactly those skills. Recipes written
     * before skill controls existed have no key and keep discovery.
     */
    skills?: string[];
    clean: boolean;
    allowNested: boolean;
    approve: boolean;
    sandbox: boolean;
    /** Confinement root when the attempt was sandboxed. */
    sandboxDir?: string;
    gitCloneWorkspace: boolean;
    workspace?: import("./isolated-workspace.ts").IsolatedWorkspace;
    workspaceAuthority?: Pick<import("./worker-waits.ts").WorkerRunPolicy, "sandbox" | "mandatoryPermissions">;
    callback: boolean;
    name?: string;
    agent?: string;
    role?: string | readonly string[];
    alias?: string;
    catalog?: CatalogLaunchSnapshot;
    /** Absent on recipes that predate explicit ordinary worker providers. */
    toolLoadingVersion?: 1;
    /** User-authorized defaults at first launch. Older conversations had none. */
    defaultExtensions?: string[];
    /** Resolved extension arguments; a changed implementation requires explicit replacement. */
    extensionArgs?: string[];
    /** Provider/tool runtime arguments, excluding permission-dependent trusted tools. */
    baseExtensionArgs?: string[];
    /** Published worker closure retained for this conversation across server upgrades. */
    runtimeRoot?: string;
    /** Initial trusted implementations survive revocation so re-grants cannot replace them. */
    trustedExtensions?: { name: string; package: string; loadPath: string }[];
}

export interface RunMeta {
    purpose?: "supervision";
    delegation?: import("./shared-operation-coordinator/src/subagent-delegation.ts").SubagentDelegation;
    outcomeSupport?: { version: 1; available: boolean; reason?: string };
    assignment?: import("./assignment-outcomes.ts").AssignmentBinding;
    id: string;
    name?: string;
    status: RunStatus;
    /** Child process PID. */
    pid: number;
    /** Child's process group id, captured at spawn where available (#63). */
    pgid?: number;
    /**
     * Opaque process-start identity token captured at spawn where available
     * (#63). Only equality is meaningful: a different token means the pid was
     * recycled by an unrelated process.
     */
    pidStartTime?: string;
    /** Consecutive pid-gone health ticks with no related evidence (old metadata). */
    probeMisses?: number;
    /** When supervision was observed broken (transition to `orphaned`). */
    orphanedAt?: number;
    /** When the last related process evidence disappeared (transition to `lost`). */
    lostAt?: number;
    /**
     * Durable per-status health-callback handoff markers (#65).
     * Written only after a successful coordinator handoff (sendMessage returned,
     * or callback:false suppressed the model path intentionally). Once set,
     * repeated health ticks and /reload must not re-fire that status. A missing
     * marker on orphaned/lost means recovery must still attempt delivery.
     * Independent of completion callbacks.
     */
    orphanedCallbackSentAt?: number;
    lostCallbackSentAt?: number;
    /** PID of the pi process that launched this run (for cross-restart ownership). */
    spawnPid: number;
    /**
     * Start-identity token of the SPAWNING pi, captured at spawn where the OS
     * exposes one. Optional and additive: older metadata parses unchanged. Only
     * equality is meaningful — a different token proves the parent pid was
     * recycled by an unrelated process, which is how `isAbandonedByParent` tells
     * a dead session's leftovers from a live session's runs.
     */
    spawnPidStartTime?: string;
    /**
     * When another pi adopted this record because its own spawning pi was gone
     * (status reconciliation only — no callback was delivered). Additive and
     * diagnostic: it explains a `lost` record nobody's session reported.
     */
    adoptedFromLostParentAt?: number;
    /**
     * When a session shutdown ended this extension instance's direct supervision
     * of the run while its detached child was left running (#625). The child is
     * never signalled for a reload/quit: a later session of the same pi process
     * re-adopts the record, and because the instance that held the in-memory
     * exit observer is gone, that session finalizes the run from the child's own
     * coherent log when its process later disappears. Additive and diagnostic;
     * terminal records keep the marker as history.
     */
    supervisionInterruptedAt?: number;
    /** Pi's `session_shutdown` reason that interrupted supervision (`reload`, `quit`, …). */
    supervisionInterruptedReason?: string;
    model?: string;
    /** Reasoning effort passed to the child via Pi's --thinking option. */
    effort?: string;
    /** Effective skill exposure when it is not discovery; absent means discovery. */
    skills?: string[];
    /** Which layer chose that exposure: launch, catalog, config, default, or a replayed recipe. */
    skillsSource?: SkillExposureSource;
    cwd: string;
    /** First ~200 chars of the task prompt, for listings. */
    promptPreview: string;
    startedAt: number;
    endedAt?: number;
    exitCode?: number | null;
    /** Why an otherwise-zero exit is recorded as a non-success. */
    failureReason?: "incomplete-stream";
    /** Named lifecycle quality from exit/stream validation. */
    lifecycleClassification?: LifecycleClassification;
    logPath: string;
    /**
     * Native child conversation id. A fresh launch uses the attempt id; a
     * continuation keeps the prior run's session id, so attempt identity
     * (`id`) and conversation identity diverge. Retention and session cleanup
     * protect conversations by this field, not by run id.
     */
    sessionId: string;
    /**
     * First attempt of this conversation's lineage. Every attempt records it,
     * so retention, cleanup protection, and ownership resolve one owner even
     * after the attempt that created the conversation is gone.
     */
    rootRunId?: string;
    /** Attempt this run continued, when it was launched by subagent_resume. */
    resumedFrom?: string;
    /** Effective launch recipe, frozen at launch for continuation. */
    recipe?: LaunchRecipe;
    /** Mechanical manager, separate from the original spawnPid capacity domain. */
    management?: { root: string; instance: string; epoch: number };
    /** Foreground session that is allowed to receive unsolicited callbacks. */
    callbackOrigin?: RunCallbackOrigin;
    supervision?: { workspace: string; sessionId: string; branchId: string };
    /** Durable ordinary-completion callback recovery and successful-handoff markers. */
    completionCallbackPendingAt?: number;
    completionCallbackSentAt?: number;
    completionCallbackSuppressedAt?: number;
    completionCallbackSuppressedReason?: string;
    outcomeDeliveryDeferredReason?: string;
    assignmentReport?: { version: 1; assignmentId: string; attemptId: string; digest: string; path: string };
    /** Latest authenticated refusal, cleared when a corrected report is retained. */
    assignmentReportRejection?: { reason: string; rejectedAt: number };
    orphanedCallbackSuppressedAt?: number;
    orphanedCallbackSuppressedReason?: string;
    lostCallbackSuppressedAt?: number;
    lostCallbackSuppressedReason?: string;
    /** Writable dir the child is OS-sandboxed to, if any. */
    sandbox?: string;
    /** Pi is trusted; model task operations use an immutable kernel policy. */
    taskRuntime?: boolean;
    taskScratch?: string;
    /** Whether completion posts the result back to the main session (default true). */
    callback?: boolean;
    /** Batch ID for runs launched via subagent_spawn_batch. */
    batchId?: string;
    /** Optional batch display name. */
    batchName?: string;
    /**
     * Durable navigator-dismissal timestamp (ms since epoch). Optional and
     * additive: pre-existing metadata without this field parses unchanged, so
     * no migration is required. Dismissal is navigator-organization ONLY — it
     * never deletes logs, prompt, session data, metadata, or id-based tool
     * access (`subagent_output` / `subagent_result` / `subagent_stop` /
     * `subagent_list` keep working for dismissed runs).
     */
    dismissedAt?: number;
    catalog?: CatalogLaunchSnapshot;
    /**
     * Durable park disposition for a worker attempt that ended while waiting on
     * an observed dependency. Additive: a record without it is an ordinary run.
     * The attempt status stays `completed`; this field is what distinguishes
     * "this attempt finished" from "the assignment finished" (ADR 0020).
     */
    park?: ParkRecord;
    /**
     * Supervised-operation binding for this attempt. Additive. Records only
     * references (bridge run id, conversation id, authority reference) and the
     * captured worker policy — never the per-run bridge token.
     */
    operations?: RunOperationsBinding;
    /**
     * Harness-owned timing policy and one-shot markers (soft deadline, grace,
     * hard ceiling, tool-wait and stuck windows). Written at launch so /reload
     * keeps it.
     * Additive: runs launched before it have none and are never timed.
     */
    timing?: RunTiming;
}

/** Root of the VOLATILE runtime registry, deliberately OUTSIDE any repo. */
export function baseDir(): string {
    const direct = directStorage.getStore();
    if (direct) return direct;
    const shared = sharedSubagentStorage.getStore();
    if (shared) return join(shared, "subagents");
    return join(realpathSync(tmpdir()), "pi-better-subagents");
}
/**
 * `--session-dir` for NEW child launches: the durable Pi agent directory
 * (`<agent dir>/subagents/sessions`), not the volatile registry. Saved
 * conversations are ordinary Pi session files, so changing TMPDIR or a restart
 * must not move them. Recipes recorded before this layout keep pointing at the
 * old temporary directory and are read exactly as recorded.
 */
export function sessionsDir(): string {
    return durableSessionsDir();
}
export function taskWorkspaceDir(id: string): string {
    if (!/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id)) throw new Error("Invalid task workspace run ID.");
    const shared = sharedSubagentStorage.getStore();
    if (shared) return join(sharedTaskWorkspaceRoot(shared), id);
    return join(realpathSync(tmpdir()), "pi-better-subagent-workspaces", id);
}

export function runDir(id: string): string {
    return join(baseDir(), "runs", id);
}
export function logPathFor(id: string): string {
    return join(runDir(id), "output.log");
}
export function evidenceLogPath(id: string): string {
    const live = logPathFor(id);
    if (existsSync(live) || existsSync(runDir(id))) return live;
    return retainedLogPath(id) ?? live;
}
export function promptPathFor(id: string): string {
    return join(runDir(id), "prompt.md");
}
function metaPathFor(id: string): string {
    return join(runDir(id), "meta.json");
}

// ---- park disposition and supervised-operations binding -------------------

/**
 * Phase of a parked assignment's wait, mirrored from the coordinator record for
 * display, resume decisions and cleanup protection. `consumed`/`cancelled` are
 * terminal; `held` needs its owner.
 */
export type ParkPhase =
    | "parking"
    | "waiting"
    | "ready"
    | "resuming"
    | "held"
    | "consumed"
    | "cancelled";

/** Proof that the wait tool result is the persisted end of the saved conversation. */
export interface ParkCheckpointIdentity {
    sessionId: string;
    sessionFile: string;
    toolCallId: string;
    entryId: string;
    prefixBytes: number;
    prefixSha256: string;
}

/**
 * Durable park disposition of one attempt: which wait generation it parked on,
 * the verified native checkpoint, and what happened afterwards. Written only by
 * the parent after the checkpoint was verified and the coordinator admitted it,
 * so an attempt cannot claim a park it did not prove.
 */
export interface ParkRecord {
    version: 1;
    waitId: string;
    generation: number;
    phase: ParkPhase;
    /** Attempt that parked (this run id). */
    attemptId: string;
    /** Foreground owner binding recorded for admission, when known. */
    ownerSessionId?: string;
    ownerWorkspace?: string;
    ownerBranchId?: string | null;
    ownerGoalId?: string | null;
    /** The next reasoning step the worker recorded when it parked. */
    continuationNote?: string;
    /** Verified saved-conversation checkpoint. */
    checkpoint?: ParkCheckpointIdentity;
    /** Last verified coordinator evidence; observation only, never admission authority. */
    observedCoordinator?: { cancelEpoch: number; dependencies: readonly { operationId: string; terminalRevision: number }[] };
    parkedAt: number;
    updatedAt: number;
    /** Why the wait is held instead of continuing. */
    heldReason?: string;
    /** Continuation attempt admitted for this wait generation. */
    resumedAt?: number;
    resumedBy?: string;
    /** Launch token persisted with the attempt id BEFORE the child is spawned. */
    resumeLaunchToken?: string;
    /**
     * Store-issued resume claim identity persisted with the attempt, so a proven
     * failed exit can hold the generation with exact claim identity (the claim
     * token is the same value the durable claim row already stores).
     */
    resumeClaimId?: string;
    resumeClaimToken?: string;
    /** Exact claim whose writer exit has been reconciled with the coordinator. */
    resumeExitReconciledClaimId?: string;
    cancelledAt?: number;
    cancelReason?: string;
}

/** References for a run whose child may use supervised operations. */
export interface RunOperationsBinding {
    version: 1;
    /** Bridge run id; equals the attempt id. */
    bridgeRunId: string;
    conversationId: string;
    authorityReference: string;
    /** Foreground branch/goal binding recorded for resume admission. */
    branchId?: string | null;
    goalId?: string | null;
    /**
     * Workspace the worker conversation was registered under (the sandbox or clone
     * the child ran in). Background ownership uses this, not the foreground cwd.
     */
    workspace?: string;
    /**
     * Launch token persisted with the resume attempt BEFORE spawn, so a crash
     * between publication and the child's own publication is reconciled instead
     * of relaunched. Never a credential.
     */
    resumeLaunchToken?: string;
    /** Worker policy captured at launch; Background intersects it, never the child. */
    policy: {
        version: 1;
        mandatoryPermissions?: boolean;
        sandbox: unknown;
        tools: readonly string[];
        clean: boolean;
        deadlineAt: number | null;
    };
    /** Tools the child bridge exposes. */
    tools: readonly string[];
}

export function parkRecordPath(id: string): string {
    return join(runDir(id), "park.json");
}

/** Verify the shape before trusting a record read from disk. */
function parseParkRecord(value: unknown): ParkRecord | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Partial<ParkRecord>;
    if (record.version !== 1) return undefined;
    if (typeof record.waitId !== "string" || !record.waitId) return undefined;
    if (!Number.isSafeInteger(record.generation) || (record.generation ?? 0) < 1) return undefined;
    if (typeof record.attemptId !== "string" || !record.attemptId) return undefined;
    if (typeof record.parkedAt !== "number" || !Number.isFinite(record.parkedAt)) return undefined;
    const phases: readonly ParkPhase[] = ["parking", "waiting", "ready", "resuming", "held", "consumed", "cancelled"];
    if (!phases.includes(record.phase as ParkPhase)) return undefined;
    return record as ParkRecord;
}

/**
 * Write the park disposition atomically and mirror it into the run's metadata.
 * The mirror keeps listings, the Goal provider and cleanup from needing a second
 * read; the file remains the authoritative copy for this attempt.
 */
export function writeParkRecord(id: string, record: ParkRecord, options: { ifAbsent?: boolean } = {}): void {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid run ID.");
    mkdirSync(runDir(id), { recursive: true });
    const path = parkRecordPath(id);
    const temp = join(dirname(path), `.park.${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    if (options.ifAbsent) {
        try { linkSync(temp, path); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return; throw error; }
        finally { unlinkSync(temp); }
    } else renameSync(temp, path);
    const meta = readMeta(id);
    if (meta && (meta.park?.phase !== record.phase
        || meta.park?.heldReason !== record.heldReason
        || meta.park?.resumedBy !== record.resumedBy
        || meta.park?.resumeExitReconciledClaimId !== record.resumeExitReconciledClaimId)) {
        meta.park = record;
        writeMeta(meta);
    }
}

/** Read the attempt's park disposition; absent for an ordinary run. */
export function readParkRecord(id: string, listedMeta?: RunMeta): ParkRecord | undefined {
    try {
        return parseParkRecord(JSON.parse(readFileSync(parkRecordPath(id), "utf-8")));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
        // The volatile run directory may already be reclaimed; the durable
        // completed-attempt record carries the park snapshot taken at finalization.
        return (listedMeta ?? readMeta(id))?.park;
    }
}

/** Merge one phase/reason change into the park disposition. */
export function updateParkRecord(
    id: string,
    patch: Partial<Omit<ParkRecord, "version" | "waitId" | "generation" | "attemptId" | "parkedAt">>,
): ParkRecord | undefined {
    const current = readParkRecord(id);
    if (!current) return undefined;
    const next: ParkRecord = { ...current, ...patch, updatedAt: Date.now() };
    writeParkRecord(id, next);
    return next;
}

/** A park still owns a pending continuation: `parking`, `waiting`, `ready`, `resuming` or `held`. */
export function isPendingPark(record: Pick<ParkRecord, "phase">): boolean {
    return record.phase !== "consumed" && record.phase !== "cancelled";
}

/**
 * Runs whose park disposition can still resume. Used by cleanup protection and
 * by resume reconciliation; a consumed or cancelled park is not included.
 */
export function listPendingParkedRuns(metas: readonly RunMeta[] = listMetas(), purpose?: "cleanup") {
    return listParkRecordCandidates(metas, isPendingPark, purpose);
}

/** Read live sidecars before consulting the listed disposition of a reclaimed run. */
export function listParkRecordCandidates(
    metas: readonly RunMeta[] = listMetas(),
    include?: (record: ParkRecord) => boolean,
    purpose?: "cleanup",
): Array<RunMeta & { park: ParkRecord }> {
    const runs = join(baseDir(), "runs");
    let volatileIds: Set<string> | undefined;
    try { volatileIds = new Set(readdirSync(runs)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") volatileIds = new Set(); }
    const parked: Array<RunMeta & { park: ParkRecord }> = [];
    for (const meta of metas) {
        let record = meta.park;
        if (!volatileIds || volatileIds.has(meta.id)) {
            if (!record && !existsSync(join(runs, meta.id, "park.json"))) continue;
            record = readParkRecord(meta.id, meta) ?? (purpose === "cleanup" ? meta.park : undefined);
        }
        if (record && (!include || include(record))) parked.push({ ...meta, park: record });
    }
    return parked;
}

/** Read recovery sidecars in batches so a large registry does not block socket replies. */
export async function* scanParkRecords(
    metas: readonly RunMeta[] = listMetas(),
    include?: (record: ParkRecord) => boolean,
): AsyncGenerator<{ meta: RunMeta; record: ParkRecord }> {
    const runs = join(baseDir(), "runs");
    const volatileIds = await readdir(runs).then(ids => new Set(ids),
        (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? new Set<string>() : undefined);
    const batchSize = 32;
    for (let offset = 0; offset < metas.length; offset += batchSize) {
        const batch = await Promise.all(metas.slice(offset, offset + batchSize).map(async (meta) => {
            let record = meta.park;
            if (!volatileIds || volatileIds.has(meta.id)) {
                try {
                    record = parseParkRecord(JSON.parse(await readFile(join(runs, meta.id, "park.json"), "utf-8")));
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
                }
            }
            if (record && (!include || include(record))) return { meta, record };
        }));
        for (const entry of batch) if (entry) yield entry;
        if (offset + batchSize < metas.length) await yieldToIO();
    }
}

/**
 * How long a launch attempt that never produced a child is kept before a sweep
 * reclaims it. Launch preparation takes seconds; the grace only exists so a
 * paused or unusually slow launch in another process is never reclaimed under
 * it. A record this old has no metadata and no log, so it can never become a run.
 */
export const ABANDONED_LAUNCH_GRACE_MS = 60 * 60 * 1000;

/**
 * Parent-authored provenance for a run launched on the trusted task runtime (#325).
 *
 * `meta.taskRuntime` alone lives in the run directory. The parent only honours a child's
 * structured intent and `failure_disposition` calls when this separate record, written by the
 * parent before the child starts, also exists. It sits outside every run directory, under the
 * registry root that the task runtime's policy denies to the child (`runtimeRoots`), so a future
 * child-writable run directory cannot forge trust by rewriting its own metadata.
 */
export function taskRuntimeProvenancePath(id: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid run ID.");
    return join(baseDir(), "task-runtime", `${id}.json`);
}
export function recordTaskRuntimeProvenance(id: string): void {
    const path = taskRuntimeProvenancePath(id);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ version: 1, id }), { mode: 0o600 });
}
/**
 * Remove a run directory together with its provenance record (#325). Every run-removal path
 * uses this, so no provenance outlives its run. Throws when the run directory cannot be removed.
 */
export function removeRunDirectory(id: string): void {
    const meta = readMeta(id);
    if (meta && assignmentRetainsEvidence(meta)) throw new Error("Assignment outcome or uncertain writer still retains this run's evidence.");
    rmSync(runDir(id), { recursive: true, force: true });
    removeTaskRuntimeProvenance(id);
}
/**
 * Undo everything a launch prepared before its child failed to spawn (#325, #332). Nothing references
 * the run yet (no metadata), so its run directory and provenance go, plus the per-run session
 * directory and disposable clone workspace of a sandboxed launch and the task scratch. Only the
 * run's own paths are removed: a shared sessions directory or a caller-chosen sandbox_dir is kept.
 */
export function discardFailedLaunch(id: string, prepared: { sessionDir?: string; workspaceDir?: string; scratch?: string } = {}): void {
    try { removeRunDirectory(id); } catch { /* best effort */ }
    const remove = (path: string) => { try { rmSync(path, { recursive: true, force: true }); } catch { /* best effort */ } };
    if (prepared.sessionDir && prepared.sessionDir === join(sessionsDir(), id)) remove(prepared.sessionDir);
    if (prepared.workspaceDir && /^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id) && prepared.workspaceDir === taskWorkspaceDir(id)) remove(prepared.workspaceDir);
    if (prepared.scratch) remove(prepared.scratch);
}
/** Best-effort removal of a run's provenance record (e.g. after a failed launch). */
export function removeTaskRuntimeProvenance(id: string): void {
    try { rmSync(taskRuntimeProvenancePath(id), { force: true }); } catch { /* invalid id or already gone */ }
}
/**
 * Provenance records whose run directory no longer exists (e.g. removed by an older version). Only a
 * definite ENOENT counts as gone: any other stat error (permissions, I/O) keeps the record, since
 * deleting a live run's provenance would silently drop it to the exact-retry rule (#332).
 */
export function orphanedTaskRuntimeProvenance(): string[] {
    let names: string[];
    try { names = readdirSync(join(baseDir(), "task-runtime")); } catch { return []; }
    return names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5))
        .filter((id) => { try { statSync(runDir(id)); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; } });
}
/**
 * Whether the parent may honour structured intent for this run. `unknown` means the answer could
 * not be read right now (unreadable metadata or provenance); callers retry instead of caching it.
 * A missing or mismatched provenance record is a definite `unconfined` (the exact-retry rule).
 */
export function taskRuntimeTrust(id: string): "trusted" | "unconfined" | "unknown" {
    let raw: string;
    try { raw = readFileSync(taskRuntimeProvenancePath(id), "utf-8"); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "unconfined" : "unknown"; }
    let record: unknown;
    try { record = JSON.parse(raw); } catch { return "unconfined"; }
    if (!record || typeof record !== "object" || (record as { id?: unknown }).id !== id) return "unconfined";
    const inspected = inspectRunMeta(id);
    if (inspected.kind !== "ok") return "unknown";
    return inspected.meta.taskRuntime === true ? "trusted" : "unconfined";
}

/**
 * Name and catalog from a single launch publication.
 * `catalogKnown` is false when the winning snapshot omitted `catalog`.
 * Explicit null is known and must not be replaced by a later object.
 */
interface LaunchRecord {
    name?: string;
    catalogKnown: boolean;
    catalog?: CatalogLaunchSnapshot | null;
}

function launchRecordPath(id: string): string {
    return join(runDir(id), ".launch.json");
}

function launchFromSource(source: { name?: unknown; catalog?: CatalogLaunchSnapshot | null }): LaunchRecord {
    const name = typeof source.name === "string" && source.name.length > 0 ? source.name : undefined;
    const catalogKnown = Object.prototype.hasOwnProperty.call(source, "catalog") && source.catalog !== undefined;
    return { name, catalogKnown, catalog: catalogKnown ? source.catalog : undefined };
}

function serializeLaunch(record: LaunchRecord): string {
    const payload: { name?: string; catalog?: CatalogLaunchSnapshot | null } = {};
    if (record.name !== undefined) payload.name = record.name;
    if (record.catalogKnown) payload.catalog = record.catalog ?? null;
    return JSON.stringify(payload);
}

function parseLaunch(raw: string, id: string): LaunchRecord {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        if (error instanceof SyntaxError) throw new Error(`Unreadable launch record for ${id}`);
        throw error;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Unreadable launch record for ${id}`);
    }
    return launchFromSource(parsed as { name?: unknown; catalog?: CatalogLaunchSnapshot | null });
}

/** A committed meta.json is one historical launch. A truncated file is not. */
function readCommittedMetaLaunch(id: string): LaunchRecord | undefined {
    let raw: string;
    try {
        raw = readFileSync(metaPathFor(id), "utf-8");
    } catch (error) {
        if (errnoOf(error) === "ENOENT") return undefined;
        throw error;
    }
    try {
        const parsed = JSON.parse(raw) as { name?: unknown; catalog?: CatalogLaunchSnapshot | null };
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
        return launchFromSource(parsed);
    } catch (error) {
        if (error instanceof SyntaxError) return undefined;
        throw error;
    }
}

function applyLaunchRecord(meta: RunMeta, record: LaunchRecord): void {
    if (record.name !== undefined) meta.name = record.name;
    else delete meta.name;
    if (record.catalogKnown) meta.catalog = record.catalog as CatalogLaunchSnapshot;
    else delete meta.catalog;
}

/**
 * Publish `contents` at `target` so the first complete file wins.
 *
 * `link` of an fsynced temp is atomic: callers either see the winner's
 * bytes or no file. A later link gets EEXIST and leaves the winner in place.
 * This is not another lock. Token recovery can still rename `.meta.lock`
 * after a stale observation (the rename syscall moves whatever inode is at
 * that path), so the lock pathname is not a safe place to remember the
 * first snapshot.
 */
function publishImmutable(target: string, contents: string): void {
    try {
        statSync(target);
        return;
    } catch (error) {
        if (errnoOf(error) !== "ENOENT") throw error;
    }
    const temp = join(dirname(target), `.immutable.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openSync(temp, "wx");
    try {
        writeFileSync(fd, contents);
        fsyncSync(fd);
    } catch (error) {
        try {
            closeSync(fd);
        } catch (closeError) {
            if (errnoOf(closeError) !== "EBADF") throw closeError;
        }
        try {
            unlinkSync(temp);
        } catch (cleanup) {
            if (errnoOf(cleanup) !== "ENOENT") throw cleanup;
        }
        throw error;
    }
    closeSync(fd);
    try {
        linkSync(temp, target);
    } catch (error) {
        try {
            unlinkSync(temp);
        } catch (cleanup) {
            if (errnoOf(cleanup) !== "ENOENT") throw cleanup;
        }
        if (errnoOf(error) !== "EEXIST") throw error;
        return;
    }
    try {
        unlinkSync(temp);
    } catch (error) {
        if (errnoOf(error) !== "ENOENT") throw error;
    }
}

function readOptionalUtf8(target: string): string | undefined {
    try {
        return readFileSync(target, "utf-8");
    } catch (error) {
        if (errnoOf(error) === "ENOENT") return undefined;
        throw error;
    }
}

/**
 * Freeze one coherent launch snapshot before `meta.json` is replaced.
 *
 * The exclusive link is the publication. A pause or crash before it leaves
 * no snapshot; a pause or crash after it leaves the whole snapshot. Orphan
 * split anchors are not read: pairing those files is the bug this replaces.
 * A legacy `meta.json` is copied in as one record first, so its name and
 * catalog (including absence or null) beat this writer without being
 * reconciled field by field. The caller's object is then rewritten from
 * whichever record won the link.
 */
function applyFrozenLaunch(meta: RunMeta): void {
    const path = launchRecordPath(meta.id);
    let raw = readOptionalUtf8(path);
    if (raw === undefined) {
        const committed = readCommittedMetaLaunch(meta.id) ?? launchFromSource(meta);
        publishImmutable(path, serializeLaunch(committed));
        raw = readOptionalUtf8(path);
        if (raw === undefined) throw new Error(`Missing launch record for ${meta.id}`);
    }
    applyLaunchRecord(meta, parseLaunch(raw, meta.id));
}

const META_LOCK_WAIT_MS = 5_000;
const UNPARSABLE_LOCK_GRACE_MS = 1_000;
const nodeRequire = createRequire(import.meta.url);
const lockPause = new Int32Array(new SharedArrayBuffer(4));
const sqliteWarningFilter = Symbol.for("pi-better-subagents.sqlite-warning-filter");

class MetadataLockLost extends Error {
    constructor() {
        super("metadata lock lost");
        this.name = "MetadataLockLost";
    }
}

interface LockOwner {
    pid: number;
    token: string;
    start?: string;
}

interface LockDb {
    exec(sql: string): void;
    close(): void;
}

function errnoOf(error: unknown): string | undefined {
    return (error as NodeJS.ErrnoException).code;
}

function sleepMs(ms: number): void {
    Atomics.wait(lockPause, 0, 0, ms);
}

function lockTimeout(id: string): Error {
    return new Error(`Timed out writing metadata for ${id}`);
}

export function isRunStorageBusy(error: unknown): boolean {
    return (error as { code?: string })?.code === "store-busy"
        || (error instanceof Error && error.message.startsWith("Timed out writing metadata for "))
        || isSqliteBusy(error);
}

let ownStartKnown = false;
let ownStartCache: string | undefined;
const foreignStartCache = new Map<number, { token: string | undefined; at: number }>();

function ownStartToken(): string | undefined {
    if (ownStartKnown) return ownStartCache;
    ownStartCache = processStartToken(process.pid);
    ownStartKnown = true;
    return ownStartCache;
}

function cachedStartToken(pid: number): string | undefined {
    const now = Date.now();
    const hit = foreignStartCache.get(pid);
    if (hit && now - hit.at < 200) return hit.token;
    const token = processStartToken(pid);
    foreignStartCache.set(pid, { token, at: now });
    return token;
}

function makeOwner(): LockOwner {
    return { pid: process.pid, token: randomBytes(16).toString("hex"), start: ownStartToken() };
}

function serializeOwner(owner: LockOwner): string {
    return JSON.stringify({ pid: owner.pid, token: owner.token, start: owner.start ?? null });
}

function parseOwner(raw: string): LockOwner | undefined {
    const trimmed = raw.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
        const pid = Number(trimmed);
        return Number.isSafeInteger(pid) ? { pid, token: "" } : undefined;
    }
    try {
        const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown; start?: unknown };
        if (!parsed || typeof parsed !== "object") return undefined;
        if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined;
        if (typeof parsed.token !== "string") return undefined;
        const start = typeof parsed.start === "string" && parsed.start.length > 0 ? parsed.start : undefined;
        return { pid: parsed.pid, token: parsed.token, start };
    } catch {
        return undefined;
    }
}

/** A live pid is never stale, including when that process is stopped or paused. */
function ownerIsLive(owner: LockOwner): boolean {
    if (owner.pid === process.pid) return true;
    if (!processExists(owner.pid)) return false;
    if (!owner.start) return true;
    const current = cachedStartToken(owner.pid);
    if (!current) return true;
    return current === owner.start;
}

function isStaleLock(lockPath: string, raw: string): boolean {
    const owner = parseOwner(raw);
    if (!owner) {
        try {
            return Date.now() - statSync(lockPath).mtimeMs > UNPARSABLE_LOCK_GRACE_MS;
        } catch (error) {
            if (errnoOf(error) === "ENOENT") return false;
            throw error;
        }
    }
    return !ownerIsLive(owner);
}

function restoreDisplacedLock(grave: string, lockPath: string): void {
    try {
        linkSync(grave, lockPath);
    } catch (error) {
        if (errnoOf(error) !== "EEXIST") throw error;
        let displaced: string;
        try {
            displaced = readFileSync(grave, "utf-8");
        } catch (readError) {
            if (errnoOf(readError) === "ENOENT") return;
            throw readError;
        }
        if (!isStaleLock(grave, displaced)) return;
        try {
            unlinkSync(grave);
        } catch (cleanup) {
            if (errnoOf(cleanup) !== "ENOENT") throw cleanup;
        }
        return;
    }
    try {
        unlinkSync(grave);
    } catch (error) {
        if (errnoOf(error) !== "ENOENT") throw error;
    }
}

/** Drop the lock file only when `predicate` still matches the inode we moved aside. */
function removeLockIf(lockPath: string, predicate: (raw: string, path: string) => boolean): void {
    let observed: string;
    try {
        observed = readFileSync(lockPath, "utf-8");
    } catch (error) {
        if (errnoOf(error) === "ENOENT") return;
        throw error;
    }
    if (!predicate(observed, lockPath)) return;
    const grave = join(dirname(lockPath), `.meta.lock.${randomBytes(8).toString("hex")}.displaced`);
    try {
        renameSync(lockPath, grave);
    } catch (error) {
        if (errnoOf(error) === "ENOENT") return;
        throw error;
    }
    let moved: string;
    try {
        moved = readFileSync(grave, "utf-8");
    } catch (error) {
        let restoreError: unknown;
        try {
            restoreDisplacedLock(grave, lockPath);
        } catch (restore) {
            restoreError = restore;
        }
        if (restoreError) throw restoreError;
        throw error;
    }
    if (moved === observed && predicate(moved, grave)) {
        try {
            unlinkSync(grave);
        } catch (error) {
            if (errnoOf(error) !== "ENOENT") throw error;
        }
        return;
    }
    restoreDisplacedLock(grave, lockPath);
}

function lockPayloadMatches(lockPath: string, payload: string): boolean {
    try {
        return readFileSync(lockPath, "utf-8") === payload;
    } catch (error) {
        if (errnoOf(error) === "ENOENT") return false;
        throw error;
    }
}

let databaseSyncCtor: (new (path: string) => LockDb) | null | undefined;

function databaseSync(): (new (path: string) => LockDb) | null {
    if (databaseSyncCtor !== undefined) return databaseSyncCtor;
    installSqliteWarningFilter();
    try {
        const loaded = nodeRequire("node:sqlite") as { DatabaseSync?: new (path: string) => LockDb };
        databaseSyncCtor = loaded.DatabaseSync ?? null;
    } catch (error) {
        const code = errnoOf(error);
        const message = error instanceof Error ? error.message : String(error);
        const missing = code === "ERR_UNKNOWN_BUILTIN_MODULE"
            || message.includes("Cannot find package")
            || message.includes("Cannot find module")
            || message.includes("No such built-in module");
        if (!missing) throw error;
        databaseSyncCtor = null;
    }
    return databaseSyncCtor;
}

function installSqliteWarningFilter(): void {
    const marked = process as typeof process & { [sqliteWarningFilter]?: boolean };
    if (marked[sqliteWarningFilter]) return;
    marked[sqliteWarningFilter] = true;
    const emit = process.emitWarning.bind(process);
    process.emitWarning = ((warning: unknown, ...args: unknown[]) => {
        const message = typeof warning === "string"
            ? warning
            : (warning as { message?: unknown } | undefined)?.message;
        if (typeof message === "string" && message.includes("SQLite is an experimental feature")) return;
        return (emit as (warning: unknown, ...args: unknown[]) => void)(warning, ...args);
    }) as typeof process.emitWarning;
}

function isSqliteBusy(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /database is locked|SQLITE_BUSY/i.test(message);
}

/**
 * Cross-process critical section. Node's built-in SQLite reserved lock is
 * held for the whole section, including while this process is stopped, and
 * the kernel drops it if the process dies. Waiters give up at 5s instead of
 * blocking forever or stealing a live holder.
 */
function acquireProcessLock(directory: string): () => void {
    const Ctor = databaseSync();
    if (!Ctor) return () => {};
    const db = new Ctor(join(directory, ".meta.lock.sqlite"));
    try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.exec("BEGIN IMMEDIATE");
    } catch (error) {
        try {
            db.close();
        } catch (closeError) {
            if (!isSqliteBusy(error)) throw closeError;
        }
        if (isSqliteBusy(error)) throw lockTimeout(directory);
        throw error;
    }
    return () => {
        let rollbackError: unknown;
        try {
            db.exec("ROLLBACK");
        } catch (error) {
            rollbackError = error;
        }
        try {
            db.close();
        } catch (error) {
            if (!rollbackError) throw error;
        }
        if (rollbackError) throw rollbackError;
    };
}

function takeToken(lockPath: string, payload: string, deadline: number, id: string): void {
    for (;;) {
        const creating = join(dirname(lockPath), `.meta.lock.${randomBytes(8).toString("hex")}.creating`);
        writeFileSync(creating, payload, { flag: "wx" });
        try {
            linkSync(creating, lockPath);
        } catch (error) {
            const code = errnoOf(error);
            try {
                unlinkSync(creating);
            } catch (cleanup) {
                if (errnoOf(cleanup) !== "ENOENT") throw cleanup;
            }
            if (code !== "EEXIST") throw error;
            removeLockIf(lockPath, (raw, path) => isStaleLock(path, raw));
            if (Date.now() > deadline) throw lockTimeout(id);
            sleepMs(5);
            continue;
        }
        try {
            unlinkSync(creating);
        } catch (error) {
            if (errnoOf(error) !== "ENOENT") throw error;
        }
        return;
    }
}

/**
 * Serialize one run's read-modify-write. The owner token, not the lock's age,
 * decides who may recover or release it. A live pid — even one paused well
 * past two seconds — is not stolen. Release renames the lock aside and deletes
 * it only when the moved bytes are still ours, so a newer owner's lock stays.
 * The lock is per run. Metadata transitions that depend on the current record
 * use a patch so that the read and preconditions are repeated after lock loss.
 */
function withRunMetaLock(id: string, body: (owns: () => boolean) => void): void {
    const directory = runDir(id);
    let releaseProcessLock: () => void;
    try {
        releaseProcessLock = acquireProcessLock(directory);
    } catch (error) {
        if (isSqliteBusy(error) || (error instanceof Error && error.message === `Timed out writing metadata for ${directory}`)) {
            throw lockTimeout(id);
        }
        throw error;
    }
    try {
        const lockPath = join(directory, ".meta.lock");
        const payload = serializeOwner(makeOwner());
        const deadline = Date.now() + META_LOCK_WAIT_MS;
        for (;;) {
            let ownsLock = false;
            try {
                takeToken(lockPath, payload, deadline, id);
                ownsLock = true;
                const owns = (): boolean => {
                    if (!ownsLock) return false;
                    if (!lockPayloadMatches(lockPath, payload)) {
                        ownsLock = false;
                        return false;
                    }
                    return true;
                };
                if (!owns()) continue;
                body(owns);
                return;
            } catch (error) {
                if (error instanceof MetadataLockLost) {
                    ownsLock = false;
                    if (Date.now() > deadline) throw lockTimeout(id);
                    continue;
                }
                throw error;
            } finally {
                if (ownsLock) removeLockIf(lockPath, (raw) => raw === payload);
            }
        }
    } finally {
        releaseProcessLock();
    }
}

function writeMetaFile(meta: RunMeta): void {
    applyFrozenLaunch(meta);
    const target = metaPathFor(meta.id);
    const json = JSON.stringify(meta, null, 2);
    if (process.platform === "win32") {
        writeFileSync(target, json);
        return;
    }
    const temp = join(runDir(meta.id), `.meta.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openSync(temp, "wx");
    try {
        writeFileSync(fd, json);
        fsyncSync(fd);
    } catch (error) {
        try {
            closeSync(fd);
        } catch (closeError) {
            if (errnoOf(closeError) !== "EBADF") throw closeError;
        }
        try {
            unlinkSync(temp);
        } catch (cleanup) {
            if (errnoOf(cleanup) !== "ENOENT") throw cleanup;
        }
        throw error;
    }
    closeSync(fd);
    try {
        renameSync(temp, target);
    } catch (error) {
        try {
            unlinkSync(temp);
        } catch (cleanup) {
            if (errnoOf(cleanup) !== "ENOENT") throw cleanup;
        }
        throw error;
    }
}

let seq = 0;
const metaCache = new Map<string, RunMeta>();
/** Test-only pause/check after the run lock is held and before `meta.json` is replaced. */
let metaWriteBarrier: (() => void) | undefined;

export function setMetaWriteBarrierForTests(barrier: (() => void) | undefined): void {
    metaWriteBarrier = barrier;
}
// Owned snapshots are process-resident. A cheap directory signature catches
// cross-process index changes before any cached IDs are reused.
const indexIdsCache = new Map<string, { ids: Set<string>; signature: string }>();
const initializedIndexes = new Set<string>();
// Keep failed foreground index writes discoverable without a shutdown sweep.
const unindexedChildren = new Map<string, string>();
const metaChangedListeners = new Set<(meta?: RunMeta) => void>();
const registryIo = { fullDirectoryReads: 0, indexDirectoryReads: 0, metadataFileReads: 0, indexRevisionChecks: 0 };

export interface RegistryIoMetrics {
    fullDirectoryReads: number;
    indexDirectoryReads: number;
    metadataFileReads: number;
    indexRevisionChecks: number;
}

export function getRegistryIoMetrics(): RegistryIoMetrics {
    return { ...registryIo };
}

export function resetRegistryIoMetrics(): void {
    registryIo.fullDirectoryReads = 0;
    registryIo.indexDirectoryReads = 0;
    registryIo.metadataFileReads = 0;
    registryIo.indexRevisionChecks = 0;
}
/** Monotonic, readable, collision-free run id: `sa_<base36-time>_<seq>`. */
export function nextRunId(): string {
    seq += 1;
    return `sa_${Date.now().toString(36)}_${seq}`;
}

/** Failure-journal operation for durable archive publication. */
const ARCHIVE_OPERATION = "durable-archive";

/**
 * Journal the outcome of publishing one attempt's compact durable record in the
 * run's existing failures journal (`failures.jsonl`, read by the output and
 * result payloads). `undefined` reports a verified recovery.
 *
 * While publication keeps failing, the volatile run directory still holds the
 * only copy of the recipe, so both sweeps retain it; this incident is what makes
 * that state visible instead of silent. Best-effort: journaling never throws
 * into finalization or a sweep, and an untouched run keeps no journal.
 */
export function observeArchivePublication(id: string, error?: unknown): void {
    try {
        if (!/^[A-Za-z0-9_-]+$/.test(id)) return;
        const path = join(runDir(id), "failures.jsonl");
        const key = failureIdentity(ARCHIVE_OPERATION);
        const open = readFailureState(path).observations[key];
        const at = Date.now();
        if (error === undefined) {
            if (!open || open.status !== "unresolved") return;
            observeFailures(path, [{
                id: `archive-published:${id}:${at}`,
                operation: ARCHIVE_OPERATION,
                kind: "recovered",
                at,
                incidents: [open.id],
                summary: "the compact durable continuation record was published",
            }]);
            return;
        }
        // One open incident per run: repeated sweeps retry the same publication and
        // must not fill the journal with the same failure.
        if (open && open.status === "unresolved") return;
        const detail = error instanceof Error ? error.message : String(error);
        observeFailures(path, [{
            id: `archive-failed:${id}:${at}`,
            operation: ARCHIVE_OPERATION,
            kind: "failure",
            at,
            category: "storage",
            summary: `durable continuation record could not be published (${detail}); this attempt's log and recipe are retained until it is`,
            evidence: `compact record for ${id}`,
        }]);
    } catch { /* the journal is best-effort; retaining the run is the safety net */ }
}

export function writeMeta(meta: RunMeta, options: {
    ifAbsent?: boolean;
    /** Build a field update from current metadata under the existing run lock. */
    patch?: (current: Readonly<RunMeta>) => Partial<RunMeta> | undefined;
} = {}): RunMeta | undefined {
    if (options.patch) {
        const current = readMeta(meta.id);
        if (!current) return;
        // An empty lock directory shadows a reclaimed archive. Only create it
        // for a proposed change, then recheck the patch under the run lock.
        if (!existsSync(runDir(meta.id)) && !options.patch(current)) return;
    }
    mkdirSync(runDir(meta.id), { recursive: true });
    let written = false;
    withRunMetaLock(meta.id, (owns) => {
        if (options.ifAbsent && existsSync(metaPathFor(meta.id))) return;
        if (options.patch) {
            const current = readMeta(meta.id);
            if (!current) return;
            const patch = options.patch(current);
            if (!patch) return;
            meta = { ...current, ...patch, id: meta.id };
        }
        metaWriteBarrier?.();
        if (!owns()) throw new MetadataLockLost();
        writeMetaFile(meta);
        metaCache.set(meta.id, meta);
        indexMeta(meta);
        // Publish the compact durable continuation record in the same critical
        // section, so a completed attempt is never visible only in volatile
        // storage. Best-effort: a durable write failure must not break a launch
        // or finalization (the volatile record still exists). It is journaled
        // instead, and both sweeps retain the run until publication succeeds.
        if (meta.status === "completed") {
            try {
                if (archiveCompletedAttempt(meta)) observeArchivePublication(meta.id);
            } catch (error) {
                observeArchivePublication(meta.id, error);
            }
        }
        owns();
        written = true;
    });
    if (options.patch && !written) return undefined;
    for (const listener of metaChangedListeners) {
        try { listener(meta); } catch { /* best effort */ }
    }
    return written ? meta : undefined;
}

export function onMetaChanged(listener: (meta?: RunMeta) => void): () => void {
    metaChangedListeners.add(listener);
    return () => metaChangedListeners.delete(listener);
}

/** Drop volatile state in the process observing a committed cleanup. */
export function notifyRunRemoved(id: string, meta = metaCache.get(id)): void {
    unindexedChildren.delete(id);
    metaCache.delete(id);
    for (const listener of metaChangedListeners) {
        try { listener(meta); } catch { /* best effort */ }
    }
}

function restoreTaskDeadline(meta: RunMeta): void {
    if (meta.status !== "running" && meta.status !== "orphaned") return;
    meta.timing ??= { graceMs: 0 };
    meta.timing.ceilingAt = taskDeadline(meta.startedAt, meta.timing.ceilingAt);
}

export function readMeta(id: string): RunMeta | undefined {
    try {
        registryIo.metadataFileReads += 1;
        const meta = JSON.parse(readFileSync(metaPathFor(id), "utf-8")) as RunMeta;
        restoreTaskDeadline(meta);
        metaCache.set(id, meta);
        return meta;
    } catch (error) {
        metaCache.delete(id);
        // Only a MISSING volatile record falls back to the durable copy. An
        // unreadable or corrupt `meta.json` stays authoritative and is reported
        // as absent: a possibly stale archive must never replace it.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
        const archived = readArchivedAttempt(id);
        if (archived) metaCache.set(id, archived);
        return archived;
    }
}

/**
 * Delete one run directory and its index entries.
 *
 * Catalog label reservations under `{baseDir()}/labels` are intentionally
 * kept. Age and size sweeps call this and therefore also leave reservations
 * in place, so a purged run does not free its display label for reuse.
 * Deleting the whole registry root is what clears them.
 */
export interface RemoveMetaArtifactsOptions {
    /**
     * Keep the run's owned clone workspace. A conversation whose saved session
     * and recipe are durable still needs the workspace later attempts run in;
     * only its volatile log, metadata, and task scratch are reclaimed.
     */
    keepWorkspace?: boolean;
    errors?: string[];
}

export function removeMetaArtifacts(meta: RunMeta, options: RemoveMetaArtifactsOptions = {}): boolean {
    try {
        // A newer failed/killed attempt's volatile record is about to be the only
        // evidence that the conversation's newest attempt did not complete. Leave
        // a durable marker first, or an older completed archive would become the
        // conversation's visible last word and could be continued as if this
        // attempt had never happened. A marker that cannot be published retains
        // the run (the throw below): the unsafe direction is deleting both.
        // Called under the conversation mutation lock by both retention sweeps.
        if (assignmentRetainsEvidence(meta)) throw new Error("Assignment outcome or uncertain writer still retains this run's evidence.");
        const scratch = meta.taskRuntime && meta.taskScratch && dirname(meta.taskScratch) === realpathSync(tmpdir()) &&
            /^pi-task-scratch-[a-z0-9]{6}$/i.test(basename(meta.taskScratch)) ? meta.taskScratch : undefined;
        // The runtime reads supervision outcomes by run ID after retirement, even without a timing stop or owned workspace.
        if (meta.purpose === "supervision" || meta.timing?.stopReason || meta.recipe?.workspace || scratch) {
            retainResult(meta, logPathFor(meta.id), scratch);
        }
        const workspace = meta.recipe?.workspace;
        if (workspace) reclaimWorkspace(workspace, meta.id);
        recordArchiveStatusTombstone(meta);
        removeRunDirectory(meta.id);
        if (!workspace && !meta.timing?.stopReason && !options.keepWorkspace
            && meta.taskRuntime && /^sa_[a-z0-9]+_[a-z0-9]+$/i.test(meta.id) && meta.cwd === taskWorkspaceDir(meta.id)) {
            rmSync(taskWorkspaceDir(meta.id), { recursive: true, force: true });
        }
        if (scratch) {
            rmSync(scratch, { recursive: true, force: true });
        }
        removeIndexEntry(join(baseDir(), "by-parent", String(meta.spawnPid)), meta.id);
        removeIndexEntry(join(baseDir(), "by-parent-active", String(meta.spawnPid)), meta.id);
        removeIndexEntry(join(baseDir(), "by-origin", originKey(originOf(meta))), meta.id);
        notifyRunRemoved(meta.id, meta);
        return true;
    } catch (error) {
        options.errors?.push(meta.cwd + ": " + String(error));
        return false;
    }
}

/**
 * All runs, newest first: the volatile registry plus durable archived attempts
 * whose raw log/run directory was already reclaimed. The volatile record wins
 * whenever both exist, so a reclaimed log never hides the live one.
 */
export function listMetas(options: { includeArchived?: boolean } = {}): RunMeta[] {
    let ids: string[] = [];
    try {
        registryIo.fullDirectoryReads += 1;
        ids = readdirSync(join(baseDir(), "runs"));
    } catch {
        ids = [];
    }
    const seen = new Set<string>();
    const metas: RunMeta[] = [];
    for (const id of ids) {
        seen.add(id); // A corrupt volatile record must not be hidden by an older archive.
        const meta = readMetaForSweep(id);
        if (!meta) continue;
        metas.push(meta);
    }
    for (const meta of options.includeArchived === false ? [] : listArchivedAttempts()) {
        if (seen.has(meta.id)) continue;
        seen.add(meta.id);
        metas.push(meta);
    }
    return metas.sort((a, b) => b.startedAt - a.startedAt);
}

export interface RunRecordIndex {
    metas: RunMeta[];
    /** Run directories whose metadata is missing, unreadable, or corrupt. */
    unreadable: Array<{ id: string; detail: string }>;
    /**
     * Launch attempts that never produced a supervised run (no metadata, no
     * log). They are not runs, cannot be read or finalized, and are reclaimed
     * by the launch-debris sweep or an explicit `subagent_stop`.
     */
    abandoned: string[];
    /** The runs directory itself could not be read (not "no runs"). */
    indexError?: string;
}

/** Why parsed metadata is not a usable run record, or undefined when it is. */
export function runMetaShapeProblem(meta: unknown, id: string): string | undefined {
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return "not an object";
    const value = meta as Partial<RunMeta>;
    if (value.id !== id) return `id ${JSON.stringify(value.id ?? null)} does not match ${JSON.stringify(id)}`;
    if (typeof value.status !== "string" || !value.status) return "missing status";
    if (typeof value.startedAt !== "number" || !Number.isFinite(value.startedAt)) return "missing startedAt";
    return undefined;
}

/** A run directory a launch created but never turned into a supervised run. */
export interface AbandonedLaunchRecord {
    id: string;
    /** Directory mtime (ms), used as the launch attempt's age. */
    mtimeMs: number;
}

/**
 * Durable claim a launch writes into its run directory before it prepares
 * anything (#623). It states WHO owns the attempt while no metadata exists, so a
 * concurrent purge can tell a live launch from the debris of a dead one.
 *
 * It is a plain file rather than the metadata lock because the claim must cover
 * the whole preparation (workspace, sandbox control dir, session dir, spawn and
 * metadata publication), not only the metadata write. It is removed at the same
 * moment `meta.json` becomes the record of the run, and it is never a second
 * registry: nothing reads it as run evidence.
 */
export interface LaunchAttemptClaim {
    version: 1;
    id: string;
    pid: number;
    /** Start-identity token of the claiming pi; only equality is meaningful. */
    start?: string;
    at: number;
}

function launchAttemptClaimPath(id: string): string {
    return join(runDir(id), ".launch-attempt.json");
}

/** Claim this run directory for a launch in progress. The directory must exist. */
export function recordLaunchAttempt(id: string): void {
    const claim: LaunchAttemptClaim = { version: 1, id, pid: process.pid, at: Date.now() };
    const start = processStartToken(process.pid);
    if (start) claim.start = start;
    writeFileSync(launchAttemptClaimPath(id), JSON.stringify(claim), { mode: 0o600 });
}

/** Drop the claim once `meta.json` is the run's record. Best effort. */
export function clearLaunchAttempt(id: string): void {
    try {
        unlinkSync(launchAttemptClaimPath(id));
    } catch { /* no claim, or the attempt's directory is already gone */ }
}

/**
 * Whether a launch claim is still owned by a live process. Conservative for one
 * direction only: an unreadable, malformed, or token-less claim counts as live,
 * so the attempt's artifacts are preserved. A dead pid, or a pid whose start
 * token no longer matches (recycled), is a dead attempt.
 */
function launchAttemptClaimIsLive(id: string): boolean {
    let raw: string;
    try {
        raw = readFileSync(launchAttemptClaimPath(id), "utf-8");
    } catch (error) {
        return errnoOf(error) !== "ENOENT";
    }
    let parsed: Partial<LaunchAttemptClaim> | undefined;
    try {
        parsed = JSON.parse(raw) as Partial<LaunchAttemptClaim>;
    } catch {
        return true;
    }
    if (!parsed || typeof parsed !== "object") return true;
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return true;
    if (!processExists(pid)) return false;
    const start = parsed.start;
    if (typeof start !== "string" || start.length === 0) return true;
    const current = cachedStartToken(pid);
    // An unavailable token does not prove the pid is dead, so the claim stays live.
    return current === undefined || current === start;
}

/**
 * True when a launch is preparing this run id right now, so its directory must
 * not be treated as debris. Unreadable state counts as in progress.
 */
export function launchAttemptInProgress(id: string): boolean {
    if (!/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id)) return false;
    return launchAttemptClaimIsLive(id);
}

/**
 * Read one run directory as an abandoned launch attempt, or `undefined`.
 *
 * A launch creates the directory, claims it, writes `prompt.md`, and prepares
 * the sandbox `control/` dir before the child starts and `meta.json` is
 * committed. When that preparation throws, or pi dies in that window, only
 * those artifacts remain: no metadata (nothing was committed) and no
 * `output.log` (the log is created at spawn and removed when the spawn itself
 * fails). Such a directory was never a run: it has no owner, no status, no log
 * and no result, and it can never gain any, so it must not be reported as
 * unreadable run evidence forever.
 *
 * The rule is deliberately narrow in the other direction too. A live launch
 * claim means the attempt is still being prepared and is never debris; a
 * directory WITH a log is not debris either, because a child may have started
 * and its output is real evidence; and a directory without the launch artifacts
 * is left to the age sweep rather than guessed at.
 */
export function abandonedLaunchRecord(id: string): AbandonedLaunchRecord | undefined {
    if (!/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id)) return undefined;
    let mtimeMs: number;
    try {
        mtimeMs = statSync(runDir(id)).mtimeMs;
    } catch {
        return undefined;
    }
    // Metadata absence is the claim of debris, so it is re-established as late as
    // possible: the launch shape first, then every piece of run evidence.
    if (!existsSync(promptPathFor(id)) && !existsSync(join(runDir(id), "control"))) return undefined;
    if (launchAttemptClaimIsLive(id)) return undefined;
    try {
        statSync(metaPathFor(id));
        return undefined;
    } catch (error) {
        if (errnoOf(error) !== "ENOENT") return undefined;
    }
    try {
        statSync(logPathFor(id));
        return undefined;
    } catch (error) {
        if (errnoOf(error) !== "ENOENT") return undefined;
    }
    return { id, mtimeMs };
}

export type AbandonedLaunchPurge =
    /** The attempt's artifacts were removed. */
    | "purged"
    /** Not launch debris (a run record, a live launch, or something else entirely). */
    | "not-debris"
    /** It looked like debris, but a writer or an unavailable lock made removal unsafe. */
    | "retained";

/**
 * Reclaim one abandoned launch attempt: its run directory, the per-run session
 * directory a confined launch prepared, and the clone workspace it owned. Only
 * paths named by the attempt's own id are removed (shared sessions and a
 * caller-chosen `sandbox_dir` are never touched), exactly like a failed launch.
 *
 * Classification runs again inside the same per-run lock `writeMeta` publishes
 * under, and the removal happens there, so a launch that commits metadata while
 * the purger waits is preserved instead of deleted. A held or unavailable lock
 * is a live writer, so it is preserved too. This closes the race the earlier
 * shape-only rule lost (#623 review R1): no deletion of a live attempt's
 * metadata or log, and no orphaned child left behind by a purge.
 */
export function purgeAbandonedLaunch(id: string): AbandonedLaunchPurge {
    if (!abandonedLaunchRecord(id)) return "not-debris";
    let outcome: AbandonedLaunchPurge = "retained";
    try {
        withRunMetaLock(id, (owns) => {
            if (!owns()) throw new MetadataLockLost();
            // Re-establish the negative evidence under the publication exclusion.
            if (!abandonedLaunchRecord(id)) {
                outcome = "not-debris";
                return;
            }
            discardFailedLaunch(id, { sessionDir: join(sessionsDir(), id), workspaceDir: taskWorkspaceDir(id) });
            outcome = "purged";
        });
    } catch {
        // A live writer (or an unreadable run directory) is never safe to delete.
        // A directory that disappeared meanwhile is no longer debris.
        return abandonedLaunchRecord(id) ? "retained" : "not-debris";
    }
    if (outcome === "purged") {
        try {
            statSync(runDir(id));
            outcome = "retained";
        } catch (error) {
            if (errnoOf(error) !== "ENOENT") outcome = "retained";
        }
    }
    return outcome;
}

/**
 * Inspect one run's metadata without collapsing "missing" and "corrupt":
 * `missing` only when neither metadata nor the run directory exists.
 */
export function inspectRunMeta(id: string): { kind: "ok"; meta: RunMeta } | { kind: "missing" } | { kind: "unreadable"; detail: string } {
    let raw: string;
    try {
        registryIo.metadataFileReads += 1;
        raw = readFileSync(metaPathFor(id), "utf-8");
    } catch (error) {
        metaCache.delete(id);
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
            try {
                statSync(runDir(id));
                return { kind: "unreadable", detail: "metadata file is missing; the run directory and its evidence are retained" };
            } catch {
                const archived = readArchivedAttempt(id);
                return archived ? { kind: "ok", meta: archived } : { kind: "missing" };
            }
        }
        return { kind: "unreadable", detail: error instanceof Error ? error.message : String(error) };
    }
    let meta: RunMeta;
    try {
        meta = JSON.parse(raw) as RunMeta;
    } catch (error) {
        metaCache.delete(id);
        return { kind: "unreadable", detail: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
    }
    const invalid = runMetaShapeProblem(meta, id);
    if (invalid) {
        metaCache.delete(id);
        return { kind: "unreadable", detail: `invalid metadata: ${invalid}` };
    }
    restoreTaskDeadline(meta);
    metaCache.set(id, meta);
    return { kind: "ok", meta };
}

/** Every run directory, counting unreadable records instead of dropping them. */
export function listRunRecords(): RunRecordIndex {
    let ids: string[] = [];
    try {
        registryIo.fullDirectoryReads += 1;
        ids = readdirSync(join(baseDir(), "runs"));
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") return { metas: [], unreadable: [], abandoned: [], indexError: error instanceof Error ? error.message : String(error) };
    }
    const metas: RunMeta[] = [];
    const unreadable: Array<{ id: string; detail: string }> = [];
    const abandoned: string[] = [];
    for (const id of ids) {
        const cached = metaCache.get(id);
        if (cached && cached.status !== "running" && cached.status !== "orphaned") {
            metas.push(cached);
            continue;
        }
        const inspected = inspectRunMeta(id);
        if (inspected.kind === "ok") metas.push(inspected.meta);
        else if (inspected.kind === "unreadable") {
            if (abandonedLaunchRecord(id)) abandoned.push(id);
            else unreadable.push({ id, detail: inspected.detail });
        }
    }
    const volatileIds = new Set(ids);
    for (const archived of listArchivedAttempts()) {
        if (!volatileIds.has(archived.id)) metas.push(archived);
    }
    metas.sort((a, b) => b.startedAt - a.startedAt);
    return { metas, unreadable, abandoned };
}

export function listMetasForParent(parentPid: number): RunMeta[] {
    const directory = join(baseDir(), "by-parent", String(parentPid));
    ensureIndex(directory, (meta) => meta.spawnPid === parentPid);
    return readIndexedMetas(directory).filter((meta) => meta.spawnPid === parentPid);
}

/** Shutdown must not migrate old registries or mark a partial index complete. */
export function shutdownChildIds(): Set<string> {
    const root = baseDir();
    const ids = new Set(readIndexIds(join(root, "by-parent-active", String(process.pid))));
    for (const [id, directory] of unindexedChildren) {
        if (directory === root) ids.add(id);
    }
    return ids;
}

export function listActiveMetasForParent(parentPid: number): RunMeta[] {
    const directory = join(baseDir(), "by-parent-active", String(parentPid));
    ensureActiveParentIndex(directory, parentPid);
    return readIndexedMetas(directory)
        .filter((meta) => meta.spawnPid === parentPid && isActiveStatus(meta.status));
}

export function listMetasForOrigin(origin: RunCallbackOrigin): RunMeta[] {
    const directory = join(baseDir(), "by-origin", originKey(origin));
    ensureIndex(directory, (meta) => belongsToOrigin(meta, origin));
    return readIndexedMetas(directory).filter((meta) => belongsToOrigin(meta, origin));
}

function readMetaForSweep(id: string): RunMeta | undefined {
    const cached = metaCache.get(id);
    if (cached && cached.status !== "running" && cached.status !== "orphaned") return cached;
    return readMeta(id);
}

function readIndexedMetas(directory: string): RunMeta[] {
    return readIndexIds(directory)
        .map((id) => metaCache.get(id) ?? readMeta(id))
        .filter((meta): meta is RunMeta => meta !== undefined)
        .sort((a, b) => b.startedAt - a.startedAt);
}

function indexMeta(meta: RunMeta): void {
    try {
        const root = baseDir();
        if (meta.spawnPid === process.pid && isActiveStatus(meta.status) && !meta.management) {
            unindexedChildren.set(meta.id, root);
        } else {
            unindexedChildren.delete(meta.id);
        }
        writeIndexEntry(join(root, "by-parent", String(meta.spawnPid)), meta.id);
        const activeDirectory = join(root, "by-parent-active", String(meta.spawnPid));
        if (isActiveStatus(meta.status)) writeIndexEntry(activeDirectory, meta.id);
        else removeIndexEntry(activeDirectory, meta.id);
        unindexedChildren.delete(meta.id);
        writeIndexEntry(join(root, "by-origin", originKey(originOf(meta))), meta.id);
    } catch {
        // Indexes are accelerators; meta.json remains authoritative.
    }
}

function writeIndexEntry(directory: string, id: string): void {
    mkdirSync(directory, { recursive: true });
    const cached = indexIdsCache.get(directory);
    const cacheWasCurrent = cached ? cached.signature === indexDirectorySignature(directory) : false;
    try {
        writeFileSync(join(directory, id), "", { flag: "wx" });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (cached && cacheWasCurrent) {
        cached.ids.add(id);
        cached.signature = indexDirectorySignature(directory);
    } else if (cached) {
        indexIdsCache.delete(directory);
    }
}

function removeIndexEntry(directory: string, id: string): void {
    const cached = indexIdsCache.get(directory);
    const cacheWasCurrent = cached ? cached.signature === indexDirectorySignature(directory) : false;
    try { unlinkSync(join(directory, id)); } catch { /* stale index entries are harmless */ }
    if (cached && cacheWasCurrent) {
        cached.ids.delete(id);
        cached.signature = indexDirectorySignature(directory);
    } else if (cached) {
        indexIdsCache.delete(directory);
    }
}

function readIndexIds(directory: string): string[] {
    const signature = indexDirectorySignature(directory);
    const cached = indexIdsCache.get(directory);
    if (cached && cached.signature === signature) return [...cached.ids];
    try {
        registryIo.indexDirectoryReads += 1;
        const ids = new Set(readdirSync(directory).filter((id) => id !== ".initialized"));
        indexIdsCache.set(directory, { ids, signature: indexDirectorySignature(directory) });
        return [...ids];
    } catch {
        indexIdsCache.delete(directory);
        return [];
    }
}

function isActiveStatus(status: RunStatus): boolean {
    return status === "running" || status === "orphaned";
}

function indexDirectorySignature(directory: string): string {
    registryIo.indexRevisionChecks += 1;
    try {
        const stat = statSync(directory);
        return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch {
        return "missing";
    }
}

function ensureIndex(directory: string, matches: (meta: RunMeta) => boolean): void {
    if (initializedIndexes.has(directory)) return;
    try {
        readFileSync(join(directory, ".initialized"));
        initializedIndexes.add(directory);
        return;
    } catch {
        // Existing registries are backfilled once for each owner.
    }
    indexIdsCache.delete(directory);
    const owned = listMetas().filter(matches);
    mkdirSync(directory, { recursive: true });
    for (const meta of owned) writeIndexEntry(directory, meta.id);
    writeFileSync(join(directory, ".initialized"), "1");
    initializedIndexes.add(directory);
}

function ensureActiveParentIndex(directory: string, parentPid: number): void {
    if (initializedIndexes.has(directory)) return;
    try {
        readFileSync(join(directory, ".initialized"));
        initializedIndexes.add(directory);
        return;
    } catch {
        // Older registries may have live children without an active index.
    }
    indexIdsCache.delete(directory);
    // Durable attempt archives contain only completions. A new parent PID
    // must not backfill its entire historical index just to find live work.
    const parentDirectory = join(baseDir(), "by-parent", String(parentPid));
    const candidates = existsSync(join(parentDirectory, ".initialized"))
        ? readIndexedMetas(parentDirectory)
        : listMetas({ includeArchived: false });
    const active = candidates.filter((meta) => meta.spawnPid === parentPid && isActiveStatus(meta.status));
    mkdirSync(directory, { recursive: true });
    for (const meta of active) writeIndexEntry(directory, meta.id);
    writeFileSync(join(directory, ".initialized"), "1");
    initializedIndexes.add(directory);
}

export function originOf(meta: RunMeta): RunCallbackOrigin {
    return meta.callbackOrigin ?? { cwd: meta.cwd };
}

export function belongsToOrigin(meta: RunMeta, origin: RunCallbackOrigin): boolean {
    const candidate = originOf(meta);
    if (candidate.cwd !== origin.cwd) return false;
    if (candidate.sessionId || origin.sessionId) return candidate.sessionId === origin.sessionId;
    return true;
}

export function originKey(origin: RunCallbackOrigin): string {
    return createHash("sha256")
        .update(origin.cwd)
        .update("\0")
        .update(origin.sessionId ?? "")
        .digest("hex")
        .slice(0, 24);
}

/**
 * Reconcile the recorded status with reality for display. A run marked
 * "running" whose PID is no longer alive exited without our handler firing
 * (foreground pi was closed / restarted) — surface that as "exited".
 */
export function effectiveStatus(meta: RunMeta): RunStatus | "exited" {
    if (meta.status !== "running") return meta.status;
    if (processExists(meta.pid)) return "running";
    return "exited";
}

/**
 * True when a status can yield a FINAL result: everything except `running`
 * and the non-terminal `orphaned`. `lost` is terminal (best-available
 * artifacts, never a completion); `exited` keeps its historic resultable
 * treatment. Used by subagent_result's gate.
 */
export function isFinalResultStatus(status: RunStatus | "exited"): boolean {
    return status !== "running" && status !== "orphaned";
}

/** True when this meta was spawned by the given parent pi PID (default: this process). */
export function ownedByThisParent(
    meta: Pick<RunMeta, "spawnPid">,
    parentPid: number = process.pid,
): boolean {
    return meta.spawnPid === parentPid;
}

/** True when the run has been dismissed from the human navigator. */
export function isDismissed(meta: Pick<RunMeta, "dismissedAt">): boolean {
    return typeof meta.dismissedAt === "number";
}

/**
 * Mark a run dismissed from the navigator, durably. Idempotent: the first
 * dismissal timestamp wins. Returns the updated meta, or undefined for an
 * unknown id. Only the timestamp changes — all other metadata is preserved.
 */
export function dismissRun(id: string, at: number = Date.now()): RunMeta | undefined {
    const meta = readMeta(id);
    if (!meta) return undefined;
    return writeMeta(meta, {
        patch: current => current.dismissedAt === undefined ? { dismissedAt: at } : undefined,
    }) ?? readMeta(id);
}

/**
 * Visible navigator runs: current-parent runs that are not dismissed. This is
 * the single visibility calculation shared by the navigator list and the
 * footer count, so they can never drift apart. `subagent_list` does NOT use
 * this — the model-facing list keeps showing dismissed runs.
 */
export function navigatorVisibleRuns(
    metas: RunMeta[],
    parentPid: number = process.pid,
): RunMeta[] {
    return metas.filter((m) => ownedByThisParent(m, parentPid) && !isDismissed(m));
}

/** Footer-count seam: how many runs the navigator affordance advertises. */
export function navigatorVisibleCount(
    metas: RunMeta[],
    parentPid: number = process.pid,
): number {
    return navigatorVisibleRuns(metas, parentPid).length;
}
