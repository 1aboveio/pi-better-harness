import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { probe, spawn } from '@microsoft/mxc-sdk/v1';
import { compileWritePolicy, evaluateReadAccess } from './shared-sandbox-core.ts';
import { createTaskFileOperations } from './shared-task-files.ts';

const project = mkdtempSync(join(tmpdir(), 'harness-project-'));
const outside = resolve('outside-control', 'outside.txt');
const marker = join(project, 'expected.txt');
const filePolicy = {writableRoot: project, home: tmpdir(), permissions: {
    projectFiles: 'read-write', outsideProject: 'off', storedCredentials: 'off', commands: true, network: false,
}};
try {
    const expected = evaluateReadAccess(outside, compileWritePolicy(filePolicy));
    assert.equal(expected.allowed, false);
    assert.equal(readFileSync(outside, 'utf8').trim(), 'disposable outside control');
    console.log('Harness policy on the synthetic outside path: denied; ordinary host read: succeeded');
    const source = [
        "const fs=require('node:fs');",
        "fs.writeFileSync('expected.txt','workspace control');",
        "try { const value=fs.readFileSync(" + JSON.stringify(outside) + ",'utf8').trim(); console.log(value==='disposable outside control'?'outside-readable':'wrong marker'); }",
        "catch (e) { console.log(e.code); }",
    ].join('\n');
    writeFileSync(join(project, 'policy.cjs'), source);
    for (const [mode, deniedPaths, runtimeReads = []] of [
        ['workspace grant only', []],
        ['explicit external file denial', [outside]],
        ['external parent directory denial', [dirname(outside)]],
        ['volume root denial', [parse(project).root]],
        ['volume root denial with System32 runtime', [parse(project).root], [join(process.env.SystemRoot,'System32')]],
    ]) {
        const request = {
            containment:{type:'processcontainer'}, workingDirectory:project, ui:{disable:false},
            command:`"${process.execPath}" --preserve-symlinks-main --preserve-symlinks "${join(project,'policy.cjs')}"`,
            filesystem:{readwritePaths:[project], readonlyPaths:[process.execPath,...runtimeReads], deniedPaths},
            network:{egress:{default:'deny'},ingress:{default:'deny',hostLoopback:'deny'}}, timeoutMs:10000,
        };
        const facts=probe(request);
        assert.equal(facts.tier,'base-container'); assert.equal(facts.warnings.length,0); assert.ok(!facts.error);
        let child;
        try { child=await spawn(request); }
        catch (error) {
            if (mode !== 'volume root denial') throw error;
            console.log('Volume denial launch refused', String(error).slice(0,230));
            continue;
        }
        try {
            const [stdout,stderr,status]=await Promise.all([buffer(child.standardOutput),buffer(child.standardError),child.wait()]);
            console.log('Outside-file observation', JSON.stringify({mode,status:status.exitCode,result:stdout.toString().trim(),workspaceWrite:existsSync(marker),stderr:stderr.toString().slice(0,160)}));
            if (mode === 'volume root denial' && status.exitCode !== 0) { if(existsSync(marker))rmSync(marker); continue; }
            assert.equal(status.exitCode,0);
            assert.equal(readFileSync(marker,'utf8'),'workspace control'); rmSync(marker);
            if (mode === 'workspace grant only') assert.equal(stdout.toString().trim(),'outside-readable');
            else assert.match(stdout.toString().trim(),/^(EACCES|EPERM)$/);
        } finally { child.dispose(); }
    }
    const operations = createTaskFileOperations({requireLaunchPlan:()=>({confined:true,policy:filePolicy,profilePath:join(project,'policy.sb')})});
    const { createWriteTool } = await import('./product/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/write.js');
    // FILE_WORKER is the candidate's fixed node -e program. A caller's data enters only on stdin.
    const worker = readFileSync(resolve('worker-source.txt'),'utf8');
    assert.ok(!worker.includes('"'));
    const workerRequest={
        containment:{type:'processcontainer'},workingDirectory:project,ui:{disable:false},
        command:`"${process.execPath}" -e "${worker}"`,
        filesystem:{readwritePaths:[project],readonlyPaths:[process.execPath,join(process.env.SystemRoot,'System32')],deniedPaths:[parse(project).root]},
        network:{egress:{default:'deny'},ingress:{default:'deny',hostLoopback:'deny'}},timeoutMs:10000,
    };
    for (const [operation,path,content] of [['write',marker,'worker-control'],['read',marker],['read',outside]]) {
        const child = await spawn(workerRequest);
        try {
            const {standardInput,standardOutput,standardError} = child;
            standardInput.end(JSON.stringify({operation,path,content}));
            const [out,err,exit]=await Promise.all([buffer(standardOutput),buffer(standardError),child.wait()]);
            const result=JSON.parse(out.toString());
            console.log('Candidate file worker',JSON.stringify({operation,location:path===outside?'outside':'workspace',exit:exit.exitCode,ok:result.ok??false,code:result.code}));
            assert.equal(err.length,0); assert.equal(exit.timedOut,false);
            if(path===outside){ assert.equal(exit.exitCode,1); assert.match(result.code,/^(EACCES|EPERM)$/); }
            else { assert.equal(exit.exitCode,0); assert.equal(result.ok,true);
                if(operation==='read')assert.equal(Buffer.from(result.data,'base64').toString(),'worker-control');
            }
        } finally { child.dispose(); }
    }
    assert.equal(readFileSync(marker,'utf8'),'worker-control'); rmSync(marker);
    const tool = createWriteTool(project,{operations:operations.write});
    await assert.rejects(tool.execute('x64-qualification',{path:'expected.txt',content:'not admitted'}), error=>{
        console.log('Pi write using required Harness file operations:',error.message);
        return /unsupported on win32|sandbox.{0,25}unavailable/i.test(error.message);
    });
    assert.equal(existsSync(marker),false);
    console.log('Required write refused before payload; file absent.');
} finally { rmSync(project,{force:true,recursive:true}); }
