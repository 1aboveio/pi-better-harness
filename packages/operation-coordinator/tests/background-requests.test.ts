import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openStore, SHARED_BACKGROUND_DATABASE, SHARED_BACKGROUND_DIRECTORY } from '../index.ts';
import { BACKGROUND_PENDING_QUERY } from '../src/background-requests.ts';
import { test,afterEach } from 'node:test';
import { cleanupHarnesses,createHarness } from './support.ts';
afterEach(cleanupHarnesses);

const posixOnly = { skip: process.platform !== 'darwin' && process.platform !== 'linux' };
function makeSharedDirectory(path: string) {
  const root = join(realpathSync(dirname(path)), SHARED_BACKGROUND_DIRECTORY);
  mkdirSync(root, { mode: 0o700 });
  return root;
}

test('shared Background refuses unexplained Supervisor state before initialization', posixOnly, async t => {
  for (const database of ['absent', 'empty file', 'SQLite without schema']) await t.test(database, subtest => {
    const root = makeSharedDirectory(createHarness().path);
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const supervisor = join(root, 'supervisor');
    const marker = join(supervisor, 'fixture.txt');
    mkdirSync(supervisor, { mode: 0o700 });
    writeFileSync(marker, 'inert Supervisor fixture', { mode: 0o600 });
    if (database !== 'absent') writeFileSync(path, '', { mode: 0o600 });
    if (database === 'SQLite without schema') {
      const db = new DatabaseSync(path);
      try { db.exec('VACUUM'); }
      finally { db.close(); }
      assert.ok(readFileSync(path).length > 0);
    }
    const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
    const snapshot = () => {
      const entries = readdirSync(root).sort();
      return { entries, files: readdirSync(supervisor), marker: digest(marker),
        database: entries.includes(SHARED_BACKGROUND_DATABASE) ? digest(path) : null };
    };
    const before = snapshot();
    assert.throws(() => openStore({ path, sharedBackground: true }).close(), /unexplained shared Supervisor state/);
    const after = snapshot();
    assert.deepEqual(after, before);
    subtest.diagnostic(JSON.stringify({ before, after }));
  });
});

test('shared reservations are atomic across handles and an ambiguous writer retains its slot', posixOnly, t => {
  const h = createHarness();
  const path = join(makeSharedDirectory(h.path), SHARED_BACKGROUND_DATABASE);
  const first = openStore({ path, sharedBackground: true, busyTimeoutMs: 25 });
  const peer = openStore({ path, sharedBackground: true, busyTimeoutMs: 25 });
  const lock = new DatabaseSync(path);
  t.after(() => { lock.close(); peer.close(); first.close(); });
  const journal = first.backgroundRequests(), receiver = peer.backgroundRequests();
  const owner = { instance: 'host-a', pid: 100, start: 'a' }, other = { instance: 'host-b', pid: 101, start: 'b' };
  const budget = { capacity: 1 }, session = { kind: 'parent-session' as const, workspace: '/work', sessionId: 'session-a' };
  assert.equal(journal.accept('a', 'request', 'digest', owner, budget).prior, false);
  assert.equal(receiver.accept('a', 'request', 'digest', other, budget).prior, true);
  assert.throws(() => receiver.accept('unrelated', 'request', 'digest', other, budget), /execution capacity reached/);
  assert.throws(() => receiver.dispatch('a', 'request', other), /stale-execution-owner/);
  const expected = receiver.sharedUnfinishedReservations(1)[0]!;
  assert.equal(receiver.recoverShared(expected, 'not-launched', () => false)?.state, 'accepted');
  journal.dispatch('a', 'request', owner);
  assert.equal(receiver.recoverShared(expected, 'not-launched', () => true)?.state, 'dispatching');
  journal.operation('a', 'request', { operationId: 'operation', taskId: 'task', token: 'attempt' }, owner);
  first.registerOperation({ operationId: 'operation', taskId: 'task', launchToken: 'attempt', owner: session,
    observer: { kind: 'local-supervisor', version: '1' } });
  journal.finish('a', 'request', 'receipt', owner);
  assert.equal(receiver.executionOwner('operation')?.instance, 'host-a');
  assert.throws(() => receiver.finish('a', 'request', 'changed', owner), /stale-execution-owner/);
  assert.throws(() => receiver.accept('b', 'request', 'digest', other, budget), /capacity/);
  first.recordTerminalOutcome({ operationId: 'operation', owner: session, eventId: 'terminal', outcome: 'succeeded', evidence: [], reason: 'Fixture completed' });
  lock.exec('BEGIN IMMEDIATE');
  const start = performance.now();
  try { assert.throws(() => receiver.accept('b', 'request', 'digest', other, budget), /Another process is writing/); }
  finally { lock.exec('ROLLBACK'); }
  t.diagnostic(`25 ms SQLite busy timeout returned after ${(performance.now() - start).toFixed(1)} ms`);
  assert.equal(receiver.read('b', 'request'), undefined);
  assert.equal(receiver.accept('b', 'request', 'digest', other, budget).prior, false);
});

