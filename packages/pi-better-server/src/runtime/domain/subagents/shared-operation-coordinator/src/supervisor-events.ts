// Generated from packages/operation-coordinator/src/supervisor-events.ts. Do not edit directly.
import { setImmediate } from "node:timers/promises";
import { columnJson, getRow, getRows, run, type StoreContext } from "./sqlite.ts";
import { SUPERVISOR_EVENT_BRANCH, SUPERVISOR_EVENT_SUBJECT, SUPERVISOR_PENDING_PUBLICATION } from "./supervisor-review-schema.ts";
import { SupervisorReviews, type SupervisorReviewOwner } from "./supervisor-reviews.ts";
import type { SupervisorWorkView } from "./supervisor-work.ts";

export type SupervisorEventScope = { workspace: string; sessionId: string };
export type SupervisorTargetLog = SupervisorEventScope & { branchId: string; entryId: string };
export type SupervisorHistoryScope = SupervisorEventScope & { subjectId: string; branch?: string };
export type SupervisorEventFilters = Partial<SupervisorEventScope> & { trigger?: string; result?: string };
export type SupervisorEffectFeedback = { behavior: "observed" | "unchanged" | "unknown"; evidence?: string; at: number };
export type SupervisorGate = {
    source: string;
    result: "skip" | "review" | "failure" | "suppressed";
    reason: string;
    mode?: "Auto" | "Decision" | "Rule";
    failure?: string;
    circuit?: { state: "closed" } | { state: "open"; until: number };
};
export type SupervisorInvestigation = {
    version: 1;
    runId: string;
    attemptId: string;
    status: "running" | "accepted" | "invalid" | "stale" | "cancelled" | "unavailable";
    targetLog?: SupervisorTargetLog;
    investigationLog?: SupervisorEventScope;
    elapsedMs?: number;
    decision?: {
        disposition: "no-action" | "insufficient-evidence" | "escalate" | "propose-steering";
        summary: string;
        evidence: string[];
        steering?: { text: string; expectedResult: string; verification: string; intervention?: "stall-diagnosis" | "scope-review" | "outcome-recovery" };
        followUp?: { earliestAt: number; reason: string; question: string; evidence: string[] };
    };
    evidence?: { id: string; source: string; target: string; toolCallId?: string; excerpt?: string; truncated?: boolean }[];
};
export type SupervisorObservation = {
    id: string;
    trigger: string;
    at: number;
    branch: string;
    evidenceEntryId?: string;
    subjectId?: string;
    outcome: string;
    outcomeRevision: string;
    evidenceRevision: string;
    settingsRevision: string;
    evidence: string;
    timing: string;
    followUpScenario?: "outcome-recovery";
    gate: SupervisorGate;
    verificationPath?: string;
    repeatedAdvice?: boolean;
    analysisMs?: number;
    effectFeedback?: SupervisorEffectFeedback;
    progress?: { entryId: string; at: number };
    investigation?: SupervisorInvestigation;
    work?: SupervisorWorkView;
    nextCheck?: SupervisorWorkView;
};

function event(row: Record<string, unknown>) {
    const { publishReview: _, ...observation } = columnJson<SupervisorObservation & { publishReview?: boolean }>(row, "observation_json")!;
    const workspace = row.workspace as string;
    const sessionId = row.session_id as string;
    const entryId = observation.evidenceEntryId ?? observation.branch;
    return {
        ...observation,
        subjectId: observation.subjectId ?? observation.outcomeRevision,
        sequence: row.seq as number,
        workspace, sessionId,
        targetLog: { workspace, sessionId, branchId: entryId, entryId } satisfies SupervisorTargetLog,
        diagnosis: row.diagnosis as string | null,
        requested: row.requested === 1,
        reviewId: row.review_id as string | null,
        missedId: row.missed_id as string | null,
    };
}
export type SupervisorEvent = ReturnType<typeof event>;

