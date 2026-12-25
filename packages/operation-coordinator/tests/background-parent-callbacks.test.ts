import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { claimSharedParentCallbacks } from '../src/background-parent-callbacks.ts';
import { createContext } from '../src/sqlite.ts';
import { overdueOperationPage } from '../src/expiry.ts';
import { cleanupHarnesses, createHarness, parentOwner, workerOwner } from './support.ts';
import { SHARED_BACKGROUND_DATABASE, SHARED_BACKGROUND_DIRECTORY, type Store, type OwnerIdentity } from '../index.ts';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
afterEach(cleanupHarnesses);
const scope = { sessionId: parentOwner.sessionId, workspace: parentOwner.workspace };
function operation(store: Store, id: string, owner: OwnerIdentity = parentOwner) {
    return store.registerOperation({ operationId: id, taskId: `task-${id}`, launchToken: `token-${id}`, owner,
        observer: { kind: 'local-supervisor', version: '1' }, supervision: { hostId: 'host' } }).operation;
}
function history(db: DatabaseSync, count: number) {
    db.exec('BEGIN');
    const insert=db.prepare(`INSERT INTO operations(operation_id,task_id,launch_token,owner_kind,owner_workspace,owner_session_id,
        observer_kind,observer_version,phase,health,created_at,updated_at,terminal_at,terminal_revision,supervision_json)
        VALUES (?,?,?,'parent-session',?,?,'local-supervisor','1','terminal','active',1,1,1,1,'{}')`);
    for(let i=0;i<count;i++) {const id=`history-${String(i).padStart(5,'0')}`;insert.run(id,`task-${id}`,`token-${id}`,scope.workspace,scope.sessionId);}
    db.exec("UPDATE operations SET supervision_json='invalid historical payload' WHERE operation_id LIKE 'history-%'");
    db.exec("DELETE FROM background_parent_callbacks WHERE operation_id LIKE 'history-%'");
    db.exec('COMMIT');
}
test('pending obligations retain exact owner scope across branches, receipts and reopen',()=>{
    const h=createHarness(), store=h.store;
    operation(store,'a');operation(store,'b',{...parentOwner,branchId:'other'});
    operation(store,'foreign',{...parentOwner,sessionId:'foreign'});operation(store,'worker',workerOwner);
    assert.equal(store.setParentCallbackPending('task-a',true),false,'registration conservatively creates the obligation before sidecar writes');
    store.setParentCallbackPending('task-a',false);
    const before=store.getChangeRevision();
    assert.equal(store.setParentCallbackPending('task-a',true),true);
    const revision=store.getChangeRevision();assert.notEqual(revision,before);
    assert.equal(store.setParentCallbackPending('task-a',true),false);assert.equal(store.getChangeRevision(),revision);
    store.setParentCallbackPending('task-b',true);store.setParentCallbackPending('task-foreign',true);
    assert.equal(store.setParentCallbackPending('task-worker',true),false);
    assert.deepEqual(store.listPendingParentCallbacks(scope),[],'running obligations are retained but not ready for delivery');
    const db=new DatabaseSync(h.path);db.exec("UPDATE operations SET terminal_revision=1,terminal_at=100,phase='terminal' WHERE operation_id IN ('a','b')");db.close();
    assert.deepEqual(store.listPendingParentCallbacks(scope,{limit:1}).map(op=>op.operationId),['a']);
    assert.deepEqual(store.listPendingParentCallbacks(scope,{after:'a'}).map(op=>op.operationId),['b']);
    h.reopen();assert.equal(h.store.listPendingParentCallbacks(scope).length,2);
    assert.equal(h.store.setParentCallbackPending('task-a',false),true);
    assert.equal(h.store.setParentCallbackPending('task-a',false),false);
    assert.deepEqual(h.store.listPendingParentCallbacks(scope).map(op=>op.operationId),['b']);
    h.closeStore();
});

