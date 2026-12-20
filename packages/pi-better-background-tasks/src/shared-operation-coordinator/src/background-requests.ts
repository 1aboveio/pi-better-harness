// Generated from packages/operation-coordinator/src/background-requests.ts. Do not edit directly.
import { createHash } from 'node:crypto';
import type { StatementLike, StoreContext } from './sqlite.ts';
export interface BackgroundRequest {
    owner: string;
    key: string;
    digest: string;
    state: 'accepted' | 'dispatching' | 'returned';
    operations: Array<{
        operationId: string;
        taskId: string;
        token: string;
    }>;
    result?: unknown;
    acceptedAt?: number;
    lastProgressAt?: number;
    writerFence?: { instance: string; pid: number; start: string };
    sharedExecution?: true;
}
const prefix = 'background-request-v1:';
const recoveryRevisionKey = 'shared-background-recovery-revision-v1';
// A partial index excludes returned history. CASE protects other coordinator
// records and makes corrupt request rows visible to recovery rather than hiding them.
const pendingPredicate = "key GLOB 'background-request-v1:*' AND CASE WHEN json_valid(value) THEN COALESCE(json_extract(value, '$.state'), '') != 'returned' ELSE 1 END";
export const BACKGROUND_PENDING_QUERY = `SELECT value FROM coordinator_state INDEXED BY background_requests_pending WHERE ${pendingPredicate} ORDER BY key LIMIT ?`;
export function ensureBackgroundRequestIndex(ctx: StoreContext) {
    ctx.db.exec(`CREATE INDEX IF NOT EXISTS background_requests_pending ON coordinator_state(key) WHERE ${pendingPredicate}`);
}
export function backgroundRequestStorageKey(owner: string, key: string) { return prefix + createHash('sha256').update(JSON.stringify([owner, key])).digest('hex'); }
const executionKey = (id: string) => `shared-background-operation-v1:${id}`;
const sameWriter = (a: BackgroundRequest['writerFence'], b: BackgroundRequest['writerFence']) =>
    !!a && !!b && a.instance === b.instance && a.pid === b.pid && a.start === b.start;

