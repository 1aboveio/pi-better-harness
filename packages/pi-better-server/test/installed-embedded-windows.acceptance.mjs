import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { delimiter, dirname, join, win32 } from "node:path";
import { createInterface } from "node:readline";
import { backup, DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { continuationModels, startContinuationModel } from "./support/subagent-offline-model.ts";

const [pi, root, mode] = process.argv.slice(2);
const windows = mode === "windows-embedded";
assert.ok(windows || mode === "ordinary-subagent", `Unknown acceptance mode ${mode}`);
assert.ok(pi && root && process.env.COEXIST_REGISTRY);
const agent = join(root, "agent"), cwd = join(root, "project");
const settings = join(agent, "settings.json"), reportPath = join(root, "embedded.json");
const model = fileURLToPath(new URL("./fixtures/agent/extensions/fake.ts", import.meta.url));
const reloadProbe = fileURLToPath(new URL("./support/installed-embedded-reload.ts", import.meta.url));
const lifecyclePath = join(root, "embedded-lifecycle.jsonl");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const artifacts = json(join(root, "artifacts.json"));
const mixed = artifacts.campaign === "mixed-runtime";
const coordinatorPath = join(agent, "embedded-shared-background-v1", "shared-background.sqlite");
const entries = file => readFileSync(file, "utf8").trimEnd().split("\n").map(JSON.parse);
const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const env = { ...(windows ? process.env : { HOME: join(root, "home"), LC_ALL: "C", TMPDIR: join(root, "tmp") }),
  PATH: `${dirname(windows ? process.execPath : pi)}${delimiter}${process.env.PATH}`,
  PI_CODING_AGENT_DIR: agent, PI_FAKE_BACKGROUND_TOOLS: "1", PI_FAKE_GATE_DIR: root, PI_SANDBOX_RECOVERY_SNAPSHOT: "off",
  PI_TEST_EMBEDDED_LIFECYCLE: lifecyclePath,
   npm_config_cache: process.env.npm_config_cache, npm_config_registry: process.env.COEXIST_REGISTRY, npm_config_ignore_scripts: "true",
   npm_config_audit: "false", npm_config_fund: "false",
  npm_config_prefer_offline: process.env.npm_config_prefer_offline ?? "true",
  npm_config_fetch_retries: process.env.npm_config_fetch_retries ?? "0",
  npm_config_fetch_timeout: process.env.npm_config_fetch_timeout ?? "8000" };
const startPi = (args, options) => windows
  ? spawn(process.execPath, [pi, ...args], { ...options, windowsHide: true })
  : spawn(pi, args, options);
const hosts = [];
const modelRequests = [];
const offline = await startContinuationModel(root, prompt => modelRequests.push(prompt));
writeFileSync(join(agent, "models.json"), JSON.stringify(continuationModels(offline.baseUrl)), { mode: 0o600 });
const workerParams = { model: "test/model", clean: true, tools: "read", skills: [], isolation: false };
const report = { stage: "startup", campaign: artifacts.campaign, platform: process.platform, arch: process.arch,
  pi: artifacts.piVersion, node: process.version, provenance: artifacts.provenance };
const saveReport = () => writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
let traceProgress = false;
let progressError;
function progress(event, details = {}, stdout = false) {
  if (!traceProgress) return;
  const line = JSON.stringify({ check: "installed-embedded-progress", event, stage: report.stage,
    elapsedMs: Math.round(performance.now()), ...details }) + "\n";
  try { appendFileSync(join(root, "embedded-progress.jsonl"), line); }
  catch (error) { progressError ??= error.code ?? error.name; }
  // Keep milestones visible even when the watchdog terminates the driver.
  if (stdout) {
    try { writeSync(1, line); }
    catch (error) { progressError ??= error.code ?? error.name; }
  }
}

function sdkPathIdentity(path) {
  // Native realpath verifies the file. Compare one Windows namespace spelling
  // because an already extended input can retain its prefix on resolution.
  return process.platform === "win32"
    ? win32.toNamespacedPath(realpathSync.native(path))
    : realpathSync(path);
}

function installedPiSdk(launcher) {
  const packageName = "@earendil-works/pi-coding-agent";
  const cli = realpathSync(launcher);
  const manifest = findPackageJSON(packageName, pathToFileURL(cli));
  assert.ok(manifest, `Missing Pi SDK manifest for ${cli}`);
  const { name, version, bin, exports } = json(manifest);
  const packageRoot = dirname(manifest);
  assert.equal(name, packageName);
  assert.equal(version, artifacts.piVersion);
  const declaredCli = join(packageRoot, typeof bin === "string" ? bin : bin.pi);
  assert.equal(sdkPathIdentity(declaredCli), sdkPathIdentity(cli), "Launcher must match the installed Pi manifest bin");
  // The bundled CLI can live one level deeper than the public SDK and its worker entry.
  const rootExport = exports["."];
  const importTarget = typeof rootExport === "string" ? rootExport : rootExport.import;
  assert.ok(importTarget?.startsWith("./"), `Missing Pi SDK import export in ${manifest}`);
  const sdkEntry = realpathSync(join(packageRoot, importTarget));
  const workerEntry = realpathSync(join(dirname(sdkEntry), "main.js"));
  return { version, cli, sdkEntry, workerEntry };
}
const opened = child => new Promise(resolve => {
  child.once("exit", (code, signal) => resolve({ code, signal }));
  child.once("error", error => resolve({ error: String(error) }));
});
async function until(label, read, duration = 12000) {
  const deadline = performance.now() + duration;
  while (performance.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(30);
  }
  throw new Error(label);
}

function foreground(label, session, extraEnv = {}) {
  const args = ["--mode", "rpc", "--provider", "fake", "--model", "fake-1", "-e", model, "-e", reloadProbe];
  if (session) args.push("--session", session);
  const child = startPi(args, { cwd, env: { ...env, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] });
  const exit = opened(child), log = join(root, `${label}.log`), events = [];
  const start = performance.now();
  const pending = new Map();
  let sequence = 0;
  createInterface({ input: child.stdout }).on("line", line => {
    appendFileSync(log, `${line}\n`);
    let event;
    try { event = JSON.parse(line); } catch { return; }
    events.push(event);
    const request = event?.type === "response" && pending.get(event.id);
    if (request) {
      pending.delete(event.id);
      progress("rpc-ack", { ...request, success: event.success });
    }
  });
  child.stderr.on("data", bytes => appendFileSync(log, bytes));
  child.stdin.on("error", () => { /* Exit is checked by the caller. */ });
  const find = (predicate, after = 0, duration) => until(`${label}: missing Pi event, see ${log}`, () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited early, see ${log}`);
    return events.slice(after).find(predicate);
  }, duration);
  const rpc = async (type, fields = {}, toolName) => {
    const id = `${label}-${++sequence}`;
    if (traceProgress) {
      const request = { host: label, id, type, toolName };
      pending.set(id, request);
      progress("rpc-send", request);
    }
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
    const reply = await find(event => event.id === id && event.type === "response", 0, sequence === 1 ? (windows ? 60000 : 35000) : undefined);
    assert.equal(reply.success, true, JSON.stringify(reply));
    return reply.data;
  };
  const tool = async (name, params, key) => {
    const after = events.length;
    await rpc("prompt", { message: `background fixture ${JSON.stringify({ name, params, key })}` }, name);
    const done = await find(event => event.type === "tool_execution_end" && event.toolName === name, after);
    await until(`${label}: turn did not finish`, async () => !(await rpc("get_state")).isStreaming);
    return done;
  };
  const host = { child, exit, events, find, rpc, tool, log, start };
  hosts.push(host);
  return host;
}

async function doctor(host, expectedPackage, executionOwnerPid) {
  const after = host.events.length;
  await host.rpc("prompt", { message: "/harness-doctor" });
  const result = await host.find(event => event.type === "extension_ui_request" && event.method === "notify" &&
    event.message?.includes("Runtime Doctor"), after);
  const row = result.message.split("\n").find(line => line.includes("execution.embedded (embedded-shared)"));
  assert.ok(row, result.message);
  assert.match(row, new RegExp(`pid=${host.child.pid}\\b`));
  assert.match(row, /\bprotocol=2\b/);
  assert.match(row, /\bstorageSchema=4\b/);
  const expectedVersion = expectedPackage["pi-better-server"];
  const expectedIdentity = artifacts.serverIdentities[expectedVersion];
  assert.match(expectedIdentity, /^[a-f0-9]{64}$/);
  assert.equal(row.match(/\bserverVersion=(\S+)/)?.[1], expectedVersion);
  assert.equal(row.match(/\bserverIdentity=(\S+)/)?.[1], expectedIdentity);
  if (executionOwnerPid) {
    const owners = result.message.split("\n").find(line => line.includes("execution.embedded.owners"));
    assert.match(owners ?? "", new RegExp(`owners=${executionOwnerPid}/[a-f0-9-]{36}/verified`));
  }
  return row;
}

async function close(host) {
  host.child.stdin.end();
  const timer = setTimeout(() => host.child.kill("SIGKILL"), 5000);
  try { assert.deepEqual(await host.exit, { code: 0, signal: null }); }
  finally { clearTimeout(timer); }
}

function generationRoot(doctorRow, version, agentDir = agent) {
  const generation = doctorRow.match(/\bretainedGeneration=(live-[a-zA-Z0-9-]+)\b/)?.[1];
  assert.ok(generation, doctorRow);
  const retained = join(agentDir, windows ? "runtime-generations-windows-v1" : "runtime-generations-wave0", generation);
  assert.equal(json(join(retained, "node_modules", "pi-better-harness", "package.json")).version, version);
  return retained;
}

function checkImplementation(moduleRoot, generation) {
  const expected = artifacts.provenance[generation].retainedFiles;
  const observed = Object.fromEntries(Object.keys(expected).map(file => [file, digest(join(moduleRoot, file))]));
  assert.deepEqual(observed, expected, `Generation ${generation} implementation at ${moduleRoot}`);
  return { moduleRoot, files: observed };
}

function captureFinalWorkerFailure(path, requestKey, foregroundPid, modelRequested, gate) {
  const evidence = { at: Date.now(), requestKey, foregroundPid, modelRequested, gate: gate && { ...gate } };
  try {
    assert.ok(typeof requestKey === "string" && requestKey.length && foregroundPid);
    const db = new DatabaseSync(path, { readOnly: true, timeout: 0 });
    try {
      // A single read transaction keeps the journal rows on the same WAL snapshot.
      db.exec("BEGIN");
      const intent = db.prepare(`SELECT owner, result IS NOT NULL AS hasReceipt,
        json_extract(result, '$.details.status') AS status, json_extract(result, '$.details.runId') AS runId
        FROM shared_subagent_intents_v1 WHERE key=? AND json_extract(writer, '$.pid')=?`).get(requestKey, foregroundPid);
      evidence.intent = intent ? { receipt: intent.hasReceipt ? { status: intent.status, runId: intent.runId } : null } : null;
      if (intent) {
        evidence.attempts = db.prepare(`SELECT id, outcome, data FROM shared_subagent_attempts_v1
          WHERE owner=? AND key=? LIMIT 4`).all(intent.owner, requestKey).map(({ id, outcome, data }) => {
          const { state, pid, writerPid, bootstrapped, sharedSpawnStart, sharedWriterStart } = JSON.parse(data);
          return { id, outcome, state, pid, writerPid, bootstrapped: bootstrapped === true, sharedSpawnStart, sharedWriterStart };
        });
        evidence.slots = db.prepare(`SELECT id AS attemptId FROM shared_subagent_slots_v1
          WHERE owner=? AND key=? LIMIT 4`).all(intent.owner, requestKey);
      }
    } finally { db.close(); }
  } catch (error) {
    evidence.readError = { code: error.code ?? error.name, sqliteCode: error.errcode };
  }
  return evidence;
}

function history() {
  const db = new DatabaseSync(coordinatorPath, { readOnly: true });
  try {
    return {
      background: db.prepare("SELECT operation_id, task_id, terminal_revision, terminal_outcome, terminal_event_id FROM operations ORDER BY operation_id").all(),
      cancellation: db.prepare("SELECT * FROM task_cancellation_requests ORDER BY owner_key, request_key").all(),
      subagentIntents: db.prepare("SELECT * FROM shared_subagent_intents_v1 ORDER BY owner, key").all(),
      subagentAttempts: db.prepare("SELECT * FROM shared_subagent_attempts_v1 ORDER BY id").all(),
      subagentCallbacks: db.prepare("SELECT * FROM shared_subagent_notifications_v1 ORDER BY id").all(),
    };
  } finally { db.close(); }
}

function windowsInventory(foregroundPids) {
  const pipes = readdirSync("\\\\.\\pipe\\").filter(name => /^(?:pi-better-(?:server|operations|worker)-|pi-wb-)/i.test(name)).sort();
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const sample = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
    "@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine,Name) | ConvertTo-Json -Compress"],
  { encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  const processes = JSON.parse(sample);
  const pids = new Set(foregroundPids);
  // An Embedded Background runner may be detached. Include fixture command
  // paths as well as descendants of the foregrounds.
  for (const proc of processes) {
    if (proc.ProcessId !== process.pid && proc.CommandLine?.toLowerCase().includes(agent.toLowerCase())) pids.add(proc.ProcessId);
  }
  for (let previous = 0; previous !== pids.size;) {
    previous = pids.size;
    for (const proc of processes) if (pids.has(proc.ParentProcessId)) pids.add(proc.ProcessId);
  }
  const tcp = execFileSync(join(process.env.SystemRoot, "System32", "netstat.exe"), ["-ano", "-p", "tcp"], {
    encoding: "utf8", windowsHide: true, timeout: 15000,
  }).split(/\r?\n/).map(line => line.trim()).filter(line => /\bLISTENING\b/i.test(line) && pids.has(Number(line.split(/\s+/).at(-1))));
  const owned = processes.filter(proc => pids.has(proc.ProcessId));
  return { pipes, tcp, owned };
}

const launch = (host, marker, hold, resource) => host.tool("bg_task_spawn", { shell: false, callback: true, timeout_seconds: hold ? (windows ? 180 : 90) : 30,
  argv: [process.execPath, "-e", `const fs=require('node:fs');fs.appendFileSync(process.argv[1], 'started\\n');console.log('embedded-proof');${hold ?
    "const timer=setInterval(()=>{if(!fs.existsSync(process.argv[1]+'.release'))return;clearInterval(timer);if(process.argv[2]){const hash=require('node:crypto').createHash('sha256').update(fs.readFileSync(process.argv[2])).digest('hex');fs.writeFileSync(process.argv[1]+'.resource',hash);}},100);" : ""}`,
    marker, ...(resource ? [resource] : [])] });
function installed(generation, agentDir = agent) {
  const lock = json(join(agentDir, "npm/package-lock.json")).packages;
  return Object.fromEntries(["pi-better-harness", "pi-better-server"].map(name => {
    const version = generation[name];
    const row = lock[`node_modules/${name}`];
    assert.ok(row, `Missing top-level ${name}@${version} in Pi's npm lock`);
    assert.equal(row.version, version);
    assert.equal(row.integrity, artifacts.integrity[`${name}@${version}`]);
    return [name, row];
  }));
}