test('shared Background startup repairs a changed catalog under the writer lock', posixOnly, t => {
  const path = join(makeSharedDirectory(createHarness().path), SHARED_BACKGROUND_DATABASE);
  const options = { path, sharedBackground: true, busyTimeoutMs: 0 } as const;
  openStore(options).close();
  const peer = new DatabaseSync(path);
  t.after(() => peer.close());
  peer.exec('DROP INDEX background_requests_pending; BEGIN IMMEDIATE');
  try {
    assert.throws(() => openStore(options).close(), { code: 'store-busy' });
  } finally { peer.exec('ROLLBACK'); }
  const repaired = openStore(options);
  try {
    const journal = repaired.backgroundRequests();
    journal.accept('a', 'request', 'digest', { instance: 'host', pid: process.pid, start: 'fixture' }, { capacity: 1 });
    assert.equal(journal.pending()[0]?.key, 'request');
  } finally { repaired.close(); }
});

test('shared Background refuses a coordinator with legacy history before any mutation', posixOnly, () => {
  const h = createHarness();
  const journal = h.store.backgroundRequests();
  journal.accept('legacy', 'request', 'digest');
  const before = journal.read('legacy', 'request');
  assert.throws(() => openStore({ path: h.path, sharedBackground: true }), /reserved database/);
  assert.deepEqual(journal.read('legacy', 'request'), before);
  const shared = openStore({ path: join(makeSharedDirectory(h.path), SHARED_BACKGROUND_DATABASE), sharedBackground: true });
  try {
    assert.throws(() => openStore({ path: shared.path }), /requires a fresh isolated namespace/);
    assert.equal(shared.backgroundRequests().read('legacy', 'request'), undefined);
  } finally { shared.close(); }
});
test('launch reasons use the accepted journal and writer identity but never bearer tokens',()=>{
  const h=createHarness(), journal=h.store.subagentLaunchJournal(), epoch=journal.epoch('instance');
  journal.accept('owner','key','secret-digest',epoch);
  const reason=journal.lifecycleReasons()[0]!;
  assert.equal(reason.kind,'task'); assert.equal(reason.executionDeadline,null);
  assert.ok(reason.lastProgressAt); assert.equal(reason.management.epoch,epoch);
  assert.doesNotMatch(JSON.stringify(reason),/secret-digest/);
  journal.finish('owner','key',epoch,{});
  assert.deepEqual(journal.lifecycleReasons(),[]);
});
test('accepted request reasons follow durable progress without exposing execution tokens or inventing expiry',()=>{
  const h=createHarness(), journal=h.store.backgroundRequests();
  journal.accept('owner','request','digest'); journal.dispatch('owner','request');
  journal.operation('owner','request',{operationId:'op',taskId:'task',token:'SECRET'});
  h.reopen();
  const reasons=h.store.backgroundRequests().lifecycleReasons();
  assert.equal(reasons.length,1);
  assert.equal(reasons[0]?.kind,'task');
  assert.deepEqual(reasons[0]?.operations,[{operationId:'op',taskId:'task'}]);
  assert.equal(reasons[0]?.executionDeadline,null);
  assert.equal(reasons[0]?.nextDeadline,null);
  assert.ok(reasons[0]?.lastProgressAt);
  assert.doesNotMatch(JSON.stringify(reasons),/SECRET|digest/);
  h.store.backgroundRequests().finish('owner','request',{});
  assert.deepEqual(h.store.backgroundRequests().lifecycleReasons(),[]);
});
test('Background request replay retains prepared identities across writer loss and refuses changed content',()=>{
  const h=createHarness(),owner='workspace/session',key='native-tool-call';
  let journal=h.store.backgroundRequests();
  assert.equal(journal.accept(owner,key,'digest').prior,false);journal.dispatch(owner,key);
  journal.operation(owner,key,{operationId:'exact-operation',taskId:'exact-task',token:'exact-token'});
  h.reopen();journal=h.store.backgroundRequests();
  assert.equal(journal.accept(owner,key,'digest').prior,true);
  assert.throws(()=>journal.accept(owner,key,'changed'),/request-conflict/);
  assert.throws(()=>journal.dispatch(owner,key),/already dispatched/);
  assert.deepEqual(journal.pending()[0]?.operations,[{operationId:'exact-operation',taskId:'exact-task',token:'exact-token'}]);
  journal.finish(owner,key,{status:'outcome_unknown',operations:journal.pending()[0]!.operations});
  h.reopen();journal=h.store.backgroundRequests();assert.equal(journal.pending().length,0);
  assert.deepEqual(journal.accept(owner,key,'digest').record.result,{status:'outcome_unknown',operations:[{operationId:'exact-operation',taskId:'exact-task',token:'exact-token'}]});
});

