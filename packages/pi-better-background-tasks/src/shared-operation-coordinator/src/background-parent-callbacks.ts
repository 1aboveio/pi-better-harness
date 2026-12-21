// Generated from packages/operation-coordinator/src/background-parent-callbacks.ts. Do not edit directly.
/** Pending parent notifications are obligations, independent of UI retention. */
import { bumpChangeRevision } from './discovery.ts';
import { mapOperation } from './rows.ts';
import { getRow, getRows, run, type StoreContext } from './sqlite.ts';
import { requireBoolean, requireCounter, requireId, requirePath } from './validate.ts';
import type { OperationRecord } from './types.ts';
import type { BackgroundRequest } from './background-requests.ts';

export interface ParentCallbackScope { sessionId: string; workspace: string }
type CallbackWriter = NonNullable<BackgroundRequest['writerFence']>;
export type CallbackRecovery = { owner: CallbackWriter; absent(owner: CallbackWriter): boolean; cursor?: { after?: string } };
export interface ParentCallbackPage { after?: string; limit?: number }
export interface RecentBackgroundTerminalPage {
    since: number;
    after?: { terminalAt: number; operationId: string };
    limit?: number;
    owner?: ParentCallbackScope;
}
const pageSize = (limit = 256) => Math.max(1, Math.min(256, requireCounter('limit', limit)));
const scopeValues = (scope: ParentCallbackScope) => [requirePath('workspace', scope.workspace), requireId('sessionId', scope.sessionId)] as const;
const sharedClaimLimit = 16;
const recoveryScanLimit = 128;
const claimPrefix = 'shared-background-callback-v1:';

/** Install in the shared store's startup transaction. Both legacy and current
 * writers can claim or release work, and either side of the join can arrive first. */