async function refuseLegacyGeneration(SessionManager) {
  const receiverAgent = join(root, "legacy-receiver"), npmRoot = join(receiverAgent, "npm");
  const state = join(receiverAgent, "embedded-shared-background-v1");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  mkdirSync(npmRoot, { mode: 0o700 });
  writeFileSync(join(npmRoot, "package.json"), '{"private":true}');
  writeFileSync(join(receiverAgent, "settings.json"), JSON.stringify({ packages: ["npm:pi-better-harness"] }));
  copyFileSync(join(agent, "models.json"), join(receiverAgent, "models.json"));
  const npm = process.env.COEXIST_NPM;
  execFileSync(process.execPath, [npm, "install", "--save-exact", `pi-better-harness@${artifacts.next["pi-better-harness"]}`,
    "--legacy-peer-deps", "--no-audit", "--no-fund", "--ignore-scripts"], {
    cwd: npmRoot, env, stdio: "inherit", windowsHide: true, timeout: 60000,
  });
  const lock = installed(artifacts.next, receiverAgent);
  const sessions = join(root, "legacy-receiver-sessions");
  mkdirSync(sessions, { mode: 0o700 });
  const session = SessionManager.create(cwd, sessions);
  session.appendMessage({ role: "user", content: "Legacy coordinator owner", timestamp: Date.now() });
  session.appendMessage({ role: "assistant", content: [{ type: "text", text: "Ready" }], api: "fake-api", provider: "fake", model: "fake-1", stopReason: "stop", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} } });
  assert.ok(existsSync(session.getSessionFile()));
  const dbPath = join(state, "shared-background.sqlite");
  const publicationFile = join(root, "legacy-publication.json");
  const publication = () => JSON.parse(execFileSync(process.execPath, [process.env.COEXIST_FIXTURE, "--legacy-publication",
    join(root, "legacy-producer"), dbPath, session.getSessionId(), cwd, publicationFile], {
    cwd, env, encoding: "utf8", windowsHide: true, timeout: 15000,
  }));
  report.stage = "legacy-generation-publication";
  const original = publication();
  writeFileSync(publicationFile, JSON.stringify(original, null, 2) + "\n");
  assert.equal(original.revision, artifacts.legacyCoordinator.revision);
  assert.equal(original.storeSha256, artifacts.legacyCoordinator.storeSha256);
  assert.notEqual(original.revision, artifacts.provenance.b.revision);
  const storeEntry = "pi-better-server/src/runtime/domain/coordinator/src/store.mjs";
  const receiverStoreSha256 = digest(join(npmRoot, "node_modules", storeEntry));
  assert.notEqual(receiverStoreSha256, original.storeSha256);
  const { contract } = original;
  assert.equal(contract.schema_version, String(original.schema));
  assert.equal(contract.shared_background_layout, undefined);
  const snapshot = () => Object.fromEntries(readdirSync(state, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name)).map(entry => [entry.name, entry.isFile() ? digest(join(state, entry.name)) : entry.isDirectory() ? "directory" : "other"]));
  const before = snapshot();
  report.incompatibleGeneration = { producer: original, contract, before };
  saveReport();
  report.stage = "legacy-generation-refusal";
  const receiver = foreground("embedded-legacy-refusal", session.getSessionFile(), { PI_CODING_AGENT_DIR: receiverAgent });
  await receiver.rpc("prompt", { message: "/harness-doctor" });
  const doctor = await receiver.find(event => event.type === "extension_ui_request" && event.message?.includes("refusalCause=incompatible-layout"));
  const row = doctor.message.split("\n").find(line => line.includes("execution.embedded (embedded-unavailable)"));
  assert.match(row, /observedSchema=4.*supportedSchema=4/);
  assert.match(row, /migration=refused/);
  assert.match(row, /admission=not-submitted/);
  const retainedRoot = generationRoot(row, artifacts.next["pi-better-harness"], receiverAgent);
  const implementation = checkImplementation(join(retainedRoot, "node_modules"), "b");
  assert.equal(implementation.files[storeEntry], receiverStoreSha256);
  const taskId = original.history.taskId;
  const observed = await receiver.tool("bg_task_status", { id: taskId, verbose: true });
  assert.equal(observed.isError, true, JSON.stringify(observed));
  assert.equal(observed.result.content[0].text, "No existing runtime registration");
  assert.doesNotMatch(JSON.stringify(observed.result), /origin-0141-(?:launch|terminal|request)|"terminalRevision":1|succeeded|published legacy fixture result/i);
  const marker = join(root, "legacy-refused.executions");
  const refused = await launch(receiver, marker, false);
  assert.equal(refused.isError, true, JSON.stringify(refused));
  assert.match(refused.result.content[0].text, /requires a fresh isolated namespace or its exact recorded layout/);
  assert.equal(existsSync(marker), false);
  const prompt = "Legacy contract must refuse Subagent execution";
  const refusedSubagent = await receiver.tool("subagent_spawn", { ...workerParams, prompt });
  assert.equal(refusedSubagent.isError, true, JSON.stringify(refusedSubagent));
  assert.match(refusedSubagent.result.content[0].text, /requires a fresh isolated namespace or its exact recorded layout/);
  assert.equal(modelRequests.includes(prompt), false);
  await receiver.rpc("prompt", { message: "Independent work while legacy coordination is refused" });
  await receiver.find(event => event.type === "message_end" && JSON.stringify(event).includes("echo:Independent work while legacy coordination is refused"));
  await close(receiver);
  const after = snapshot();
  assert.deepEqual(after, before);
  const reopened = publication();
  assert.deepEqual(reopened.receipt, original.receipt);
  assert.deepEqual(reopened.history, original.history);
  assert.deepEqual(reopened.contract, contract);
  copyFileSync(dbPath, join(root, "legacy-coordinator.sqlite"));
  Object.assign(report.incompatibleGeneration, { receiver: { pid: receiver.child.pid, lock, implementation, receiverStoreSha256, doctor: row },
    statusRefusal: observed.result.content[0].text, backgroundRefusal: refused.result.content[0].text,
    subagentRefusal: refusedSubagent.result.content[0].text, after, reopened, independentForeground: true });
}

