// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/supervisor-work.ts. Do not edit directly.
// Generated from packages/operation-coordinator/src/supervisor-work.ts. Do not edit directly.
import { randomUUID } from "node:crypto";
import { columnJson, getRow, getRows, run } from "./sqlite.domain.mjs";
import { SupervisorEvents } from "./supervisor-events.domain.mjs";
import { SUPERVISOR_ACCEPTED_FINDING, SUPERVISOR_EVENT_SCOPE_REVISION, SUPERVISOR_EVENT_SUBJECT } from "./supervisor-review-schema.domain.mjs";
const leaseMs = 10_000;
const lifetimeMs = 24 * 60 * 60_000;
// Charge the managed launch ceiling before dispatch, including ambiguous attempts.
const attemptsPerChain = 3;
export const supervisorLaunchBudget = { modelRounds: 8, toolCalls: 16 };
export const supervisorWorkBatch = 8;
export const SUPERVISOR_WORK_DDL = [
    `CREATE TABLE IF NOT EXISTS supervisor_work (
        id TEXT PRIMARY KEY REFERENCES supervisor_events(id), chain TEXT NOT NULL, parent TEXT UNIQUE,
        session_file TEXT NOT NULL, question TEXT, reason TEXT NOT NULL, due INTEGER NOT NULL, expires INTEGER NOT NULL,
        ready INTEGER NOT NULL, fence INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_until INTEGER,
        status TEXT NOT NULL DEFAULT 'queued', detail TEXT, slot INTEGER NOT NULL DEFAULT 0,
        CHECK(status IN ('queued','running','ran','failed','expired','cancelled'))
    )`,
    `CREATE INDEX IF NOT EXISTS supervisor_work_ready ON supervisor_work(ready, id) WHERE status IN ('queued','running')`,
    `CREATE TABLE IF NOT EXISTS supervisor_work_attempts (
        work TEXT NOT NULL REFERENCES supervisor_work(id), slot INTEGER NOT NULL, chain TEXT NOT NULL,
        branch TEXT NOT NULL, launch_json TEXT, PRIMARY KEY(work, slot)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS supervisor_work_attempts_chain ON supervisor_work_attempts(chain)`,
    `CREATE TABLE IF NOT EXISTS supervisor_current_finding (
        workspace TEXT NOT NULL, session_id TEXT NOT NULL, subject TEXT NOT NULL, revision TEXT NOT NULL,
        event_id TEXT NOT NULL, PRIMARY KEY(workspace, session_id, subject, revision)
    ) WITHOUT ROWID`,
    `CREATE TRIGGER IF NOT EXISTS supervisor_finding_accepted AFTER UPDATE OF observation_json ON supervisor_events
        WHEN json_extract(NEW.observation_json, '$.investigation.status') = 'accepted'
        AND json_extract(OLD.observation_json, '$.investigation.status') IS NOT 'accepted' BEGIN
        INSERT INTO supervisor_current_finding VALUES(NEW.workspace, NEW.session_id, COALESCE(json_extract(NEW.observation_json, '$.subjectId'), json_extract(NEW.observation_json, '$.outcomeRevision')),
            json_extract(NEW.observation_json, '$.outcomeRevision'), NEW.id)
        ON CONFLICT(workspace, session_id, subject, revision) DO UPDATE SET event_id=excluded.event_id;
    END`,
];
const pending = "status IN ('queued','running')";
const normalize = (question) => question.trim().replace(/\s+/g, " ").toLowerCase();
export class SupervisorWork {
    events;
    ctx;
    alive;
    constructor(ctx, alive) {
        this.ctx = ctx;
        this.alive = alive;
        this.events = new SupervisorEvents(ctx, alive);
    }
    enqueue(event, sessionFile, subjectId) {
        this.alive();
        return this.ctx.transaction(() => {
            const existing = this.view(event.id);
            if (existing)
                return existing;
            const current = this.events.get(event, event.id);
            if (!current || current.investigation || current.diagnosis !== null || current.reviewId)
                return;
            const now = this.ctx.now();
            run(this.ctx, "UPDATE supervisor_events SET observation_json=json_set(observation_json,'$.subjectId',?) WHERE id=?", subjectId, event.id);
            return this.insert(event.id, event.id, null, sessionFile, null, event.gate.reason, now, now + lifetimeMs);
        });
    }
    insert(id, chain, parent, file, question, reason, due, expires) {
        run(this.ctx, `INSERT INTO supervisor_work(id, chain, parent, session_file, question, reason, due, expires, ready)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, chain, parent, file, question, reason, due, expires, Math.min(due, expires));
        return this.project(id);
    }
    view(id) {
        this.alive();
        return getRow(this.ctx, "SELECT id, due, expires, parent, reason, question, status, detail FROM supervisor_work WHERE id=?", id);
    }
    project(id) {
        const view = this.view(id);
        const write = (eventId, key) => run(this.ctx, "UPDATE supervisor_events SET observation_json=json_set(observation_json,?,json(?)) WHERE id=?", key, JSON.stringify(view), eventId);
        write(id, "$.work");
        if (view.parent)
            write(view.parent, "$.nextCheck");
        return view;
    }
    nextAt(scopes) {
        this.alive();
        if (scopes?.length === 0)
            return;
        return getRow(this.ctx, `SELECT ready FROM supervisor_work WHERE ${pending} ${scopeFilter(scopes)} ORDER BY ready,id LIMIT 1`, ...scopeArgs(scopes))?.ready;
    }
    claim(owner, only, scopes) {
        this.alive();
        if (scopes?.length === 0)
            return;
        const candidate = () => getRow(this.ctx, `SELECT * FROM supervisor_work WHERE ${pending} AND ready<=?
            ${only === undefined ? "" : "AND id=?"} ${scopeFilter(scopes)} ORDER BY ready,id LIMIT 1`, this.ctx.now(), ...(only === undefined ? [] : [only]), ...scopeArgs(scopes));
        if (!candidate())
            return;
        return this.ctx.transaction(() => {
            const row = candidate();
            if (!row)
                return;
            const { id, fence, parent } = row;
            const until = this.ctx.now() + leaseMs;
            run(this.ctx, "UPDATE supervisor_work SET owner=?, fence=?, lease_until=?, ready=?, status='running' WHERE id=?", owner, fence + 1, until, until, id);
            if (row.status !== "running")
                this.project(id);
            return { id, owner, fence: fence + 1, event: this.events.get({}, id), sessionFile: row.session_file,
                parent, question: row.question, expires: row.expires };
        });
    }
    owned(claim) {
        this.alive();
        return getRow(this.ctx, `SELECT * FROM supervisor_work WHERE id=? AND status='running' AND owner=? AND fence=? AND lease_until>?`, claim.id, claim.owner, claim.fence, this.ctx.now());
    }
    check(claim) {
        if (!this.owned(claim))
            return "lost";
        if (claim.expires <= this.ctx.now())
            return "expired";
        const { workspace, sessionId, subjectId, outcomeRevision, sequence } = claim.event;
        if (claim.parent) {
            const current = getRow(this.ctx, `SELECT event_id FROM supervisor_current_finding WHERE workspace=? AND session_id=? AND subject=? AND revision=?`, workspace, sessionId, subjectId, outcomeRevision);
            if (current?.event_id !== claim.parent)
                return "superseded";
        }
        else {
            // A late result for an older observation cannot hide a newer accepted finding.
            const newer = getRow(this.ctx, `SELECT 1 FROM supervisor_events WHERE workspace=? AND session_id=? AND ${SUPERVISOR_EVENT_SUBJECT}=?
                AND ${SUPERVISOR_EVENT_SCOPE_REVISION}=? AND seq>? AND ${SUPERVISOR_ACCEPTED_FINDING} LIMIT 1`, workspace, sessionId, subjectId, outcomeRevision, sequence);
            if (newer)
                return "superseded";
        }
        return "current";
    }
    renew(claim) {
        this.alive();
        const now = this.ctx.now(), until = now + leaseMs;
        return !!run(this.ctx, `UPDATE supervisor_work SET lease_until=?, ready=?
            WHERE id=? AND owner=? AND fence=? AND status='running' AND lease_until>? AND expires>?`, until, until, claim.id, claim.owner, claim.fence, now, now);
    }
    attempt(claim) {
        const row = this.owned(claim);
        if (!row)
            return;
        const saved = getRow(this.ctx, "SELECT * FROM supervisor_work_attempts WHERE work=? AND slot=?", claim.id, row.slot);
        if (saved)
            return { slot: saved.slot, branch: saved.branch, launch: columnJson(saved, "launch_json") };
    }
    reserve(claim, branch, previous) {
        return this.ctx.transaction(() => {
            if (this.check(claim) !== "current")
                return;
            const row = this.owned(claim);
            const attempt = this.attempt(claim);
            if (attempt && attempt.slot !== previous)
                return attempt;
            const count = getRow(this.ctx, "SELECT count(*) AS n FROM supervisor_work_attempts WHERE chain=?", row.chain).n;
            if (count >= attemptsPerChain)
                return;
            const slot = row.slot + 1;
            run(this.ctx, "INSERT INTO supervisor_work_attempts(work, slot, chain, branch) VALUES (?, ?, ?, ?)", claim.id, slot, row.chain, branch);
            run(this.ctx, "UPDATE supervisor_work SET slot=? WHERE id=?", slot, claim.id);
            return { slot, branch, launch: undefined };
        });
    }
    recordLaunch(claim, slot, launch) {
        return this.ctx.transaction(() => {
            const current = this.attempt(claim);
            if (this.check(claim) !== "current" || current?.slot !== slot)
                return false;
            if (current.launch)
                return current.launch.runId === launch.runId && current.launch.attemptId === launch.attemptId;
            run(this.ctx, "UPDATE supervisor_work_attempts SET launch_json=? WHERE work=? AND slot=?", JSON.stringify(launch), claim.id, slot);
            const investigation = { version: 1, runId: launch.runId, attemptId: launch.attemptId, status: "running" };
            run(this.ctx, "UPDATE supervisor_events SET observation_json=json_set(observation_json,'$.investigation',json(?)) WHERE id=?", JSON.stringify(investigation), claim.id);
            return true;
        });
    }
    defer(claim, ms) {
        return this.ctx.transaction(() => {
            if (!this.owned(claim))
                return;
            // Keep the in-progress projection and original attempt for handoff.
            run(this.ctx, "UPDATE supervisor_work SET owner=NULL,lease_until=NULL,ready=min(expires,?) WHERE id=?", this.ctx.now() + ms, claim.id);
        });
    }
    isLatestFence(claim) {
        this.alive();
        return !!getRow(this.ctx, `SELECT 1 FROM supervisor_work WHERE id=? AND fence=?
            AND (status NOT IN ('queued','running') OR (owner=? AND lease_until>?))`, claim.id, claim.fence, claim.owner, this.ctx.now());
    }
    cancel(id) {
        this.alive();
        this.ctx.transaction(() => {
            if (getRow(this.ctx, `SELECT 1 FROM supervisor_work WHERE id=? AND ${pending}`, id))
                this.complete(id, "cancelled", "Investigation cancelled by the owner");
        });
    }
    finish(claim, status, detail, result) {
        return this.ctx.transaction(() => {
            if (!this.owned(claim))
                return;
            this.complete(claim.id, status, detail, result);
            return this.events.get({}, claim.id);
        });
    }
    complete(id, status, detail, result) {
        run(this.ctx, "UPDATE supervisor_work SET status=?,detail=?,owner=NULL,lease_until=NULL WHERE id=?", status, detail, id);
        if (status !== "ran") {
            run(this.ctx, `UPDATE supervisor_events SET requested=0, diagnosis=?, observation_json = CASE
                WHEN ? IS NOT NULL THEN json_set(observation_json,'$.investigation',json(?))
                WHEN json_extract(observation_json,'$.investigation.status') = 'running' THEN json_set(observation_json,'$.investigation.status',?)
                ELSE observation_json END WHERE id=?`, detail, result?.status ?? null, result ? JSON.stringify(result) : null, status === "cancelled" ? "cancelled" : "unavailable", id);
        }
        this.project(id);
    }
    accept(claim, result, publishReview) {
        return this.ctx.transaction(() => {
            if (this.check(claim) !== "current")
                return;
            const launch = this.attempt(claim)?.launch;
            if (launch?.runId !== result.runId || launch.attemptId !== result.attemptId)
                return;
            const saved = this.events.acceptInvestigation(claim.event, result, claim.event.subjectId, publishReview);
            if (saved.investigation?.status !== "accepted")
                return;
            this.complete(claim.id, "ran", null);
            const follow = result.decision?.followUp;
            if (follow && (!claim.question || normalize(follow.question) === normalize(claim.question))) {
                const chain = getRow(this.ctx, "SELECT chain FROM supervisor_work WHERE id=?", claim.id).chain;
                const used = getRow(this.ctx, "SELECT count(*) AS n FROM supervisor_work_attempts WHERE chain=?", chain).n;
                const now = this.ctx.now(), due = Math.max(now, follow.earliestAt);
                const id = `check:${randomUUID()}`;
                this.events.record(saved, { id, at: now, trigger: "follow-up", branch: saved.branch, subjectId: saved.subjectId,
                    outcome: saved.outcome, outcomeRevision: saved.outcomeRevision, settingsRevision: saved.settingsRevision,
                    evidence: follow.reason, evidenceRevision: saved.evidenceRevision, timing: "One-shot check",
                    gate: { source: "Policy", result: "review", reason: follow.reason } });
                this.insert(id, chain, claim.id, claim.sessionFile, follow.question, follow.reason, due, claim.expires);
                if (used >= attemptsPerChain)
                    this.complete(id, "cancelled", "Investigation chain budget exhausted");
                else if (due >= claim.expires)
                    this.complete(id, "expired", "Check falls outside the investigation expiry");
            }
            return this.events.get(saved, saved.id);
        });
    }
    attempts(id) {
        this.alive();
        return getRows(this.ctx, "SELECT slot,branch,launch_json FROM supervisor_work_attempts WHERE work=? ORDER BY slot", id)
            .map(row => ({ slot: row.slot, branch: row.branch, launch: columnJson(row, "launch_json") }));
    }
}
function scopeFilter(scopes) {
    return scopes === undefined ? "" : `AND EXISTS (SELECT 1 FROM supervisor_events e JOIN json_each(?) s
        ON e.workspace=json_extract(s.value,'$.workspace') AND e.session_id=json_extract(s.value,'$.sessionId')
        WHERE e.id=supervisor_work.id)`;
}
function scopeArgs(scopes) {
    return scopes === undefined ? [] : [JSON.stringify(scopes)];
}
