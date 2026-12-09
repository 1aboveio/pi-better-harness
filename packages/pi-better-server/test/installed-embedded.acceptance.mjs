import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openStore } from "../src/runtime/domain/coordinator/index.mjs";
import { fixtureProcesses, inspectEmbedded } from "./support/installed-embedded-processes.mjs";
import { writeCoexistenceWorker } from "./support/installed-coexistence-worker.mjs";
import { continuationModels, startContinuationModel } from "./support/subagent-offline-model.ts";

const [pi, root, mode] = process.argv.slice(2);
const ordinaryOnly = mode === "ordinary-subagent";
assert.ok(pi && root && process.env.COEXIST_REGISTRY);
const agent = join(root, "agent"), cwd = join(root, "project");
const settings = join(agent, "settings.json"), reportPath = join(root, "embedded.json");
const model = fileURLToPath(new URL("./fixtures/agent/extensions/fake.ts", import.meta.url));
const reloadProbe = fileURLToPath(new URL("./support/installed-embedded-reload.ts", import.meta.url));
const lifecyclePath = join(root, "embedded-lifecycle.jsonl");
const offline = join(root, "embedded-offline.ts"), workerPidFile = join(root, "embedded-worker-pids.jsonl"), releaseWorker = join(root, "release-embedded-worker");
const cleanupGate = join(root, "release-fixture-background");
const lastTaskGate = join(root, "release-last-foreground-task");
const latest = process.env.COEXIST_LATEST ?? join(root, "latest");
const entries = file => readFileSync(file, "utf8").trimEnd().split("\n").map(JSON.parse);
const json = path => JSON.parse(readFileSync(path, "utf8"));
const artifacts = json(join(root, "artifacts.json"));
const env = { PATH: `${dirname(pi)}${delimiter}${process.env.PATH}`, HOME: join(root, "home"), LC_ALL: "C", TMPDIR: join(root, "tmp"),
  PI_CODING_AGENT_DIR: agent, PI_FAKE_BACKGROUND_TOOLS: "1", PI_FAKE_GATE_DIR: root, PI_SANDBOX_RECOVERY_SNAPSHOT: "off",
  PI_TEST_EMBEDDED_LIFECYCLE: lifecyclePath,
  npm_config_cache: process.env.npm_config_cache, npm_config_registry: process.env.COEXIST_REGISTRY, npm_config_ignore_scripts: "true",
  npm_config_prefer_offline: process.env.npm_config_prefer_offline ?? "true",
  npm_config_fetch_retries: process.env.npm_config_fetch_retries ?? "0",
  npm_config_fetch_timeout: process.env.npm_config_fetch_timeout ?? "8000" };
