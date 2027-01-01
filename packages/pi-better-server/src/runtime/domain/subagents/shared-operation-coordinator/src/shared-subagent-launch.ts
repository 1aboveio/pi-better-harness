// Generated from packages/operation-coordinator/src/shared-subagent-launch.ts. Do not edit directly.
import { createHash, randomBytes } from "node:crypto";
import type { StatementLike, StoreContext } from "./sqlite.ts";
import type { LaunchAttempt } from "./subagent-launch.ts";
import { chargeSubagentDelegation, type SubagentDelegation } from "./subagent-delegation.ts";
import { admitSharedSubagent, installSharedSubagentAdmission, SHARED_SUBAGENT_ADMISSION, sharedSubagentAdmissionStatus,
    type SharedAdmission } from "./shared-subagent-admission.ts";
import { installSharedSubagentChanges, SHARED_SUBAGENT_CHANGE_PAGE, SHARED_SUBAGENT_NOTIFICATION_PAGE,
    type SharedSubagentChange, type SharedSubagentNotification, type SharedSubagentReceipt } from "./shared-subagent-changes.ts";

export type SharedSubagentOwner = { instance: string; pid: number; start: string };
export const SHARED_EXECUTION_CAPACITY = 32;
const INSPECTION_MS = 1000;

type Intent = { owner: string; key: string; digest: string; writer: string; result: string | null };
type Attempt = { id: string; slot: string; owner: string; key: string; data: string; outcome: string | null; stop: string | null };
type InspectionSlot = { slot: string; owner: string; key: string; digest: string; writer: SharedSubagentOwner; id: string | undefined };
type RecipientScope = { workspace: string; sessionId: string };
type GoalResult = { id: string; owner: string; outcome: string; goalId: string; endedAt: number };
const goalResultAt = "json_extract(data, '$.goalResult.endedAt')";
export const sameSharedSubagentWriter = (a: SharedSubagentOwner, b: SharedSubagentOwner) => a.instance === b.instance && a.pid === b.pid && a.start === b.start;
// The base-36 timestamp has variable width. The suffix has fixed width.
const attemptOrder = "printf('%04d', length(id)) || id";

