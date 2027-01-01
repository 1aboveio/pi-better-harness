// Generated from packages/operation-coordinator/src/store.ts. Do not edit directly.
/**
 * The coordinator store handle.
 *
 * One `Store` is one SQLite database. Open it once per process path, hand the
 * handle to the hosting extension, and close it on extension unload. Every call is
 * synchronous and transactional; a refusal throws `StoreError` with a typed code
 * and leaves no partial record.
 */
import { expireWaits, overdueOperationPage, overdueOperations } from "./expiry.ts";
import { setUpgradeFence } from "./upgrade.ts";
import { ensureSharedCallbackClaims, parentRecoveryRevision, setParentCallbackPending, listPendingParentCallbacks, listRecentBackgroundTerminals, seedPendingParentCallbacks, claimSharedParentCallbacks, receiptSharedParentCallback, type CallbackRecovery, type ParentCallbackScope, type ParentCallbackPage, type RecentBackgroundTerminalPage } from './background-parent-callbacks.ts';
import { BackgroundRequests, ensureBackgroundRequestIndex } from "./background-requests.ts";
import { installBackgroundRetentionFence, previewBackgroundHistory, removeBackgroundHistory, reserveBackgroundHistory } from "./background-retention.ts";
import { backgroundRetentionEnabled, enableBackgroundRetention } from "./background-retention-transition.ts";
import { BACKGROUND_RETENTION_TABLE, installEvidencePathFence, registerEvidencePathKeys } from "./background-retention-evidence.ts";
import { StoreError } from "./errors.ts";
import { SubagentLaunchJournal } from "./subagent-launch.ts";
import { installSharedSubagentJournal, SharedSubagentLaunchJournal } from "./shared-subagent-launch.ts";
import { SHARED_OBSERVATION_SCOPE, sharedObservationLease } from "./shared-observation.ts";
import { SupervisorReviews } from "./supervisor-reviews.ts";
import { serverAssignmentCleanup, serverAssignmentCleanupRevision, resultSupervisionChanges, resultSupervision, resultSupervisions, activeResultSupervisionPage, resultScopeManaged, handoffResultScope, handoffResultSupervision, handoffResultSupervisions, recoverResultSupervision, publishSupervisedResult } from "./result-supervision.ts";
import { acceptTaskCancellation, getTaskCancellation, recordTaskStopRequested, admitTaskCancellation, authorizedTaskCancellation, finishTaskCancellation, cancellationRuntimeEpoch, acceptAuthorizedTaskCancellation, taskCancellationManaged, pendingTaskCancellations, finishTaskCancellationIntent, unknownTaskCancellation, sharedCancellationOwner, confirmSharedCancellation } from "./task-cancellation.ts";
import type { TaskCancellationIntent, TaskCancellationRequest } from "./task-cancellation.ts";
import { repairFailedResume, type RepairResumeInput } from "./recovery.ts";
import { recordAssignmentOutcome, getAssignmentOutcome, inspectAssignmentOutcome, consumeAssignmentOutcome, registerAssignment, receiptAssignmentOutcome } from "./assignment-outcomes.ts";
import type { AssignmentOutcomeInput, AssignmentOutcomeRecord } from "./assignment-outcomes.ts";
import {
    describeOwnerDiff,
    normalizeOwner,
    requireCounter,
    requireId,
    requirePath,
} from "./validate.ts";
import { ensureSchema } from "./schema.ts";
import { randomUUID } from "node:crypto";
import { CONTRACTED_SCHEMA, ENROLLED_SCHEMA, OBSERVATION_SHARED_LAYOUT, SHARED_OBSERVATION_ADMISSION, contractCoordination, installCoordination, installManagedLaunchAuthority, OPERATION_RECORD_VERSION, requestedProtocol, verifyCoordination, type CoordinationStatus } from "./compatibility.ts";
import { assertSharedBackgroundSupervisorState, freshSharedObservationNamespace, prepareEnrolledPath, prepareSharedBackgroundPath } from "./private-state.ts";
import { SupervisorEvents } from "./supervisor-events.ts";
import { SupervisorWork } from "./supervisor-work.ts";
import { ensureAssignmentChanges } from "./assignment-changes.ts";
import { columnNumber, createContext, getRow, getRows, openDatabase, run, type DatabaseLike, type StoreContext } from "./sqlite.ts";
import {
    getOperation as readOperationRecord,
    listAssignmentCleanupOperations as readAssignmentCleanupOperations,
    listOperations as readOperationRecords,
    listRunningSupervisedBy as readRunningSupervisedBy,
    releaseSupervision as writeSupervisionRelease,
    recordSupervision as writeSupervision,
    recordTerminalOutcome as writeTerminalOutcome,
    registerOperation as writeOperation,
} from "./operations.ts";
import {
    getChangeRevision as readChangeRevision,
    readDiscoveryClaim as readClaim,
    readDiscoveryState,
    releaseDiscoveryClaim as deleteDiscoveryClaim,
    tryClaimDiscovery as writeDiscoveryClaim,
} from "./discovery.ts";
import {
    acknowledgeResult as writeAcknowledgement,
    cancelWait as writeCancellation,
    claimResume as writeClaim,
    findPendingWaitForOwner,
    getWait as readWait,
    listDependencies as readDependencies,
    listEvidencePins as readPins,
    listEvidenceReads as readReads,
    listResumeClaims as readClaims,
    listUnreconciledClaims,
    listWaits as readWaits,
    publishResumeAttempt as writeAttemptPublication,
    recordEvidencePin as writePin,
    recordEvidenceRead as writeRead,
    registerWait as writeWait,
    releaseEvidencePins as writePinRelease,
    holdFailedResume as writeHoldFailedResume,
    releaseResumeClaim as writeClaimRelease,
    transitionWaitPhase as writePhase,
} from "./waits.ts";

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;
import {
    claimOutbox as writeOutboxClaim,
    hasDeliveredWaitDependency as readDeliveredWaitDependency,
    listDispatchableOutboxRecipients as readDispatchableOutboxRecipients,
    listOutbox as readOutbox,
    markOutboxDelivered as writeOutboxDelivery,
    releaseOutbox as writeOutboxRelease,
} from "./outbox.ts";
import { mapOperation, readOperationEvidence } from "./rows.ts";
import {
    SCHEMA_VERSION,
    type AcknowledgeResultInput,
    type AcknowledgeResultOutput,
    type CancelWaitInput,
    type CancelWaitResult,
    type ClaimOutboxInput,
    type ClaimResumeInput,
    type DiscoveryClaimRecord,
    type EvidencePinRecord,
    type EvidenceReadRecord,
    type HoldFailedResumeInput,
    type HoldFailedResumeResult,
    type OperationEvidenceRecord,
    type OperationFilter,
    type OperationRecord,
    type OutboxDispatchInput,
    type OutboxEventRecord,
    type OutboxFilter,
    type OwnerIdentity,
    type PublishResumeAttemptInput,
    type PublishResumeAttemptResult,
    type RecordEvidencePinInput,
    type RecordEvidencePinResult,
    type RecordEvidenceReadInput,
    type RecordEvidenceReadResult,
    type ReleaseSupervisionInput,
    type RecordSupervisionInput,
    type RecordTerminalOutcomeInput,
    type RecordTerminalOutcomeResult,
    type RegisterOperationInput,
    type RegisterOperationResult,
    type RegisterWaitInput,
    type RegisterWaitResult,
    type ReleaseDiscoveryClaimInput,
    type ReleaseOutboxInput,
    type ReleaseResumeClaimInput,
    type ReleaseResumeClaimResult,
    type ResumeClaimFilter,
    type ResumeClaimRecord,
    type ResumeClaimResult,
    type StoreOptions,
    type TransitionWaitPhaseInput,
    type TransitionWaitPhaseResult,
    type TryClaimDiscoveryInput,
    type WaitDependencyRecord,
    type WaitFilter,
    type WaitRecord,
    type WaitRef,
} from "./types.ts";

