// Manual macOS experiment. Seed a private fixture with home, tmp, project and agent
// directories, and Pi-install Background Tasks 0.23.1 and Subagents 0.44.1 into agent.
// Run each mode in its own copy of the seeded fixture. Both modes update that copy.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [pi, fixture, mode = "baseline"] = process.argv.slice(2);
assert.ok(pi && fixture && ["baseline", "retained", "installed-entry"].includes(mode), "Supply absolute Pi, seeded fixture directory, and baseline, retained or installed-entry");
const installed = mode === "installed-entry";
const pinned = mode !== "baseline";
const root = realpathSync(fixture), agent = join(root, "agent"), cwd = join(root, "project");
assert.equal(process.platform, "darwin", "This fixture reads the published Darwin runtime manifest");
for (const path of [root, agent, cwd, join(root, "home"), join(root, "tmp")]) {
  const stat = lstatSync(path);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077), `Expected a private fixture directory at ${path}`);
}
const npm = join(agent, "npm"), modules = join(npm, "node_modules");
const settings = join(agent, "settings.json");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const names = ["pi-better-background-tasks", "pi-better-subagents"];
const harness = "pi-better-harness";
const components = directory => installed ? join(directory, harness, "node_modules") : directory;
const fullVersion = directory => Object.fromEntries([...names, "pi-better-server"].map(name => [name,
  json(join(names.includes(name) ? components(directory) : directory, name, "package.json")).version]));
const versionsA = ["0.23.1", "0.44.1", "0.14.1"];
const versionsB = ["0.23.2", "0.44.2", "0.14.2"];
const env = { PATH: [dirname(pi), process.env.PATH].join(delimiter), HOME: join(root, "home"),
  PI_CODING_AGENT_DIR: agent, TMPDIR: join(root, "tmp"), PI_SUBAGENT_DURABLE_DIR: join(root, "durable"),
  PI_SANDBOX_RECOVERY_SNAPSHOT: "off", LC_ALL: "C", npm_config_cache: join(root, "../npm"), npm_config_ignore_scripts: "true",
  npm_config_prefer_offline: "true", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "8000" };
if (installed) env.npm_config_registry = process.env.COEXIST_REGISTRY;
const probe = fileURLToPath(new URL("./support/installed-coexistence-probe.ts", import.meta.url));
const offline = join(root, "offline.ts");
const release = join(root, "release-background");
const report = { mode, root, update: null, stages: {} };
const owned = [];
function start(label, args, extra = {}) {
  const log = join(root, `${label}.log`), fd = openSync(log, "w");
  try {
    const child = spawn(pi, args, { env: { ...env, ...extra }, cwd, stdio: ["ignore", fd, fd] });
    const exited = new Promise(resolve => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", error => resolve({ error: String(error) }));
    });
    const run = { child, exited, args, log };
    owned.push(run);
    return run;
  } finally { closeSync(fd); }
}
async function until(label, read, ms = 8000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    assert.ok(Date.now() < deadline, label);
    await delay(40);
  }
}
const alive = run => run.child.exitCode === null && run.child.signalCode === null;
async function launch(label, directory) {
  const mailbox = join(root, label);
  mkdirSync(mailbox, { mode: 0o700 });
  const run = start(label, ["--mode", "rpc", "--no-session", "--no-extensions", "-e", probe],
    { COEXIST_MODULES: directory, COEXIST_MAILBOX: mailbox, PI_OFFLINE: "1",
      ...(installed && { COEXIST_INSTALLED_ENTRY: join(modules, harness, "extensions/runtime-generation/index.ts") }) });
  const ready = await until(`${label} startup; see ${run.log}`, () => existsSync(join(mailbox, "ready")) && json(join(mailbox, "ready")));
  assert.equal(ready.pid, run.child.pid);
  let sequence = 0;
  const request = async (value, wait = true) => {
    const id = ++sequence, path = join(mailbox, `request-${id}`), reply = join(mailbox, `reply-${id}`);
    writeFileSync(path + ".tmp", JSON.stringify(value));
    renameSync(path + ".tmp", path);
    return wait ? until(`${label} request ${id}; see ${run.log}`, () => existsSync(reply) && json(reply), 20_000) : undefined;
  };
  return { ...run, ready, request };
}
const bg = (host, tool, params) => host.request({ tool, params });
const command = (file, wait) => ({ shell: false, callback: false, timeout_seconds: 80, argv: [process.execPath, "-e",
  `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(file)},String(process.pid));${wait ? `const end=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(end);console.log('original-A-complete')}},50)` : "console.log('B-work-complete')"}`] });