export function installSharedSubagentJournal(context: StoreContext) {
    // Earlier journals can lack additive indexes. Check the complete catalog
    // before acquiring the writer lock for the idempotent installation.
    const missing = context.db.prepare(`
        WITH required(type, name, tbl_name) AS (VALUES
            ('table', 'shared_subagent_intents_v1', 'shared_subagent_intents_v1'),
            ('table', 'shared_subagent_attempts_v1', 'shared_subagent_attempts_v1'),
            ('table', 'shared_subagent_notifications_v1', 'shared_subagent_notifications_v1'),
            ('table', 'shared_subagent_slots_v1', 'shared_subagent_slots_v1'),
            ('table', 'shared_subagent_inspection_v1', 'shared_subagent_inspection_v1'),
            ('table', 'shared_subagent_launch_rate_v1', 'shared_subagent_launch_rate_v1'),
            ('table', 'shared_subagent_launch_queue_v1', 'shared_subagent_launch_queue_v1'),
            ('index', 'shared_subagent_attempt_intent_v1', 'shared_subagent_attempts_v1'),
            ('index', 'shared_subagent_attempt_page_v1', 'shared_subagent_attempts_v1'),
            ('index', 'shared_subagent_goal_result_v1', 'shared_subagent_attempts_v1'),
            ('index', 'shared_subagent_unresolved_conversation_v1', 'shared_subagent_attempts_v1'),
            ('index', 'shared_subagent_intent_key_v1', 'shared_subagent_intents_v1'),
            ('index', 'shared_subagent_pending_notifications_v1', 'shared_subagent_notifications_v1'),
            ('index', 'shared_subagent_unbound_v1', 'shared_subagent_slots_v1'),
            ('index', 'shared_subagent_bound_owner_v1', 'shared_subagent_slots_v1'),
            ('table', 'shared_subagent_change_source_v1', 'shared_subagent_change_source_v1'),
            ('table', 'shared_subagent_changes_v1', 'shared_subagent_changes_v1'),
            ('trigger', 'shared_subagent_changes_retention_v1', 'shared_subagent_changes_v1'),
            ('trigger', 'shared_subagent_slot_added_v1', 'shared_subagent_slots_v1'),
            ('trigger', 'shared_subagent_slot_removed_v1', 'shared_subagent_slots_v1'),
            ('trigger', 'shared_subagent_slot_changed_v1', 'shared_subagent_slots_v1'),
            ('trigger', 'shared_subagent_notification_added_v1', 'shared_subagent_notifications_v1'),
            ('trigger', 'shared_subagent_notification_removed_v1', 'shared_subagent_notifications_v1'),
            ('trigger', 'shared_subagent_notification_changed_v1', 'shared_subagent_notifications_v1'))
        SELECT 1 FROM required WHERE NOT EXISTS (
            SELECT 1 FROM main.sqlite_schema AS actual
            WHERE actual.type=required.type AND actual.name=required.name AND actual.tbl_name=required.tbl_name
        ) LIMIT 1`).get();
    if (!missing) return;
    context.transaction(() => {
        context.db.exec(`
        CREATE TABLE IF NOT EXISTS shared_subagent_intents_v1 (
            owner TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, writer TEXT NOT NULL, result TEXT,
            PRIMARY KEY(owner,key)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS shared_subagent_attempts_v1 (
            id TEXT PRIMARY KEY, slot TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, key TEXT NOT NULL,
            data TEXT NOT NULL, outcome TEXT, stop TEXT) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS shared_subagent_attempt_intent_v1 ON shared_subagent_attempts_v1(owner,key);
        CREATE INDEX IF NOT EXISTS shared_subagent_attempt_page_v1
            ON shared_subagent_attempts_v1(owner,outcome,(${attemptOrder}));
        CREATE INDEX IF NOT EXISTS shared_subagent_goal_result_v1
            ON shared_subagent_attempts_v1(owner,(${goalResultAt})) WHERE ${goalResultAt} IS NOT NULL;
        CREATE INDEX IF NOT EXISTS shared_subagent_unresolved_conversation_v1
            ON shared_subagent_attempts_v1(json_extract(data, '$.sessionId'))
            WHERE outcome IS NULL OR outcome='outcome_unknown';
        CREATE INDEX IF NOT EXISTS shared_subagent_intent_key_v1 ON shared_subagent_intents_v1(key,owner);
        CREATE TABLE IF NOT EXISTS shared_subagent_notifications_v1 (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, label TEXT NOT NULL, outcome TEXT NOT NULL,
            claimed INTEGER NOT NULL DEFAULT 0, entry TEXT) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS shared_subagent_pending_notifications_v1
            ON shared_subagent_notifications_v1(owner,id) WHERE claimed=0;
        CREATE TABLE IF NOT EXISTS shared_subagent_slots_v1 (
            slot TEXT PRIMARY KEY, owner TEXT NOT NULL, key TEXT NOT NULL, id TEXT UNIQUE) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS shared_subagent_unbound_v1 ON shared_subagent_slots_v1(owner,key) WHERE id IS NULL;
        CREATE TABLE IF NOT EXISTS shared_subagent_inspection_v1 (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), token TEXT NOT NULL, until_ms INTEGER NOT NULL);
        `);
        installSharedSubagentChanges(context);
        installSharedSubagentAdmission(context);
    });
}

/** The Background reservation table counts both kinds, including from earlier Background-only writers. */
export class SharedSubagentLaunchJournal {
    private readonly context: StoreContext;
    private readonly alive: () => void;
    private changeStatement?: StatementLike;
    private unchangedStatement?: StatementLike;
    private slotCheck?: StatementLike;
    private inspectionCheck?: StatementLike;
    private inspectionRevisionCheck?: StatementLike;
    private readonly legacyInspectionAllowed: () => boolean;

