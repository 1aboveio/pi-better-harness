// Generated from packages/operation-coordinator/src/expiry.ts. Do not edit directly.
import { bumpChangeRevision } from "./discovery.ts";
import { getOperation } from "./operations.ts";
import { columnNumber, columnText, getRows, run, type StoreContext } from "./sqlite.ts";
import { MAX_TASK_LIFETIME_MS } from "./task-lifetime.ts";
import { cancelGeneration } from "./waits.ts";

const reason = "24-hour task lifetime exceeded";
const batch = 8;

export function overdueOperationPage(ctx: StoreContext, options: {
    localOnly?: boolean;
    after?: { createdAt: number; rowId: string };
} = {}) {
    const { after, localOnly } = options;
    // Advance by index keys even when a task payload cannot be decoded.
    const index = localOnly ? 'operations_local_expiry' : 'operations_expiry';
    const cutoff = ctx.now() - MAX_TASK_LIFETIME_MS;
    const candidates = `SELECT rowid AS rid, created_at, operation_id
        FROM operations INDEXED BY ${index}
        WHERE phase = 'running' AND terminal_revision = 0 AND created_at <= ?
        ${localOnly ? "AND observer_kind = 'local-supervisor'" : ""}`;
    // A tuple comparison starts at the first row of the millisecond. Two
    // disjoint seeks avoid revisiting earlier rows with the same timestamp.
    const range = after ? `${candidates} AND created_at = ? AND rowid > CAST(? AS INTEGER)
        UNION ALL ${candidates} AND created_at > ?` : `${candidates} AND created_at >= 0`;
    // Keep 64-bit rowids exact. Never coerce a binary ID to a different task's identity.
    const rows = getRows(ctx, `SELECT CAST(rid AS TEXT) AS cursor_id, created_at,
        CASE WHEN typeof(operation_id)='text' AND instr(operation_id, char(0))=0 THEN operation_id END AS operation_id
        FROM (${range} ORDER BY created_at, rid LIMIT ?)`,
        cutoff, ...(after ? [after.createdAt, after.rowId, cutoff, after.createdAt] : []), batch);
    const last = rows.length === batch ? rows.at(-1) : undefined;
    const operationIds: string[] = [], invalidRows: string[] = [];
    for (const row of rows) {
        if (typeof row.operation_id === 'string') operationIds.push(row.operation_id);
        else invalidRows.push(columnText(row, 'cursor_id'));
    }
    return { operationIds, invalidRows,
        next: last && { createdAt: columnNumber(last, 'created_at'), rowId: columnText(last, 'cursor_id') } };
}

export function overdueOperations(ctx: StoreContext) {
    return overdueOperationPage(ctx).operationIds.flatMap(id => {
        const operation = getOperation(ctx, id);
        return operation?.phase === 'running' ? [operation] : [];
    });
}

export function expireWaits(ctx: StoreContext): number {
    const now = ctx.now();
    const cutoff = now - MAX_TASK_LIFETIME_MS;
    const waits = getRows(ctx, `SELECT wait_id, generation FROM waits WHERE phase NOT IN ('consumed', 'cancelled')
        AND dispatch_disarmed = 0 AND created_at <= ? ORDER BY created_at LIMIT ?`, cutoff, batch);
    const claims = getRows(ctx, `SELECT claim_id FROM resume_claims WHERE state IN ('claimed', 'published')
        AND claimed_at <= ? ORDER BY claimed_at LIMIT ?`, cutoff, batch);
    if (!waits.length && !claims.length) return 0;
    return ctx.transaction(() => {
        let changed = 0;
        for (const row of waits) {
            const id = columnText(row, "wait_id"), generation = columnNumber(row, "generation");
            if (!ctx.db.prepare(`SELECT 1 FROM waits WHERE wait_id = ? AND generation = ?
                AND phase NOT IN ('consumed', 'cancelled') AND dispatch_disarmed = 0 AND created_at <= ?`).get(id, generation, cutoff)) continue;
            cancelGeneration(ctx, id, generation, reason);
            changed++;
        }
        // Published claims can outlive consumed waits or a disarmed assignment.
        for (const row of claims) {
            changed += run(ctx, `UPDATE resume_claims SET state = 'invalidated', invalidated_at = ?, reason = ?
                WHERE claim_id = ? AND state IN ('claimed', 'published') AND claimed_at <= ?`,
                now, reason, columnText(row, "claim_id"), cutoff);
        }
        if (changed) bumpChangeRevision(ctx);
        return changed;
    });
}