try {
  const sdk = installedPiSdk(pi);
  report.sdk = sdk;
  report.installedA = installed(artifacts.candidate);
  const config = json(settings);
  config.packages = ["npm:pi-better-harness"];
  config.piBetterHarness = { supervisorMode: { enabled: true, scenarios: ["stall-diagnosis"], revision: "installed-embedded" } };
  const customControl = join(root, "custom", "src", "runtime", "domain", "subagents", "child-steer.ts");
  if (mixed) {
    mkdirSync(dirname(customControl), { recursive: true, mode: 0o700 });
    writeFileSync(customControl, "export default function fixtureProvider() {}\n");
    config.piBetterHarness.subagents = { providerExtensions: { test: customControl } };
  }
  writeFileSync(settings, JSON.stringify(config));
  const initialWindows = windows ? windowsInventory([]) : undefined;
  const a = foreground("embedded-A");
  const initial = await a.rpc("get_state");
  report.a = { pid: a.child.pid, startupMs: performance.now() - a.start, session: initial.sessionFile };
  report.stage = "launch-A";
  const marker = join(root, "embedded-A.executions");
  const original = await launch(a, marker, true);
  assert.equal(original.isError, false, JSON.stringify(original));
  assert.equal(original.result.details.executionMode, "embedded", JSON.stringify(original));
  const id = original.result.details.id;
  assert.ok(id, JSON.stringify(original));
  report.a.task = id;
  report.a.doctor = await doctor(a, artifacts.candidate);
  const generationA = windows || mixed ? generationRoot(report.a.doctor, artifacts.candidate["pi-better-harness"]) : undefined;
  if (mixed) report.a.implementation = checkImplementation(join(generationA, "node_modules"), "a");
  const timings = [];
  for (let index = 0; index < 12; index++) {
    const at = performance.now();
    await a.rpc("get_state");
    timings.push(performance.now() - at);
  }
  report.activeRpcMs = { samples: timings.length, median: timings.sort((a, b) => a - b)[6], max: timings.at(-1), samplingIntervalMs: 30 };
  await until("A command did not start", () => existsSync(marker));
  const session = (await a.rpc("get_state")).sessionFile;
  assert.ok(session);
  report.stage = "ordinary-subagent-admission";
  const prompt = "Ordinary installed worker held across the update";
  const gateKey = createHash("sha256").update(prompt).digest("hex");
  const answer = "BEGIN ORDINARY ANSWER\n" + Array.from({ length: 25 }, (_, index) => `Line ${index} from the original worker`).join("\n") + "\nEND ORDINARY ANSWER";
  writeFileSync(join(root, `control-${gateKey}.json`), JSON.stringify({
    holdForForegroundExit: true, ...(!mixed && { holdLifetime: "driver" }), answer,
  }));
  const ordinaryParams = { ...workerParams, clean: !mixed, prompt };
  const firstLaunch = await a.tool("subagent_spawn", ordinaryParams, "fixture-cross-generation");
  assert.equal(firstLaunch.isError, false, JSON.stringify(firstLaunch));
  assert.equal(firstLaunch.result.details.executionMode, "embedded", JSON.stringify(firstLaunch));
  const { runId: subagentId, sessionId: conversation } = firstLaunch.result.details;
  assert.ok(subagentId && conversation, JSON.stringify(firstLaunch));
  await until("Ordinary worker did not reach the offline model", () => modelRequests.includes(prompt));
  const inspection = new DatabaseSync(coordinatorPath, { readOnly: true });
  const attempt = id => JSON.parse(inspection.prepare("SELECT data FROM shared_subagent_attempts_v1 WHERE id=?").get(id).data);
  const verifiedWorker = id => {
    const worker = attempt(id);
    assert.equal(worker.bootstrapped, true, `Worker ${id} did not complete admission`);
    assert.equal(sdkPathIdentity(worker.sdkMain), sdkPathIdentity(sdk.workerEntry), `Worker ${id} must use the foreground SDK`);
    return worker;
  };
  const notification = id => inspection.prepare("SELECT claimed,entry FROM shared_subagent_notifications_v1 WHERE id=?").get(id);
  const originalWorker = verifiedWorker(subagentId);
  const originalCompletion = inspection.prepare(`SELECT a.outcome, n.claimed, n.entry
    FROM shared_subagent_attempts_v1 a LEFT JOIN shared_subagent_notifications_v1 n USING(id) WHERE a.id=?`);
  const transcriptCallbacks = () => entries(session).filter(entry =>
    entry.customType === "background-completion-batch" && entry.details?.completionEventIds?.includes(`shared-subagent:${subagentId}`));
  const completion = report.originalSubagent = {
    id: subagentId, owner: originalWorker.launchAuthority.owner, writerPid: originalWorker.writerPid, session,
    holdLifetime: mixed ? "timed" : "driver",
  };
  const snapshotCompletion = () => ({ at: Date.now(), ...originalCompletion.get(subagentId), gate: { ...offline.gate(gateKey) } });
  const assertHeld = (phase) => {
    const current = completion[phase] = snapshotCompletion();
    assert.equal(current.gate.state, "waiting", `Offline worker gate changed before release: ${JSON.stringify(current)}`);
    assert.equal(current.outcome, null, `Worker settled before release: ${JSON.stringify(current)}`);
  };
  const { SessionManager } = await import(pathToFileURL(sdk.sdkEntry).href);
  const siblingFile = join(root, "subagent-sibling.jsonl");
  const ownerSnapshot = readFileSync(session);
  writeFileSync(siblingFile, ownerSnapshot);
  const siblingSession = SessionManager.open(siblingFile);
  const anchor = originalWorker.launchAuthority.owner.branchId;
  const parent = siblingSession.getEntry(anchor).parentId;
  assert.ok(parent);
  siblingSession.branch(parent);
  siblingSession.appendCustomEntry("fixture-subagent-sibling", {});
  // Advance the owner transcript across the anchor and let B load that branch.
  report.stage = "update-with-active-A";
  writeFileSync(join(root, "latest"), artifacts.next["pi-better-harness"]);
  const update = startPi(["update", "--extensions", "--no-approve"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const updateExit = opened(update);
  for (const stream of [update.stdout, update.stderr]) stream.on("data", bytes => appendFileSync(join(root, "embedded-update.log"), bytes));
  const timer = setTimeout(() => update.kill("SIGKILL"), windows ? 60000 : 25000);
  try { assert.deepEqual(await updateExit, { code: 0, signal: null }); }
  finally { clearTimeout(timer); }
  report.installedB = installed(artifacts.next);
  report.stage = "observe-and-stop-from-B";
  const b = foreground("embedded-B", session);
  await b.rpc("get_state");
  report.b = { pid: b.child.pid, startupMs: performance.now() - b.start };
  report.b.doctor = await doctor(b, artifacts.next, a.child.pid);
  const generationB = windows || mixed ? generationRoot(report.b.doctor, artifacts.next["pi-better-harness"]) : undefined;
  if (mixed) {
    report.stage = "mixed-installed-implementations";
    assert.notEqual(generationA, generationB);
    report.a.retainedAfterUpdate = checkImplementation(join(generationA, "node_modules"), "a");
    report.b.implementation = checkImplementation(join(generationB, "node_modules"), "b");
    report.reified = checkImplementation(join(agent, "npm", "node_modules"), "b");
    saveReport();
  }
  if (windows) {
    assert.notEqual(generationA, generationB);
    generationRoot(report.a.doctor, artifacts.candidate["pi-better-harness"]);
    const active = windowsInventory([a.child.pid, b.child.pid]);
    report.windowsActive = { generationA, generationB, ...active };
    assert.deepEqual(active.pipes, initialWindows.pipes);
    assert.deepEqual(active.tcp, []);
    for (const pid of [a.child.pid, b.child.pid, originalWorker.writerPid]) {
      assert.equal(active.owned.find(proc => proc.ProcessId === pid)?.ExecutablePath?.toLowerCase(), process.execPath.toLowerCase());
    }
    assert.ok(active.owned.find(proc => proc.ProcessId === originalWorker.writerPid)?.CommandLine?.includes(generationA));
    assert.equal(active.owned.some(proc => /(?:daemon-entry|guardian-entry|private-runtime)/i.test(proc.CommandLine ?? "")), false);
  }
  assert.notEqual(artifacts.serverIdentities[artifacts.candidate["pi-better-server"]], artifacts.serverIdentities[artifacts.next["pi-better-server"]]);
  assert.equal(await doctor(a, artifacts.candidate), report.a.doctor);
  report.stage = "ordinary-subagent-cross-generation";
  try {
    const liveResult = await b.tool("subagent_result", { id: subagentId });
    assert.equal(liveResult.isError, false, JSON.stringify(liveResult));
    assert.match(liveResult.result.content[0].text, /running/);
    const ownedList = await b.tool("subagent_list", {});
    assert.ok(ownedList.result.content[0].text.includes(subagentId));
    const liveOutput = await b.tool("subagent_output", { id: subagentId, mode: "raw" });
    assert.equal(liveOutput.isError, false, JSON.stringify(liveOutput));
    const replay = await b.tool("subagent_spawn", ordinaryParams, "fixture-cross-generation");
    assert.equal(replay.result.details.runId, subagentId, JSON.stringify(replay));
    assert.equal(attempt(subagentId).writerPid, originalWorker.writerPid);
    const verifyIndependentBackground = async () => {
      const marker = join(root, "embedded-B.executions");
      const own = await launch(b, marker, false);
      assert.equal(own.result.details?.executionMode, "embedded", JSON.stringify(own));
      await until("B Background payload did not run", () => existsSync(marker));
      assert.equal(readFileSync(marker, "utf8"), "started\n");
      await until("B Background terminal result did not arrive", async () =>
        /succeeded/i.test((await b.tool("bg_task_status", { id: own.result.details.id, verbose: true })).result.content[0].text));
      report.b.backgroundTask = own.result.details.id;
    };
    if (windows && !mixed) await verifyIndependentBackground();
    const sibling = foreground("embedded-subagent-sibling", siblingFile);
    for (const [name, params] of [["subagent_result", { id: subagentId, all: true }], ["subagent_stop", { id: subagentId }],
      ["subagent_spawn", { session_id: conversation, prompt: "unauthorized shared continuation" }]]) {
      const denied = await sibling.tool(name, params);
      assert.equal(denied.isError, true, JSON.stringify(denied));
      assert.match(denied.result.content[0].text, /exact Subagent owner/);
    }
    const siblingList = await sibling.tool("subagent_list", { all: true });
    assert.match(siblingList.result.content[0].text, /No subagent runs match filters/);
    assertHeld("beforeOwnerSwitch");
    await a.rpc("new_session");
    assertHeld("afterOwnerSwitch");
    completion.releaseRequestedAt = Date.now();
    writeFileSync(join(root, `release-${gateKey}`), "");
    const receipt = await until("Ordinary owner completion was not persisted and receipted", () => {
      const current = completion.lastObservation = snapshotCompletion();
      if (current.outcome !== null) assert.equal(current.outcome, "completed", `Original worker settled unsuccessfully: ${JSON.stringify(current)}`);
      return current.entry;
    });
    assert.equal(completion.lastObservation.gate.state, "released");
    assert.deepEqual(transcriptCallbacks().map(entry => entry.id), [receipt]);
    // These Background checks require the original Background task to stay live;
    // they do not require the unrelated Subagent's HTTP request to stay open.
    if (windows && mixed) await verifyIndependentBackground();
    if (mixed) {
      const outsider = foreground("embedded-background-outsider");
      const denied = await outsider.tool("bg_task_stop", { id });
      assert.match(denied.result.content[0].text, /not_accepted: task belongs to another (execution owner|branch)/);
      assert.match((await b.tool("bg_task_status", { id })).result.content[0].text, /running/i);
      await close(outsider);
      report.backgroundOutsiderRefusal = denied.result.content[0].text;
    }
    const completed = await b.tool("subagent_result", { id: subagentId, max_bytes: 8192 });
    assert.equal(completed.isError, false, JSON.stringify(completed));
    assert.ok(completed.result.content[0].text.includes(answer), JSON.stringify(completed));
    const raw = await b.tool("subagent_output", { id: subagentId, mode: "raw", tail: true, max_bytes: 16384 });
    assert.equal(raw.isError, false, JSON.stringify(raw));
    assert.ok(raw.result.content[0].text.includes(JSON.stringify(answer).slice(1, -1)), JSON.stringify(raw));
    if (windows) {
      const stopPrompt = "Subagent cancelled by the other Windows generation";
      const key = createHash("sha256").update(stopPrompt).digest("hex");
      writeFileSync(join(root, `control-${key}.json`), JSON.stringify({ holdForForegroundExit: true }));
      await a.rpc("switch_session", { sessionPath: session });
      const live = await a.tool("subagent_spawn", { ...workerParams, prompt: stopPrompt, callback: false });
      assert.equal(live.result.details?.executionMode, "embedded", JSON.stringify(live));
      const id = live.result.details.runId;
      await until("A's post-update worker did not reach the model", () => modelRequests.includes(stopPrompt));
      const { writerPid: pid } = verifiedWorker(id);
      const worker = windowsInventory([pid]).owned.find(proc => proc.ProcessId === pid);
      assert.ok(worker?.CommandLine?.includes(generationA), JSON.stringify(worker));
      await b.rpc("new_session");
      await b.rpc("switch_session", { sessionPath: session });
      const stopped = await b.tool("subagent_stop", { id });
      assert.equal(stopped.result.details?.status, "requested", JSON.stringify(stopped));
      await until("Cross-generation Subagent stop was not committed", () => {
        const row = inspection.prepare("SELECT outcome, stop FROM shared_subagent_attempts_v1 WHERE id=?").get(id);
        return row?.outcome === "killed" && row.stop === "acting";
      });
      const replay = await b.tool("subagent_stop", { id });
      assert.deepEqual(replay.result.details, { status: "terminal", outcome: "killed" });
      assert.equal(modelRequests.filter(prompt => prompt === stopPrompt).length, 1);
      assert.equal(notification(id), undefined);
      await a.rpc("new_session");
      report.windowsSubagentStop = { id, pid, generation: generationA, worker, initial: stopped.result.details, replay: replay.result.details };
    }
    const followup = "Ordinary installed conversation continuation";
    const followupGate = createHash("sha256").update(followup).digest("hex");
    if (windows) writeFileSync(join(root, `control-${followupGate}.json`), JSON.stringify({ holdForForegroundExit: true }));
    const continuationParams = { session_id: conversation, prompt: followup, callback: false };
    const continued = await b.tool("subagent_spawn", continuationParams, "fixture-continuation");
    assert.equal(continued.isError, false, JSON.stringify(continued));
    assert.equal(continued.result.details.sessionId, conversation, JSON.stringify(continued));
    assert.notEqual(continued.result.details.runId, subagentId);
    const continuedId = continued.result.details.runId;
    if (windows) {
      await until("Continued worker did not reach the offline model", () => modelRequests.includes(followup));
      const { writerPid: pid, sdkMain } = verifiedWorker(continuedId);
      const worker = windowsInventory([pid]).owned.find(proc => proc.ProcessId === pid);
      assert.ok(worker?.CommandLine?.includes(generationB), JSON.stringify(worker));
      report.windowsContinuation = { runId: continuedId, pid, generation: generationB, sdkMain, worker };
      writeFileSync(join(root, `release-${followupGate}`), "");
    }
    await until("Continued worker did not settle", () => inspection.prepare("SELECT outcome FROM shared_subagent_attempts_v1 WHERE id=?").get(continuedId)?.outcome === "completed");
    const continuedWorker = verifiedWorker(continuedId);
    const secondAnswer = await b.tool("subagent_result", { id: continuedId });
    assert.match(secondAnswer.result.content[0].text, new RegExp(`FOLLOWUP:${followup}`));
    assert.equal(notification(continuedId), undefined);
    const continuedReplay = await b.tool("subagent_spawn", continuationParams, "fixture-continuation");
    assert.equal(continuedReplay.result.details.runId, continuedId, JSON.stringify(continuedReplay));
    const staleFile = join(root, "subagent-stale-owner.jsonl");
    writeFileSync(staleFile, ownerSnapshot);
    assert.equal((await sibling.rpc("switch_session", { sessionPath: staleFile })).cancelled, false);
    const staleContinuation = await sibling.tool("subagent_spawn", { session_id: conversation, prompt: "stale owner continuation" });
    assert.equal(staleContinuation.isError, true, JSON.stringify(staleContinuation));
    assert.match(staleContinuation.result.content[0].text, /exact Subagent owner/);
    await close(sibling);
    assert.equal(modelRequests.filter(request => request === prompt).length, 1);
    assert.equal(modelRequests.filter(request => request === followup).length, 1);
    assert.deepEqual(transcriptCallbacks().map(entry => entry.id), [receipt]);
    report.ordinarySubagents = { subagentId, continuationId: continuedId, conversation, ownerPid: a.child.pid,
      workerPid: originalWorker.writerPid, sdkMain: originalWorker.sdkMain, continuationSdkMain: continuedWorker.sdkMain,
      receipt, fullAnswer: true, listAndOutput: true,
      callbackFalse: true, siblingRefused: true, staleOwnerRefused: true, replayedReceipt: true, replayedContinuation: true, rawAnswer: true };
    if (mixed) {
      const attemptFile = id => join(dirname(coordinatorPath), "durable", "attempts", `${id}.json`);
      const recipePaths = id => {
        const { meta } = json(attemptFile(id));
        return meta.recipe.baseExtensionArgs.filter((_path, index, args) => args[index - 1] === "--extension");
      };
      const oldPaths = recipePaths(subagentId), newPaths = recipePaths(continuedId);
      const builtIn = generation => join(generation, "node_modules", "pi-better-server", "src", "runtime", "domain", "subagents", "child-steer.ts");
      assert.ok(oldPaths.includes(customControl) && newPaths.includes(customControl), JSON.stringify({ oldPaths, newPaths }));
      assert.ok(oldPaths.includes(builtIn(generationA)), JSON.stringify(oldPaths));
      assert.ok(newPaths.includes(builtIn(generationB)), JSON.stringify(newPaths));
      report.ordinarySubagents.extensionProvenance = { customControl, oldPaths, newPaths };
    }
    saveReport();
    traceProgress = true;
    progress("subagent-proof-saved", {}, true);
    await a.rpc("switch_session", { sessionPath: session });
  } catch (error) {
    try {
      completion.atFailure = snapshotCompletion();
      completion.transcriptEntries = transcriptCallbacks().map(({ id, timestamp }) => ({ id, timestamp }));
      const log = join(dirname(coordinatorPath), "subagents", "runs", subagentId, "output.log");
      const fd = openSync(log, "r");
      try {
        const size = fstatSync(fd).size;
        const tail = Buffer.alloc(Math.min(size, 12 * 1024));
        completion.workerOutputTail = tail.toString("utf8", 0, readSync(fd, tail, 0, tail.length, size - tail.length));
      } finally { closeSync(fd); }
    } catch (diagnosticError) { completion.diagnosticsError = String(diagnosticError); }
    throw error;
  } finally { inspection.close(); }
  progress("observe-original-background", {}, true);
  const observed = await b.tool("bg_task_status", { id, verbose: true });
  assert.equal(observed.isError, false, JSON.stringify(observed));
  assert.match(observed.result.content[0].text, /running/);
  progress("stop-original-background", {}, true);
  const stopped = await b.tool("bg_task_stop", { id });
  assert.equal(stopped.isError, false, JSON.stringify(stopped));
  assert.match(stopped.result.content[0].text, /stop|cancel/i);
  assert.equal(readFileSync(marker, "utf8"), "started\n");
  report.b.stopped = id;
  if (windows) {
    report.stage = "windows-stop-and-exit";
    progress("verify-background-cancellation", {}, true);
    const stopId = `background-terminal:${original.result.details.operationId}`;
    const repeated = await b.tool("bg_task_stop", { id });
    assert.match(repeated.result.content[0].text, /stop|cancel|not running|terminal/i);
    const callbacks = await until("Background cancellation callback did not reach the owner", () => {
      const receipts = readFileSync(session, "utf8").trimEnd().split("\n").map(JSON.parse).filter(entry => entry.details?.completionEventIds?.includes(stopId));
      return receipts.length && receipts;
    });
    assert.equal(callbacks.length, 1);
    const terminal = await b.tool("bg_task_status", { id, verbose: true });
    assert.match(terminal.result.content[0].text, /cancelled|stopped|killed/i);
    const receipts = new DatabaseSync(coordinatorPath, { readOnly: true });
    try {
      const rows = receipts.prepare("SELECT result_json FROM task_cancellation_requests").all();
      assert.equal(rows.filter(row => row.result_json && JSON.parse(row.result_json).status === "cancelled").length, 1);
    } finally { receipts.close(); }
    progress("launch-final-owned-work", {}, true);
    const pendingMarker = join(root, "final-background.executions");
    const resourceName = "pi-better-server/src/runtime/background-tools.ts";
    const resource = mixed ? join(generationB, "node_modules", resourceName) : undefined;
    const pending = await launch(b, pendingMarker, true, resource);
    assert.equal(pending.result.details?.executionMode, "embedded", JSON.stringify(pending));
    await until("Final Background payload did not run", () => existsSync(pendingMarker));
    const workerPrompt = "Windows final foreground owns this worker";
    const key = createHash("sha256").update(workerPrompt).digest("hex");
    writeFileSync(join(root, `control-${key}.json`), JSON.stringify({ holdForForegroundExit: true }));
    const finalWorker = await b.tool("subagent_spawn", { ...workerParams, prompt: workerPrompt, callback: false });
    if (finalWorker.isError) {
      report.finalWorkerFailure = captureFinalWorkerFailure(coordinatorPath, finalWorker.toolCallId, b.child.pid,
        modelRequests.includes(workerPrompt), offline.gate(key));
    }
    assert.equal(finalWorker.isError, false, JSON.stringify(finalWorker));
    await until("Final owned worker did not reach the model", () => modelRequests.includes(workerPrompt));
    const db = new DatabaseSync(coordinatorPath, { readOnly: true });
    let pid;
    try { pid = JSON.parse(db.prepare("SELECT data FROM shared_subagent_attempts_v1 WHERE id=?").get(finalWorker.result.details.runId).data).writerPid; }
    finally { db.close(); }
    progress("close-last-foregrounds", {}, true);
    await close(a);
    await close(b);
    await until("Shared Windows worker survived its last foreground", () => {
      try { process.kill(pid, 0); return false; } catch (error) { if (error.code === "ESRCH") return true; throw error; }
    });
    const afterExit = windowsInventory([]);
    assert.ok(afterExit.owned.some(proc => proc.CommandLine?.includes(generationB)), JSON.stringify(afterExit));
    assert.deepEqual(afterExit.pipes, initialWindows.pipes);
    assert.deepEqual(afterExit.tcp, []);
    progress("release-detached-background", {}, true);
    writeFileSync(pendingMarker + ".release", "");
    await until("Detached Background runner did not release its generation", () => afterExit.owned.every(proc => {
      try { process.kill(proc.ProcessId, 0); return false; } catch (error) { if (error.code === "ESRCH") return true; throw error; }
    }), 25000);
    const ended = windowsInventory([]);
    assert.deepEqual(ended.pipes, initialWindows.pipes);
    assert.deepEqual(ended.tcp, []);
    assert.deepEqual(ended.owned, []);
    for (const path of [join(agent, "server-registration-v1.json"), join(dirname(coordinatorPath), "server-registration-v1.json")]) assert.equal(existsSync(path), false);
    progress("reclaim-released-generations", {}, true);
    const resumed = foreground("embedded-reclaim", session);
    await doctor(resumed, artifacts.next);
    assert.equal(existsSync(generationA), false);
    assert.equal(existsSync(generationB), false);
    const recovered = await resumed.tool("bg_task_status", { id: pending.result.details.id, verbose: true });
    assert.match(recovered.result.content[0].text, /succeeded/i);
    assert.equal(readFileSync(pendingMarker, "utf8"), "started\n");
    if (mixed) {
      report.stage = "mixed-recovery-after-both-foregrounds";
      const resourceDigest = readFileSync(pendingMarker + ".resource", "utf8");
      assert.equal(resourceDigest, artifacts.provenance.b.retainedFiles[resourceName]);
      const run = report.ordinarySubagents;
      for (const [id, text] of [[run.subagentId, answer], [run.continuationId, "FOLLOWUP:Ordinary installed conversation continuation"]]) {
        const result = await resumed.tool("subagent_result", { id, max_bytes: 8192 });
        assert.equal(result.isError, false, JSON.stringify(result));
        assert.ok(result.result.content[0].text.includes(text), JSON.stringify(result));
      }
      const pendingOperation = pending.result.details.operationId;
      const terminalRows = history().background.filter(row => [original.result.details.operationId, pendingOperation].includes(row.operation_id));
      assert.equal(terminalRows.length, 2);
      assert.ok(terminalRows.every(row => row.terminal_revision === 1 && row.terminal_event_id), JSON.stringify(terminalRows));
      const callback = event => entries(session).filter(entry => entry.details?.completionEventIds?.includes(event)).map(entry => entry.id);
      const recoveredEvent = `background-terminal:${pendingOperation}`;
      await until("Recovered Background callback missing", () => callback(recoveredEvent).length);
      assert.equal(callback(recoveredEvent).length, 1);
      assert.deepEqual(callback(stopId), [callbacks[0].id]);
      assert.deepEqual(callback(`shared-subagent:${run.subagentId}`), [run.receipt]);
      assert.equal(modelRequests.filter(request => request === workerPrompt).length, 1);
      report.recovery = { terminalRows, resourceDigest, guardedWorker: finalWorker.result.details.runId,
        recoveredCallback: callback(recoveredEvent)[0], originalSubagent: run.subagentId, continuation: run.continuationId };
    }
    await close(resumed);
    report.windowsExit = { guardedWorkerPid: pid, ownedWorkerExited: true, releasedGenerationsReclaimed: true,
      backgroundCallback: callbacks[0].id, repeatedStop: repeated.result.content[0].text,
      survivingBackgroundTask: pending.result.details.id, afterExit, afterCleanup: ended };
  } else {
    await close(b);
    await close(a);
  }
  report.stage = "strict-direct-and-policy";
  config.piBetterHarness.runtime = { executionMode: "direct" };
  writeFileSync(settings, JSON.stringify(config));
  const direct = foreground("explicit-direct");
  const local = await launch(direct, join(root, "explicit-direct.executions"), false);
  assert.equal(local.result.details.executionMode, "direct", JSON.stringify(local));
  assert.equal(local.result.details.capabilities.durableWaits, false);
  const directSubagent = await direct.tool("subagent_spawn", { ...workerParams, prompt: "Explicit Direct worker", callback: false });
  assert.equal(directSubagent.result.details?.executionMode, "direct", JSON.stringify(directSubagent));
  await close(direct);
  delete config.piBetterHarness.runtime;
  const unrestricted = { enabled: false, commands: true, shell: true, network: true,
    projectFiles: "read-write", outsideProject: "read", storedCredentials: "read", processAccess: "read" };
  config.piBetterHarness.sandboxPermissions = { version: 1, permissions: { main: unrestricted,
    subagents: { ...unrestricted, enabled: windows }, background: { ...unrestricted, enabled: true, commands: windows } } };
  writeFileSync(settings, JSON.stringify(config));
  const restricted = foreground("embedded-restricted");
  const deniedMarker = join(root, "denied-task.executions");
  const denied = await launch(restricted, deniedMarker, false);
  assert.match(denied.result.content[0].text, /sandbox|commands|permission/i);
  assert.equal(denied.result.details?.id, undefined);
  assert.equal(existsSync(deniedMarker), false);
  report.policy = { denied: denied.result.content[0].text, directDurableWaits: false };
  if (windows) {
    const prompt = "Required Windows Subagent confinement";
    const workerDenied = await restricted.tool("subagent_spawn", { ...workerParams, prompt, sandbox: false });
    assert.match(workerDenied.result.content[0].text, /sandbox|confinement|permission/i);
    assert.equal(workerDenied.result.details?.runId, undefined);
    assert.equal(modelRequests.includes(prompt), false);
    report.policy.subagentDenied = workerDenied.result.content[0].text;
  }
  await close(restricted);
  if (windows) {
    report.stage = "windows-state-acl-refusal";
    delete config.piBetterHarness.sandboxPermissions;
    writeFileSync(settings, JSON.stringify(config));
    const icacls = join(process.env.SystemRoot, "System32", "icacls.exe");
    execFileSync(icacls, [coordinatorPath, "/grant", "*S-1-1-0:R"], { windowsHide: true });
    try {
      const acl = foreground("embedded-untrusted-state");
      const marker = join(root, "acl-refused.executions");
      const refused = await launch(acl, marker, false);
      assert.match(refused.result.content[0].text, /shared-background\.sqlite.*untrusted Allow access mask/i);
      assert.equal(existsSync(marker), false);
      assert.equal(existsSync(join(agent, "server-registration-v1.json")), false);
      await close(acl);
      report.windowsAcl = refused.result.content[0].text;
    } finally {
      execFileSync(icacls, [coordinatorPath, "/remove:g", "*S-1-1-0"], { windowsHide: true });
    }
  }
  report.stage = "coordination-refusal";
  delete config.piBetterHarness.sandboxPermissions;
  writeFileSync(settings, JSON.stringify(config));
  const historical = mixed ? history() : undefined;
  const unsupported = new DatabaseSync(coordinatorPath);
  try { unsupported.exec("UPDATE schema_meta SET value='99' WHERE key='schema_version'"); }
  finally { unsupported.close(); }
  const coordinatorBytes = () => Object.fromEntries(["", "-wal", "-shm", "-journal"].map(suffix => {
    const file = coordinatorPath + suffix;
    return [suffix, existsSync(file) ? digest(file) : null];
  }));
  const before = coordinatorBytes();
  const degraded = foreground("embedded-degraded");
  const refusedMarker = join(root, "refused-namespace-task.executions");
  const refused = await launch(degraded, refusedMarker, false);
  assert.equal(refused.isError, true, JSON.stringify(refused));
  assert.match(refused.result.content[0].text, /requires a fresh isolated namespace or its exact recorded layout/);
  await degraded.rpc("prompt", { message: "/harness-doctor" });
  const unavailable = await degraded.find(event => event.type === "extension_ui_request" && event.method === "notify" &&
    event.message?.includes("execution.embedded (embedded-unavailable)"));
  assert.match(unavailable.message, /execution\.profile[^\n]+unavailable=[^\n]*Subagent launches\b/);
  assert.match(unavailable.message, /execution\.embedded[^\n]+failureStage=embedded-coordination/);
  const refusal = unavailable.message.split("\n").find(line => line.includes("execution.embedded (embedded-unavailable)"));
  for (const field of ["observedSchema=99", "supportedSchema=4", "refusalCause=unsupported-schema", "migration=refused", "admission=not-submitted"]) {
    assert.ok(refusal?.includes(field), refusal);
  }
  assert.equal(existsSync(refusedMarker), false);
  const refusedSubagent = await degraded.tool("subagent_spawn", { ...workerParams, prompt: "Incompatible shared worker", callback: false });
  assert.equal(refusedSubagent.isError, true, JSON.stringify(refusedSubagent));
  assert.match(refusedSubagent.result.content[0].text, /requires a fresh isolated namespace or its exact recorded layout/);
  assert.equal(modelRequests.includes("Incompatible shared worker"), false);
  await degraded.rpc("prompt", { message: "Independent offline foreground work" });
  await degraded.find(event => event.type === "message_end" && JSON.stringify(event).includes("echo:Independent offline foreground work"));
  assert.equal(existsSync(join(agent, "server-registration-v1.json")), false);
  await close(degraded);
  assert.deepEqual(coordinatorBytes(), before);
  report.degraded = { refused: refused.result.content[0].text, doctor: refusal, databaseUnchanged: true, subagentsRefused: true, foregroundUsable: true,
    ...(mixed ? { incompatibleCoordinator: before } : {}) };
  config.piBetterHarness.subagents = { executionMode: "direct" };
  writeFileSync(settings, JSON.stringify(config));
  const isolated = foreground("embedded-degraded-explicit-direct");
  const isolatedPrompt = "Explicit Direct while shared coordination is incompatible";
  const isolatedWorker = await isolated.tool("subagent_spawn", { ...workerParams, prompt: isolatedPrompt, callback: false });
  assert.equal(isolatedWorker.result.details?.executionMode, "direct", JSON.stringify(isolatedWorker));
  await until("Explicit Direct worker did not reach the model during shared refusal", () => modelRequests.includes(isolatedPrompt));
  await close(isolated);
  assert.deepEqual(coordinatorBytes(), before);
  report.degraded.explicitDirect = true;
  saveReport();
  delete config.piBetterHarness.subagents;
  writeFileSync(settings, JSON.stringify(config));
  const restore = new DatabaseSync(coordinatorPath);
  try { restore.exec("UPDATE schema_meta SET value='4' WHERE key='schema_version'"); }
  finally { restore.close(); }
  if (mixed) {
    assert.deepEqual(history(), historical);
    report.degraded.historicalRecordsUnchanged = true;
    const { SessionManager } = await import(pathToFileURL(sdk.sdkEntry).href);
    await refuseLegacyGeneration(SessionManager);
  }
  report.stage = "done";
  progress("done", {}, true);
} catch (error) {
  report.firstFailure = String(error.stack ?? error);
  console.error(`Installed Embedded failed at ${report.stage}: ${report.firstFailure}`);
  process.exitCode = 1;
} finally {
  progress("cleanup-start", {}, true);
  for (const name of ["embedded-A.executions.release", "final-background.executions.release"]) writeFileSync(join(root, name), "");
  for (const host of hosts) host.child.stdin.end();
  // Closing Pi releases its Windows worker ownership channel. Workers held by
  // the offline model are also released when the fixture closes its sockets.
  const timer = setTimeout(() => {
    for (const { child } of hosts) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, 5000);
  await offline.close();
  report.exits = await Promise.all(hosts.map(host => host.exit));
  clearTimeout(timer);
  if (report.exits.some(exit => exit.code !== 0)) {
    report.cleanupFailure = { stage: "foreground shutdown", exits: report.exits };
    process.exitCode = 1;
  }
  if (mixed && existsSync(coordinatorPath)) {
    try {
      const source = new DatabaseSync(coordinatorPath, { readOnly: true });
      try { await backup(source, join(root, "coordinator-history.sqlite")); }
      finally { source.close(); }
      if (report.a?.session && existsSync(report.a.session)) {
        const receipts = entries(report.a.session).filter(entry => entry.details?.completionEventIds?.length);
        writeFileSync(join(root, "transcript-receipts.json"), JSON.stringify(receipts, null, 2) + "\n");
      }
    } catch (error) {
      report.evidenceFailure = String(error.stack ?? error);
      process.exitCode = 1;
    }
  }
  if (windows && report.firstFailure) {
    for (const log of [...hosts.map(host => host.log), join(root, "embedded-update.log")]) {
      if (existsSync(log)) console.error(log, readFileSync(log, "utf8").split("\n").slice(-8).map(line => line.slice(-3000)).join("\n"));
    }
  }
  if (progressError) report.progressError = progressError;
  saveReport();
}
