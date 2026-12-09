// Generated from packages/operation-coordinator/src/supervisor-reviews.ts. Do not edit directly.
import { randomUUID } from "node:crypto";
import { StoreError } from "./errors.ts";
import { hintSupervisorRecipient, type SupervisorRecipientScope } from "./supervisor-recipient-hint.ts";
import {
    columnJson, columnNullableNumber, columnNullableText, columnNumber, columnText,
    getRow, getRows, run, type StoreContext,
} from "./sqlite.ts";
import type { OwnerIdentity } from "./types.ts";
import { normalizeOwner, requireEnum, requireId, requireMessageText, requireText } from "./validate.ts";

const TIMING_RATINGS = ["too-early", "right-time", "too-late", "unnecessary"] as const;
const ADVICE_RATINGS = ["use-as-written", "edit", "reject"] as const;
export const PENDING_SUPERVISOR_OWNER_FROM = `FROM supervisor_reviews r INDEXED BY supervisor_pending_owner
    WHERE r.decision = 'pending' AND r.owner_json = ?`;
const PENDING_SUPERVISOR_FROM = "FROM supervisor_reviews r INDEXED BY supervisor_pending WHERE r.decision = 'pending'";

export interface SupervisorReviewOwner extends OwnerIdentity {
    assignmentId?: string | null;
}

export interface SupervisorReviewEvidence {
    /** Stable source revision. Replays of unchanged evidence use this same value. */
    revision: string;
    capturedAt: number;
    summary: string;
    links: readonly string[];
}

export interface SupervisorReviewSource {
    owner: SupervisorReviewOwner;
    scenario: string;
    /** Stable tracked issue/PR or event reference within the scenario. */
    subject: string;
    outcomeRevision: string;
    evidence: SupervisorReviewEvidence;
    reason: string;
}

export interface SupervisorReviewDraft extends SupervisorReviewSource {
    originalText: string;
    verification: string;
}

export interface SupervisorReviewRef {
    id: string;
    /** The daemon resolves this binding from its trusted context. */
    owner: SupervisorReviewOwner;
}

export interface SupervisorReviewRevision {
    outcomeRevision: string;
    evidenceRevision: string;
}

export type SupervisorReviewDecision = "pending" | "confirmed" | "dismissed" | "stale";
export type SupervisorTimingRating = typeof TIMING_RATINGS[number];
export type SupervisorAdviceRating = typeof ADVICE_RATINGS[number];
export type SupervisorDeliveryStatus = "pending" | "stale" | "delivered";

export interface SupervisorReviewSummary extends SupervisorReviewRef, SupervisorReviewRevision {
    /** Exclusive keyset cursor for history reads. */
    sequence: number;
    kind: "review" | "missed-trigger";
    scenario: string;
    subject: string;
    reason: string;
    revision: number;
    decision: SupervisorReviewDecision | null;
    deliveryStatus: SupervisorDeliveryStatus | null;
    createdAt: number;
    openedAt: number | null;
    decidedAt: number | null;
    timing: SupervisorTimingRating | null;
    advice: SupervisorAdviceRating | null;
    timingRatedAt: number | null;
    adviceRatedAt: number | null;
}

export interface SupervisorReviewRecord extends SupervisorReviewSummary {
    evidence: SupervisorReviewEvidence;
    originalText: string | null;
    verification: string | null;
    delivery: SupervisorReviewDelivery | null;
}

export interface SupervisorReviewRatings {
    /** Omit to preserve this rating. Null clears it. */
    timing?: SupervisorTimingRating | null;
    /** Omit to preserve this rating. Null clears it. */
    advice?: SupervisorAdviceRating | null;
}

export type SupervisorReviewAction = {
    expectedReviewRevision: number;
    expectedEvidenceRevision: string;
} & ({ action: "dismiss" } | {
    action: "confirm";
    /** Omit to approve the stored original exactly. */
    approvedText?: string;
    /** Current authoritative revisions observed by the daemon. */
    current: SupervisorReviewRevision;
});

