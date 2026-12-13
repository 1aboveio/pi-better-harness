import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { claimDaemonOwner, inspectDaemonOwner } from "../src/daemon-owner.ts";
import { readRuntimeRegistration, runtimeRoot } from "../src/runtime/root.ts";
import { createServerArtifact, ownPackageDir } from "../src/startup/artifact.ts";
import type { RuntimePlatform } from "../src/startup/managed-types.ts";

const workspace = process.env.PI_RUNTIME_PACK_WORKSPACE ?? resolve(import.meta.dirname, "../../..");
test("startup restores a cleared registered transport while inspection leaves it absent", t => {
  const root = mkdtempSync(join(workspace, ".work", "root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const original = runtimeRoot(join(root, "agent"), join(root, "s"));
  rmSync(original.serverDir, { recursive: true });
  assert.throws(() => readRuntimeRegistration(original.agentDir), { code: "ENOENT" });
  assert.equal(existsSync(original.serverDir), false);
  assert.deepEqual(runtimeRoot(original.agentDir, original.serverDir), original);
});
// jiti belongs to the selected host SDK, not the eval child's working directory.
const hostRequire = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const hostJiti = pathToFileURL(hostRequire.resolve("jiti")).href;
mkdirSync(join(workspace, ".work"), { recursive: true });
const execute = (command: string, args: string[], cwd: string, env = process.env, signal?: AbortSignal) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
  const child = spawn(command, args, { cwd, env, stdio: "pipe", signal });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  child.on("error", reject); child.on("close", code => resolve({ code, stdout, stderr })); child.stdin.end();
});