for (const count of [16, 256]) test(`recovery skips ${count} unclaimed callbacks on both sides of the write lock`, () => {
    const h = createHarness();
    const root = join(dirname(h.path), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const store = h.reopen({ path, sharedBackground: true });
    const db = new DatabaseSync(path);
    const builtin = new DatabaseSync(':memory:');
    try {
        for (let i = 0; i < count; i++) operation(store, `fresh-${i}`);
        db.exec("UPDATE operations SET terminal_revision=1,terminal_at=100,phase='terminal'");
        // An inner join can hide a full pending scan from the JSON counter.
        // Inspect the outer loop of the actual recovery statement as well.
        const prepare = db.prepare.bind(db);
        const outerLoops: string[] = [];
        db.prepare = (sql) => {
            if (sql.includes('AS callback_claim')) {
                const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(scope.workspace, scope.sessionId, '', '["main"]', 'first');
                outerLoops.push(String(plan[0].detail));
            }
            return prepare(sql);
        };
        // Count actual predicate evaluations, including rows rejected before LIMIT.
        const jsonType = builtin.prepare('SELECT json_type(?, ?) AS kind');
        let missing = 0, held = 0;
        db.function('json_type', (value, field) => {
            if (field === '$.owner.pid') {
                if (value === null) missing++; else held++;
            }
            return jsonType.get(value, field)!.kind!;
        });
        const ctx = createContext(db);
        const claim = (instance: string) => claimSharedParentCallbacks(ctx, scope, ['main'], instance, {
            owner: { instance, pid: process.pid, start: instance }, absent: () => false,
        });
        assert.equal(claim('first').length, 16);
        assert.equal(missing, 0);
        assert.ok(outerLoops.length > 0);
        for (const loop of outerLoops) {
            assert.match(loop, /^SEARCH .*shared_callback_claims_owner \(owner_workspace=\? AND owner_session_id=\?/);
        }
        assert.equal(claim('second').length, count === 16 ? 0 : 16);
        assert.ok(held > 0, 'the probe observed real held claims');
        assert.equal(missing, 0);
    } finally { builtin.close(); db.close(); }
});

test('a stamped shared database gains the local expiry index on upgrade', () => {
    const h = createHarness();
    const root = join(dirname(h.path), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const initial = h.reopen({ path, sharedBackground: true });
    operation(initial, 'legacy');
    const db = new DatabaseSync(path);
    try {
        db.exec(`DROP INDEX operations_local_expiry;
            UPDATE operations SET created_at=1;
            UPDATE schema_meta SET value=json_set(value, '$[1]', (SELECT schema_version FROM pragma_schema_version))
            WHERE key='shared_background_startup_v1'`);
        const upgraded = h.reopen({ path, sharedBackground: true });
        assert.deepEqual(upgraded.overdueOperationPage({ localOnly: true }).operationIds, ['legacy']);
        assert.equal(upgraded.getOperation('legacy')?.phase, 'running');
    } finally { db.close(); h.closeStore(); }
});

test('upgrading preserves pending claims and follows releases and re-registration by older writers', () => {
    const h = createHarness();
    const root = join(dirname(h.path), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const initial = h.reopen({ path, sharedBackground: true });
    operation(initial, 'legacy');
    const db = new DatabaseSync(path);
    try {
        db.exec(`DROP TRIGGER shared_callback_claim_added;
            DROP TRIGGER shared_callback_claim_released;
            DROP TRIGGER shared_callback_pending_added;
            DROP TRIGGER shared_callback_pending_removed;
            DROP TABLE shared_callback_claims;
            UPDATE operations SET terminal_revision=1,terminal_at=100,phase='terminal'`);
        const key = 'shared-background-callback-v1:legacy';
        const insert = db.prepare('INSERT INTO coordinator_state(key,value) VALUES (?,?)');
        const oldClaim = JSON.stringify({ writer: 'old', terminalRevision: 1, state: 'handoff-unknown',
            owner: { instance: 'old', pid: process.pid, start: 'old' } });
        insert.run(key, oldClaim);
        const store = h.reopen({ path, sharedBackground: true });
        const claim = (absent: boolean) => store.claimSharedParentCallbacks(scope, ['main'], 'new', {
            owner: { instance: 'new', pid: process.pid, start: 'new' }, absent: () => absent,
        }).map(row => row.operationId);
        assert.deepEqual(claim(false), []);
        assert.deepEqual(claim(true), ['legacy']);
        db.prepare('DELETE FROM coordinator_state WHERE key=?').run(key);
        assert.deepEqual(claim(false), ['legacy'], 'the old connection can release a claim');
        assert.equal(store.receiptSharedParentCallback(scope, 'legacy', 'new', ['main'], false), false);
        store.setParentCallbackPending('task-legacy', false);
        insert.run(key, oldClaim);
        assert.deepEqual(claim(true), []);
        store.setParentCallbackPending('task-legacy', true);
        assert.deepEqual(claim(true), ['legacy']);
        assert.equal(store.receiptSharedParentCallback(scope, 'legacy', 'new', ['main']), true);
        assert.deepEqual(claim(true), []);
        assert.equal(db.prepare('SELECT count(*) AS n FROM shared_callback_claims').get()?.n, 0);
    } finally { db.close(); }
});

test('shared notification claims preserve live owners and advance past a full recovery page', () => {
    const h = createHarness();
    const root = join(dirname(h.path), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const store = h.reopen({ path, sharedBackground: true });
    const main = Array.from({ length: 128 }, (_, index) => `op-${String(index).padStart(3, '0')}`);
    for (const id of main) operation(store, id, { ...parentOwner, branchId: 'main' });
    operation(store, 'op-128', { ...parentOwner, branchId: 'child' });
    operation(store, 'op-129', { ...parentOwner, branchId: 'child' });
    operation(store, 'op-unrelated', { ...parentOwner, sessionId: 'other' });
    const db = new DatabaseSync(path);
    try { db.exec("UPDATE operations SET terminal_revision=1,terminal_at=100,phase='terminal'"); }
    finally { db.close(); }
    const writer = (instance: string) => ({ instance, pid: process.pid, start: instance });
    const claim = (instance: string, branches: string[]) => store.claimSharedParentCallbacks(scope, branches, instance,
        { owner: writer(instance), absent: () => false }).map(record => record.operationId);
    const held = Array.from({ length: 8 }, () => claim('live', ['main'])).flat();
    assert.deepEqual(held, main);
    assert.deepEqual(claim('replacement', ['main', 'child']), ['op-128', 'op-129']);
    assert.equal(store.receiptSharedParentCallback(scope, 'op-129', 'replacement', ['main', 'child'], false), false);
    assert.deepEqual(claim('departed', ['child']), ['op-129']);

    const cursor = {};
    const probes: string[] = [];
    const recover = () => store.claimSharedParentCallbacks(scope, ['main', 'child'], 'replacement', {
        owner: writer('replacement'), cursor, absent(owner) { probes.push(owner.instance); return owner.instance === 'departed'; },
    }).map(record => record.operationId);
    assert.deepEqual(recover(), []);
    assert.deepEqual(probes, ['live'], 'one proof check covers all 128 held claims');
    assert.deepEqual(recover(), ['op-129']);
    assert.deepEqual(claim('live', ['main']), []);
    for (const id of main) assert.equal(store.receiptSharedParentCallback(scope, id, 'live', ['main']), true);
});

for (const freshCount of [1, 15, 16]) test(`shared callbacks recover a departed claim alongside ${freshCount} fresh completions`, () => {
    const h = createHarness();
    const root = join(dirname(h.path), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const store = h.reopen({ path, sharedBackground: true });
    const db = new DatabaseSync(path);
    try {
        const finish = (id: string) => {
            operation(store, id, { ...parentOwner, branchId: 'main' });
            db.prepare("UPDATE operations SET terminal_revision=1,terminal_at=100,phase='terminal' WHERE operation_id=?").run(id);
        };
        const claim = (instance: string) => store.claimSharedParentCallbacks(scope, ['main'], instance, {
            owner: { instance, pid: process.pid, start: instance }, absent: owner => owner.instance === 'departed',
        }).map(record => record.operationId);
        finish('a-crashed');
        assert.deepEqual(claim('departed'), ['a-crashed']);
        finish('a-live');
        assert.deepEqual(claimLive(), ['a-live']);
        function claimLive() {
            return store.claimSharedParentCallbacks(scope, ['main'], 'live', {
                owner: { instance: 'live', pid: process.pid, start: 'live' }, absent: () => false,
            }).map(record => record.operationId);
        }

        const fresh = Array.from({ length: freshCount }, (_, index) => `fresh-${String(index).padStart(2, '0')}`);
        for (const id of fresh) finish(id);
        const offered = claim('replacement');
        assert.equal(offered.length, Math.min(16, freshCount + 1));
        assert.ok(offered.includes('a-crashed'), 'recovery receives a slot while fresh work is available');
        assert.ok(offered.some(id => fresh.includes(id)));
        assert.equal(store.receiptSharedParentCallback(scope, 'a-live', 'live', ['main']), true);
        assert.deepEqual([...offered, ...claim('replacement')].sort(), ['a-crashed', ...fresh]);
    } finally { db.close(); }
});

test('pending and recent queries decode only bounded relevant rows among 10000 historical completions',()=>{
    const h=createHarness();
    for(const id of ['recent-a','recent-b','recent-c']) operation(h.store,id);
    operation(h.store,'foreign',{...parentOwner,sessionId:'foreign'});
    let db=new DatabaseSync(h.path);
    history(db,10000);
    db.exec("UPDATE operations SET terminal_revision=1,terminal_at=100,phase='terminal' WHERE operation_id LIKE 'recent-%'");
    db.exec("UPDATE operations SET supervision_json='invalid foreign payload',terminal_revision=1,terminal_at=100,phase='terminal' WHERE operation_id='foreign'");
    h.store.setParentCallbackPending('task-recent-a',true);
    h.store.setParentCallbackPending('task-recent-b',false);h.store.setParentCallbackPending('task-recent-c',false);
    assert.deepEqual(h.store.listPendingParentCallbacks(scope).map(op=>op.operationId),['recent-a']);
    const first=h.store.listRecentBackgroundTerminals({since:100,owner:scope,limit:2});
    assert.deepEqual(first.map(op=>op.operationId),['recent-a','recent-b']);
    assert.deepEqual(h.store.listRecentBackgroundTerminals({since:100,owner:scope,after:{terminalAt:100,operationId:'recent-b'}}).map(op=>op.operationId),['recent-c']);
    const recentPlan=db.prepare("EXPLAIN QUERY PLAN SELECT * FROM operations WHERE observer_kind='local-supervisor' AND terminal_revision>0 AND terminal_at>=? AND owner_kind='parent-session' AND owner_workspace=? AND owner_session_id=? ORDER BY terminal_at,operation_id LIMIT 256").all(100,scope.workspace,scope.sessionId);
    assert.match(JSON.stringify(recentPlan),/SEARCH operations USING INDEX operations_background_owner_recent/);
    db.exec('DROP INDEX background_operation_repair; CREATE INDEX background_operation_repair ON operations(observer_kind,operation_id)');
    db.close();
    h.reopen();
    db=new DatabaseSync(h.path);
    const globalPlan=db.prepare("EXPLAIN QUERY PLAN SELECT * FROM operations WHERE observer_kind='local-supervisor' AND terminal_revision>0 AND terminal_at>=? ORDER BY terminal_at,operation_id LIMIT 256").all(100);
    assert.match(JSON.stringify(globalPlan),/SEARCH operations USING INDEX operations_background_recent/);
    assert.doesNotMatch(JSON.stringify(globalPlan),/TEMP B-TREE/);
    const repairPlan=db.prepare("EXPLAIN QUERY PLAN SELECT operation_id FROM operations WHERE observer_kind='local-supervisor' AND operation_id>? ORDER BY operation_id LIMIT ?").all('',128);
    assert.match(JSON.stringify(repairPlan),/SEARCH operations USING COVERING INDEX background_operation_repair/);
    assert.doesNotMatch(JSON.stringify(repairPlan),/TEMP B-TREE/);
    const pendingPlan=db.prepare("EXPLAIN QUERY PLAN SELECT o.* FROM background_parent_callbacks p JOIN operations o ON o.operation_id=p.operation_id WHERE p.owner_kind='parent-session' AND p.owner_workspace=? AND p.owner_session_id=? AND p.operation_id>? ORDER BY p.operation_id LIMIT 256").all(scope.workspace,scope.sessionId,'');
    assert.match(JSON.stringify(pendingPlan),/SEARCH p USING COVERING INDEX background_parent_callbacks_owner/);
    db.close();h.closeStore();
});
test('expiry reads only eligible operations among 10000 historical completions', () => {
    const h = createHarness();
    const db = new DatabaseSync(h.path);
    try {
        history(db, 10_000);
        db.exec(`WITH RECURSIVE other(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM other WHERE n<10000)
            INSERT INTO operations(operation_id,task_id,launch_token,owner_kind,owner_workspace,owner_session_id,
                observer_kind,observer_version,phase,health,created_at,updated_at)
            SELECT 'other-'||n,'task-other-'||n,'token-'||n,'parent-session','workspace','other',
                'other','1','running','active',0,0 FROM other`);
        for (const id of ['old', 'later', 'tied', 'new']) operation(h.store, id);
        db.exec(`UPDATE operations SET created_at=1 WHERE operation_id IN ('old','tied');
            UPDATE operations SET created_at=2 WHERE operation_id='later'`);
        const prepare = db.prepare.bind(db);
        const plans: string[] = [];
        db.prepare = sql => {
            if (sql.includes('created_at <= ?')) {
                plans.push(JSON.stringify(prepare(`EXPLAIN QUERY PLAN ${sql}`).all()));
            }
            return prepare(sql);
        };
        const ctx = createContext(db);
        assert.deepEqual(overdueOperationPage(ctx, { localOnly: true }).operationIds, ['old', 'tied', 'later']);
        const rowId = String(db.prepare("SELECT rowid FROM operations WHERE operation_id='old'").get()!.rowid);
        assert.deepEqual(overdueOperationPage(ctx, { localOnly: true, after: { createdAt: 1, rowId } }).operationIds, ['tied', 'later']);
        // A tuple comparison alone re-reads every earlier row with the
        // same timestamp. Require an index seek on both parts of the key.
        assert.ok(plans.some(plan => /created_at=\? AND rowid>\?/.test(plan)), JSON.stringify(plans));
        assert.equal(plans.length, 2);
        for (const plan of plans) {
            assert.match(plan, /SEARCH operations USING INDEX operations_local_expiry/);
            assert.doesNotMatch(plan, /TEMP B-TREE/);
        }
    } finally { db.close(); h.closeStore(); }
});

test('legacy seeding is bounded, durable across restart and never repeats a completed migration',()=>{
    const h=createHarness(), db=new DatabaseSync(h.path);
    history(db,600);
    // Simulate a prior schema with callback sidecars but no obligation index.
    db.exec('DROP TRIGGER background_parent_callback_registration; DROP TABLE background_parent_callbacks; DROP TABLE background_parent_callback_migration');
    db.close();h.reopen();
    const initialRevision=h.store.getChangeRevision();
    assert.deepEqual(h.store.seedPendingParentCallbacks({limit:10000}),{done:false,seeded:256});
    assert.notEqual(h.store.getChangeRevision(),initialRevision);
    h.reopen();
    const reader=new DatabaseSync(h.path);
    assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM background_parent_callbacks').get()?.n,256);
    // New exact writes can happen between migration pages without losing work.
    operation(h.store,'new-callback');h.store.setParentCallbackPending('task-new-callback',true);
    assert.deepEqual(h.store.seedPendingParentCallbacks(),{done:false,seeded:256});
    assert.deepEqual(h.store.seedPendingParentCallbacks(),{done:true,seeded:88});
    assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM background_parent_callbacks').get()?.n,601);
    h.store.setParentCallbackPending('task-history-00001',false);
    h.reopen();assert.deepEqual(h.store.seedPendingParentCallbacks(),{done:true,seeded:0});
    assert.equal(reader.prepare("SELECT COUNT(*) AS n FROM background_parent_callbacks WHERE operation_id='history-00001'").get()?.n,0);
    assert.equal(reader.prepare("SELECT COUNT(*) AS n FROM background_parent_callbacks WHERE operation_id='new-callback'").get()?.n,1);
    reader.close();h.closeStore();
});
