import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { DaemonClient } from "../../pi-better-server/src/client.ts";
import { inspectDaemonOwner } from "../../pi-better-server/src/daemon-owner.ts";
import { makeEnv, waitFor } from "../../pi-better-server/test/helpers.ts";
import { registerLocalSessions } from "../lib/local-session-terminal.mjs";
import { consoleDaemon } from "../lib/console-daemon.mjs";

test("console launcher observes a stopped daemon, explicitly starts its owner and opens the filtered session", async t => {
  const env = makeEnv();
  writeFileSync(join(env.agentDir,"extensions","mcp-observation.ts"),`
    export default function (pi) {
      pi.on("session_start", (_,ctx) => {
        if (ctx.cwd !== ${JSON.stringify(env.cwd)}) return;
        pi.events.emit("pi-mcp-adapter/status/v1",{version:1,servers:[
          {name:"Docs",status:"connected",toolCount:2,env:{TOKEN:"fixture-secret"}},
          {name:"Local",status:"not-connected",toolCount:0,headers:{authorization:"fixture-secret"}}
        ]});
      });
    }
  `);
  const socket = join(env.serverDir,"pi-server.sock");
  const cli = fileURLToPath(new URL("../bin/pi-better-harness.mjs",import.meta.url));
  const launcher = spawn(process.execPath,[cli,"web"],{env:{...process.env,...env.vars,PI_HARNESS_WEB_UI:"1",
    PI_BETTER_HARNESS_ENABLE_SUPERVISOR:"1",BROWSER:"none"},stdio:["ignore","pipe","inherit"]});
  const exit = once(launcher,"exit");
  t.after(async()=>{ launcher.kill(); await exit; });
  const [line] = await Promise.race([once(launcher.stdout,"data"),exit.then(()=>{throw Error("Console launcher exited");})]);
  const url = new URL(line.toString().trim());
  assert.equal(url.pathname,"/server");
  const api = async (action,fields) => {
    const response = await fetch(url.origin+"/api",{method:"POST",headers:{origin:url.origin,authorization:"Bearer "+url.hash.slice(1),"content-type":"application/json"},
      body:JSON.stringify({action,...fields})});
    const body = await response.json(); assert.ok(response.ok,body.error); return body.result;
  };
  const browserEnabled = process.env.PI_CONSOLE_BROWSER_ACCEPTANCE === "1";
  const browserConfig = join(env.root,"browser.json");
  if (browserEnabled) writeFileSync(browserConfig,"{}");
  const browser = async (...args)=>(await promisify(execFile)("agent-browser",["--config",browserConfig,"--session","daemon-"+process.pid,...args],{timeout:30000})).stdout.trim();
  if (browserEnabled) {
    await browser("open",url.href); t.after(()=>browser("close"));
    await browser("wait","--text","Stopped");
    await browser("reload"); await browser("wait","--text","Stopped");
    await browser("click",'a[href="/prompts/edit"]'); await browser("wait","--text","Package validation");
    await browser("click",'a[href="/server"]'); await browser("wait","--text","Stopped");
  }
  assert.equal((await api("console_status")).status,"Stopped");
  writeFileSync(join(env.agentDir,"mcp.json"),JSON.stringify({mcpServers:{
    "personal-mcp":{command:"unused",env:{TOKEN:"fixture-secret"}}
  }}));
  assert.deepEqual((await api("host_inventory",{inventory:"mcp"})).rows,[{name:"personal-mcp",source:"Host configuration",status:"Configured"}]);
  assert.equal(existsSync(socket),false);
  assert.equal(inspectDaemonOwner(env.serverDir).status,"missing");
  if (browserEnabled) {
    await browser("find","role","button","click","--name","Start server");
    await browser("wait","--fn",'document.querySelector(".runtime-state")?.textContent === "Connected"');
  } else await api("console_start");
  const owner = inspectDaemonOwner(env.serverDir);
  assert.equal(owner.status,"live");
  t.after(async()=>{
    const current = inspectDaemonOwner(env.serverDir);
    if (current.status !== "live" || current.owner.token !== owner.owner.token) return;
    process.kill(owner.owner.pid,"SIGTERM");
    await waitFor("owned daemon to exit",()=>{
      try { process.kill(owner.owner.pid,0); return false; }
      catch (error) { if(error.code==="ESRCH") return true; throw error; }
    });
  });
  const client = await DaemonClient.connect(socket);
  t.after(()=>client.close());
  const overview = await api("console_status");
  assert.deepEqual(overview.hello,client.server);
  assert.ok(Number.isFinite(Date.parse(overview.observedAt)));
  assert.equal(overview.upgrade,(await client.call({type:"runtime_upgrade_status"})).data);
  assert.deepEqual(overview.sessions,[]);
  assert.deepEqual(await api("supervisor_reviews",{op:"list"}),{reviews:[],pendingCount:0});
  assert.deepEqual(await api("supervisor_reviews",{op:"pending"}),{pendingCount:0});
  await assert.rejects(api("supervisor_reviews",{op:"open",id:"not-recorded"}),/review unavailable/);
  const unauthenticated = await fetch(url.origin+"/api",{method:"POST",headers:{origin:url.origin,"content-type":"application/json"},
    body:JSON.stringify({action:"supervisor_reviews",op:"list"})});
  assert.equal(unauthenticated.status,403);
  const genericClient = await DaemonClient.connect(socket,{hello:{runtimeRoot:overview.dir}});
  try {
    await assert.rejects(genericClient.call({type:"console_supervisor_reviews",payload:{op:"list"}}),/authenticated local Web Console/);
    await assert.rejects(genericClient.call({type:"console_supervisor_reviews",payload:{op:"confirm",reviewId:"known-id"}}),/authenticated local Web Console/);
  } finally { genericClient.close(); }
  mkdirSync(join(env.agentDir,"skills","host-probe"),{recursive:true});
  writeFileSync(join(env.agentDir,"skills","host-probe","SKILL.md"),"---\nname: host-probe\ndescription: Host test skill\n---\nTest instructions.\n");
  if (browserEnabled) {
    for (const [route,selector] of [["catalog",".inventory-list > button[data-name]"],["skills",'button[data-name="host-probe"]'],["tools",".inventory-list summary"]]) {
      await browser("click",`a[href="/${route}"]`);
      await browser("wait",selector);
      assert.equal(await browser("eval","[...document.querySelectorAll('#controls label')].some(x=>/Session|Context|Scope/.test(x.textContent))"),"false");
      if (route === "catalog") assert.equal(await browser("eval","document.querySelectorAll('.inventory-list details').length"),"0");
      if (route === "skills") assert.equal(await browser("eval",`document.querySelector('[data-name="host-probe"]').closest('details').querySelector('summary').textContent`),JSON.stringify(join(env.agentDir,"skills")));
      if (route === "tools") {
        assert.equal(await browser("eval","document.querySelectorAll('.inventory-list details[open]').length"),"0");
        assert.equal(await browser("eval","document.querySelectorAll('nav a[href=\"/mcp\"]').length"),"1");
      }
    }
    assert.deepEqual((await api("console_status")).sessions,[]);
  }
  const create = async (name,cwd)=>(await client.call({type:"create_session",name,cwd,model:{provider:"fake",modelId:"fake-1"}})).data.sessionId;
  const pending = await create("Awaiting branch",env.cwd);
  const idle = await create("Idle session",env.root);
  await client.call({type:"prompt",sessionId:pending,message:"ask Which branch?"});
  await waitFor("pending dialog",async()=>(await client.call({type:"list_sessions"})).data.sessions.some(s=>s.needsInput.length));
  const direct = (await client.call({type:"list_sessions"})).data.sessions;
  assert.deepEqual((await api("console_status")).sessions,direct);
  assert.deepEqual(direct.filter(s=>s.needsInput.length).map(s=>s.sessionId),[pending]);
  for (const sessionId of [idle,pending]) assert.equal((await api("console_frame",{sessionId})).sessionId,sessionId);
  assert.deepEqual(await api("console_inventory",{sessionId:pending,inventory:"mcp"}),[
    {name:"Docs",status:"connected",source:"Configured providers",toolCount:2},
    {name:"Local",status:"not-connected",source:"Configured providers",toolCount:0}]);
  await assert.rejects(api("console_inventory",{sessionId:idle,inventory:"mcp"}),/unavailable/);
  const tools = await api("console_inventory",{sessionId:pending,inventory:"tools"});
  const skills = await api("console_inventory",{sessionId:pending,inventory:"skills"});
  assert.ok(Array.isArray(skills));
  if (browserEnabled) {
    await browser("click",'a[href="/sessions"]'); await browser("wait","--text","Idle session");
    const hooks = new Map();
    const messages = [];
    registerLocalSessions({on:(event,cb)=>hooks.set(event,cb),sendUserMessage(text,options) {
      if (text === "retry me") throw Error("Session busy");
      messages.push({text,options});
    }},env.agentDir);
    let editor = "Pi editor ", heading = "Session start", detailHint = "";
    const tui = {terminal:{columns:132,rows:54},doRender(){},extractCursorPosition(){return null;},
      getScreenLines:()=>[heading,detailHint,...Array(tui.terminal.rows-6).fill(""),"work · main","← work navigator",editor,"Model footer".padStart(tui.terminal.columns)],
      handleInput(key){editor += key; this.doRender();}};
    hooks.get("session_start")({}, { hasUI:true,mode:"tui",cwd:env.cwd,isIdle:()=>true,
      ui:{setWidget(_key,factory){factory?.(tui);}},
      sessionManager: {getSessionId:()=>idle,getSessionName:()=>"Terminal name",getBranch:()=>[]} });
    t.after(()=>hooks.get("session_shutdown")());
    await browser("wait","--text","Terminal name");
    assert.equal(await browser("eval","document.body.innerText.includes('Auto-connect local sessions')"),"false");
    assert.equal(await browser("eval","document.querySelectorAll('#content table').length"),"1");
    assert.equal(await browser("eval","document.querySelector('.sessions-panel .count').textContent"),'"2 sessions"');
    assert.equal(await browser("eval",`document.getElementById('session-${idle}').pathname.startsWith('/sessions/local-')`),"true");
    await browser("click","#session-"+idle);
    await browser("wait",".xterm-rows > div");
    await browser("wait","--fn","document.activeElement?.classList.contains('xterm-helper-textarea')");
    const nativeFooter = `(() => {
      const viewport = document.querySelector('.pi-viewport').getBoundingClientRect();
      const rows = document.querySelector('.xterm-rows');
      const nav = rows.children[rows.children.length-3], last = rows.lastElementChild;
      return getComputedStyle(rows).fontSize === '13px' && nav?.textContent.includes('← work navigator') &&
        nav.getBoundingClientRect().top >= viewport.top - 1 && last.textContent.includes('Model footer') &&
        last.getBoundingClientRect().bottom <= viewport.bottom + 1;
    })()`;
    await browser("wait","--fn",nativeFooter);
    assert.equal(await browser("is", "visible", ".detail-terminal header > button"), "true");
    await browser("set","viewport","390","844");
    await browser("wait","--fn",nativeFooter);
    await browser("eval",`document.querySelector('.xterm-screen').dispatchEvent(new WheelEvent('wheel',
      {bubbles:true,cancelable:true,deltaX:1200,deltaY:-1200}))`);
    await browser("wait","--fn",`(() => {
      const view = document.querySelector('.pi-viewport');
      const top = document.querySelector('.xterm-rows > div').getBoundingClientRect().top;
      return view.scrollLeft > 0 && Math.abs(view.getBoundingClientRect().top - top) <= 1;
    })()`);
    heading = "Updated at terminal"; tui.doRender();
    await browser("wait","--fn","document.querySelector('.xterm-rows > div').textContent.includes('Updated at terminal')");
    assert.equal(await browser("eval","document.querySelector('.pi-viewport').scrollTop < 0"),"true");
    await browser("eval","document.querySelector('.pi-viewport').scrollTo(0,0)");
    await browser("set","viewport","1440","900");
    await browser("wait","--fn",nativeFooter);
    for (const withBounds of [false,true]) {
      tui.renderedOverlayLayouts = withBounds ? [{row:0}] : undefined;
      heading = "━━ main"; detailHint = withBounds ? "Task details" : "← main (Esc)"; tui.doRender();
      await browser("wait","--fn",`(() => {
        const view = document.querySelector('.pi-viewport'), first = view.querySelector('.xterm-rows > div');
        return first.textContent.includes('━━ main') && Math.abs(first.getBoundingClientRect().top - view.getBoundingClientRect().top) <= 1;
      })()`);
      tui.renderedOverlayLayouts = withBounds ? [] : undefined;
      heading = "Session start"; detailHint = ""; tui.doRender();
      await browser("wait","--fn",nativeFooter);
    }
    await browser("focus",".xterm-helper-textarea");
    await browser("press","z");
    await waitFor("browser keyboard reaches Pi",()=>editor.endsWith("z"));
    const composer = 'textarea[aria-label="Message Pi"]';
    const sendButton = '.detail-composer button';
    await browser("wait",composer);
    await browser("fill",composer,"第一行");
    await browser("eval",`document.querySelector('${composer}').dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",isComposing:true,bubbles:true}))`);
    await browser("press","Shift+Enter");
    await browser("press","x");
    await browser("click",sendButton);
    await browser("wait","--fn",`document.querySelector('${composer}').value === ""`);
    assert.deepEqual(messages,[{text:"第一行\nx",options:{deliverAs:"steer"}}]);
    assert.equal(editor,"Pi editor z");
    await browser("find","role","button","click","--name","Expand terminal");
    await browser("wait","--fn",nativeFooter);
    assert.equal(await browser("eval","document.querySelector('.detail-terminal').getBoundingClientRect().height === innerHeight"),"true");
    tui.terminal.rows = 66; tui.terminal.columns = 145; tui.doRender();
    await browser("wait","--fn","document.querySelectorAll('.xterm-rows > div').length === 66");
    await browser("wait","--fn",nativeFooter);
    await browser("fill",composer,"retry me");
    await browser("press","Enter");
    await browser("wait","--text","Session busy");
    assert.equal(await browser("get","value",composer),"retry me");
    await browser("fill",composer,"send again");
    await browser("press","Enter");
    await browser("wait","--fn",`document.querySelector('${composer}').value === ""`);
    assert.equal(messages.length,2);
    assert.equal(messages[1].text,"send again");
    await browser("press","Escape");
    await browser("wait",'.detail-terminal button[aria-expanded="false"]');
    await browser("click",'a[href="/sessions"]');
    await browser("wait","--text","Terminal name");
    hooks.get("session_shutdown")();
    await browser("wait","--text","Idle session");
    assert.equal(await browser("eval",`document.getElementById('session-${idle}').pathname`),JSON.stringify("/sessions/"+idle));
    await browser("check",'.check-filter input');
    assert.equal(await browser("eval","document.getElementById('content').innerText.includes('Idle session')"),"false");
    await browser("click","#session-"+pending); await browser("wait","--text","Which branch?");
    await browser("find","role","link","click","--name","Back to sessions");
    await browser("wait","#session-"+pending);
    assert.equal(await browser("eval","document.activeElement.id"),'"session-'+pending+'"');
    assert.equal(await browser("eval","document.querySelector('.check-filter input').checked"),"true");
    await browser("set","viewport","390","844");
    await browser("click",'a[href="/tools"]');
    await browser("wait","--text","Built-in");
    const tool = tools.find(t=>t.name === "read");
    assert.ok(tool && tools.filter(t=>t.source === tool.source).length >= 2 && tools.some(t=>t.source !== tool.source));
    await browser("fill",'input[type="search"]',"read");
    await browser("find","role","button","click","--name","read","--exact");
    await browser("select","#tools-view","Flat");
    assert.equal(await browser("eval","document.querySelector('table') ? 'Flat' : document.querySelector('#tools-view').value + ' without table'"),'"Flat"');
    assert.equal(await browser("eval","JSON.parse(document.querySelector('#content pre').textContent).name"),'"read"');
    await browser("open",url.origin+"/mcp");
    await browser("wait","--text","personal-mcp");
    assert.equal(await browser("eval","location.pathname"),'"/mcp"');
  }
  assert.ok((await client.call({type:"list_sessions"})).data.sessions.every(s=>!s.hasController));
  t.diagnostic("Instance "+overview.hello.instanceId+"; SDK "+overview.hello.piVersion+"; protocol "+overview.hello.protocolVersion+"; pending session "+pending+"; observed "+overview.observedAt);
});

