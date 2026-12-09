// Generated from packages/operation-coordinator/src/background-retention.ts. Do not edit directly.
import { randomUUID } from "node:crypto";
import { BACKGROUND_RETENTION_TABLE as TABLE, installEvidencePathFence, pinnedArtifactPaths, recordRetainedPaths,
    type RetainedPaths } from "./background-retention-evidence.ts";
import { requireBackgroundRetentionOptIn } from "./background-retention-transition.ts";
import { bumpChangeRevision } from "./discovery.ts";
import { getOperation } from "./operations.ts";
import { resultSupervision } from "./result-supervision.ts";
import { mapOperation } from "./rows.ts";
import { getRow, getRows, run, type StoreContext } from "./sqlite.ts";
import { requireCounter, requireId } from "./validate.ts";
import type { OperationRecord } from "./types.ts";

export const BACKGROUND_RETENTION_BATCH = 16;
export function installBackgroundRetentionFence(ctx: StoreContext) {
    if (getRow(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", TABLE)) {
        installEvidencePathFence(ctx);
        return;
    }
    ctx.db.exec(`CREATE TABLE ${TABLE} (
        operation_id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, token TEXT NOT NULL,
        reserved_at INTEGER NOT NULL, removed_at INTEGER
    );
    CREATE INDEX background_retention_cancel ON task_cancellation_requests(operation_id) WHERE result_json IS NULL;
    CREATE INDEX background_retention_pin_ref ON evidence_pins(ref) WHERE released_at IS NULL;`);
    // These guards also cover older SQLite writers that have foreign keys disabled.
    for (const table of ["operations", "wait_dependencies", "evidence_pins", "evidence_reads", "operation_evidence",
        "background_parent_callbacks", "outbox_events", "assignment_cleanup_pending", "task_cancellation_requests"]) {
        const match = `operation_id=NEW.operation_id${table === "operations" ? " OR task_id=NEW.task_id" : ""}`;
        for (const event of ["INSERT", "UPDATE"]) ctx.db.exec(`CREATE TRIGGER background_retention_${table}_${event}
            BEFORE ${event} ON ${table} WHEN EXISTS (SELECT 1 FROM ${TABLE} WHERE ${match})
            BEGIN SELECT RAISE(ABORT, 'background-history-retention: operation is fenced'); END`);
    }
    installEvidencePathFence(ctx);
}

function references(ctx: StoreContext, op: OperationRecord, cutoff: number, fenceInstalled: boolean): string[] {
    if (op.observer.kind !== "local-supervisor" || op.observer.version !== "1") return ["unknown-observer"];
    if (op.phase !== "terminal") return ["nonterminal"];
    if (op.terminalRevision !== 1 || !["succeeded", "failed", "cancelled"].includes(op.terminalOutcome ?? "") || op.terminalDetailLost
        || op.terminalAt === null || !Number.isSafeInteger(op.terminalAt) || op.terminalAt < op.createdAt) return ["uncertain-terminal"];
    const id = op.operationId;
    const reasons = [];
    if (op.terminalAt >= cutoff) reasons.push("too-recent");
    if (op.assignmentAttemptId || op.owner.kind !== "parent-session"
        || getRow(ctx, "SELECT 1 FROM assignment_cleanup_pending WHERE operation_id=?", id)) reasons.push("continuation");
    if (getRow(ctx, "SELECT 1 FROM wait_dependencies WHERE operation_id=?", id)) reasons.push("wait-reference");
    if (getRow(ctx, "SELECT 1 FROM evidence_pins WHERE operation_id=? AND released_at IS NULL", id)) reasons.push("evidence-pin");
    if (getRow(ctx, "SELECT 1 FROM background_parent_callbacks WHERE operation_id=?", id)) reasons.push("parent-callback");
    if (getRow(ctx, `SELECT 1 FROM coordinator_state WHERE key=? AND CASE WHEN json_valid(value)
        THEN json_extract(value,'$.state') IS NOT 'delivered' OR json_extract(value,'$.terminalRevision') IS NOT ? ELSE 1 END`,
        `shared-background-callback-v1:${id}`, op.terminalRevision)) reasons.push("callback-handoff");
    if (getRow(ctx, `SELECT 1 FROM outbox_events WHERE operation_id=? AND state NOT IN ('acknowledged','voided')`, id)) reasons.push("outbox");
    if (getRow(ctx, "SELECT 1 FROM task_cancellation_requests WHERE operation_id=? AND result_json IS NULL", id)) reasons.push("cancellation");
    if (fenceInstalled && getRow(ctx, `SELECT 1 FROM ${TABLE} WHERE operation_id=? OR task_id=?`, id, op.taskId)) reasons.push("retention-reservation");
    return reasons;
}

type Inspect<T = string[]> = (operation: OperationRecord, grant: ReturnType<typeof resultSupervision>, isPinned: (paths: string[]) => boolean) => T;

function inspectArtifacts<T>(ctx: StoreContext, op: OperationRecord, inspect: Inspect<T>, isPinned = pinnedArtifactPaths(ctx)): T {
    return inspect(op, resultSupervision(ctx, op.operationId), isPinned);
}

export function previewBackgroundHistory(ctx: StoreContext, cutoff: number, limit: number, after: string | undefined, inspect: Inspect) {
    requireCounter("cutoff", cutoff);
    if (!Number.isInteger(limit) || limit < 1 || limit > BACKGROUND_RETENTION_BATCH) throw new Error("Invalid history preview limit");
    const cursor = after === undefined ? "" : requireId("after", after);
    const fenceInstalled = !!getRow(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", TABLE);
    const rows = getRows(ctx, "SELECT * FROM operations WHERE operation_id>? ORDER BY operation_id LIMIT ?", cursor, limit + 1);
    const isPinned = pinnedArtifactPaths(ctx);
    const records = rows.slice(0, limit).map(row => {
        const op = mapOperation(row);
        const reasons = references(ctx, op, cutoff, fenceInstalled);
        if (!reasons.length) {
            try { reasons.push(...inspectArtifacts(ctx, op, inspect, isPinned)); }
            catch (error) { reasons.push(error instanceof Error ? error.message : String(error)); }
        }
        return { operationId: op.operationId, taskId: op.taskId, terminalAt: op.terminalAt, reasons };
    });
    return { cutoff, eligible: records.filter(record => !record.reasons.length), held: records.filter(record => record.reasons.length),
        nextAfter: rows.length > limit ? records.at(-1)!.operationId : null };
}

/** Commit the reservation before the caller can touch any files. */
export function reserveBackgroundHistory(ctx: StoreContext, operationId: string, cutoff: number, inspect: Inspect<string[] | RetainedPaths>) {
    requireId("operationId", operationId);
    requireCounter("cutoff", cutoff);
    if (ctx.transactionDepth) throw new Error("History retention requires an independent reservation commit");
    return ctx.transaction(() => {
        requireBackgroundRetentionOptIn(ctx);
        const op = getOperation(ctx, operationId);
        if (!op) return { reasons: ["unknown-or-removed-operation"] };
        const reasons = references(ctx, op, cutoff, true);
        if (reasons.length) return { reasons };
        const paths = inspectArtifacts(ctx, op, inspect);
        if (Array.isArray(paths)) {
            if (!paths.length) throw new Error("background-history-retention: verified artifact paths required");
            return { reasons: paths };
        }
        const token = randomUUID();
        run(ctx, `INSERT INTO ${TABLE} VALUES (?,?,?,?,NULL)`, operationId, op.taskId, token, ctx.now());
        recordRetainedPaths(ctx, operationId, paths);
        return { token, reasons };
    });
}

/** Recheck references and the exact reservation under the write lock. A throw or crash leaves the committed fence. */
export function removeBackgroundHistory(ctx: StoreContext, operationId: string, cutoff: number, token: string, remove: Inspect) {
    return ctx.transaction(() => {
        requireBackgroundRetentionOptIn(ctx);
        const op = getOperation(ctx, operationId);
        if (!op || !getRow(ctx, `SELECT 1 FROM ${TABLE} WHERE operation_id=? AND task_id=? AND token=? AND removed_at IS NULL`,
            operationId, op.taskId, token)) return ["retention-reservation-changed"];
        const reasons = references(ctx, op, cutoff, false);
        if (reasons.length) return reasons;
        reasons.push(...inspectArtifacts(ctx, op, remove));
        if (reasons.length) return reasons;
        run(ctx, "DELETE FROM operation_evidence WHERE operation_id=?", operationId);
        run(ctx, "DELETE FROM coordinator_state WHERE key=?", `result-supervision-v1:${operationId}`);
        run(ctx, "DELETE FROM operations WHERE operation_id=?", operationId);
        run(ctx, "DELETE FROM background_input_versions WHERE operation_id=?", operationId);
        run(ctx, `UPDATE ${TABLE} SET removed_at=? WHERE operation_id=? AND token=?`, ctx.now(), operationId, token);
        bumpChangeRevision(ctx);
        return [];
    });
}
