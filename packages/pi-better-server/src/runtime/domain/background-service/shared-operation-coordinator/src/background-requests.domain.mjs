// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/background-requests.ts. Do not edit directly.
// Generated from packages/operation-coordinator/src/background-requests.ts. Do not edit directly.
import { createHash } from 'node:crypto';
const prefix = 'background-request-v1:';
// A partial index excludes returned history. CASE protects other coordinator
// records and makes corrupt request rows visible to recovery rather than hiding them.
const pendingPredicate = "key GLOB 'background-request-v1:*' AND CASE WHEN json_valid(value) THEN COALESCE(json_extract(value, '$.state'), '') != 'returned' ELSE 1 END";
export const BACKGROUND_PENDING_QUERY = `SELECT value FROM coordinator_state INDEXED BY background_requests_pending WHERE ${pendingPredicate} ORDER BY key LIMIT ?`;
function storageKey(owner, key) { return prefix + createHash('sha256').update(JSON.stringify([owner, key])).digest('hex'); }
const executionKey = (id) => `shared-background-operation-v1:${id}`;
const sameWriter = (a, b) => !!a && !!b && a.instance === b.instance && a.pid === b.pid && a.start === b.start;
export class BackgroundRequests {
    context;
    alive;
    constructor(context, alive) {
        this.context = context;
        this.alive = alive;
        alive();
        context.db.exec(`CREATE INDEX IF NOT EXISTS background_requests_pending ON coordinator_state(key) WHERE ${pendingPredicate}`);
    }
    read(owner, key) {
        this.alive();
        const row = this.context.db.prepare('SELECT value FROM coordinator_state WHERE key=?').get(storageKey(owner, key));
        return row ? JSON.parse(String(row.value)) : undefined;
    }
    write(value) {
        this.context.db.prepare('INSERT OR REPLACE INTO coordinator_state (key,value) VALUES (?,?)').run(storageKey(value.owner, value.key), JSON.stringify(value));
    }
    accept(owner, key, digest, writerFence, sharedExecution) {
        this.alive();
        return this.context.transaction(() => {
            const prior = this.read(owner, key);
            if (prior) {
                if (prior.digest !== digest || prior.sharedExecution !== sharedExecution)
                    throw new Error('request-conflict: Background request key changed content');
                return { prior: true, record: prior };
            }
            if (sharedExecution && !writerFence)
                throw new Error('Shared Background admission requires an execution owner');
            const record = { owner, key, digest, state: 'accepted', operations: [], acceptedAt: Date.now(), lastProgressAt: Date.now(), writerFence, sharedExecution };
            this.write(record);
            return { prior: false, record };
        });
    }
    dispatch(owner, key, fence) {
        this.update(owner, key, fence, value => {
            if (value.state !== 'accepted')
                throw new Error('Background request already dispatched');
            value.state = 'dispatching';
        });
    }
    operation(owner, key, operation, fence) {
        this.update(owner, key, fence, value => {
            if (value.state !== 'dispatching')
                throw new Error('Background request is not dispatching');
            if (value.operations.some(prior => prior.operationId === operation.operationId))
                throw new Error('Background operation already prepared');
            if (value.sharedExecution) {
                if (value.operations.length)
                    throw new Error('Shared Background request already has an operation');
                this.context.db.prepare('INSERT INTO coordinator_state (key,value) VALUES (?,?)').run(executionKey(operation.operationId), JSON.stringify(value.writerFence));
            }
            value.operations.push(operation);
        });
    }
    executionOwner(operationId) {
        this.alive();
        const row = this.context.db.prepare('SELECT value FROM coordinator_state WHERE key=?').get(executionKey(operationId));
        return row ? JSON.parse(String(row.value)) : undefined;
    }
    finish(owner, key, result, fence) {
        this.update(owner, key, fence, value => { value.result = result; value.state = 'returned'; });
    }
    recoverShared(expected, result, absent) {
        this.alive();
        return this.context.transaction(() => {
            const current = this.read(expected.owner, expected.key);
            if (!current?.sharedExecution || current.state === 'returned' || !sameWriter(current.writerFence, expected.writerFence)
                || current.state !== expected.state || JSON.stringify(current.operations) !== JSON.stringify(expected.operations)
                || !absent(current.writerFence))
                return current;
            current.result = result;
            current.state = 'returned';
            current.lastProgressAt = Date.now();
            this.write(current);
            return current;
        });
    }
    update(owner, key, fence, change) {
        this.alive();
        this.context.transaction(() => {
            const value = this.read(owner, key);
            if (!value)
                throw new Error('Background request not admitted');
            if (value.sharedExecution && (value.state === 'returned' || !sameWriter(value.writerFence, fence)))
                throw new Error('stale-execution-owner: Shared Background request fence changed');
            change(value);
            value.lastProgressAt = Date.now();
            this.write(value);
        });
    }
    lifecycleReasons() {
        return this.pending().map(record => ({ kind: 'task', id: storageKey(record.owner, record.key),
            owner: record.owner, state: record.state, acceptedAt: record.acceptedAt ?? null,
            writerFence: record.writerFence ?? null,
            lastProgressAt: record.lastProgressAt ?? null, executionDeadline: null, nextDeadline: null,
            operations: record.operations.map(({ operationId, taskId }) => ({ operationId, taskId })),
            recovery: 'drain-accepted-background-request-until-journal-return-or-authoritative-handoff' }));
    }
    hasPending() {
        this.alive();
        return Boolean(this.context.db.prepare(`SELECT 1 FROM coordinator_state INDEXED BY background_requests_pending WHERE ${pendingPredicate} LIMIT 1`).get());
    }
    pending(limit = 128) {
        this.alive();
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128)
            throw new Error('Background recovery batch limit must be 1..128');
        return this.context.db.prepare(BACKGROUND_PENDING_QUERY).all(limit).map(row => JSON.parse(String(row.value)));
    }
}
