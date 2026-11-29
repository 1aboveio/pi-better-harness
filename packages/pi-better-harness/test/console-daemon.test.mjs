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
  const launcher = spawn(process.execPath,[cli,"web"],{env:{...process.env,...env.vars,PI_HARNESS_WEB_UI:"1",BROWSER:"none"},stdio:["ignore","pipe","inherit"]});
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
  const browser = async (...args)=>(await promisify(execFile)("agent-browser",["--session","daemon-"+process.pid,...args],{timeout:30000})).stdout.trim();
  if (browserEnabled) {
    await browser("open",url.href); t.after(()=>browser("close"));
    await browser("wait","--text","Stopped");
    await browser("reload"); await browser("wait","--text","Stopped");
    await browser("click",'a[href="/prompts/edit"]'); await browser("wait","--text","Package validation");
    await browser("click",'a[href="/server"]'); await browser("wait","--text","Stopped");
  }
  assert.equal((await api("console_status")).status,"Stopped");
  assert.equal(existsSync(socket),false);
  assert.equal(inspectDaemonOwner(env.serverDir).status,"missing");
  if (browserEnabled) {
    await browser("find","role","button","click","--name","Start server");
    await browser("wait","--text","Running");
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
    await browser("check",'input[type="checkbox"]');
    assert.equal(await browser("eval","document.getElementById('content').innerText.includes('Idle session')"),"false");
    await browser("click","#session-"+pending); await browser("wait","--text","Which branch?");
    await browser("find","role","link","click","--name","Back to sessions");
    await browser("wait","#session-"+pending);
    assert.equal(await browser("eval","document.activeElement.id"),'"session-'+pending+'"');
    assert.equal(await browser("eval","document.querySelector('input[type=checkbox]').checked"),"true");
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
    await browser("click",'a[href="/mcp"]');
    await browser("wait","#controls select");
    await browser("select","select",pending);
    await browser("wait","--text","Docs");
    await browser("select","select",idle);
    await browser("wait","--text","unavailable");
    assert.equal(await browser("eval","document.querySelector('#content').textContent.includes('Docs')"),"false");
  }
  assert.ok((await client.call({type:"list_sessions"})).data.sessions.every(s=>!s.hasController));
  t.diagnostic("Instance "+overview.hello.instanceId+"; SDK "+overview.hello.piVersion+"; protocol "+overview.hello.protocolVersion+"; pending session "+pending+"; observed "+overview.observedAt);
});

test("unhealthy listeners remain observable after a rejected or timed-out handshake",async t=>{
  const env = makeEnv();
  const serverDir = join(env.agentDir,"server");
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
