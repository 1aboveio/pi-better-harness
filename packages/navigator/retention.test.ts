import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createTerminalRowRetention, observeNavigatorLaunch, ensureBackgroundWorkNavigator, disposeBackgroundWorkNavigator, registerBackgroundWorkProvider, refreshBackgroundWorkNavigator, type BackgroundWorkRow} from './index.ts';
const row: BackgroundWorkRow = {providerId:'tasks', id:'one', status:'failed', statusTone:'failed', kind:'task', elapsed:'', primary:'failure', sortStartedAt:0, expiresAt:100};
test('only finished work expires after thirty seconds, regardless of the row color', () => {
  const groups = [
    { kind: 'process', active: ['starting', 'running'], finished: ['succeeded', 'failed', 'cancelled', 'timed_out', 'lost'] },
    { kind: 'watch', active: ['starting', 'running'], finished: ['succeeded', 'failed', 'cancelled', 'timed_out', 'lost'] },
    { kind: 'subagent', active: ['running', 'waiting', 'orphaned', 'held'], finished: ['completed', 'failed', 'cancelled', 'killed', 'lost'] },
    { kind: 'ssh connection', active: ['waiting for login', 'connected', 'disconnecting'], finished: ['closed'] },
    { kind: 'launch-error', active: [], finished: ['failed'] },
    { kind: 'observation', active: ['degraded'], finished: [] },
  ];
  for (const { kind, active, finished } of groups) {
    const cache = createTerminalRowRetention();
    const rows = [...active, ...finished].map(status => ({
      ...row, kind, id: status, status, statusTone: 'warning' as const, expiresAt: undefined,
    }));
    cache.merge(rows, 0);
    assert.equal(cache.merge(rows, 29_999).length, rows.length, kind);
    assert.deepEqual(cache.merge(rows, 30_000).map(item => item.status), active, kind);
    assert.deepEqual(cache.merge(rows, 60_000).map(item => item.status), active, kind);
  }
});

test('a resumed task clears its previous deadline and gets a full window when it finishes again', () => {
  const cache = createTerminalRowRetention();
  const running = { ...row, status: 'running', expiresAt: undefined };
  cache.merge([row], 0);
  cache.merge([running], 15_000);
  assert.deepEqual(cache.merge([running], 30_000), [running]);
  const completed = { ...row, status: 'completed' };
  assert.equal(cache.merge([completed], 31_000)[0]?.expiresAt, 61_000);
  assert.equal(cache.merge([], 60_999).length, 1);
  assert.equal(cache.merge([], 61_000).length, 0);
});

test('a late terminal observation remains for thirty seconds, including omission and reconnect', () => {
 const cache=createTerminalRowRetention();
 assert.equal(cache.merge([row],10000)[0].expiresAt,40000);
 assert.equal(cache.merge([],10001).length,1);
 assert.equal(cache.merge([row],39999).length,1);
 assert.equal(cache.merge([row],40000).length,0);
 assert.equal(cache.merge([row],50000).length,0,'repeated refresh must not restart retention');
});
test('a rejected launch is visible in the actual main list and late failures cannot leak across sessions',async()=>{
 let widget:any;
 const ui={setWidget(_key:string,value:any){widget=value;},setStatus(){},setEditorComponent(){},getEditorComponent(){},theme:{fg:(_c:string,s:string)=>s}};
 const ctx={cwd:'/workspace',mode:'tui',hasUI:true,ui,sessionManager:{getSessionId:()=> 'first'}} as any;
 const deps={createDefaultEditor:()=>({}),isOpenTrigger:()=>false,matchKey:()=>false,truncate:(s:string)=>s};
 const unregister=registerBackgroundWorkProvider({id:'tasks',label:'Tasks',priority:10,visibleCount:()=>0,listRows:()=>[],detail:()=>null,armCloseLabel:()=> 'dismiss',close:id=>({action:'dismissed',providerId:'tasks',id})});
 const rendered=()=>typeof widget==='function'?widget({requestRender(){}},ui.theme).render(140).join('\n'):String(widget);
 try{
  ensureBackgroundWorkNavigator(ctx,deps);
  await assert.rejects(observeNavigatorLaunch(ctx,'tasks','request-1','Failed startup',async()=>{throw new Error('runtime startup timed out');}),/timed out/);
  assert.match(rendered(),/Failed startup/);
  refreshBackgroundWorkNavigator(ctx);assert.match(rendered(),/Failed startup/);
  let reject!:(e:Error)=>void;
  const pending=observeNavigatorLaunch(ctx,'tasks','late','Old session failure',()=>new Promise((_,no)=>{reject=no;}));
  const next={...ctx,sessionManager:{getSessionId:()=> 'second'}};
  ensureBackgroundWorkNavigator(next,deps);
  reject(new Error('late rejection'));await assert.rejects(pending);
  refreshBackgroundWorkNavigator(next);assert.doesNotMatch(rendered(),/Failed startup|Old session failure/);
 }finally{disposeBackgroundWorkNavigator();unregister();}
});
test('scope disposal and explicit dismissal clear retained rows',()=>{
 const cache=createTerminalRowRetention();cache.merge([row],0);cache.dismiss('one');assert.equal(cache.merge([],1).length,0);
 cache.merge([row],2);cache.clear();assert.equal(cache.merge([],3).length,0);
});