export interface Store {
    enableBackgroundRetention(): ReturnType<typeof enableBackgroundRetention>;
    previewBackgroundHistory(...args: Tail<Parameters<typeof previewBackgroundHistory>>): ReturnType<typeof previewBackgroundHistory>;
    reserveBackgroundHistory(...args: Tail<Parameters<typeof reserveBackgroundHistory>>): ReturnType<typeof reserveBackgroundHistory>;
    removeBackgroundHistory(...args: Tail<Parameters<typeof removeBackgroundHistory>>): ReturnType<typeof removeBackgroundHistory>;
    overdueOperations(): OperationRecord[];
    overdueOperationPage(options?: Parameters<typeof overdueOperationPage>[1]): ReturnType<typeof overdueOperationPage>;
    expireWaits(): number;
    hasSubagentManagement(): boolean;
    serverAssignmentCleanupRevision(): number;
    serverAssignmentCleanup(limit: number, after?: Parameters<typeof serverAssignmentCleanup>[2]): ReturnType<typeof serverAssignmentCleanup>;
    resultSupervisionChanges(after?: Parameters<typeof resultSupervisionChanges>[1]): ReturnType<typeof resultSupervisionChanges>;
    subagentLaunchJournal(instance?: string): SubagentLaunchJournal;
    sharedSubagentLaunchJournal(): SharedSubagentLaunchJournal;
    sharedObservationLease(): ReturnType<typeof sharedObservationLease>;
    supervisorReviews(): SupervisorReviews;
    supervisorEvents(): SupervisorEvents;
    supervisorWork(): SupervisorWork;
    resultScopeManaged(scope: string): boolean;
    handoffResultScope(input: Parameters<typeof handoffResultScope>[1]): ReturnType<typeof handoffResultScope>;
    resultSupervision(operationId: string): ReturnType<typeof resultSupervision>;
    resultSupervisions(activeOnly?: boolean, hostId?: string): ReturnType<typeof resultSupervisions>;
    activeResultSupervisionPage(limit: number, after?: number | string): ReturnType<typeof activeResultSupervisionPage>;
    handoffResultSupervision(input: Parameters<typeof handoffResultSupervision>[1]): ReturnType<typeof handoffResultSupervision>;
    handoffResultSupervisions(input: Parameters<typeof handoffResultSupervisions>[1]): ReturnType<typeof handoffResultSupervisions>;
    recoverResultSupervision(input: Parameters<typeof recoverResultSupervision>[1]): void;
    publishSupervisedResult(input: Parameters<typeof publishSupervisedResult>[1]): ReturnType<typeof publishSupervisedResult>;
    unknownTaskCancellation(input: TaskCancellationRequest): TaskCancellationIntent;
    confirmSharedCancellation(proof: Parameters<typeof confirmSharedCancellation>[1]): TaskCancellationIntent | undefined;
    taskCancellationManaged(operationId: string): boolean;
    pendingTaskCancellations(): ReturnType<typeof pendingTaskCancellations>;
    finishTaskCancellationIntent(input: Parameters<typeof finishTaskCancellationIntent>[1]): TaskCancellationIntent;
    cancellationRuntimeEpoch(instanceId?: string): number;
    acceptAuthorizedTaskCancellation(input: Parameters<typeof acceptAuthorizedTaskCancellation>[1]): ReturnType<typeof acceptAuthorizedTaskCancellation>;
    sharedCancellationOwner(operationId: string): ReturnType<typeof sharedCancellationOwner>;
    admitTaskCancellation(input: Parameters<typeof admitTaskCancellation>[1]): void;
    authorizedTaskCancellation(credential: string): ReturnType<typeof authorizedTaskCancellation>;
    finishTaskCancellation(input: Parameters<typeof finishTaskCancellation>[1]): TaskCancellationIntent;
    acceptTaskCancellation(input: TaskCancellationRequest): TaskCancellationIntent;
    getTaskCancellation(input: { owner: OwnerIdentity; idempotencyKey: string }): TaskCancellationIntent | null;
    recordTaskStopRequested(input: TaskCancellationRequest): TaskCancellationIntent;
    registerAssignment(input: Parameters<typeof registerAssignment>[1]): void;
    receiptAssignmentOutcome(input: Parameters<typeof receiptAssignmentOutcome>[1]): AssignmentOutcomeRecord;
    recordAssignmentOutcome(input: AssignmentOutcomeInput): AssignmentOutcomeRecord;
    getAssignmentOutcome(assignmentId: string): AssignmentOutcomeRecord | null;
    inspectAssignmentOutcome(input: Parameters<typeof inspectAssignmentOutcome>[1]): AssignmentOutcomeRecord;
    consumeAssignmentOutcome(input: Parameters<typeof consumeAssignmentOutcome>[1]): AssignmentOutcomeRecord;
    /** Schema version this handle verified on open. */
    readonly schemaVersion: number;
    coordinationStatus(): CoordinationStatus;
    getOperationRevision(operationId: string): { recordVersion: number; revision: number; operation: OperationRecord } | null;
    /** Try to retire protocol 1 of a store created with mandatory enrollment. */
    contractCoordination(): boolean;
    /** Database path this handle opened. */
    readonly path: string;
    /** Release the database handle. Subsequent calls are refused. */
    close(): void;