test("unhealthy listeners remain observable after a rejected or timed-out handshake",async t=>{
  const env = makeEnv();
  const serverDir = join(env.agentDir,"server");
  const previous = process.env.PI_SERVER_DIR;
  process.env.PI_SERVER_DIR = serverDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_SERVER_DIR;
    else process.env.PI_SERVER_DIR = previous;
  });
  mkdirSync(serverDir);
  let silent = false;
  const peer = createServer(socket=>{
    socket.on("error",()=>{});
    socket.once("data",data=>{
      if (silent) return;
      const hello = JSON.parse(data.toString());
      socket.end(JSON.stringify({type:"response",id:hello.id,success:false,error:"Protocol version mismatch"})+"\n");
    });
  });
  peer.listen(join(serverDir,"pi-server.sock"));
  await once(peer,"listening");
  t.after(()=>new Promise(resolve=>peer.close(resolve)));
  const rejected = await consoleDaemon(env.agentDir,{action:"console_status"});
  assert.equal(rejected.status,"Incompatible"); assert.match(rejected.reason,/Protocol version mismatch/);
  silent = true;
  const timeout = await consoleDaemon(env.agentDir,{action:"console_status"});
  assert.equal(timeout.status,"Unreachable");
  assert.equal(inspectDaemonOwner(serverDir).status,"missing");
});
