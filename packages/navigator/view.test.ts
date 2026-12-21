import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { getNavigatorView, setNavigatorView, loadNavigatorView, treeRows, mergeAgentAttempts, ensureBackgroundWorkNavigator,
  disposeBackgroundWorkNavigator, registerBackgroundWorkProvider, registerNavigatorToolStyle, type BackgroundWorkRow } from './index.ts';
const row = (providerId: string, id: string, extra: Partial<BackgroundWorkRow> = {}): BackgroundWorkRow => ({providerId,id,name:id,status:'running',statusTone:'running',kind:'task',elapsed:'2m',primary:'running',sortStartedAt:1,...extra});

test('tree keeps agents as peers, attaches tasks once and retains children with absent agents', () => {
  const result = treeRows([row('subagents','old',{agentId:'worker',sortStartedAt:1}),row('subagents','new',{agentId:'worker',sortStartedAt:2}),
    row('subagents','main'),row('background-tasks','child',{parentAgentId:'worker'}),row('background-tasks','direct'),
    row('background-tasks','orphan',{parentAgentId:'finished'})]);
  assert.deepEqual(result.map(r=>r.id),['main','direct','new','child','orphan']);
  assert.deepEqual(result.map(r=>r.treeDepth),[0,1,0,1,1]);
  assert.match(result[4].ownerGroupLabel!,/finished/);
});