    constructor(context: StoreContext, alive: () => void, legacyInspectionAllowed: () => boolean) {
        this.legacyInspectionAllowed = legacyInspectionAllowed;
        this.context = context;
        this.alive = alive;
    }
    private get db() { this.alive(); return this.context.db; }
    private transaction<T>(body: () => T) { this.alive(); return this.context.transaction(body); }
    private intent(owner: string, key: string) {
        return this.db.prepare("SELECT * FROM shared_subagent_intents_v1 WHERE owner=? AND key=?").get(owner, key) as Intent | undefined;
    }
    private assertWriter(owner: string, key: string, writer: SharedSubagentOwner) {
        const intent = this.intent(owner, key);
        if (!intent || !sameSharedSubagentWriter(JSON.parse(intent.writer), writer)) throw new Error("stale-execution-owner: Subagent writer fence changed");
        return intent;
    }
    read(owner: string, key: string) {
        const row = this.intent(owner, key);
        if (row) return { ...row, state: row.result === null ? "accepted" : "returned",
            attempts: JSON.stringify(this.db.prepare("SELECT data FROM shared_subagent_attempts_v1 WHERE owner=? AND key=?").all(owner, key)
                .map(attempt => JSON.parse(String(attempt.data)))) };
    }
    accept(owner: string, key: string, digest: string, writer: SharedSubagentOwner, ancestry: readonly string[] = []) {
        const read = () => {
            const original = ancestry.length && this.db.prepare(`SELECT owner FROM shared_subagent_intents_v1
                WHERE key=? AND owner IN (SELECT value FROM json_each(?)) LIMIT 1`).get(key, JSON.stringify(ancestry))?.owner;
            return this.read(typeof original === "string" ? original : owner, key);
        };
        const prior = read();
        if (prior) {
            if (prior.digest !== digest) throw new Error("request-conflict: launch key has different content");
            return { ...prior, prior: true };
        }
        return this.transaction(() => {
            const prior = read();
            if (prior) {
                if (prior.digest !== digest) throw new Error("request-conflict: launch key has different content");
                return { ...prior, prior: true };
            }
            this.db.prepare("INSERT INTO shared_subagent_intents_v1 VALUES (?,?,?,?,NULL)").run(owner, key, digest, JSON.stringify(writer));
            return { ...this.read(owner, key)!, prior: false };
        });
    }
    reserve(owner: string, key: string, writer: SharedSubagentOwner, count: number) {
        if (!Number.isSafeInteger(count) || count < 1 || count > SHARED_EXECUTION_CAPACITY) return false;
        return this.transaction(() => {
            if (this.assertWriter(owner, key, writer).result !== null) throw new Error("Subagent request already returned");
            if (!this.slotsFree(count)) return false;
            this.occupy(owner, key, count);
            return true;
        });
    }
    reserveBounded(owner: string, key: string, writer: SharedSubagentOwner, count: number): SharedAdmission {
        if (!Number.isSafeInteger(count) || count < 1 || count > SHARED_SUBAGENT_ADMISSION.burst) {
            return { admitted: false, reason: "launch-rate", retryAfterMs: 0 };
        }
        return this.transaction(() => {
            if (this.assertWriter(owner, key, writer).result !== null) throw new Error("Subagent request already returned");
            // Across branches and compatible generations in the same foreground.
            const parent = JSON.stringify([writer.pid, writer.start]);
            const result = admitSharedSubagent(this.context, parent, count, this.slotsFree(count));
            if (result.admitted) this.occupy(owner, key, count);
            return result;
        });
    }
    admissionStatus() {
        this.alive();
        return sharedSubagentAdmissionStatus(this.context);
    }
    chargeDelegation(owner: string, key: string, writer: SharedSubagentOwner, delegation: SubagentDelegation, id: string, continuation: boolean) {
        return this.transaction(() => {
            if (this.assertWriter(owner, key, writer).result !== null
                || !this.db.prepare("SELECT 1 FROM shared_subagent_slots_v1 WHERE owner=? AND key=? AND id IS NULL LIMIT 1").get(owner, key)) {
                throw new Error("Subagent delegation charge requires an outstanding reservation");
            }
            return chargeSubagentDelegation(this.context, delegation, id, continuation);
        });
    }
    private slotsFree(count: number) {
        return !this.db.prepare("SELECT 1 FROM shared_background_active LIMIT 1 OFFSET ?").get(SHARED_EXECUTION_CAPACITY - count);
    }
    private occupy(owner: string, key: string, count: number) {
        const insert = this.db.prepare("INSERT INTO shared_subagent_slots_v1(slot,owner,key) VALUES (?,?,?)");
        const occupy = this.db.prepare("INSERT INTO shared_background_active(request_key) VALUES (?)");
        for (let index = 0; index < count; index++) {
            const slot = `shared-subagent-v1:${randomBytes(24).toString("hex")}`;
            insert.run(slot, owner, key);
            occupy.run(slot);
        }
    }
    private free(slot: string) {
        this.db.prepare("DELETE FROM shared_subagent_slots_v1 WHERE slot=?").run(slot);
        this.db.prepare("DELETE FROM shared_background_active WHERE request_key=?").run(slot);
    }
    release(owner: string, key: string, writer: SharedSubagentOwner, count = SHARED_EXECUTION_CAPACITY) {
        this.transaction(() => {
            this.assertWriter(owner, key, writer);
            for (const { slot } of this.db.prepare("SELECT slot FROM shared_subagent_slots_v1 WHERE owner=? AND key=? AND id IS NULL LIMIT ?").all(owner, key, count)) {
                this.free(String(slot));
            }
        });
    }
    prepare(owner: string, key: string, writer: SharedSubagentOwner, input: Omit<LaunchAttempt, "token" | "state">) {
        return this.transaction(() => {
            if (this.assertWriter(owner, key, writer).result !== null) throw new Error("Subagent request already returned");
            const slot = this.db.prepare("SELECT slot FROM shared_subagent_slots_v1 WHERE owner=? AND key=? AND id IS NULL LIMIT 1").get(owner, key)?.slot;
            if (typeof slot !== "string") throw new Error("Shared Subagent launch requires an aggregate reservation");
            const attempt: LaunchAttempt = { ...input, token: randomBytes(32).toString("hex"), state: "prepared" };
            this.db.prepare("INSERT INTO shared_subagent_attempts_v1 VALUES (?,?,?,?,?,NULL,NULL)").run(attempt.id, slot, owner, key, JSON.stringify(attempt));
            this.db.prepare("UPDATE shared_subagent_slots_v1 SET id=? WHERE slot=?").run(attempt.id, slot);
            return attempt;
        });
    }
    private row(id: string) { return this.db.prepare("SELECT * FROM shared_subagent_attempts_v1 WHERE id=?").get(id) as Attempt | undefined; }
    lookup(id: string) {
        const row = this.row(id);
        if (row) return { ...row, writer: JSON.parse(this.intent(row.owner, row.key)!.writer) as SharedSubagentOwner,
            attempt: JSON.parse(row.data) as LaunchAttempt };
    }
    list(owners: readonly string[]) {
        return this.db.prepare(`SELECT id,outcome FROM shared_subagent_attempts_v1
            WHERE owner IN (SELECT value FROM json_each(?)) ORDER BY id DESC LIMIT 100`).all(JSON.stringify(owners));
    }
    listPage(owners: readonly string[], outcomes: readonly (string | null)[], before: string | undefined, limit: number) {
        const anchor = before === undefined ? "\uffff" : `${String(before.length).padStart(4, "0")}${before}`;
        const count = Math.max(1, Math.min(101, limit));
        // Merge only bounded range seeks. Sorting all rows for the union of
        // ancestor owners would make each request grow with retained history.
        const rows = this.db.prepare(`SELECT json_extract(row.value,'$[0]') AS id, json_extract(row.value,'$[1]') AS outcome,
                json_extract(row.value,'$[2]') AS page_key
            FROM json_each(?) AS owners CROSS JOIN json_each(?) AS outcomes, json_each((
                SELECT json_group_array(json_array(page.id,page.outcome,page.page_key)) FROM (
                    SELECT id,outcome,(${attemptOrder}) AS page_key FROM shared_subagent_attempts_v1
                    WHERE owner=owners.value AND outcome IS outcomes.value AND (${attemptOrder}) < ?
                    ORDER BY page_key DESC LIMIT ?
                ) AS page
            )) AS row ORDER BY page_key DESC LIMIT ?`).all(JSON.stringify(owners), JSON.stringify(outcomes), anchor, count, count);
        return rows as { id: string; outcome: string | null }[];
    }
    hasUnresolvedConversationAttempt(sessionId: string) {
        return Boolean(this.db.prepare(`SELECT 1 FROM shared_subagent_attempts_v1
            WHERE json_extract(data, '$.sessionId')=? AND (outcome IS NULL OR outcome='outcome_unknown') LIMIT 1`).get(sessionId));
    }
    spawned(owner: string, key: string, writer: SharedSubagentOwner, id: string, pid: number, sharedSpawnStart?: string) {
        this.transaction(() => {
            this.assertWriter(owner, key, writer);
            const row = this.lookup(id);
            if (!row || row.owner !== owner || row.key !== key || row.outcome !== null || row.attempt.state !== "prepared"
                || row.attempt.writerPid && row.attempt.writerPid !== pid) throw new Error("Shared Subagent publication is ambiguous");
            const attempt = { ...row.attempt, state: "spawned", pid, sharedSpawnStart };
            this.db.prepare("UPDATE shared_subagent_attempts_v1 SET data=? WHERE id=?").run(JSON.stringify(attempt), id);
        });
    }
    finish(owner: string, key: string, writer: SharedSubagentOwner, result: unknown) {
        this.transaction(() => {
            this.assertWriter(owner, key, writer);
            this.db.prepare("UPDATE shared_subagent_intents_v1 SET result=? WHERE owner=? AND key=? AND result IS NULL").run(JSON.stringify(result), owner, key);
            this.release(owner, key, writer);
        });
    }
    refuseSpawn(id: string, writer: SharedSubagentOwner) {
        return this.transaction(() => {
            const row = this.lookup(id);
            if (!row || !sameSharedSubagentWriter(row.writer, writer) || row.attempt.state !== "prepared"
                || row.attempt.writerPid !== undefined || row.attempt.bootstrapped) return false;
            return this.settle(id, writer, "not_launched");
        });
    }
    settle(id: string, writer: SharedSubagentOwner, outcome: string, notificationLabel?: string, goalId?: string) {
        return this.transaction(() => {
            const row = this.lookup(id);
            if (!row || row.outcome !== null || !sameSharedSubagentWriter(row.writer, writer)) return false;
            if (goalId && notificationLabel === undefined) {
                this.db.prepare(`UPDATE shared_subagent_attempts_v1 SET outcome=?,data=json_set(data,'$.goalResult',json_object('goalId',?,'endedAt',?)) WHERE id=?`)
                    .run(outcome, goalId, this.context.now(), id);
            } else this.db.prepare("UPDATE shared_subagent_attempts_v1 SET outcome=? WHERE id=?").run(outcome, id);
            if (notificationLabel !== undefined) this.db.prepare(`INSERT INTO shared_subagent_notifications_v1
                (id,owner,label,outcome) VALUES (?,?,?,?)`).run(id, row.owner, notificationLabel, outcome);
            this.free(row.slot);
            return true;
        });
    }
    changePage(after: number | null) {
        const db = this.db;
        // Avoid materializing the change page on unchanged ticks. A concurrent
        // insert after this snapshot is visible to the next poll.
        if (after !== null) {
            const unchanged = this.unchangedStatement ??= db.prepare(`SELECT generation,
                (SELECT seq FROM shared_subagent_changes_v1 ORDER BY seq LIMIT 1) AS earliest
                FROM shared_subagent_change_source_v1 WHERE singleton=1
                AND COALESCE((SELECT seq FROM shared_subagent_changes_v1 ORDER BY seq DESC LIMIT 1),0)=?`);
            const source = unchanged.get(after);
            if (typeof source?.generation === "string") {
                return { generation: source.generation, latest: after, earliest: Number(source.earliest ?? 0), changes: [] };
            }
        }
        // Read the watermark, retention boundary, and page in one snapshot.
        const statement = this.changeStatement ??= db.prepare(`SELECT generation, latest, earliest, page.seq, page.kind, page.owner, page.id
            FROM shared_subagent_change_source_v1
            CROSS JOIN (SELECT (SELECT seq FROM shared_subagent_changes_v1 ORDER BY seq DESC LIMIT 1) AS latest,
                               (SELECT seq FROM shared_subagent_changes_v1 ORDER BY seq LIMIT 1) AS earliest)
            LEFT JOIN (SELECT seq,kind,owner,id FROM shared_subagent_changes_v1 WHERE seq>? ORDER BY seq LIMIT ?) AS page ON 1
            WHERE singleton=1 ORDER BY page.seq`);
        const rows = statement.all(after, SHARED_SUBAGENT_CHANGE_PAGE);
        const source = rows[0];
        if (typeof source?.generation !== "string") throw new Error("Shared Subagent change source unavailable");
        return { generation: source.generation, latest: Number(source.latest ?? 0), earliest: Number(source.earliest ?? 0),
            changes: rows.filter(row => row.seq !== null) as SharedSubagentChange[] };
    }
    visibleSlots(owners: readonly string[]) {
        return this.db.prepare(`SELECT s.owner,s.id FROM json_each(?) AS o CROSS JOIN shared_subagent_slots_v1 AS s
            INDEXED BY shared_subagent_bound_owner_v1 WHERE s.owner=o.value AND s.id IS NOT NULL`)
            .all(JSON.stringify(owners)) as { owner: string; id: string }[];
    }
    visibleSlot(owner: string, id: string) {
        return Boolean(this.db.prepare("SELECT 1 FROM shared_subagent_slots_v1 WHERE id=? AND owner=?").get(id, owner));
    }
    recentGoalResults(owners: readonly string[], after: number) {
        return this.db.prepare(`SELECT a.id,a.owner,a.outcome,json_extract(a.data,'$.goalResult.goalId') AS goalId,
            ${goalResultAt} AS endedAt FROM json_each(?) AS o CROSS JOIN shared_subagent_attempts_v1 AS a
            WHERE a.owner=o.value AND ${goalResultAt}>?`).all(JSON.stringify(owners), after) as GoalResult[];
    }
    recentGoalResult(owner: string, id: string, after: number) {
        return this.db.prepare(`SELECT id,owner,outcome,json_extract(data,'$.goalResult.goalId') AS goalId,
            ${goalResultAt} AS endedAt FROM shared_subagent_attempts_v1 WHERE id=? AND owner=? AND ${goalResultAt}>?`)
            .get(id, owner, after) as GoalResult | undefined;
    }
    pendingNotification(owner: string, id: string) {
        return this.db.prepare(`SELECT owner,id,label,outcome FROM shared_subagent_notifications_v1
            WHERE id=? AND owner=? AND claimed=0`).get(id, owner) as SharedSubagentNotification | undefined;
    }
    pendingNotificationPage(owners: readonly string[], firstAfter: string, limit: number) {
        const seek = this.db.prepare(`SELECT owner,id,label,outcome FROM shared_subagent_notifications_v1
            WHERE claimed=0 AND owner=? AND id>? ORDER BY id LIMIT ?`);
        const capacity = Math.min(limit, SHARED_SUBAGENT_NOTIFICATION_PAGE);
        const rows: SharedSubagentNotification[] = [];
        for (const [index, owner] of owners.entries()) {
            rows.push(...seek.all(owner, index === 0 ? firstAfter : "", capacity - rows.length) as SharedSubagentNotification[]);
            if (rows.length === capacity) return { rows, ownersDone: index, after: rows.at(-1)!.id };
        }
        return { rows, ownersDone: owners.length, after: "" };
    }
    claimNotification(id: string, owner: string, generation: string) {
        return this.transaction(() => Boolean(this.db.prepare(`UPDATE shared_subagent_notifications_v1 SET claimed=1
            WHERE id=? AND claimed=0 AND owner=? AND
            EXISTS (SELECT 1 FROM shared_subagent_change_source_v1 WHERE singleton=1 AND generation=?)`).run(id, owner, generation).changes));
    }
    receiptNotification(id: string, owns: (owner: string) => boolean, entry: string, generation: string): SharedSubagentReceipt {
        const read = () => this.db.prepare(`SELECT owner,entry FROM shared_subagent_notifications_v1
            WHERE id=? AND claimed=1 AND
            EXISTS (SELECT 1 FROM shared_subagent_change_source_v1 WHERE singleton=1 AND generation=?)`).get(id, generation);
        const row = read();
        if (typeof row?.owner !== "string" || !owns(row.owner)) return "unconfirmed";
        const owner = row.owner;
        if (row.entry !== null) return row.entry === entry ? "already-recorded" : "unconfirmed";
        return this.transaction(() => {
            if (this.db.prepare(`UPDATE shared_subagent_notifications_v1 SET entry=?
                WHERE id=? AND claimed=1 AND entry IS NULL AND owner=? AND
                EXISTS (SELECT 1 FROM shared_subagent_change_source_v1 WHERE singleton=1 AND generation=?)`)
                .run(entry, id, owner, generation).changes) return "recorded";
            const existing = read();
            return existing?.owner === owner && existing.entry === entry ? "already-recorded" : "unconfirmed";
        });
    }
    stop(id: string, owner: string) {
        return this.transaction(() => {
            const row = this.lookup(id);
            if (!row || row.owner !== owner) throw new Error("permission-unavailable: exact Subagent owner required");
            if (row.outcome !== null) return { status: "terminal", outcome: row.outcome };
            this.db.prepare("UPDATE shared_subagent_attempts_v1 SET stop='requested' WHERE id=? AND stop IS NULL").run(id);
            return { status: row.stop === "acting" ? "outcome_unknown" : "requested" };
        });
    }
    claimStop(id: string, writer: SharedSubagentOwner) {
        return this.transaction(() => {
            const row = this.lookup(id);
            return Boolean(row && sameSharedSubagentWriter(row.writer, writer) && row.outcome === null
                && this.db.prepare("UPDATE shared_subagent_attempts_v1 SET stop='acting' WHERE id=? AND stop='requested'").run(id).changes);
        });
    }
    ownedSlots(writer: SharedSubagentOwner) {
        return this.db.prepare(`SELECT s.id FROM shared_subagent_slots_v1 s JOIN shared_subagent_intents_v1 i USING(owner,key)
            WHERE json_extract(i.writer, '$.instance')=? AND json_extract(i.writer, '$.pid')=?
                AND json_extract(i.writer, '$.start')=?`).all(writer.instance, writer.pid, writer.start)
            .map(row => row.id as string | null);
    }
    private currentInspection(now: number) {
        // A backward wall-clock jump must not strand a claim in the future.
        const db = this.db;
        const check = this.inspectionCheck ??= db.prepare(`SELECT token FROM shared_subagent_inspection_v1 WHERE singleton=1
            AND until_ms>? AND until_ms<=?`);
        return check.get(now, now + INSPECTION_MS)?.token;
    }
    inspectionDue() {
        const db = this.db;
        const slots = this.slotCheck ??= db.prepare("SELECT 1 FROM shared_subagent_slots_v1 LIMIT 1");
        return Boolean(slots.get()) && this.currentInspection(this.context.now()) === undefined;
    }
    claimInspection(verify: () => void) {
        return this.transaction(() => {
            if (!this.legacyInspectionAllowed() || !this.inspectionDue()) return;
            verify();
            const token = randomBytes(24).toString("hex");
            this.deferInspection(token);
            return token;
        });
    }
    private deferInspection(token: string) {
        this.db.prepare(`INSERT INTO shared_subagent_inspection_v1 VALUES (1,?,?)
            ON CONFLICT(singleton) DO UPDATE SET token=excluded.token,until_ms=excluded.until_ms`)
            .run(token, this.context.now() + INSPECTION_MS);
    }
    inspectionSlots(token: string): InspectionSlot[] | undefined {
        if (this.currentInspection(this.context.now()) !== token) return;
        return this.inspectionPage("", SHARED_EXECUTION_CAPACITY, token);
    }
    private inspectionPage(after: string, limit: number, token?: string): InspectionSlot[] {
        const now = this.context.now();
        return this.db.prepare(`SELECT s.slot,s.owner,s.key,i.digest,i.writer,s.id FROM shared_subagent_slots_v1 s
            JOIN shared_subagent_intents_v1 i USING(owner,key) WHERE s.slot>? AND (? IS NULL OR EXISTS (
                SELECT 1 FROM shared_subagent_inspection_v1 WHERE singleton=1 AND token=? AND until_ms>? AND until_ms<=?
            )) ORDER BY s.slot LIMIT ?`).all(after, token ?? null, token ?? null, now, now + INSPECTION_MS, limit)
            .map(row => ({ slot: String(row.slot), owner: String(row.owner), key: String(row.key), digest: String(row.digest),
                writer: JSON.parse(String(row.writer)) as SharedSubagentOwner, id: typeof row.id === "string" ? row.id : undefined }));
    }
    inspectionRevision() {
        const db = this.db;
        const query = this.inspectionRevisionCheck ??= db.prepare("SELECT COALESCE(MAX(seq),0) AS revision FROM shared_subagent_changes_v1");
        return Number(query.get()?.revision);
    }
    scheduledInspection(limit: number, after: string) {
        if (!this.inspectionDue()) return { revision: 0, items: [] };
        const revision = this.inspectionRevision();
        const count = Math.min(limit, SHARED_EXECUTION_CAPACITY);
        const tail = this.inspectionPage(after, count);
        return { revision, items: tail.length || !after ? tail : this.inspectionPage("", count) };
    }
    /** Run inside the scheduler's fenced transaction. Keep the legacy deadline during handoff. */
    commitScheduledInspection(candidates: readonly InspectionSlot[], verify: () => void,
        absent: (owner: SharedSubagentOwner) => boolean): RecipientScope[] | undefined {
        if (!this.context.transactionDepth) throw new Error("Scheduled Subagent inspection requires an observation transaction");
        if (!this.inspectionDue()) return;
        verify();
        const scopes: RecipientScope[] = [];
        for (const slot of candidates) {
            const scope = this.recoverSlot(slot, verify, absent);
            if (scope) scopes.push(scope);
        }
        this.deferInspection(randomBytes(24).toString("hex"));
        return scopes;
    }
    recoverInspectionSlot(token: string, slot: InspectionSlot, verify: () => void, absent: (owner: SharedSubagentOwner) => boolean) {
        this.transaction(() => {
            const current = () => this.currentInspection(this.context.now()) === token;
            if (current()) this.recoverSlot(slot, verify, absent, current);
        });
    }
    private recoverSlot(slot: InspectionSlot, verify: () => void, absent: (owner: SharedSubagentOwner) => boolean, current?: () => boolean) {
        const saved = this.db.prepare(`SELECT id FROM shared_subagent_slots_v1 WHERE slot=? AND owner=? AND key=?`)
            .get(slot.slot, slot.owner, slot.key);
        if (!saved || saved.id !== (slot.id ?? null)) return;
        const intent = this.intent(slot.owner, slot.key);
        if (!intent || intent.digest !== slot.digest || !sameSharedSubagentWriter(JSON.parse(intent.writer), slot.writer)) return;
        if (!absent(slot.writer)) return;
        const row = slot.id === undefined ? undefined : this.row(slot.id);
        if (slot.id !== undefined && (!row || row.slot !== slot.slot || row.owner !== slot.owner || row.key !== slot.key || row.outcome !== null)) return;
        const child = row ? JSON.parse(row.data) as LaunchAttempt : undefined;
        const pid = child?.writerPid ?? child?.pid;
        const start = child?.sharedWriterStart ?? child?.sharedSpawnStart;
        // Bootstrap takes this same transaction lock and refuses a settled attempt.
        if (pid !== undefined && !absent({ ...slot.writer, pid, start: start ?? "" })) return;
        verify();
        if (current && !current()) return;
        if (!row) { this.free(slot.slot); return; }
        // If spawn publication was interrupted, the child cannot begin task
        // code after this settlement: bootstrap needs the same slot under lock.
        if (child?.bootstrapped && pid === undefined) return;
        if (!this.settle(row.id, slot.writer, "outcome_unknown")) return;
        const origin = (child?.launchAuthority as { owner?: RecipientScope & { branchId: string } } | undefined)?.owner;
        if (typeof origin?.workspace === "string" && typeof origin.sessionId === "string" && typeof origin.branchId === "string"
            && sharedSubagentOwnerKey(origin) === slot.owner) return { workspace: origin.workspace, sessionId: origin.sessionId };
    }
}

export const sharedSubagentOwnerKey = (owner: { workspace: string; sessionId: string; branchId: string }) =>
    createHash("sha256").update(JSON.stringify([owner.workspace, owner.sessionId, owner.branchId])).digest("hex");