    // ---- operations ----

    backgroundRequests(): BackgroundRequests;
    readEmbeddedUpgrade(): string | undefined;
    replaceEmbeddedUpgrade(expected: string | undefined, next: string): boolean;
    parentRecoveryRevision(scope: ParentCallbackScope): number;
    setParentCallbackPending(taskId: string, pending: boolean): boolean;
    listPendingParentCallbacks(scope: ParentCallbackScope, options?: ParentCallbackPage): OperationRecord[];
    claimSharedParentCallbacks(scope: ParentCallbackScope, branchIds: string[], instance: string, recovery?: CallbackRecovery): OperationRecord[];
    receiptSharedParentCallback(scope: ParentCallbackScope, operationId: string, instance: string, branchIds?: string[], delivered?: boolean): boolean;
    listRecentBackgroundTerminals(options: RecentBackgroundTerminalPage): OperationRecord[];
    seedPendingParentCallbacks(options?: { limit?: number }): { done: boolean; seeded: number };
    setUpgradeFence(epoch: string | null): void;
    /**
     * Register a durable launch. Owner, task id, launch token, observer, and
     * assignment attempt provenance are immutable. An exact replay returns
     * `created: false`, even after assignment end, and admits no new work.
     */
    registerOperation(input: RegisterOperationInput): RegisterOperationResult;
    /**
     * Replace supervision identity and/or report observer health
     * (`active`/`unmonitored`/`lost`). Ownership stays untouched. A supervision
     * replacement requires `expectedHostId` and is refused with
     * `supervision-conflict` when another host took over first.
     */
    recordSupervision(input: RecordSupervisionInput): OperationRecord;
    /**
     * Clear a closed host's supervision authority when the recorded host still
     * matches. A newer holder is left untouched, and a terminal operation keeps
     * its final supervision record. Returns `null` when another host already took
     * over.
     */
    releaseSupervision(input: ReleaseSupervisionInput): OperationRecord | null;
    /**
     * Record the single terminal revision of an operation and settle every wait
     * that depends on it. Replaying the same event id is idempotent; a different
     * terminal event is refused. Outbox rows are persisted in the same
     * transaction, before anything can be delivered.
     */
    recordTerminalOutcome(input: RecordTerminalOutcomeInput): RecordTerminalOutcomeResult;
    /** Isolate one expiry within an existing observation transaction. */
    tryPublishExpiry(input: RecordTerminalOutcomeInput): { error: unknown } | undefined;
    getOperation(operationId: string): OperationRecord | null;
    listOperations(filter?: OperationFilter): OperationRecord[];
    /**
     * Read up to 256 unfinished cleanup obligations in operation id order.
     * The cursor is exclusive. Start each new sweep without a cursor.
     */
    listAssignmentCleanupOperations(limit: number, afterOperationId?: string, hostId?: string): OperationRecord[];
    verifyAssignmentCleanup(operationId: string, launchToken: string, terminalRevision: number): boolean;
    /** Running operations currently assigned to this supervising host. */
    listRunningSupervisedBy(hostId: string): OperationRecord[];
    listOperationEvidence(operationId: string, terminalRevision?: number): OperationEvidenceRecord[];

    // ---- discovery coordination ----

    /** The shared discovery leader for this store/supervisor scope, if recorded. */
    readDiscoveryClaim(scope: string): DiscoveryClaimRecord | null;
    readDiscoveryState(scope: string, hostId?: string): ReturnType<typeof readDiscoveryState>;
    /**
     * Compare-and-swap a discovery claim. The caller must name the exact claim it
     * observed, or null for none; a stale contender receives null and must not
     * start a global scan.
     */
    tryClaimDiscovery(input: TryClaimDiscoveryInput): DiscoveryClaimRecord | null;
    /** Delete only this exact host/token claim; a successor is never released. */
    releaseDiscoveryClaim(input: ReleaseDiscoveryClaimInput): boolean;
    /** Monotonic revision for registration, authority changes and terminal publication. */
    getChangeRevision(): number;

