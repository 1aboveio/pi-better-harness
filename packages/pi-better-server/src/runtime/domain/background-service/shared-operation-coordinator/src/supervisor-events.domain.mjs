// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/supervisor-events.ts. Do not edit directly.
// Generated from packages/operation-coordinator/src/supervisor-events.ts. Do not edit directly.
import { setImmediate } from "node:timers/promises";
import { columnJson, getRow, getRows, run } from "./sqlite.domain.mjs";
import { SUPERVISOR_EVENT_BRANCH, SUPERVISOR_EVENT_SUBJECT, SUPERVISOR_PENDING_PUBLICATION } from "./supervisor-review-schema.domain.mjs";
import { SupervisorReviews } from "./supervisor-reviews.domain.mjs";
function event(row) {
    const { publishReview: _, ...observation } = columnJson(row, "observation_json");
    return {
        ...observation,
        subjectId: observation.subjectId ?? observation.outcomeRevision,
        sequence: row.seq,
        workspace: row.workspace,
        sessionId: row.session_id,
        diagnosis: row.diagnosis,
        requested: row.requested === 1,
        reviewId: row.review_id,
        missedId: row.missed_id,
    };
}
function approvedReadPath(draft, approved, proposed) {
    if (draft === approved)
        return proposed;
    // An edit can be verified only when it specifies one unambiguous local Markdown read.
    const action = /^read[ \t]+(`?)([a-z0-9][\w./-]{0,156}\.md)\1(?:[ \t]+only)?\.?$/i.exec(approved.trim());
    const path = action?.[2];
    if (path && path.split("/").every(part => part && part !== "." && part !== ".."))
        return path;
}
export class SupervisorEvents {
    ctx;
    alive;
    constructor(ctx, alive) {
        this.ctx = ctx;
        this.alive = alive;
    }
    record(scope, observation) {
        this.alive();
        run(this.ctx, `INSERT INTO supervisor_events(id, workspace, session_id, trigger_type, result, observation_json)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`, observation.id, scope.workspace, scope.sessionId, observation.trigger, observation.gate.result, JSON.stringify(observation));
        return this.get(scope, observation.id);
    }
    get(scope, id) {
        this.alive();
        const row = getRow(this.ctx, `SELECT * FROM supervisor_events WHERE id = ?`, id);
        if (row && (scope.workspace === undefined || scope.workspace === row.workspace) &&
            (scope.sessionId === undefined || scope.sessionId === row.session_id))
            return event(row);
    }
    page(filters, cursors) {
        this.alive();
        const columns = { workspace: "workspace", sessionId: "session_id", trigger: "trigger_type", result: "result" };
        const scoped = Object.keys(columns).filter(key => filters[key] !== undefined);
        const where = scoped.map(key => `source.${columns[key]} = ?`);
        const params = scoped.map(key => filters[key]);
        const limit = 32;
        if (cursors.after !== undefined) {
            where.push("source.seq > ?");
            const rows = getRows(this.ctx, `SELECT e.*, source.seq AS change_seq FROM supervisor_event_changes source
                CROSS JOIN supervisor_events e ON e.seq = source.event_seq WHERE ${where.join(" AND ")}
                ORDER BY source.seq LIMIT ?`, ...params, cursors.after, limit + 1);
            const page = rows.slice(0, limit);
            return { events: [...new Map(page.map(row => [row.id, event(row)])).values()],
                cursor: page.at(-1)?.change_seq ?? cursors.after, hasMore: rows.length > limit };
        }
        // Read the watermark before the snapshot. An intervening commit can only cause an idempotent upsert on catch-up.
        const cursor = getRow(this.ctx, "SELECT COALESCE(MAX(seq), 0) AS seq FROM supervisor_event_changes").seq;
        const rows = getRows(this.ctx, `SELECT source.* FROM supervisor_events source
            ${[...where, ...(cursors.before === undefined ? [] : ["source.seq < ?"])].map((clause, index) => (index ? "AND " : "WHERE ") + clause).join(" ")}
            ORDER BY source.seq DESC LIMIT ?`, ...params, ...(cursors.before === undefined ? [] : [cursors.before]), limit + 1);
        const page = rows.slice(0, limit).map(event);
        return { events: page, cursor, nextCursor: rows.length > limit ? page.at(-1)?.sequence : undefined };
    }
    history(scope, before) {
        this.alive();
        const rows = getRows(this.ctx, `SELECT * FROM supervisor_events WHERE workspace = ? AND session_id = ?
            AND ${SUPERVISOR_EVENT_SUBJECT} = ?${scope.branch === undefined ? "" : ` AND ${SUPERVISOR_EVENT_BRANCH} = ?`}
            ${before === undefined ? "" : "AND seq < ?"} ORDER BY seq DESC LIMIT 33`, scope.workspace, scope.sessionId, scope.subjectId, ...(scope.branch === undefined ? [] : [scope.branch]), ...(before === undefined ? [] : [before]));
        const events = rows.slice(0, 32).map(event);
        return { events, nextCursor: rows.length > 32 ? events.at(-1)?.sequence : undefined };
    }
    historyEvent(scope, id) {
        const row = this.get(scope, id);
        if (row && row.branch === scope.branch && row.subjectId === scope.subjectId)
            return row;
    }
    request(row) {
        this.alive();
        run(this.ctx, `UPDATE supervisor_events SET requested = 1 WHERE seq = ? AND requested = 0 AND review_id IS NULL`, row.sequence);
    }
    startInvestigation(row, investigation) {
        this.alive();
        run(this.ctx, `UPDATE supervisor_events SET observation_json = json_set(observation_json, '$.investigation', json(?))
            WHERE seq = ? AND diagnosis IS NULL AND json_extract(observation_json, '$.investigation') IS NULL`, JSON.stringify(investigation), row.sequence);
    }
    /** Persist the validated decision and its publication intent before attempting the review. */
    acceptInvestigation(row, result, subjectId, publishReview) {
        this.alive();
        if (result.status !== "accepted" || !result.decision || publishReview && !result.decision.steering) {
            throw new Error("Invalid accepted Supervisor investigation.");
        }
        return this.ctx.transaction(() => {
            const current = this.get(row, row.id);
            if (current.investigation?.status !== "running" || current.investigation.attemptId !== result.attemptId ||
                current.investigation.runId !== result.runId || current.diagnosis !== null || current.reviewId)
                return current;
            run(this.ctx, `UPDATE supervisor_events SET diagnosis = ?, requested = 0, observation_json =
                json_set(observation_json, '$.investigation', json(?), '$.subjectId', ?, '$.publishReview', json(?)) WHERE seq = ?`, result.decision.summary, JSON.stringify(result), subjectId, JSON.stringify(publishReview), current.sequence);
            return this.get(row, row.id);
        });
    }
    /** The stable review source key reconciles a review already created for this event. */
    publishInvestigationReview(scope, id) {
        this.alive();
        return this.ctx.transaction(() => {
            const pending = getRow(this.ctx, `SELECT * FROM supervisor_events WHERE id = ? AND workspace = ? AND session_id = ?
                AND ${SUPERVISOR_PENDING_PUBLICATION}`, id, scope.workspace, scope.sessionId);
            if (!pending)
                return this.get(scope, id);
            const current = event(pending);
            const steering = current.investigation?.decision?.steering;
            if (current.investigation?.status !== "accepted" || !steering)
                return current;
            const review = new SupervisorReviews(this.ctx, this.alive).recordReview({ ...this.source(current),
                originalText: steering.text, verification: steering.verification }).record;
            run(this.ctx, `UPDATE supervisor_events SET review_id = ? WHERE seq = ?`, review.id, current.sequence);
            return this.get(scope, id);
        });
    }
    pendingInvestigationReviews(after = 0) {
        this.alive();
        return getRows(this.ctx, `SELECT id, workspace, session_id, seq FROM supervisor_events WHERE ${SUPERVISOR_PENDING_PUBLICATION}
            AND seq > ? ORDER BY seq LIMIT 16`, after).map(row => ({ id: row.id, workspace: row.workspace,
            sessionId: row.session_id, sequence: row.seq }));
    }
    async recoverInvestigationReviews(onError) {
        this.alive();
        // Recover intents present at startup. Live publishers own intents accepted after this watermark.
        const newest = getRow(this.ctx, `SELECT seq FROM supervisor_events WHERE ${SUPERVISOR_PENDING_PUBLICATION} ORDER BY seq DESC LIMIT 1`);
        const through = newest?.seq ?? 0;
        let after = 0;
        while (after < through) {
            const page = this.pendingInvestigationReviews(after);
            if (!page.length)
                return;
            for (const pending of page) {
                if (pending.sequence > through)
                    return;
                // A failed intent remains durable, and later intents still get a turn on this startup.
                after = pending.sequence;
                try {
                    this.publishInvestigationReview(pending, pending.id);
                }
                catch (error) {
                    onError(pending.id, error);
                }
            }
            if (after < through)
                await setImmediate();
        }
    }
    requested(scope, after = 0) {
        this.alive();
        return getRows(this.ctx, `SELECT * FROM supervisor_events WHERE workspace = ? AND session_id = ? AND requested = 1 AND seq > ?
            ORDER BY seq LIMIT 16`, scope.workspace, scope.sessionId, after).map(event);
    }
    diagnose(row, diagnosis, draft, investigation) {
        this.alive();
        return this.ctx.transaction(() => {
            const current = this.get(row, row.id);
            if (current.work)
                return current;
            if (current.investigation && (!investigation || current.investigation.attemptId !== investigation.attemptId ||
                current.investigation.status !== "running"))
                return current;
            if (current.reviewId || current.diagnosis !== null && !current.requested)
                return current;
            const review = draft && new SupervisorReviews(this.ctx, this.alive).recordReview({ ...this.source(row), ...draft }).record;
            run(this.ctx, `UPDATE supervisor_events SET diagnosis = ?, requested = 0, review_id = ?,
                observation_json = CASE WHEN ? IS NULL THEN observation_json ELSE json_set(observation_json, '$.investigation', json(?)) END WHERE seq = ?`, diagnosis, review ? review.id : null, investigation ? investigation.status : null, investigation ? JSON.stringify(investigation) : null, row.sequence);
            return this.get(row, row.id);
        });
    }
    reportMissed(row) {
        this.alive();
        return this.ctx.transaction(() => {
            const current = this.get(row, row.id);
            if (current.missedId)
                return current;
            const { record } = new SupervisorReviews(this.ctx, this.alive).recordMissedTrigger({ ...this.source(row), reason: `Reported missed ${row.trigger} trigger` });
            run(this.ctx, `UPDATE supervisor_events SET missed_id = ? WHERE seq = ?`, record.id, row.sequence);
            return this.get(row, row.id);
        });
    }
    progressDelivery(row, deliveryId, receiptEntryId) {
        if (row?.trigger !== "blocker-handoff" || !row.reviewId || !row.verificationPath)
            return;
        const review = new SupervisorReviews(this.ctx, this.alive).getById(row.reviewId);
        if (!review)
            return;
        const delivery = review.delivery;
        if (!delivery?.receipt || delivery.deliveryId !== deliveryId || delivery.receipt.entryId !== receiptEntryId)
            return;
        const path = approvedReadPath(review.originalText, delivery.approvedText, row.verificationPath);
        if (path)
            return { path, deliveredAt: delivery.receipt.deliveredAt };
    }
    progressTarget(row, deliveryId, receiptEntryId) {
        return this.progressDelivery(row, deliveryId, receiptEntryId)?.path;
    }
    recordProgress(row, deliveryId, receiptEntryId, path, progress) {
        this.alive();
        return this.ctx.transaction(() => {
            const current = this.get(row, row.id);
            if (!current || current.progress)
                return current;
            const approved = this.progressDelivery(current, deliveryId, receiptEntryId);
            if (!approved || approved.path !== path || progress.entryId === receiptEntryId || progress.at < approved.deliveredAt)
                return current;
            run(this.ctx, `UPDATE supervisor_events SET observation_json = json_set(observation_json, '$.progress', json(?)) WHERE seq = ?`, JSON.stringify(progress), row.sequence);
            return this.get(row, row.id);
        });
    }
    source(row) {
        const owner = { kind: "parent-session", workspace: row.workspace, sessionId: row.sessionId, branchId: row.branch };
        return { owner, scenario: row.trigger === "blocker-handoff" ? "unverified-handoff" : "stall-diagnosis", subject: row.id, outcomeRevision: row.outcome,
            evidence: { revision: row.evidenceRevision, capturedAt: row.at, summary: row.evidence, links: [] },
            reason: row.trigger === "repeated-read" ? "Repeated-read stall" : `${row.trigger.charAt(0).toUpperCase()}${row.trigger.slice(1).replaceAll("-", " ")}` };
    }
}
