// Generated from packages/operation-coordinator/src/shared-subagent-admission.ts. Do not edit directly.
import type { StoreContext } from "./sqlite.ts";

export const SHARED_SUBAGENT_ADMISSION = {
    burst: 32,
    startsPerSecond: 12,
    queueLimit: 32,
    ticketMs: 5000,
    retryMs: 250,
} as const;

export type SharedAdmission = { admitted: true } | {
    admitted: false;
    reason: "execution-slots" | "launch-rate" | "owner-queue" | "queue-full";
    retryAfterMs: number;
};

export function installSharedSubagentAdmission({ db }: StoreContext) {
    db.exec(`CREATE TABLE IF NOT EXISTS shared_subagent_launch_rate_v1 (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), balance INTEGER NOT NULL,
        sampled_ms INTEGER NOT NULL, starts INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shared_subagent_launch_queue_v1 (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, parent TEXT NOT NULL UNIQUE, expires_ms INTEGER NOT NULL);`);
}

/** Retry tickets represent demand only. They occupy neither a worker slot nor a host request. */
export function admitSharedSubagent(context: StoreContext, parent: string, count: number, free: boolean): SharedAdmission {
    if (!context.transactionDepth) throw new Error("Shared Subagent admission requires a slot transaction");
    const { db } = context;
    const now = context.now();
    const { burst, startsPerSecond, queueLimit, ticketMs, retryMs } = SHARED_SUBAGENT_ADMISSION;
    // Millitokens allow refill without rounding away the remainder on each request.
    const saved = db.prepare("SELECT balance,sampled_ms FROM shared_subagent_launch_rate_v1 WHERE singleton=1").get();
    const previousSample = Number(saved?.sampled_ms ?? now);
    // Preserve spent tokens on a clock rollback, but rebase even a refused
    // reservation so a replacement owner can refill from the corrected time.
    if (now < previousSample) db.prepare("UPDATE shared_subagent_launch_rate_v1 SET sampled_ms=? WHERE singleton=1").run(now);
    const balance = Math.min(burst * 1000, Number(saved?.balance ?? burst * 1000)
        + Math.max(0, now - previousSample) * startsPerSecond);
    db.prepare("DELETE FROM shared_subagent_launch_queue_v1 WHERE expires_ms<=? OR expires_ms>?").run(now, now + ticketMs);
    const first = db.prepare("SELECT parent FROM shared_subagent_launch_queue_v1 ORDER BY seq LIMIT 1").get()?.parent;
    const needed = count * 1000;
    if ((first === undefined || first === parent) && free && balance >= needed) {
        db.prepare(`INSERT INTO shared_subagent_launch_rate_v1 VALUES (1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET
            balance=excluded.balance,sampled_ms=excluded.sampled_ms,starts=starts+excluded.starts`).run(balance - needed, now, count);
        if (first === parent) db.prepare("DELETE FROM shared_subagent_launch_queue_v1 WHERE parent=?").run(parent);
        return { admitted: true };
    }
    // A retry renews the inactivity deadline without assigning a new FIFO position.
    const renewed = db.prepare("UPDATE shared_subagent_launch_queue_v1 SET expires_ms=? WHERE parent=?").run(now + ticketMs, parent);
    if (!renewed.changes) {
        if (db.prepare("SELECT 1 FROM shared_subagent_launch_queue_v1 LIMIT 1 OFFSET ?").get(queueLimit - 1)) {
            return { admitted: false, reason: "queue-full", retryAfterMs: retryMs };
        }
        db.prepare("INSERT INTO shared_subagent_launch_queue_v1(parent,expires_ms) VALUES (?,?)").run(parent, now + ticketMs);
    }
    const reason = first !== undefined && first !== parent ? "owner-queue" : !free ? "execution-slots" : "launch-rate";
    const refill = Math.ceil(Math.max(0, needed - balance) / startsPerSecond);
    return { admitted: false, reason, retryAfterMs: Math.max(retryMs, refill) };
}

export function sharedSubagentAdmissionStatus({ db, now }: StoreContext) {
    const time = now();
    return {
        ...SHARED_SUBAGENT_ADMISSION,
        chargedStarts: Number(db.prepare("SELECT starts FROM shared_subagent_launch_rate_v1 WHERE singleton=1").get()?.starts ?? 0),
        queuedOwners: Number(db.prepare("SELECT COUNT(*) AS n FROM shared_subagent_launch_queue_v1 WHERE expires_ms>? AND expires_ms<=?")
            .get(time, time + SHARED_SUBAGENT_ADMISSION.ticketMs)?.n),
    };
}