export interface SupervisorReviewDeliveryRef extends SupervisorReviewRef {
    deliveryId: string;
}

export interface SupervisorRecipientReceipt {
    /** ID of the actual steering message in the intended recipient's durable session. */
    entryId: string;
    deliveredAt: number;
}

export interface VerifiedSupervisorRecipientEvidence extends SupervisorRecipientReceipt {
    deliveryId: string;
    recipient: SupervisorReviewOwner;
    /** Exact steering message text read from the recipient's durable record. */
    approvedText: string;
}

export interface SupervisorReviewDelivery extends SupervisorReviewDeliveryRef, SupervisorReviewRevision {
    sequence: number;
    approvedText: string;
    status: SupervisorDeliveryStatus;
    queuedAt: number;
    attempts: number;
    lastAttemptAt: number | null;
    staleAt: number | null;
    receipt: (SupervisorRecipientReceipt & { recordedAt: number }) | null;
}

const SUMMARY_COLUMNS = `r.seq, r.id, r.kind, r.owner_json, r.scenario, r.subject, r.reason,
    r.outcome_revision, r.evidence_revision, r.revision, r.decision, r.created_at, r.opened_at, r.decided_at,
    r.timing_rating, r.advice_rating, r.timing_rated_at, r.advice_rated_at`;
const DELIVERY_COLUMNS = `d.delivery_id, d.approved_text, d.queued_at, d.attempts, d.last_attempt_at,
    d.stale_at, d.entry_id, d.delivered_at, d.receipted_at`;
const DETAIL_QUERY = `SELECT ${SUMMARY_COLUMNS}, d.status, r.evidence_json, r.original_text, r.verification, ${DELIVERY_COLUMNS}
    FROM supervisor_reviews r LEFT JOIN supervisor_review_deliveries d ON d.review_seq = r.seq`;

function ownerJson(owner: SupervisorReviewOwner): string {
    return JSON.stringify({
        ...normalizeOwner("owner", owner),
        assignmentId: owner.assignmentId == null ? null : requireId("owner.assignmentId", owner.assignmentId),
    });
}

function readSummary(row: Record<string, unknown>): SupervisorReviewSummary {
    return {
        sequence: columnNumber(row, "seq"),
        id: columnText(row, "id"),
        kind: columnText(row, "kind") as SupervisorReviewSummary["kind"],
        owner: columnJson<SupervisorReviewOwner>(row, "owner_json")!,
        scenario: columnText(row, "scenario"),
        subject: columnText(row, "subject"),
        reason: columnText(row, "reason"),
        outcomeRevision: columnText(row, "outcome_revision"),
        evidenceRevision: columnText(row, "evidence_revision"),
        revision: columnNumber(row, "revision"),
        decision: columnNullableText(row, "decision") as SupervisorReviewDecision | null,
        deliveryStatus: columnNullableText(row, "status") as SupervisorDeliveryStatus | null,
        createdAt: columnNumber(row, "created_at"),
        openedAt: columnNullableNumber(row, "opened_at"),
        decidedAt: columnNullableNumber(row, "decided_at"),
        timing: columnNullableText(row, "timing_rating") as SupervisorTimingRating | null,
        advice: columnNullableText(row, "advice_rating") as SupervisorAdviceRating | null,
        timingRatedAt: columnNullableNumber(row, "timing_rated_at"),
        adviceRatedAt: columnNullableNumber(row, "advice_rated_at"),
    };
}

