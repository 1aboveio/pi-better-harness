import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,chmodSync,realpathSync,rmSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID,randomBytes,createHash } from 'node:crypto';
import { readBackgroundAuthority } from './managed-authority.js';
import { readAdmissionStartToken, readProcessStartTokenFresh } from './process-identity.js';
test('admission reads the same start time across client and server time zones', () => {
 const previous = process.env.TZ;
 try {
  process.env.TZ = 'Asia/Shanghai';
  const clientStart = readAdmissionStartToken(process.pid);
  process.env.TZ = 'UTC';
  assert.ok(clientStart);
  assert.equal(readAdmissionStartToken(process.pid), clientStart);
 } finally {
  if (previous === undefined) delete process.env.TZ;
  else process.env.TZ = previous;
 }
});
test('Background admission authenticates exact instance, secret, native identity and protected grant',()=>{
 const root=realpathSync(mkdtempSync('/tmp/bg-authority-')),directory=join(root,'background-tool-admission');mkdirSync(directory,{mode:0o700});
 const id=randomUUID(),secret=randomBytes(32).toString('hex'),path=join(directory,`${id}.json`),authority={id,secret};
 const record={version:2,id,secretHash:createHash('sha256').update(secret).digest('hex'),instanceId:'server',key:'call',tool:'bg_task_spawn',owner:{sessionId:'native',workspace:root},branchIds:['exact-branch'],pid:process.pid,start:readAdmissionStartToken(process.pid)};
 const write=()=>writeFileSync(path,JSON.stringify(record),{mode:0o600});
 try {write();assert.equal(readBackgroundAuthority(root,'server',authority).owner.sessionId,'native');
 record.version=1;record.start=readProcessStartTokenFresh(process.pid);write();
 assert.equal(readBackgroundAuthority(root,'server',authority).owner.sessionId,'native');
 record.version=2;record.start=readAdmissionStartToken(process.pid);write();
 assert.throws(()=>readBackgroundAuthority(root,'other-server',authority),/refused/);
 assert.throws(()=>readBackgroundAuthority(root,'server',{id,secret:'0'.repeat(64)}),/refused/);
 record.start='different-start';write();assert.throws(()=>readBackgroundAuthority(root,'server',authority),/identity changed/);
 record.start=readAdmissionStartToken(process.pid)!;write();chmodSync(path,0o644);assert.throws(()=>readBackgroundAuthority(root,'server',authority),/refused/);
 chmodSync(path,0o600);rmSync(path);assert.throws(()=>readBackgroundAuthority(root,'server',authority));
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('only an authenticated trusted parent watch grant can supply a private regular session file', () => {
 const root = realpathSync(mkdtempSync(join(tmpdir(), 'bg-watch-authority-')));
 const directory = join(root, 'background-tool-admission');
 const session = join(root, 'session.jsonl');
 const alias = join(root, 'session-alias.jsonl');
 const id = randomUUID(), secret = randomBytes(32).toString('hex'), authority = { id, secret };
 const path = join(directory, `${id}.json`);
 const record = { version: 2, id, secretHash: createHash('sha256').update(secret).digest('hex'), instanceId: 'server',
   key: 'watch', tool: 'watch_delivery', owner: { kind: 'parent-session', sessionId: 'native', workspace: root },
   branchIds: ['exact-branch'], pid: process.pid, start: readAdmissionStartToken(process.pid),
   projectTrusted: true, supervisorSessionFile: session };
 const read = (change = {}) => {
   writeFileSync(path, JSON.stringify({ ...record, ...change }), { mode: 0o600 });
   return readBackgroundAuthority(root, 'server', authority).supervisorSessionFile;
 };
 try {
   mkdirSync(directory, { mode: 0o700 });
   writeFileSync(session, '', { mode: 0o600 });
   assert.equal(read({ supervisorSessionFile: `${directory}/../session.jsonl` }), session);
   assert.throws(() => readBackgroundAuthority(root, 'server', { id, secret: '0'.repeat(64) }), /refused/);
   assert.equal(read({ tool: 'bg_task_spawn' }), undefined);
   assert.equal(read({ projectTrusted: false }), undefined);
   assert.equal(read({ owner: { ...record.owner, kind: 'worker-conversation' } }), undefined);
   assert.equal(read({ supervisorSessionFile: 'session.jsonl' }), undefined);
   assert.equal(read({ supervisorSessionFile: `${root}/${'x'.repeat(4096)}` }), undefined);
   assert.equal(read({ supervisorSessionFile: root }), undefined);
   if (process.platform !== 'win32') {
     symlinkSync(session, alias);
     assert.equal(read({ supervisorSessionFile: alias }), undefined);
     chmodSync(session, 0o664);
     assert.equal(read(), undefined);
   }
 } finally { rmSync(root, { recursive: true, force: true }); }
});
