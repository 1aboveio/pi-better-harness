import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { subagentListTool, subagentOutputTool, subagentResultTool, text } from "./tools.ts";
import type { SubagentListQuery } from "./output-payload.ts";
import { projectAssignment } from "./assignment-projection.mjs";
import { discoveryWorkspace, isWithinWorkspace } from "./workspace-scope.ts";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { verifyParkCheckpoint } from "./park-checkpoint.ts";
import { intersectContinuationPermissions } from "./continuation-authority.ts";
import extension from "./index.ts";
import { bindRuntimeOutcomeStore } from "./assignment-outcomes.ts";
import { catalogSnapshotFromWire } from "./catalog-store.ts";
import { openLaunchJournal, launchDigest } from "./managed-launch-journal.mjs";
import { baseDir, nextRunId, processStartToken, listMetas, notifyRunRemoved, writeMeta, listActiveMetasForParent, effectiveStatus, readMeta, readParkRecord, runDir, updateParkRecord, isRunStorageBusy, type RunMeta } from "./registry.ts";
import { recoverLaunchMetadata } from "./managed-launch-recovery.ts";
import { assertSubagentHandoff } from "./managed-launch-ownership.ts";
import { createLaunchRate, createOwnerCapacityGates } from "./capacity.mjs";
import { readConversationLease, releaseUnspawnedConversationLease } from "./continuation.ts";
import { Worker } from "node:worker_threads";
import { processExists } from "./spawn.ts";
import type { ManagedLaunchPort } from "./managed-launch-port.ts";
import { CATALOG_MODEL_GRANT_VERSION, LAUNCH_GRANT_MAX_BYTES, newCatalogLaunch, parseQualifiedModel, readForegroundModels, withForegroundModels } from "./foreground-model-view.ts";
import type { SharedSubagentLaunchJournal, SharedSubagentOwner } from "./shared-operation-coordinator/src/shared-subagent-launch.ts";
import type { LaunchAttempt } from "./shared-operation-coordinator/src/subagent-launch.ts";
import { SUBAGENT_DELEGATION_LIMITS, type SubagentDelegation } from "./shared-operation-coordinator/src/subagent-delegation.ts";
import { sameSharedSubagentWriter, sharedSubagentOwnerKey } from "./shared-operation-coordinator/src/shared-subagent-launch.ts";
import { loadLaunchSnapshot } from "./catalog-runtime.ts";
import type { SupervisorEvidenceScope } from "./supervisor-evidence.ts";
import { stopRun } from "./stop.ts";
import { sharedProcessStartToken } from "./process-identity.mjs";
import { resolveSharedSdkMain } from "./shared-sdk-main.ts";
import { loadRunRecord } from "./output-payload.ts";
import { parseRun, readRunTranscript } from "./parse.ts";
import { readBoundedTail } from "./shared-log-utils.ts";
import { readSupervisionDecision } from "./supervision-decision.mjs";
import { loadConfig, normalizeConcurrencyCap } from "./config.ts";

type SharedLaunch = { journal: SharedSubagentLaunchJournal; owner: SharedSubagentOwner; path: string; agentDir?: string;
    verify(): void; generationLease?: number; sdkMain?: string; ordinary?: boolean;
    wakeRecipient?(scope?: { workspace: string; sessionId: string }): void };

export type SupervisionRequest = {
    subject: { workspace: string; sessionId: string; branchId: string };
    requestId: string;
};

const supervisionConsumer = "investigative-supervisor";
const supervisionBudget = { modelRounds: 8, toolCalls: 16 } as const;

function supervisionOwner({ subject }: SupervisionRequest) {
    return JSON.stringify(["supervision", subject.workspace, subject.sessionId, subject.branchId]);
}

// Revocation only: the journal remains the authority. A new same-process
// manager revokes a previous worker before advancing the journal epoch.
const failureFoldRevocations = new Map<string, Int32Array>();

/** One fixed SDK adapter per runtime, not a client-selected module or transcript writer. */
export class ManagedSubagentHost {
    private foldRevocation = new Int32Array(new SharedArrayBuffer(4));
    private failureWorker?: Worker;
    private failureWorkerExit?: Promise<number>;
    private failureResponse?: { resolve(): void; reject(error: Error): void; progress(): void };
    private current: any;
    private api!: ExtensionAPI;
    private session: any;
    private initializing?: Promise<void>;
    private supervisionModels?: Promise<ModelRuntime>;
    private tail: Promise<unknown> = Promise.resolve();
    private journal: ReturnType<typeof openLaunchJournal>["journal"];
    private closeJournal: () => void;
    private epoch: number;
    private pending = 0;
    private launchRate = createLaunchRate();
    private managedRequests = new Map<string, number>();
    private registryCleanup?: Promise<void>;
    private requestSequence = 0;
    private requestRecords = new Map<number, any>();
    private foldRecord?: { kind: string; ids: readonly string[]; lastProgressAt: number; nextDeadline: number; recovery: string };
    private acceptedRequestLive = false;
    private nextContinuationAt = 0;
    private continuationQueued = false;
    private continuationWindow = { started: 0, checked: 0 };
    private continuationFailures = new Map<string, { failures: number; retryAt: number; reason: string }>();
    private workerHost?: { start(ctx?: unknown): void; close(): void; advancingWaits?(): any[]; service: { continuationReady: boolean } };
    private path: string;
    private sharedSdkMain?: string;
    private sharedExits = new Set<string>();
    private sharedClosed = false;
    private known = new Map<string, any>();
    private delegationWriters = new Map<number, RunMeta>();
    private activeDelegations = new Map<string, Set<RunMeta>>();
    private healthClose?: () => void;
    private healthChanged?: (id: string) => void;
    private lifecycleMetrics = { passes: 0, entities: 0, deadlineLatenessMs: 0 };
    private healthDue = new Map<string, number>();
    private writerProofs = new Map<string, { verified: boolean; checkedAt: number; unknownSince: number }>();
    lifecycleReasons() {
        const now = Date.now();
        const writers = [...this.known.values()].filter(meta => ["running", "orphaned"].includes(meta.status)).flatMap(meta => {
            const proof = this.writerProofs.get(meta.id);
            if (!proof || !proof.verified && now >= proof.unknownSince + this.verificationMs) return [];
            return [{
            kind: proof.verified ? "worker" : "verification", id: meta.id, owner: meta.callbackOrigin, writer: { pid: meta.pid, start: meta.pidStartTime },
            management: meta.management, lastProgressAt: meta.timing?.lastProgressAt ?? meta.startedAt,
            nextDeadline: proof.verified ? this.healthDue.get(meta.id) ?? null : proof.unknownSince + this.verificationMs,
            recovery: proof.verified ? "current-managed-writer-supervision" : "writer-unverified-no-takeover",
        }]; });
        return [...this.requestRecords.values(), ...(this.foldRecord ? [{ ...this.foldRecord }] : []),
            ...(this.acceptedRequestLive ? this.journal.lifecycleReasons(this.current.ownerKey, this.current.key) : []).map(reason => ({ ...reason,
            management: { ...reason.management, instance: this.instance }, writerFence: 'current-managed-launch-epoch' })),
            ...writers, ...(this.workerHost?.advancingWaits?.() ?? [])];
    }
    private observeHealth(reconcile: (ids: readonly string[]) => void) {
        this.healthClose?.();
        let closed = false, scheduled = false, controlRetry = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const watchers: FSWatcher[] = [], dirty = new Set(this.known.keys()), signatures = new Map<string, string>();
        const retryAt = new Map<string, number>();
        const signature = (meta: RunMeta) => {
            let log = "missing";
            try { const info = statSync(meta.logPath, { bigint: true }); log = `${info.ino}:${info.size}:${info.mtimeNs}`; } catch { /* No log yet. */ }
            return JSON.stringify(meta) + log;
        };
        const schedule = () => {
            if (closed || scheduled || controlRetry) return;
            scheduled = true;
            setImmediate(() => { scheduled = false; if (!closed) pass(); });
        };
        const hint = (id: string) => {
            if (closed || dirty.has(id) || retryAt.has(id)) return;
            dirty.add(id);
            schedule();
        };
        this.healthChanged = hint;
        const pass = () => {
            const now = Date.now();
            if (timer) clearTimeout(timer);
            for (const [id, due] of this.healthDue) if (due <= now && !retryAt.has(id)) dirty.add(id);
            for (const [id, due] of retryAt) if (due <= now) dirty.add(id);
            const batch = [...dirty].slice(0, 32);
            if (batch.length) {
                const release = this.enterControl?.();
                if (this.enterControl && !release) {
                    controlRetry = true;
                    timer = setTimeout(() => { controlRetry = false; schedule(); }, 1000);
                    timer.unref();
                    return;
                }
                const ids: string[] = [];
                try {
                    for (const id of batch) {
                        dirty.delete(id);
                        const retry = retryAt.delete(id);
                        const meta = readMeta(id);
                        if (meta?.management?.root !== this.root || meta.management.instance !== this.instance || meta.management.epoch !== this.epoch) {
                            this.known.delete(id);
                            this.writerProofs.delete(id);
                            this.healthDue.delete(id);
                            signatures.delete(id);
                            continue;
                        }
                        if (!retry && (this.healthDue.get(id) ?? Infinity) > now && signatures.get(id) === signature(meta)) continue;
                        if (!this.writerProofs.has(id)) this.writerProofs.set(id, { verified: false, checkedAt: now, unknownSince: now });
                        this.known.set(id, meta);
                        ids.push(id);
                    }
                    if (ids.length) {
                        this.lifecycleMetrics.passes++;
                        this.lifecycleMetrics.entities += ids.length;
                        for (const id of ids) {
                            this.lifecycleMetrics.deadlineLatenessMs = Math.max(this.lifecycleMetrics.deadlineLatenessMs, now - (this.healthDue.get(id) ?? now));
                        }
                        reconcile(ids);
                    }
                } catch (error) {
                    if (!isRunStorageBusy(error)) throw error;
                    for (const id of ids) retryAt.set(id, Date.now() + 1000);
                    ids.length = 0;
                } finally { release?.(); }
                for (const id of ids) {
                    const meta = readMeta(id);
                    if (meta) this.known.set(id, meta); else this.known.delete(id);
                    if (meta) signatures.set(id, signature(meta));
                    this.healthDue.delete(id);
                    if (!meta || !["running", "orphaned"].includes(meta.status)) {
                        this.writerProofs.delete(id);
                        if (meta?.completionCallbackPendingAt && !meta.completionCallbackSentAt && !meta.completionCallbackSuppressedAt) this.healthDue.set(id, now + 15000);
                        else { this.known.delete(id); signatures.delete(id); }
                        continue;
                    }
                    const verified = Boolean(meta.pidStartTime && processStartToken(meta.pid) === meta.pidStartTime && processExists(meta.pid));
                    const prior = this.writerProofs.get(id);
                    this.writerProofs.set(id, { verified, checkedAt: now, unknownSince: verified ? now : prior?.unknownSince ?? now });
                    const timing = meta.timing;
                    const deadlines = [now + 15000, timing?.ceilingAt,
                        !timing?.deadlineWakeSentAt ? timing?.deadlineAt : undefined,
                        timing?.steerDeliveredAt ? timing.steerDeliveredAt + timing.graceMs : undefined]
                        .filter((value): value is number => typeof value === "number" && value > now);
                    this.healthDue.set(id, Math.min(...deadlines));
                }
            }
            if (dirty.size) schedule();
            let next = Infinity;
            for (const [id, due] of this.healthDue) if (!retryAt.has(id)) next = Math.min(next, due);
            for (const due of retryAt.values()) next = Math.min(next, due);
            if (next < Infinity) {
                timer = setTimeout(schedule, Math.max(1, next - Date.now())); timer.unref();
            }
        };
        try {
            mkdirSync(join(baseDir(), "runs"), { recursive: true });
            const watcher = watch(join(baseDir(), "runs"), { recursive: true }, (_event, file) => {
                const id = file && String(file).split(/[/\\]/)[0];
                if (id && /^[A-Za-z0-9_-]+$/.test(id)) hint(id);
            });
            watcher.on("error", () => watcher.close()); watchers.push(watcher);
        } catch { /* Known active writers still have independent liveness deadlines. */ }
        schedule();
        return this.healthClose = () => {
            closed = true; if (timer) clearTimeout(timer); watchers.forEach(watcher => watcher.close());
            this.healthChanged = undefined; this.healthDue.clear();
        };
    }
    private capacityFor = createOwnerCapacityGates(({ pid, start }: { pid: number; start: string }) =>
        listActiveMetasForParent(pid).filter(meta => meta.spawnPidStartTime === start && effectiveStatus(meta) === "running").length
        + this.journal.unresolvedAttempts().filter((attempt: any) => attempt.capacityOwner?.pid === pid && attempt.capacityOwner?.start === start && !readMeta(attempt.id)).length);