export function ensureSharedCallbackClaims(ctx: StoreContext) {
    const existing = getRow(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='shared_callback_claims'");
    ctx.db.exec(`CREATE TABLE IF NOT EXISTS shared_callback_claims (
        operation_id TEXT PRIMARY KEY, owner_workspace TEXT NOT NULL, owner_session_id TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS shared_callback_claims_owner ON shared_callback_claims(owner_workspace,owner_session_id,operation_id);
    CREATE TRIGGER IF NOT EXISTS shared_callback_claim_added AFTER INSERT ON coordinator_state
        WHEN NEW.key GLOB '${claimPrefix}*' BEGIN
        INSERT OR IGNORE INTO shared_callback_claims SELECT operation_id,owner_workspace,owner_session_id
            FROM background_parent_callbacks WHERE operation_id=substr(NEW.key,length('${claimPrefix}')+1);
    END;
    CREATE TRIGGER IF NOT EXISTS shared_callback_claim_released AFTER DELETE ON coordinator_state
        WHEN OLD.key GLOB '${claimPrefix}*' BEGIN
        DELETE FROM shared_callback_claims WHERE operation_id=substr(OLD.key,length('${claimPrefix}')+1);
    END;
    CREATE TRIGGER IF NOT EXISTS shared_callback_pending_added AFTER INSERT ON background_parent_callbacks
        WHEN EXISTS (SELECT 1 FROM coordinator_state WHERE key='${claimPrefix}' || NEW.operation_id) BEGIN
        INSERT OR IGNORE INTO shared_callback_claims VALUES(NEW.operation_id,NEW.owner_workspace,NEW.owner_session_id);
    END;
    CREATE TRIGGER IF NOT EXISTS shared_callback_pending_removed AFTER DELETE ON background_parent_callbacks BEGIN
        DELETE FROM shared_callback_claims WHERE operation_id=OLD.operation_id;
    END;`);
    // Seed once from pending obligations, never from the delivered history.
    if (!existing) ctx.db.exec(`INSERT INTO shared_callback_claims
        SELECT p.operation_id,p.owner_workspace,p.owner_session_id FROM background_parent_callbacks p
        CROSS JOIN coordinator_state c ON c.key='${claimPrefix}' || p.operation_id`);
}

export function parentRecoveryRevision(ctx: StoreContext, scope: ParentCallbackScope): number {
    const row = getRow(ctx, 'SELECT revision FROM background_recovery_scopes WHERE workspace=? AND session_id=?', ...scopeValues(scope));
    return Number(row?.revision ?? 0);
}

export function setParentCallbackPending(ctx: StoreContext, taskId: string, pending: boolean): boolean {
    taskId = requireId('taskId', taskId);
    pending = requireBoolean('pending', pending);
    return ctx.transaction(() => {
        const operation = getRow(ctx, "SELECT operation_id, owner_workspace, owner_session_id FROM operations WHERE task_id=? AND owner_kind='parent-session' AND observer_kind='local-supervisor'", taskId);
        if (!operation) return false;
        const changed = pending
            ? run(ctx, `INSERT OR IGNORE INTO background_parent_callbacks(operation_id,owner_kind,owner_workspace,owner_session_id)
                VALUES (?,'parent-session',?,?)`, String(operation.operation_id), String(operation.owner_workspace), String(operation.owner_session_id))
            : run(ctx, 'DELETE FROM background_parent_callbacks WHERE operation_id=?', String(operation.operation_id));
        if (changed > 0) bumpChangeRevision(ctx);
        return changed > 0;
    });
}

export function listPendingParentCallbacks(ctx: StoreContext, scope: ParentCallbackScope, options: ParentCallbackPage = {}): OperationRecord[] {
    return getRows(ctx, `SELECT o.* FROM background_parent_callbacks p JOIN operations o ON o.operation_id=p.operation_id
        WHERE p.owner_kind='parent-session' AND p.owner_workspace=? AND p.owner_session_id=? AND p.operation_id>? AND o.terminal_revision>0
        ORDER BY p.operation_id LIMIT ?`, ...scopeValues(scope), options.after === undefined ? '' : requireId('after', options.after), pageSize(options.limit)).map(mapOperation);
}

/** Transfer one bounded page, reclaiming a fenced delivery only after its process exits. */
export function claimSharedParentCallbacks(ctx: StoreContext, scope: ParentCallbackScope, branchIds: string[], instance: string, recovery?: CallbackRecovery) {
    const [workspace, sessionId] = scopeValues(scope);
    const writer = requireId('instance', instance);
    const eligible = `o.terminal_revision>0 AND (o.owner_branch_id IS NULL OR EXISTS (SELECT 1 FROM json_each(?) WHERE value=o.owner_branch_id))`;
    const branches = JSON.stringify(branchIds);
    const freshSql = `SELECT o.* FROM background_parent_callbacks p INDEXED BY background_parent_callbacks_owner
        CROSS JOIN operations o ON o.operation_id=p.operation_id
        LEFT JOIN coordinator_state c ON c.key='${claimPrefix}' || o.operation_id
        WHERE p.owner_kind='parent-session' AND p.owner_workspace=? AND p.owner_session_id=? AND ${eligible}
        AND c.key IS NULL ORDER BY p.operation_id LIMIT ${sharedClaimLimit}`;
    const recoverySql = `SELECT o.*, c.value AS callback_claim FROM shared_callback_claims h INDEXED BY shared_callback_claims_owner
        CROSS JOIN background_parent_callbacks p ON p.operation_id=h.operation_id
        CROSS JOIN operations o ON o.operation_id=p.operation_id
        CROSS JOIN coordinator_state c ON c.key='${claimPrefix}' || o.operation_id
        WHERE h.owner_workspace=? AND h.owner_session_id=? AND h.operation_id>?
        AND p.owner_workspace=h.owner_workspace AND p.owner_session_id=h.owner_session_id AND ${eligible}
        AND json_type(c.value,'$.owner.pid')='integer' AND json_extract(c.value,'$.writer')<>?
        ORDER BY h.operation_id LIMIT ${recoveryScanLimit + 1}`;
    const after = recovery?.cursor?.after ?? '';
    // Positive proof of departure is checked again under the write lock. A
    // writer we couldn't prove absent can safely wait for the next scan.
    const unverifiedDepartures = new Set<string>();
    const page = () => {
        const fresh = getRows(ctx, freshSql, workspace, sessionId, branches).map(mapOperation);
        if (!recovery) return { records: fresh, next: undefined };
        // Reserve a recovery slot even on full fresh pages. If recovery also
        // has work, leave at least one slot for fresh completions.
        const recoveryLimit = Math.max(1, sharedClaimLimit - fresh.length);
        const absent = new Set<string>();
        const recovered: OperationRecord[] = [];
        const claimed = getRows(ctx, recoverySql, workspace, sessionId, after, branches, writer);
        let inspected = 0;
        for (const row of claimed) {
            if (inspected === recoveryScanLimit || recovered.length === recoveryLimit) break;
            const owner = (JSON.parse(String(row.callback_claim)) as { owner: CallbackWriter }).owner;
            const key = JSON.stringify(owner);
            if (!absent.has(key) && !unverifiedDepartures.has(key)) {
                (recovery.absent(owner) ? absent : unverifiedDepartures).add(key);
            }
            if (absent.has(key)) recovered.push(mapOperation(row));
            inspected++;
        }
        return {
            records: fresh.slice(0, sharedClaimLimit - recovered.length).concat(recovered),
            next: inspected < claimed.length ? String(claimed[inspected - 1]!.operation_id) : undefined,
        };
    };
    const available = page();
    const result = available.records.length ? ctx.transaction(() => {
        const current = page();
        for (const operation of current.records) {
            run(ctx, 'INSERT OR REPLACE INTO coordinator_state(key,value) VALUES (?,?)', claimPrefix + operation.operationId,
                JSON.stringify({ writer, terminalRevision: operation.terminalRevision, state: 'handoff-unknown', owner: recovery?.owner }));
            if (!recovery) setParentCallbackPending(ctx, operation.taskId, false);
        }
        return current;
    }) : available;
    if (recovery?.cursor) recovery.cursor.after = result.next;
    return result.records;
}

export function receiptSharedParentCallback(ctx: StoreContext, scope: ParentCallbackScope, operationId: string, instance: string,
    branchIds?: string[], delivered = true) {
    const [workspace, sessionId] = scopeValues(scope);
    const id = requireId('operationId', operationId);
    return ctx.transaction(() => {
        const operation = getRow(ctx, `SELECT task_id FROM operations WHERE operation_id=? AND owner_kind='parent-session'
            AND owner_workspace=? AND owner_session_id=? AND (? OR owner_branch_id IS NULL OR owner_branch_id IN (SELECT value FROM json_each(?)))`,
        id, workspace, sessionId, Number(!branchIds || !delivered), JSON.stringify(branchIds ?? []));
        if (!operation) return false;
        const claim = claimPrefix + id;
        const writer = requireId('instance', instance);
        if (!delivered) {
            run(ctx, `DELETE FROM coordinator_state WHERE key=? AND json_extract(value,'$.writer')=?
                AND json_extract(value,'$.state')='handoff-unknown' AND json_type(value,'$.owner.pid')='integer'`, claim, writer);
            return false;
        }
        const changed = run(ctx, `UPDATE coordinator_state SET value=json_set(value,'$.state','delivered') WHERE key=? AND json_extract(value,'$.writer')=?`, claim, writer);
        if (changed) setParentCallbackPending(ctx, String(operation.task_id), false);
        return changed === 1;
    });
}

export function listRecentBackgroundTerminals(ctx: StoreContext, options: RecentBackgroundTerminalPage): OperationRecord[] {
    const params: Array<string|number> = [requireCounter('since', options.since)];
    let where = "observer_kind='local-supervisor' AND terminal_revision>0 AND terminal_at>=?";
    if (options.owner) { where += " AND owner_kind='parent-session' AND owner_workspace=? AND owner_session_id=?"; params.push(...scopeValues(options.owner)); }
    if (options.after) { where += ' AND (terminal_at,operation_id)>(?,?)'; params.push(requireCounter('after.terminalAt', options.after.terminalAt), requireId('after.operationId', options.after.operationId)); }
    params.push(pageSize(options.limit));
    return getRows(ctx, `SELECT * FROM operations WHERE ${where} ORDER BY terminal_at,operation_id LIMIT ?`, ...params).map(mapOperation);
}

/** Call from the canonical manager in bounded batches, yielding between pages. */
export function seedPendingParentCallbacks(ctx: StoreContext, options: { limit?: number } = {}): { done: boolean; seeded: number } {
    return ctx.transaction(() => {
        const migration = getRow(ctx, 'SELECT * FROM background_parent_callback_migration WHERE singleton=1')!;
        if (Number(migration.done)) return { done: true, seeded: 0 };
        const limit = pageSize(options.limit);
        const rows = getRows(ctx, `SELECT operation_id,owner_workspace,owner_session_id FROM operations
            WHERE owner_kind='parent-session' AND observer_kind='local-supervisor' AND operation_id>? AND operation_id<=?
            ORDER BY operation_id LIMIT ?`, String(migration.after_operation_id), String(migration.through_operation_id), limit);
        let seeded = 0;
        for (const row of rows) seeded += Number(run(ctx, `INSERT OR IGNORE INTO background_parent_callbacks(operation_id,owner_kind,owner_workspace,owner_session_id)
            VALUES (?,'parent-session',?,?)`, String(row.operation_id), String(row.owner_workspace), String(row.owner_session_id)));
        const after = rows.length ? String(rows.at(-1)!.operation_id) : String(migration.after_operation_id);
        const done = rows.length < limit || after === migration.through_operation_id;
        run(ctx, 'UPDATE background_parent_callback_migration SET after_operation_id=?,done=? WHERE singleton=1', after, done ? 1 : 0);
        if (seeded) bumpChangeRevision(ctx);
        return { done, seeded };
    });
}