    // ---- waits ----

    /**
     * Register an all-settled wait generation. The dependency's current terminal
     * revision is read in this transaction, so a task that finished before
     * registration is not missed: the generation starts `ready` and its delivery
     * is enqueued immediately. A second pending generation for the same owner
     * identity is refused.
     */
    registerWait(input: RegisterWaitInput): RegisterWaitResult;
    /**
     * Move a generation between `registering`, `parking`, `waiting`, `ready` and
     * `held`. `consumed`/`cancelled` use their own calls and `resuming` belongs to
     * a resume claim. A parked worker needs checkpoint and writer-exit proof to
     * leave `parking`.
     */
    transitionWaitPhase(input: TransitionWaitPhaseInput): TransitionWaitPhaseResult;
    /**
     * Cancel a generation: increments the cancellation epoch, invalidates the
     * active resume claim, voids unconsumed deliveries and releases evidence pins.
     */
    cancelWait(input: CancelWaitInput): CancelWaitResult;
    getWait(ref: WaitRef): WaitRecord | null;
    listWaits(filter?: WaitFilter): WaitRecord[];
    listDependencies(ref: WaitRef): WaitDependencyRecord[];
    /** The owner's single pending generation, if any. */
    findPendingWait(owner: OwnerIdentity): WaitRecord | null;

    // ---- resume claims ----

    /**
     * Claim a ready generation for continuation. Exactly one claim may be active
     * per generation; the claim carries the unique token and cancellation epoch
     * that later steps are fenced against.
     */
    claimResume(input: ClaimResumeInput): ResumeClaimResult;
    /**
     * Persist the chosen attempt id and launch token before spawn. Publishing is
     * once per claim; an identical replay is idempotent, a different attempt is
     * refused, and a cancellation after the claim invalidates it.
     */
    publishResumeAttempt(input: PublishResumeAttemptInput): PublishResumeAttemptResult;
    /**
     * Release an unpublished claim: `ready` when admission failed before spawn,
     * `held` when the outcome is uncertain. A published claim cannot be released.
     */
    releaseResumeClaim(input: ReleaseResumeClaimInput): ReleaseResumeClaimResult;
    /**
     * Hold a published generation whose attempt exited WITHOUT interpreting it.
     * The failure is not a cancellation: the cancellation epoch is preserved, the
     * evidence pins are retained, and the claim is invalidated so no second attempt
     * can be published. Requires exact claim identity (generation, claim id/token,
     * attempt id, launch token) and proven writer exit plus a released writer lease.
     * Replaying the same call is idempotent; consumed or cancelled generations are
     * refused untouched.
     */
    holdFailedResume(input: HoldFailedResumeInput): HoldFailedResumeResult;
    repairFailedResume(input: RepairResumeInput): { phase: string; repaired: boolean };
    listResumeClaims(filter?: ResumeClaimFilter): ResumeClaimRecord[];
    /** Active claims a replacement host must reconcile before admitting resumes. */
    listUnreconciledClaims(): ResumeClaimRecord[];

    // ---- evidence ----

    /**
     * Record that the owner read one dependency's exact terminal revision.
     * Repeating the same read is idempotent; a different revision is refused.
     */
    recordEvidenceRead(input: RecordEvidenceReadInput): RecordEvidenceReadResult;
    listEvidenceReads(ref: WaitRef): EvidenceReadRecord[];
    /**
     * Pin a retained evidence reference for an unconsumed generation. Delivery
     * pins terminal evidence automatically; this adds bounded summaries or
     * retained log artifacts that must outlive ordinary task-log cleanup.
     */
    recordEvidencePin(input: RecordEvidencePinInput): RecordEvidencePinResult;
    listEvidencePins(ref: WaitRef, options?: { includeReleased?: boolean }): EvidencePinRecord[];
    /** Explicit dismissal: release pins without consuming the generation. */
    releaseEvidencePins(ref: WaitRef & { generation: number }, reason: string): string[];

    // ---- interpretation ----

    /**
     * Record the owner's interpretation of the exact terminal revisions and consume
     * the generation. Requires a recorded evidence read by the same owner and a
     * persisted note; acking twice, acking a foreign generation or acking stale
     * revisions is refused.
     */
    acknowledgeResult(input: AcknowledgeResultInput): AcknowledgeResultOutput;

    // ---- outbox ----

    listOutbox(filter?: OutboxFilter): OutboxEventRecord[];
    hasDeliveredWaitDependency(operationId: string, terminalRevision: number, recipient: OwnerIdentity): boolean;
    /** Lightweight dispatch candidates; evidence is read only after a claim succeeds. */
    listDispatchableOutboxRecipients(): Array<{ recipient: OwnerIdentity; count: number }>;
    /** Claim pending deliveries for a `ready`/`resuming` generation. */
    claimOutbox(input: ClaimOutboxInput): OutboxEventRecord[];
    /** Mark a claimed delivery delivered; the result is still unconsumed. */
    markOutboxDelivered(input: OutboxDispatchInput): OutboxEventRecord;
    /** Return a claimed delivery to the queue with a retained recovery reason. */
    releaseOutbox(input: ReleaseOutboxInput): OutboxEventRecord;
}

export type { OperationFilter };

function recordedSchema(db: DatabaseLike): unknown {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_meta'").get()) {
        const firstTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' LIMIT 1").get();
        if (firstTable) throw new StoreError("schema-version", "The database has tables but no schema_version. It was not written by the operation coordinator. Records are left in place.");
        return undefined;
    }
    return db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()?.value ?? null;
}