export class BackgroundRequests {
    private pendingCheck?: StatementLike;
    private recoveryCheck?: StatementLike;
    private recoveryRevision?: StatementLike;
    private context: StoreContext;
    private alive: () => void;
    constructor(context: StoreContext, alive: () => void, indexReady = false) {
        this.context = context;
        this.alive = alive;
        alive();
        if (!indexReady) ensureBackgroundRequestIndex(context);
    }
    read(owner: string, key: string): BackgroundRequest | undefined {
        this.alive();
        const row = this.context.db.prepare('SELECT value FROM coordinator_state WHERE key=?').get(backgroundRequestStorageKey(owner, key));
        return row ? JSON.parse(String(row.value)) : undefined;
    }
    private write(value: BackgroundRequest) {
        this.context.db.prepare('INSERT OR REPLACE INTO coordinator_state (key,value) VALUES (?,?)').run(backgroundRequestStorageKey(value.owner, value.key), JSON.stringify(value));
    }
    accept(owner: string, key: string, digest: string, writerFence?: BackgroundRequest['writerFence'], shared?: { capacity: number }) {
        this.alive();
        return this.context.transaction(() => {
            const sharedExecution = shared && true;
            const prior = this.read(owner, key);
            if (prior) {
                if (prior.digest !== digest || prior.sharedExecution !== sharedExecution)
                    throw new Error('request-conflict: Background request key changed content');
                return { prior: true, record: prior };
            }
            if (sharedExecution && !writerFence) throw new Error('Shared Background admission requires an execution owner');
            if (shared && (!Number.isSafeInteger(shared.capacity) || shared.capacity < 1
                || this.context.db.prepare('SELECT 1 FROM shared_background_active LIMIT 1 OFFSET ?').get(shared.capacity - 1))) {
                throw new Error('not_accepted: shared Background execution capacity reached');
            }
            const record: BackgroundRequest = { owner, key, digest, state: 'accepted', operations: [], acceptedAt: Date.now(), lastProgressAt: Date.now(), writerFence, sharedExecution };
            if (shared) this.context.db.prepare('INSERT INTO shared_background_active(request_key) VALUES (?)').run(backgroundRequestStorageKey(owner, key));
            this.write(record);
            return { prior: false, record };
        });
    }
    dispatch(owner: string, key: string, fence?: BackgroundRequest['writerFence']) { this.update(owner, key, fence, value => { if (value.state !== 'accepted')
        throw new Error('Background request already dispatched'); value.state = 'dispatching'; }); }
    operation(owner: string, key: string, operation: BackgroundRequest['operations'][number], fence?: BackgroundRequest['writerFence']) {
        this.update(owner, key, fence, value => {
            if (value.state !== 'dispatching')
                throw new Error('Background request is not dispatching');
            if (value.operations.some(prior => prior.operationId === operation.operationId))
                throw new Error('Background operation already prepared');
            if (value.sharedExecution) {
                if (value.operations.length) throw new Error('Shared Background request already has an operation');
                this.context.db.prepare('INSERT INTO coordinator_state (key,value) VALUES (?,?)').run(executionKey(operation.operationId), JSON.stringify(value.writerFence));
                if (this.context.db.prepare('UPDATE shared_background_active SET operation_id=? WHERE request_key=?').run(operation.operationId, backgroundRequestStorageKey(owner, key)).changes !== 1)
                    throw new Error('stale-execution-owner: Shared Background reservation disappeared');
            }
            value.operations.push(operation);
        });
    }
    executionOwner(operationId: string): BackgroundRequest['writerFence'] {
        this.alive();
        const row = this.context.db.prepare('SELECT value FROM coordinator_state WHERE key=?').get(executionKey(operationId));
        return row ? JSON.parse(String(row.value)) : undefined;
    }
    finish(owner: string, key: string, result: unknown, fence?: BackgroundRequest['writerFence']) {
        this.update(owner, key, fence, value => this.setReceipt(value, result));
    }
    private setReceipt(value: BackgroundRequest, result: unknown) {
        value.result = result;
        value.state = 'returned';
        if (value.sharedExecution) this.context.db.prepare(`DELETE FROM shared_background_active WHERE request_key=?
            AND NOT EXISTS (SELECT 1 FROM operations WHERE operation_id=shared_background_active.operation_id AND phase='running')`).run(backgroundRequestStorageKey(value.owner, value.key));
    }
    recoverShared(expected: BackgroundRequest, result: unknown, absent: (owner: BackgroundRequest['writerFence']) => boolean) {
        this.alive();
        return this.context.transaction(() => {
            const current = this.read(expected.owner, expected.key);
            if (!current?.sharedExecution || current.state === 'returned' || !sameWriter(current.writerFence, expected.writerFence)
                || current.state !== expected.state || JSON.stringify(current.operations) !== JSON.stringify(expected.operations)
                || !absent(current.writerFence)) return current;
            this.setReceipt(current, result);
            current.lastProgressAt = Date.now();
            this.write(current);
            return current;
        });
    }
    sharedUnfinishedReservations(limit: number, after = ''): BackgroundRequest[] {
        this.alive();
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new Error('Shared Background recovery limit must be 1..128');
        return this.context.db.prepare(`SELECT s.value FROM shared_background_active a
            CROSS JOIN coordinator_state s ON s.key=a.request_key
            WHERE a.request_key > ? AND NOT EXISTS (SELECT 1 FROM operations WHERE operation_id=a.operation_id)
            ORDER BY a.request_key LIMIT ?`).all(after, limit).map(row => JSON.parse(String(row.value)));
    }
    /** Durable invalidation for the Background discovery schedule, including writes from another connection. */
    sharedRecoveryRevision(): number {
        this.alive();
        if (!this.recoveryRevision) {
            if (!this.context.db.prepare('SELECT 1 FROM coordinator_state WHERE key=?').get(recoveryRevisionKey)) {
                this.context.transaction(() => {
                    const advance = `UPDATE coordinator_state SET value=CAST(value AS INTEGER)+1 WHERE key='${recoveryRevisionKey}';`;
                    this.context.db.exec(`INSERT OR IGNORE INTO coordinator_state VALUES ('${recoveryRevisionKey}', '0');
                        CREATE TRIGGER IF NOT EXISTS shared_background_recovery_phase AFTER UPDATE OF phase ON operations
                        WHEN NEW.observer_kind='local-supervisor' AND OLD.phase IS NOT NEW.phase BEGIN ${advance} END;
                        CREATE TRIGGER IF NOT EXISTS shared_background_recovery_operation AFTER INSERT ON operations
                        WHEN NEW.observer_kind='local-supervisor' BEGIN ${advance} END;`);
                    for (const [event, row] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']]) {
                        this.context.db.exec(`CREATE TRIGGER IF NOT EXISTS shared_background_recovery_${event}
                            AFTER ${event} ON coordinator_state WHEN ${row}.key GLOB 'result-supervision-v1:*'
                                OR ${row}.key GLOB 'shared-background-operation-v1:*'
                                OR ${row}.key GLOB 'background-request-v1:*' BEGIN ${advance} END;`);
                    }
                });
            }
            this.recoveryRevision = this.context.db.prepare('SELECT value FROM coordinator_state WHERE key=?');
        }
        const revision = Number(this.recoveryRevision.get(recoveryRevisionKey)?.value);
        if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid shared Background recovery revision');
        return revision;
    }
    sharedExecutionOwners(limit: number): NonNullable<BackgroundRequest['writerFence']>[] {
        this.alive();
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new Error('Shared Background owner limit must be 1..128');
        const rows = this.context.db.prepare(`SELECT DISTINCT json_extract(s.value, '$.writerFence') AS owner
            FROM shared_background_active a CROSS JOIN coordinator_state s ON s.key=a.request_key LIMIT ?`).all(limit);
        return rows.flatMap(row => typeof row.owner === 'string' ? [JSON.parse(row.owner)] : []);
    }
    private update(owner: string, key: string, fence: BackgroundRequest['writerFence'], change: (value: BackgroundRequest) => void) {
        this.alive();
        this.context.transaction(() => { const value = this.read(owner, key); if (!value)
            throw new Error('Background request not admitted');
            if (value.sharedExecution && (value.state === 'returned' || !sameWriter(value.writerFence, fence)))
                throw new Error('stale-execution-owner: Shared Background request fence changed');
            change(value); value.lastProgressAt = Date.now(); this.write(value); });
    }
    lifecycleReasons() {
        return this.pending().map(record => ({ kind: 'task', id: backgroundRequestStorageKey(record.owner, record.key),
            owner: record.owner, state: record.state, acceptedAt: record.acceptedAt ?? null,
            writerFence: record.writerFence ?? null,
            lastProgressAt: record.lastProgressAt ?? null, executionDeadline: null, nextDeadline: null,
            operations: record.operations.map(({ operationId, taskId }) => ({ operationId, taskId })),
            recovery: 'drain-accepted-background-request-until-journal-return-or-authoritative-handoff' }));
    }
    /** A read-only eligibility probe on the open connection, including pre-handoff grants. */
    hasSharedRecoveryWork(): boolean {
        this.alive();
        const check = this.recoveryCheck ??= this.context.db.prepare(`SELECT 1 WHERE
            EXISTS (SELECT 1 FROM operations INDEXED BY operations_phase WHERE phase='running')
            OR EXISTS (SELECT 1 FROM coordinator_state INDEXED BY background_requests_pending WHERE ${pendingPredicate})`);
        return Boolean(check.get());
    }
    hasPending(): boolean {
        this.alive();
        const check = this.pendingCheck ??= this.context.db.prepare(`SELECT 1 FROM coordinator_state INDEXED BY background_requests_pending WHERE ${pendingPredicate} LIMIT 1`);
        return Boolean(check.get());
    }
    pending(limit = 128): BackgroundRequest[] {
        this.alive();
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new Error('Background recovery batch limit must be 1..128');
        return this.context.db.prepare(BACKGROUND_PENDING_QUERY).all(limit).map(row => JSON.parse(String(row.value)));
    }
}