const hosts = [];
const children = new Set();
const modelRequests = [];
let continuationModel;
const workerParams = { model: "test/model", clean: true, tools: "read", skills: [], isolation: false };
const report = { stage: "startup", pi: artifacts.piVersion, node: process.version, platform: process.platform, arch: process.arch, uid: process.getuid() };
const saveReport = () => writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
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
  const child = spawn(pi, args, { cwd, env: { ...env, PI_OFFLINE: "1", ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] });
  const exit = opened(child), log = join(root, `${label}.log`), events = [];
  const start = performance.now();
  let sequence = 0;
  createInterface({ input: child.stdout }).on("line", line => {
    appendFileSync(log, `${line}\n`);
    try { events.push(JSON.parse(line)); } catch { /* Startup diagnostics are kept in the log. */ }
  });
  child.stderr.on("data", bytes => appendFileSync(log, bytes));
  child.stdin.on("error", () => { /* Exit is checked by the caller. */ });
  const find = (predicate, after = 0, duration) => until(`${label}: missing Pi event, see ${log}`, () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited early, see ${log}`);
    return events.slice(after).find(predicate);
  }, duration);
  const rpc = async (type, fields = {}) => {
    const id = `${label}-${++sequence}`;
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
    const reply = await find(event => event.id === id && event.type === "response", 0, sequence === 1 ? 35000 : undefined);
    assert.equal(reply.success, true, JSON.stringify(reply));
    return reply.data;
  };
  const tool = async (name, params, key) => {
    const after = events.length;
    await rpc("prompt", { message: `background fixture ${JSON.stringify({ name, params, key })}` });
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

const launch = (host, marker, hold, timeout = hold && ordinaryOnly ? 90 : 30) => host.tool("bg_task_spawn", { shell: false, callback: true, timeout_seconds: timeout,
  argv: [process.execPath, "-e", `const fs=require('node:fs');fs.appendFileSync(process.argv[1], 'started\\n');fs.writeFileSync(process.argv[1]+'.pid',String(process.pid));console.log('embedded-proof');${hold ? "const timer=setInterval(()=>{if(fs.existsSync(process.argv[2]))clearInterval(timer)},25);" : ""}`, marker, cleanupGate] });
const shared = join(agent, "embedded-shared-background-v1");
const taskClaim = id => json(join(shared, "supervisor", "tasks", id, "claim.json"));

async function launchWorker(host, label, generation) {
  const started = await host.tool("subagent_spawn", { prompt: label, model: "openai/gpt-4.1", callback: false, tools: "read", skills: [] });
  assert.equal(started.isError, false, JSON.stringify(started));
  assert.equal(started.result.details.executionMode, "direct");
  const { runId } = started.result.details;
  const call = await until(`No model call for ${runId}`, () => existsSync(workerPidFile) && entries(workerPidFile).find(entry => entry.runId === runId));
  assert.equal(call.version, generation["pi-better-subagents"]);
  assert.equal(call.retainedLease, true, JSON.stringify(call));
  assert.equal(call.modelPrompt, join(dirname(call.extension), "../../extensions/codex-model-prompt/index.ts"));
  return { ...call, log: started.result.content[0].text.match(/^Log: (.+)$/m)?.[1] };
}

function captureWorkerFailure(worker, lastReply) {
  const evidence = { worker, lastReply };
  if (!worker.log) return evidence;
  try {
    const log = realpathSync(worker.log);
    assert.ok(log.startsWith(join(root, "tmp", "pi-better-subagents") + "/"), log);
    const fd = openSync(log, "r");
    try {
      const size = fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 12 * 1024));
      const bytes = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      evidence.outputTail = buffer.toString("utf8", 0, bytes);
    } finally { closeSync(fd); }
    const meta = join(dirname(log), "meta.json");
    if (existsSync(meta)) {
      const { status, pid, exitCode, lifecycle, endedAt } = json(meta);
      evidence.metadata = { status, pid, exitCode, lifecycle, endedAt };
    }
  } catch (error) { evidence.readFailure = String(error); }
  return evidence;
}

async function readWorkerResult(host, worker) {
  let lastReply;
  try {
    const result = await until(`No terminal Subagent result for ${worker.runId}`, async () => {
      const reply = await host.tool("subagent_result", { id: worker.runId });
      lastReply = { isError: reply.isError, details: reply.result.details, text: reply.result.content[0]?.text?.slice(0, 3000) };
      const status = reply.result.details?.status;
      if (reply.isError || (status && status !== "running" && status !== "completed")) {
        throw new Error(`Subagent ${worker.runId} did not complete: ${lastReply.text}`);
      }
      return status === "completed" && reply.result;
    });
    assert.match(JSON.stringify(result.content), /coexistence worker complete/);
    assert.equal(entries(workerPidFile).filter(call => call.runId === worker.runId).length, 1);
    return result.details.status;
  } catch (error) {
    report.directWorkerFailure = captureWorkerFailure(worker, lastReply);
    throw error;
  }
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

function installed(generation) {
  const lock = json(join(agent, "npm/package-lock.json")).packages;
  return Object.fromEntries(["pi-better-harness", "pi-better-server"].map(name => {
    const version = generation[name];
    assert.equal(lock[`node_modules/${name}`].version, version);
    assert.equal(lock[`node_modules/${name}`].integrity, artifacts.integrity[`${name}@${version}`]);
    return [name, { version, integrity: lock[`node_modules/${name}`].integrity }];
  }));
}

async function updateTo(generation, log) {
  writeFileSync(latest, generation["pi-better-harness"]);
  const args = ["update", "--extensions", "--no-approve"];
  const update = spawn(pi, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const exit = opened(update);
  for (const stream of [update.stdout, update.stderr]) stream.on("data", bytes => appendFileSync(log, bytes));
  const timer = setTimeout(() => update.kill("SIGKILL"), 25000);
  const receipt = await exit.finally(() => clearTimeout(timer));
  assert.deepEqual(receipt, { code: 0, signal: null });
  return { args, generation, log, exit: receipt, installed: installed(generation) };
}

async function successiveUpgrade(a, b, session, coordinatorPath) {
  const commands = [];
  for (const [host, label] of [[a, "A"], [b, "B"]]) {
    const marker = join(root, `through-second-update-${label}.executions`);
    const running = await launch(host, marker, true, 120);
    assert.equal(running.isError, false, JSON.stringify(running));
    assert.equal(running.result.details.executionMode, "embedded");
    const pid = await until(`${label}: retained command did not start`, () => existsSync(`${marker}.pid`) && Number(readFileSync(`${marker}.pid`, "utf8")));
    commands.push({ marker, pid, ...running.result.details });
  }
  report.secondUpdate = { update: await updateTo(artifacts.third, join(root, "embedded-update-C.log")), activeProcesses: {} };
  const c = foreground("embedded-C", session);
  await c.rpc("get_state");
  const taskPids = commands.flatMap(({ id, pid }) => [taskClaim(id).pid, pid]);
  inspectEmbedded(root, [a.child.pid, b.child.pid, c.child.pid], taskPids, report.secondUpdate.activeProcesses);
  report.secondUpdate.doctor = await doctor(c, artifacts.third);
  report.stage = "third-update-with-active-A-and-B";
  for (const { pid, marker } of commands) {
    process.kill(pid, 0);
    assert.equal(readFileSync(marker, "utf8"), "started\n");
  }
  report.thirdUpdate = { update: await updateTo(artifacts.fourth, join(root, "embedded-update-D.log")), activeProcesses: {}, generations: [], controlled: [] };
  const d = foreground("embedded-D", session);
  await d.rpc("get_state");
  inspectEmbedded(root, [a.child.pid, b.child.pid, c.child.pid, d.child.pid], taskPids, report.thirdUpdate.activeProcesses);
  for (const [host, generation] of [[a, artifacts.candidate], [b, artifacts.next], [c, artifacts.third], [d, artifacts.fourth]]) {
    const identity = await doctor(host, generation);
    for (const { id } of commands) {
      const observed = await host.tool("bg_task_status", { id, verbose: true });
      assert.equal(observed.isError, false, JSON.stringify(observed));
      assert.equal(JSON.parse(observed.result.content[0].text).status, "running");
    }
    const selection = { doctor: identity };
    report.thirdUpdate.generations.push(selection);
    if (host !== d) {
      const worker = await launchWorker(host, `Worker after third update on ${host.child.pid}`, generation);
      selection.subagent = { ...worker, status: await readWorkerResult(host, worker) };
    }
  }
  const retained = report.thirdUpdate.generations.map(({ doctor }) => {
    const name = doctor.match(/\bretainedGeneration=(live-[1-9]\d*-[A-Za-z0-9]{6})\b/)?.[1];
    assert.ok(name, doctor);
    return join(agent, "runtime-generations-wave0", name);
  });
  assert.equal(new Set(retained).size, 4);
  assert.ok(retained.every(path => existsSync(path)), JSON.stringify(retained));
  for (const [index, { subagent }] of report.thirdUpdate.generations.entries()) {
    if (subagent) assert.ok(subagent.extension.startsWith(join(retained[index], "node_modules/pi-better-harness/node_modules/pi-better-subagents") + "/"), subagent.extension);
  }
  report.thirdUpdate.retained = retained;
  for (const { id, pid } of commands) {
    process.kill(pid, 0);
    const stop = await c.tool("bg_task_stop", { id });
    assert.equal(stop.isError, false, JSON.stringify(stop));
    assert.match(stop.result.content[0].text, /stop|cancel/i);
  }
  const database = new DatabaseSync(coordinatorPath, { readOnly: true });
  try {
    const terminal = database.prepare("SELECT terminal_outcome, terminal_revision FROM operations WHERE operation_id=?");
    for (const { id, operationId, pid, marker } of commands) {
      const result = await until("C did not cancel the original operation", () => {
        const row = terminal.get(operationId);
        return row?.terminal_outcome === "cancelled" && row;
      });
      assert.equal(result.terminal_revision, 1);
      assert.equal(readFileSync(marker, "utf8"), "started\n");
      const observed = await d.tool("bg_task_status", { id, verbose: true });
      assert.equal(observed.isError, false, JSON.stringify(observed));
      assert.equal(JSON.parse(observed.result.content[0].text).status, "cancelled");
      report.thirdUpdate.controlled.push({ id, operationId, pid, terminal: result });
    }
  } finally { database.close(); }
  await close(d);
  await close(c);
}

async function navigator(coordinatorPath) {
  const label = "navigator-owned-task";
  const release = join(root, "release-navigator-task"), ready = join(root, "navigator-command.pid");
  const socket = `pi-embedded-${randomUUID().slice(0, 8)}`;
  const tmux = (...args) => execFileSync("tmux", ["-f", "/dev/null", "-L", socket, ...args], { encoding: "utf8", cwd, env });
  const key = name => tmux("send-keys", "-t", "proof", name);
  const pane = () => tmux("capture-pane", "-p", "-t", "proof");
  const screen = (label, matches) => until(`Navigator ${label}; see ${root}/navigator-screen.log`, () => {
    const text = pane();
    writeFileSync(join(root, "navigator-screen.log"), text);
    if (!matches(text)) return;
    writeFileSync(join(root, `navigator-${label}.log`), text);
    return text;
  });
  let terminal = false;
  try {
    const origin = foreground("navigator-origin");
    const started = await origin.tool("bg_task_spawn", { name: label, shell: false, callback: false, timeout_seconds: 75,
      argv: [process.execPath, "-e", "const fs=require('node:fs');console.log(String.fromCharCode(78,65,86,45,76,79,71));fs.writeFileSync(process.argv[2],String(process.pid));const timer=setInterval(()=>{if(fs.existsSync(process.argv[1]))clearInterval(timer)},25);", release, ready] });
    assert.equal(started.isError, false, JSON.stringify(started));
    const id = started.result.details.id;
    await until("Navigator command did not start", () => existsSync(ready));
    const session = (await origin.rpc("get_state")).sessionFile;
    await close(origin);
    const command = ["env", "-i", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), "TERM=xterm-256color",
      pi, "--offline", "--provider", "fake", "--model", "fake-1", "-e", model, "--session", session];
    terminal = true;
    tmux("new-session", "-d", "-s", "proof", "-x", "130", "-y", "55", "-c", cwd, ...command,
      ";", "set-option", "-w", "-t", "proof", "remain-on-exit", "on");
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
  } catch (error) {
    if (terminal) {
      try {
        report.navigatorTerminal = tmux("display-message", "-p", "-t", "proof", "pid=#{pane_pid} dead=#{pane_dead} status=#{pane_dead_status} command=#{pane_current_command}").trim();
      } catch (probeError) { report.navigatorTerminal = String(probeError); }
    }
    throw error;
  } finally {
    // This command belongs to the fixture even if the terminal failed to start.
    writeFileSync(release, "release");
    if (terminal) {
      try { tmux("kill-server"); } catch { /* The private terminal may already have exited. */ }
    }
  }
}

async function legacyResume(config, coordinatorPath) {
  const entry = fileURLToPath(new URL("./support/owned-daemon.ts", import.meta.url));
  const pinned = json(join(agent, "npm/node_modules/pi-better-harness/node_modules/pi-better-background-tasks/runtime-client/artifacts",
    `${process.platform}-${process.arch}.json`)).build.nodeVersion;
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

async function updateWithActiveA(a, session) {
  report.stage = "update-with-active-A";
  report.firstUpdate = await updateTo(artifacts.next, join(root, "embedded-update.log"));
  report.stage = "observe-and-stop-from-B";
  const b = foreground("embedded-B", session);
  await b.rpc("get_state");
  report.b = { pid: b.child.pid, startupMs: performance.now() - b.start };
  report.b.doctor = await doctor(b, artifacts.next, a.child.pid);
  assert.notEqual(artifacts.serverIdentities[artifacts.candidate["pi-better-server"]], artifacts.serverIdentities[artifacts.next["pi-better-server"]]);
  assert.equal(await doctor(a, artifacts.candidate), report.a.doctor);
  return b;
}

async function proveOrdinarySubagents(a, session, coordinatorPath) {
  report.stage = "ordinary-subagent-admission";
  const prompt = "Ordinary installed worker held across the update";
  const gateKey = createHash("sha256").update(prompt).digest("hex");
  const answer = "BEGIN ORDINARY ANSWER\n" + Array.from({ length: 25 }, (_, index) => `Line ${index} from the original worker`).join("\n") + "\nEND ORDINARY ANSWER";
  writeFileSync(join(root, `control-${gateKey}.json`), JSON.stringify({ holdForForegroundExit: true, answer }));
  const ordinaryParams = { ...workerParams, prompt };
  const firstLaunch = await a.tool("subagent_spawn", ordinaryParams, "fixture-cross-generation");
  assert.equal(firstLaunch.isError, false, JSON.stringify(firstLaunch));
  assert.equal(firstLaunch.result.details.executionMode, "embedded", JSON.stringify(firstLaunch));
  const { runId: subagentId, sessionId: conversation } = firstLaunch.result.details;
  assert.ok(subagentId && conversation, JSON.stringify(firstLaunch));
  await until("Ordinary worker did not reach the offline model", () => modelRequests.includes(prompt));
  const inspection = new DatabaseSync(coordinatorPath, { readOnly: true });
  const attempt = id => JSON.parse(inspection.prepare("SELECT data FROM shared_subagent_attempts_v1 WHERE id=?").get(id).data);
  const notification = id => inspection.prepare("SELECT claimed,entry FROM shared_subagent_notifications_v1 WHERE id=?").get(id);
  const originalWorker = attempt(subagentId);
  children.add(originalWorker.writerPid);
  assert.equal(originalWorker.sdkMain, realpathSync(join(dirname(pi), "../@earendil-works/pi-coding-agent/dist/main.js")));
  const { SessionManager } = await import(pathToFileURL(join(dirname(pi), "../@earendil-works/pi-coding-agent/dist/index.js")).href);
  const siblingFile = join(root, "subagent-sibling.jsonl");
  const ownerSnapshot = readFileSync(session);
  writeFileSync(siblingFile, ownerSnapshot);
  const siblingSession = SessionManager.open(siblingFile);
  const anchor = originalWorker.launchAuthority.owner.branchId;
  const parent = siblingSession.getEntry(anchor).parentId;
  assert.ok(parent);
  siblingSession.branch(parent);
  siblingSession.appendCustomEntry("fixture-subagent-sibling", {});
  try {
    const b = await updateWithActiveA(a, session);
    report.stage = "ordinary-subagent-cross-generation";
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
    const sibling = foreground("embedded-subagent-sibling", siblingFile);
    for (const [name, params] of [["subagent_result", { id: subagentId, all: true }], ["subagent_stop", { id: subagentId }],
      ["subagent_spawn", { session_id: conversation, prompt: "unauthorized shared continuation" }]]) {
      const denied = await sibling.tool(name, params);
      assert.equal(denied.isError, true, JSON.stringify(denied));
      assert.match(denied.result.content[0].text, /exact Subagent owner/);
    }
    const siblingList = await sibling.tool("subagent_list", { all: true });
    assert.match(siblingList.result.content[0].text, /No subagent runs match filters/);
    report.stage = "ordinary-subagent-list-pagination";
    const newer = seedNewerSubagents(coordinatorPath, cwd, subagentId);
    const pageProof = await listNewerSubagents(b, subagentId, newer);
    const foreignCursor = await sibling.tool("subagent_list", { all: true, cursor: pageProof.firstCursor });
    assert.equal(foreignCursor.isError, true, JSON.stringify(foreignCursor));
    assert.match(foreignCursor.result.content[0].text, /Invalid or stale Subagent list cursor/);
    assert.match((await sibling.tool("subagent_list", { all: true })).result.content[0].text, /No subagent runs match filters/);
    report.ordinaryListPagination = { authorizedRows: pageProof.count, pages: pageProof.pages, runningFilter: subagentId, siblingCursorRefused: true };
    report.stage = "ordinary-subagent-cross-generation";
    await a.rpc("new_session");
    writeFileSync(join(root, `release-${gateKey}`), "");
    const receipt = await until("Ordinary owner completion was not persisted and receipted", () => notification(subagentId)?.entry);
    children.delete(originalWorker.writerPid);
    const transcriptCallbacks = () => readFileSync(session, "utf8").trimEnd().split("\n").map(JSON.parse).filter(entry =>
      entry.customType === "background-completion-batch" && entry.details?.completionEventIds?.includes(`shared-subagent:${subagentId}`));
    assert.deepEqual(transcriptCallbacks().map(entry => entry.id), [receipt]);
    const completed = await b.tool("subagent_result", { id: subagentId, max_bytes: 8192 });
    assert.equal(completed.isError, false, JSON.stringify(completed));
    assert.ok(completed.result.content[0].text.includes(answer), JSON.stringify(completed));
    const raw = await b.tool("subagent_output", { id: subagentId, mode: "raw", tail: true, max_bytes: 16384 });
    assert.equal(raw.isError, false, JSON.stringify(raw));
    assert.ok(raw.result.content[0].text.includes(JSON.stringify(answer).slice(1, -1)), JSON.stringify(raw));
    const followup = "Ordinary installed conversation continuation";
    const continuationParams = { session_id: conversation, prompt: followup, callback: false };
    const continued = await b.tool("subagent_spawn", continuationParams, "fixture-continuation");
    assert.equal(continued.isError, false, JSON.stringify(continued));
    assert.equal(continued.result.details.sessionId, conversation, JSON.stringify(continued));
    assert.notEqual(continued.result.details.runId, subagentId);
    const continuedId = continued.result.details.runId;
    await until("Continued worker did not settle", () => inspection.prepare("SELECT outcome FROM shared_subagent_attempts_v1 WHERE id=?").get(continuedId)?.outcome === "completed");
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
      workerPid: originalWorker.writerPid, sdkMain: originalWorker.sdkMain, receipt, fullAnswer: true, listAndOutput: true,
      callbackFalse: true, siblingRefused: true, staleOwnerRefused: true, replayedReceipt: true, replayedContinuation: true, rawAnswer: true };
    saveReport();
    await a.rpc("switch_session", { sessionPath: session });
    return b;
  } finally { inspection.close(); }
}

try {
  installed(artifacts.candidate);
  const config = json(settings);
  config.packages = ["npm:pi-better-harness"];
  config.piBetterHarness = { supervisorMode: { enabled: true, scenarios: ["stall-diagnosis"], revision: "installed-embedded" } };
  if (ordinaryOnly) {
    continuationModel = await startContinuationModel(root, prompt => modelRequests.push(prompt));
    writeFileSync(join(agent, "models.json"), JSON.stringify(continuationModels(continuationModel.baseUrl)), { mode: 0o600 });
  } else {
    config.piBetterHarness.subagents = { executionMode: "direct", providerExtensions: { openai: offline }, defaultTools: "read" };
    writeCoexistenceWorker({ agent, offline, workerPidFile, releaseWorker });
  }
  writeFileSync(settings, JSON.stringify(config));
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
  const timings = [];
  for (let index = 0; index < 12; index++) {
    const at = performance.now();
    await a.rpc("get_state");
    timings.push(performance.now() - at);
  }
  report.activeRpcMs = { samples: timings.length, median: timings.sort((a, b) => a - b)[6], max: timings.at(-1), samplingIntervalMs: 30 };
  const commandPid = await until("A command did not start", () => existsSync(`${marker}.pid`) && Number(readFileSync(`${marker}.pid`, "utf8")));
  if (!ordinaryOnly) {
    report.subagents = { original: await launchWorker(a, "Original-A-Subagent", artifacts.candidate) };
    process.kill(report.subagents.original.pid, 0);
  }
  process.kill(commandPid, 0);
  const session = (await a.rpc("get_state")).sessionFile;
  assert.ok(session);
  const coordinatorPath = join(shared, "shared-background.sqlite");
  const b = ordinaryOnly ? await proveOrdinarySubagents(a, session, coordinatorPath) : await updateWithActiveA(a, session);
  const observed = await b.tool("bg_task_status", { id, verbose: true });
  assert.equal(observed.isError, false, JSON.stringify(observed));
  assert.match(observed.result.content[0].text, /running/);
  report.activeProcesses = {};
  inspectEmbedded(root, [a.child.pid, b.child.pid], [taskClaim(id).pid, commandPid], report.activeProcesses, report.subagents?.original);
  const bMarker = join(root, "embedded-B-while-A.executions");
  const independent = await launch(b, bMarker, false);
  assert.equal(independent.isError, false, JSON.stringify(independent));
  assert.equal(independent.result.details.executionMode, "embedded");
  const independentId = independent.result.details.id;
  await until("B did not finish independent Background work", async () => {
    const status = await b.tool("bg_task_status", { id: independentId, verbose: true });
    assert.equal(status.isError, false, JSON.stringify(status));
    const text = status.result.content[0].text;
    if (text.startsWith("Terminal runner evidence is awaiting authoritative server import")) return false;
    return JSON.parse(text).status === "succeeded";
  });
  assert.equal(readFileSync(bMarker, "utf8"), "started\n");
  process.kill(commandPid, 0);
  report.b.independentTask = independentId;
  if (!ordinaryOnly) {
    writeFileSync(releaseWorker, "release");
    report.subagents.original.status = await readWorkerResult(a, report.subagents.original);
  }
  const stopped = await b.tool("bg_task_stop", { id });
  assert.equal(stopped.isError, false, JSON.stringify(stopped));
  assert.match(stopped.result.content[0].text, /stop|cancel/i);
  assert.equal(readFileSync(marker, "utf8"), "started\n");
  report.b.stopped = id;
  report.stage = "contention";
  const lock = new DatabaseSync(coordinatorPath);
  const blockedMarker = join(root, "blocked-task.executions");
  try {
    lock.exec("BEGIN IMMEDIATE");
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
  const callbackId = `background-terminal:${original.result.details.operationId}`;
  const callbacks = () => entries(session).filter(entry => entry.customType === "background-completion-batch" && entry.details?.completionEventIds?.includes(callbackId));
  await until("No native Background completion", () => callbacks().length);
  assert.equal(callbacks().length, 1);
  report.backgroundCompletion = callbacks()[0].id;
  report.stage = "session-lifecycle";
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
  if (ordinaryOnly) {
    const callback = entries(session).filter(entry => entry.details?.completionEventIds?.includes(`shared-subagent:${report.ordinarySubagents.subagentId}`));
    assert.deepEqual(callback.map(entry => entry.id), [report.ordinarySubagents.receipt]);
    await close(b);
    await close(a);
  } else {
    report.stage = "independent-work";
    for (const [host, label, generation] of [[a, "retained-A", artifacts.candidate], [b, "new-B", artifacts.next]]) {
      const next = await launch(host, join(root, `${label}.executions`), false);
      assert.equal(next.isError, false, JSON.stringify(next));
      assert.equal(next.result.details.executionMode, "embedded");
      const worker = await launchWorker(host, label, generation);
      report.subagents[label] = { ...worker, status: await readWorkerResult(host, worker) };
    }
    report.stage = "second-update-with-active-A-and-B";
    await successiveUpgrade(a, b, session, coordinatorPath);
    assert.equal(existsSync(join(agent, "server-registration-v1.json")), false);
    report.stage = "last-foreground-exit";
    const effect = join(root, "last-foreground-task-result");
    const lastPid = join(root, "last-foreground-task.pid");
    const pending = await a.tool("bg_task_spawn", { shell: false, callback: false, timeout_seconds: 20,
      argv: [process.execPath, "-e", "const fs=require('node:fs');fs.writeFileSync(process.argv[3],String(process.pid));const t=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(t);fs.appendFileSync(process.argv[2],'finished');}},25);", lastTaskGate, effect, lastPid] });
    assert.equal(pending.isError, false, JSON.stringify(pending));
    const running = pending.result.details.id;
    await until("The last foreground's command did not start", () => existsSync(lastPid));
    const lastTaskPids = [taskClaim(running).pid, Number(readFileSync(lastPid, "utf8"))];
    rmSync(releaseWorker);
    const lastWorker = await launchWorker(a, "Original-A-Subagent at last foreground exit", artifacts.candidate);
    process.kill(lastWorker.pid, 0);
    await close(b);
    await close(a);
    await until("Direct Subagent survived foreground shutdown", () => !fixtureProcesses(root, [lastWorker.pid]).some(row => row.pid === lastWorker.pid));
    report.lastForegroundExit = { task: running, directSubagentExited: lastWorker.runId, survivors: {} };
    inspectEmbedded(root, [], lastTaskPids, report.lastForegroundExit.survivors);
    writeFileSync(lastTaskGate, "release");
    await until("Detached runner did not finish its already-admitted command", () => existsSync(effect));
    assert.equal(readFileSync(effect, "utf8"), "finished");
    const recovered = foreground("embedded-recover", session);
    const status = await recovered.tool("bg_task_status", { id: running, verbose: true });
    assert.equal(status.isError, false, JSON.stringify(status));
    assert.match(status.result.content[0].text, /succeeded/);
    await close(recovered);
    Object.assign(report.lastForegroundExit, { detachedRunnerFinished: true, terminalResultObservedOnResume: true });
    report.stage = "navigator-controls";
    report.navigator = await navigator(coordinatorPath);
    const retained = report.thirdUpdate.retained;
    for (const path of retained) assert.equal(existsSync(path), false, `Retained generation survived subsequent startup: ${path}`);
    report.reclaimedAfterExit = retained;
    report.stage = "supervisor-native-recipient";
    // Produce a confirmed review through the coordinator for a synthetic, inactive session.
    // Delivery, fresh scope verification, and transcript receipt all run in normal installed Pi.
    const { SessionManager } = await import(pathToFileURL(join(dirname(pi), "../@earendil-works/pi-coding-agent/dist/index.js")).href);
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
    const store = openStore({ path: coordinatorPath, sharedBackground: true });
    try {
      const journal = store.supervisorEvents(), reviews = store.supervisorReviews();
      const row = journal.record(scope, observation);
      const draft = journal.diagnose(row, "Draft ready", { originalText: "Inspect the synthetic task result.", verification: "One native Supervisor message" });
      const review = reviews.getById(draft.reviewId);
      const confirmed = reviews.decide({ id: review.id, owner: review.owner }, { action: "confirm", expectedReviewRevision: review.revision,
        expectedEvidenceRevision: review.evidenceRevision, current: { outcomeRevision: outcome, evidenceRevision: observation.evidenceRevision } });
      const recipient = foreground("embedded-recipient", manager.getSessionFile());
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
  report.stage = "strict-direct-and-policy";
  config.piBetterHarness.runtime = { executionMode: "direct" };
  writeFileSync(settings, JSON.stringify(config));
  const direct = foreground("explicit-direct");
  const local = await launch(direct, join(root, "explicit-direct.executions"), false);
  assert.equal(local.result.details.executionMode, "direct", JSON.stringify(local));
  assert.equal(local.result.details.capabilities.durableWaits, false);
  if (ordinaryOnly) {
    const directSubagent = await direct.tool("subagent_spawn", { ...workerParams, prompt: "Explicit Direct worker", callback: false });
    assert.equal(directSubagent.result.details?.executionMode, "direct", JSON.stringify(directSubagent));
  }
  await close(direct);
  delete config.piBetterHarness.runtime;
  const unrestricted = { enabled: false, commands: true, shell: true, network: true,
    projectFiles: "read-write", outsideProject: "read", storedCredentials: "read", processAccess: "read" };
  config.piBetterHarness.sandboxPermissions = { version: 1, permissions: { main: unrestricted, subagents: unrestricted,
    background: { ...unrestricted, enabled: true, commands: false } } };
  writeFileSync(settings, JSON.stringify(config));
  const restricted = foreground("embedded-restricted");
  const deniedMarker = join(root, "denied-task.executions");
  const denied = await launch(restricted, deniedMarker, false);
  assert.match(denied.result.content[0].text, /sandbox|commands|permission/i);
  assert.equal(denied.result.details?.id, undefined);
  assert.equal(existsSync(deniedMarker), false);
  report.policy = { denied: denied.result.content[0].text, directDurableWaits: false };
  await close(restricted);
  report.stage = "coordination-refusal";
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
  assert.match(unavailable.message, ordinaryOnly
    ? /execution\.profile[^\n]+unavailable=[^\n]*Subagent launches\b/
    : /execution\.profile[^\n]+enabled=Subagent launches\b/);
  assert.match(unavailable.message, /execution\.embedded[^\n]+failureStage=embedded-coordination/);
  const refusal = unavailable.message.split("\n").find(line => line.includes("execution.embedded (embedded-unavailable)"));
  for (const field of ["observedSchema=99", "supportedSchema=4", "refusalCause=unsupported-schema", "migration=refused", "admission=not-submitted"]) {
    assert.ok(refusal?.includes(field), refusal);
  }
  assert.equal(existsSync(refusedMarker), false);
  if (ordinaryOnly) {
    const refusedSubagent = await degraded.tool("subagent_spawn", { ...workerParams, prompt: "Incompatible shared worker", callback: false });
    assert.equal(refusedSubagent.isError, true, JSON.stringify(refusedSubagent));
    assert.match(refusedSubagent.result.content[0].text, /requires a fresh isolated namespace or its exact recorded layout/);
    assert.equal(modelRequests.includes("Incompatible shared worker"), false);
  }
  await degraded.rpc("prompt", { message: "Independent offline foreground work" });
  await degraded.find(event => event.type === "message_end" && JSON.stringify(event).includes("echo:Independent offline foreground work"));
  assert.equal(existsSync(join(agent, "server-registration-v1.json")), false);
  await close(degraded);
  assert.equal(digest(), before);
  report.degraded = { refused: refused.result.content[0].text, doctor: refusal, databaseUnchanged: true, foregroundUsable: true };
  if (ordinaryOnly) {
    report.degraded.subagentsRefused = true;
    config.piBetterHarness.subagents = { executionMode: "direct" };
    writeFileSync(settings, JSON.stringify(config));
    const isolated = foreground("embedded-degraded-explicit-direct");
    const isolatedPrompt = "Explicit Direct while shared coordination is incompatible";
    const isolatedWorker = await isolated.tool("subagent_spawn", { ...workerParams, prompt: isolatedPrompt, callback: false });
    assert.equal(isolatedWorker.result.details?.executionMode, "direct", JSON.stringify(isolatedWorker));
    await until("Explicit Direct worker did not reach the model during shared refusal", () => modelRequests.includes(isolatedPrompt));
    await close(isolated);
    assert.equal(digest(), before);
    report.degraded.explicitDirect = true;
    delete config.piBetterHarness.subagents;
    writeFileSync(settings, JSON.stringify(config));
  } else {
    report.degraded.isolatedSubagents = true;
  }
  const restore = new DatabaseSync(coordinatorPath);
  try { restore.exec("UPDATE schema_meta SET value='4' WHERE key='schema_version'"); }
  finally { restore.close(); }
  if (!ordinaryOnly) {
    report.stage = "legacy-exact-resume";
    report.legacy = await legacyResume(config, coordinatorPath);
  }
  report.stage = "done";
} catch (error) {
  report.firstFailure = String(error.stack ?? error);
  console.error(`Installed Embedded failed at ${report.stage}: ${report.firstFailure}`);
  process.exitCode = 1;
} finally {
  if (!existsSync(releaseWorker)) writeFileSync(releaseWorker, "release");
  writeFileSync(cleanupGate, "release");
  if (!existsSync(lastTaskGate)) writeFileSync(lastTaskGate, "release");
  for (const host of hosts) host.child.stdin.end();
  const timer = setTimeout(() => { for (const host of hosts) host.child.kill("SIGKILL"); }, 5000);
  for (const pid of children) {
    try { process.kill(-pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") report.workerCleanupFailure = String(error); }
  }
  await continuationModel?.close();
  report.exits = await Promise.all(hosts.map(host => host.exit));
  clearTimeout(timer);
  try {
    assert.ok(report.exits.every(exit => exit.code === 0), JSON.stringify(report.exits));
    await until("Fixture processes survived cleanup", () => {
      report.remainingProcesses = fixtureProcesses(root);
      return report.remainingProcesses.length === 0;
    }, 5000);
  } catch (error) {
    report.cleanupFailure = String(error.stack ?? error);
    process.exitCode = 1;
  }
  saveReport();
}
