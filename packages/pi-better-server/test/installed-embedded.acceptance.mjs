import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { delimiter, dirname, join, win32 } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { continuationModels, startContinuationModel } from "./support/subagent-offline-model.ts";
import { assertEmbeddedCancellationReceipt, assertEmbeddedCancellationReply, assertOwnedProcessesGone, attestInstalledPackages, embeddedFailureKind, executableIdentity, fixtureStage, foregroundReadyMs, ownedProcessLedger, sampleActiveRpc, stageResultRow, stageRun, windowsProcessSampler, writeEmbeddedDiagnostic } from "./support/installed-embedded-stages.mjs";

const [pi, root, mode] = process.argv.slice(2);
const live = mode === "live-embedded";
const supersede = mode === "live-supersede";
const windows = mode === "windows-embedded";
const protectedPipe = windows && process.env.PI_EMBEDDED_PROTECTED_PIPE === "1";
if (protectedPipe) writeEmbeddedDiagnostic("driver", "startup", "progress");
const ordinaryOnly = mode === "ordinary-subagent" || windows;
assert.ok(pi && root && process.env.COEXIST_REGISTRY);
const agent = join(root, "agent"), cwd = join(root, "project");
const settings = join(agent, "settings.json"), reportPath = join(root, "embedded.json");
const model = fileURLToPath(new URL("./fixtures/agent/extensions/fake.ts", import.meta.url));
const reloadProbe = fileURLToPath(new URL("./support/installed-embedded-reload.ts", import.meta.url));
const lifecyclePath = join(root, "embedded-lifecycle.jsonl");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const artifacts = json(join(root, "artifacts.json"));
const scenario = windows ? fixtureStage(artifacts.scenario ?? "full") : "full";
const hostedCheck = windows ? artifacts.hostedCheck : undefined;
const stages = windows ? stageRun(scenario, undefined, hostedCheck) : undefined;
const env = { ...(windows ? process.env : { HOME: join(root, "home"), LC_ALL: "C", TMPDIR: join(root, "tmp") }),
  PATH: `${dirname(windows ? process.execPath : pi)}${delimiter}${process.env.PATH}`,
  PI_CODING_AGENT_DIR: agent, PI_FAKE_BACKGROUND_TOOLS: "1", PI_FAKE_GATE_DIR: root, PI_SANDBOX_RECOVERY_SNAPSHOT: "off",
  PI_TEST_EMBEDDED_LIFECYCLE: lifecyclePath,
  npm_config_cache: process.env.npm_config_cache, npm_config_registry: process.env.COEXIST_REGISTRY, npm_config_ignore_scripts: "true",
  npm_config_proxy: process.env.npm_config_proxy, npm_config_https_proxy: process.env.npm_config_https_proxy,
  npm_config_noproxy: process.env.npm_config_noproxy,
  npm_config_prefer_offline: process.env.npm_config_prefer_offline ?? "true",
  npm_config_fetch_retries: process.env.npm_config_fetch_retries ?? "0",
  npm_config_fetch_timeout: process.env.npm_config_fetch_timeout ?? "8000" };
const startPi = (args, options) => windows
  ? spawn(process.execPath, [pi, ...args], { ...options, windowsHide: true })
  : spawn(pi, args, options);
const hosts = [];
const posixWorkers = new Set();
let liveSsh;
const ownedProcesses = ownedProcessLedger();
const processSampler = windows ? windowsProcessSampler() : undefined;
let initialWindowsPipes;
const identitySubjects = new Map();
let failureWorker, failureReadStart;
const modelRequests = [];
const modelRequestTimes = new Map();
const offline = await startContinuationModel(root, prompt => {
  modelRequests.push(prompt);
  if (!modelRequestTimes.has(prompt)) modelRequestTimes.set(prompt, performance.now());
});
writeFileSync(join(agent, "models.json"), JSON.stringify(continuationModels(offline.baseUrl)), { mode: 0o600 });
const workerParams = { model: "test/model", clean: true, tools: "read", skills: [], isolation: false };
const report = { stage: "startup", scenario, hostedCheck, candidate: artifacts.candidateManifest, approvalSha256: artifacts.approvalSha256, checkpoints: stages?.checkpoints,
  native: `${process.platform}-${process.arch}`, pi: artifacts.piVersion, node: process.version };
const windowsTiming = windows ? (report.windowsTiming = { foregrounds: {}, processes: { count: 0, ms: 0 }, endpoints: { count: 0, ms: 0 } }) : undefined;
const saveReport = () => writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
const progressPath = join(root, "embedded-progress.jsonl");
let traceProgress = false;
let stageStartedAt;

function progress(event, details, stdout = false) {
  if (!traceProgress) return;
  const line = JSON.stringify({ check: "installed-embedded-progress", event, stage: report.stage,
    elapsedMs: Math.round(performance.now()), ...details }) + "\n";
  appendFileSync(progressPath, line);
  // Windows can terminate the driver without giving it a chance to flush stdout or run finally.
  if (stdout) writeSync(1, line);
}

function setStage(stage) {
  report.stage = stage;
  if (protectedPipe) writeEmbeddedDiagnostic("driver", stage, "progress");
}

