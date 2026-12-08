// Generated from packages/operation-coordinator/src/shared-subagent-launch.ts. Do not edit directly.
import { createHash, randomBytes } from "node:crypto";
import type { StoreContext } from "./sqlite.ts";
import type { LaunchAttempt } from "./subagent-launch.ts";

export type SharedSubagentOwner = { instance: string; pid: number; start: string };
export const SHARED_EXECUTION_CAPACITY = 32;

type Intent = { owner: string; key: string; digest: string; writer: string; result: string | null };
type Attempt = { id: string; slot: string; owner: string; key: string; data: string; outcome: string | null; stop: string | null };
const sameWriter = (a: SharedSubagentOwner, b: SharedSubagentOwner) => a.instance === b.instance && a.pid === b.pid && a.start === b.start;

export function installSharedSubagentJournal(context: StoreContext) {
    context.transaction(() => context.db.exec(`
        CREATE TABLE IF NOT EXISTS shared_subagent_intents_v1 (
            owner TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, writer TEXT NOT NULL, result TEXT,
            PRIMARY KEY(owner,key)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS shared_subagent_attempts_v1 (
            id TEXT PRIMARY KEY, slot TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, key TEXT NOT NULL,
            data TEXT NOT NULL, outcome TEXT, stop TEXT) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS shared_subagent_attempt_intent_v1 ON shared_subagent_attempts_v1(owner,key);
        CREATE TABLE IF NOT EXISTS shared_subagent_slots_v1 (
            slot TEXT PRIMARY KEY, owner TEXT NOT NULL, key TEXT NOT NULL, id TEXT UNIQUE) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS shared_subagent_unbound_v1 ON shared_subagent_slots_v1(owner,key) WHERE id IS NULL;
    `));
}

/** The Background reservation table counts both kinds, including from earlier Background-only writers. */
export class SharedSubagentLaunchJournal {
    private readonly context: StoreContext;
    private readonly alive: () => void;
    constructor(context: StoreContext, alive: () => void) {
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
        if (!intent || !sameWriter(JSON.parse(intent.writer), writer)) throw new Error("stale-execution-owner: Subagent writer fence changed");
        return intent;
    }
    read(owner: string, key: string) {
        const row = this.intent(owner, key);
        if (row) return { ...row, state: row.result === null ? "accepted" : "returned",
            attempts: JSON.stringify(this.db.prepare("SELECT data FROM shared_subagent_attempts_v1 WHERE owner=? AND key=?").all(owner, key)
                .map(attempt => JSON.parse(String(attempt.data)))) };
    }
    accept(owner: string, key: string, digest: string, writer: SharedSubagentOwner) {
        const prior = this.read(owner, key);
        if (prior) {
            if (prior.digest !== digest) throw new Error("request-conflict: launch key has different content");
            return { ...prior, prior: true };
        }
        return this.transaction(() => {
            const prior = this.read(owner, key);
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
            if (this.db.prepare("SELECT 1 FROM shared_background_active LIMIT 1 OFFSET ?").get(SHARED_EXECUTION_CAPACITY - count)) return false;
            const insert = this.db.prepare("INSERT INTO shared_subagent_slots_v1(slot,owner,key) VALUES (?,?,?)");
            const occupy = this.db.prepare("INSERT INTO shared_background_active(request_key) VALUES (?)");
            for (let index = 0; index < count; index++) {
                const slot = `shared-subagent-v1:${randomBytes(24).toString("hex")}`;
                insert.run(slot, owner, key);
                occupy.run(slot);
            }
            return true;
        });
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
    settle(id: string, writer: SharedSubagentOwner, outcome: string) {
        return this.transaction(() => {
            const row = this.lookup(id);
            if (!row || row.outcome !== null || !sameWriter(row.writer, writer)) return false;
            this.db.prepare("UPDATE shared_subagent_attempts_v1 SET outcome=? WHERE id=?").run(outcome, id);
            this.free(row.slot);
            return true;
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
            return Boolean(row && sameWriter(row.writer, writer) && row.outcome === null
                && this.db.prepare("UPDATE shared_subagent_attempts_v1 SET stop='acting' WHERE id=? AND stop='requested'").run(id).changes);
        });
    }
    active() {
        return this.db.prepare(`SELECT i.owner,i.key,i.writer,a.id FROM shared_subagent_slots_v1 s
            JOIN shared_subagent_intents_v1 i USING(owner,key) LEFT JOIN shared_subagent_attempts_v1 a ON a.id=s.id`).all()
            .map(row => ({ owner: String(row.owner), key: String(row.key), writer: JSON.parse(String(row.writer)) as SharedSubagentOwner,
                id: typeof row.id === "string" ? row.id : undefined }));
    }
    recover(owner: string, key: string, id: string | undefined, absent: (owner: SharedSubagentOwner) => boolean) {
        this.transaction(() => {
            const intent = this.intent(owner, key);
            if (!intent) return;
            const writer: SharedSubagentOwner = JSON.parse(intent.writer);
            if (!absent(writer)) return;
            if (id === undefined) { this.release(owner, key, writer); return; }
            const row = this.lookup(id);
            if (!row || row.owner !== owner || row.key !== key || row.outcome !== null) return;
            const child = row.attempt;
            const pid = child.writerPid ?? child.pid;
            const start = child.sharedWriterStart ?? child.sharedSpawnStart;
            // Bootstrap uses this same transaction lock and refuses a settled
            // attempt. A child that has yet to bootstrap cannot begin task code.
            if (pid !== undefined && !absent({ ...writer, pid, start: start ?? "" })) return;
            this.settle(id, writer, "outcome_unknown");
        });
    }
}

export const sharedSubagentOwnerKey = (owner: { workspace: string; sessionId: string; branchId: string }) =>
    createHash("sha256").update(JSON.stringify([owner.workspace, owner.sessionId, owner.branchId])).digest("hex");