// Bump when a new startup migration requires replay even on an unchanged catalog.
const SHARED_BACKGROUND_STARTUP = "shared_background_startup_v1";
function sharedBackgroundStartupStamp(ctx: StoreContext): string {
    // SQLite changes the catalog version on DDL. Metadata can change independently,
    // including the protocol floor and the versions of installed guards.
    return JSON.stringify([process.platform === "win32", getRow(ctx, "PRAGMA schema_version")?.schema_version,
        getRows(ctx, "SELECT key,value FROM schema_meta WHERE key<>? ORDER BY key", SHARED_BACKGROUND_STARTUP)]);
}

function sharedBackgroundStartupCurrent(ctx: StoreContext): boolean {
    const recorded = getRow(ctx, `SELECT value FROM schema_meta WHERE key=?
        AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='shared_callback_claims')
        AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='operations_local_expiry')`, SHARED_BACKGROUND_STARTUP)?.value;
    return typeof recorded === "string" && recorded === sharedBackgroundStartupStamp(ctx);
}

export function openStore(options: StoreOptions): Store {
    const path = requirePath("path", options.path);
    const protocol = requestedProtocol(options.coordination?.requires);
    const enrolled = options.coordination?.enrolled;
    if (enrolled && options.sharedBackground) throw new StoreError("coordination-compatibility", "Shared Background uses its own isolated layout.");
    if (options.sharedBackground) prepareSharedBackgroundPath(path);
    let consumerId: string | undefined;
    if (enrolled) {
        if (enrolled.role !== "owner" && enrolled.role !== "worker") throw new StoreError("validation", "Unknown coordination consumer role.");
        requireId("buildId", enrolled.buildId);
        prepareEnrolledPath(path);
        consumerId = randomUUID();
    }
    const validate = (db: DatabaseLike): number => {
        const raw = recordedSchema(db);
        if (raw === undefined) {
            if (options.sharedBackground) assertSharedBackgroundSupervisorState(path, true);
            return enrolled ? ENROLLED_SCHEMA : SCHEMA_VERSION;
        }
        const sharedLayout = db.prepare("SELECT value FROM schema_meta WHERE key='shared_background_layout'").get()?.value;
        const knownSharedLayout = sharedLayout === "1" || sharedLayout === OBSERVATION_SHARED_LAYOUT;
        if (options.sharedBackground ? !knownSharedLayout || raw !== String(SCHEMA_VERSION) : sharedLayout !== undefined) {
            const error = new StoreError("coordination-compatibility", "Shared Background requires a fresh isolated namespace or its exact recorded layout. Records are left in place.");
            if (!options.sharedBackground) throw error;
            throw Object.assign(error, { sharedBackgroundRefusal: {
                cause: !knownSharedLayout ? "incompatible-layout" : "unsupported-schema",
                observedSchema: typeof raw === "string" && /^\d{1,9}$/.test(raw) ? Number(raw) : null,
                supportedSchema: SCHEMA_VERSION, migration: "refused",
            } });
        }
        if (raw === String(ENROLLED_SCHEMA) || raw === String(CONTRACTED_SCHEMA)) {
            if (!enrolled) throw new StoreError("schema-version", `Coordinator schema ${raw} requires enrolled consumers. Use the matching runtime and private state directory.`);
            verifyCoordination(createContext(db), protocol);
            return Number(raw);
        }
        if (enrolled) throw new StoreError("migration-deferred", "Existing coordinator state can have unenrolled legacy Direct, Daemon or worker consumers. Keep the compatible layout.");
        if (typeof raw !== "string" || !["1", "2", "3", String(SCHEMA_VERSION)].includes(raw)) {
            const version = typeof raw === "string" && /^\d+$/.test(raw) ? raw : JSON.stringify(raw);
            throw new StoreError("schema-version", `Unsupported coordinator schema version ${version}. Use a build that understands the stored schema. Records are left in place.`);
        }
        if (db.prepare("SELECT 1 FROM schema_meta WHERE key IN ('coordination_layout','coordination_protocol_min','operation_record_version')").get()) {
            verifyCoordination(createContext(db), protocol, options.sharedBackground);
        }
        return SCHEMA_VERSION;
    };
    let sharedBackgroundReady = false;
    const db = openDatabase(path, { busyTimeoutMs: options.busyTimeoutMs ?? 5_000, validate(db) {
        if (!options.sharedBackground) return validate(db);
        // Read the layout and its startup stamp from one committed snapshot.
        db.exec("BEGIN");
        try {
            validate(db);
            sharedBackgroundReady = recordedSchema(db) !== undefined && sharedBackgroundStartupCurrent(createContext(db));
        } finally { db.exec("ROLLBACK"); }
    } });
    let admitted = false;
    let managedLaunchOwnerVerified = false;
    const ctx: StoreContext = createContext(db, { now: options.now, admitMutation: () => {
        if (admitted) verifyCoordination(ctx, protocol, options.sharedBackground);
    } });
    try {
        registerEvidencePathKeys(db);
        if (!sharedBackgroundReady) ctx.transaction(() => {
            const schema = validate(db);
            const fresh = recordedSchema(db) === undefined;
            if (options.sharedBackground && !fresh && sharedBackgroundStartupCurrent(ctx)) return;
            if (schema === SCHEMA_VERSION || fresh) {
                ensureSchema(ctx, schema);
                ensureAssignmentChanges(ctx);
            }
            if (backgroundRetentionEnabled(ctx)) {
                installBackgroundRetentionFence(ctx);
            } else if (getRow(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", BACKGROUND_RETENTION_TABLE)) {
                installEvidencePathFence(ctx);
            }
            installCoordination(ctx, schema, protocol);
            if (options.sharedBackground && fresh) {
                // Legacy Embedded opens and revalidates layout 1 before observing either source.
                // Publish the new layout with the first schema, so no admitted legacy handle
                // can predate it. Existing schemas never transition based on an idle snapshot.
                const layout = options.initializeSharedObservation && freshSharedObservationNamespace(path) ? OBSERVATION_SHARED_LAYOUT : "1";
                run(ctx, "INSERT INTO schema_meta VALUES ('shared_background_layout', ?)", layout);
                db.exec(`CREATE TABLE shared_background_active (request_key TEXT PRIMARY KEY, operation_id TEXT UNIQUE) WITHOUT ROWID;
                    CREATE TRIGGER shared_background_release AFTER UPDATE OF phase ON operations WHEN NEW.phase = 'terminal'
                    BEGIN DELETE FROM shared_background_active WHERE operation_id=NEW.operation_id; END;`);
            }
            if (options.sharedBackground) {
                ensureBackgroundRequestIndex(ctx);
                ensureSharedCallbackClaims(ctx);
                run(ctx, "INSERT OR REPLACE INTO schema_meta(key,value) VALUES (?,?)", SHARED_BACKGROUND_STARTUP, sharedBackgroundStartupStamp(ctx));
            }
            if (!options.sharedBackground && schema === SCHEMA_VERSION) installManagedLaunchAuthority(ctx, path);
            if (enrolled && consumerId) run(ctx, "INSERT INTO coordination_consumers VALUES (?, ?, ?, ?, ?)",
                consumerId, process.pid, enrolled.role, enrolled.buildId, protocol);
        });
        admitted = true;
    } catch (error) {
        try {
            db.close();
        } catch {
            // The schema refusal is the failure worth reporting.
        }
        throw error;
    }

    let closed = false;
    const alive = (): void => {
        if (closed) {
            throw new StoreError(
                "closed",
                "This operation coordinator store was closed. Open a new handle instead of reusing it.",
            );
        }
    };
    const coordinationStatus = () => {
        alive();
        return verifyCoordination(ctx, protocol, options.sharedBackground);
    };
    let sharedSubagentJournal: SharedSubagentLaunchJournal | undefined;
    const assertDiscoveryScope = (scope: string) => {
        if (scope === SHARED_OBSERVATION_SCOPE) throw new StoreError("validation", "Shared observation requires its fenced lease interface.");
    };

    const store: Store = {
        enableBackgroundRetention() { alive(); return enableBackgroundRetention(ctx, installBackgroundRetentionFence); },
        previewBackgroundHistory(...args) { alive(); return previewBackgroundHistory(ctx, ...args); },
        reserveBackgroundHistory(...args) { alive(); return reserveBackgroundHistory(ctx, ...args); },
        removeBackgroundHistory(...args) { alive(); return removeBackgroundHistory(ctx, ...args); },
        overdueOperations() { alive(); return overdueOperations(ctx); },
        overdueOperationPage(options) { alive(); return overdueOperationPage(ctx, options); },
        expireWaits() { alive(); return expireWaits(ctx); },
        subagentLaunchJournal(instance) {
            if (options.sharedBackground || coordinationStatus().storageSchema !== SCHEMA_VERSION) {
                throw new StoreError("coordination-compatibility", "Managed worker launches require the compatible schema-4 coordinator. Enrolled stores exclude the legacy worker bootstrap.");
            }
            if (instance || !managedLaunchOwnerVerified) {
                if (!ctx.transaction(() => installManagedLaunchAuthority(ctx, path, { instance }))) {
                    throw new StoreError("coordination-compatibility", "Managed launch admission deferred. Only the verified owner of the registered daemon can open its launch journal.");
                }
                managedLaunchOwnerVerified = instance !== undefined;
            }
            return new SubagentLaunchJournal(ctx, alive);
        },
        sharedSubagentLaunchJournal() {
            if (!options.sharedBackground) throw new StoreError("coordination-compatibility", "Shared Subagents require the private Embedded namespace.");
            coordinationStatus();
            if (!sharedSubagentJournal) {
                installSharedSubagentJournal(ctx);
                sharedSubagentJournal = new SharedSubagentLaunchJournal(ctx, alive,
                    () => !coordinationStatus().capabilities.includes(SHARED_OBSERVATION_ADMISSION));
            }
            return sharedSubagentJournal;
        },
        sharedObservationLease() {
            if (!options.sharedBackground) throw new StoreError("coordination-compatibility", "Shared observation requires the private Embedded namespace.");
            coordinationStatus();
            return sharedObservationLease(ctx, alive);
        },
        supervisorReviews() { alive(); return new SupervisorReviews(ctx, alive, path); },
        supervisorEvents() { alive(); return new SupervisorEvents(ctx, alive); },
        supervisorWork() { alive(); return new SupervisorWork(ctx, alive); },
        resultScopeManaged(scope) { alive(); return resultScopeManaged(ctx, scope); },
        handoffResultScope(input) {
            alive();
            assertDiscoveryScope(input.scope);
            return handoffResultScope(ctx, input);
        },
        resultSupervision(id) { alive(); return resultSupervision(ctx, id); },
        hasSubagentManagement() {
            alive();
            return !enrolled && Boolean(getRow(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='subagent_management'")
                && getRow(ctx, "SELECT 1 FROM subagent_management WHERE singleton=1"));
        },
        serverAssignmentCleanupRevision() { alive(); return serverAssignmentCleanupRevision(ctx); },
        serverAssignmentCleanup(limit, after) { alive(); return serverAssignmentCleanup(ctx, limit, after); },
        resultSupervisionChanges(after) { alive(); return resultSupervisionChanges(ctx, after); },
        resultSupervisions(activeOnly, hostId) { alive(); return resultSupervisions(ctx, activeOnly, hostId); },
        activeResultSupervisionPage(limit, after) { alive(); return activeResultSupervisionPage(ctx, limit, after); },
        handoffResultSupervision(input) { alive(); return handoffResultSupervision(ctx, input); },
        handoffResultSupervisions(input) { alive(); return handoffResultSupervisions(ctx, input); },
        recoverResultSupervision(input) { alive(); recoverResultSupervision(ctx, input); },
        publishSupervisedResult(input) { alive(); return publishSupervisedResult(ctx, input); },
        unknownTaskCancellation(input) { alive(); return unknownTaskCancellation(ctx, input); },
        confirmSharedCancellation(proof) { alive(); return confirmSharedCancellation(ctx, proof); },
        taskCancellationManaged(operationId) { alive(); return taskCancellationManaged(ctx, operationId); },
        pendingTaskCancellations() { alive(); return pendingTaskCancellations(ctx); },
        finishTaskCancellationIntent(input) { alive(); return finishTaskCancellationIntent(ctx, input); },
        cancellationRuntimeEpoch(instanceId) { alive(); return cancellationRuntimeEpoch(ctx, instanceId); },
        acceptAuthorizedTaskCancellation(input) { alive(); return acceptAuthorizedTaskCancellation(ctx, input); },
        sharedCancellationOwner(operationId) { alive(); return sharedCancellationOwner(ctx, operationId); },
        admitTaskCancellation(input) { alive(); admitTaskCancellation(ctx, input); },
        authorizedTaskCancellation(credential) { alive(); return authorizedTaskCancellation(ctx, credential); },
        finishTaskCancellation(input) { alive(); return finishTaskCancellation(ctx, input); },
        registerAssignment(input) { alive(); registerAssignment(ctx, input); },
        receiptAssignmentOutcome(input) { alive(); return receiptAssignmentOutcome(ctx, input); },
        recordAssignmentOutcome(input) { alive(); return recordAssignmentOutcome(ctx, input); },
        getAssignmentOutcome(assignmentId) { alive(); return getAssignmentOutcome(ctx, assignmentId); },
        inspectAssignmentOutcome(input) { alive(); return inspectAssignmentOutcome(ctx, input); },
        consumeAssignmentOutcome(input) { alive(); return consumeAssignmentOutcome(ctx, input); },
        get schemaVersion() { return coordinationStatus().storageSchema; },
        coordinationStatus,
        getOperationRevision(operationId) {
            coordinationStatus();
            const row = getRow(ctx, `SELECT op.*, COALESCE(r.revision, 0) AS revision FROM operations op
                LEFT JOIN coordination_operation_revisions r USING(operation_id) WHERE op.operation_id=?`, requireId("operationId", operationId));
            return row ? { recordVersion: OPERATION_RECORD_VERSION, revision: columnNumber(row, "revision"), operation: mapOperation(row) } : null;
        },
        contractCoordination() { alive(); return contractCoordination(ctx, consumerId); },
        path,
        close() {
            if (closed) return;
            closed = true;
            try { if (consumerId) ctx.transaction(() => run(ctx, "DELETE FROM coordination_consumers WHERE id=?", consumerId)); }
            finally { db.close(); }
        },
        parentRecoveryRevision(scope) { alive(); return parentRecoveryRevision(ctx, scope); },
        setParentCallbackPending(taskId, pending) { alive(); return setParentCallbackPending(ctx, taskId, pending); },
        listPendingParentCallbacks(scope, options) { alive(); return listPendingParentCallbacks(ctx, scope, options); },
        claimSharedParentCallbacks(scope, branchIds, instance, recovery) {
            alive();
            if (!options.sharedBackground) throw new Error('Shared Background notification requires its private namespace');
            return claimSharedParentCallbacks(ctx, scope, branchIds, instance, recovery);
        },
        receiptSharedParentCallback(scope, operationId, instance, branchIds, delivered) {
            alive();
            if (!options.sharedBackground) throw new Error('Shared Background notification requires its private namespace');
            return receiptSharedParentCallback(ctx, scope, operationId, instance, branchIds, delivered);
        },
        listRecentBackgroundTerminals(options) { alive(); return listRecentBackgroundTerminals(ctx, options); },
        seedPendingParentCallbacks(options) { alive(); return seedPendingParentCallbacks(ctx, options); },
        backgroundRequests() { alive(); return new BackgroundRequests(ctx, alive, options.sharedBackground); },
        readEmbeddedUpgrade() {
            coordinationStatus();
            if (!options.sharedBackground) throw new Error('Embedded upgrade requires its private namespace');
            return getRow(ctx, "SELECT value FROM coordinator_state WHERE key='embedded-upgrade-v1'")?.value as string | undefined;
        },
        replaceEmbeddedUpgrade(expected, next) {
            return ctx.transaction(() => {
                coordinationStatus();
                if (!options.sharedBackground) throw new Error('Embedded upgrade requires its private namespace');
                if (expected === undefined) {
                    return run(ctx, "INSERT OR IGNORE INTO coordinator_state(key,value) VALUES ('embedded-upgrade-v1',?)", next) === 1;
                }
                return run(ctx, "UPDATE coordinator_state SET value=? WHERE key='embedded-upgrade-v1' AND value=?", next, expected) === 1;
            });
        },
        setUpgradeFence(epoch) { alive(); setUpgradeFence(ctx, epoch); },
        registerOperation(input) {
            alive();
            return writeOperation(ctx, input);
        },
        recordSupervision(input) {
            alive();
            return writeSupervision(ctx, input);
        },
        releaseSupervision(input) {
            alive();
            return writeSupervisionRelease(ctx, input);
        },
        recordTerminalOutcome(input) {
            alive();
            return writeTerminalOutcome(ctx, input);
        },
        tryPublishExpiry(input) {
            alive();
            if (!ctx.transactionDepth) throw new StoreError("validation", "Expiry publication requires an observation transaction.");
            // Nested coordinator calls normally share the whole transaction.
            // Preserve the outer lease check while isolating evidence, waits and
            // outbox mutations belonging to a single rejected publication.
            ctx.db.exec("SAVEPOINT expiry_item");
            try {
                writeTerminalOutcome(ctx, input);
            } catch (error) {
                ctx.db.exec("ROLLBACK TO expiry_item; RELEASE expiry_item");
                return { error };
            }
            ctx.db.exec("RELEASE expiry_item");
        },
        getOperation(operationId) {
            alive();
            return readOperationRecord(ctx, requireId("operationId", operationId));
        },
        listOperations(filter = {}) {
            alive();
            return readOperationRecords(ctx, filter);
        },
        listAssignmentCleanupOperations(limit, afterOperationId, hostId) {
            alive();
            return readAssignmentCleanupOperations(ctx, limit, afterOperationId, hostId);
        },
        verifyAssignmentCleanup(operationId, launchToken, terminalRevision) {
            alive();
            if (!Number.isSafeInteger(terminalRevision) || terminalRevision < 1) return false;
            return run(ctx, `INSERT OR IGNORE INTO coordinator_state (key, value)
                SELECT 'assignment-cleanup-verified:' || op.operation_id, 'v2:' || op.launch_token
                FROM operations op JOIN assignment_attempts a ON a.attempt_id = op.assignment_attempt_id
                JOIN assignment_outcomes o ON o.assignment_id = a.assignment_id
                WHERE op.operation_id = ? AND op.launch_token = ? AND op.terminal_revision = ?`,
            operationId, launchToken, terminalRevision) > 0;
        },
        listRunningSupervisedBy(hostId) {
            alive();
            return readRunningSupervisedBy(ctx, hostId);
        },
        listOperationEvidence(operationId, terminalRevision) {
            alive();
            return readOperationEvidence(
                ctx,
                requireId("operationId", operationId),
                terminalRevision === undefined ? undefined : requireCounter("terminalRevision", terminalRevision),
            );
        },
        readDiscoveryState(scope, hostId) { alive(); return readDiscoveryState(ctx, scope, hostId); },
        readDiscoveryClaim(scope) {
            alive();
            return readClaim(ctx, scope);
        },
        tryClaimDiscovery(input) {
            alive();
            assertDiscoveryScope(input.scope);
            return writeDiscoveryClaim(ctx, input);
        },
        releaseDiscoveryClaim(input) {
            alive();
            assertDiscoveryScope(input.scope);
            return deleteDiscoveryClaim(ctx, input);
        },
        getChangeRevision() {
            alive();
            return readChangeRevision(ctx);
        },
        registerWait(input) {
            alive();
            return writeWait(ctx, input);
        },
        acceptTaskCancellation(input) {
            alive();
            return acceptTaskCancellation(ctx, input);
        },
        getTaskCancellation(input) {
            alive();
            return getTaskCancellation(ctx, input);
        },
        recordTaskStopRequested(input) {
            alive();
            return recordTaskStopRequested(ctx, input);
        },
        transitionWaitPhase(input) {
            alive();
            return writePhase(ctx, input);
        },
        cancelWait(input) {
            alive();
            return writeCancellation(ctx, input);
        },
        getWait(ref) {
            alive();
            return readWait(ctx, ref);
        },
        listWaits(filter = {}) {
            alive();
            return readWaits(ctx, filter);
        },
        listDependencies(ref) {
            alive();
            return readDependencies(ctx, ref);
        },
        findPendingWait(owner) {
            alive();
            return findPendingWaitForOwner(ctx, normalizeOwner("owner", owner));
        },
        claimResume(input) {
            alive();
            return writeClaim(ctx, input);
        },
        publishResumeAttempt(input) {
            alive();
            return writeAttemptPublication(ctx, input);
        },
        releaseResumeClaim(input) {
            alive();
            return writeClaimRelease(ctx, input);
        },
        holdFailedResume(input) {
            alive();
            return writeHoldFailedResume(ctx, input);
        },
        repairFailedResume(input) {
            alive();
            return repairFailedResume(ctx, input);
        },
        listResumeClaims(filter = {}) {
            alive();
            return readClaims(ctx, filter);
        },
        listUnreconciledClaims() {
            alive();
            return listUnreconciledClaims(ctx);
        },
        recordEvidenceRead(input) {
            alive();
            return writeRead(ctx, input);
        },
        listEvidenceReads(ref) {
            alive();
            return readReads(ctx, ref);
        },
        recordEvidencePin(input) {
            alive();
            return writePin(ctx, input);
        },
        listEvidencePins(ref, options) {
            alive();
            return readPins(ctx, ref, options);
        },
        releaseEvidencePins(ref, reason) {
            alive();
            return writePinRelease(ctx, ref, reason);
        },
        acknowledgeResult(input) {
            alive();
            return writeAcknowledgement(ctx, input);
        },
        listOutbox(filter = {}) {
            alive();
            return readOutbox(ctx, filter);
        },
        hasDeliveredWaitDependency(operationId, terminalRevision, recipient) {
            alive();
            return readDeliveredWaitDependency(ctx, operationId, terminalRevision, recipient);
        },
        listDispatchableOutboxRecipients() {
            alive();
            return readDispatchableOutboxRecipients(ctx);
        },
        claimOutbox(input) {
            alive();
            return writeOutboxClaim(ctx, input);
        },
        markOutboxDelivered(input) {
            alive();
            return writeOutboxDelivery(ctx, input);
        },
        releaseOutbox(input) {
            alive();
            return writeOutboxRelease(ctx, input);
        },
    };
    return store;
}

/** Identity helper re-exported for callers that compare recorded owners. */
export function ownerDiff(a: OwnerIdentity, b: OwnerIdentity): string {
    return describeOwnerDiff(a, b);
}
