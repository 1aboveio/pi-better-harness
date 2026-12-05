import { exerciseMxc } from './mxc-beta.ts';
import { probe, spawn, getPlatformSupport } from '@microsoft/mxc-sdk/v1';
import { once } from 'node:events';
import { createServer, connect } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buffer } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const exe = join(process.cwd(), 'qa.exe');
const root = mkdtempSync(join(tmpdir(),'harness-console-'));
let hits = 0;
const listener = createServer(s => { hits++; s.end('ok'); });
try {
    const replace = req => ({...req,command:`"${exe}" pipe`,filesystem:{...req.filesystem,readonlyPaths:[exe]}});
    try { await exerciseMxc({getPlatformSupport,probe:r=>probe(replace(r)),spawn:r=>spawn(replace(r))}); console.log('Console pipes and explicit file policy passed'); }
    catch(e) { console.log('Console pipe/file outcome',String(e)); }
    const privatePath = join(root,'private');
    writeFileSync(privatePath,'protected');
    const run = args => spawn({containment:{type:'processcontainer'},command:`"${exe}" ${args}`,workingDirectory:root,filesystem:{readonlyPaths:[exe],readwritePaths:[root],deniedPaths:[privatePath]},network:{egress:{default:'deny'},ingress:{default:'deny',hostLoopback:'deny'}},timeoutMs:10000});
    listener.listen(0,'127.0.0.1'); await once(listener,'listening');
    const port=listener.address().port; assert.equal((await buffer(connect(port,'127.0.0.1'))).toString(),'ok');
    const netChild=await run('network '+port);
    try {
        const [out,err,status]=await Promise.all([buffer(netChild.standardOutput),buffer(netChild.standardError),netChild.wait()]);
        console.log('Console loopback',JSON.stringify({hits,out:out.toString().trim(),err:err.toString().trim(),status}));
    } finally { netChild.dispose(); }
    const tree=await run('tree');
    const marker=join(root,'live');
    try {
        for(let i=0;i<50 && !existsSync(marker);i++) await delay(100);
        const pids=existsSync(marker)?readFileSync(marker,'utf8').trim().split(' ').map(Number):[];
        const live=pid=>{try {process.kill(pid,0); return true} catch(e){if(e.code==='ESRCH')return false;throw e}};
        const before=pids.map(live);tree.kill();const result=await tree.wait();await delay(600);
        console.log('Console cancellation',JSON.stringify({pids,before,after:pids.map(live),result}));
    } finally { tree.dispose(); }
} finally { listener.close(); rmSync(root,{recursive:true,force:true}); }