const worker = (host, label) => bg(host, "subagent_spawn", { prompt: label, model: "openai/gpt-4.1", callback: false, tools: "read", skills: [] });
const marker = path => createHash("sha256").update(readFileSync(path)).digest("hex");
const workerPidFile = join(root, "worker-pids.jsonl");
const modelCalls = () => readFileSync(workerPidFile, "utf8").trim().split("\n").map(JSON.parse);
const markers = directory => ({ module: marker(join(directory, "pi-better-server/src/version.ts")),
  resource: marker(join(components(directory), names[0], "runtime-client/artifacts/darwin-arm64.json")) });
const workerEvidence = async (host, result) => {
  const runId = result?.details?.runId;
  if (!runId) return { result };
  const base = join(root, "tmp", "pi-better-subagents");
  const path = await until(`No metadata for ${runId}`, () => readdirSync(base).map(name => join(base, name, "runs", runId, "meta.json")).find(existsSync));
  const meta = await until(`${runId} did not finish`, () => {
    try { const value = json(path); return value.status !== "running" && value.pid && value; }
    catch { return undefined; }
  });
  assert.equal(meta.spawnPid, host.child.pid);
  const log = join(dirname(path), "output.log");
  const output = readFileSync(log, "utf8");
  return { runId, path, pid: meta.pid, ownerPid: meta.spawnPid, ownerSession: host.ready.owner.sessionId, status: meta.status,
    expectedOutput: output.includes("coexistence worker complete"), ...(meta.status !== "completed" && { errorTail: output.slice(-1600) }) };
};
let a, b;
try {
  report.before = fullVersion(modules);
  assert.deepEqual(Object.values(report.before), versionsA);
  report.beforeMarkers = markers(modules);
  const retained = join(root, "retained-A");
  if (mode === "retained") cpSync(npm, retained, { recursive: true });
  const source = mode === "retained" ? join(retained, "node_modules") : modules;
  const config = json(settings);
  config.packages = (installed ? [harness] : names).map(name => `npm:${name}`);
  if (installed) report.harnessBefore = json(join(modules, harness, "package.json")).version;
  config.piBetterHarness = { runtime: { executionMode: "direct" }, subagents: { providerExtensions: { openai: offline }, defaultTools: "read" } };
  writeFileSync(settings, JSON.stringify(config));
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline-fixture" } }), { mode: 0o600 });
  writeFileSync(offline, `import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
export default pi => pi.registerProvider('openai', { baseUrl: 'https://example.invalid', apiKey: 'offline-fixture', api: 'openai-completions',
models: [{id:'gpt-4.1',name:'Offline',input:['text'],reasoning:false,contextWindow:16000,maxTokens:1000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
streamSimple(model) { const stream = createAssistantMessageEventStream();
const extension=realpathSync(process.argv.find(arg=>arg.endsWith('/child-ownership.ts')));
const version=JSON.parse(readFileSync(join(dirname(extension),'package.json'),'utf8')).version;
appendFileSync(${JSON.stringify(workerPidFile)}, JSON.stringify({pid:process.pid,parent:process.ppid,model:model.id,extension,version})+${JSON.stringify("\n")});
const message={role:'assistant',content:[{type:'text',text:'coexistence worker complete'}],api:model.api,provider:model.provider,model:model.id,stopReason:'stop',timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
queueMicrotask(()=>{stream.push({type:'start',partial:message});stream.push({type:'done',reason:'stop',message});stream.end()});return stream; } });`);
  report.stage = "A-start";
  a = await launch("foreground-A", source);
  report.a = a.ready;
  report.stage = "active-task";
  const commandA = join(root, "command-A.pid");
  const original = await bg(a, "bg_task_spawn", command(commandA, true));
  report.stages.original = original;
  const taskId = original.details?.id;
  assert.ok(taskId, JSON.stringify(original));
  let observe;
  if (installed) observe = { tool: "runtime_task_observe", params: { id: taskId } };
  else {
    const statusA = await bg(a, "bg_task_status", { id: taskId, verbose: true });
    const originalMeta = JSON.parse(statusA.content[0].text);
    observe = { action: "observe", params: { path: join(dirname(originalMeta.logPath), "meta.json"), id: taskId, owner: a.ready.owner.sessionId } };
  }
  const readObservation = async host => {
    const value = await host.request(observe);
    return installed ? value.details ?? value : value;
  };
  report.originalCommandPid = Number(await until("original task command did not start", () => existsSync(commandA) && readFileSync(commandA, "utf8")));
  process.kill(report.originalCommandPid, 0);
  report.stage = "pi-update";
  const update = start("pi-update", ["update", "--extensions", "--no-approve"]);
  const timer = setTimeout(() => update.child.kill("SIGTERM"), 40_000);
  try { report.update = { command: [pi, ...update.args], pid: update.child.pid, ...await update.exited, log: update.log }; }
  finally { clearTimeout(timer); }
  assert.equal(report.update.code, 0, JSON.stringify(report.update));
  report.after = fullVersion(modules);
  assert.deepEqual(Object.values(report.after), versionsB);
  report.afterMarkers = markers(modules);
  assert.ok(alive(a));
  process.kill(report.originalCommandPid, 0);
  report.updatedWhileOriginalActive = true;
  if (installed) {
    report.harnessAfter = json(join(modules, harness, "package.json")).version;
    assert.notEqual(report.harnessAfter, report.harnessBefore);
  }
  report.stage = "post-update-A-lazy";
  report.stages.lazyA = await a.request({ action: "lazy" });
  report.stage = "post-update-A-worker";
  report.stages.workerA = await worker(a, "Worker launched by generation A after update");
  report.stage = "independent-B";
  b = await launch("foreground-B", modules);
  report.b = b.ready;
  assert.ok(alive(a));
  report.stages.lazyB = await b.request({ action: "lazy" });
  report.stages.foreignRead = await bg(b, "bg_task_status", { id: taskId, all: true, verbose: true });
  report.stages.sharedRunning = await readObservation(b);
  assert.equal(report.stages.sharedRunning.status, "running", JSON.stringify(report.stages.sharedRunning));
  if (installed) {
    assert.equal(report.stages.sharedRunning.sessionId, a.ready.owner.sessionId);
    assert.equal(report.stages.sharedRunning.version, 1);
    assert.match(report.stages.foreignRead.error, /unavailable to this live session/);
  }
  report.stages.bWork = await bg(b, "bg_task_spawn", command(join(root, "command-B.pid"), false));
  const bId = report.stages.bWork.details?.id;
  assert.ok(bId, JSON.stringify(report.stages.bWork));
  report.commandBPid = Number(await until("B task command did not start", () => existsSync(join(root, "command-B.pid")) && readFileSync(join(root, "command-B.pid"), "utf8")));
  report.stages.workerB = await worker(b, "Worker launched by generation B");
  report.stages.workerEvidenceA = await workerEvidence(a, report.stages.workerA);
  report.stages.workerEvidenceB = await workerEvidence(b, report.stages.workerB);
  report.stage = "original-result";
  writeFileSync(release, "release");
  for (let attempt = 0; attempt < 20; attempt++) {
    report.stages.terminalA = await bg(a, "bg_task_status", { id: taskId, verbose: true });
    if (/succeeded|completed/i.test(JSON.stringify(report.stages.terminalA))) break;
    await delay(50);
  }
  report.stages.originalLog = await bg(a, "bg_task_log", { id: taskId });
  report.stages.sharedTerminal = await readObservation(b);
  assert.equal(report.stages.sharedTerminal.status, "succeeded", JSON.stringify(report.stages.sharedTerminal));
  report.stages.terminalB = await bg(b, "bg_task_status", { id: bId, verbose: true });
  assert.equal(report.stages.terminalB.error, undefined, report.stages.terminalB.error);
  const terminalB = JSON.parse(report.stages.terminalB.content[0].text);
  assert.equal(terminalB.id, bId);
  assert.equal(terminalB.status, "succeeded");
  assert.equal(terminalB.lastExitCode, 0);
  assert.match(JSON.stringify(report.stages.originalLog), /original-A-complete/);
  const markerA = pinned ? report.beforeMarkers : report.afterMarkers;
  assert.equal(report.stages.lazyA.serverVersion, pinned ? versionsA[2] : versionsB[2], JSON.stringify(report.stages.lazyA));
  assert.equal(report.stages.lazyA.moduleHash, markerA.module);
  assert.equal(report.stages.lazyA.resourceHash, markerA.resource);
  assert.equal(report.stages.lazyA.cached, false);
  assert.equal(report.stages.lazyB.serverVersion, versionsB[2]);
  report.generationIntegrity = { aExpected: versionsA[2], aObserved: report.stages.lazyA.serverVersion,
    aKeptOriginal: report.stages.lazyA.serverVersion === versionsA[2] };
  report.stage = "worker-results";
  for (const [evidence, expectedVersion, owner, expectedRoot] of [
    [report.stages.workerEvidenceA, pinned ? versionsA[1] : versionsB[1], a, source],
    [report.stages.workerEvidenceB, versionsB[1], b, modules],
  ]) {
    assert.equal(evidence.status, "completed", evidence.errorTail ?? JSON.stringify(evidence));
    assert.equal(evidence.expectedOutput, true);
    const call = modelCalls().find(call => call.parent === evidence.pid);
    assert.equal(call?.version, expectedVersion, JSON.stringify(call));
    const expectedEntry = installed ? dirname(owner.ready.entries[1].entry) : join(expectedRoot, names[1]);
    assert.equal(call.extension, join(expectedEntry, "child-ownership.ts"));
    if (installed) assert.ok(expectedEntry.startsWith(join(agent, "runtime-generations-wave0") + "/"));
  }
  report.runtimeState = ["server-registration-v1.json", "server", "managed-runtime"].filter(name => existsSync(join(agent, name)));
  assert.deepEqual(report.runtimeState, []);
  report.stage = "done";
} catch (error) {
  report.firstFailure = { stage: report.stage, error: String(error.stack ?? error) };
  process.exitCode = 1;
} finally {
  if (!existsSync(release)) writeFileSync(release, "release");
  for (const run of [a, b]) if (run && alive(run)) await run.request({ action: "quit" }, false);
  const timer = setTimeout(() => { for (const run of owned) if (alive(run)) run.child.kill("SIGKILL"); }, 2500);
  report.exited = await Promise.all(owned.map(async run => ({ pid: run.child.pid, log: run.log, ...await run.exited })));
  clearTimeout(timer);
  if (existsSync(workerPidFile)) report.workerModelCalls = modelCalls();
  const records = join(agent, "background-direct");
  if (existsSync(records)) report.directNamespaces = readdirSync(records);
  const observedPids = [report.originalCommandPid, report.commandBPid, report.stages.workerEvidenceA?.pid, report.stages.workerEvidenceB?.pid,
    ...(report.workerModelCalls ?? []).map(call => call.pid)].filter(Number.isInteger);
  try {
    report.remainingPids = observedPids.filter(pid => {
      try { process.kill(pid, 0); return true; }
      catch (error) { if (error.code !== "ESRCH") throw error; return false; }
    });
    assert.deepEqual(report.remainingPids, []);
  } catch (error) {
    report.cleanupFailure = String(error.stack ?? error);
    process.exitCode = 1;
  }
  writeFileSync(join(root, `${mode}.json`), JSON.stringify(report, null, 2) + "\n");
  console.log(join(root, `${mode}.json`));
}