    private managedCapacityAvailable(count: number, supervisor: boolean) {
        // Ordinary-only operation keeps the original per-parent capacity domain.
        // During mixed work share the configured daemon cap across foreground owners.
        if (!supervisor && ![...this.known.values()].some(meta => meta.purpose === "supervision")) return true;
        let running = 0, supervision = 0;
        for (const { id } of this.known.values()) {
            const meta = readMeta(id);
            if (!meta || effectiveStatus(meta) !== "running") continue;
            running++;
            if (meta.purpose === "supervision") supervision++;
        }
        const unpublished = this.journal.unresolvedAttempts().filter(attempt => !readMeta(attempt.id));
        running += unpublished.length;
        supervision += unpublished.filter(attempt => (attempt.recoveryMeta as RunMeta | undefined)?.purpose === "supervision").length;
        const cap = normalizeConcurrencyCap(loadConfig().maxConcurrent);
        return running + count <= cap && (!supervisor || supervision + count <= Math.max(1, cap - 1));
    }
    private addDelegationWriter(meta: RunMeta) {
        if (!meta.recipe?.allowNested && !meta.delegation) return;
        const root = meta.delegation?.root ?? meta.rootRunId ?? meta.id;
        const writers = this.activeDelegations.get(root) ?? new Set<RunMeta>();
        writers.add(meta);
        this.activeDelegations.set(root, writers);
        this.delegationWriters.set(meta.pid, meta);
    }
    private removeDelegationWriter(meta: RunMeta) {
        if (this.delegationWriters.get(meta.pid) === meta) this.delegationWriters.delete(meta.pid);
        const root = meta.delegation?.root ?? meta.rootRunId ?? meta.id;
        const writers = this.activeDelegations.get(root);
        writers?.delete(meta);
        if (!writers?.size) this.activeDelegations.delete(root);
    }
    private delegationCapacity(root: string) {
        const writers = this.activeDelegations.get(root);
        if (!writers) return SUBAGENT_DELEGATION_LIMITS.active;
        for (const meta of writers) {
            // A verified different identity or a missing PID proves this exact
            // writer went away. An inaccessible start identity alone does not.
            try { process.kill(meta.pid, 0); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ESRCH") this.removeDelegationWriter(meta);
                continue;
            }
            const start = processStartToken(meta.pid);
            if (start && meta.pidStartTime && start !== meta.pidStartTime) this.removeDelegationWriter(meta);
        }
        return SUBAGENT_DELEGATION_LIMITS.active - writers.size;
    }
    get cleaningRegistry() { return this.registryCleanup !== undefined; }
    get busy() { return this.pending > 0 || Boolean(this.failureResponse || this.failureWorkerExit) || this.cleaningRegistry; }
    status() {
        return { owner: "server", instanceId: this.instance, runtimeEpoch: this.epoch,
            ...(this.shared && { admission: this.shared.journal.admissionStatus() }),
            lifecycle: { ...this.lifecycleMetrics, activeDeadlines: this.healthDue.size },
            inFlight: this.pending, failureFold: { worker: Boolean(this.failureWorker), inFlight: Boolean(this.failureResponse) }, continuationReady: this.workerHost?.service.continuationReady ?? false, continuationUnavailable: [...this.continuationFailures].map(([key, value]) => ({ key, ...value })), unresolvedAttempts: this.journal.unresolvedAttempts().filter((attempt: any) => !readMeta(attempt.id)).length };
    }
    constructor(private root: string, private instance: string, private catalog: any, sharedStore?: unknown, private createWorkerHost?: (pi: ExtensionAPI) => NonNullable<ManagedSubagentHost["workerHost"]>, private readPermissions?: () => unknown, private verificationMs = 30000, private enterControl?: () => (() => void) | undefined, private shared?: SharedLaunch) {
        this.current = { pid: process.pid, start: processStartToken(process.pid), owner: { workspace: root, sessionId: "runtime-recovery" } };
        this.path = shared?.path ?? join(root, "operation-coordinator.sqlite");
        if (shared) {
            // The foreground SDK can live outside the retained extension tree.
            this.sharedSdkMain = shared.sdkMain ?? resolveSharedSdkMain();
            const { journal, owner } = shared;
            this.epoch = 1;
            this.journal = {
                accept: (session: string, key: string, digest: string, _epoch: number, ancestry?: string[]) => journal.accept(session, key, digest, owner, ancestry),
                read: journal.read.bind(journal),
                prepare: (session: string, key: string, _epoch: number, input: Parameters<typeof journal.prepare>[3]) => journal.prepare(session, key, owner, input),
                spawned: (session: string, key: string, _epoch: number, id: string, pid: number) => journal.spawned(session, key, owner, id, pid, sharedProcessStartToken(pid)),
                finish: (session: string, key: string, _epoch: number, result: unknown) => journal.finish(session, key, owner, result),
                attempt: (id: string) => journal.lookup(id)?.attempt,
                chargeDelegation: (_epoch: number, delegation: SubagentDelegation, id: string, continuation: boolean) =>
                    journal.chargeDelegation(this.current.ownerKey, this.current.key, owner, delegation, id, continuation),
                remainingDelegationStarts: () => { throw new Error("Nested delegation is unavailable on the shared host"); },
                unresolvedAttempts: () => [], lifecycleReasons: () => [], current: () => shared.verify(),
            };
            this.closeJournal = bindRuntimeOutcomeStore(root, sharedStore as Parameters<typeof bindRuntimeOutcomeStore>[1]);
            return;
        }
        const active = listMetas({ includeArchived: false });
        assertSubagentHandoff(active, root);
        const opened = openLaunchJournal(this.path, sharedStore, instance);
        this.journal = opened.journal;
        const unbind = sharedStore ? bindRuntimeOutcomeStore(root, sharedStore as Parameters<typeof bindRuntimeOutcomeStore>[1]) : () => {};
        this.closeJournal = () => { try { unbind(); } finally { opened.close(); } };
        try {
            // The daemon holds the registered transport's owner claim. Hold the
            // journal write lock during inspection so bootstrap cannot publish a
            // writer between the evidence check and the epoch change.
            const { epoch, verified } = this.journal.recoverEpoch(instance, (previous, nextEpoch, intents) => {
                const owns = (meta: Readonly<RunMeta>) => meta.management?.root === root
                    && meta.management.instance === previous?.instance && meta.management.epoch === previous?.epoch;
                const adopt = active.filter(meta => meta.management?.root === root && ["running", "orphaned"].includes(meta.status));
                for (const meta of adopt) {
                    const attempt = this.journal.attempt(meta.id);
                    if (!owns(meta) || !attempt || attempt.sessionId !== meta.sessionId) {
                        throw new Error(`launch-recovery-owner-unverified: ${meta.id}`);
                    }
                    if (!processExists(meta.pid) || processStartToken(meta.pid) !== meta.pidStartTime) continue;
                    const lease = readConversationLease(meta.sessionId);
                    if (!lease || lease.token !== attempt.lease || lease.attemptId !== meta.id) {
                        throw new Error(`writer-authority-unknown: ${meta.id}`);
                    }
                }
                const missing: RunMeta[] = [];
                const recovered = new Map<string, RunMeta>();
                for (const intent of intents) {
                    if (!previous || intent.epoch !== previous.epoch) throw new Error("launch-recovery-owner-unverified: intent epoch differs from prior management");
                    for (const attempt of JSON.parse(intent.attempts)) {
                        const frozen = attempt.recoveryMeta as RunMeta | undefined;
                        if (!/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(attempt.id) || recovered.has(attempt.id)
                            || !frozen || !owns(frozen) || frozen.id !== attempt.id || frozen.sessionId !== attempt.sessionId || frozen.status !== "running") {
                            throw new Error(`launch-recovery-owner-unverified: ${attempt.id}`);
                        }
                        const meta = readMeta(attempt.id);
                        if (meta) {
                            if (!owns(meta) || meta.id !== attempt.id || meta.sessionId !== attempt.sessionId) {
                                throw new Error(`launch-recovery-owner-unverified: ${attempt.id}`);
                            }
                            recovered.set(attempt.id, meta);
                        } else {
                            if (lstatSync(join(runDir(attempt.id), "meta.json"), { throwIfNoEntry: false })) {
                                throw new Error(`launch-recovery-owner-unverified: unreadable metadata for ${attempt.id}`);
                            }
                            const metadata = recoverLaunchMetadata(attempt, { root, instance, epoch: nextEpoch }, {
                                pidExists: processExists, startToken: processStartToken, lease: readConversationLease,
                            });
                            recovered.set(attempt.id, metadata);
                            missing.push(metadata);
                        }
                    }
                }
                return { previous, intents, adopt, missing, owns, recovered };
            });
            this.epoch = epoch;
            const priorFold = failureFoldRevocations.get(root);
            if (priorFold) Atomics.store(priorFold, 0, 1);
            failureFoldRevocations.set(root, this.foldRevocation);
            // An unpublished reservation cannot have dispatched task code. Release
            // only a proven-dead manager's claim before SDK reconciliation sees it.
            for (const claim of (sharedStore as any)?.listResumeClaims() ?? []) {
                if (!["claimed", "published"].includes(claim.state) || !verified.previous
                    || claim.lease?.ownerId !== `managed-subagents:${verified.previous.instance}`) continue;
                const pid = claim.lease.pid;
                if (!pid) continue;
                if (processExists(pid) && (!claim.lease.processStartToken || Buffer.from(processStartToken(pid) ?? "").toString("base64url") === claim.lease.processStartToken || !processStartToken(pid))) continue;
                if (claim.state === "published") {
                    // This fixed adapter journals before spawning. Its exact old
                    // manager is dead and its epoch fenced; absence of a journal
                    // intent proves this publication never dispatched a child.
                    if (!claim.attemptId || this.journal.attempt(claim.attemptId) || readMeta(claim.attemptId)) continue;
                    const wait = (sharedStore as any).getWait({ waitId: claim.waitId, generation: claim.generation });
                    const prior = wait?.park?.attemptId ? readMeta(wait.park.attemptId) : undefined;
                    const park = prior ? readParkRecord(prior.id) : undefined;
                    if (!prior || !verified.owns(prior) || !park?.checkpoint) continue;
                    if (readConversationLease(prior.sessionId) && (!claim.lease.processStartToken || !releaseUnspawnedConversationLease({
                        sessionId: prior.sessionId, attemptId: claim.attemptId, managerPid: pid, managerStart: claim.lease.processStartToken,
                        canProveUnspawned: () => { this.journal.current(this.epoch); return !this.journal.attempt(claim.attemptId) && !readMeta(claim.attemptId); },
                    }))) continue;
                    verifyParkCheckpoint({ ...park.checkpoint, version: 1, waitId: claim.waitId, generation: claim.generation });
                    const result = (sharedStore as any).repairFailedResume({ waitId: claim.waitId, generation: claim.generation,
                        claimId: claim.claimId, claimToken: claim.claimToken, attemptId: claim.attemptId, launchToken: claim.launchToken,
                        proof: { writerPidGone: true, writerLeaseReleased: true }, checkpointId: wait.park.checkpointId,
                        expectedCancelEpoch: wait.cancelEpoch, reason: "Exact managed publication never reached pre-spawn journal" });
                    updateParkRecord(prior.id, { phase: result.phase, resumeExitReconciledClaimId: claim.claimId });
                    continue;
                }
                (sharedStore as any).releaseResumeClaim({ waitId: claim.waitId, generation: claim.generation,
                    claimId: claim.claimId, claimToken: claim.claimToken, outcome: "ready",
                    reason: "Recovered unpublished reservation after exact manager exit" });
            }
            for (const meta of verified.missing) {
                if (!writeMeta(meta, { ifAbsent: true })) throw new Error(`launch-recovery-metadata-changed: ${meta.id}`);
            }
            for (const intent of verified.intents) {
                this.journal.finishRecovery(intent.owner, intent.request_key, this.epoch, this.recoveredResult(intent, id => verified.recovered.get(id)));
            }
            for (const meta of verified.adopt) {
                writeMeta(meta, { patch: current => verified.owns(current) && current.sessionId === meta.sessionId
                    && ["running", "orphaned"].includes(current.status) ? {
                        management: { root, instance, epoch: this.epoch },
                        supervisionInterruptedAt: current.supervisionInterruptedAt ?? Date.now(), supervisionInterruptedReason: "runtime-recovery",
                    } : undefined });
            }
        } catch (error) {
            Atomics.store(this.foldRevocation, 0, 1);
            if (failureFoldRevocations.get(root) === this.foldRevocation) failureFoldRevocations.delete(root);
            this.closeJournal(); throw error;
        }
    }
    async recover() {
        if (this.shared) return;
        for (const meta of listMetas({ includeArchived: false })) if (meta.management?.root === this.root) {
            this.known.set(meta.id, meta);
            this.writerProofs.set(meta.id, { verified: false, checkedAt: Date.now(), unknownSince: Date.now() });
            if (["running", "orphaned"].includes(meta.status) && meta.pid > 0) this.addDelegationWriter(meta);
        }
        if (listMetas({ includeArchived: false }).some(meta => meta.management?.root === this.root)) await this.initialize();
    }
    private grant(authority: any) {
        if (!authority || !/^[a-f0-9-]{36}$/.test(authority.id) || !/^[a-f0-9]{64}$/.test(authority.secret)) throw new Error("launch-authority-refused");
        const directory = join(this.root, "subagent-launch-admission"), path = join(directory, `${authority.id}.json`);
        const dir = lstatSync(directory), stat = lstatSync(path);
        if (!dir.isDirectory() || !isPrivateRuntimePath(directory, dir)
            || !stat.isFile() || !isPrivateRuntimePath(path, stat)) throw new Error("launch-authority-refused");
        if (stat.size > LAUNCH_GRANT_MAX_BYTES) throw new Error("The subagent launch grant exceeds the 1 MiB limit. Reduce the launch input or foreground model catalog and try again. No child was started.");
        const record = JSON.parse(readFileSync(path, "utf8"));
        const digest = createHash("sha256").update(authority.secret).digest("hex");
        if (record.instanceId !== this.instance || record.id !== authority.id || typeof record.secretHash !== "string"
            || record.secretHash.length !== digest.length || !timingSafeEqual(Buffer.from(record.secretHash), Buffer.from(digest))
            || !record.owner?.sessionId
            || !Number.isSafeInteger(record.pid)
            || !["subagent_spawn", "subagent_spawn_batch", ...(this.shared ? ["subagent_list", "subagent_result", "subagent_stop"] : []),
                ...(this.shared?.ordinary ? ["subagent_output"] : [])].includes(record.tool)
            || typeof record.key !== "string" || !record.key) throw new Error("launch-authority-refused");
        if (record.version !== 1 && record.version !== CATALOG_MODEL_GRANT_VERSION) {
            throw new Error("Unsupported subagent launch grant version. Update or restart the foreground Pi and runtime together. No child was started.");
        }
        if (this.shared && (record.pid !== process.pid || typeof record.owner.branchId !== "string" || !record.owner.branchId
            || !Array.isArray(record.branchIds) || !record.branchIds.includes(record.owner.branchId)))
            throw new Error("permission-unavailable: exact Subagent branch and foreground identity required");
        if (record.ordinary && !this.shared?.ordinary) throw new Error("unsupported-capability: ordinary shared Subagent tools unavailable");
        if (record.owner.workspace !== realpathSync(record.owner.workspace)) throw new Error("launch-authority-refused: noncanonical workspace");
        if (!record.start) throw new Error("launch-authority-refused: host process start identity unavailable");
        const start = processStartToken(record.pid);
        if (!start) throw new Error("launch-authority-refused: server cannot verify host process start identity");
        if (start !== record.start) throw new Error("launch-authority-refused: host process identity changed");
        process.kill(record.pid, 0);
        return record;
    }
    private scheduleRegistryCleanup: ManagedLaunchPort["scheduleRegistryCleanup"] = (config, onRemoved) => {
        if (this.shared || this.registryCleanup) return;
        this.registryCleanup = new Promise<void>((resolve, reject) => {
            const worker = new Worker(new URL("./registry-cleanup-worker.mjs", import.meta.url), {
                workerData: { root: this.root, config },
                execArgv: import.meta.url.endsWith(".domain.mjs") ? [] : ["--import", import.meta.resolve("tsx")],
            });
            worker.on("message", (id: string) => {
                notifyRunRemoved(id);
                onRemoved(id);
            });
            worker.once("error", reject);
            worker.once("exit", code => {
                if (code === 0) resolve();
                else reject(new Error(`Registry cleanup worker exited with code ${code}`));
            });
        }).catch(error => console.error("[pi-better-subagents] Registry cleanup failed:", error))
            .finally(() => { this.registryCleanup = undefined; });
    };

