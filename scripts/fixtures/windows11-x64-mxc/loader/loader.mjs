import { getPlatformSupport, spawn } from '@microsoft/mxc-sdk/v1';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';

const osGroups=execFileSync('whoami',['/groups','/fo','csv'],{encoding:'utf8'});
const medium=osGroups.includes('S-1-16-8192');
if(!medium) throw Error('Expected medium integrity');
console.log('token medium, admin SID present:',osGroups.includes('S-1-5-32-544'));
const root=mkdtempSync(join(tmpdir(),'harness-loader-'));
const node=process.execPath, helper=join(process.cwd(),'loader.exe'), priv=join(root,'private');
const dlls=['crypt32.dll','ws2_32.dll','user32.dll','dbghelp.dll','advapi32.dll','iphlpapi.dll','userenv.dll','shell32.dll','ole32.dll','winmm.dll','kernel32.dll'];
try {
    writeFileSync(priv,'control');
    console.log('discovery',getPlatformSupport().availableMethods);
    console.log('outside Node:',execFileSync(node,['--version'],{encoding:'utf8'}).trim());
    console.log('outside modules:',execFileSync(helper,[],{encoding:'utf8'}).trim().replaceAll('\n',' '));
    const test=async (exe,args,win32k=false) => {
        const req={containment:{type:'processcontainer'},command:`"${exe}" ${args}`,workingDirectory:root,
            filesystem:{readwritePaths:[root],readonlyPaths:[exe],deniedPaths:[priv]},
            network:{egress:{default:'deny'},ingress:{default:'deny',hostLoopback:'deny'}},timeoutMs:6500,...(win32k?{ui:{disable:false}}:{})};
        const child=await spawn(req);
        try {
            const [out,err,exit]=await Promise.all([buffer(child.standardOutput),buffer(child.standardError),child.wait()]);
            console.log('probe', JSON.stringify({target:exe===node?'node':'loader',args,win32k,pid:child.id,
                exit:exit.exitCode,timedOut:exit.timedOut,out:out.toString().trim(),err:err.toString().trim().slice(0,200)}));
        } finally {child.dispose()}
    };
    await test(node,'--version'); await test(node,'--version',true);
    for(const dll of dlls) { await test(helper,dll); await test(helper,dll,true); }
    await test(helper,'',true);
} finally {rmSync(root,{recursive:true,force:true})}