function approvedReadPath(draft: string | null, approved: string, proposed: string) {
    if (draft === approved) return proposed;
    // An edit can be verified only when it specifies one unambiguous local Markdown read.
    const action = /^read[ \t]+(`?)([a-z0-9][\w./-]{0,156}\.md)\1(?:[ \t]+only)?\.?$/i.exec(approved.trim());
    const path = action?.[2];
    if (path && path.split("/").every(part => part && part !== "." && part !== "..")) return path;
}

export class SupervisorEvents {
    private readonly ctx: StoreContext;
    private readonly alive: () => void;

    constructor(ctx: StoreContext, alive: () => void) {
        this.ctx = ctx;
        this.alive = alive;
    }

    record(scope: SupervisorEventScope, observation: SupervisorObservation) {
        this.alive();
        run(this.ctx, `INSERT INTO supervisor_events(id, workspace, session_id, trigger_type, result, observation_json)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`, observation.id, scope.workspace, scope.sessionId,
        observation.trigger, observation.gate.result, JSON.stringify(observation));
        return this.get(scope, observation.id);
    }

    get(scope: Partial<SupervisorEventScope>, id: string) {
        this.alive();
        const row = getRow(this.ctx, `SELECT * FROM supervisor_events WHERE id = ?`, id);
        if (row && (scope.workspace === undefined || scope.workspace === row.workspace) &&
            (scope.sessionId === undefined || scope.sessionId === row.session_id)) return event(row);
    }

    page(filters: SupervisorEventFilters, cursors: { before?: number; after?: number }) {
        this.alive();
        const columns = { workspace: "workspace", sessionId: "session_id", trigger: "trigger_type", result: "result" } as const;
        const scoped = (Object.keys(columns) as (keyof typeof columns)[]).filter(key => filters[key] !== undefined);
        const where = scoped.map(key => `source.${columns[key]} = ?`);
        const params = scoped.map(key => filters[key]!);
        const limit = 32;
        if (cursors.after !== undefined) {
            where.push("source.seq > ?");
            const rows = getRows(this.ctx, `SELECT e.*, source.seq AS change_seq FROM supervisor_event_changes source
                CROSS JOIN supervisor_events e ON e.seq = source.event_seq WHERE ${where.join(" AND ")}
                ORDER BY source.seq LIMIT ?`, ...params, cursors.after, limit + 1);
            const page = rows.slice(0, limit);
            return { events: [...new Map(page.map(row => [row.id, event(row)])).values()],
                cursor: (page.at(-1)?.change_seq as number | undefined) ?? cursors.after, hasMore: rows.length > limit };
        }
        // Read the watermark before the snapshot. An intervening commit can only cause an idempotent upsert on catch-up.
        const cursor = getRow(this.ctx, "SELECT COALESCE(MAX(seq), 0) AS seq FROM supervisor_event_changes")!.seq as number;
        const rows = getRows(this.ctx, `SELECT source.* FROM supervisor_events source
            ${[...where, ...(cursors.before === undefined ? [] : ["source.seq < ?"])].map((clause, index) => (index ? "AND " : "WHERE ") + clause).join(" ")}
            ORDER BY source.seq DESC LIMIT ?`, ...params, ...(cursors.before === undefined ? [] : [cursors.before]), limit + 1);
        const page = rows.slice(0, limit).map(event);
        return { events: page, cursor, nextCursor: rows.length > limit ? page.at(-1)?.sequence : undefined };
    }

    history(scope: SupervisorHistoryScope, before?: number) {
        this.alive();
        const rows = getRows(this.ctx, `SELECT * FROM supervisor_events WHERE workspace = ? AND session_id = ?
            AND ${SUPERVISOR_EVENT_SUBJECT} = ?${scope.branch === undefined ? "" : ` AND ${SUPERVISOR_EVENT_BRANCH} = ?`}
            ${before === undefined ? "" : "AND seq < ?"} ORDER BY seq DESC LIMIT 33`, scope.workspace, scope.sessionId, scope.subjectId,
        ...(scope.branch === undefined ? [] : [scope.branch]), ...(before === undefined ? [] : [before]));
        const events = rows.slice(0, 32).map(event);
        return { events, nextCursor: rows.length > 32 ? events.at(-1)?.sequence : undefined };
    }

    historyEvent(scope: SupervisorHistoryScope & { branch: string }, id: string) {
        const row = this.get(scope, id);
        if (row && row.branch === scope.branch && row.subjectId === scope.subjectId) return row;
    }

    pilotMetrics(scope: SupervisorEventScope, from: number, through: number) {
        this.alive();
        const totals = getRow(this.ctx, `WITH sample AS (
            SELECT e.trigger_type, e.diagnosis, e.missed_id, e.review_id, r.original_text, r.timing_rating,
                d.approved_text, d.entry_id AS receipt_entry_id,
                json_extract(e.observation_json, '$.repeatedAdvice') AS repeated,
                json_extract(e.observation_json, '$.progress.entryId') AS progress,
                json_extract(e.observation_json, '$.effectFeedback.behavior') AS behavior,
                json_extract(e.observation_json, '$.investigation.runId') AS run_id,
                json_extract(e.observation_json, '$.investigation.elapsedMs') AS elapsed_ms,
                json_extract(e.observation_json, '$.analysisMs') AS analysis_ms
            FROM supervisor_events e LEFT JOIN supervisor_reviews r ON r.id = e.review_id
            LEFT JOIN supervisor_review_deliveries d ON d.review_seq = r.seq
            WHERE e.workspace = ? AND e.session_id = ? AND json_extract(e.observation_json, '$.at') BETWEEN ? AND ?
        ) SELECT count(*) AS observations, count(review_id) AS reviews, count(receipt_entry_id) AS deliveries,
            count(timing_rating) FILTER (WHERE receipt_entry_id IS NOT NULL) AS timing_rated,
            count(*) FILTER (WHERE receipt_entry_id IS NOT NULL AND timing_rating = 'unnecessary') AS unnecessary,
            count(approved_text) AS confirmations, count(*) FILTER (WHERE approved_text <> original_text) AS edited,
            count(*) FILTER (WHERE trigger_type = 'commitment-followup' AND diagnosis IS NOT NULL) AS failure_diagnoses,
            count(*) FILTER (WHERE trigger_type = 'commitment-followup' AND repeated = 1) AS repeated_after_failure,
            count(missed_id) AS missed, count(progress) AS verified,
            count(*) FILTER (WHERE receipt_entry_id IS NOT NULL AND (behavior IN ('observed','unchanged') OR progress IS NOT NULL)) AS observed_outcomes,
            count(*) FILTER (WHERE receipt_entry_id IS NOT NULL AND (behavior = 'observed' OR progress IS NOT NULL)) AS observed_change,
            count(run_id) AS managed_attempts, count(elapsed_ms) AS timed_managed_attempts, coalesce(sum(elapsed_ms), 0) AS managed_ms,
            count(analysis_ms) AS timed_owner_analyses, coalesce(sum(analysis_ms), 0) AS owner_analysis_ms
            FROM sample`, scope.workspace, scope.sessionId, from, through)! as Record<string, number>;
        return {
            scope, from, through, observations: totals.observations, reviews: totals.reviews, deliveries: totals.deliveries,
            falseInterruptions: { count: totals.unnecessary, ratedDeliveries: totals.timing_rated, unratedDeliveries: totals.deliveries! - totals.timing_rated! },
            editedSuggestions: { count: totals.edited, confirmations: totals.confirmations },
            repeatedSuggestionsAfterFailure: { count: totals.repeated_after_failure, recoveryDiagnoses: totals.failure_diagnoses },
            missedReports: { count: totals.missed, observations: totals.observations, unobservedProblems: null },
            evidencedRecoveries: { count: totals.verified, deliveries: totals.deliveries, otherProgress: "unverified" },
            behavior: { changes: totals.observed_change, observedOutcomes: totals.observed_outcomes, unknown: totals.deliveries! - totals.observed_outcomes! },
            investigationCost: { managedAttempts: totals.managed_attempts, timedManagedAttempts: totals.timed_managed_attempts,
                managedElapsedMs: totals.managed_ms, timedOwnerAnalyses: totals.timed_owner_analyses, ownerAnalysisElapsedMs: totals.owner_analysis_ms },
            foregroundImpact: { deliveredMessages: totals.deliveries, addedForegroundLatencyMs: null },
        };
    }

    recordEffectFeedback(row: SupervisorEvent, feedback: SupervisorEffectFeedback) {
        this.alive();
        return this.ctx.transaction(() => {
            const current = this.get(row, row.id);
            const review = current?.reviewId && new SupervisorReviews(this.ctx, this.alive).getById(current.reviewId);
            if (!current || !review || !review.delivery?.receipt) return;
            run(this.ctx, `UPDATE supervisor_events SET observation_json = json_set(observation_json, '$.effectFeedback', json(?)) WHERE seq = ?`,
                JSON.stringify(feedback), current.sequence);
            return this.get(row, row.id);
        });
    }

    request(row: SupervisorEvent) {
        this.alive();
        run(this.ctx, `UPDATE supervisor_events SET requested = 1 WHERE seq = ? AND requested = 0 AND review_id IS NULL`, row.sequence);
    }

    startInvestigation(row: SupervisorEvent, investigation: SupervisorInvestigation) {
        this.alive();
        run(this.ctx, `UPDATE supervisor_events SET observation_json = json_set(observation_json, '$.investigation', json(?))
            WHERE seq = ? AND diagnosis IS NULL AND json_extract(observation_json, '$.investigation') IS NULL`,
            JSON.stringify(investigation), row.sequence);
    }

    /** Persist the validated decision and its publication intent before attempting the review. */
    acceptInvestigation(row: SupervisorEvent, result: SupervisorInvestigation, subjectId: string, publishReview: boolean) {
        this.alive();
        if (result.status !== "accepted" || !result.decision || publishReview && !result.decision.steering) {
            throw new Error("Invalid accepted Supervisor investigation.");
        }
        return this.ctx.transaction(() => {
            const current = this.get(row, row.id)!;
            if (current.investigation?.status !== "running" || current.investigation.attemptId !== result.attemptId ||
                current.investigation.runId !== result.runId || current.diagnosis !== null || current.reviewId) return current;
            run(this.ctx, `UPDATE supervisor_events SET diagnosis = ?, requested = 0, observation_json =
                json_set(observation_json, '$.investigation', json(?), '$.subjectId', ?, '$.publishReview', json(?)) WHERE seq = ?`,
            result.decision!.summary, JSON.stringify(result), subjectId, JSON.stringify(publishReview), current.sequence);
            return this.get(row, row.id)!;
        });
    }

    /** The stable review source key reconciles a review already created for this event. */
    publishInvestigationReview(scope: SupervisorEventScope, id: string) {
        this.alive();
        return this.ctx.transaction(() => {
            const pending = getRow(this.ctx, `SELECT * FROM supervisor_events WHERE id = ? AND workspace = ? AND session_id = ?
                AND ${SUPERVISOR_PENDING_PUBLICATION}`, id, scope.workspace, scope.sessionId);
            if (!pending) return this.get(scope, id);
            const current = event(pending);
            const steering = current.investigation?.decision?.steering;
            if (current.investigation?.status !== "accepted" || !steering) return current;
            const review = new SupervisorReviews(this.ctx, this.alive).recordReview({ ...this.source(current),
                originalText: steering.text, verification: steering.verification }).record;
            run(this.ctx, `UPDATE supervisor_events SET review_id = ? WHERE seq = ?`, review.id, current.sequence);
            return this.get(scope, id);
        });
    }

    pendingInvestigationReviews(after = 0) {
        this.alive();
        return getRows(this.ctx, `SELECT id, workspace, session_id, seq FROM supervisor_events WHERE ${SUPERVISOR_PENDING_PUBLICATION}
            AND seq > ? ORDER BY seq LIMIT 16`, after).map(row => ({ id: row.id as string, workspace: row.workspace as string,
            sessionId: row.session_id as string, sequence: row.seq as number }));
    }

    async recoverInvestigationReviews(onError: (id: string, error: unknown) => void) {
        this.alive();
        // Recover intents present at startup. Live publishers own intents accepted after this watermark.
        const newest = getRow(this.ctx, `SELECT seq FROM supervisor_events WHERE ${SUPERVISOR_PENDING_PUBLICATION} ORDER BY seq DESC LIMIT 1`);
        const through = (newest?.seq as number | undefined) ?? 0;
        let after = 0;
        while (after < through) {
            const page = this.pendingInvestigationReviews(after);
            if (!page.length) return;
            for (const pending of page) {
                if (pending.sequence > through) return;
                // A failed intent remains durable, and later intents still get a turn on this startup.
                after = pending.sequence;
                try { this.publishInvestigationReview(pending, pending.id); }
                catch (error) { onError(pending.id, error); }
            }
            if (after < through) await setImmediate();
        }
    }

    requested(scope: SupervisorEventScope, after = 0) {
        this.alive();
        return getRows(this.ctx, `SELECT * FROM supervisor_events WHERE workspace = ? AND session_id = ? AND requested = 1 AND seq > ?
            ORDER BY seq LIMIT 16`, scope.workspace, scope.sessionId, after).map(event);
    }

    diagnose(row: SupervisorEvent, diagnosis: string, draft?: { originalText: string; verification: string }, investigation?: SupervisorInvestigation, repeated = false) {
        this.alive();
        return this.ctx.transaction(() => {
            const current = this.get(row, row.id)!;
            if (current.work) return current;
            if (current.investigation && (!investigation || current.investigation.attemptId !== investigation.attemptId ||
                current.investigation.status !== "running")) return current;
            if (current.reviewId || current.diagnosis !== null && !current.requested) return current;
            const review = draft && new SupervisorReviews(this.ctx, this.alive).recordReview({ ...this.source(row), ...draft }).record;
            run(this.ctx, `UPDATE supervisor_events SET diagnosis = ?, requested = 0, review_id = ?,
                observation_json = json_patch(observation_json, json(?)) WHERE seq = ?`,
                diagnosis, review ? review.id : null, JSON.stringify({ investigation, ...(repeated && { repeatedAdvice: true }) }), current.sequence);
            return this.get(row, row.id)!;
        });
    }

    reportMissed(row: SupervisorEvent) {
        this.alive();
        return this.ctx.transaction(() => {
            const current = this.get(row, row.id)!;
            if (current.missedId) return current;
            const { record } = new SupervisorReviews(this.ctx, this.alive).recordMissedTrigger({ ...this.source(row), reason: `Reported missed ${row.trigger} trigger` });
            run(this.ctx, `UPDATE supervisor_events SET missed_id = ? WHERE seq = ?`, record.id, row.sequence);
            return this.get(row, row.id)!;
        });
    }

    private progressDelivery(row: SupervisorEvent | undefined, deliveryId: string, receiptEntryId: string) {
        if (row?.trigger !== "blocker-handoff" || !row.reviewId || !row.verificationPath) return;
        const review = new SupervisorReviews(this.ctx, this.alive).getById(row.reviewId);
        if (!review) return;
        const delivery = review.delivery;
        if (!delivery?.receipt || delivery.deliveryId !== deliveryId || delivery.receipt.entryId !== receiptEntryId) return;
        const path = approvedReadPath(review.originalText, delivery.approvedText, row.verificationPath);
        if (path) return { path, deliveredAt: delivery.receipt.deliveredAt };
    }

    progressTarget(row: SupervisorEvent, deliveryId: string, receiptEntryId: string) {
        return this.progressDelivery(row, deliveryId, receiptEntryId)?.path;
    }

    recordProgress(row: SupervisorEvent, deliveryId: string, receiptEntryId: string, path: string, progress: NonNullable<SupervisorObservation["progress"]>) {
        this.alive();
        return this.ctx.transaction(() => {
            const current = this.get(row, row.id);
            if (!current || current.progress) return current;
            const approved = this.progressDelivery(current, deliveryId, receiptEntryId);
            if (!approved || approved.path !== path || progress.entryId === receiptEntryId || progress.at < approved.deliveredAt) return current;
            run(this.ctx, `UPDATE supervisor_events SET observation_json = json_set(observation_json, '$.progress', json(?)) WHERE seq = ?`,
                JSON.stringify(progress), row.sequence);
            return this.get(row, row.id);
        });
    }

    private source(row: SupervisorEvent) {
        const owner: SupervisorReviewOwner = { kind: "parent-session", workspace: row.workspace, sessionId: row.sessionId, branchId: row.branch };
        const scenario = row.trigger === "blocker-handoff" ? "unverified-handoff" :
            row.trigger === "scope-review" || row.trigger === "commitment-followup" || row.trigger === "outcome-recovery" ? row.trigger : "stall-diagnosis";
        return { owner, scenario, subject: row.id, outcomeRevision: row.outcome,
            evidence: { revision: row.evidenceRevision, capturedAt: row.at, summary: row.evidence, links: [] },
            reason: row.trigger === "repeated-read" ? "Repeated-read stall" : `${row.trigger.charAt(0).toUpperCase()}${row.trigger.slice(1).replaceAll("-", " ")}` };
    }
}