function checkpoint(stage) {
  const previousStage = report.stage;
  setStage(stage);
  const now = performance.now();
  const previousStageMs = stageStartedAt === undefined ? undefined : Math.round(now - stageStartedAt);
  progress("stage", { previousStage, previousStageMs }, true);
  stageStartedAt = now;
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
async function until(label, read, duration = 12000, worker = false) {
  const deadline = performance.now() + (stages?.remaining(duration) ?? duration);
  while (performance.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(30);
  }
  throw Object.assign(new Error(label), { code: worker ? "EMBEDDED_WORKER_TIMEOUT" : "ETIMEDOUT" });
}

function foreground(label, session, extraEnv = {}) {
  const args = ["--mode", "rpc", "--provider", "fake", "--model", "fake-1", "-e", model, "-e", reloadProbe];
  if (session) args.push("--session", session);
  const child = startPi(args, { cwd, env: { ...env, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] });
  if (windows && (label === "embedded-A" || label === "embedded-B")) {
    identitySubjects.set(label, { role: label.at(-1), pid: child.pid, parentPid: process.pid });
  }
  const exit = opened(child), log = join(root, `${label}.log`), events = [];
  const start = performance.now();
  const timings = windows ? (windowsTiming.foregrounds[label] = {}) : undefined;
  const eventWaiters = windows ? new Set() : undefined;
  const early = windows && label === "embedded-A";
  const startup = (event, details = {}) => writeSync(1, JSON.stringify({ check: "installed-embedded-startup", event,
    host: label, pid: child.pid, elapsedMs: Math.round(performance.now() - start), ...details }) + "\n");
  let stdoutBytes = 0, stderrBytes = 0, stderrTail = "";
  if (early) {
    startup("launch");
    child.once("spawn", () => startup("spawn"));
    child.stdout.on("data", bytes => { stdoutBytes += bytes.length; });
  }
  const pending = new Map();
  let sequence = 0;
  let toolSequence = 0;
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
    if (eventWaiters) for (const waiter of eventWaiters) waiter.event(event, events.length - 1);
  });
  child.stderr.on("data", bytes => {
    appendFileSync(log, bytes);
    if (early && report.stage === "startup") {
      stderrBytes += bytes.length;
      stderrTail = (stderrTail + bytes.subarray(-2048).toString()).slice(-2048);
    }
  });
  child.stdin.on("error", () => { /* Exit is checked by the caller. */ });
  const earlyExit = () => new Error(`${label} exited early, see ${log}`);
  let exited = false;
  if (eventWaiters) void exit.then(() => {
    exited = true;
    timings.lifetimeMs = Math.round(performance.now() - start);
    for (const waiter of eventWaiters) waiter.reject(earlyExit());
  });
  const findPolling = (predicate, after = 0, duration) => until(`${label}: missing Pi event, see ${log}`, () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited early, see ${log}`);
    return events.slice(after).find(predicate);
  }, duration);
  const find = windows ? (predicate, after = 0, duration = 12000) => {
    if (exited || child.exitCode !== null || child.signalCode !== null) throw earlyExit();
    for (let index = after; index < events.length; index++) {
      if (predicate(events[index])) return events[index];
    }
    return new Promise((resolve, reject) => {
      const finish = (callback, value) => {
        clearTimeout(timer);
        eventWaiters.delete(waiter);
        callback(value);
      };
      const waiter = {
        reject: error => finish(reject, error),
        event(event, index) {
          try { if (index >= after && predicate(event)) finish(resolve, event); }
          catch (error) { finish(reject, error); }
        },
      };
      const timer = setTimeout(() => waiter.reject(Object.assign(new Error(`${label}: missing Pi event, see ${log}`), { code: "ETIMEDOUT" })), stages.remaining(duration));
      eventWaiters.add(waiter);
    });
  } : findPolling;
  const rpc = async (type, fields = {}, toolName) => {
    const id = `${label}-${++sequence}`;
    const after = windows ? events.length : 0;
    if (traceProgress) {
      const request = { host: label, id, type, toolName };
      pending.set(id, request);
      progress("rpc-send", request);
    }
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
    if (early && sequence === 1) startup("rpc-send", { id, type });
    let reply;
    try {
      // The active RPC benchmark measures get_state at the existing polling cadence.
      const wait = windows && type === "get_state" ? findPolling : find;
      reply = await wait(event => event.id === id && event.type === "response", after, sequence === 1 ? (windows ? foregroundReadyMs : 35000) : undefined);
    } catch (error) {
      if (early && sequence === 1) {
        let checkpoint = "extension-not-observed";
        if (existsSync(lifecyclePath)) {
          for (const line of readFileSync(lifecyclePath, "utf8").split("\n")) {
            try {
              const entry = JSON.parse(line);
              if (entry.pid === child.pid) checkpoint = entry.phase;
            } catch { /* The child may still be writing its last checkpoint. */ }
          }
        }
        startup("first-reply-missing", { id, type, exitCode: child.exitCode, signal: child.signalCode,
          checkpoint, stdoutBytes, stderrBytes,
          emptyOutput: stdoutBytes + stderrBytes === 0,
          rpcTail: events.slice(-8).map(event => ["response", "extension_ui_request", "agent_start", "agent_end"].includes(event.type) ? event.type : "other"),
          stderrTail: [...new Set(stderrTail.match(/\b(?:[A-Z][A-Za-z]*Error|ERR_[A-Z_]+|ENOENT|EACCES|EPERM|SQLITE_[A-Z_]+|untrusted Allow access mask|ExperimentalWarning)\b/g) ?? [])].slice(-12) });
      }
      throw error;
    }
    if (timings && sequence === 1) timings.firstReplyMs = Math.round(performance.now() - start);
    if (early && sequence === 1) startup("rpc-ack", { id, type, success: reply.success });
    assert.equal(reply.success, true, JSON.stringify(reply));
    return reply.data;
  };
  // Foregrounds can resume the same session with the same transcript length.
  const tool = async (name, params, key = `${label}-tool-${++toolSequence}`) => {
    const after = events.length;
    // A completion can start its own turn between the previous idle reply and this prompt.
    await rpc("prompt", { message: `background fixture ${JSON.stringify({ name, params, key })}`, streamingBehavior: "followUp" }, name);
    const done = await find(event => event.type === "tool_execution_end" && event.toolName === name, after);
    if (windows) {
      // Pi emits this after the installed extension hooks finish the turn.
      await find(event => event.type === "agent_settled", events.lastIndexOf(done) + 1);
    } else await until(`${label}: turn did not finish`, async () => !(await rpc("get_state")).isStreaming);
    return done;
  };
  let runtimeStartup;
  async function waitForRuntimeStartup() {
    const after = events.length;
    await rpc("prompt", { message: "/fixture-runtime-settled" });
    await find(event => event.type === "extension_ui_request" && event.method === "notify" &&
      event.message === "Fixture runtime startup settled", after);
  }
  const host = { child, exit, events, find, rpc, tool, log, start, runtimeSettled: () => runtimeStartup ??= waitForRuntimeStartup() };
  hosts.push(host);
  return host;
}

async function doctorReport(host) {
  // RPC responsiveness precedes the asynchronous runtime startup decision.
  await host.runtimeSettled();
  const after = host.events.length;
  await host.rpc("prompt", { message: "/harness-doctor" });
  const result = await host.find(event => event.type === "extension_ui_request" && event.method === "notify" &&
    event.message?.includes("Runtime Doctor"), after);
  return result.message.split("\n");
}

async function fixtureHandoff(host, action) {
  const after = host.events.length;
  await host.rpc("prompt", { message: `/fixture-handoff ${action}` });
  await host.find(event => event.type === "extension_ui_request" && event.message === `Fixture handoff ${action}`, after);
}

async function doctor(host, expectedPackage, executionOwnerPid) {
  const lines = await doctorReport(host);
  const row = lines.find(line => line.includes("execution.embedded (embedded-shared)"));
  assert.ok(row, lines.join("\n"));
  assert.match(row, new RegExp(`pid=${host.child.pid}\\b`));
  assert.match(row, /\bprotocol=2\b/);
  assert.match(row, /\bstorageSchema=4\b/);
  const expectedVersion = expectedPackage["pi-better-server"];
  const expectedIdentity = artifacts.serverIdentities[expectedVersion];
  assert.match(expectedIdentity, /^[a-f0-9]{64}$/);
  assert.equal(row.match(/\bserverVersion=(\S+)/)?.[1], expectedVersion);
  assert.equal(row.match(/\bserverIdentity=(\S+)/)?.[1], expectedIdentity);
  if (!artifacts.legacyRevision || expectedPackage !== artifacts.candidate) {
    const expected = artifacts.legacyRevision
      ? /\(compatible\).*Shared scheduling is deferred.*Compatible supervision continues/
      : /\((holder|standby)\)/;
    for (const source of ["background", "subagents"]) {
      const observation = lines.find(line => line.includes(`execution.embedded.observation-${source}`));
      assert.match(observation ?? "", expected, lines.join("\n"));
    }
  }
  if (executionOwnerPid) {
    const owners = lines.find(line => line.includes("execution.embedded.owners"));
    assert.match(owners ?? "", new RegExp(`owners=${executionOwnerPid}/[a-f0-9-]{36}/verified`));
  }
  return row;
}

function retainedGeneration(doctorRow, expectedPackage) {
  const generation = doctorRow.match(/\bretainedGeneration=(live-[0-9a-f]{64})\b/)?.[1];
  assert.ok(generation, doctorRow);
  const path = join(agent, "runtime-generations-wave0", generation);
  assert.equal(json(join(path, "node_modules/pi-better-harness/package.json")).version,
    expectedPackage["pi-better-harness"]);
  return path;
}

async function close(...ending) {
  if (windows) {
    const pids = ending.filter(host => host.child.exitCode === null && host.child.signalCode === null).map(host => host.child.pid);
    if (pids.length) ownedWindowsProcesses(pids, await windowsProcesses());
  }
  for (const host of ending) {
    host.child.stdin.end();
    const timer = setTimeout(() => host.child.kill("SIGKILL"), 5000);
    try { assert.deepEqual(await host.exit, { code: 0, signal: null }); }
    finally { clearTimeout(timer); }
  }
}

const generationStore = join(agent, "runtime-generations-windows-v1");
function generationRoot(doctorRow, version) {
  const generation = doctorRow.match(/\bretainedGeneration=(live-[a-zA-Z0-9-]+)\b/)?.[1];
  assert.ok(generation, doctorRow);
  const retained = join(generationStore, generation);
  assert.equal(json(join(retained, "node_modules", "pi-better-harness", "package.json")).version, version);
  return retained;
}

async function windowsProcesses(timeout) {
  const started = performance.now();
  try {
    return await processSampler.sample(timeout);
  } finally {
    windowsTiming.processes.count++;
    windowsTiming.processes.ms += Math.round(performance.now() - started);
  }
}

function ownedWindowsProcesses(foregroundPids, processes) {
  const pids = new Set(foregroundPids);
  const fixtureRoot = root.toLowerCase();
  // An Embedded Background runner may be detached. Include fixture command
  // paths as well as descendants of the foregrounds.
  for (const proc of processes) {
    if (proc.ProcessId !== process.pid && proc.ProcessId !== process.ppid &&
        proc.CommandLine?.toLowerCase().includes(fixtureRoot)) pids.add(proc.ProcessId);
  }
  for (let previous = 0; previous !== pids.size;) {
    previous = pids.size;
    for (const proc of processes) if (pids.has(proc.ParentProcessId)) pids.add(proc.ProcessId);
  }
  const owned = processes.filter(proc => pids.has(proc.ProcessId));
  ownedProcesses.remember(owned);
  return { pids, owned, processes };
}

function windowsPipes() {
  return readdirSync("\\\\.\\pipe\\").filter(name => /^(?:pi-better-(?:server|operations|worker)-|pi-wb-)/i.test(name)).sort();
}

function windowsInventory(foregroundPids, processes) {
  const { pids, owned } = ownedWindowsProcesses(foregroundPids, processes);
  const started = performance.now();
  try {
    const pipes = windowsPipes();
    const tcp = execFileSync(join(process.env.SystemRoot, "System32", "netstat.exe"), ["-ano", "-p", "tcp"], {
      encoding: "utf8", windowsHide: true, timeout: 15000,
    }).split(/\r?\n/).map(line => line.trim()).filter(line => /\bLISTENING\b/i.test(line) && pids.has(Number(line.split(/\s+/).at(-1))));
    return { pipes, tcp, owned };
  } finally {
    windowsTiming.endpoints.count++;
    windowsTiming.endpoints.ms += Math.round(performance.now() - started);
  }
}

function inventoryEvidence({ owned, pipes, tcp }) {
  return { pids: owned.map(proc => proc.ProcessId), pipeCount: pipes.length, listenerCount: tcp.length };
}

function identityRows(specs, processes, readStart) {
  return specs.map(({ role, pid, parentPid, generation, workerEntry, recordedStart }) => {
    const proc = processes?.find(row => row.ProcessId === pid);
    let start = null;
    try { start = readStart?.(pid) ?? null; } catch { /* The recorded identity stays unknown. */ }
    return { ...executableIdentity(role, pid, process.execPath, processes), generation, start, recordedStart,
      parentMatches: proc && parentPid ? proc.ParentProcessId === parentPid : false,
      entryMatches: workerEntry ? proc?.CommandLine?.toLowerCase().includes(workerEntry.toLowerCase()) ?? false : undefined };
  });
}

function requireIdentities(specs, inventory, readStart, gate, worker) {
  const subjects = specs.map(spec => ({ ...spec, recordedStart: spec.workerEntry ? worker?.sharedWriterStart ?? null : undefined }));
  for (const spec of subjects) identitySubjects.set(spec.role === "A" || spec.role === "B" ? `embedded-${spec.role}` : `${spec.role}-${spec.pid}`, spec);
  const rows = identityRows(subjects, inventory.owned, readStart);
  const observation = { check: report.stage, gate, worker: worker && {
    pid: worker.writerPid, bootstrapped: worker.bootstrapped, state: worker.state,
    sdkMain: worker.sdkMain }, rows };
  (report.windowsIdentities ??= []).push(observation);
  const failed = rows.find(row => row.status !== "match" || !row.parentMatches || !row.start ||
    (row.entryMatches !== undefined && (!row.entryMatches || row.start !== row.recordedStart)));
  if (failed) report.identityFailure ??= { role: failed.role, pid: failed.pid, status: failed.status,
    parentMatches: failed.parentMatches, entryMatches: failed.entryMatches, startMatches: failed.start === failed.recordedStart };
  saveReport();
  assert.ok(!failed, `Executable/owner check failed for ${failed?.role} PID ${failed?.pid} (${failed?.status})`);
}

function seedNewerSubagents(coordinatorPath, cwd, liveId) {
  const database = new DatabaseSync(coordinatorPath);
  const ids = [];
  try {
    const original = database.prepare("SELECT owner FROM shared_subagent_attempts_v1 WHERE id=? AND outcome IS NULL").get(liveId);
    const started = parseInt(liveId.split("_")[1], 36);
    assert.ok(original && Number.isSafeInteger(started));
    const insert = database.prepare("INSERT INTO shared_subagent_attempts_v1 VALUES(?,?,?,?,?,'completed',NULL)");
    database.exec("BEGIN IMMEDIATE");
    for (let index = 1; index <= 100; index++) {
      const startedAt = started + index;
      const id = `sa_${startedAt.toString(36)}_${index.toString(16).padStart(24, "0")}`;
      const directory = join(dirname(coordinatorPath), "subagents", "runs", id);
      mkdirSync(directory, { mode: 0o700 });
      writeFileSync(join(directory, "meta.json"), JSON.stringify({ id, sessionId: id, cwd, status: "completed", startedAt, endedAt: startedAt + 1 }));
      insert.run(id, `fixture:${id}`, original.owner, `fixture:${id}`, JSON.stringify({ id, sessionId: id }));
      ids.unshift(id);
    }
    database.exec("COMMIT");
    return ids;
  } finally { database.close(); }
}

async function listNewerSubagents(host, liveId, completed) {
  const idsIn = text => [...text.matchAll(/^• (?:[^\n]* )?(sa_[a-z0-9]+_[a-z0-9]+) {2}\[/gm)].map(match => match[1]);
  const live = await host.tool("subagent_list", { status: ["running"] });
  assert.equal(live.isError, false, JSON.stringify(live));
  assert.deepEqual(idsIn(live.result.content[0].text), [liveId]);
  const expected = [...completed, liveId];
  const shown = [];
  const cursors = new Set();
  let cursor;
  do {
    const page = await host.tool("subagent_list", { all: true, limit: 100, max_bytes: 4096, cursor });
    assert.equal(page.isError, false, JSON.stringify(page));
    const text = page.result.content[0].text;
    const rows = idsIn(text);
    assert.ok(rows.length, JSON.stringify(page));
    shown.push(...rows);
    cursor = text.match(/^nextCursor=(\S+)$/m)?.[1];
    if (cursor) {
      assert.equal(cursors.has(cursor), false, "list cursor failed to advance");
      cursors.add(cursor);
    }
    assert.ok(shown.length <= expected.length);
  } while (cursor);
  assert.deepEqual(shown, expected);
  assert.ok(cursors.size > 1);
  return { count: shown.length, pages: cursors.size + 1, firstCursor: cursors.values().next().value };
}

const launch = (host, marker, hold, callback = true) => host.tool("bg_task_spawn", { shell: false, callback,
  timeout_seconds: hold ? (windows ? (marker.endsWith("embedded-A.executions") ? Math.ceil(stages.remaining() / 1000) + 60 : 180) : 90) : 30,
  argv: [process.execPath, "-e", `const fs=require('node:fs');fs.appendFileSync(process.argv[1], 'started\\n');console.log('embedded-proof');${hold ?
    `const marker=process.argv[1];
    const watcher=fs.watch(require('node:path').dirname(marker),check);
    function check() {
      if (fs.existsSync(marker+'.abort')) { process.exitCode=1; watcher.close(); }
      else if (fs.existsSync(marker+'.release')) watcher.close();
    }
    check();` : ""}`, marker] });
function installed(generation) {
  const goal = generation["pi-better-goal"];
  const witness = artifacts.goalArchives?.[goal];
  if (goal) assert.ok(witness, "Missing exact Goal archive binding");
  attestInstalledPackages(join(agent, "npm"), generation, artifacts.integrity, { hidden: windows,
    goalPermissionSha256: witness?.permissionSha256, goalTarball: witness && new URL(witness.tarball, process.env.COEXIST_REGISTRY).href });
}

async function navigator(coordinatorPath) {
  const label = "navigator-owned-task";
  const origin = foreground("navigator-origin");
  const started = await origin.tool("bg_task_spawn", { name: label, shell: false, callback: false, timeout_seconds: 75,
    argv: [process.execPath, "-e", "console.log(String.fromCharCode(78,65,86,45,76,79,71));setInterval(()=>{},1000);"] });
  assert.equal(started.isError, false, JSON.stringify(started));
  const id = started.result.details.id;
  const session = (await origin.rpc("get_state")).sessionFile;
  await close(origin);
  const socket = `pi-embedded-${randomUUID().slice(0, 8)}`;
  const tmux = (...args) => execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8", cwd, env });
  const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
  const command = ["env", "-i", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), "TERM=xterm-256color",
    pi, "--provider", "fake", "--model", "fake-1", "-e", model, "--session", session].map(quote).join(" ");
  const key = name => tmux("send-keys", "-t", "proof", name);
  const pane = () => tmux("capture-pane", "-p", "-t", "proof");
  const screen = (label, matches) => until(`Navigator ${label}; see ${root}/navigator-screen.log`, () => {
    const text = pane();
    writeFileSync(join(root, "navigator-screen.log"), text);
    if (!matches(text)) return;
    writeFileSync(join(root, `navigator-${label}.log`), text);
    return text;
  });
  try {
    tmux("new-session", "-d", "-s", "proof", "-x", "130", "-y", "55", "-c", cwd, command);
    await screen("ready", text => /Navigator|fake-1/.test(text));
    await screen("list", text => text.split("\n").some(line => line.includes(label) && /process running/.test(line)));
    const detail = () => { key("Left"); key("Enter"); };
    detail();
    await screen("log", text => /Background Tasks \(durable\)/.test(text) && /NAV-LOG/.test(text));
    const held = new DatabaseSync(coordinatorPath);
    try {
      held.exec("BEGIN IMMEDIATE");
      key("x");
      await screen("armed", text => text.includes("x again to stop"));
      key("x");
      await screen("stop-refused", text => text.includes("Background stop failed") && /Another process is writing|store-busy/.test(text));
      assert.equal(held.prepare("SELECT phase FROM operations WHERE task_id=?").get(id).phase, "running");
    } finally { held.close(); }
    if (!/Background Tasks \(durable\)/.test(pane())) detail();
    key("x");
    await screen("retry-armed", text => text.includes("x again to stop"));
    key("x");
    await screen("stopped", text => text.split("\n").some(line => line.includes(label) && /\bcancelled\b/.test(line)));
    const checked = new DatabaseSync(coordinatorPath, { readOnly: true });
    try {
      await until("Navigator did not terminalize the owned operation", () => checked.prepare("SELECT terminal_outcome FROM operations WHERE task_id=?").get(id).terminal_outcome === "cancelled");
    } finally { checked.close(); }
    return { id, liveLog: "NAV-LOG", heldWriteRefused: true, terminal: "cancelled" };
  } finally {
    try { tmux("kill-server"); } catch { /* The private terminal may already have exited. */ }
  }
}

async function legacyResume(config, coordinatorPath) {
  const entry = fileURLToPath(new URL("./support/owned-daemon.ts", import.meta.url));
  const harnessRequire = createRequire(join(agent, "npm/node_modules/pi-better-harness/package.json"));
  const pinned = json(harnessRequire.resolve(`pi-better-background-tasks/runtime-client/artifacts/${process.platform}-${process.arch}.json`)).build.nodeVersion;
  const daemonLog = join(root, "legacy-daemon.log");
  const serverDir = join(root, "legacy-server");
  const daemon = spawn(process.execPath, ["--import", "tsx", entry, "--installed-background-fixture"], {
    cwd: dirname(entry), env: { ...env, PI_SERVER_DIR: serverDir }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exit = opened(daemon);
  for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", bytes => appendFileSync(daemonLog, bytes));
  async function stopDaemon() {
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGTERM");
    const timer = setTimeout(() => daemon.kill("SIGKILL"), 5000);
    try { return await exit; }
    finally { clearTimeout(timer); }
  }
  const ownerRecord = () => {
    const directory = join(serverDir, "daemon-owner"), files = readdirSync(directory);
    assert.equal(files.length, 1);
    return json(join(directory, files[0]));
  };
  try {
    await until(`Private daemon did not listen; see ${daemonLog}`, () => existsSync(join(serverDir, "pi-server.sock")));
    const owner = ownerRecord();
    assert.equal(owner.pid, daemon.pid);
    config.piBetterHarness.runtime = { executionMode: "managed" };
    writeFileSync(settings, JSON.stringify(config));
    const original = foreground("legacy-managed", undefined, { PI_SERVER_NODE_VERSION: pinned });
    const marker = join(root, "legacy.executions");
    const started = await launch(original, marker, true);
    assert.equal(started.result.details?.executionMode, "managed", JSON.stringify(started));
    const id = started.result.details.id;
    const session = (await original.rpc("get_state")).sessionFile;
    await until("Legacy Background command did not start", () => existsSync(marker));
    await close(original);
    delete config.piBetterHarness.runtime;
    writeFileSync(settings, JSON.stringify(config));
    const resumed = foreground("legacy-resumed-auto", session);
    const local = await launch(resumed, join(root, "legacy-resumed-embedded.executions"), false);
    assert.equal(local.result.details?.executionMode, "embedded", JSON.stringify(local));
    const status = await resumed.tool("bg_task_status", { id, verbose: true });
    assert.equal(status.result.details.executionMode, "managed");
    assert.equal(JSON.parse(status.result.content[0].text).status, "running");
    const log = await resumed.tool("bg_task_log", { id });
    assert.equal(log.result.details.executionMode, "managed");
    assert.match(log.result.content[0].text, /embedded-proof/);
    const foreign = foreground("legacy-foreign-auto");
    const denied = await foreign.tool("bg_task_stop", { id });
    assert.match(denied.result.content[0].text, /not_accepted: task belongs to another execution owner/);
    await close(foreign);
    const stopped = await resumed.tool("bg_task_stop", { id });
    assert.equal(stopped.result.details.executionMode, "managed");
    assert.match(stopped.result.content[0].text, /cancelled \(terminal\)/);
    assert.deepEqual(ownerRecord(), owner);
    assert.equal(readFileSync(marker, "utf8"), "started\n");
    const shared = new DatabaseSync(coordinatorPath, { readOnly: true });
    try { assert.equal(shared.prepare("SELECT count(*) AS count FROM operations WHERE task_id=?").get(id).count, 0); }
    finally { shared.close(); }
    assert.deepEqual(await stopDaemon(), { code: 0, signal: null });
    const unavailable = await resumed.tool("bg_task_stop", { id });
    assert.equal(unavailable.isError, true, JSON.stringify(unavailable));
    assert.match(unavailable.result.content[0].text, /ENOENT|existing runtime owner/);
    assert.equal(existsSync(join(serverDir, "pi-server.sock")), false);
    assert.equal(readFileSync(marker, "utf8"), "started\n");
    await close(resumed);
    return { id, originalOwnerPid: owner.pid, sameDaemon: true, status: "running", log: "embedded-proof", terminal: "cancelled", foreignRefused: true, ownerAbsentRefused: true };
  } finally {
    const result = await stopDaemon();
    if (result.code !== 0) report.daemonCleanup = result;
  }
}

async function startManagedWatch(ssh, foreign) {
  const { installedTui, shellQuote } = await import("./support/installed-embedded-tui.mjs");
  const terminal = installedTui(root, cwd, { ...env, ...ssh.managedEnvironment() },
    [pi, "--provider", "fake", "--model", "fake-1", "-e", model, "-e", reloadProbe], until);
  const text = result => result.content.map(item => item.text).join("\n");
  const tool = async (name, params) => {
    const result = await terminal.tool(name, params);
    assert.equal(result.isError, false, JSON.stringify(result));
    return result;
  };
  try {
    await terminal.ready();
    const before = await terminal.serving();
    assert.ok(before.instanceId && before.sessionId);
    const opened = await tool("ssh_session", { action: "open", host: "embedded-fixture" });
    const session = opened.details.session_id;
    assert.ok(session);
    assert.equal(ssh.authentications(), 1);
    const remote = { session_id: session };
    const done = join(root, "live-watch-release"), polls = join(root, "live-watch-polls.jsonl");
    const payload = `const fs = require('node:fs');
      const [polls, done] = process.argv.slice(1);
      fs.appendFileSync(polls, JSON.stringify({ at: Date.now(), connection: process.env.SSH_CONNECTION }) + '\\n');
      console.log(fs.existsSync(done) ? 'watch-finished' : 'watch-pending:' + '0123456789'.repeat(120));`;
    const command = [process.execPath, "-e", payload, polls, done].map(shellQuote).join(" ");
    const params = { name: "installed-ssh-watch", command, ssh: remote, interval_seconds: 2, timeout_seconds: 60,
      success_when: { type: "stdout_contains", value: "watch-finished" } };
    const started = await tool("bg_task_watch", params);
    const { id } = started.details;
    assert.match(id, /^bg_direct_/);
    const rows = () => existsSync(polls) ? readFileSync(polls, "utf8").trimEnd().split("\n").filter(Boolean).map(JSON.parse) : [];
    const status = async () => JSON.parse(text(await tool("bg_task_status", { id, verbose: true })));
    const log = (params = {}) => tool("bg_task_log", { id, lines: 0, max_bytes: 256, ...params }).then(text);
    const page = output => output.split("\n---\n")[0];
    await until("Managed SSH watch did not poll twice", () => rows().length >= 2);
    const initial = await status();
    assert.equal(initial.status, "running");
    assert.ok(initial.deadlineAt > initial.startedAt && initial.lastCheckedAt >= initial.startedAt);
    const firstLog = await log();
    const cursor = firstLog.match(/\bnextCursor=(\S+)/)?.[1];
    assert.ok(cursor, firstLog);
    const cursorPage = page(await log({ cursor }));
    assert.ok(cursorPage);
    return { close: terminal.close, async verify(plan) {
      const switched = await until("Managed SSH owner did not switch Embedded hosts", async () => {
        const now = await terminal.serving();
        return now.instanceId !== before.instanceId && now;
      });
      assert.equal(switched.pid, before.pid);
      assert.equal(switched.sessionId, before.sessionId);
      assert.equal(switched.serverIdentity, artifacts.serverIdentities[plan["pi-better-server"]]);
      const switchedAt = Date.now();
      const denied = await foreign.tool("bg_task_watch", params);
      assert.equal(denied.isError, true, JSON.stringify(denied));
      assert.match(text(denied.result), /No live managed SSH connection/);
      const deniedStop = await terminal.tool("ssh_session", { action: "disconnect", session_id: session });
      assert.equal(deniedStop.isError, true, JSON.stringify(deniedStop));
      assert.match(text(deniedStop), /watches still need|busy with background operations/);
      await until("Managed watch never polled after handoff", () => rows().some(row => row.at >= switchedAt));
      const resumed = await status();
      for (const key of ["id", "startedAt", "deadlineAt", "intervalMs", "callbackOrigin"]) assert.deepEqual(resumed[key], initial[key]);
      assert.ok(initial.remote.managed.executionId);
      assert.equal(resumed.remote.managed.executionId, initial.remote.managed.executionId);
      assert.equal(resumed.status, "running");
      assert.ok(resumed.lastCheckedAt > initial.lastCheckedAt);
      assert.equal(page(await log({ cursor })), cursorPage);
      const command = await tool("remote_bash", { session_id: session, command: 'printf "%s" "$SSH_CONNECTION"' });
      assert.equal(command.details.output.trim(), rows()[0].connection);
      writeFileSync(done, "release");
      await until("Managed SSH watch did not reach its success condition", async () => (await status()).status === "succeeded");
      await tool("ssh_session", { action: "disconnect", session_id: session });
      const observed = rows();
      const gaps = observed.slice(1).map((row, index) => row.at - observed[index].at);
      assert.ok(gaps.every(ms => ms >= 1900), JSON.stringify(observed));
      assert.deepEqual([...new Set(observed.map(row => row.connection))], [command.details.output.trim()]);
      assert.equal(ssh.authentications(), 1);
      return { before, switched, session, id, deadlineAt: initial.deadlineAt, intervalMs: initial.intervalMs,
        executionId: initial.remote.managed.executionId, switchedAt, postSwitchPolls: observed.filter(row => row.at >= switchedAt).length,
        cursorRetained: true, foreignDenied: true, disconnectHeldForWatch: true, authentications: 1, polls: observed.length, gaps };
    } };
  } catch (error) { terminal.close(); throw error; }
}

function livePackageCommand(label, args = ["update", "--extensions", "--no-approve"]) {
  const log = join(root, `${label}.log`);
  const child = startPi(args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => appendFileSync(log, bytes));
  const exit = opened(child);
  const stop = () => {
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  const finish = async () => {
    const timer = setTimeout(stop, 25000);
    try { assert.deepEqual(await exit, { code: 0, signal: null }, log); }
    finally { clearTimeout(timer); }
  };
  return { exit, stop, finish };
}

async function supersedeAcceptance() {
  const { installedTui } = await import("./support/installed-embedded-tui.mjs");
  installed(artifacts.candidate);
  const terminal = installedTui(root, cwd, env, [pi, "--provider", "fake", "--model", "fake-1", "-e", model, "-e", reloadProbe], until);
  try {
    await terminal.ready();
    const original = await terminal.serving();
    assert.equal(original.serverIdentity, artifacts.serverIdentities[artifacts.candidate["pi-better-server"]]);
    terminal.prompt("/fixture-stage-gate");
    await terminal.find("Staged candidate barrier was not armed", event => event.type === "fixture-stage-gate-armed");
    setStage("review-advisory-install");
    writeFileSync(join(root, "latest"), artifacts.next["pi-better-harness"]);
    await livePackageCommand("embedded-update-advisory").finish();
    installed(artifacts.next);
    const prompt = await terminal.screen(/Allow Embedded build.*after review\?/);
    assert.match(prompt, /no verified Supervisor review recipient/);
    terminal.key("Enter");
    const staged = await terminal.find("Approved candidate did not reach the switch boundary", event => event.type === "fixture-staged");
    assert.equal(staged.serverVersion, artifacts.next["pi-better-server"]);
    assert.deepEqual(await terminal.serving(), original);
    report.supersede = { original, staged };
    saveReport();
    setStage("supersede-approved-stage");
    writeFileSync(join(root, "latest"), artifacts.interrupted["pi-better-harness"]);
    await livePackageCommand("embedded-update-superseding").finish();
    installed(artifacts.interrupted);
    writeFileSync(join(root, "release-staged-candidate"), "release");
    const check = await terminal.find("Final verification did not complete", event => event.type === "fixture-revalidated");
    assert.deepEqual(check, { type: "fixture-revalidated", generation: staged.generation, passed: false });
    const staleOutcome = await terminal.find("Stale handoff did not finish", event => event.type === "fixture-handoff-result");
    assert.equal(staleOutcome.status, "blocked");
    assert.equal(staleOutcome.serving.instanceId, original.instanceId);
    const final = await until("Superseding build did not begin serving", async () => {
      const serving = await terminal.serving();
      return serving.serverIdentity === artifacts.serverIdentities[artifacts.interrupted["pi-better-server"]] && serving;
    });
    assert.equal(final.pid, original.pid);
    assert.equal(final.sessionId, original.sessionId);
    assert.notEqual(final.generation, staged.generation);
    report.supersede = { ...report.supersede, finalVerification: check, staleOutcome, final };
    saveReport();
  } finally { terminal.close(); }
}

async function historicalLegacyAcceptance() {
  installed(artifacts.candidate);
  const old = foreground("live-historical-legacy");
  const { sessionFile } = await old.rpc("get_state");
  const original = await doctor(old, artifacts.candidate);
  setStage("historical-legacy-update");
  writeFileSync(join(root, "latest"), artifacts.next["pi-better-harness"]);
  await livePackageCommand("embedded-update-historical-legacy").finish();
  installed(artifacts.next);
  const restartRequired = await until("Historical client did not report restart-required", async () => {
    const rows = await doctorReport(old);
    return rows.find(line => line.includes("execution.embedded.upgrade (restart-required)"));
  });
  assert.equal(await doctor(old, artifacts.candidate), original);
  assert.equal((await old.rpc("get_state")).sessionFile, sessionFile);
  const marker = join(root, "historical-legacy.executions");
  const originalWork = await launch(old, marker, false);
  assert.equal(originalWork.isError, false, JSON.stringify(originalWork));
  await until("Historical client did not serve its Background launch", () => existsSync(marker));
  assert.equal(readFileSync(marker, "utf8"), "started\n");
  await close(old);
  const replacement = foreground("live-historical-restart", sessionFile);
  const afterRestart = await doctor(replacement, artifacts.next);
  assert.notEqual(replacement.child.pid, old.child.pid);
  assert.equal((await replacement.rpc("get_state")).sessionFile, sessionFile);
  report.historicalLegacy = { revision: artifacts.legacyRevision, original, restartRequired, afterRestart, sessionFile };
  saveReport();
}

async function handoffFailureAcceptance() {
  installed(artifacts.candidate);
  const cases = new Map([
    ["scope", "subscription-changed"], ["capability", "replacement-incompatible"],
    ["stage-error", "replacement-start-failed"], ["activation-error", "activation-failed"],
  ]);
  const subjects = [];
  for (const [fault, cause] of cases) {
    const host = foreground(`handoff-${fault}`);
    const original = await doctor(host, artifacts.candidate);
    const after = host.events.length;
    await host.rpc("prompt", { message: `/fixture-handoff-failure ${fault}` });
    await host.find(event => event.method === "notify" && event.message === `Fixture failure armed: ${fault}`, after);
    subjects.push({ host, cause, original });
  }
  setStage("installed-handoff-failures");
  writeFileSync(join(root, "latest"), artifacts.next["pi-better-harness"]);
  await livePackageCommand("embedded-update-faults").finish();
  installed(artifacts.next);
  const failures = await Promise.all(subjects.map(async ({ host, cause, original }) => {
    const lines = await until(`Doctor did not report a blocked handoff for ${host.log}`, async () => {
      const report = await doctorReport(host);
      return report.some(line => line.includes("execution.embedded.upgrade (blocked)")) && report;
    });
    assert.ok(lines.some(line => line.includes(`execution.embedded.upgrade.handoff (${cause})`)), lines.join("\n"));
    const checks = lines.filter(line => line.includes("(required-pass)") && line.includes("execution.embedded.upgrade."));
    assert.equal(checks.length, 6, lines.join("\n"));
    assert.doesNotMatch(lines.join("\n"), /private fixture (activation|staging) exception/);
    assert.equal(lines.find(line => line.includes("execution.embedded (embedded-shared)")), original);
    return { pid: host.child.pid, cause, original };
  }));
  report.handoffFailures = { failures };
  saveReport();
  setStage("installed-handoff-recovery");
  writeFileSync(join(root, "latest"), artifacts.interrupted["pi-better-harness"]);
  await livePackageCommand("embedded-update-recover-faults").finish();
  installed(artifacts.interrupted);
  report.handoffFailures.recovered = await Promise.all(subjects.map(async ({ host }) => {
    await until(`Doctor did not report a switched handoff for ${host.log}`, async () => {
      const lines = await doctorReport(host);
      if (!lines.some(line => line.includes("execution.embedded.upgrade (switched)"))) return false;
      assert.ok(lines.every(line => !line.includes("execution.embedded.upgrade.handoff")), lines.join("\n"));
      return true;
    });
    return doctor(host, artifacts.interrupted);
  }));
  saveReport();
}

async function liveAcceptance() {
  const active = process.env.PI_TEST_LIVE_EMBEDDED_ACTIVE;
  installed(artifacts.candidate);
  const a = foreground("live-A1");
  const b = foreground("live-A2");
  const legacy = foreground("live-legacy");
  const windows = [a, b];
  const sessions = await Promise.all(windows.map(host => host.rpc("get_state")));
  const initial = await Promise.all(windows.map(host => doctor(host, artifacts.candidate)));
  await doctor(legacy, artifacts.candidate);
  await fixtureHandoff(legacy, "legacy");
  report.live = { initial, sessions: sessions.map(session => session.sessionFile), pids: windows.map(host => host.child.pid) };
  const instance = row => row.match(/\binstanceId=([a-f0-9-]{36})\b/)[1];
  const marker = join(root, "live-original.executions");
  const coordinator = join(agent, "embedded-shared-background-v1", "shared-background.sqlite");
  const db = new DatabaseSync(coordinator, { readOnly: true });
  const observedLease = () => db.prepare("SELECT host_id,token,updated_at FROM discovery_claims WHERE scope='embedded-shared-observation-v1'").get();
  const initialLease = active === "all" ? await until("live observation lease", observedLease) : undefined;
  const attempt = id => db.prepare(`SELECT a.data, a.outcome, i.writer FROM shared_subagent_attempts_v1 a
    JOIN shared_subagent_intents_v1 i USING(owner,key) WHERE a.id=?`).get(id);
  const executionOwner = task => {
    const row = db.prepare("SELECT value FROM coordinator_state WHERE key=?").get(`shared-background-operation-v1:${task.operationId}`);
    return row && JSON.parse(row.value);
  };
  const contents = async (host, tool, params) => {
    const result = await host.tool(tool, params);
    assert.equal(result.isError, false, JSON.stringify(result));
    return result.result.content[0].text;
  };
  const callbacks = (event, recipient = sessions[0]) => readFileSync(recipient.sessionFile, "utf8").trimEnd().split("\n").map(JSON.parse)
    .filter(entry => entry.details?.completionEventIds?.includes(event));
  report.live.upgradeObserved = {};
  const expectOutcome = (host, outcome) => until(`No ${outcome} Doctor outcome in ${host.log}`, async () => {
    const lines = await doctorReport(host);
    report.live.upgradeObserved[host.child.pid] = lines.filter(line => line.includes("execution.embedded.upgrade"));
    return lines.find(line => line.includes(`execution.embedded.upgrade (${outcome})`));
  });
  let original, originalLog, run, originalWorker, sshConnection, watch;
  const workerPrompt = "Live handoff worker awaiting its original response";
  try {
    if (process.env.PI_TEST_LIVE_EMBEDDED_SSH === "managed-watch") {
      setStage("live-managed-ssh-watch-start");
      const { startInstalledSsh } = await import("./support/installed-embedded-ssh.mjs");
      liveSsh = await startInstalledSsh(root, env, until);
      watch = await startManagedWatch(liveSsh, b);
    } else if (process.env.PI_TEST_LIVE_EMBEDDED_SSH === "1") {
      setStage("live-original-ssh");
      const { startInstalledSsh } = await import("./support/installed-embedded-ssh.mjs");
      liveSsh = await startInstalledSsh(root, env, until);
      sshConnection = await liveSsh.connection(a, false);
      assert.equal(liveSsh.authentications(), 1);
    }
    if (active) {
      setStage("live-original-background");
      const launchResult = await launch(a, marker, true);
      assert.equal(launchResult.isError, false, JSON.stringify(launchResult));
      original = launchResult.result.details;
      assert.equal(original.executionMode, "embedded");
      assert.equal(executionOwner(original)?.instance, instance(initial[0]));
      await until("Original Background payload did not start", () => existsSync(marker));
      originalLog = await contents(a, "bg_task_log", { id: original.id });
      assert.match(originalLog, /embedded-proof/);
      report.live.originalBackground = { id: original.id, owner: executionOwner(original), log: originalLog };
    }
    if (active === "all") {
      setStage("live-original-subagent");
      const key = createHash("sha256").update(workerPrompt).digest("hex");
      writeFileSync(join(root, `control-${key}.json`), JSON.stringify({ releaseFromFixture: true, answer: "original worker finished once" }));
      const launched = await a.tool("subagent_spawn", { ...workerParams, prompt: workerPrompt });
      assert.equal(launched.isError, false, JSON.stringify(launched));
      run = launched.result.details.runId;
      assert.equal(launched.result.details.executionMode, "embedded");
      await until("Original Subagent did not reach the model", () => offline.gate(workerPrompt)?.state === "waiting");
      originalWorker = await until("Original Subagent did not bootstrap", () => {
        const worker = JSON.parse(attempt(run).data);
        return worker.bootstrapped && worker;
      });
      posixWorkers.add(originalWorker.writerPid);
      assert.equal(JSON.parse(attempt(run).writer).instance, instance(initial[0]));
      report.live.originalSubagent = { id: run, workerPid: originalWorker.writerPid, workerStart: originalWorker.sharedWriterStart };
      saveReport();
    }
    await fixtureHandoff(b, "hold");
    if (initialLease) {
      const after = a.events.length;
      await a.rpc("prompt", { message: "/fixture-observation-stage" });
      await a.find(event => event.type === "extension_ui_request" && event.message === "Fixture observation stage armed", after);
    }
    setStage("live-installed-update");
    writeFileSync(join(root, "latest"), artifacts.next["pi-better-harness"]);
    await livePackageCommand("embedded-update").finish();
    installed(artifacts.next);
    if (initialLease) {
      const stage = await until("actual staged observation host", () => existsSync(join(root, "observation-staged.json")) && json(join(root, "observation-staged.json")));
      assert.equal(stage.phase, "staged");
      assert.deepEqual(stage.activity, {});
      assert.notEqual(stage.staged, observedLease().host_id);
      const beforeRenewal = observedLease();
      const renewed = await until("serving lease renewed while candidate staged", () => {
        const row = observedLease();
        return row?.updated_at > beforeRenewal.updated_at && row;
      });
      assert.equal(renewed.host_id, beforeRenewal.host_id);
      assert.equal(renewed.token, beforeRenewal.token);
      assert.equal(db.prepare("SELECT terminal_revision FROM operations WHERE operation_id=?").get(original.operationId).terminal_revision, 0);
      assert.equal(attempt(run).outcome, null);
      assert.ok(existsSync(join(agent, "runtime-generations-wave0", initial[0].match(/\bretainedGeneration=(\S+)/)[1])));
      report.live.observationStage = { stage, beforeRenewal, renewed };
      writeFileSync(join(root, "release-observation-stage"), "");
      saveReport();
    }
    setStage("live-adoption");
    const [firstSwitch, deferred, restart] = await Promise.all([
      expectOutcome(a, "switched"), expectOutcome(b, "deferred"), expectOutcome(legacy, "restart-required"),
    ]);
    assert.equal(await doctor(b, artifacts.candidate), initial[1]);
    await doctor(legacy, artifacts.candidate);
    if (initialLease) {
      const switched = await doctor(a, artifacts.next);
      const allowed = new Set([instance(switched), instance(initial[1]), instance(await doctor(legacy, artifacts.candidate))]);
      const lease = await until("serving observation after switch while peer defers", () => {
        const row = observedLease();
        return row && allowed.has(row.host_id) && row;
      });
      const scheduled = JSON.parse(db.prepare("SELECT value FROM coordinator_state WHERE key='embedded-shared-observation-v1:scheduling'").get().value);
      assert.deepEqual([...scheduled.sources].sort(), ["background", "subagents"]);
      assert.ok(existsSync(retainedGeneration(initial[0], artifacts.candidate)));
      assert.ok(existsSync(retainedGeneration(switched, artifacts.next)));
      report.live.observationSwitch = { lease, scheduled, switched, deferred };
      saveReport();
    }
    await fixtureHandoff(b, "release");
    const adoption = [firstSwitch, await expectOutcome(b, "switched")];
    await close(legacy);
    const restarted = foreground("live-restarted");
    const afterRestart = await doctor(restarted, artifacts.next);
    assert.notEqual(legacy.child.pid, restarted.child.pid);
    report.live.deferred = deferred;
    report.live.legacy = { restart, afterRestart };
    await close(restarted);
    const serving = await Promise.all(windows.map(host => doctor(host, artifacts.next)));
    for (const [index, host] of windows.entries()) {
      const row = adoption[index];
      const installedBuild = row.match(/\binstalledBuild=([a-f0-9]{64})\b/)?.[1];
      assert.ok(installedBuild, row);
      assert.equal(row.match(/\bservingBuild=([a-f0-9]{64})\b/)?.[1], installedBuild);
      assert.equal((await host.rpc("get_state")).sessionFile, sessions[index].sessionFile);
      assert.equal(host.events.some(event => event.type === "extension_ui_request" && event.method === "confirm"), false);
      const lifecycle = readFileSync(lifecyclePath, "utf8").trim().split("\n").map(JSON.parse).filter(event => event.pid === host.child.pid);
      assert.deepEqual(lifecycle.map(event => event.phase), ["extension-loaded", "start"]);
    }
    report.live.adoption = adoption;
    report.live.serving = serving;
    if (watch) {
      setStage("live-managed-ssh-watch-continuity");
      report.live.managedWatch = await watch.verify(artifacts.next);
    } else if (sshConnection) {
      setStage("live-ssh-continuity");
      assert.equal(await liveSsh.connection(a, true), sshConnection);
      assert.equal(liveSsh.authentications(), 1);
      report.live.ssh = { sameConnection: true, authentications: 1 };
    }
    if (original) {
      setStage("live-execution-and-delivery");
      assert.equal(await contents(a, "bg_task_log", { id: original.id }), originalLog);
      assert.equal(executionOwner(original)?.instance, instance(initial[0]));
      const denied = await b.tool("bg_task_stop", { id: original.id });
      assert.equal(denied.isError, true, JSON.stringify(denied));
      assert.match(await contents(a, "bg_task_status", { id: original.id }), /running/);
      const ownMarker = join(root, "live-new.executions");
      const admitted = await launch(a, ownMarker, true);
      assert.equal(admitted.isError, false, JSON.stringify(admitted));
      const newTask = admitted.result.details;
      assert.equal(executionOwner(newTask)?.instance, instance(serving[0]));
      await until("Replacement Background payload did not start", () => existsSync(ownMarker));
      await contents(a, "bg_task_stop", { id: original.id });
      await contents(a, "bg_task_stop", { id: newTask.id });
      for (const task of [original, newTask]) {
        await until(`No completion delivered for ${task.id}`, () => callbacks(`background-terminal:${task.operationId}`).length);
        assert.equal(callbacks(`background-terminal:${task.operationId}`).length, 1);
        assert.equal(callbacks(`background-terminal:${task.operationId}`, sessions[1]).length, 0);
      }
      assert.equal(readFileSync(marker, "utf8"), "started\n");
      assert.equal(readFileSync(ownMarker, "utf8"), "started\n");
      report.live.backgroundAfter = { foreignStopDenied: true, originalStopped: original.id, replacementStopped: newTask.id, replacementOwner: instance(serving[0]) };
    }
    if (run) {
      assert.equal(attempt(run).outcome, null);
      assert.equal(JSON.parse(attempt(run).data).writerPid, originalWorker.writerPid);
      const denied = await b.tool("subagent_stop", { id: run });
      assert.equal(denied.isError, true, JSON.stringify(denied));
      offline.release(workerPrompt);
      await until("Original Subagent did not finish", () => attempt(run).outcome === "completed");
      await until("Original Subagent completion was never delivered", () => callbacks(`shared-subagent:${run}`).length);
      assert.equal(callbacks(`shared-subagent:${run}`).length, 1);
      assert.equal(modelRequests.filter(request => request === workerPrompt).length, 1);
      const nextPrompt = "New Subagent with the replacement host";
      const admitted = await a.tool("subagent_spawn", { ...workerParams, prompt: nextPrompt, callback: false });
      assert.equal(admitted.isError, false, JSON.stringify(admitted));
      const newRun = admitted.result.details.runId;
      await until("Replacement Subagent did not finish", () => attempt(newRun).outcome === "completed");
      assert.equal(JSON.parse(attempt(newRun).writer).instance, instance(serving[0]));
      report.live.subagentAfter = { original: run, originalPid: originalWorker.writerPid, foreignStopDenied: true, replacement: newRun, replacementOwner: instance(serving[0]) };
    }
    saveReport();
    setStage("live-interrupted-update");
    const hold = join(root, "hold-update-tarball");
    const installedHarness = join(agent, "npm", "node_modules", "pi-better-harness", "package.json");
    const lockedHarnessVersion = () => json(join(agent, "npm", "package-lock.json")).packages["node_modules/pi-better-harness"].version;
    writeFileSync(join(root, "latest"), artifacts.interrupted["pi-better-harness"]);
    writeFileSync(hold, "hold");
    const interrupted = livePackageCommand("embedded-update-interrupted");
    try {
      await until("Interrupted Server dependency was never held", () => existsSync(join(root, "update-tarball-in-flight")));
      await until("Interrupted Harness package never unpacked", () => {
        try { return json(installedHarness).version === artifacts.interrupted["pi-better-harness"]; }
        catch { return false; }
      });
      assert.equal(lockedHarnessVersion(), artifacts.next["pi-better-harness"]);
      assert.equal(await doctor(a, artifacts.next), serving[0]);
      const held = await launch(a, join(root, "live-during-interruption.executions"), false);
      assert.equal(held.isError, false, JSON.stringify(held));
      assert.equal(executionOwner(held.result.details)?.instance, instance(serving[0]));
      report.live.interrupted = { unpacked: json(installedHarness).version, committed: lockedHarnessVersion(), admitted: held.result.details.id };
    } finally {
      interrupted.stop();
      rmSync(hold, { force: true });
      await interrupted.exit;
    }
    assert.equal((await interrupted.exit).signal, "SIGKILL");
    setStage("live-update-retry");
    const updateSettings = readFileSync(settings);
    await livePackageCommand("embedded-reinstall", ["install", `npm:pi-better-harness@${artifacts.next["pi-better-harness"]}`, "--no-approve"]).finish();
    installed(artifacts.next);
    // An explicit pinned install changes Pi's saved source. Restore the fixture's
    // unpinned source so the next ordinary update can discover the new version.
    writeFileSync(settings, updateSettings);
    for (const [index, host] of windows.entries()) assert.equal(await doctor(host, artifacts.next), serving[index]);
    await livePackageCommand("embedded-update-retry").finish();
    installed(artifacts.interrupted);
    report.live.retry = await Promise.all(windows.map(host => until(`No retry adoption in ${host.log}`, async () => {
      const lines = await doctorReport(host);
      return lines.find(line => line.includes("execution.embedded (embedded-shared)") &&
        line.includes(`serverVersion=${artifacts.interrupted["pi-better-server"]}`) && line.includes(`pid=${host.child.pid} `));
    })));
    saveReport();
  } finally {
    if (initialLease) writeFileSync(join(root, "release-observation-stage"), "");
    db.close();
    try {
      if (watch) watch.close();
      else if (sshConnection) await liveSsh.stop(a);
    }
    catch (error) {
      report.cleanupFailure ??= { stage: "SSH client shutdown", error: String(error) };
      process.exitCode = 1;
    }
    for (const file of [marker, join(root, "live-new.executions")]) {
      if (existsSync(file)) writeFileSync(`${file}.release`, "");
    }
  }
}

async function runObservationAcceptance(coordinatorPath) {
  const preload = fileURLToPath(new URL("./support/installed-observation-trace.mjs", import.meta.url));
  const traceDir = label => join(root, `observation-${label}`);
  const start = (label, extraEnv = {}) => {
    const directory = traceDir(label);
    mkdirSync(directory, { mode: 0o700 });
    return foreground(`observation-${label}`, undefined, { PI_TEST_OBSERVATION_TRACE: directory,
      PI_BG_OBSERVED_WAITS_DEBUG: "1",
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, ...extraEnv });
  };
  const trace = label => readFileSync(join(traceDir(label), "trace.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const killHost = async host => {
    host.expectedExit = { code: null, signal: "SIGKILL" };
    assert.equal(host.child.kill("SIGKILL"), true);
    assert.deepEqual(await host.exit, host.expectedExit);
  };
  const marker = label => join(root, `observation-${label}.executions`);
  const sessionFile = async host => (await host.rpc("get_state")).sessionFile;
  const entries = session => readFileSync(session, "utf8").trimEnd().split("\n").map(JSON.parse);
  const completions = (session, operationId) => entries(session).filter(entry =>
    entry.details?.completionEventIds?.includes(`background-terminal:${operationId}`));
  let db;
  try {
    report.stage = "observation-serving-builds";
    const a = start("old");
    const aDoctor = await doctor(a, artifacts.candidate);
    const generationA = retainedGeneration(aDoctor, artifacts.candidate);
    db = new DatabaseSync(coordinatorPath, { readOnly: true, timeout: 1000 });
    const scope = "embedded-shared-observation-v1";
    const lease = () => db.prepare("SELECT host_id,token,updated_at FROM discovery_claims WHERE scope=?").get(scope);
    const before = await until("first installed observation lease", lease);
    await fixtureHandoff(a, "hold");
    const operation = id => db.prepare("SELECT terminal_revision,terminal_outcome,terminal_event_id,owner_session_id FROM operations WHERE operation_id=?").get(id);
    const receipt = id => db.prepare("SELECT json_extract(value,'$.state') AS state FROM coordinator_state WHERE key=?").get(`shared-background-callback-v1:${id}`)?.state;
    writeFileSync(join(root, "latest"), artifacts.next["pi-better-harness"]);
    const update = startPi(["update", "--extensions", "--no-approve"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const updated = opened(update);
    for (const stream of [update.stdout, update.stderr]) stream.on("data", data => appendFileSync(join(root, "observation-update.log"), data));
    const timer = setTimeout(() => update.kill("SIGKILL"), 25000);
    try { assert.deepEqual(await updated, { code: 0, signal: null }); }
    finally { clearTimeout(timer); }
    installed(artifacts.next);
    const b = start("next");
    const bDoctor = await doctor(b, artifacts.next);
    const generationB = retainedGeneration(bDoctor, artifacts.next);
    assert.notEqual(generationA, generationB);
    const afterTools = b.events.length;
    await b.rpc("prompt", { message: "/fixture-wait-tools" });
    const waitTools = await b.find(event => event.type === "extension_ui_request" && event.message?.startsWith("Fixture wait tools "), afterTools);
    assert.deepEqual(JSON.parse(waitTools.message.slice("Fixture wait tools ".length)), []);
    report.waitRegistration = { backend: "embedded", registered: [] };
    assert.equal(lease().host_id, before.host_id);
    const live = await launch(b, marker("control"), true);
    assert.equal(live.isError, false, JSON.stringify(live));
    const liveId = live.result.details.id, liveOperation = live.result.details.operationId;
    const bSession = await sessionFile(b);
    await until("original control command", () => existsSync(marker("control")));
    const claimPath = id => join(dirname(coordinatorPath), "supervisor", "tasks", id, "claim.json");
    const originalClaim = json(claimPath(liveId));

    // A third, short-lived launcher supplies real detached result evidence.
    // Both serving builds are already attached before its owner disappears.
    const orphan = start("launcher");
    const completed = await launch(orphan, marker("orphan"), true);
    assert.equal(completed.isError, false, JSON.stringify(completed));
    const { id, operationId } = completed.result.details;
    const originalSession = await sessionFile(orphan);
    await until("detached command started", () => existsSync(marker("orphan")));
    const orphanClaim = json(claimPath(id));
    report.stage = "observation-paused-takeover";
    writeFileSync(join(traceDir("old"), "pause-owner"), String(orphan.child.pid));
    await killHost(orphan);
    await until("old holder paused outside observation commit", () => existsSync(join(traceDir("old"), "paused")));
    const paused = lease();
    assert.equal(paused.host_id, before.host_id);
    assert.equal(operation(operationId).terminal_revision, 0);
    writeFileSync(marker("orphan") + ".release", "");
    const takeover = await until("serving successor acquired expired lease", () => {
      const current = lease();
      return current?.host_id !== paused.host_id && Number(current?.token) > Number(paused.token) && current;
    });
    const terminal = await until("successor recovered original runner result", () => {
      const row = operation(operationId);
      return row.terminal_revision === 1 && row;
    });
    assert.equal(terminal.terminal_outcome, "succeeded");
    assert.ok(terminal.terminal_event_id);
    writeFileSync(join(traceDir("old"), "resume"), "");
    const rejected = await until("resumed old batch read successor fence at commit", () => trace("old").find(row =>
      row.event === "lease-read" && row.commit && row.holder === takeover.host_id && row.epoch === takeover.token));
    assert.deepEqual(operation(operationId), terminal);
    assert.equal(trace("old").some(row => row.event === "terminal-write" && row.operation.includes(operationId)), false);
    assert.deepEqual(json(claimPath(id)), orphanClaim);
    assert.equal(readFileSync(marker("orphan"), "utf8"), "started\n");
    assert.ok(existsSync(generationA) && existsSync(generationB));
    report.takeover = { paused, takeover, rejected, terminal, id, operationId, generationA, generationB, orphanClaim };
    saveReport();

    report.stage = "observation-original-control";
    const denied = await a.tool("bg_task_stop", { id: liveId });
    assert.equal(denied.isError, true, JSON.stringify(denied));
    assert.match(denied.result.content[0].text, /not_accepted: task belongs to another branch\b/);
    assert.equal(operation(liveOperation).terminal_revision, 0);
    const cancelled = await b.tool("bg_task_stop", { id: liveId });
    assert.equal(cancelled.isError, false, JSON.stringify(cancelled));
    await until("original owner cancellation receipt", () => receipt(liveOperation) === "delivered");
    assert.equal(operation(liveOperation).terminal_outcome, "cancelled");
    assert.equal(operation(liveOperation).terminal_revision, 1);
    assert.deepEqual(json(claimPath(liveId)), originalClaim);
    assert.equal(readFileSync(marker("control"), "utf8"), "started\n");
    // The receipt acknowledges Pi's handoff. Wait separately for transcript persistence.
    const cancellationTurn = await b.find(event => event.type === "agent_end" && event.messages.some(message =>
      message.customType === "background-completion-batch" && message.details?.completionEventIds?.includes(`background-terminal:${liveOperation}`)));
    await b.find(event => event.type === "agent_settled", b.events.indexOf(cancellationTurn) + 1);
    const cancellationEntries = await until("original owner persisted cancellation completion", () => {
      const found = completions(bSession, liveOperation);
      return found.length && found;
    });
    assert.equal(cancellationEntries.length, 1);
    report.control = { denied: denied.result.content[0].text, operation: operation(liveOperation), claim: originalClaim,
      completionIds: cancellationEntries.map(entry => entry.id) };
    saveReport();

    report.stage = "observation-recipient-interruption";
    writeFileSync(join(traceDir("next"), "crash-receipt"), `shared-background-callback-v1:${operationId}`);
    b.expectedExit = { code: null, signal: "SIGKILL" };
    // The receipt hook kills B inside its real receipt transaction, after the
    // normal callback frontend has offered the completion to Pi.
    b.child.stdin.write(JSON.stringify({ type: "switch_session", id: "observation-recipient", sessionPath: originalSession }) + "\n");
    await until("recipient interrupted before receipt", () => existsSync(join(traceDir("next"), "trace.jsonl")) &&
      trace("next").some(row => row.event === "before-receipt"));
    assert.deepEqual(await b.exit, b.expectedExit);
    assert.equal(receipt(operationId), "handoff-unknown");
    const accepted = completions(originalSession, operationId);
    const completionId = `background-terminal:${operationId}`;
    const interruptedTrace = trace("next");
    const receiptIndex = interruptedTrace.findIndex(row => row.event === "before-receipt" && row.id === `shared-background-callback-v1:${operationId}`);
    assert.ok(receiptIndex >= 0);
    const matchesCompletion = row => row.event === "frontend-delivery" && row.receiptId === completionId
      && row.taskId === id && row.sessionId === terminal.owner_session_id && row.pid === b.child.pid;
    const queueIndex = interruptedTrace.findIndex(row => matchesCompletion(row) && row.stage === "queue" && row.recipientActive === true);
    const acceptedIndex = interruptedTrace.findIndex(row => matchesCompletion(row) && row.stage === "handoff" && row.delivered === true);
    assert.ok(queueIndex >= 0 && acceptedIndex > queueIndex && receiptIndex > acceptedIndex,
      "native recipient must accept the named completion before the interrupted SQLite receipt");
    // Pi can accept the queued message before starting its completion turn.
    // The receipt is interrupted even if the transcript append has yet to run.
    assert.ok(accepted.length <= 1);
    assert.equal((await a.rpc("switch_session", { sessionPath: originalSession })).cancelled, false);
    await until("same identity receipted after crash", () => receipt(operationId) === "delivered");
    const recovered = await until("recovered completion entry", () => {
      const entries = completions(originalSession, operationId);
      return entries.length && entries;
    });
    assert.equal(recovered.length, 1);
    if (accepted.length) assert.equal(recovered[0].id, accepted[0].id);
    assert.deepEqual(operation(operationId), terminal);
    const visible = await a.tool("bg_task_status", { id, verbose: true });
    assert.equal(visible.isError, false, JSON.stringify(visible));
    assert.match(visible.result.content[0].text, /succeeded/);
    report.interruption = { completionId, acceptance: [interruptedTrace[queueIndex], interruptedTrace[acceptedIndex], interruptedTrace[receiptIndex]],
      acceptedEntries: accepted.length, entry: recovered[0].id,
      receipt: receipt(operationId), terminal, visible: visible.result.content[0].text };
    saveReport();
    await close(a);

    report.stage = "observation-goal-wake";
    const activityPath = join(traceDir("goal"), "goal-activity.jsonl");
    const wakeDelay = 100;
    const goalHost = start("goal", { PI_TEST_OBSERVATION_GOAL_ACTIVITY: activityPath,
      PI_BETTER_GOAL_IDLE_CONTINUATION_DELAY_MS: String(wakeDelay) });
    const goalSession = await sessionFile(goalHost);
    const goalMessages = kind => goalHost.events.filter(event => event.type === "message_end"
      && event.message.customType === "pi-better-goal" && event.message.details?.kind === kind);
    const agentStarts = () => goalHost.events.filter(event => event.type === "agent_start").length;
    const observed = (id, matches) => {
      if (!existsSync(activityPath)) return;
      const snapshots = readFileSync(activityPath, "utf8").split("\n").slice(0, -1).map(JSON.parse);
      for (const snapshot of snapshots.reverse()) {
        if (snapshot.coverage !== "verified" || snapshot.foregroundRunning) continue;
        const task = snapshot.providers.find(provider => provider.providerId === "background-tasks")?.items.find(item => item.id === id);
        if (task && matches(task, snapshot)) return task;
      }
    };
    const spawnGoalTask = async label => {
      const launched = await launch(goalHost, marker(label), true, false);
      assert.equal(launched.isError, false, JSON.stringify(launched));
      await until(`${label} command started`, () => existsSync(marker(label)));
      return launched.result.details;
    };
    const completeGoalTask = async (label, task) => {
      writeFileSync(marker(label) + ".release", "");
      const result = await until(`${label} committed terminal result`, () => {
        const row = operation(task.operationId);
        return row.terminal_revision === 1 && row;
      });
      assert.equal(result.terminal_outcome, "succeeded");
      const observedTask = await until(`Goal observed committed ${label} result`, () => observed(task.id, (item, snapshot) =>
        !snapshot.backgroundRunning && item.terminal && item.terminalResult?.id === JSON.stringify(["operation", task.operationId, 1])));
      assert.equal(observedTask.terminalResult.callback, false);
      assert.equal(receipt(task.operationId), undefined);
      assert.equal(completions(goalSession, task.operationId).length, 0);
      return observedTask.terminalResult;
    };

    const unlinked = await spawnGoalTask("unlinked");
    const afterStart = goalHost.events.length;
    await goalHost.rpc("prompt", { message: "/goal Verify the installed Background result" });
    await goalHost.find(event => event.type === "agent_settled", afterStart);
    const [initialGoal] = goalMessages("continuation");
    const goalId = initialGoal?.message.details.goalId;
    assert.ok(goalId, "Goal must start before either result is released");
    await until("Goal observed running unlinked work", () => observed(unlinked.id, item => item.active));
    const beforeUnlinked = agentStarts();
    const unlinkedResult = await completeGoalTask("unlinked", unlinked);
    assert.equal(unlinkedResult.goalId, undefined);
    await delay(4 * wakeDelay);
    assert.equal(agentStarts(), beforeUnlinked, "unlinked work must leave the Goal idle");

    const linked = await spawnGoalTask("linked");
    await until("Goal observed running linked work", () => observed(linked.id, item => item.active));
    const beforeLinked = agentStarts();
    const linkedResult = await completeGoalTask("linked", linked);
    assert.equal(linkedResult.goalId, goalId);
    const wake = await until("Goal continued from the linked terminal result", () => goalMessages("background-drained")[0]);
    assert.deepEqual(wake.message.details.snapshot.providers.find(provider => provider.providerId === "background-tasks")
      ?.items.find(item => item.id === linked.id)?.terminalResult, linkedResult);
    await goalHost.find(event => event.type === "agent_settled", goalHost.events.indexOf(wake) + 1);
    await delay(4 * wakeDelay);
    assert.equal(goalMessages("background-drained").length, 1);
    assert.equal(agentStarts(), beforeLinked + 1);
    report.goalWake = { goalId, unlinked: unlinkedResult, linked: linkedResult, automaticTurns: agentStarts() - beforeLinked };
    await close(goalHost);
  } finally {
    if (existsSync(traceDir("old"))) writeFileSync(join(traceDir("old"), "resume"), "");
    for (const label of ["control", "orphan", "unlinked", "linked"]) writeFileSync(marker(label) + ".abort", "");
    db?.close();
  }
}

async function runObservationBudget(coordinatorPath) {
  // The full foreground matrix runs only in the hosted Linux lane. On a
  // developer machine the exact same path runs with one unrelated session.
  const sizes = process.env.GITHUB_ACTIONS === "true" ? [1, 16]
    : process.env.PI_TEST_OBSERVATION_SAME_PEERS === "1" ? [1, 1]
      : process.env.PI_TEST_OBSERVATION_TWO_PEERS === "1" ? [1, 2] : [1];
  const probe = fileURLToPath(new URL("./support/installed-observation-window.ts", import.meta.url));
  const preload = new URL("./support/installed-observation-trace.mjs", import.meta.url).href;
  const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
  const samples = report.observationBudget = [];
  let baseline;
  for (const [trial, count] of sizes.entries()) {
    const caseId = sizes.indexOf(count) === trial ? String(count) : `${count}-repeat`;
    report.stage = `observation-budget-${caseId}`;
    const socket = `pi-observation-${randomUUID().slice(0, 8)}`;
    const tmux = (...args) => execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8", cwd, env });
    const windows = [];
    const marker = join(root, `budget-${caseId}.executions`);
    const label = `budget-result-${caseId}`;
    const origin = foreground(`budget-origin-${caseId}`);
    const launched = await origin.tool("bg_task_spawn", { name: label, shell: false, callback: false, timeout_seconds: 180,
      argv: [process.execPath, "-e", `const fs=require('node:fs');const path=process.argv[1];
        const start=setInterval(()=>{if(fs.existsSync(path+'.start')){
          clearInterval(start);console.log('verified budget result');fs.appendFileSync(path,'started\\n');
          const finish=setInterval(()=>{if(fs.existsSync(path+'.release'))clearInterval(finish)},25);
        }},25);`, marker] });
    assert.equal(launched.isError, false, JSON.stringify(launched));
    const { id, operationId } = launched.result.details;
    const session = (await origin.rpc("get_state")).sessionFile;
    await close(origin);
    const launchWindow = (index) => {
      const name = `window-${index}`;
      const directory = join(root, `observation-budget-${caseId}-${index}`);
      mkdirSync(directory, { mode: 0o700 });
      const privateEnv = { ...env, TERM: "xterm-256color", PI_TEST_OBSERVATION_TRACE: directory, PI_TEST_OBSERVATION_BUDGET: "1", NODE_OPTIONS: `--import=${preload}` };
      const command = ["env", "-i", ...Object.entries(privateEnv).filter(([, value]) => value !== undefined).map(([key,value]) => `${key}=${value}`),
        pi, "--provider", "fake", "--model", "fake-1", "-e", model, "-e", probe, ...(index === 0 ? ["--session", session] : [])].map(quote).join(" ");
      tmux("new-session", "-d", "-s", name, "-x", "130", "-y", "55", "-c", cwd, command);
      const window = { name, directory };
      windows.push(window);
      return window;
    };
    async function ready(window) {
      window.ready = await until(`budget ${window.name} subscription`, () => {
        const pane = tmux("capture-pane", "-p", "-t", window.name);
        if (pane.includes("Trust project folder?") && !window.trusted) {
          window.trusted = true;
          tmux("send-keys", "-t", window.name, "Enter");
        }
        writeFileSync(join(window.directory, "screen.log"), pane);
        const failure = join(window.directory, "failure.json");
        if (existsSync(failure)) throw new Error(readFileSync(failure, "utf8"));
        const path = join(window.directory, "ready.json");
        return existsSync(path) && json(path);
      }, 35000);
    }
    const screen = (window = windows[0]) => tmux("capture-pane", "-p", "-t", window.name);
    const prompt = text => {
      tmux("send-keys", "-t", windows[0].name, "-l", text);
      tmux("send-keys", "-t", windows[0].name, "Enter");
    };
    const traceRows = window => readFileSync(join(window.directory, "trace.jsonl"), "utf8").split("\n").slice(0, -1).map(JSON.parse);
    const readings = async (stage, participants = windows) => {
      for (const window of participants) writeFileSync(join(window.directory, "sample"), stage);
      return Promise.all(participants.map(window => until(`${window.name} ${stage}`, () => {
        const failure = join(window.directory, "failure.json");
        if (existsSync(failure)) throw new Error(readFileSync(failure, "utf8"));
        const path = join(window.directory, `sample-${stage}.json`);
        if (!existsSync(path)) return;
        const value = json(path);
        assert.equal(value.snapshot.status, "ready");
        assert.equal(value.sessionId, window.ready.sessionId);
        assert.equal(value.pid, window.ready.pid);
        const trace = traceRows(window).filter(row => row.at <= value.at);
        const events = Object.fromEntries(["grant-page", "subagent-page", "owner-read", "shared-process-probe", "lease-read", "process-launch"].map(name => [name, trace.filter(row => row.event === name).length]));
        events.sharedLaunches = trace.filter(row => row.event === "process-launch" && row.shared).length;
        const wake = join(dirname(coordinatorPath), `subagent-${createHash("sha256").update(JSON.stringify([cwd, value.sessionId])).digest("hex")}.wake`);
        const stat = statSync(wake, { bigint: true });
        return { ...value, events, wake: { ino: String(stat.ino), mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs) } };
      }, 15000)));
    };
    const lease = () => {
      const db = new DatabaseSync(coordinatorPath, { readOnly: true });
      try { return db.prepare("SELECT host_id,token,updated_at FROM discovery_claims WHERE scope='embedded-shared-observation-v1'").get(); }
      finally { db.close(); }
    };
    const delta = (before, after) => ({ ...Object.fromEntries(Object.keys(after.events).map(key => [key, after.events[key] - before.events[key]])),
      exactOperationQueries: after.metrics.background.exactOperationQueries - before.metrics.background.exactOperationQueries,
      inputStats: after.metrics.background.inputStats - before.metrics.background.inputStats,
      notifications: after.notifications - before.notifications, redraws: after.redraws - before.redraws,
      upgradeChecks: after.upgradeChecks - before.upgradeChecks });
    try {
      await ready(launchWindow(0));
      // A prior tmux trial can leave a claim until its lease expires. Let the
      // target acquire with no contenders so both trials measure the same path.
      const readyLease = await until("target acquires observation lease before peers start", () => {
        const row = lease();
        return row?.host_id === windows[0].ready.instanceId && row;
      });
      for (let index = 1; index <= count; index += 4) {
        await Promise.all(Array.from({ length: Math.min(4, count + 1 - index) }, (_, offset) => ready(launchWindow(index + offset))));
      }
      assert.equal(new Set(windows.map(window => window.ready.sessionId)).size, count + 1);
      assert.equal(lease()?.host_id, readyLease.host_id, "target must hold observation lease after peers subscribe");
      writeFileSync(marker + ".start", "");
      await until("subscribed payload started", () => existsSync(marker));
      await until("target Navigator running result", () => screen().split("\n").some(line => line.includes(label) && /running/.test(line)));
      // The scheduler and the read worker have separate one-second clocks.
      // Sample just after both have done their running-task work, with enough
      // time to collect the samples and release the runner before either repeats.
      const started = performance.timeOrigin + performance.now();
      const targetTurns = (event, after) => traceRows(windows[0]).filter(row => row.event === event && row.at > after);
      const { liveTurn, beforeRepair } = await until("completed live observation and receiver repair turns", () => {
        const rows = traceRows(windows[0]);
        const livePage = rows.findLastIndex(row => row.event === "grant-page" && row.at > started);
        const liveTurn = livePage >= 0 && rows.slice(livePage + 1).findLast(row => row.event === "observation-commit");
        const beforeRepair = rows.findLast(row => row.event === "read-repair-turn" && row.at > started);
        if (liveTurn && beforeRepair && performance.timeOrigin + performance.now() - Math.min(liveTurn.at, beforeRepair.at) < 650) {
          return { liveTurn, beforeRepair };
        }
      });
      const before = await readings("before");
      assert.equal(before[0].snapshot.rows.find(row => row.meta.id === id)?.meta.status, "running");
      const releaseLease = lease();
      assert.equal(releaseLease.host_id, readyLease.host_id);
      const releasedAt = performance.timeOrigin + performance.now();
      assert.equal(targetTurns("grant-page", liveTurn.at).length, 0, "running grant work repeated before release");
      assert.equal(targetTurns("read-repair-turn", beforeRepair.at).length, 0, "receiver repair repeated before release");
      writeFileSync(marker + ".release", "");
      await until("target Navigator visible terminal result", () => {
        const pane = screen();
        writeFileSync(join(windows[0].directory, "terminal-screen.log"), pane);
        return pane.split("\n").some(line => line.includes(label) && /completed|succeeded/.test(line));
      });
      writeFileSync(join(root, `observation-budget-${caseId}-screen.log`), screen());
      const db = new DatabaseSync(coordinatorPath, { readOnly: true });
      try {
        const terminal = await until("shared observation committed the released result", () => {
          const row = db.prepare("SELECT terminal_revision,terminal_outcome FROM operations WHERE operation_id=?").get(operationId);
          return row?.terminal_revision === 1 && row;
        });
        assert.equal(terminal.terminal_outcome, "succeeded");
      } finally { db.close(); }
      // Include two turns from each clock in every change window. This keeps
      // regular inventory and observation work in the measured deltas.
      await until("two grant observation and receiver repair turns after baseline", () =>
        targetTurns("grant-page", before[0].at)[1] && targetTurns("read-repair-turn", before[0].at)[1]);
      const changed = await readings("changed");
      const result = changed[0].snapshot.rows.find(row => row.meta.id === id);
      assert.equal(result?.meta.status, "succeeded");
      assert.ok(changed[0].notifications > before[0].notifications);
      assert.ok(changed[0].redraws > before[0].redraws);
      await delay(1200);
      const idle = await readings("idle");
      for (const readings of [before, changed, idle]) {
        for (const [index, sample] of readings.entries()) {
          assert.equal(sample.editorHookActive, true, `Editor redraw observer missing for ${sample.sessionId}`);
          assert.equal(sample.mounted, index === 0, "only the task owner has a Navigator list");
          assert.equal(sample.renderHookActive, sample.mounted, `Navigator redraw hook mismatch for ${sample.sessionId}`);
        }
      }
      const work = changed.map((sample, index) => delta(before[index], sample));
      const idleWork = idle.map((sample, index) => delta(changed[index], sample));
      const sum = rows => Object.fromEntries(Object.keys(rows[0]).map(key => [key, rows.reduce((total, row) => total + row[key], 0)]));
      const targetChanges = readFileSync(join(windows[0].directory, "client-changes.jsonl"), "utf8").trimEnd().split("\n").map(JSON.parse)
        .filter(row => row.at > before[0].at && row.at <= changed[0].at)
        .map(row => ({ at: row.at, ...row.rows.find(task => task.id === id) }));
      const terminalWrite = traceRows(windows[0]).find(row => row.event === "terminal-write" && row.operation.includes(operationId));
      const evidence = { caseId, unrelated: count, operationId, id, work, totals: sum(work), idle: idleWork,
        timing: { liveTurn, beforeRepair, repairTurns: targetTurns("read-repair-turn", before[0].at).filter(row => row.at <= changed[0].at),
          grantTurns: targetTurns("grant-page", before[0].at).filter(row => row.at <= changed[0].at), releaseLease, releasedAt, terminalWrite, targetChanges,
          before: before.map(sample => sample.at), changed: changed.map(sample => sample.at), idle: idle.map(sample => sample.at) },
        idleTotals: sum(idleWork), target: result.meta.status, wakeMarkers: before.map((sample, index) => ({ sessionId: sample.sessionId, before: sample.wake, changed: changed[index].wake, idle: idle[index].wake })) };
      samples.push(evidence);
      saveReport();
      assert.equal(evidence.timing.repairTurns.length, 2);
      assert.equal(evidence.timing.grantTurns.length, 2);
      assert.deepEqual(targetChanges.map(row => [row.status, row.revision]), [["succeeded", 0], ["succeeded", 1]],
        "measure the passive runner result and the committed revision in both cases");
      assert.ok(releasedAt < targetChanges[0].at && targetChanges[0].at < terminalWrite?.at && terminalWrite.at < targetChanges[1].at);
      for (let index = 1; index <= count; index++) {
        assert.deepEqual(changed[index].wake, before[index].wake);
        assert.deepEqual(idle[index].wake, before[index].wake);
        assert.equal(work[index].notifications, 0);
        assert.equal(work[index].redraws, 0);
        assert.equal(work[index].exactOperationQueries, 0);
        assert.equal(work[index].inputStats, 0);
        assert.equal(idleWork[index].notifications, 0);
        assert.equal(idleWork[index].redraws, 0);
        assert.equal(idleWork[index].exactOperationQueries, 0);
        assert.equal(idleWork[index].inputStats, 0);
        assert.equal(changed[index].snapshot.rows.some(row => row.meta.id === id), false);
      }
      assert.equal(evidence.totals.upgradeChecks, 0);
      assert.equal(readFileSync(marker, "utf8"), "started\n");
      if (trial === 0) {
        const [target, foreign] = windows;
        const toolResult = async (action, name, params) => {
          const key = `observation-remount-${action}`;
          prompt(`background fixture ${JSON.stringify({ name, params, key })}`);
          const path = join(target.directory, "remount-tools.jsonl");
          const result = await until(`Navigator ${action} tool result`, () => existsSync(path) &&
            readFileSync(path, "utf8").trim().split("\n").map(JSON.parse).find(row => row.toolCallId === key));
          assert.equal(result.isError, false, JSON.stringify(result));
          return result;
        };
        const rowVisible = (pane, name, state) => pane.split("\n").some(line => line.includes(name) && state.test(line));
        assert.equal(idle[0].mounted, true);
        assert.equal(idle[0].observesMutations, true);
        await until("target task rail hidden after terminal retention expires", () => !rowVisible(screen(), label, /completed|succeeded/), 40000);
        const [hidden] = await readings("hidden", [target]);
        assert.equal(hidden.mounted, false);
        assert.equal(hidden.renderHookActive, false);
        assert.equal(hidden.editorHookActive, true);
        assert.equal(hidden.observesMutations, false);
        prompt("/fixture-observation-hidden-append");
        await until("session appended while the task rail was hidden", () => existsSync(join(target.directory, "hidden-append")));
        const [appended, foreignBefore] = await readings("hidden-append");
        assert.equal(appended.mounted, false);
        assert.equal(appended.observesMutations, false);
        assert.equal(appended.redraws, hidden.redraws);

        const remountLabel = "eligible-remount-task";
        const remountedTool = await toolResult("spawn", "bg_task_spawn", { name: remountLabel, shell: false, callback: false,
          timeout_seconds: 25, argv: [process.execPath, "-e", "setTimeout(() => console.log('remount finished'), 12_000)"] });
        const remountId = remountedTool.details.id;
        assert.ok(remountId);
        const pane = await until("first eligible result remounted target Navigator", () => {
          const value = screen();
          return rowVisible(value, remountLabel, /running/) && value;
        });
        const [remounted, foreignAfter] = await readings("remounted");
        const foreignPane = screen(foreign);
        assert.equal(remounted.snapshot.rows.find(row => row.meta.id === remountId)?.meta.status, "running");
        assert.equal(remounted.mounted, true);
        assert.equal(remounted.renderHookActive, true);
        assert.equal(remounted.observesMutations, true);
        assert.equal(remounted.renderMounts, hidden.renderMounts + 1);
        assert.equal(foreignAfter.snapshot.rows.some(row => row.meta.id === remountId), false);
        assert.ok(!foreignPane.includes(remountLabel));
        assert.deepEqual(foreignAfter.wake, foreignBefore.wake);
        assert.equal(foreignAfter.redraws, foreignBefore.redraws);
        assert.equal(foreignAfter.notifications, foreignBefore.notifications);
        writeFileSync(join(target.directory, "remounted-screen.log"), pane);
        writeFileSync(join(foreign.directory, "remounted-screen.log"), foreignPane);
        evidence.remount = { hidden: { mounted: hidden.mounted, observesMutations: hidden.observesMutations },
          hiddenAppendRedraws: appended.redraws - hidden.redraws, remountId, renderMounts: remounted.renderMounts - hidden.renderMounts,
          foreignNotifications: foreignAfter.notifications - foreignBefore.notifications, foreignRedraws: foreignAfter.redraws - foreignBefore.redraws };
        saveReport();
        await toolResult("stop", "bg_task_stop", { id: remountId });
      }
      if (baseline) {
        const growth = ["grant-page", "subagent-page", "owner-read", "shared-process-probe", "process-launch", "sharedLaunches", "exactOperationQueries", "inputStats"]
          .filter(key => evidence.totals[key] > baseline.totals[key])
          .map(key => ({ key, before: baseline.totals[key], after: evidence.totals[key] }));
        assert.deepEqual(growth, [], "Shared task work increased with unrelated foregrounds");
      } else baseline = evidence;
    } finally {
      writeFileSync(marker + ".start", "");
      writeFileSync(marker + ".release", "");
      try { tmux("kill-server"); } catch { /* Private server may have exited. */ }
    }
  }
}

async function runAcceptance() {
  if (live) return liveAcceptance();
  if (supersede) return supersedeAcceptance();
  if (mode === "live-legacy") return historicalLegacyAcceptance();
  if (mode === "live-handoff-failures") return handoffFailureAcceptance();
  const sdk = installedPiSdk(pi);
  report.sdk = sdk;
  installed(hostedCheck === "policy" ? artifacts.next : artifacts.candidate);
  const config = json(settings);
  config.packages = ["npm:pi-better-harness"];
  config.piBetterHarness = { supervisorMode: { enabled: true, scenarios: ["stall-diagnosis"], revision: "installed-embedded" } };
  writeFileSync(settings, JSON.stringify(config));
  if (windows) {
    // Seed the cleanup ledger and capture the pipe baseline before starting Pi.
    ownedWindowsProcesses([], await windowsProcesses());
    initialWindowsPipes = windowsPipes();
  }
  const coordinatorPath = join(agent, "embedded-shared-background-v1/shared-background.sqlite");
  if (mode === "observation") {
    await runObservationAcceptance(coordinatorPath);
    return;
  }
  if (mode === "observation-budget") {
    await runObservationBudget(coordinatorPath);
    return;
  }
  if (hostedCheck === "policy") {
    checkpoint("policy-state-bootstrap");
    // Let the installed Auto runtime create and validate its own ordinary-user
    // state. The refusal checks need a healthy, closed database in B's layout.
    const seed = foreground("embedded-policy-seed");
    const ready = await doctor(seed, artifacts.next);
    generationRoot(ready, artifacts.next["pi-better-harness"]);
    await close(seed);
    assert.ok(existsSync(coordinatorPath), "Installed B did not create its coordinator database");
    const state = new DatabaseSync(coordinatorPath, { readOnly: true });
    try { assert.equal(state.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()?.value, "4"); }
    finally { state.close(); }
    for (const path of [agent, dirname(coordinatorPath)]) assert.equal(existsSync(join(path, "server-registration-v1.json")), false);
    stages.mark("policy-state-ready");
    await checkPolicy(config, coordinatorPath);
    stages.mark("policy-checked");
    return;
  }
  const a = foreground("embedded-A");
  const initial = await a.rpc("get_state");
  report.a = { pid: a.child.pid, startupMs: performance.now() - a.start, session: initial.sessionFile };
  setStage("launch-A");
  const marker = join(root, "embedded-A.executions");
  const original = !windows || scenario === "full" || scenario === "active-update" ? await launch(a, marker, true) : undefined;
  if (original) {
    assert.equal(original.isError, false, JSON.stringify(original));
    assert.equal(original.result.details.executionMode, "embedded", JSON.stringify(original));
    assert.ok(original.result.details.id);
  }
  const id = original?.result.details.id;
  report.a.task = id;
  report.a.doctor = await doctor(a, artifacts.candidate);
  const generationA = windows ? generationRoot(report.a.doctor, artifacts.candidate["pi-better-harness"])
    : retainedGeneration(report.a.doctor, artifacts.candidate);
  const workerEntry = generation => join(generation, "node_modules/pi-better-server/src/runtime/domain/subagents/managed-worker.mjs");
  const readStart = windows ? (await import(pathToFileURL(join(dirname(workerEntry(generationA)), "shared-windows-native.mjs")).href)).windowsProcessStart : undefined;
  failureReadStart = readStart;
  if (windows) identitySubjects.get("embedded-A").generation = generationA;
  if (original) await until("A command did not start", () => existsSync(marker));
  report.activeRpcMs = await sampleActiveRpc(scenario, a.rpc);
  const session = (await a.rpc("get_state")).sessionFile;
  assert.ok(session);
  setStage("ordinary-subagent-admission");
  const prompt = "Ordinary installed worker held across the update";
  const gateKey = createHash("sha256").update(prompt).digest("hex");
  const answer = "BEGIN ORDINARY ANSWER\n" + Array.from({ length: 25 }, (_, index) => `Line ${index} from the original worker`).join("\n") + "\nEND ORDINARY ANSWER";
  // The installed campaign's watchdog bounds this handshake across update and B's
  // startup. Closing the fixture server also releases the held connection.
  writeFileSync(join(root, `control-${gateKey}.json`), JSON.stringify({ releaseFromFixture: true, answer }));
  const ordinaryParams = { ...workerParams, prompt, ...(scenario === "cancellation" && { callback: false }) };
  const firstLaunch = await a.tool("subagent_spawn", ordinaryParams, "fixture-cross-generation");
  assert.equal(firstLaunch.isError, false, JSON.stringify(firstLaunch));
  assert.equal(firstLaunch.result.details.executionMode, "embedded", JSON.stringify(firstLaunch));
  const { runId: subagentId, sessionId: conversation } = firstLaunch.result.details;
  assert.ok(subagentId && conversation, JSON.stringify(firstLaunch));
  if (windows) failureWorker = { id: subagentId, coordinatorPath, generation: generationA, parentPid: a.child.pid, workerEntry: workerEntry(generationA) };
  const inspection = new DatabaseSync(coordinatorPath, { readOnly: true });
  const attempt = id => JSON.parse(inspection.prepare("SELECT data FROM shared_subagent_attempts_v1 WHERE id=?").get(id).data);
  const verifiedWorker = id => {
    const worker = attempt(id);
    report.workerAdmission = { pid: worker.writerPid ?? worker.pid, state: worker.state, bootstrapped: worker.bootstrapped ?? false,
      sdkMain: worker.sdkMain, start: worker.sharedWriterStart };
    assert.equal(worker.bootstrapped, true, `Worker ${id} did not complete admission`);
    assert.equal(sdkPathIdentity(worker.sdkMain), sdkPathIdentity(sdk.workerEntry), `Worker ${id} must use the foreground SDK`);
    return worker;
  };
  const notification = id => inspection.prepare("SELECT claimed,entry FROM shared_subagent_notifications_v1 WHERE id=?").get(id);
  let b, generationB, SessionManager;
  try {
  try {
    await until("Ordinary worker did not reach the offline model", () => offline.gate(prompt)?.state === "waiting", windows ? 45000 : undefined, true);
  } catch (error) {
    report.originalModelGate = { observation: offline.gate(prompt) ?? { state: "missing" }, emissions: modelRequests.filter(request => request === prompt).length };
    try {
      const worker = attempt(subagentId);
      const pid = worker.writerPid ?? worker.pid;
      report.workerAdmission = { pid, state: worker.state, bootstrapped: worker.bootstrapped ?? false, sdkMain: worker.sdkMain,
        start: worker.sharedWriterStart, outcome: inspection.prepare("SELECT outcome FROM shared_subagent_attempts_v1 WHERE id=?").get(subagentId)?.outcome };
      if (windows) identitySubjects.set(`writer-${pid}`, { role: "writer", pid, generation: generationA,
        parentPid: a.child.pid, workerEntry: workerEntry(generationA), recordedStart: worker.sharedWriterStart });
    } catch { /* The gate deadline remains the first failure. */ }
    throw error;
  }
  const requestedAt = modelRequestTimes.get(prompt);
  report.originalModelGate = { requestedAtMs: requestedAt };
  await until("Original Subagent did not complete admission", () => attempt(subagentId).bootstrapped, undefined, true);
  const originalWorker = verifiedWorker(subagentId);
  if (!windows) posixWorkers.add(originalWorker.writerPid);
  const heldOriginal = () => {
    const row = inspection.prepare("SELECT outcome FROM shared_subagent_attempts_v1 WHERE id=?").get(subagentId);
    report.originalModelGate.observation = { ...offline.gate(prompt), outcome: row?.outcome, emissions: modelRequests.filter(request => request === prompt).length };
    assert.equal(row?.outcome, null, "The original worker must still be live");
    assert.equal(report.originalModelGate.observation.emissions, 1, "The original worker must emit exactly once");
    assert.equal(offline.gate(prompt)?.state, "waiting");
  };
  const identities = (inventory, b, generationB) => requireIdentities([
    { role: "A", pid: a.child.pid, generation: generationA, parentPid: process.pid },
    ...(b ? [{ role: "B", pid: b.child.pid, generation: generationB, parentPid: process.pid }] : []),
    { role: "writer", pid: originalWorker.writerPid, generation: generationA, parentPid: a.child.pid, workerEntry: workerEntry(generationA) },
  ], inventory, readStart, report.originalModelGate.observation, originalWorker);
  if (windows) {
    heldOriginal();
    const active = windowsInventory([a.child.pid, originalWorker.writerPid], await windowsProcesses());
    report.windowsReady = inventoryEvidence(active);
    identities(active);
    assert.deepEqual(active.pipes, initialWindowsPipes);
    assert.deepEqual(active.tcp, []);
  }
  heldOriginal();
  stages?.mark("worker-ready");
  if (stages && !stages.needs("b-ready")) return;
  const sdkLoadStart = performance.now();
  // Pi 1.x ships the SessionManager implementation alongside the public SDK.
  const sessionManager = windows && join(dirname(sdk.sdkEntry), "core", "session-manager.js");
  ({ SessionManager } = await import(pathToFileURL(sessionManager && existsSync(sessionManager) ? sessionManager : sdk.sdkEntry).href));
  if (windows) windowsTiming.sessionManagerMs = Math.round(performance.now() - sdkLoadStart);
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
  setStage("update-with-active-A");
  // Keep this coexistence campaign's original shape. The live campaign exercises
  // migration with both foregrounds already participating in handoff.
  await fixtureHandoff(a, "legacy");
  if (!windows) {
    const beforeUpdate = await a.tool("bg_task_status", { id });
    assert.equal(beforeUpdate.isError, false, JSON.stringify(beforeUpdate));
    assert.match(beforeUpdate.result.content[0].text, /running/);
    heldOriginal();
    assert.equal(notification(subagentId), undefined);
    report.beforeUpdate = { generation: generationA, background: id, subagent: subagentId, writerPid: originalWorker.writerPid };
    saveReport();
  }
  const updateBudget = stages?.remaining(60000) ?? 25000;
  writeFileSync(join(root, "latest"), artifacts.next["pi-better-harness"]);
  const updateStarted = performance.now();
  const update = startPi(["update", "--extensions", "--no-approve"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const updateExit = opened(update);
  for (const stream of [update.stdout, update.stderr]) stream.on("data", bytes => appendFileSync(join(root, "embedded-update.log"), bytes));
  const timer = setTimeout(() => update.kill("SIGKILL"), updateBudget);
  try { assert.deepEqual(await updateExit, { code: 0, signal: null }); }
  finally {
    clearTimeout(timer);
    if (windows) windowsTiming.updateMs = Math.round(performance.now() - updateStarted);
  }
  report.originalModelGate.updateElapsedMs = performance.now() - requestedAt;
  installed(artifacts.next);
  setStage("observe-and-stop-from-B");
  b = foreground("embedded-B", session);
  report.b = { pid: b.child.pid };
  try {
    await b.rpc("get_state");
    report.b.startupMs = performance.now() - b.start;
    report.originalModelGate.bReadyElapsedMs = performance.now() - requestedAt;
    report.b.doctor = await doctor(b, artifacts.next, original ? a.child.pid : undefined);
    generationB = windows ? generationRoot(report.b.doctor, artifacts.next["pi-better-harness"])
      : retainedGeneration(report.b.doctor, artifacts.next);
    if (windows) identitySubjects.get("embedded-B").generation = generationB;
  } catch (error) {
    if (windows) report.b.startupObservedMs = performance.now() - b.start;
    throw error;
  }
  assert.notEqual(generationA, generationB);
  if (windows) {
    stages.mark("b-ready");
    generationRoot(report.a.doctor, artifacts.candidate["pi-better-harness"]);
    const active = windowsInventory([a.child.pid, b.child.pid, originalWorker.writerPid], await windowsProcesses());
    report.windowsActive = { generationA, generationB, ...inventoryEvidence(active) };
    report.originalModelGate.observation = { ...offline.gate(prompt), emissions: modelRequests.filter(request => request === prompt).length,
      outcome: inspection.prepare("SELECT outcome FROM shared_subagent_attempts_v1 WHERE id=?").get(subagentId)?.outcome };
    identities(active, b, generationB);
    assert.deepEqual(active.pipes, initialWindowsPipes);
    assert.deepEqual(active.tcp, []);
    assert.equal(active.owned.some(proc => /(?:daemon-entry|guardian-entry|private-runtime)/i.test(proc.CommandLine ?? "")), false);
  } else {
    assert.equal(retainedGeneration(report.a.doctor, artifacts.candidate), generationA);
    report.retention = { a: generationA, b: generationB, reclaimed: [] };
  }
  assert.notEqual(artifacts.serverIdentities[artifacts.candidate["pi-better-server"]], artifacts.serverIdentities[artifacts.next["pi-better-server"]]);
  assert.equal(await doctor(a, artifacts.candidate), report.a.doctor);
  setStage("ordinary-subagent-cross-generation");
    const liveResult = await b.tool("subagent_result", { id: subagentId });
    assert.equal(liveResult.isError, false, JSON.stringify(liveResult));
    assert.match(liveResult.result.content[0].text, /running/);
    heldOriginal();
    if (original && windows) {
      const work = await b.tool("bg_task_status", { id, verbose: true });
      assert.equal(work.isError, false);
      assert.match(work.result.content[0].text, /running/);
      assert.equal(readFileSync(marker, "utf8"), "started\n");
    }
    stages?.mark("live-owner");
    if (stages && !stages.needs("ownership-checked")) return;
    const ownedList = await b.tool("subagent_list", {});
    assert.ok(ownedList.result.content[0].text.includes(subagentId));
    const liveOutput = await b.tool("subagent_output", { id: subagentId, mode: "raw" });
    assert.equal(liveOutput.isError, false, JSON.stringify(liveOutput));
    const replay = await b.tool("subagent_spawn", ordinaryParams, "fixture-cross-generation");
    assert.equal(replay.result.details.runId, subagentId, JSON.stringify(replay));
    assert.equal(attempt(subagentId).writerPid, originalWorker.writerPid);
    if (windows && scenario === "full") {
      const marker = join(root, "embedded-B.executions");
      const own = await launch(b, marker, false);
      assert.equal(own.result.details?.executionMode, "embedded", JSON.stringify(own));
      await until("B Background payload did not run", () => existsSync(marker));
      await until("B Background terminal result did not arrive", async () =>
        /succeeded/i.test((await b.tool("bg_task_status", { id: own.result.details.id, verbose: true })).result.content[0].text));
      assert.equal(readFileSync(marker, "utf8"), "started\n");
      report.b.backgroundTask = own.result.details.id;
    }
    const sibling = foreground("embedded-subagent-sibling", siblingFile);
    for (const [name, params] of [["subagent_result", { id: subagentId, all: true }], ["subagent_stop", { id: subagentId }],
      ["subagent_spawn", { session_id: conversation, prompt: "unauthorized shared continuation" }]]) {
      const denied = await sibling.tool(name, params);
      assert.equal(denied.isError, true, JSON.stringify(denied));
      assert.match(denied.result.content[0].text, /exact Subagent owner/);
    }
    const siblingList = await sibling.tool("subagent_list", { all: true });
    assert.match(siblingList.result.content[0].text, /No subagent runs match filters/);
    stages?.mark("ownership-checked");
    if (scenario === "ownership") return;
    const cancelWorker = async (id, stopPrompt) => {
      const worker = verifiedWorker(id);
      const pid = worker.writerPid;
      requireIdentities([{ role: "writer", pid, generation: generationA, parentPid: a.child.pid, workerEntry: workerEntry(generationA) }],
        ownedWindowsProcesses([pid], await windowsProcesses()), readStart, offline.gate(stopPrompt), worker);
      stages.assertLiveOwner(offline.gate(stopPrompt));
      const stopped = await b.tool("subagent_stop", { id });
      assert.equal(stopped.result.details?.status, "requested");
      await until("Cross-generation Subagent stop was not committed", () => {
        const row = inspection.prepare("SELECT outcome, stop FROM shared_subagent_attempts_v1 WHERE id=?").get(id);
        return row?.outcome === "killed" && row.stop === "acting";
      });
      const replay = await b.tool("subagent_stop", { id });
      assert.deepEqual(replay.result.details, { status: "terminal", outcome: "killed" });
      assert.equal(modelRequests.filter(prompt => prompt === stopPrompt).length, 1);
      assert.equal(notification(id), undefined);
      await until("Cancelled worker did not close its model connection", () => offline.gate(stopPrompt)?.state === "closed");
      report.windowsSubagentStop = { id, pid, generation: generationA, initial: stopped.result.details, replay: replay.result.details };
      stages.mark("cancelled");
    };
    if (scenario === "cancellation") { await cancelWorker(subagentId, prompt); return; }
    if (!windows) {
      report.stage = "ordinary-subagent-list-pagination";
      const newer = seedNewerSubagents(coordinatorPath, cwd, subagentId);
      const pageProof = await listNewerSubagents(b, subagentId, newer);
      const foreignCursor = await sibling.tool("subagent_list", { all: true, cursor: pageProof.firstCursor });
      assert.equal(foreignCursor.isError, true, JSON.stringify(foreignCursor));
      assert.match(foreignCursor.result.content[0].text, /Invalid or stale Subagent list cursor/);
      assert.match((await sibling.tool("subagent_list", { all: true })).result.content[0].text, /No subagent runs match filters/);
      report.ordinaryListPagination = { authorizedRows: pageProof.count, pages: pageProof.pages, runningFilter: subagentId, siblingCursorRefused: true };
    }
    report.stage = "ordinary-subagent-cross-generation";
    await a.rpc("new_session");
    heldOriginal();
    stages?.assertLiveOwner(offline.gate(prompt));
    const deliveryStartedAt = Date.now();
    offline.release(prompt);
    report.originalModelGate.releasedElapsedMs = performance.now() - requestedAt;
    const receipt = await until("Ordinary owner completion was not persisted and receipted", () => notification(subagentId)?.entry);
    const receiptObservedAt = Date.now();
    posixWorkers.delete(originalWorker.writerPid);
    const transcriptCallbacks = () => readFileSync(session, "utf8").trimEnd().split("\n").map(JSON.parse).filter(entry =>
      entry.customType === "background-completion-batch" && entry.details?.completionEventIds?.includes(`shared-subagent:${subagentId}`));
    const completedCallbacks = transcriptCallbacks();
    assert.deepEqual(completedCallbacks.map(entry => entry.id), [receipt]);
    const transcriptAt = Date.parse(completedCallbacks[0].timestamp);
    report.ordinaryDeliveryTiming = { releaseToTranscriptMs: Number.isFinite(transcriptAt) ? transcriptAt - deliveryStartedAt : null,
      releaseToReceiptObservedMs: receiptObservedAt - deliveryStartedAt,
      transcriptToReceiptObservedMs: Number.isFinite(transcriptAt) ? receiptObservedAt - transcriptAt : null };
    const completed = await b.tool("subagent_result", { id: subagentId, max_bytes: 8192 });
    assert.equal(completed.isError, false, JSON.stringify(completed));
    assert.ok(completed.result.content[0].text.includes(answer), JSON.stringify(completed));
    const raw = await b.tool("subagent_output", { id: subagentId, mode: "raw", tail: true, max_bytes: 16384 });
    assert.equal(raw.isError, false, JSON.stringify(raw));
    assert.ok(raw.result.content[0].text.includes(JSON.stringify(answer).slice(1, -1)), JSON.stringify(raw));
    if (windows && scenario === "full") {
      stages.mark("result-delivered");
      const stopPrompt = "Subagent cancelled by the other Windows generation";
      const key = createHash("sha256").update(stopPrompt).digest("hex");
      writeFileSync(join(root, `control-${key}.json`), JSON.stringify({ releaseFromFixture: true }));
      await a.rpc("switch_session", { sessionPath: session });
      const live = await a.tool("subagent_spawn", { ...workerParams, prompt: stopPrompt, callback: false });
      assert.equal(live.result.details?.executionMode, "embedded", JSON.stringify(live));
      const id = live.result.details.runId;
      await until("A's post-update worker did not reach the model", () => offline.gate(stopPrompt)?.state === "waiting", undefined, true);
      await b.rpc("new_session");
      await b.rpc("switch_session", { sessionPath: session });
      await cancelWorker(id, stopPrompt);
      await a.rpc("new_session");
    }
    const followup = "Ordinary installed conversation continuation";
    const followupGate = createHash("sha256").update(followup).digest("hex");
    if (windows) writeFileSync(join(root, `control-${followupGate}.json`), JSON.stringify({ releaseFromFixture: true }));
    const continuationParams = { session_id: conversation, prompt: followup, callback: false };
    const continued = await b.tool("subagent_spawn", continuationParams, "fixture-continuation");
    assert.equal(continued.isError, false, JSON.stringify(continued));
    assert.equal(continued.result.details.sessionId, conversation, JSON.stringify(continued));
    assert.notEqual(continued.result.details.runId, subagentId);
    const continuedId = continued.result.details.runId;
    if (windows) {
      await until("Continued worker did not reach the offline model", () => offline.gate(followup)?.state === "waiting", undefined, true);
      const worker = verifiedWorker(continuedId);
      const { writerPid: pid } = worker;
      requireIdentities([{ role: "continuation-writer", pid, generation: generationB, parentPid: b.child.pid, workerEntry: workerEntry(generationB) }],
        ownedWindowsProcesses([pid], await windowsProcesses()), readStart, offline.gate(followup), worker);
      report.windowsContinuation = { runId: continuedId, pid, generation: generationB, sdkMain: worker.sdkMain };
      stages.assertLiveOwner(offline.gate(followup));
      offline.release(followup);
    }
    await until("Continued worker did not settle", () => inspection.prepare("SELECT outcome FROM shared_subagent_attempts_v1 WHERE id=?").get(continuedId)?.outcome === "completed", undefined, true);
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
    if (scenario === "result-delivery") { stages.mark("result-delivered"); return; }
    saveReport();
    traceProgress = ordinaryOnly;
    progress("subagent-proof-saved", {}, true);
    checkpoint("resume-original-owner");
    await a.rpc("switch_session", { sessionPath: session });
  } finally { inspection.close(); }
  checkpoint("observe-original-background");
  const observed = await b.tool("bg_task_status", { id, verbose: true });
  assert.equal(observed.isError, false, JSON.stringify(observed));
  assert.match(observed.result.content[0].text, /running/);
  checkpoint("stop-original-background");
  const operationId = original.result.details.operationId;
  if (windows) assert.ok(operationId, "Original Background operation ID is missing");
  const stopParams = windows ? { id, request_id: `fixture-stop:${operationId}` } : { id };
  const stopped = await b.tool("bg_task_stop", stopParams);
  const cancellationKey = windows && assertEmbeddedCancellationReply(stopped, stopParams, operationId);
  if (!windows) {
    assert.equal(stopped.isError, false, JSON.stringify(stopped));
    assert.match(stopped.result.content[0].text, /stop|cancel/i);
  }
  assert.equal(readFileSync(marker, "utf8"), "started\n");
  report.b.stopped = id;
  const entries = file => readFileSync(file, "utf8").trimEnd().split("\n").map(JSON.parse);
  const callbackId = `background-terminal:${operationId}`;
  const callbacks = () => entries(session).filter(entry =>
    entry.customType === "background-completion-batch" && entry.details?.completionEventIds?.includes(callbackId));
  if (windows) {
    checkpoint("verify-background-cancellation");
    const repeated = await b.tool("bg_task_stop", stopParams);
    assert.equal(assertEmbeddedCancellationReply(repeated, stopParams, operationId), cancellationKey);
    const terminal = await b.tool("bg_task_status", { id, verbose: true });
    assert.equal(terminal.isError, false, "Background terminal status tool failed");
    const task = JSON.parse(terminal.result.content[0].text);
    assert.equal(task.id, id, "Terminal status must identify the original Background task");
    assert.equal(task.operationId, operationId, "Terminal status must identify the original Background operation");
    assert.equal(task.status, "cancelled");
    assert.equal(task.terminal, true);
    const receipts = new DatabaseSync(coordinatorPath, { readOnly: true });
    try { assertEmbeddedCancellationReceipt(receipts, operationId, cancellationKey); }
    finally { receipts.close(); }
    const cancellationCallbacks = await until("Background cancellation callback did not reach the owner", () => {
      const matches = callbacks();
      return matches.length && matches;
    });
    assert.equal(cancellationCallbacks.length, 1, "Expected one callback for the original Background operation");
    for (let round = 0; round < 8; round++) {
    const suffix = round ? `-${round}` : '';
    const last = round ? foreground(`repeat-last${suffix}`, session) : b;
    if (round) await last.runtimeSettled();
    checkpoint("launch-final-owned-work");
    const pendingMarker = join(root, "final-background.executions" + suffix);
    const pending = await launch(last, pendingMarker, true);
    assert.equal(pending.result.details?.executionMode, "embedded", JSON.stringify(pending));
    await until("Final Background payload did not run", () => existsSync(pendingMarker));
    const workerPrompt = "Windows final foreground owns this worker" + suffix;
    const key = createHash("sha256").update(workerPrompt).digest("hex");
    writeFileSync(join(root, `control-${key}.json`), JSON.stringify({ releaseFromFixture: true }));
    const finalWorker = await last.tool("subagent_spawn", { ...workerParams, prompt: workerPrompt, callback: false });
    assert.equal(finalWorker.isError, false, JSON.stringify(finalWorker));
    await until("Final owned worker did not reach the model", () => offline.gate(workerPrompt)?.state === "waiting", undefined, true);
    const db = new DatabaseSync(coordinatorPath, { readOnly: true });
    let pid;
    try { pid = JSON.parse(db.prepare("SELECT data FROM shared_subagent_attempts_v1 WHERE id=?").get(finalWorker.result.details.runId).data).writerPid; }
    finally { db.close(); }
    checkpoint("close-last-foregrounds");
    // Both workloads are held. Capture both descendant trees before ending A.
    if (round) await close(last);
    else await close(a, b);
    await until("Shared Windows worker survived its last foreground", () => {
      try { process.kill(pid, 0); return false; } catch (error) { if (error.code === "ESRCH") return true; throw error; }
    });
    const afterExit = windowsInventory([], await windowsProcesses());
    assert.ok(afterExit.owned.some(proc => proc.CommandLine?.includes(generationB)), JSON.stringify(afterExit));
    assert.deepEqual(afterExit.pipes, initialWindowsPipes);
    assert.deepEqual(afterExit.tcp, []);
    checkpoint("release-detached-background");
    const releasedAt = performance.now();
    writeFileSync(pendingMarker + ".release", "");
    await until("Detached Background runner did not release its generation", () => afterExit.owned.every(proc => {
      try { process.kill(proc.ProcessId, 0); return false; } catch (error) { if (error.code === "ESRCH") return true; throw error; }
    }), 25000);
    const pidCheckMs = Math.round(performance.now() - releasedAt);
    const ended = windowsInventory([], await windowsProcesses());
    // Retain the original verdict, even if an additional observation is clean.
    const trace = (phase, rows) => {
      const elapsed = Math.round(performance.now() - releasedAt);
      const emit = (kind, identity, state, match) => {
        if (protectedPipe) writeSync(1, ['PI_EMBEDDED_RELEASE', phase, pidCheckMs, elapsed, kind, identity, state, match].join('\t') + '\n');
      };
      if (!rows.length) emit('none', 'none', 'none', 'none');
      for (const proc of rows.slice(0, 8)) {
        const cmd = (proc.CommandLine ?? '').toLowerCase();
        const prev = afterExit.owned.find(p => p.ProcessId === proc.ProcessId);
        const identity = !prev ? 'new' : !prev.CreationDate || !proc.CreationDate ? 'unknown' :
          prev.CreationDate === proc.CreationDate ? 'same' : 'reused';
        let state = 'not-tested';
        if (phase !== 'before') {
          try { process.kill(proc.ProcessId, 0); state = 'alive'; }
          catch (error) { state = error.code === 'ESRCH' ? 'gone' : 'unknown'; }
        }
        const kind = cmd.includes('--windows-command') ? 'wrapper' : cmd.includes('final-background.executions') ? 'payload' :
          cmd.includes('runner.mjs') ? 'runner' : cmd.includes('npm-cli') ? 'npm' : cmd.includes('esbuild') ? 'esbuild' :
          cmd.includes('powershell') ? 'powershell' : cmd.includes('subagent') ? 'subagent' : cmd.includes('node.exe') ? 'node' : 'other';
        const match = cmd.includes(root.toLowerCase() + '\\') ? 'root' : cmd.includes(root.toLowerCase()) ? 'substring' : 'descendant';
        emit(kind, identity, state, match);
      }
    };
    if (!round || ended.owned.length) trace('before', afterExit.owned);
    trace('first', ended.owned);
    if (ended.owned.length) {
      for (const ms of [0, 100, 500, 1500]) {
        if (ms) await delay(ms);
        const sample = ownedWindowsProcesses([], await windowsProcesses());
        trace('repeat', sample.owned);
        if (!sample.owned.length) break;
      }
    }
    assert.deepEqual(ended.pipes, initialWindowsPipes);
    assert.deepEqual(ended.tcp, []);
    assert.deepEqual(ended.owned, []);
    for (const path of [join(agent, "server-registration-v1.json"), join(dirname(coordinatorPath), "server-registration-v1.json")]) assert.equal(existsSync(path), false);
    checkpoint("reclaim-released-generations");
    const resumed = foreground("embedded-reclaim" + suffix, session);
    const current = await doctor(resumed, artifacts.next);
    assert.equal(existsSync(generationA), false);
    assert.equal(generationRoot(current, artifacts.next["pi-better-harness"]), generationB);
    // Doctor can respond during the automatic completion turn. Wait for that
    // turn's post-run hooks to settle before prompting for the recovered result.
    const completionId = `background-terminal:${pending.result.details.operationId}`;
    const completionTurn = await resumed.find(event => event.type === "agent_end" && event.messages.some(message =>
      message.customType === "background-completion-batch" && message.details?.completionEventIds?.includes(completionId)));
    await resumed.find(event => event.type === "agent_settled", resumed.events.indexOf(completionTurn) + 1);
    const recovered = await resumed.tool("bg_task_status", { id: pending.result.details.id, verbose: true });
    assert.match(recovered.result.content[0].text, /succeeded/i);
    assert.equal(readFileSync(pendingMarker, "utf8"), "started\n");
    await close(resumed);
    report.windowsExit = { guardedWorkerPid: pid, ownedWorkerExited: true, releasedGenerationsReclaimed: true,
      backgroundCallback: cancellationCallbacks[0].id, repeatedStop: repeated.result.content[0].text,
      survivingBackgroundTask: pending.result.details.id, afterExit: inventoryEvidence(afterExit), afterCleanup: inventoryEvidence(ended) };
    }
  } else if (ordinaryOnly) {
    checkpoint("close-last-foregrounds");
    await until("No native Background completion", () => callbacks().length);
    await close(b);
    await close(a);
    assert.equal(callbacks().length, 1);
    report.backgroundCompletion = callbacks()[0].id;
  } else {
    async function waitForBackgroundCompletion(label, operationId) {
      assert.ok(operationId, `${label}: missing Background operation ID`);
      const eventId = `background-terminal:${operationId}`;
      const recipient = await until(`${label}: Background completion turn did not settle for ${operationId}`, () => [a, b].find(host => {
        const turn = host.events.findLastIndex(event => event.type === "agent_end" && event.messages.some(message =>
          message.customType === "background-completion-batch" && message.details?.completionEventIds?.includes(eventId)));
        return turn !== -1 && host.events.slice(turn + 1).some(event => event.type === "agent_settled");
      }));
      // The frontend sends its coordinator receipt asynchronously. A settled Pi
      // turn alone can still leave a write pending for this operation.
      const db = new DatabaseSync(coordinatorPath, { readOnly: true });
      try {
        const receipt = db.prepare("SELECT json_extract(value, '$.state') AS state FROM coordinator_state WHERE key=?");
        await until(`${label}: Background callback receipt did not commit for ${operationId}`, () =>
          receipt.get(`shared-background-callback-v1:${operationId}`)?.state === "delivered");
      } finally { db.close(); }
      return { operationId, recipientPid: recipient.child.pid };
    }
    report.stage = "contention";
    const lock = new DatabaseSync(coordinatorPath);
    const blockedMarker = join(root, "blocked-task.executions");
    try {
      await until("Fixture could not acquire the coordinator write lock", () => {
        try { lock.exec("BEGIN IMMEDIATE"); return true; }
        catch (error) {
          if (error.code !== "ERR_SQLITE_ERROR" || ![5, 6].includes(error.errcode & 255)) throw error;
          return false;
        }
      });
      const at = performance.now();
      const after = b.events.length;
      const attempt = launch(b, blockedMarker, false);
      await b.find(event => event.type === "tool_execution_start" && event.toolName === "bg_task_spawn", after);
      const inputAt = performance.now();
      await b.rpc("get_state");
      const inputMs = performance.now() - inputAt;
      const refused = await attempt;
      assert.equal(refused.isError, true, JSON.stringify(refused));
      assert.match(refused.result.content[0].text, /Another process is writing to the operation coordinator store/);
      assert.equal(existsSync(blockedMarker), false);
      report.contention = { launchMs: performance.now() - at, inputMs, requestRefused: true, started: false };
    } finally { lock.close(); }
    await until("No native Background completion", () => callbacks().length);
    assert.equal(callbacks().length, 1);
    assert.equal(entries(session).filter(entry => entry.details?.completionEventIds?.includes(`shared-subagent:${subagentId}`)).length, 1);
    report.backgroundCompletion = callbacks()[0].id;
    report.stage = "session-lifecycle";
    await waitForBackgroundCompletion("cancelled original", original.result.details.operationId);
    const currentLifecycle = () => entries(lifecyclePath).filter(entry => entry.pid === b.child.pid);
    const beforeReload = currentLifecycle().at(-1);
    const afterEvent = b.events.length;
    await b.rpc("prompt", { message: "/fixture-reload" });
    const reinitialized = await until("Pi reload did not reinitialize the extension", () => currentLifecycle().find(event => event.phase === "start" && event.reason === "reload"));
    assert.notEqual(reinitialized.instance, beforeReload.instance);
    assert.equal(reinitialized.sessionId, beforeReload.sessionId);
    assert.ok(currentLifecycle().some(event => event.phase === "shutdown" && event.reason === "reload" && event.instance === beforeReload.instance));
    assert.equal(b.events.slice(afterEvent).some(event => event.type === "agent_start"), false);
    report.reload = { before: beforeReload, after: reinitialized };
    assert.equal(await doctor(b, artifacts.next), report.b.doctor);
    assert.equal((await b.rpc("get_state")).sessionFile, session);
    const fork = await b.rpc("clone");
    assert.equal(fork.cancelled, false);
    assert.notEqual((await b.rpc("get_state")).sessionFile, session);
    const foreignStop = await b.tool("bg_task_stop", { id });
    assert.match(foreignStop.result.content[0].text, /not_accepted: task belongs to another (execution owner|branch)/);
    assert.equal((await b.rpc("new_session")).cancelled, false);
    assert.equal((await b.rpc("switch_session", { sessionPath: session })).cancelled, false);
    assert.equal(await doctor(b, artifacts.next), report.b.doctor);
    assert.equal(callbacks().length, 1);
    report.lifecycle = ["reload", "fork", "new", "resume"];
    report.stage = "independent-work";
    report.independentWork = {};
    for (const [host, label] of [[a, "retained-A"], [b, "new-B"]]) {
      const next = await launch(host, join(root, `${label}.executions`), false);
      assert.equal(next.isError, false, JSON.stringify(next));
      assert.equal(next.result.details.executionMode, "embedded");
      report.independentWork[label] = await waitForBackgroundCompletion(label, next.result.details.operationId);
    }
    assert.equal(existsSync(join(agent, "server-registration-v1.json")), false);
    report.stage = "last-foreground-exit";
    const gate = join(root, "release-last-foreground-task"), effect = join(root, "last-foreground-task-result");
    const pending = await a.tool("bg_task_spawn", { shell: false, callback: false, timeout_seconds: 20,
      argv: [process.execPath, "-e", "const fs=require('node:fs');const t=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(t);fs.appendFileSync(process.argv[2],'finished');}},25);", gate, effect] });
    assert.equal(pending.isError, false, JSON.stringify(pending));
    const { id: running, operationId } = pending.result.details;
    await close(b);
    await close(a);
    writeFileSync(gate, "release");
    await until("Detached runner did not finish its already-admitted command", () => existsSync(effect));
    assert.equal(readFileSync(effect, "utf8"), "finished");
    const resultPath = join(dirname(coordinatorPath), "supervisor", "tasks", running, "result.json");
    await until("Detached runner did not persist its terminal record", () => existsSync(resultPath));
    const recovered = foreground("embedded-recover", session);
    const status = await recovered.tool("bg_task_status", { id: running, verbose: true });
    assert.equal(status.isError, false, JSON.stringify(status));
    assert.match(status.result.content[0].text, /succeeded/);
    const results = new DatabaseSync(coordinatorPath, { readOnly: true });
    try {
      const terminal = results.prepare("SELECT terminal_revision, terminal_outcome FROM operations WHERE operation_id=? AND task_id=?").get(operationId, running);
      assert.equal(terminal?.terminal_revision, 1);
      assert.equal(terminal?.terminal_outcome, "succeeded");
    } finally { results.close(); }
    await close(recovered);
    assert.equal(readFileSync(effect, "utf8"), "finished", "Recovery must not replay the detached command");
    report.lastForegroundExit = { task: running, detachedRunnerFinished: true, terminalResultObservedOnResume: true };
    report.stage = "supervisor-native-recipient";
    // Produce a confirmed review through the coordinator for a synthetic, inactive session.
    // Delivery, fresh scope verification, and transcript receipt all run in normal installed Pi.
    const sessions = join(dirname(session), "embedded-supervisor-fixture");
    mkdirSync(sessions, { mode: 0o700 });
    const manager = SessionManager.create(cwd, sessions);
    const user = manager.appendMessage({ role: "user", content: "Verify one synthetic Supervisor delivery", timestamp: Date.now() });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fixture ready" }], api: "fake-api", provider: "fake", model: "fake-1", stopReason: "stop", timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    const outcome = manager.appendCustomEntry("pi-better-harness:outcome", { version: 1, outcome: { status: "active", objective: "Verify the native Supervisor recipient", doneWhen: [], boundaries: [] } });
    const scope = { workspace: cwd, sessionId: manager.getSessionId() };
    const observation = { id: "installed-supervisor", at: Date.now(), branch: outcome, trigger: "repeated-read", outcome,
      outcomeRevision: `${outcome}/${user}/`, evidenceRevision: "installed-supervisor-evidence", settingsRevision: "installed-embedded",
      evidence: "Synthetic repeated reads", timing: "Fixture observation", gate: { source: "Rule", result: "review", reason: "Synthetic observation" } };
    manager.appendCustomEntry("pi-better-harness:supervisor-stall-evidence", { id: observation.id, branch: outcome,
      outcomeRevision: observation.outcomeRevision, settingsRevision: observation.settingsRevision });
    const { openStore } = await import("../src/runtime/domain/coordinator/index.mjs");
    const store = openStore({ path: coordinatorPath, sharedBackground: true });
    try {
      const journal = store.supervisorEvents(), reviews = store.supervisorReviews();
      const row = journal.record(scope, observation);
      const draft = journal.diagnose(row, "Draft ready", { originalText: "Inspect the synthetic task result.", verification: "One native Supervisor message" });
      const review = reviews.getById(draft.reviewId);
      const confirmed = reviews.decide({ id: review.id, owner: review.owner }, { action: "confirm", expectedReviewRevision: review.revision,
        expectedEvidenceRevision: review.evidenceRevision, current: { outcomeRevision: outcome, evidenceRevision: observation.evidenceRevision } });
      const recipient = foreground("embedded-recipient", manager.getSessionFile(), { PI_BETTER_HARNESS_ENABLE_SUPERVISOR: "1" });
      await recipient.rpc("get_state");
      const deliveries = () => entries(manager.getSessionFile()).filter(entry => entry.customType === "pi-better-harness:supervisor-delivery" &&
        entry.details?.deliveryId === confirmed.delivery.deliveryId);
      const result = await until("Supervisor recipient did not receipt the confirmed review", () => {
        const state = reviews.getById(review.id).delivery;
        return state.receipt && state;
      });
      assert.equal(result.attempts, 1);
      assert.equal(deliveries().length, 1);
      assert.equal(deliveries()[0].display, true);
      assert.equal(deliveries()[0].id, result.receipt.entryId);
      assert.equal(deliveries()[0].content, confirmed.delivery.approvedText);
      report.supervisor = { pid: recipient.child.pid, delivery: result.deliveryId, entryId: result.receipt.entryId, attempts: result.attempts };
    } finally { store.close(); }
    await close(hosts.at(-1));
  }
  if (hostedCheck === "lifecycle") {
    stages.mark("lifecycle-checked");
    return;
  }
  await checkPolicy(config, coordinatorPath, [generationA, generationB]);
  stages?.mark("full-checks");
}

async function checkPolicy(config, coordinatorPath, releasedGenerations) {
  checkpoint("strict-direct-and-policy");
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
  if (!windows && ordinaryOnly) {
    report.stage = "retained-generation-reclamation";
    assert.ok(existsSync(releasedGenerations.at(-1)), "The current build should be reusable");
    for (const path of releasedGenerations.slice(0, -1)) {
      assert.equal(existsSync(path), false, `Released generation still exists after the next installed Auto startup: ${path}`);
      report.retention.reclaimed.push(path);
    }
  }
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
    checkpoint("windows-state-acl-refusal");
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
  checkpoint("coordination-refusal");
  delete config.piBetterHarness.sandboxPermissions;
  writeFileSync(settings, JSON.stringify(config));
  const unsupported = new DatabaseSync(coordinatorPath);
  try { unsupported.exec("UPDATE schema_meta SET value='99' WHERE key='schema_version'"); }
  finally { unsupported.close(); }
  const digest = () => createHash("sha256").update(readFileSync(coordinatorPath)).digest("hex");
  const before = digest();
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
  assert.equal(digest(), before);
  report.degraded = { refused: refused.result.content[0].text, doctor: refusal, databaseUnchanged: true, subagentsRefused: true, foregroundUsable: true };
  config.piBetterHarness.subagents = { executionMode: "direct" };
  writeFileSync(settings, JSON.stringify(config));
  const isolated = foreground("embedded-degraded-explicit-direct");
  const isolatedPrompt = "Explicit Direct while shared coordination is incompatible";
  const isolatedWorker = await isolated.tool("subagent_spawn", { ...workerParams, prompt: isolatedPrompt, callback: false });
  assert.equal(isolatedWorker.result.details?.executionMode, "direct", JSON.stringify(isolatedWorker));
  await until("Explicit Direct worker did not reach the model during shared refusal", () => modelRequests.includes(isolatedPrompt), undefined, true);
  await close(isolated);
  assert.equal(digest(), before);
  report.degraded.explicitDirect = true;
  saveReport();
  delete config.piBetterHarness.subagents;
  writeFileSync(settings, JSON.stringify(config));
  const restore = new DatabaseSync(coordinatorPath);
  try { restore.exec("UPDATE schema_meta SET value='4' WHERE key='schema_version'"); }
  finally { restore.close(); }
  if (!ordinaryOnly) {
    report.stage = "legacy-exact-resume";
    report.legacy = await legacyResume(config, coordinatorPath);
    report.stage = "navigator-controls";
    report.navigator = await navigator(coordinatorPath);
  }
}

try {
  await runAcceptance();
  stages?.finish();
  checkpoint("done");
} catch (error) {
  process.exitCode = 1;
  if (protectedPipe) writeEmbeddedDiagnostic("driver", report.stage, embeddedFailureKind(error), error);
  const location = String(error.stack ?? "").match(/installed-embedded\.acceptance\.mjs:\d+:\d+/)?.[0];
  report.firstFailure = windows ? { stage: report.stage, code: error.code ?? error.name, location, identity: report.identityFailure } : String(error.stack ?? error);
  saveReport();
  if (windows && identitySubjects.size) {
    if (failureWorker && ![...identitySubjects.values()].some(spec => spec.role === "writer" && spec.parentPid === failureWorker.parentPid)) {
      const { id, coordinatorPath, ...subject } = failureWorker;
      try {
        const db = new DatabaseSync(coordinatorPath, { readOnly: true, timeout: 0 });
        try {
          const worker = JSON.parse(db.prepare("SELECT data FROM shared_subagent_attempts_v1 WHERE id=?").get(id).data);
          subject.pid = worker.writerPid ?? worker.pid;
          subject.recordedStart = worker.sharedWriterStart;
        } finally { db.close(); }
      } catch { /* Leave the writer PID unavailable if admission did not publish it. */ }
      identitySubjects.set("original-writer", { ...subject, role: "writer" });
    }
    let processes;
    try { processes = await windowsProcesses(); } catch { /* Mark an unavailable query separately from an absent PID. */ }
    report.failureIdentities = identityRows([...identitySubjects.values()], processes, failureReadStart);
    saveReport();
  }
  console.error(`Installed Embedded failed at ${report.stage}`, report.firstFailure);
  if (protectedPipe) {
    const { code, location } = report.firstFailure;
    const safeCode = /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : "unknown";
    writeFileSync(1, ["PI_EMBEDDED_FAILURE", report.stage, safeCode, location ?? "unknown"].join("\t") + "\n");
    const field = value => value ? Buffer.from(value, "utf8").toString("base64") : "-";
    const captured = new Set();
    for (const row of [...(report.failureIdentities ?? []), ...(report.windowsIdentities ?? []).flatMap(sample => sample.rows)]) {
      const line = ["PI_EMBEDDED_IDENTITY", row.role, row.pid ?? 0, row.status, row.parentPid ?? "-", row.start ?? "-",
        field(row.expected), field(row.actual)].join("\t");
      if (captured.has(line)) continue;
      captured.add(line);
      writeFileSync(1, line + "\n");
    }
  }
} finally {
  try {
    try { await cleanup(); }
    finally { await processSampler?.close(); }
  } catch (error) {
    if (protectedPipe) writeEmbeddedDiagnostic("cleanup", "driver-cleanup", embeddedFailureKind(error), error);
    throw error;
  }
}

async function cleanup() {
  progress("cleanup-start", {}, true);
  let cleanupSample = true;
  if (windows) {
    const liveHosts = hosts.filter(host => host.child.exitCode === null && host.child.signalCode === null).map(host => host.child.pid).filter(Boolean);
    if (liveHosts.length) {
      try { ownedWindowsProcesses(liveHosts, await windowsProcesses()); }
      catch { cleanupSample = false; }
    }
    for (const name of ["embedded-A.executions.abort", "final-background.executions.abort"]) writeFileSync(join(root, name), "");
    for (let i = 1; i < 8; i++) writeFileSync(join(root, `final-background.executions-${i}.abort`), "");
  }
  for (const host of hosts) host.child.stdin.end();
  // Closing Pi drops its Windows worker ownership channel. Closing the model
  // aborts any outstanding held requests.
  const timer = setTimeout(() => {
    for (const { child } of hosts) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, 5000);
  for (const pid of posixWorkers) {
    try { process.kill(-pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") report.cleanupFailure = { stage: "POSIX worker shutdown", code: error.code }; }
  }
  if (report.cleanupFailure) process.exitCode = 1;
  await offline.close();
  report.exits = await Promise.all(hosts.map(host => host.exit));
  clearTimeout(timer);
  try { await liveSsh?.close(); }
  catch (error) {
    report.cleanupFailure ??= { stage: "loopback SSH shutdown", error: String(error) };
    process.exitCode = 1;
  }
  if (windows && report.firstFailure && report.stage === "startup" && report.exits[0]) {
    writeSync(2, JSON.stringify({ check: "installed-embedded-startup", event: "exit", host: "embedded-A",
      pid: hosts[0].child.pid, code: report.exits[0].code, signal: report.exits[0].signal,
      spawnError: Boolean(report.exits[0].error) }) + "\n");
  }
  if (report.exits.some((exit, index) => hosts[index].expectedExit
    ? exit.code !== hosts[index].expectedExit.code || exit.signal !== hosts[index].expectedExit.signal
    : exit.code !== 0)) {
    report.cleanupFailure = { stage: "foreground shutdown", exits: report.exits };
    process.exitCode = 1;
    if (protectedPipe) writeEmbeddedDiagnostic("cleanup", "foreground-shutdown", "child-exit", { status: report.exits.find(exit => exit.code !== 0)?.code });
  }
  if (windows && initialWindowsPipes && hosts.length) {
    try {
      const deadline = performance.now() + 15000;
      let processes = await windowsProcesses();
      let known = ownedProcesses.observe(processes);
      while (known.some(row => row.state === "alive") && performance.now() + 1000 < deadline) {
        await delay(1000);
        processes = await windowsProcesses(Math.max(1, Math.ceil(deadline - performance.now())));
        known = ownedProcesses.observe(processes);
      }
      const ended = windowsInventory([], processes);
      report.windowsCleanup = { ...inventoryEvidence(ended), known: ownedProcesses.observe(processes) };
      assertOwnedProcessesGone(cleanupSample, report.windowsCleanup.known);
      assert.deepEqual(ended.owned, []);
      assert.deepEqual(ended.tcp, []);
      assert.deepEqual(ended.pipes, initialWindowsPipes);
    } catch (error) {
      report.cleanupFailure ??= { stage: "Windows namespace cleanup", observation: report.windowsCleanup };
      process.exitCode = 1;
      if (protectedPipe) writeEmbeddedDiagnostic("cleanup", "namespace-cleanup", embeddedFailureKind(error), error);
    }
  }
  report.verified = !report.firstFailure && !report.cleanupFailure && report.stage === "done";
  saveReport();
  if (windows && report.verified && process.env.PI_EMBEDDED_PROTECTED_PIPE === "1" && process.env.PI_EMBEDDED_CAPTURE_ATTEMPT) {
    writeFileSync(1, stageResultRow(scenario, process.env.PI_EMBEDDED_CAPTURE_ATTEMPT, process.env.PI_EMBEDDED_CAPTURE_SOURCE_SHA256, stages.checkpoints) + "\n");
  }
}