test("packed standalone packages use one pinned socket runtime, including cached offline restart", { timeout: 900000 }, async t => {
  const evidence = mkdtempSync(join(workspace, ".work/standalone-"));
  t.diagnostic(`Retained package/socket evidence: ${evidence}`);
  const phaseMs: Record<string, number> = {};
  let phaseStart = performance.now();
  const finishPhase = (phase: string) => {
    const now = performance.now();
    const elapsed = phaseMs[phase] = now - phaseStart;
    phaseStart = now;
    t.diagnostic(`${phase}: ${Math.round(elapsed)} ms`);
  };
  const agentDir = join(evidence, "agent"), serverDir = realpathSync(mkdtempSync("/tmp/p752-"));
  const socketFixtures = [serverDir];
  const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SERVER_DIR: serverDir, npm_config_cache: join(workspace, ".work/npm-cache") };
  env.TMPDIR = env.TMP = env.TEMP = join(evidence, "volatile"); mkdirSync(env.TMPDIR);
  delete env.PI_SERVER_COMMAND; delete env.PI_SERVER_LAUNCHER;
  const downloadTrace = join(evidence, "node-downloads");
  if (env.PI_TEST_NODE_ARCHIVE) {
    const preload = join(evidence, "pinned-download.mjs");
    writeFileSync(preload, `
      import { appendFileSync, readFileSync } from "node:fs";
      const fetch = globalThis.fetch;
      globalThis.fetch = (url, options) => {
        if (!String(url).startsWith("https://nodejs.org/dist/")) return fetch(url, options);
        appendFileSync(${JSON.stringify(downloadTrace)}, "download\\n");
        return Promise.resolve(new Response(readFileSync(process.env.PI_TEST_NODE_ARCHIVE)));
      };`);
    env.NODE_OPTIONS = [env.NODE_OPTIONS, "--import", pathToFileURL(preload).href].filter(Boolean).join(" ");
  }
  const stop = async () => {
    const owner = inspectDaemonOwner(serverDir);
    if (owner.status !== "live") return;
    const ended = new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const check = () => {
        if (inspectDaemonOwner(serverDir).status !== "live") return resolve();
        if (Date.now() > deadline) return reject(new Error(`daemon ${owner.owner.pid} did not stop`));
        setTimeout(check, 25);
      }; check();
    });
    process.kill(owner.owner.pid, "SIGTERM"); await ended;
  };
  t.after(async () => {
    await stop();
    const log = join(serverDir, "daemon.log");
    if (existsSync(log)) writeFileSync(join(evidence, "daemon.log"), readFileSync(log));
    for (const fixture of socketFixtures) rmSync(fixture, { recursive: true, force: true });
  });
  // npm prepack regenerates modules. Build in a private source copy so parallel
  // daemon tests cannot import a truncated or temporarily removed output file.
  const packWorkspace = join(evidence, "pack-workspace");
  mkdirSync(packWorkspace);
  const include = (path: string) => !["node_modules", ".work", "runtime-client", "runtime-artifacts"].includes(basename(path));
  for (const name of ["packages", "scripts"]) cpSync(join(workspace, name), join(packWorkspace, name), { recursive: true, filter: include });
  for (const name of ["package.json", "package-lock.json"]) cpSync(join(workspace, name), join(packWorkspace, name));
  symlinkSync(join(workspace, "node_modules"), join(packWorkspace, "node_modules"), "dir");
  finishPhase("source copy");
  const packedServer = await execute("npm", ["pack", "--json", "--pack-destination", evidence], join(packWorkspace, "packages/pi-better-server"), env);
  assert.equal(packedServer.code, 0, packedServer.stderr);
  const serverArchive = join(evidence, JSON.parse(packedServer.stdout.slice(packedServer.stdout.indexOf("[")))[0].filename);
  finishPhase("server pack");
  const packConsumer = async (name: string) => {
    const packed = await execute("npm", ["pack", "--json", "--pack-destination", evidence], join(packWorkspace, "packages", name), {
      ...env, PI_RUNTIME_SERVER_PACKAGE_DIR: join(packWorkspace, "packages/pi-better-server"),
    });
    writeFileSync(join(evidence, `${name}-pack.log`), packed.stderr);
    assert.equal(packed.code, 0, packed.stderr);
    const record = JSON.parse(packed.stdout.slice(packed.stdout.indexOf("[")))[0];
    return { name, archive: join(evidence, record.filename), size: record.size as number };
  };
  // Consumer prepack hooks share generated sources. Their isolated installs
  // only read the finished tarballs and can overlap the next pack.
  const subagents = packConsumer("pi-better-subagents");
  const background = subagents.then(() => packConsumer("pi-better-background-tasks"));
  const installations = await Promise.allSettled([subagents, background].map(async pending => {
    const { name, archive, size } = await pending;
    const install = join(evidence, name); mkdirSync(install);
    writeFileSync(join(install, "package.json"), JSON.stringify({ private: true, type: "module" }));
    const result = await execute("npm", ["install", "--prefix", install, "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund", serverArchive, archive], install, env);
    writeFileSync(join(evidence, `${name}-install.log`), result.stdout + result.stderr);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(existsSync(join(install, "node_modules/@earendil-works/pi-coding-agent")), false, "query installation needs no SDK");
    return { name, archive, size, cli: join(install, "node_modules", name, "runtime-client/src/runtime/status-cli.mjs") };
  }));
  const installed = installations.map(installation => {
    if (installation.status === "rejected") throw installation.reason;
    return installation.value;
  });
  const clients = installed.map(({ cli }) => cli);
  const sizes = Object.fromEntries(installed.map(({ name, size }) => [name, size]));
  writeFileSync(join(evidence, "package-sizes.json"), JSON.stringify(sizes, null, 2));
  finishPhase("consumer packs and installs");
  const started = performance.now();
  // The startup worker uses an empty execArgv. Replay a prefetched download
  // in the fixture process, using the packaged installer and its digest checks.
  if (env.PI_TEST_NODE_ARCHIVE) {
    const platform = `${process.platform}-${process.arch}`;
    const cli = pathToFileURL(clients[0]!);
    const stage = await execute(process.execPath, ["--input-type=module", "-e", `
      import {readFileSync} from 'node:fs';
      import {stageLocalRuntime} from ${JSON.stringify(new URL("../startup/stage-local.mjs", cli).href)};
      import {readPackagedServerArchive} from ${JSON.stringify(new URL("../startup/artifact.mjs", cli).href)};
      const manifest=JSON.parse(readFileSync(new URL(${JSON.stringify(new URL(`../../artifacts/${platform}.json`, cli).href)}),'utf8'));
      const bytes=readPackagedServerArchive(${JSON.stringify(dirname(createRequire(cli).resolve("pi-better-server/package.json")))},${JSON.stringify(platform)});
      await stageLocalRuntime({artifact:{...manifest,bytes},agentDir:process.env.PI_CODING_AGENT_DIR,onProgress:console.log});
    `], workspace, env, t.signal);
    writeFileSync(join(evidence, "stage-prefetched-runtime.log"), stage.stdout + stage.stderr);
    assert.equal(stage.code, 0, stage.stderr);
  }
  // Exercise the packed foreground profile before a CLI or fixture registers the root.
  const backgroundSource = join(evidence, "pi-better-background-tasks/node_modules/pi-better-background-tasks/src");
  const entryScript = `
    import assert from 'node:assert/strict';
    import {createJiti} from ${JSON.stringify(hostJiti)};
    import {pathToFileURL} from 'node:url';
    const jiti=createJiti(import.meta.url);
    const tools=new Map(); let provider;
    const pi={on(){},registerTool(t){tools.set(t.name,t)},events:{on(){return ()=>{}},emit(name,value){if(name==='pi-better-goal:register-provider')provider=value}}};
    const ctx={cwd:${JSON.stringify(evidence)},sessionManager:{getSessionId:()=> 'cold-background',getBranch:()=> []}};
    const {registerTools}=await jiti.import(pathToFileURL(${JSON.stringify(join(backgroundSource, "tools.ts"))}).href);
    const {registerBackgroundTasksGoalProvider}=await jiti.import(pathToFileURL(${JSON.stringify(join(backgroundSource, "goal-provider.ts"))}).href);
    const {backgroundObservation,backgroundGoalObservation,closeBackgroundObservation}=await jiti.import(pathToFileURL(${JSON.stringify(join(backgroundSource, "work-observation.ts"))}).href);
    const {goalActivityWhenReady}=await import(${JSON.stringify(new URL("./support/goal-ready.mjs", import.meta.url).href)});
    const readyActivity=(context=ctx)=>goalActivityWhenReady(provider,context,value=>backgroundGoalObservation(pi,value));
  `;
  const coldScript = entryScript + `
    const observation=await jiti.import(pathToFileURL(${JSON.stringify(join(dirname(clients[0]!), "../../../work-observation.ts"))}).href);
    const {foregroundProfile}=await jiti.import(pathToFileURL(${JSON.stringify(join(backgroundSource, "shared-runtime-profile.ts"))}).href);
    let startupWorkers=0;
    process.on('worker',()=>startupWorkers++);
    try {
      registerTools(pi); registerBackgroundTasksGoalProvider(pi);
      const root=process.env.PI_CODING_AGENT_DIR;
      const f=(client)=>({client:new URL(client),verifyState:async()=>{throw Error('unexpected Direct fallback')}});
      const profile=foregroundProfile(root,'subagents',f(${JSON.stringify(pathToFileURL(clients[0]!.replace("status-cli.mjs", "client.mjs")).href)}));
      assert.equal(foregroundProfile(root,'backgroundTasks',f(${JSON.stringify(pathToFileURL(clients[1]!.replace("status-cli.mjs", "client.mjs")).href)})),profile);
      const started=await profile.start();
      assert.equal(started.managed.status,'available',JSON.stringify(started));
      observation.configureWorkObservation(root,{cwd:ctx.cwd,sessionId:'parent'},()=>{},started.managed.owner);
      observation.warmWorkRuntime();
      const listed=await tools.get('bg_task_list').execute('cold',{},undefined,undefined,ctx);
      await observation.activateWorkObservation();
      assert.equal(observation.workObservation()?.status,'ready');
      assert.equal(startupWorkers,1,'Subagents and Background share one cold-start worker');
      assert.match(listed.content[0].text,/No background tasks found \\(current session\\)/);
      const activity=await readyActivity(); assert.deepEqual(activity.items,[]);
      const foreign=await readyActivity({...ctx,sessionManager:{getSessionId:()=> 'foreign'}}); assert.deepEqual(foreign.items,[]);
      console.log(JSON.stringify({list:listed,activity,foreign}));
    } finally {observation.stopWorkObservation();closeBackgroundObservation(pi)}
  `;
  const cold = await execute(process.execPath, ["--input-type=module", "-e", coldScript], workspace, env, t.signal);
  writeFileSync(join(evidence, "cold-background-entry.log"), cold.stdout + cold.stderr);
  assert.equal(cold.code, 0, cold.stderr);
  const first = await execute(process.execPath, [clients[0]!, "--start"], workspace, env);
  writeFileSync(join(evidence, "first-status.log"), first.stdout + first.stderr);
  assert.equal(first.code, 0, first.stderr);
  const status = JSON.parse(first.stdout);
  assert.equal(status.hostedSessions, 0); assert.equal(status.agentDir, agentDir); assert.equal(status.nodeVersion.split(".")[0], "24");
  const coldStartMs = performance.now() - started;
  finishPhase("cold startup");
  const snapshotRun = join(env.TMPDIR, "pi-better-subagents/runs/sa_packed_snapshot"); mkdirSync(snapshotRun, { recursive: true });
  const snapshotMeta = { id: "sa_packed_snapshot", cwd: evidence, sessionId: "packed-worker", status: "completed", startedAt: Date.now(), name: "packed snapshot" };
  const snapshotPath = join(snapshotRun, "meta.json"); writeFileSync(snapshotPath, JSON.stringify(snapshotMeta));
  const packedApi = pathToFileURL(clients[0]!.replace("status-cli.mjs", "client.mjs")).href;
  const snapshotScript = `
    const {WorkClient}=await import(${JSON.stringify(packedApi)});
    const {writeFileSync}=await import('node:fs');
    const client=new WorkClient(${JSON.stringify(join(serverDir, "pi-server.sock"))}, process.env.PI_CODING_AGENT_DIR);
    const wait=predicate=>new Promise((resolve,reject)=>{ const timer=setTimeout(()=>{off();reject(Error('snapshot update timed out'))},5000); const off=client.onChange(snapshot=>{if(predicate(snapshot)){clearTimeout(timer);off();resolve(snapshot)}}); });
    try {
      await client.subscribe({cwd:${JSON.stringify(evidence)},limit:10});
      if(client.snapshot.status==='rebuilding'||!client.snapshot.rows.some(row=>row.meta.id==='sa_packed_snapshot'))
        await wait(snapshot=>snapshot.status!=='rebuilding'&&snapshot.rows.some(row=>row.meta.id==='sa_packed_snapshot'));
      const initial=client.snapshot;
      const update=wait(snapshot=>snapshot.rows[0]?.meta.name==='external packed writer');
      writeFileSync(${JSON.stringify(snapshotPath)},JSON.stringify({...${JSON.stringify(snapshotMeta)},name:'external packed writer'}));
      const updated=await update;
      console.log(JSON.stringify({initial,updated}));
    } finally {client.close()}
  `;
  const packedSnapshot = await execute(process.execPath, ["--input-type=module", "-e", snapshotScript], workspace, env);
  writeFileSync(join(evidence, "packed-snapshot.log"), packedSnapshot.stdout + packedSnapshot.stderr);
  assert.equal(packedSnapshot.code, 0, packedSnapshot.stderr);
  const observations = JSON.parse(packedSnapshot.stdout);
  assert.equal(observations.initial.instanceId, status.instanceId);
  assert.equal(observations.initial.status, "ready");
  assert.equal(observations.initial.rows[0].assignment.state, "completed");
  assert.equal(observations.updated.rows[0].meta.name, "external packed writer");
  assert.notEqual(observations.updated.scopeRevision, observations.initial.scopeRevision);
  const alias = join(evidence, "alias"); symlinkSync(agentDir, alias);
  const duplicate = join(evidence, "duplicate"); mkdirSync(duplicate);
  writeFileSync(join(duplicate, "package.json"), JSON.stringify({ private: true, type: "module" }));
  const [second, copy] = await Promise.all([
    execute(process.execPath, [clients[1]!, "--start"], workspace, { ...env, PI_CODING_AGENT_DIR: alias, PI_SERVER_DIR: join(evidence, "other-transport") }, t.signal),
    execute("npm", ["install", "--prefix", duplicate, "--offline", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund", serverArchive, installed[0]!.archive], duplicate, env, t.signal),
  ]);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).instanceId, status.instanceId);
  assert.equal(JSON.parse(second.stdout).serverDir, status.serverDir);
  assert.equal(copy.code, 0, copy.stderr);
  const copyStatus = await execute(process.execPath, [join(duplicate, "node_modules/pi-better-subagents/runtime-client/src/runtime/status-cli.mjs"), "--start"], workspace, env);
  assert.equal(copyStatus.code, 0, copyStatus.stderr);
  assert.equal(JSON.parse(copyStatus.stdout).instanceId, status.instanceId);
  // Legacy clients may still query sessions without hello; runtime commands may not.
  const request = async (command: object) => {
    const { connect } = await import("node:net");
    const socket = connect(join(serverDir, "pi-server.sock")); socket.setEncoding("utf8");
    await once(socket, "connect"); socket.write(JSON.stringify(command) + "\n");
    const [reply] = await once(socket, "data"); socket.destroy(); return JSON.parse(String(reply));
  };
  assert.deepEqual((await request({ type: "list_sessions" })).data.sessions, []);
  assert.match((await request({ type: "runtime_get_status" })).error, /requires hello/);
  assert.match((await request({ type: "hello", protocolVersion: 1, requiredCapabilities: ["unsupported"] })).error, /capability-mismatch/);
  const { runtimeStatus } = await import("../src/runtime/client.ts");
  await assert.rejects(runtimeStatus(join(serverDir, "pi-server.sock"), agentDir, { build: { contentId: "different" } } as any), /capability-mismatch/);
  const alternativeSource = join(evidence, "alternative-build");
  cpSync(join(ownPackageDir, "src"), join(alternativeSource, "src"), { recursive: true });
  cpSync(join(ownPackageDir, "scripts/private-runtime"), join(alternativeSource, "scripts/private-runtime"), { recursive: true });
  writeFileSync(join(alternativeSource, "package.json"), JSON.stringify({ name: "incompatible-build-fixture", version: "9.0.0", type: "module" }));
  const alternative = createServerArtifact({ platform: `${process.platform}-${process.arch}` as RuntimePlatform, packageDir: alternativeSource });
  const artifactBase = join(dirname(clients[0]!), "../../artifacts", alternative.build.platform);
  const archiveDir = join(dirname(createRequire(clients[0]!).resolve("pi-better-server/package.json")), "runtime-artifacts");
  const headerPath = join(archiveDir, `${alternative.build.platform}.build.gz`);
  const archivePath = join(archiveDir, `${alternative.build.platform}.gz`);
  const originalManifest = readFileSync(`${artifactBase}.json`), originalHeader = readFileSync(headerPath);
  const compatibleOwner = inspectDaemonOwner(serverDir);
  try {
    writeFileSync(`${artifactBase}.json`, JSON.stringify({ build: alternative.build, sha256: alternative.sha256 }));
    rmSync(headerPath);
    writeFileSync(archivePath, alternative.bytes);
    const incompatible = await execute(process.execPath, [clients[0]!, "--start"], workspace, { ...env, PI_SERVER_DIR: join(evidence, "incompatible-alternate") });
    writeFileSync(join(evidence, "incompatible-status.log"), incompatible.stdout + incompatible.stderr);
    assert.notEqual(incompatible.code, 0); assert.match(incompatible.stderr, /capability-mismatch/);
    assert.deepEqual(inspectDaemonOwner(serverDir), compatibleOwner);
    assert.equal(existsSync(join(evidence, "incompatible-alternate")), false);
  } finally {
    writeFileSync(`${artifactBase}.json`, originalManifest); writeFileSync(headerPath, originalHeader);
    rmSync(archivePath, { force: true });
  }
  await stop();
  finishPhase("live owner and package compatibility checks");
  // Durable registration survives clean exit and a crashed cached connection.
  // A fresh foreground can recover either case; the old foreground stays fenced.
  const recoveryScript = entryScript + `
    import {readFileSync,appendFileSync,existsSync} from 'node:fs';
    import {connect} from 'node:net';
    import {execFileSync} from 'node:child_process';
    const {WorkClient}=await import(${JSON.stringify(pathToFileURL(join(backgroundSource, "shared-work-client.mjs")).href)});
    const {inspectDaemonOwner}=await import(${JSON.stringify(new URL("../daemon-owner.mjs", pathToFileURL(clients[1]!)).href)});
    const {foregroundProfile}=await jiti.import(pathToFileURL(${JSON.stringify(join(backgroundSource, "shared-runtime-profile.ts"))}).href);
    const statusCli=${JSON.stringify(clients[1]!)}, phase=process.argv[1];
    const transport=process.env.PI_SERVER_DIR;
    const registration=readFileSync(process.env.PI_CODING_AGENT_DIR+'/server-registration-v1.json','utf8');
    let observedPid;
    const trace=phase=>{
      const current=inspectDaemonOwner(transport);if(current.owner)observedPid=current.owner.pid;
      let stat;try{if(process.platform==='linux'&&observedPid)stat=readFileSync('/proc/'+observedPid+'/stat','utf8')}catch(error){stat=error.code}
      appendFileSync(${JSON.stringify(join(evidence, "recovery-timeline.jsonl"))},JSON.stringify({phase,at:Date.now(),owner:current,stat,socket:existsSync(transport+'/pi-server.sock')})+'\\n');
    };
    const probe=()=>new Promise(resolve=>{
      const socket=connect(transport+'/pi-server.sock');let buffer='';
      const finish=result=>{clearTimeout(timer);socket.destroy();appendFileSync(${JSON.stringify(join(evidence, "recovery-timeline.jsonl"))},JSON.stringify({phase:'handshake',at:Date.now(),result})+'\\n');resolve()};
      const timer=setTimeout(()=>finish({error:'probe deadline'}),2000);
      socket.on('error',error=>finish({error:error.code}));socket.on('connect',()=>socket.write(JSON.stringify({id:'probe',type:'hello',protocolVersion:1,runtimeRoot:process.env.PI_CODING_AGENT_DIR})+'\\n'));
      socket.on('data',data=>{buffer+=data;if(buffer.includes('\\n'))finish({reply:buffer.split('\\n')[0]})});
    });
    const owner=()=>{const current=inspectDaemonOwner(transport);assert.equal(current.status,'live');return current.owner};
    const stop=async()=>{const previous=owner();process.kill(previous.pid,'SIGTERM');const deadline=Date.now()+10000;
      while(inspectDaemonOwner(transport).status==='live'&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
      assert.notEqual(inspectDaemonOwner(transport).status,'live');return previous.pid;};
    const listed=async(name='bg_task_list')=>{const result=await tools.get(name).execute('recovery',{action:'list'},undefined,undefined,ctx);assert.match(result.content[0].text,/No background tasks found/);};
    await recover();
    async function recover() {
    let paused;
    try {
      registerTools(pi);registerBackgroundTasksGoalProvider(pi);
      const profile=foregroundProfile(process.env.PI_CODING_AGENT_DIR,'backgroundTasks',{
        client:pathToFileURL(statusCli.replace('status-cli.mjs','client.mjs')),
        verifyState:async()=>{throw Error('unexpected Direct fallback')},
      });
      trace(phase+':before-start');
      const startup=await profile.start();
      if(phase==='busy') {
        assert.equal(startup.managed.status,'unavailable');
        assert.match(startup.managed.failure.message,/runtime-unhealthy: no response/);
        assert.equal(owner().token,process.argv[2]);
        return;
      }
      assert.equal(startup.managed.status,'available',JSON.stringify(startup));
      assert.equal(startup.managed.owner.instanceId,owner().token);
      if(process.argv[2]) assert.notEqual(owner().token,process.argv[2]);
      await listed(phase==='offline'?'bg_status':'bg_task_list');
      await readyActivity(); // retain this exact production client's connection
      if(phase==='clean') {
        const first=owner();
        await stop();trace('clean-stop');
        await assert.rejects(backgroundObservation(pi,ctx),/reconnect deadline/);
        assert.notEqual(inspectDaemonOwner(transport).status,'live','observation must not restart Server');
        const replacement=JSON.parse(execFileSync(process.execPath,[statusCli,'--start'],{encoding:'utf8'}));
        assert.notEqual(replacement.instanceId,first.token);
        await assert.rejects(backgroundObservation(pi,ctx),/Managed runtime owner changed/);
        console.log(JSON.stringify({previousOwner:first.token,owner:replacement.instanceId}));
        return;
      }
      if(phase==='offline') {
        assert.deepEqual((await readyActivity({...ctx,sessionManager:{getSessionId:()=> 'foreign'}})).items,[]);
        console.log(JSON.stringify({owner:owner().token}));
        return;
      }
      const crashedOwner=owner(),crashed=crashedOwner.pid;paused=crashed;process.kill(crashed,'SIGSTOP');
      // Observe the stop before sending: SIGSTOP delivery alone is not an acknowledgment.
      const stoppedBy=Date.now()+5000;
      while(!execFileSync('ps',['-o','state=','-p',String(crashed)],{encoding:'utf8'}).trim().startsWith('T')) {
        assert.ok(Date.now()<stoppedBy,'original daemon did not acknowledge SIGSTOP');
        await new Promise(r=>setImmediate(r));
      }
      trace('stop-observed');
      const originalRequest=WorkClient.prototype.request;let interruptedStarted=false;
      WorkClient.prototype.request=function(type,params) {
        const pendingBefore=!interruptedStarted&&type==='runtime_get_snapshot' ? new Set(this.pending.keys()) : undefined;
        const pending=originalRequest.call(this,type,params);
        if(pendingBefore) {
          const registered=[...this.pending.keys()].filter(id=>!pendingBefore.has(id));
          assert.equal(registered.length,1,'the interrupted RPC must be registered before the kill');
          const [requestId]=registered;
          assert.equal(this.snapshot.instanceId,crashedOwner.token,'the interrupted read uses the original cached client');
          assert.equal(params.scope.sessionId,ctx.sessionManager.getSessionId());
          interruptedStarted=true;trace('read-inflight:'+requestId);trace('before-kill');
          process.kill(crashed,'SIGKILL');paused=undefined;trace('kill-sent');
        }
        return pending;
      };
      try {
        // Goal's warmed getActivity is a cache read, not a transport request.
        await assert.rejects(backgroundObservation(pi,ctx),/reconnect deadline|Managed runtime owner changed/);
        assert.equal(interruptedStarted,true);
        // The guardian may already have created a replacement independently.
        // The original process must never consume its snapshot.
        const postCrash=inspectDaemonOwner(transport);
        if(postCrash.status==='live') assert.notEqual(postCrash.owner.token,crashedOwner.token);
        console.log(JSON.stringify({previousOwner:crashedOwner.token}));
      } finally {WorkClient.prototype.request=originalRequest;}
    } catch(error) {trace('failure:'+String(error));await probe();throw error}
    finally {
      if(paused)process.kill(paused,'SIGCONT');closeBackgroundObservation(pi);
      assert.equal(readFileSync(process.env.PI_CODING_AGENT_DIR+'/server-registration-v1.json','utf8'),registration);
    }
    }
  `;
  const recoveryPhase = async (phase: string, previousOwner?: string) => {
    const recovery = await execute(process.execPath, ["--input-type=module", "-e", recoveryScript, phase, ...(previousOwner ? [previousOwner] : [])],
      workspace, { ...env, PI_OFFLINE: "1" }, t.signal);
    writeFileSync(join(evidence, `background-recovery-${phase}.log`), recovery.stdout + recovery.stderr);
    assert.equal(recovery.code, 0, recovery.stderr);
    return recovery.stdout ? JSON.parse(recovery.stdout) : undefined;
  };
  const clean = await recoveryPhase("clean");
  const crashed = await recoveryPhase("crash", clean.previousOwner);
  assert.equal(crashed.previousOwner, clean.owner);
  const recovered = await recoveryPhase("offline", crashed.previousOwner);
  const recoveryOwner = inspectDaemonOwner(serverDir);
  assert.equal(recoveryOwner.status, "live");
  if (recoveryOwner.status !== "live") throw new Error("missing recovered owner");
  assert.equal(recoveryOwner.owner.token, recovered.owner);
  process.kill(recoveryOwner.owner.pid, "SIGSTOP");
  try { await recoveryPhase("busy", recovered.owner); }
  finally { process.kill(recoveryOwner.owner.pid, "SIGCONT"); }
  await stop();
  finishPhase("foreground recovery");
  const releaseOwner = claimDaemonOwner(serverDir);
  try {
    const ownerBefore = inspectDaemonOwner(serverDir);
    const backgroundRefusal = await execute(process.execPath, ["--input-type=module", "-e", entryScript + `
      try {registerTools(pi);await assert.rejects(tools.get('bg_task_list').execute('live-owner',{},undefined,undefined,ctx),/existing live owner|reconnect deadline/)}
      finally {closeBackgroundObservation(pi)}
    `], workspace, env);
    writeFileSync(join(evidence, "background-live-owner-refusal.log"), backgroundRefusal.stdout + backgroundRefusal.stderr);
    assert.equal(backgroundRefusal.code, 0, backgroundRefusal.stderr);
    assert.deepEqual(inspectDaemonOwner(serverDir), ownerBefore);
    const live = await execute(process.execPath, [clients[1]!, "--start"], workspace, { ...env, PI_SERVER_DIR: join(evidence, "third-transport") });
    assert.notEqual(live.code, 0); assert.match(live.stderr, /existing live owner/);
  } finally { releaseOwner(); }
  // Execute the packed API with fetch forbidden. Cached staging must not need it.
  const api = pathToFileURL(clients[0]!.replace("status-cli.mjs", "client.mjs")).href;
  const offlineScript = `globalThis.fetch=()=>{throw Error('offline: network forbidden')}; const {ensureRuntime}=await import(${JSON.stringify(api)}); console.log(JSON.stringify(await ensureRuntime({agentDir:process.env.PI_CODING_AGENT_DIR, serverDir:process.env.PI_SERVER_DIR,offline:true})));`;
  const offline = await execute(process.execPath, ["--input-type=module", "-e", offlineScript], workspace, env);
  writeFileSync(join(evidence, "offline-status.log"), offline.stdout + offline.stderr);
  assert.equal(offline.code, 0, offline.stderr);
  if (env.PI_TEST_NODE_ARCHIVE) assert.equal(readFileSync(downloadTrace, "utf8"), "download\n", "cached startup must not download Node again");
  assert.notEqual(JSON.parse(offline.stdout).instanceId, status.instanceId);
  assert.equal(JSON.parse(offline.stdout).build.contentId, status.build.contentId);
  await stop();
  const backgroundOffline = await execute(process.execPath, [clients[1]!, "--start"], workspace, { ...env, PI_OFFLINE: "1" });
  writeFileSync(join(evidence, "background-offline-status.log"), backgroundOffline.stdout + backgroundOffline.stderr);
  assert.equal(backgroundOffline.code, 0, backgroundOffline.stderr);
  const backgroundStatus = JSON.parse(backgroundOffline.stdout);
  assert.equal(backgroundStatus.build.contentId, status.build.contentId);
  assert.equal(backgroundStatus.hostedSessions, 0);
  assert.notEqual(backgroundStatus.instanceId, JSON.parse(offline.stdout).instanceId);
  if (env.PI_TEST_NODE_ARCHIVE) assert.equal(readFileSync(downloadTrace, "utf8"), "download\n");
  const liveOwner = inspectDaemonOwner(serverDir);
  assert.equal(liveOwner.status, "live");
  if (liveOwner.status !== "live") throw new Error("missing live owner");
  process.kill(liveOwner.owner.pid, "SIGSTOP");
  try {
    const unhealthy = await execute(process.execPath, [clients[1]!, "--start"], workspace, { ...env, PI_SERVER_DIR: join(evidence, "unresponsive-alternate") });
    assert.notEqual(unhealthy.code, 0); assert.match(unhealthy.stderr, /runtime-unhealthy: no response/);
    assert.deepEqual(inspectDaemonOwner(serverDir), liveOwner);
    assert.equal(existsSync(join(evidence, "unresponsive-alternate")), false);
  } finally { process.kill(liveOwner.owner.pid, "SIGCONT"); }
  await stop();
  const release = join(agentDir, "managed-runtime/releases", status.build.contentId);
  const node = join(release, "node/bin/node"), savedNode = readFileSync(node);
  const domainAgent = join(evidence, "packaged-domain-agent"); mkdirSync(domainAgent);
  const domainScript = `
    const {createSubagentLaunch}=await import(${JSON.stringify(pathToFileURL(join(release, "src/runtime/subagent-launch.ts")).href)});
    const host=await createSubagentLaunch(${JSON.stringify(domainAgent)},'packaged-domain',{});
    try {
      await host.initialize();
      if(!host.status().continuationReady)throw new Error('Packaged continuation adapter unavailable');
      console.log(JSON.stringify({fixedDomainInitialized:true,status:host.status()}));
    } finally {await host.close()}
  `;
  const domain = await execute(node, ["--input-type=module", "-e", domainScript], evidence,
    { ...env, PI_CODING_AGENT_DIR: domainAgent });
  writeFileSync(join(evidence, "packaged-domain.log"), domain.stdout + domain.stderr);
  assert.equal(domain.code, 0, domain.stderr);
  assert.equal(JSON.parse(domain.stdout).fixedDomainInitialized, true,
    "the installed artifact initializes its SDK and bundled domains without repository imports");
  chmodSync(node, 0o700); writeFileSync(node, "corrupt private executable");
  try {
    const corruptNode = await execute(process.execPath, [clients[1]!, "--start"], workspace, env);
    assert.notEqual(corruptNode.code, 0); assert.match(corruptNode.stderr, /Node executable integrity mismatch/);
  } finally { writeFileSync(node, savedNode); chmodSync(node, 0o500); }
  const archive = join(release, "artifact.gz"); chmodSync(archive, 0o600); writeFileSync(archive, "corrupt");
  const corrupt = await execute(process.execPath, [clients[0]!, "--start"], workspace, env);
  assert.notEqual(corrupt.code, 0); assert.match(corrupt.stderr, /integrity|corrupt|artifact/i);
  assert.notEqual(inspectDaemonOwner(serverDir).status, "live");
  const uncachedTransport = realpathSync(mkdtempSync("/tmp/p752-")); socketFixtures.push(uncachedTransport);
  const missing = await execute(process.execPath, [clients[1]!, "--start"], workspace, { ...env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(evidence, "uncached-agent"), PI_SERVER_DIR: uncachedTransport });
  assert.notEqual(missing.code, 0); assert.match(missing.stderr, /Offline cache miss.*connect once/);
  finishPhase("offline, domain and integrity checks");
  writeFileSync(join(evidence, "measurements.json"), JSON.stringify({ sizes, coldStartMs, phaseMs, nodeDownload: env.PI_TEST_NODE_ARCHIVE ? "pre-fetched official archive" : "network", status }, null, 2));
});

test("root aliases converge and a live unresponsive owner cannot be bypassed through another transport", { timeout: 10000 }, async t => {
  const evidence = mkdtempSync(join(workspace, ".work/owner-"));
  const agentDir = join(evidence, "agent"), transport = realpathSync(mkdtempSync("/tmp/p752-"));
  const root = runtimeRoot(agentDir, transport);
  symlinkSync(agentDir, join(evidence, "alias"));
  assert.deepEqual(runtimeRoot(join(evidence, "alias"), join(evidence, "alternate")), root);
  const { runtimeStatus } = await import("../src/runtime/client.ts");
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer(socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.listen(join(transport, "pi-server.sock")); await once(server, "listening");
  t.after(async () => {
    sockets.forEach(socket => socket.destroy());
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(transport, { recursive: true, force: true });
  });
  await assert.rejects(runtimeStatus(join(transport, "pi-server.sock"), agentDir, {} as any, 50), /runtime-unhealthy: no response/);
  assert.equal(existsSync(join(evidence, "alternate")), false);
});