test('pending request migration tolerates non-JSON coordinator keys and excludes large returned history with an indexed bounded query',()=>{
  const h=createHarness();h.closeStore();
  const db=new DatabaseSync(h.path);
  const key=(owner:string,value:string)=>'background-request-v1:'+createHash('sha256').update(JSON.stringify([owner,value])).digest('hex');
  const insert=db.prepare('INSERT INTO coordinator_state (key,value) VALUES (?,?)');
  db.exec('BEGIN');
  insert.run('unrelated-counter','not-json');
  insert.run('another-counter','17');
  for(let i=0;i<10000;i++)insert.run(key('owner',`done-${i}`),JSON.stringify({owner:'owner',key:`done-${i}`,digest:'same',state:'returned',operations:[],result:{receipt:`receipt-${i}`,text:'x'.repeat(4096)}}));
  for(let i=0;i<260;i++)insert.run(key('owner',`pending-${i}`),JSON.stringify({owner:'owner',key:`pending-${i}`,digest:'same',state:i%2?'dispatching':'accepted',operations:[{operationId:`operation-${i}`,taskId:`task-${i}`,token:`token-${i}`}]}));
  db.exec('COMMIT');
  h.reopen();let journal=h.store.backgroundRequests();
  const plan=db.prepare('EXPLAIN QUERY PLAN '+BACKGROUND_PENDING_QUERY).all(128).map(row=>String(row.detail)).join(' ');
  assert.match(plan,/USING INDEX background_requests_pending/);assert.doesNotMatch(plan,/TEMP B-TREE/);
  assert.equal(journal.hasSharedRecoveryWork(),true);
  assert.equal(journal.hasPending(),true);assert.equal(journal.pending().length,128);
  assert.throws(()=>journal.pending(129),/batch limit/);
  const recovered=new Set<string>();
  for(;;){const batch=journal.pending();if(!batch.length)break;assert.ok(batch.length<=128);
    for(const prior of batch){assert.equal(recovered.has(prior.key),false);recovered.add(prior.key);journal.finish(prior.owner,prior.key,{status:'outcome_unknown',operations:prior.operations});}}
  assert.equal(recovered.size,260);assert.equal(journal.hasPending(),false);
  assert.equal(journal.hasSharedRecoveryWork(),false);
  h.reopen();journal=h.store.backgroundRequests();
  assert.equal(journal.read('owner','done-9999')?.result && (journal.read('owner','done-9999')!.result as any).receipt,'receipt-9999');
  assert.deepEqual(journal.read('owner','pending-259')?.result,{status:'outcome_unknown',operations:[{operationId:'operation-259',taskId:'task-259',token:'token-259'}]});
  assert.equal(db.prepare("SELECT value FROM coordinator_state WHERE key='unrelated-counter'").get()?.value,'not-json');
  db.close();
});