test('view persists, switches mounted TUI immediately and renders at narrow and wide widths', t => {
  const program = process.env.TERM_PROGRAM;
  process.env.TERM_PROGRAM = 'kitty';
  t.after(() => {
    if (program === undefined) delete process.env.TERM_PROGRAM;
    else process.env.TERM_PROGRAM = program;
  });
  const root=mkdtempSync(join(tmpdir(),'navigator-view-')), prior=process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR=root;
  let widget:any, editor:any;
  const theme={fg:(_tone:string,value:string)=>value, bg:(_tone:string,value:string)=>'\x1b[7m'+value+'\x1b[27m'};
  const ui={theme,setStatus(){},setWidget(_key:string,value:any){widget=value;},getEditorComponent:()=>editor,setEditorComponent:(value:any)=>{editor=value;}};
  const ctx={mode:'tui',hasUI:true,cwd:root,ui,sessionManager:{getSessionId:()=> 'view-test'}} as any;
  const common={visibleCount:()=>1,detail:()=>null,close:(id:string)=>({action:'not-closable',providerId:'test',id}),armCloseLabel:()=>''};
  const offA=registerBackgroundWorkProvider({...common,id:'subagents',label:'Subagents',priority:10,
    parentRow:()=>row('subagents','main',{name:'Main'}),listRows:()=>[row('subagents','old-attempt',{agentId:'worker',name:'developer',sortStartedAt:1}),row('subagents','new-attempt',{agentId:'worker',name:'developer',sortStartedAt:2})]});
  let providerReads = 0;
  const offB=registerBackgroundWorkProvider({...common,id:'background-tasks',label:'Background Tasks',priority:20,
    listRows:()=>{ providerReads++; return [row('background-tasks','download',{parentAgentId:'worker'}),row('background-tasks','watch-pr')]; }});
  try {
    loadNavigatorView(); assert.equal(getNavigatorView(),'flatten');
    ensureBackgroundWorkNavigator(ctx,{createDefaultEditor:()=>({getText:()=>'',handleInput(){}}),isOpenTrigger:data=>data==='left',matchKey:(data,key)=>data===key,truncate:truncateToWidth});
    const writes: string[] = [];
    const pointer = '\x1b]22;pointer\x1b\\';
    const reset = '\x1b]22;\x1b\\';
    const mounted = widget({requestRender(){}, terminal:{write:(data:string)=>writes.push(data)}}, theme);
    const render = (width:number) => mounted.render(width) as string[];
    assert.match(render(100).join('\n'),/subagents/);
    assert.equal((render(100).join('\n').match(/developer/g) ?? []).length,1,'flatten merges attempts of one conversation');
    const y = render(100).findIndex(line => line.endsWith('[Flat] / Tree'));
    assert.ok(y >= 0);
    const move = {type:'move', button:'none', x:99, y, width:100};
    const reads = providerReads;
    assert.deepEqual(mounted.handleMouse(move), {handled:true, render:true});
    assert.match(render(100)[y]!, /\x1b\[7m≡ \[Flat\] \/ Tree\x1b\[27m$/);
    assert.deepEqual(mounted.handleMouse(move), {handled:true, render:false});
    assert.deepEqual(writes, [pointer]);
    assert.deepEqual(mounted.handleMouse({...move, type:'leave', y:-1}), {handled:true, render:true});
    assert.deepEqual(writes, [pointer, reset]);
    assert.doesNotMatch(render(100)[y]!, /\x1b\[7m/);
    assert.equal(providerReads, reads, 'hover and paint reuse the visible rows');
    mounted.handleMouse({...move, type:'press', button:'left'});
    mounted.handleMouse({...move, type:'click', button:'left', x:0});
    assert.equal(getNavigatorView(),'flatten', 'releasing outside the switch cancels the click');
    mounted.handleMouse({...move, type:'press', button:'left'});
    mounted.handleMouse({...move, type:'click', button:'left'});
    assert.equal(getNavigatorView(),'tree');
    assert.match(render(100).join('\n'), /Flat \/ \[Tree\]/);
    const previews=[];
    for(const width of [40,80,120]) {
      const lines=render(width); assert.ok(lines.every(line=>visibleWidth(line)<=width));
      const text=lines.join('\n'); assert.match(text,/work/);assert.match(text,/└─.*download/);assert.doesNotMatch(text,/background tasks/);
      previews.push(`${width} columns\n${text}`);
    }
    writeFileSync('/tmp/pi-navigator-view-preview.txt',previews.join('\n\n'));
    assert.equal(JSON.parse(readFileSync(join(root,'settings.json'),'utf8')).piBetterHarness.navigatorView,'tree');
    loadNavigatorView();assert.equal(getNavigatorView(),'tree');
    const input = editor({},theme,{});
    input.handleInput('left');
    input.handleInput('v');
    assert.equal(getNavigatorView(),'flatten');
    assert.match(render(100).join('\n'),/background tasks/);assert.doesNotMatch(render(100).join('\n'),/└─/);
    assert.throws(()=>setNavigatorView('nested'),/tree or flatten/);

    let compact = true;
    const style = registerNavigatorToolStyle(ctx, { enabled: () => compact, select: value => { compact = value; } });
    try {
      const clickSwitch = (label: string) => {
        const lines = render(100);
        const y = lines.findIndex(line => line.includes('⚒'));
        assert.ok(y >= 0);
        const x = lines[y]!.indexOf(label);
        assert.ok(x >= 0);
        const event = { button: 'left', x, y, width: 100 };
        writes.length = 0;
        mounted.handleMouse({ ...event, type: 'move', button: 'none' });
        mounted.handleMouse({ ...event, type: 'move', button: 'none', x: 0 });
        assert.deepEqual(writes, [pointer, reset], label);
        assert.deepEqual(mounted.handleMouse({ ...event, type: 'press' }), { handled: true, render: false });
        assert.deepEqual(mounted.handleMouse({ ...event, type: 'click' }), { handled: true, render: true });
      };
      clickSwitch('Tree');
      assert.match(render(100).join('\n'), /≡ Flat \/ \[Tree\] {3}⚒ \[Compact\] \/ Full/);
      clickSwitch('Full');
      assert.match(render(100).join('\n'), /≡ Flat \/ \[Tree\] {3}⚒ Compact \/ \[Full\]/);
    } finally { style.dispose(); }
  } finally {disposeBackgroundWorkNavigator(ctx);offA();offB();process.env.PI_CODING_AGENT_DIR=prior; if(prior===undefined) delete process.env.PI_CODING_AGENT_DIR;rmSync(root,{recursive:true,force:true});}
});


test('attempt merge preserves distinct same-name agents, tasks and latest failure', () => {
  const rows = [row('subagents','old',{agentId:'a',name:'developer',sortStartedAt:1}),
    row('subagents','failed',{agentId:'a',name:'developer',sortStartedAt:2,status:'failed',statusTone:'failed',expiresAt:30000}),
    row('subagents','other',{agentId:'b',name:'developer'}),row('background-tasks','task',{parentAgentId:'a'}),
    row('subagents','runtime-observation',{kind:'observation',status:'degraded'})];
  const result=mergeAgentAttempts(rows);
  assert.deepEqual(result.map(row=>row.id),['failed','other','task','runtime-observation']);
  assert.equal(result[0].expiresAt,30000);
  assert.equal(result[0].status,'failed');
});