    private initialize() {
        return this.initializing ??= (async () => {
            const host = this;
            const port: ManagedLaunchPort = {
                shared: Boolean(host.shared),
                get supervisorScope() { return host.current.supervisorScope; },
                get supervisorBudget() { return host.current.supervisorBudget; },
                ...(host.shared && { authorizeConversation(meta: RunMeta) {
                    const row = host.authorizedAttempt(host.current, meta.id);
                    if (row.attempt.sessionId !== meta.sessionId || row.writer.instance !== meta.management?.instance
                        || row.outcome !== meta.status || row.attempt.sdkMain !== host.sharedSdkMain
                        || host.shared!.journal.hasUnresolvedConversationAttempt(meta.sessionId)) {
                        throw new Error("Cannot continue: shared Subagent terminal receipt or compatible SDK unavailable.");
                    }
                } }),
                scheduleRegistryCleanup: this.scheduleRegistryCleanup,
                observeHealth: reconcile => host.observeHealth(reconcile),
                activeProviders: () => host.current.activeProviders ?? {},
                backgroundTools: () => host.current.background?.available === true ? host.current.background.tools : [],
                get owner() { return { pid: host.current.pid, start: host.current.start }; },
                get identity() { return { root: host.root, instance: host.instance, epoch: host.epoch }; },
                continuationContext: () => host.executionContext(host.current),
                dispatchContinuation: (park, run) => host.dispatchContinuation(park, run),
                supervised: () => [...host.known.values()].filter(meta => port.owns(meta)),
                owns: meta => meta.management?.root === host.root && meta.management?.instance === host.instance && meta.management?.epoch === host.epoch,
                assertCurrent: () => host.journal.current(host.epoch),
                capacity: () => {
                    const gate = host.capacityFor(host.current);
                    const shared = host.shared;
                    if (!shared) {
                        const supervisor = Boolean(host.current.supervisorScope);
                        const parent = host.current.delegatingWorker as SubagentDelegation | undefined;
                        let refusal: string | undefined;
                        return {
                            get pending() { return gate.pending; },
                            get refusal() { return refusal; },
                            tryReserve(count, cap) {
                                refusal = undefined;
                                const needed = gate.pending + count;
                                if (parent && needed > host.delegationCapacity(parent.root)) {
                                    refusal = "Subagent tree concurrent capacity reached. Retry after a worker exits.";
                                } else if (parent && needed > host.journal.remainingDelegationStarts(parent.root)) {
                                    refusal = `Subagent delegation total start limit (${SUBAGENT_DELEGATION_LIMITS.starts}) reached.`;
                                }
                                if (refusal || !host.managedCapacityAvailable(needed, supervisor) || !gate.tryReserve(count, cap)) return false;
                                if (host.current.continuation) host.nextContinuationAt = Date.now() + 125;
                                else if (!supervisor) {
                                    refusal = host.launchRate(count, JSON.stringify([host.current.pid, host.current.start]));
                                    if (refusal) { gate.release(count); return false; }
                                }
                                return true;
                            },
                            commit: gate.commit,
                            release: gate.release,
                        };
                    }
                    const { ownerKey, key } = host.current;
                    let refusal: string | undefined;
                    return {
                        get pending() { return gate.pending; },
                        get refusal() { return refusal; },
                        tryReserve(count, cap) {
                            refusal = undefined;
                            if (!gate.tryReserve(count, cap)) return false;
                            let reserved = false;
                            try {
                                const result = shared.journal.reserveBounded(ownerKey, key, shared.owner, count);
                                if (!result.admitted) {
                                    refusal = `Subagent capacity unavailable (${result.reason}). ${result.retryAfterMs
                                        ? `Retry with a new launch request after ${result.retryAfterMs} ms.` : "Reduce the batch size."}`;
                                }
                                return reserved = result.admitted;
                            }
                            finally { if (!reserved) gate.release(count); }
                        },
                        commit: count => gate.commit(count),
                        release(count = 1) { try { shared.journal.release(ownerKey, key, shared.owner, count); } finally { gate.release(count); } },
                    };
                },
                attempt: () => host.shared ? `sa_${Date.now().toString(36)}_${randomBytes(12).toString("hex")}` : nextRunId(),
                chargeDelegation(id, prior, rootRunId) {
                    const parent = host.current.delegatingWorker as SubagentDelegation | undefined;
                    const delegation = prior
                        ? prior.delegation ?? { root: rootRunId ?? prior.id, depth: 1 }
                        : parent ? { root: parent.root, depth: parent.depth + 1 } : { root: id, depth: 1 };
                    if (parent && parent.root !== delegation.root) throw new Error("Cannot continue a conversation from another delegation tree.");
                    if (!host.shared && host.delegationCapacity(delegation.root) < 1) throw new Error("Subagent tree concurrent capacity reached. Retry after a worker exits.");
                    if (!host.journal.chargeDelegation(host.epoch, delegation, id, Boolean(prior))) {
                        throw new Error("Subagent start already reserved. Reconcile the original attempt.");
                    }
                    return delegation;
                },
                workerCommand: args => ({ file: process.execPath, fileArgs: [fileURLToPath(new URL("./managed-worker.mjs", import.meta.url)), ...args] }),
                snapshot: async configuration => {
                    if (host.shared || host.current.supervisorScope) return loadLaunchSnapshot(configuration);
                    const command = host.catalog.connection();
                    command({ type: "runtime_register_catalog", cwd: host.current.owner.workspace,
                        sessionId: host.current.owner.sessionId, authority: host.current.catalogAuthority });
                    return catalogSnapshotFromWire(command({ type: "runtime_get_catalog", fresh: true, overlay: configuration.getSessionSettings?.() ?? configuration.sessionSettings }));
                },
                beforeSpawn: input => {
                    if (host.shared) host.shared.verify();
                    else assertSubagentHandoff(listMetas({ includeArchived: false }), host.root);
                    if (host.current.continuation) {
                        const permissions = intersectContinuationPermissions(host.current.capturedPermissions, host.readPermissions?.());
                        if (launchDigest(permissions) !== launchDigest(host.current.permissions)) throw new Error("continuation-permissions-changed");
                        host.current.key = `${host.current.baseKey}:${input.id}`;
                        host.current.digest = launchDigest({ key: host.current.key, runId: host.current.priorRunId });
                        host.journal.accept(host.current.ownerKey, host.current.key, host.current.digest, host.epoch);
                    } else if (host.current.supervisorScope) {
                        host.current.supervisorScope.assertCurrent?.();
                        const permissions = intersectContinuationPermissions({}, host.readPermissions?.());
                        if (launchDigest(permissions) !== launchDigest(host.current.permissions)) throw new Error("supervision-permissions-changed");
                    } else {
                        const fresh = host.grant(host.current.authority);
                        if (launchDigest(fresh) !== host.current.grantDigest) throw new Error("launch-authority-changed");
                    }
                    const preflightDigest = launchDigest(JSON.parse(readFileSync(input.preflightPath, "utf8")));
                    const policyDigest = input.policyPath ? launchDigest(JSON.parse(readFileSync(input.policyPath, "utf8"))) : undefined;
                    const attempt = host.journal.prepare(host.current.ownerKey, host.current.key, host.epoch, { ...input, preflightDigest, policyDigest,
                        delegation: input.recoveryMeta.delegation,
                        ...(host.shared && { sdkMain: host.sharedSdkMain }),
                        capacityOwner: { pid: host.current.pid, start: host.current.start },
                        launchAuthority: host.current.supervisorScope
                            ? { ...host.current.launchAuthority, initiator: { kind: "runtime", root: host.root }, consumer: supervisionConsumer,
                                budget: host.current.supervisorBudget }
                            : host.current.launchAuthority ?? { owner: host.current.owner, pid: host.current.pid, start: host.current.start, settings: host.current.settings,
                                model: host.current.model, modelVirtual: host.current.modelVirtual, projectTrusted: host.current.projectTrusted,
                                background: host.current.background, activeProviders: host.current.activeProviders, permissions: host.current.permissions } });
                    return { PI_MANAGED_SUBAGENT: JSON.stringify({ path: host.path, owner: host.current.ownerKey,
                        key: host.current.key, epoch: host.epoch, id: input.id, token: attempt.token,
                        ...(host.shared && { shared: 1, generationLease: host.shared.generationLease !== undefined }) }) };
                },
                spawned: (id, pid) => { host.journal.spawned(host.current.ownerKey, host.current.key, host.epoch, id, pid, processStartToken(pid)); setImmediate(() => host.healthChanged?.(id)); },
                published: meta => {
                    if (!host.shared) {
                        host.known.set(meta.id, meta);
                        host.addDelegationWriter(meta);
                    }
                },
                ...(host.shared && { observeExit(id: string, exit: Promise<void>) {
                    // Exit completion can reject after a terminal run file is
                    // written, for example if assignment publication is busy.
                    void exit.catch(error => console.error("Shared Subagent finalization failed", error)).then(() => {
                        if (host.sharedClosed) return;
                        host.sharedExits.add(id);
                        host.publishSharedExit(id, true);
                    });
                }, spawnRefused(id: string) {
                    const shared = host.shared!;
                    shared.verify();
                    shared.journal.refuseSpawn(id, shared.owner);
                } }),
                ...(!host.shared && { observeExit(id: string, exit: Promise<void>) {
                    const clear = () => {
                        const meta = host.known.get(id) as RunMeta | undefined;
                        const writer = meta && host.delegationWriters.get(meta.pid);
                        if (writer?.id === id) host.removeDelegationWriter(writer);
                    };
                    void exit.then(clear, clear);
                } }),
            };
            const cwd = this.root;
            const settingsManager = SettingsManager.inMemory({});
            const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: this.root, settingsManager,
                noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
                extensionFactories: [(pi: ExtensionAPI) => {
                    const registered: any[] = [];
                    const adapterPi = { ...pi,
                        registerTool: (tool: any) => { registered.push(tool); pi.registerTool(tool); },
                        getAllTools: () => [...registered, ...pi.getAllTools()],
                    } as ExtensionAPI;
                    this.api = adapterPi;
                    this.workerHost = this.createWorkerHost?.(adapterPi);
                    if (this.workerHost) pi.on("session_start", (_event, ctx) => this.workerHost!.start(ctx));
                    extension(adapterPi, port, this.shared?.generationLease);
                }] });
            await resourceLoader.reload();
            const created = await createAgentSession({ cwd, agentDir: this.root, settingsManager, resourceLoader,
                sessionManager: SessionManager.inMemory(cwd), noTools: "all" });
            this.session = created.session;
            const initializationErrors: string[] = [];
            await this.session.bindExtensions({ mode: "print", onError: (error: any) => {
                if (!initializationErrors.length) initializationErrors.push(String(error.error ?? error.message ?? error));
            } });
            if (initializationErrors.length) throw new Error(`Managed launch initialization failed: ${initializationErrors.join("; ")}`);
        })();
    }
    private executionContext(record: any) {
            const ctx = this.session.extensionRunner.createContext();
            const branch = [...record.settings, ...(record.owner.goalId ? [{ type: "custom", customType: "pi-better-goal", data: { kind: "set", goal: { goalId: record.owner.goalId } } }] : []), { id: record.owner.branchId }];
            // This host disables extension discovery. The child verifies the selected model after loading its provider.
            const selected = parseQualifiedModel(record.model);
            const model = selected && (record.modelVirtual === true
                ? { ...selected, api: "pi-virtual" }
                : ctx.modelRegistry.find(selected.provider, selected.id) ?? selected);
            return { ...ctx, cwd: record.owner.workspace, model, hasUI: false, isProjectTrusted: () => record.projectTrusted,
                sessionManager: { getSessionId: () => record.owner.sessionId, getBranch: () => branch, getLeafId: () => record.owner.branchId,
                    getSessionFile: () => undefined, getEntries: () => branch } };
    }
    private dispatchContinuation(park: any, run: () => Promise<"resumed" | "held" | "skipped">) {
        const now = Date.now();
        if (this.pending >= 16 || this.continuationQueued || (now < this.nextContinuationAt && this.nextContinuationAt <= now + 125)) {
            return Promise.resolve("skipped" as const);
        }
        const retryKey = `${park.waitId}:${park.generation}`;
        const failure = this.continuationFailures.get(retryKey);
        if (failure && now < failure.retryAt) return Promise.resolve("skipped" as const);
        if (now < this.continuationWindow.started || now - this.continuationWindow.started >= 1000) {
            this.continuationWindow = { started: now, checked: 0 };
        }
        if (this.continuationWindow.checked >= 32) return Promise.resolve("skipped" as const);
        this.continuationWindow.checked++;
        this.continuationQueued = true;
        this.pending++;
        const requestId = ++this.requestSequence;
        this.requestRecords.set(requestId, { kind: 'continuation-request', id: requestId, waitId: park.waitId, runId: park.runId,
            generation: park.generation, lastProgressAt: now, executionDeadline: null, nextDeadline: null,
            recovery: 'captured-continuation-serialized-by-current-launch-journal-owner' });
        let dispatched = false;
        const result = this.tail.catch(() => undefined).then(async () => {
            const saved = this.journal.attempt(park.runId)?.launchAuthority;
            if (!saved) throw new Error("Captured continuation launch authority unavailable");
            const prior = readMeta(park.runId);
            if (prior?.delegation && this.delegationCapacity(prior.delegation.root) < 1) return "skipped" as const;
            const permissions = intersectContinuationPermissions(saved.permissions, this.readPermissions?.());
            const key = `continuation:${park.waitId}:${park.generation}`;
            this.current = { ...saved, key, baseKey: key, priorRunId: park.runId, continuation: true, launchAuthority: saved,
                capturedPermissions: saved.permissions, permissions,
                ownerKey: JSON.stringify([saved.owner.workspace, saved.owner.sessionId]),
                digest: launchDigest({ key, runId: park.runId }) };
            this.acceptedRequestLive = true;
            this.api.events.emit("pi-better-sandbox:policy", { state: "enabled", ...permissions });
            dispatched = true;
            const outcome = await run();
            if (outcome === "resumed") this.journal.finish(this.current.ownerKey, this.current.key, this.epoch, { status: outcome });
            this.continuationFailures.delete(retryKey);
            return outcome;
        }).catch(error => {
            const failures = Math.min(6, (this.continuationFailures.get(retryKey)?.failures ?? 0) + 1);
            if (this.continuationFailures.size >= 128 && !this.continuationFailures.has(retryKey)) this.continuationFailures.delete(this.continuationFailures.keys().next().value!);
            this.continuationFailures.set(retryKey, { failures, retryAt: Date.now() + Math.min(30000, 1000 * 2 ** (failures - 1)), reason: String(error).slice(0, 500) });
            // Let orchestration persist its existing pre-spawn hold. A skipped
            // result would leave this exact generation ready despite refusal.
            if (!dispatched) throw error;
            return "skipped" as const;
        }).finally(() => { this.requestRecords.delete(requestId); this.acceptedRequestLive = false; this.continuationQueued = false; this.pending--; });
        this.tail = result;
        return result;
    }
    private recoveredResult(intent: { attempts: string }, readRun = readMeta) {
        const ids = JSON.parse(intent.attempts).map(({ id }: any) => id);
        const runs = ids.map((id: string) => readRun(id));
        const status = !ids.length ? "not_launched" : runs.every(Boolean) ? "recovered" : "outcome_unknown";
        return { details: { status, attempts: ids, runs: runs.filter(Boolean).map((meta: any) => ({
            runId: meta.id, sessionId: meta.sessionId, status: meta.status,
        })) }, content: [{ type: "text", text: `Original launch ${status}; no replacement attempt was dispatched.` }] };
    }
    handle(command: Record<string, unknown>, onAccepted?: (id: string) => void, admitting = () => true) {
        const fields = this.shared ? ["id", "type", "authority", "requestClass"] : ["id", "type", "authority"];
        if (Object.keys(command).some(key => !fields.includes(key))) return Promise.reject(new Error("unsupported launch field"));
        if (this.shared) {
            return Promise.resolve().then(() => {
                const record = this.grant(command.authority);
                this.shared!.verify();
                const launch = record.tool.startsWith("subagent_spawn");
                if (command.requestClass !== undefined && command.requestClass !== (launch ? "launch" : "control")) {
                    throw new Error("not_accepted: Subagent request class does not match the launch grant");
                }
                if (!launch) return this.sharedControl(record);
                return this.dispatch(() => {
                    if (!admitting()) throw new Error("not_accepted: Embedded admissions are fenced");
                    const current = this.grant(command.authority);
                    if (!current.tool.startsWith("subagent_spawn")) throw new Error("not_accepted: Subagent launch grant changed");
                    return current;
                }, command.authority, onAccepted);
            });
        }
        return Promise.resolve().then(() => {
            const record = this.grant(command.authority);
            const parent = JSON.stringify([record.pid, record.start]);
            const count = this.managedRequests.get(parent) ?? 0;
            if (count >= 4) throw new Error("not_accepted: This parent's Subagent launch queue is full. Retry after 250 ms.");
            this.managedRequests.set(parent, count + 1);
            return this.dispatch(() => this.grant(command.authority), command.authority, onAccepted).finally(() => {
                const remaining = this.managedRequests.get(parent)! - 1;
                if (remaining) this.managedRequests.set(parent, remaining);
                else this.managedRequests.delete(parent);
            });
        });
    }

    /** Trusted in-process entry point. Only the runtime can supply evidence grants. */
    async launchSupervision(input: { subject: SupervisorEvidenceScope; requestId: string; prompt: string; maxMinutes?: number; sandbox?: boolean;
        limits?: { modelRounds?: number; toolCalls?: number } }) {
        const { subject: { workspace, sessionId, branchId, sessionFile, sources }, requestId, prompt, maxMinutes = 1, sandbox } = input;
        const budget = { modelRounds: input.limits?.modelRounds ?? supervisionBudget.modelRounds,
            toolCalls: input.limits?.toolCalls ?? supervisionBudget.toolCalls };
        if (!Number.isFinite(maxMinutes) || maxMinutes <= 0 || maxMinutes > 1
            || !Number.isSafeInteger(budget.modelRounds) || budget.modelRounds < 1 || budget.modelRounds > supervisionBudget.modelRounds
            || !Number.isSafeInteger(budget.toolCalls) || budget.toolCalls < 0 || budget.toolCalls > supervisionBudget.toolCalls) {
            throw new Error("Runtime supervision limits exceed the admitted budget.");
        }
        const subject = { workspace, sessionId, branchId, sessionFile, sources: sources?.map(source => ({ ...source })),
            assertCurrent: input.subject.assertCurrent };
        const grant = {
            purpose: "supervision", requestId, subject: { workspace, sessionId, branchId, sessionFile },
            sources: subject.sources?.map(({ tool, adapter, resource, requiresNetwork }) => ({ tool, adapter, resource, requiresNetwork })),
        };
        return this.dispatch(() => {
            subject.assertCurrent?.();
            const start = processStartToken(process.pid);
            if (this.sharedClosed || !start || !sessionId || !branchId || !requestId || !prompt || !sessionFile
                || workspace !== realpathSync(workspace) || !statSync(workspace).isDirectory()) {
                throw new Error("Runtime supervision launch authority unavailable.");
            }
            return {
                key: requestId, tool: "subagent_spawn", owner: { workspace }, pid: process.pid, start,
                permissions: intersectContinuationPermissions({}, this.readPermissions?.()),
                launchAuthority: grant,
                supervisorBudget: budget,
                params: { prompt, role: "role.supervisor", skills: [], max_minutes: maxMinutes, callback: false, isolation: false, sandbox },
            };
        }, undefined, undefined, subject);
    }

    /** Reconcile a lost reply by request identity before deciding whether to retry. */
    reconcileSupervision(scope: SupervisionRequest) {
        if (this.sharedClosed) throw new Error("Runtime supervision launch authority unavailable.");
        this.journal.current(this.epoch);
        const intent = this.journal.read(supervisionOwner(scope), scope.requestId);
        if (!intent) return { state: "absent" as const };
        const [attempt, extra] = JSON.parse(intent.attempts) as LaunchAttempt[];
        if (!attempt) return { state: intent.state === "returned" ? "not_launched" as const : "pending" as const };
        const frozen = attempt.recoveryMeta as RunMeta | undefined;
        const authority = attempt.launchAuthority as { initiator?: { kind: string; root: string }; consumer?: string;
            subject?: { workspace: string; sessionId: string; branchId: string; sessionFile: string };
            budget?: { modelRounds: number; toolCalls: number } } | undefined;
        const subject = frozen?.supervision;
        // W0 attempts have the same root and subject binding in their frozen metadata.
        const initiator = { kind: "runtime" as const, root: this.root };
        if (extra || frozen?.purpose !== "supervision" || frozen.id !== attempt.id || frozen.sessionId !== attempt.sessionId
            || frozen.management?.root !== this.root || !frozen.catalog || !frozen.recipe || !subject
            || frozen.recipe.attemptId !== attempt.id || frozen.recipe.sessionId !== attempt.sessionId
            || supervisionOwner({ subject, requestId: scope.requestId }) !== intent.owner
            || (authority?.subject !== undefined && supervisionOwner({ subject: authority.subject, requestId: scope.requestId }) !== intent.owner)
            || (authority?.initiator !== undefined && (authority.initiator.kind !== initiator.kind || authority.initiator.root !== initiator.root))
            || (authority?.consumer !== undefined && authority.consumer !== supervisionConsumer)) {
            throw new Error("Runtime supervision attempt identity unavailable.");
        }
        return {
            state: "attempt" as const, runId: attempt.id, attemptId: frozen.recipe.attemptId, sessionId: attempt.sessionId,
            launchEpoch: intent.epoch, launchState: attempt.state, bootstrapped: attempt.bootstrapped === true,
            initiator, subject, sessionFile: authority?.subject?.sessionFile, consumer: supervisionConsumer, catalog: frozen.catalog,
            model: frozen.model, effort: frozen.effort, tools: frozen.recipe.tools, budget: authority?.budget,
        };
    }

    private supervisionRun(scope: SupervisionRequest, id: string, allowRetained: boolean) {
        const attempt = this.reconcileSupervision(scope);
        if (attempt.state !== "attempt" || attempt.runId !== id) throw new Error("Runtime supervision attempt unavailable for this subject.");
        const loaded = loadRunRecord(id);
        const meta = loaded.kind === "ok" && (allowRetained || !loaded.retained) ? loaded.meta : undefined;
        if (!meta || meta.purpose !== "supervision" || meta.sessionId !== attempt.sessionId || meta.cwd !== scope.subject.workspace
            || meta.management?.root !== this.root) {
            throw new Error("Runtime supervision run evidence unavailable.");
        }
        // Shared recovery records an unknown outcome only after proving the writer is absent.
        // A dead supervision writer can no longer replace its running metadata.
        const interrupted = (meta.status === "running" || meta.status === "orphaned")
            && this.shared?.journal.lookup(id)?.outcome === "outcome_unknown";
        return { attempt, meta, status: interrupted ? "failed" : meta.status, interrupted };
    }

    readSupervisionStatus(scope: SupervisionRequest, id: string) {
        return this.supervisionRun(scope, id, true).status;
    }

    readSupervisionResult(scope: SupervisionRequest, id: string) {
        const { attempt, meta, status, interrupted } = this.supervisionRun(scope, id, true);
        const answer = status === "completed" && !meta.timing?.stopReason ? parseRun(id).finalText : undefined;
        const log = readBoundedTail(meta.logPath, 64 * 1024);
        const budgetStop = meta.status === "failed" ? /^Supervisor budget exhausted: (model-rounds|tool-calls)$/m.exec(log.text)?.[1] : undefined;
        const evidence = answer === undefined ? [] : readRunTranscript(id, { maxBytes: 16 * 1024 * 1024, maxEntries: 128 }).entries.flatMap(entry => {
            if (entry.type !== "tool" || entry.isError || entry.state !== "completed" || !entry.name.startsWith("supervisor_read_")) return [];
            const details = (entry.result as { details?: { reference?: { id: string; source: string; target: string }; evidence?: unknown } })?.details;
            const reference = details?.reference;
            if (!reference || !/^read:[a-f0-9-]{36}$/.test(reference.id) || typeof reference.source !== "string" || typeof reference.target !== "string") return [];
            const file = reference.source === "file" ? details?.evidence as { text?: unknown; truncated?: boolean } | undefined : undefined;
            const source = typeof file?.text === "string" ? file.text : JSON.stringify(details?.evidence);
            return [{ ...reference, toolCallId: entry.id, ...(source !== undefined && {
                excerpt: source.slice(0, 1024), truncated: source.length > 1024 || file?.truncated === true,
            }) }];
        });
        const elapsedMs = meta.endedAt === undefined ? undefined : Math.max(0, meta.endedAt - meta.startedAt);
        return { attempt, status, elapsedMs, timingStop: meta.timing?.stopReason, classification: meta.lifecycleClassification,
            interrupted: interrupted || meta.supervisionInterruptedAt !== undefined,
            budgetStop, answer, ...(answer !== undefined && readSupervisionDecision(answer)), evidence, log };
    }

    stopSupervision(scope: SupervisionRequest, id: string) {
        if (this.shared) {
            this.supervisionRun(scope, id, true);
            return this.shared.journal.stop(id, supervisionOwner(scope));
        }
        const { meta } = this.supervisionRun(scope, id, false);
        if (meta.management?.root !== this.root || meta.management.instance !== this.instance || meta.management.epoch !== this.epoch) {
            throw new Error("Runtime supervision writer authority unavailable.");
        }
        return stopRun(id);
    }

    private dispatch(admit: () => any, authority?: unknown, onAccepted?: (id: string) => void, supervisorScope?: SupervisorEvidenceScope) {
        if (this.pending >= (this.shared ? 4 : supervisorScope ? 15 : 14)) {
            return Promise.reject(new Error("not_accepted: Subagent launch queue is full. Retry after 250 ms."));
        }
        this.pending++;
        const requestId = ++this.requestSequence;
        this.requestRecords.set(requestId, { kind: 'launch-request', id: requestId, phase: 'queued-unaccepted',
            lastProgressAt: Date.now(), executionDeadline: null, nextDeadline: null,
            recovery: 'validate-captured-native-authority-before-admission-no-detached-execution-lease' });
        const result = this.tail.catch(() => undefined).then(async () => {
            const granted = admit();
            const { foregroundModelView, ...record } = granted;
            const needsModelView = !supervisorScope && newCatalogLaunch(record.tool, record.params);
            if (needsModelView && record.version !== CATALOG_MODEL_GRANT_VERSION && foregroundModelView !== undefined) {
                throw new Error("Incompatible foreground model view in the subagent launch grant. Update or restart the foreground Pi and runtime together. No child was started.");
            }
            const modelView = needsModelView ? readForegroundModels(foregroundModelView) : undefined;
            this.shared?.verify();
            if (this.shared) {
                const params = record.params;
                const jobs = record.tool === "subagent_spawn_batch" ? params?.jobs?.map((job: object) => ({ ...params.shared, ...job })) : [params];
                if (!Array.isArray(jobs) || !jobs.length || jobs.some(job => !job || job.allow_nested || job.assignment || job.workflow
                    || (!record.ordinary && (job.callback !== false || job.session_id || job.session_name)))) {
                    throw new Error(record.ordinary ? "unsupported-capability: shared Subagents do not support nested delegation or workflow assignments."
                        : "unsupported-capability: shared Subagent launch requires callback:false and a new, non-nested conversation");
                }
                if (record.ordinary && jobs.some(job => job.session_name !== undefined)) {
                    throw new Error("Shared Subagent continuation requires the exact session_id.");
                }
            }
            // A retried tool call keeps its accepted recipient even after Goal/branch edits.
            const ownerKey = supervisorScope ? supervisionOwner({ subject: supervisorScope, requestId: record.key })
                : this.shared ? sharedSubagentOwnerKey(record.owner) : JSON.stringify([record.owner.workspace, record.owner.sessionId]);
            const limits = record.supervisorBudget;
            const tighterLimits = supervisorScope && (limits.modelRounds !== supervisionBudget.modelRounds || limits.toolCalls !== supervisionBudget.toolCalls);
            const digest = launchDigest({ tool: record.tool, params: record.params, ...(supervisorScope && { evidence: record.launchAuthority }),
                ...(tighterLimits && { limits }) });
            const intent = this.journal.accept(ownerKey, record.key, digest, this.epoch,
                record.ordinary ? this.sharedOwnerKeys(record) : undefined);
            onAccepted?.(`launch-progress:${launchDigest([ownerKey, record.key])}`);
            this.requestRecords.set(requestId, { ...this.requestRecords.get(requestId), phase: 'accepted',
                operation: `launch-progress:${launchDigest([ownerKey, record.key])}`, lastProgressAt: Date.now() });
            if (intent.prior) {
                if (intent.result) return JSON.parse(intent.result);
                if (this.shared) return { details: { status: "outcome_unknown", attempts: JSON.parse(intent.attempts).map(({ id }: { id: string }) => id) },
                    content: [{ type: "text", text: "The original launch receipt is pending or unavailable. No replacement was dispatched." }] };
                return this.recoveredResult(intent);
            }
            try {
                const worker = this.delegationWriters.get(record.pid);
                const delegatingWorker = !supervisorScope && worker && worker.pidStartTime === record.start
                    ? worker.delegation ?? { root: worker.rootRunId ?? worker.id, depth: 1 } : undefined;
                if (delegatingWorker && !worker?.recipe?.allowNested) throw new Error("Nested delegation was not admitted for this worker.");
                this.current = { ...record, ownerKey, authority, supervisorScope, delegatingWorker, grantDigest: authority ? launchDigest(granted) : undefined };
                this.acceptedRequestLive = true;
                await this.initialize();
                this.api.events.emit("pi-better-sandbox:policy", { state: "enabled", ...record.permissions });
                const context = supervisorScope
                    ? { ...this.session.extensionRunner.createContext(), cwd: record.owner.workspace, model: undefined, hasUI: false, isProjectTrusted: () => false }
                    : this.executionContext(record);
                if (supervisorScope && this.shared?.agentDir) {
                    const agentDir = this.shared.agentDir;
                    this.supervisionModels ??= ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
                    context.modelRegistry = new ModelRegistry(await this.supervisionModels);
                }
                const tool = this.session.extensionRunner.getToolDefinition(record.tool);
                if (!tool) throw new Error("Fixed subagent adapter unavailable");
                const response = await withForegroundModels(context, modelView,
                    ctx => tool.execute(record.key, record.params, undefined, undefined, ctx));
                this.journal.finish(ownerKey, record.key, this.epoch, response);
                return response;
            } catch (error) {
                const pending = this.journal.read(ownerKey, record.key);
                if (pending?.state === "accepted" && (this.shared || JSON.parse(pending.attempts).length === 0)) {
                    this.journal.finish(ownerKey, record.key, this.epoch, this.recoveredResult(pending));
                }
                throw error;
            }
        }).finally(() => { this.requestRecords.delete(requestId); this.acceptedRequestLive = false; this.pending--; });
        this.tail = result;
        return result;
    }
    private sharedOwnerKeys(record: any) {
        const ancestry = Array.isArray(record.branchIds) ? record.branchIds.filter((id: unknown): id is string => typeof id === "string") : [];
        return ancestry.map((branchId: string) => sharedSubagentOwnerKey({ ...record.owner, branchId }));
    }
    private authorizedAttempt(record: any, id: unknown) {
        const journal = this.shared!.journal;
        if (typeof id !== "string" || !/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id)) throw new Error("Exact Subagent run ID required");
        const row = journal.lookup(id);
        const original = (row?.attempt.launchAuthority as { owner?: typeof record.owner } | undefined)?.owner;
        if (!row || !original || original.workspace !== record.owner.workspace || original.sessionId !== record.owner.sessionId
            || sharedSubagentOwnerKey(original) !== row.owner || !record.branchIds?.includes(original.branchId)) {
            throw new Error("permission-unavailable: exact Subagent owner required");
        }
        return row;
    }
    private sharedListPage(record: any, scope: SubagentListQuery) {
        const { workspace, sessionId, branchId } = record.owner;
        const statuses = scope.statuses && new Set(scope.statuses);
        const scopeKey = launchDigest([workspace, sessionId, scope.cwd, scope.statuses?.sort()]);
        const cursorAt = (id: string) => `shared-subagent-list:${Buffer.from(JSON.stringify([scopeKey, branchId, id])).toString("base64url")}`;
        let before: string | undefined;
        if (scope.cursor) {
            const prefix = "shared-subagent-list:";
            let cursor: unknown;
            if (scope.cursor.startsWith(prefix) && scope.cursor.length <= 512) {
                try { cursor = JSON.parse(Buffer.from(scope.cursor.slice(prefix.length), "base64url").toString()); }
                catch { /* Refuse malformed cursors with the same diagnostic. */ }
            }
            if (!Array.isArray(cursor) || cursor.length !== 3 || cursor[0] !== scopeKey || !record.branchIds.includes(cursor[1])
                || typeof cursor[2] !== "string" || !/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(cursor[2])) {
                throw new Error("Invalid or stale Subagent list cursor. Start a new page with the current branch and filters.");
            }
            before = cursor[2];
        }
        const terminalStatuses = {
            completed: ["completed", "waiting"], failed: ["failed"], killed: ["killed", "cancelled"], lost: ["lost", "waiting"],
        };
        const outcomes = Object.entries(terminalStatuses).filter(([, names]) => !statuses || names.some(name => statuses.has(name)))
            .map(([outcome]) => outcome);
        // Active metadata can change before the terminal outcome is published.
        const candidates = statuses?.size === 0 ? [] : this.shared!.journal.listPage(this.sharedOwnerKeys(record), [null, ...outcomes], before, scope.limit + 1);
        const scanned = candidates.slice(0, scope.limit);
        const rows = scanned.flatMap(({ id, outcome }) => {
            const meta = readMeta(id);
            if (!meta || (scope.cwd && !isWithinWorkspace(discoveryWorkspace(meta), scope.cwd))) return [];
            const processStatus = outcome ?? effectiveStatus(meta);
            const assignment = projectAssignment(meta, processStatus);
            const status = !statuses || statuses.has(assignment.state) ? assignment.state : processStatus;
            return !statuses || statuses.has(status) ? [{ meta, assignment, status, cursor: cursorAt(id) }] : [];
        });
        const last = scanned.at(-1);
        const hasMore = last && candidates.length > scanned.length;
        return {
            rows,
            status: "ready",
            scopeRevision: launchDigest([scopeKey, rows.map(row => [row.meta.id, row.assignment.revision, row.status]), !!hasMore]),
            ...(hasMore && { nextCursor: cursorAt(last.id) }),
        };
    }
    private sharedControl(record: any) {
        const journal = this.shared!.journal;
        const use = (tool: ReturnType<typeof subagentResultTool>, params = record.params) =>
            tool.execute(record.key, params, undefined, undefined, { cwd: record.owner.workspace } as never);
        if (record.tool === "subagent_list") {
            if (!record.ordinary) return journal.list(this.sharedOwnerKeys(record));
            return use(subagentListTool(Type, { observeList: async scope => this.sharedListPage(record, scope) }));
        }
        const row = this.authorizedAttempt(record, record.params?.id);
        const id = row.id;
        if (record.tool === "subagent_stop") {
            const result = journal.stop(id, row.owner);
            return record.ordinary ? { ...text(`Subagent ${id}: ${result.status}${result.outcome ? ` (${result.outcome})` : ""}.`), details: result } : result;
        }
        if (record.ordinary) {
            if (["operation_id", "outcome_revision", "disposition"].some(key => record.params[key] !== undefined)) {
                throw new Error("unsupported-capability: shared Subagents do not expose durable assignment outcomes.");
            }
            if (row.outcome === "outcome_unknown") return text(`[${id} · outcome_unknown] The original execution could not be verified.`);
            const meta = readMeta(id);
            if (meta?.sessionId !== row.attempt.sessionId || meta?.management?.instance !== row.writer.instance
                || row.outcome !== null && meta.status !== row.outcome) {
                throw new Error("Shared Subagent retained result is unavailable.");
            }
            if (record.tool === "subagent_result" && row.outcome === null && !["running", "orphaned"].includes(meta.status)) {
                return text(`[${id} · pending] The owner has yet to commit the terminal receipt.`);
            }
            return use(record.tool === "subagent_result" ? subagentResultTool(Type) : subagentOutputTool(Type));
        }
        if (row.outcome === "outcome_unknown") return { id, status: "outcome_unknown", outcome: row.outcome, verified: false };
        const meta = readMeta(id);
        if (row.outcome !== null) return { id, status: row.outcome, outcome: row.outcome, verified: true };
        const verified = Boolean(meta && meta.sessionId === row.attempt.sessionId && meta.management?.instance === row.writer.instance
            && meta.pid === row.attempt.writerPid && row.attempt.sharedWriterStart && processExists(meta.pid)
            && sharedProcessStartToken(meta.pid) === row.attempt.sharedWriterStart);
        return { id, status: verified ? "running" : "unverified", outcome: null, verified };
    }
    private publishSharedExit(id: string, first = false) {
        try {
            const shared = this.shared!;
            shared.verify();
            const meta = readMeta(id);
            const row = shared.journal.lookup(id);
            const attempt = row?.attempt;
            if (meta && attempt && meta.sessionId === attempt.sessionId && meta.management?.instance === shared.owner.instance
                && ["completed", "failed", "killed", "lost"].includes(meta.status)) {
                const foreground = shared.ordinary && meta.purpose !== "supervision";
                const label = foreground && meta.callback !== false ? meta.name ?? id : undefined;
                const captured = (attempt.launchAuthority as { owner?: { workspace: string; sessionId: string; branchId: string; goalId?: string | null } } | undefined)?.owner;
                const origin = captured && sharedSubagentOwnerKey(captured) === row?.owner ? captured : undefined;
                const goalId = foreground && meta.callback === false ? origin?.goalId ?? undefined : undefined;
                if (shared.journal.settle(id, shared.owner, meta.status, label, goalId) && (label !== undefined || goalId)) {
                    shared.wakeRecipient?.(origin);
                }
            } else if (row && sameSharedSubagentWriter(row.writer, shared.owner)) {
                // This path is reached only from the actual child's exit handle.
                // Incomplete publication gives us no trustworthy work result.
                shared.journal.settle(id, shared.owner, "outcome_unknown");
            }
        } catch (error) {
            if ((error as { code?: string }).code === "store-busy") {
                if (first) console.error(`Shared Subagent ${id}: terminal publication deferred while coordinator is busy`);
                return;
            }
            console.error("Shared Subagent terminal publication failed", error);
        }
        this.sharedExits.delete(id);
    }
    maintainShared(id: string) {
        if (this.sharedClosed) return;
        if (this.sharedExits.has(id)) { this.publishSharedExit(id); return; }
        const shared = this.shared!;
        shared.verify();
        const row = shared.journal.lookup(id);
        if (row?.stop !== "requested" || row.outcome !== null || !row.attempt.bootstrapped) return;
        const meta = readMeta(id);
        const child = row.attempt;
        if (!meta || meta.management?.instance !== shared.owner.instance || meta.sessionId !== child.sessionId
            || !child.writerStartTime || meta.pid !== child.writerPid || meta.pidStartTime !== child.writerStartTime
            || processStartToken(meta.pid) !== child.writerStartTime || !processExists(meta.pid)) return;
        if (shared.journal.claimStop(id, shared.owner)) stopRun(id);
    }
    /** One root mechanical worker; no coordinator connection or query mutations. */
    foldTerminalFailures(ids: readonly string[]): Promise<void> {
        let release: (() => void) | undefined;
        let physicalExit: Promise<number> | undefined;
        const result = this.tail.catch(() => undefined).then(async () => {
            if (this.failureWorkerExit) await this.failureWorkerExit;
            release = this.enterControl?.();
            if (this.enterControl && !release) throw new Error("runtime-overloaded: failure fold source capacity");
            this.journal.current(this.epoch);
            if (Atomics.load(this.foldRevocation, 0)) throw new Error("failure-fold-owner-revoked");
            if (ids.length > 128) throw new Error("failure-fold-batch-overflow");
            if (!this.failureWorker) {
                const worker = this.failureWorker = new Worker(new URL("./managed-failure-worker.mjs", import.meta.url), {
                    execArgv: [], workerData: { root: this.root, epoch: this.epoch, revocation: this.foldRevocation.buffer,
                        progressIntervalMs: Math.max(1, Math.floor(this.verificationMs / 4)) },
                });
                let failure: Error | undefined;
                worker.on("error", error => { failure = error; });
                worker.on("exit", code => {
                    if (this.failureWorker !== worker) return;
                    this.failureWorker = undefined;
                    this.failureResponse?.reject(failure ?? new Error(`failure-fold-worker-exited: ${code}`));
                });
                worker.on("message", message => {
                    if (message.progress) this.failureResponse?.progress();
                    else if (message.error) this.failureResponse?.reject(new Error(message.error));
                    else if (message.complete) this.failureResponse?.resolve();
                });
                worker.unref();
            }
            const worker = this.failureWorker;
            const cancelled = new Int32Array(new SharedArrayBuffer(4));
            const now = Date.now();
            const record = this.foldRecord = { kind: 'failure-fold', ids: [...ids], lastProgressAt: now, nextDeadline: now + this.verificationMs,
                recovery: 'revoke-unacknowledged-fold-generation-at-existing-verification-deadline' };
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await new Promise<void>((resolve, reject) => {
                    const onStall = () => {
                        // This batch lost its worker. The journal owner can retry after it exits.
                        Atomics.store(cancelled, 0, 1);
                        physicalExit = this.failureWorkerExit = worker.terminate();
                        this.failureResponse = undefined;
                        reject(new Error("failure-fold-verification-deadline: source worker did not acknowledge"));
                    };
                    timer = setTimeout(onStall, this.verificationMs);
                    this.failureResponse = { resolve, reject, progress: () => {
                        record.lastProgressAt = Date.now();
                        record.nextDeadline = record.lastProgressAt + this.verificationMs;
                        clearTimeout(timer);
                        timer = setTimeout(onStall, this.verificationMs);
                    } };
                    worker.postMessage({ ids, cancelled });
                });
            } finally {
                this.failureResponse = undefined;
                this.foldRecord = undefined;
                if (timer) clearTimeout(timer);
            }
        }).finally(() => {
            if (physicalExit) {
                void physicalExit.then(() => { this.failureWorkerExit = undefined; release?.(); }, () => undefined);
            } else release?.();
        });
        this.tail = result;
        return result;
    }
    async close() {
        this.sharedClosed = true;
        this.healthClose?.();
        Atomics.store(this.foldRevocation, 0, 1);
        await this.tail.catch(() => undefined);
        await this.registryCleanup;
        await this.failureWorker?.terminate(); this.failureWorker = undefined;
        if (failureFoldRevocations.get(this.root) === this.foldRevocation) failureFoldRevocations.delete(this.root);
        const session = this.session;
        this.session = undefined;
        const workerHost = this.workerHost;
        this.workerHost = undefined;
        try {
            if (session) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        } finally {
            try { workerHost?.close(); } finally {
                try { session?.dispose(); } finally { this.closeJournal(); }
            }
        }
    }
}