function readDelivery(row: Record<string, unknown>): SupervisorReviewDelivery {
    const entryId = columnNullableText(row, "entry_id");
    return {
        sequence: columnNumber(row, "seq"),
        id: columnText(row, "id"),
        owner: columnJson<SupervisorReviewOwner>(row, "owner_json")!,
        outcomeRevision: columnText(row, "outcome_revision"),
        evidenceRevision: columnText(row, "evidence_revision"),
        deliveryId: columnText(row, "delivery_id"),
        approvedText: columnText(row, "approved_text"),
        status: columnText(row, "status") as SupervisorDeliveryStatus,
        queuedAt: columnNumber(row, "queued_at"),
        attempts: columnNumber(row, "attempts"),
        lastAttemptAt: columnNullableNumber(row, "last_attempt_at"),
        staleAt: columnNullableNumber(row, "stale_at"),
        receipt: entryId === null ? null : {
            entryId,
            deliveredAt: columnNumber(row, "delivered_at"),
            recordedAt: columnNumber(row, "receipted_at"),
        },
    };
}

function readRecord(row: Record<string, unknown>): SupervisorReviewRecord {
    return {
        ...readSummary(row),
        evidence: columnJson<SupervisorReviewEvidence>(row, "evidence_json")!,
        originalText: columnNullableText(row, "original_text"),
        verification: columnNullableText(row, "verification"),
        delivery: row.delivery_id === null ? null : readDelivery(row),
    };
}

function counter(label: string, value: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new StoreError("validation", `Invalid ${label}: must be an integer in ${min}..${max}`);
    }
    return value;
}

function oneLine(label: string, value: string, max: number): string {
    const text = requireText(label, value, max);
    if (!text) throw new StoreError("validation", `Invalid ${label}: must not be blank`);
    return text;
}

function revisionsMatch(record: SupervisorReviewRevision, current: SupervisorReviewRevision): boolean {
    const outcomeRevision = requireId("current.outcomeRevision", current?.outcomeRevision);
    const evidenceRevision = requireId("current.evidenceRevision", current?.evidenceRevision);
    return record.outcomeRevision === outcomeRevision && record.evidenceRevision === evidenceRevision;
}

/** Daemon-facing journal. Callers establish the operator and recipient authority. */
export class SupervisorReviews {
    private readonly ctx: StoreContext;
    private readonly alive: () => void;

    private readonly database: string;

    constructor(ctx: StoreContext, alive: () => void, database = ":memory:") {
        this.ctx = ctx;
        this.alive = alive;
        this.database = database;
    }

    /** Replaying the same source binding returns the original history entry. */
    recordReview(input: SupervisorReviewDraft) {
        return this.record(input, "review", requireMessageText("originalText", input.originalText, 8192),
            requireMessageText("verification", input.verification, 2048));
    }

    /** Finalize a model draft only while the fallback has not been used for a decision or feedback. */
    finalizeUnopenedDraft(ref: SupervisorReviewRef, expectedRevision: number,
        draft: Pick<SupervisorReviewDraft, "reason" | "originalText" | "verification">) {
        const reason = oneLine("reason", draft.reason, 1024);
        const text = requireMessageText("originalText", draft.originalText, 8192);
        const verification = requireMessageText("verification", draft.verification, 2048);
        return this.update(ref, record => {
            if (record.decision !== "pending" || record.revision !== expectedRevision || record.openedAt !== null ||
                record.timingRatedAt !== null || record.adviceRatedAt !== null) return;
            run(this.ctx, `UPDATE supervisor_reviews SET reason = ?, original_text = ?, verification = ?, revision = revision + 1 WHERE seq = ?`,
                reason, text, verification, record.sequence);
        });
    }

    /** Use the event's stable revision and event timestamp for a missed trigger. */
    recordMissedTrigger(input: SupervisorReviewSource) {
        return this.record(input, "missed-trigger", null, null);
    }

    private record(input: SupervisorReviewSource, kind: SupervisorReviewSummary["kind"], originalText: string | null, verification: string | null) {
        this.alive();
        const owner = ownerJson(input.owner);
        const scenario = requireId("scenario", input.scenario);
        const subject = oneLine("subject", input.subject, 1024);
        const outcomeRevision = requireId("outcomeRevision", input.outcomeRevision);
        const evidence = input.evidence;
        if (!Array.isArray(evidence?.links) || evidence.links.length > 16) {
            throw new StoreError("validation", "Invalid evidence.links: expected at most 16 references");
        }
        const snapshot: SupervisorReviewEvidence = {
            revision: requireId("evidence.revision", evidence.revision),
            capturedAt: counter("evidence.capturedAt", evidence.capturedAt),
            summary: requireMessageText("evidence.summary", evidence.summary, 8192),
            links: Array.from(evidence.links, (link) => oneLine("evidence.links[]", link, 1024)),
        };
        const reason = oneLine("reason", input.reason, 1024);
        return this.ctx.transaction(() => {
            const existing = getRow(this.ctx, `${DETAIL_QUERY} WHERE r.owner_json = ? AND r.kind = ? AND r.scenario = ?
                AND r.subject = ? AND r.outcome_revision = ? AND r.evidence_revision = ?`,
            owner, kind, scenario, subject, outcomeRevision, snapshot.revision);
            if (existing) return { created: false, record: readRecord(existing) };
            const id = randomUUID();
            run(this.ctx, `INSERT INTO supervisor_reviews (id, kind, owner_json, scenario, subject, outcome_revision,
                evidence_revision, evidence_json, reason, original_text, verification, decision, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, kind, owner, scenario, subject, outcomeRevision,
            snapshot.revision, JSON.stringify(snapshot), reason, originalText, verification,
            kind === "review" ? "pending" : null, this.ctx.now());
            return { created: true, record: readRecord(this.requireRow({ id, owner: input.owner })) };
        });
    }

    get(ref: SupervisorReviewRef): SupervisorReviewRecord | null {
        this.alive();
        const row = this.findRow(ref);
        return row ? readRecord(row) : null;
    }

    /** Only for authenticated agent-directory administration. Mutations still require the stored owner. */
    getById(id: string): SupervisorReviewRecord | null {
        this.alive();
        const row = getRow(this.ctx, `${DETAIL_QUERY} WHERE r.id = ?`, requireId("id", id));
        return row ? readRecord(row) : null;
    }

    list(options: { owner?: SupervisorReviewOwner; pendingOnly?: boolean; before?: number; limit?: number } = {}): SupervisorReviewSummary[] {
        this.alive();
        const owner = options.owner === undefined ? [] : [ownerJson(options.owner)];
        // A pending review has no dispatch. Skip the delivery join on that path.
        const from = options.pendingOnly
            ? `NULL AS status ${owner.length ? PENDING_SUPERVISOR_OWNER_FROM : PENDING_SUPERVISOR_FROM}`
            : `d.status FROM supervisor_reviews r LEFT JOIN supervisor_review_deliveries d ON d.review_seq = r.seq
                WHERE ${owner.length ? "r.owner_json = ?" : "1"}`;
        const before = options.before === undefined ? [] : [counter("before", options.before, 1)];
        return getRows(this.ctx, `SELECT ${SUMMARY_COLUMNS}, ${from}${before.length ? " AND r.seq < ?" : ""}
            ORDER BY r.seq DESC LIMIT ?`, ...owner, ...before, counter("limit", options.limit ?? 64, 1, 128)).map(readSummary);
    }

    countPending(owner?: SupervisorReviewOwner): number {
        this.alive();
        const scope = owner === undefined ? [] : [ownerJson(owner)];
        const from = scope.length ? PENDING_SUPERVISOR_OWNER_FROM : PENDING_SUPERVISOR_FROM;
        return columnNumber(getRow(this.ctx, `SELECT COUNT(*) AS count ${from}`, ...scope)!, "count");
    }

    open(ref: SupervisorReviewRef): SupervisorReviewRecord {
        return this.update(ref, (record) => {
            if (record.openedAt === null) {
                run(this.ctx, "UPDATE supervisor_reviews SET opened_at = ? WHERE seq = ?", this.ctx.now(), record.sequence);
            }
        });
    }

    rate(ref: SupervisorReviewRef, ratings: SupervisorReviewRatings): SupervisorReviewRecord {
        return this.update(ref, (record) => {
            if (ratings.timing !== undefined && ratings.timing !== record.timing) {
                const timing = ratings.timing === null ? null : requireEnum("timing", ratings.timing, TIMING_RATINGS);
                run(this.ctx, "UPDATE supervisor_reviews SET timing_rating = ?, timing_rated_at = ? WHERE seq = ?",
                    timing, this.ctx.now(), record.sequence);
            }
            if (ratings.advice !== undefined && ratings.advice !== record.advice) {
                const advice = ratings.advice === null ? null : requireEnum("advice", ratings.advice, ADVICE_RATINGS);
                run(this.ctx, "UPDATE supervisor_reviews SET advice_rating = ?, advice_rated_at = ? WHERE seq = ?",
                    advice, this.ctx.now(), record.sequence);
            }
        });
    }

    decide(ref: SupervisorReviewRef, input: SupervisorReviewAction): SupervisorReviewRecord {
        const action = requireEnum("action", input.action, ["confirm", "dismiss"]);
        const expectedReview = counter("expectedReviewRevision", input.expectedReviewRevision, 1);
        const expectedEvidence = requireId("expectedEvidenceRevision", input.expectedEvidenceRevision);
        let enqueued = false;
        const updated = this.update(ref, (record) => {
            if (record.evidenceRevision !== expectedEvidence) {
                throw new StoreError("stale-evidence", "The evidence revision does not match the review.");
            }
            const decision = action === "confirm" ? "confirmed" : "dismissed";
            const approvedText = input.action === "confirm" && input.approvedText !== undefined
                ? requireMessageText("approvedText", input.approvedText, 8192) : record.originalText;
            if (record.revision === expectedReview + 1 && record.decision === decision &&
                (decision === "dismissed" || record.delivery?.approvedText === approvedText)) return;
            if (record.revision !== expectedReview) {
                throw new StoreError("stale-review", "The review changed before the decision was recorded.");
            }
            if (record.decision !== "pending") throw new StoreError("review-state", "The review is no longer pending.");
            if (input.action === "confirm" && !revisionsMatch(record, input.current)) {
                this.markStale(record);
                return;
            }
            const now = this.ctx.now();
            this.setDecision(record, decision, now);
            if (decision === "confirmed") {
                run(this.ctx, `INSERT INTO supervisor_review_deliveries (review_seq, delivery_id, approved_text, status, queued_at)
                    VALUES (?, ?, ?, 'pending', ?)`, record.sequence, `supervisor:${record.id}`, approvedText, now);
                enqueued = record.owner.kind === "parent-session" && record.owner.assignmentId == null;
            }
        });
        // A nested writer leaves propagation to the cursor, which commits with its outer transaction.
        if (enqueued && this.ctx.transactionDepth === 0) hintSupervisorRecipient(this.database, updated.owner);
        return updated;
    }

    /** Apply a trusted observation of superseding evidence or Outcome. */
    invalidate(ref: SupervisorReviewRef, current: SupervisorReviewRevision): SupervisorReviewRecord {
        return this.update(ref, (record) => {
            if (!revisionsMatch(record, current)) this.markStale(record);
        });
    }

    listPendingDeliveries(options: { after?: number; limit?: number } = {}): SupervisorReviewDelivery[] {
        this.alive();
        return getRows(this.ctx, `SELECT r.seq, r.id, r.owner_json, r.outcome_revision, r.evidence_revision, d.status, ${DELIVERY_COLUMNS}
            FROM supervisor_review_deliveries d INDEXED BY supervisor_pending_deliveries JOIN supervisor_reviews r ON r.seq = d.review_seq
            WHERE d.status = 'pending' AND d.review_seq > ? ORDER BY d.review_seq LIMIT ?`,
        counter("after", options.after ?? 0), counter("limit", options.limit ?? 64, 1, 128)).map(readDelivery);
    }

    /** One primary-key lookup independent of this session's review history. */
    recipientRevision(scope: SupervisorRecipientScope): number {
        this.alive();
        const row = getRow(this.ctx, `SELECT CAST(value AS INTEGER) AS revision FROM coordinator_state
            WHERE key = 'supervisor-recipient:' || json_array(?, ?)`, scope.workspace, requireId("sessionId", scope.sessionId));
        return row ? columnNumber(row, "revision") : 0;
    }

    /** Recovery is scoped to one attached Pi session. Stale claims can still have a receipt. */
    recipientDeliveries(scope: SupervisorRecipientScope, options: { after?: number; id?: string } = {}): SupervisorReviewRecord[] {
        this.alive();
        const recipient = `r.decision = 'confirmed' AND json_extract(r.owner_json, '$.kind') = 'parent-session'
            AND json_extract(r.owner_json, '$.assignmentId') IS NULL
            AND json_extract(r.owner_json, '$.workspace') = ? AND json_extract(r.owner_json, '$.sessionId') = ?`;
        const query = `${DETAIL_QUERY} WHERE ${recipient} AND (d.status = 'pending' OR (d.status = 'stale' AND d.attempts > 0))`;
        return getRows(this.ctx, `${query}${options.id === undefined ? " AND r.seq > ? ORDER BY r.seq LIMIT 16" : " AND r.id = ?"}`,
            scope.workspace, requireId("sessionId", scope.sessionId),
            options.id === undefined ? counter("after", options.after ?? 0) : requireId("id", options.id)).map(readRecord);
    }

    /** A new attempt journals a handoff. The adapter reconciles by delivery ID before any send. */
    startDeliveryAttempt(ref: SupervisorReviewDeliveryRef, input: { attemptId: string; current: SupervisorReviewRevision }) {
        return this.startAttempt(ref, input, false);
    }

    /** An earlier attempt consumes the send grant. Only a fenced claim can be released before send. */
    claimDelivery(ref: SupervisorReviewDeliveryRef, current: SupervisorReviewRevision, writerId?: string, reserve = false):
        { started: boolean; delivery: SupervisorReviewDelivery; claimId?: string } {
        const fence = writerId === undefined ? undefined : { claimId: `${reserve ? "reserved:" : ""}${randomUUID()}`, writerId: requireId("writerId", writerId) };
        const attempt = this.startAttempt(ref, { attemptId: ref.deliveryId, current }, true, fence);
        return attempt.started && fence ? { ...attempt, claimId: fence.claimId } : attempt;
    }

    /** A reserved claim cannot send until this transition has committed. Legacy claims are already armed. */
    armSteeringClaim(ref: SupervisorReviewDeliveryRef, claim: { claimId: string; writerId: string }): string | undefined {
        const claimId = requireId("claimId", claim.claimId);
        const writerId = requireId("writerId", claim.writerId);
        if (!claimId.startsWith("reserved:")) return;
        const armedId = claimId.slice("reserved:".length);
        let armed = false;
        this.update(ref, record => {
            const delivery = this.requireDelivery(record, ref.deliveryId);
            if (delivery.status !== "pending" || delivery.attempts !== 1) return;
            armed = run(this.ctx, `UPDATE supervisor_delivery_claims SET claim_id = ?
                WHERE review_seq = ? AND claim_id = ? AND writer_id = ?`, armedId, record.sequence, claimId, writerId) > 0;
        });
        if (armed) return armedId;
    }

    hasArmedDeliveryClaim(ref: SupervisorReviewDeliveryRef, claim: { claimId: string; writerId: string }): boolean {
        const claimId = requireId("claimId", claim.claimId);
        const writerId = requireId("writerId", claim.writerId);
        if (claimId.startsWith("reserved:")) return false;
        const record = readRecord(this.requireRow(ref));
        const delivery = this.requireDelivery(record, ref.deliveryId);
        return delivery.attempts === 1 && !!getRow(this.ctx, `SELECT 1 FROM supervisor_delivery_claims
            WHERE review_seq = ? AND claim_id = ? AND writer_id = ?`, record.sequence, claimId, writerId);
    }

    /** The recipient holds the current writer fence. Only an unarmed reservation can be recovered from an older writer. */
    recoverSteeringReservation(ref: SupervisorReviewDeliveryRef, currentWriter: string): SupervisorReviewRecord {
        const writerId = requireId("writerId", currentWriter);
        return this.update(ref, record => {
            const delivery = this.requireDelivery(record, ref.deliveryId);
            if (delivery.status !== "pending" || delivery.attempts !== 1) return;
            const removed = run(this.ctx, `DELETE FROM supervisor_delivery_claims
                WHERE review_seq = ? AND writer_id != ? AND claim_id GLOB 'reserved:*'`, record.sequence, writerId);
            if (removed) this.clearDeliveryAttempt(record.sequence, delivery.deliveryId);
        });
    }

    private clearDeliveryAttempt(sequence: number, deliveryId: string) {
        run(this.ctx, "DELETE FROM supervisor_review_attempts WHERE review_seq = ? AND attempt_id = ?", sequence, deliveryId);
        run(this.ctx, "UPDATE supervisor_review_deliveries SET attempts = 0, last_attempt_at = NULL WHERE review_seq = ?", sequence);
    }

    private startAttempt(ref: SupervisorReviewDeliveryRef, input: { attemptId: string; current: SupervisorReviewRevision },
        once: boolean, fence?: { claimId: string; writerId: string }) {
        const attemptId = requireId("attemptId", input.attemptId);
        let started = false;
        const record = this.update(ref, (record) => {
            const delivery = this.requireDelivery(record, ref.deliveryId);
            if (delivery.status !== "pending") return;
            if (!revisionsMatch(record, input.current)) {
                this.markStale(record);
                return;
            }
            if (delivery.attempts !== 0 && (once || getRow(this.ctx, `SELECT 1 FROM supervisor_review_attempts
                WHERE review_seq = ? AND attempt_id = ?`, record.sequence, delivery.deliveryId))) return;
            const now = this.ctx.now();
            started = run(this.ctx, `INSERT INTO supervisor_review_attempts (review_seq, attempt_id, started_at) VALUES (?, ?, ?)
                ON CONFLICT (review_seq, attempt_id) DO NOTHING`, record.sequence, attemptId, now) > 0;
            if (started) {
                run(this.ctx, `UPDATE supervisor_review_deliveries SET attempts = attempts + 1, last_attempt_at = ? WHERE review_seq = ?`,
                    now, record.sequence);
                if (fence) run(this.ctx, `INSERT INTO supervisor_delivery_claims (review_seq, claim_id, writer_id) VALUES (?, ?, ?)`,
                    record.sequence, fence.claimId, fence.writerId);
            }
        });
        return { started, delivery: record.delivery! };
    }

    /** Only the original authenticated writer may attest that this exact claim stopped before send. */
    releaseUnsentDeliveryClaim(ref: SupervisorReviewDeliveryRef, claim: { claimId: string; writerId: string }): boolean {
        const claimId = requireId("claimId", claim.claimId);
        const writerId = requireId("writerId", claim.writerId);
        let released = false;
        this.update(ref, (record) => {
            const delivery = this.requireDelivery(record, ref.deliveryId);
            if (delivery.status !== "pending" || delivery.attempts !== 1) return;
            const removed = run(this.ctx, `DELETE FROM supervisor_review_attempts WHERE review_seq = ? AND attempt_id = ? AND EXISTS (
                SELECT 1 FROM supervisor_delivery_claims WHERE review_seq = ? AND claim_id = ? AND writer_id = ?
            )`, record.sequence, delivery.deliveryId, record.sequence, claimId, writerId);
            if (!removed) return;
            run(this.ctx, `DELETE FROM supervisor_delivery_claims WHERE review_seq = ?`, record.sequence);
            run(this.ctx, `UPDATE supervisor_review_deliveries SET attempts = 0, last_attempt_at = NULL WHERE review_seq = ?`, record.sequence);
            released = true;
        });
        return released;
    }

    /** Only the adapter that verified the recipient's durable message supplies this evidence. */
    recordDeliveryReceipt(ref: SupervisorReviewDeliveryRef, evidence: VerifiedSupervisorRecipientEvidence): SupervisorReviewDelivery {
        const recipient = ownerJson(evidence?.recipient);
        const entryId = requireId("entryId", evidence.entryId);
        const deliveredAt = counter("deliveredAt", evidence.deliveredAt);
        const approvedText = requireMessageText("approvedText", evidence.approvedText, 8192);
        const record = this.update(ref, (record) => {
            const delivery = this.requireDelivery(record, ref.deliveryId);
            if (recipient !== ownerJson(record.owner)) {
                throw new StoreError("foreign-owner", "The recipient evidence belongs to a different owner.");
            }
            if (delivery.deliveryId !== evidence.deliveryId || delivery.approvedText !== approvedText) {
                throw new StoreError("request-conflict", "The recipient evidence does not match the approved dispatch.");
            }
            if (delivery.receipt) {
                if (delivery.receipt.entryId === entryId && delivery.receipt.deliveredAt === deliveredAt) return;
                throw new StoreError("request-conflict", "A different recipient receipt is already recorded.");
            }
            if (delivery.attempts === 0 || deliveredAt < delivery.queuedAt) {
                throw new StoreError("review-state", "The recipient evidence does not follow a recorded dispatch attempt.");
            }
            // A superseded dispatch can already have crossed the recipient boundary.
            // Reconciliation preserves the historical fact without scheduling a retry.
            run(this.ctx, `UPDATE supervisor_review_deliveries SET status = 'delivered', entry_id = ?, delivered_at = ?, receipted_at = ?
                WHERE review_seq = ?`, entryId, deliveredAt, this.ctx.now(), record.sequence);
            run(this.ctx, `DELETE FROM supervisor_delivery_claims WHERE review_seq = ?`, record.sequence);
        });
        return record.delivery!;
    }

    private findRow(ref: SupervisorReviewRef) {
        const owner = ownerJson(ref.owner);
        const row = getRow(this.ctx, `${DETAIL_QUERY} WHERE r.id = ?`, requireId("id", ref.id));
        if (row && columnText(row, "owner_json") !== owner) {
            throw new StoreError("foreign-owner", "The Supervisor review belongs to a different owner.");
        }
        return row;
    }

    private requireRow(ref: SupervisorReviewRef) {
        const row = this.findRow(ref);
        if (!row) throw new StoreError("unknown-review", "The Supervisor review was not found.");
        return row;
    }

    private update(ref: SupervisorReviewRef, change: (record: SupervisorReviewRecord) => void): SupervisorReviewRecord {
        this.alive();
        return this.ctx.transaction(() => {
            change(readRecord(this.requireRow(ref)));
            return readRecord(this.requireRow(ref));
        });
    }

    private requireDelivery(record: SupervisorReviewRecord, deliveryId: string): SupervisorReviewDelivery {
        if (!record.delivery || record.delivery.deliveryId !== requireId("deliveryId", deliveryId)) {
            throw new StoreError("review-state", "The Supervisor review has no matching dispatch.");
        }
        return record.delivery;
    }

    private setDecision(record: SupervisorReviewRecord, decision: SupervisorReviewDecision, at: number) {
        run(this.ctx, "UPDATE supervisor_reviews SET decision = ?, revision = revision + 1, decided_at = ? WHERE seq = ?",
            decision, at, record.sequence);
    }

    private markStale(record: SupervisorReviewRecord) {
        if (record.decision === "pending") {
            this.setDecision(record, "stale", this.ctx.now());
        } else if (record.delivery?.status === "pending") {
            run(this.ctx, "UPDATE supervisor_review_deliveries SET status = 'stale', stale_at = ? WHERE review_seq = ?",
                this.ctx.now(), record.sequence);
        }
    }
}
