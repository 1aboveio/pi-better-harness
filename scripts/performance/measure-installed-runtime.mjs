import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, cpus, release, totalmem } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { inspectDaemonOwner, ownerIdentityVerified } from "../../packages/pi-better-server/src/daemon-owner.ts";

const [input, output, mode, countArg = "1", windowArg = "5000", transportArg] = process.argv.slice(2);
const count = Number(countArg), windowMs = Number(windowArg);
const scenario = process.env.PI_BASELINE_SCENARIO ?? "idle";
const expected = { embedded: "embedded", daemon: "managed", direct: "direct" }[mode];
assert.ok(input && output && expected && [1, 4, 16, 17, 32].includes(count) && Number.isSafeInteger(windowMs) && windowMs >= 1000,
  "Usage: node measure-installed-runtime.mjs PREPARED NEW_OUTPUT embedded|daemon|direct [1|4|16|17|32] [WINDOW_MS] [NEW_TRANSPORT_DIR]");
assert.ok(process.env.npm_config_cache && isAbsolute(process.env.npm_config_cache), "Set npm_config_cache to an absolute fixture cache path");
assert.ok(["idle", "mixed"].includes(scenario), "PI_BASELINE_SCENARIO must be idle or mixed");
const prepared = realpathSync(input), root = resolve(output);
const agent = join(root, "agent"), samples = join(root, "samples"), project = join(root, "project");
const transport = resolve(transportArg ?? join(agent, "server"));
const json = path => JSON.parse(readFileSync(path, "utf8"));
const artifact = json(join(prepared, "prepared.json"));
assert.ok(artifact.ready);
const piDir = join(prepared, "pi", "node_modules", "@earendil-works", "pi-coding-agent");
const pi = join(piDir, json(join(piDir, "package.json")).bin.pi);
const fake = fileURLToPath(new URL("../../packages/pi-better-server/test/fixtures/agent/extensions/fake.ts", import.meta.url));
const probe = new URL("./installed-runtime-probe.mjs", import.meta.url).href;
const home = join(root, "home"), temp = join(root, "tmp");
for (const path of [root, agent, home, temp, samples, project]) mkdirSync(path, { mode: 0o700 });
const report = { mode, count, scenario, windowMs, source: artifact.source, packages: artifact.packages, pi: artifact.pi,
  machine: { platform: process.platform, arch: arch(), release: release(), cpu: cpus()[0]?.model, logicalCpus: cpus().length, totalMemory: totalmem(), node: process.version },
  setup: "fresh disposable agent and runtime state, offline model, npm tarballs prepared before startup",
  samples, transport, foregrounds: [], windows: {}, cleanupFailures: [] };
const env = { PATH: `${join(prepared, "pi", "node_modules", ".bin")}${delimiter}${process.env.PATH}`, HOME: home, LC_ALL: "C",
  TMPDIR: temp, TMP: temp, TEMP: temp, NODE_OPTIONS: `--import=${probe}`, PI_BASELINE_SAMPLES: samples, PI_CODING_AGENT_DIR: agent,
  PI_SERVER_DIR: transport, PI_FAKE_BACKGROUND_TOOLS: "1", PI_FAKE_GATE_DIR: root, PI_SANDBOX_RECOVERY_SNAPSHOT: "off",
  npm_config_cache: process.env.npm_config_cache, npm_config_registry: "https://registry.npmjs.org", npm_config_ignore_scripts: "true" };
const hosts = [];
const gate = join(root, "finish-background-fixture");
const ownedTasks = [];
let stage = "setup", ownsTransport = false;
function save() {
  const temporary = join(root, "report.tmp");
  writeFileSync(temporary, JSON.stringify({ ...report, stage }, null, 2) + "\n");
  renameSync(temporary, join(root, "report.json"));
}
async function until(label, get, ms = 25000) {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const result = await get();
    if (result) return result;
    await delay(20);
  }
  throw new Error(`${label}: timed out after ${ms} ms`);
}

async function mixedWorkload() {
  const worker = `const fs = require('node:fs');
    const [gate, marker] = process.argv.slice(1);
    fs.appendFileSync(marker, 'started\\n');
    const expiry = Date.now() + ${windowMs + 12000};
    const timer = setInterval(() => {
      if (!fs.existsSync(gate) && Date.now() < expiry) return;
      clearInterval(timer);
      if (fs.existsSync(gate)) fs.appendFileSync(marker, 'finished\\n');
      else process.exitCode = 1;
    }, 25);`;
  report.tasks = [];
  const owner = hosts[0];
  for (let index = 0; index < 3; index++) {
    const marker = join(root, `worker-${index}.txt`);
    const { result, ms } = await owner.tool("bg_task_spawn", { name: `fixture-${index}`, shell: false, callback: false,
      timeout_seconds: Math.ceil(windowMs / 1000) + 15, argv: [process.execPath, "-e", worker, gate, marker] });
    const id = result.details?.id;
    assert.ok(id, JSON.stringify(result));
    const proof = { id, marker, launchMs: ms, owner: owner.child.pid };
    ownedTasks.push(proof);
    report.tasks.push(proof);
    save();
    await until(`worker ${id} did not start`, () => existsSync(marker));
  }
  report.windows.active = { start: capture() };
  save();
  await delay(windowMs);
  report.windows.active.end = capture();
  const released = performance.now();
  writeFileSync(gate, "release", { mode: 0o600 });
  for (const proof of ownedTasks) {
    await until(`worker ${proof.id} did not complete`, () => readFileSync(proof.marker, "utf8").includes("finished"));
    assert.equal(readFileSync(proof.marker, "utf8"), "started\nfinished\n", `Unexpected execution or completion count for ${proof.id}`);
    proof.terminal = await until(`terminal status for ${proof.id}`, async () => {
      const { result } = await owner.tool("bg_task_status", { id: proof.id, verbose: true });
      const text = result.content[0]?.text;
      return /\bsucceeded\b/.test(text) && text;
    });
    proof.terminalObservedMs = performance.now() - released;
  }
}

function foreground(index) {
  const args = [pi, "--mode", "rpc", "--provider", "fake", "--model", "fake-1", "-e", fake];
  const log = join(root, `pi-${index}.jsonl`), stderr = join(root, `pi-${index}.stderr`);
  const started = performance.now();
  const child = spawn(process.execPath, args, { cwd: project, env, stdio: ["pipe", "pipe", "pipe"] });
  const proof = { pid: child.pid, command: process.execPath, args, cwd: project, log, stderr };
  report.foregrounds.push(proof);
  const events = [];
  let sequence = 0, exit;
  const exited = new Promise(resolveExit => {
    child.once("error", error => { exit = { error: String(error) }; resolveExit(exit); });
    child.once("close", (code, signal) => { exit ??= { code, signal }; resolveExit(exit); });
  });
  createInterface({ input: child.stdout }).on("line", line => {
    appendFileSync(log, line + "\n");
    try { events.push({ data: JSON.parse(line), at: performance.now() }); } catch { /* Keep non-JSON startup diagnostics in the log. */ }
  });
  child.stderr.on("data", bytes => appendFileSync(stderr, bytes));
  child.stdin.on("error", () => { /* The close/error handlers retain exit evidence. */ });
  const find = (label, predicate, after = 0, timeout) => until(`${label}, see ${log} and ${stderr}`, () => {
    if (exit) throw new Error(`Pi exited early: ${JSON.stringify(exit)}, see ${log} and ${stderr}`);
    return events.slice(after).find(event => predicate(event.data));
  }, timeout);
  const rpc = async (type, fields = {}, timeout) => {
    const id = `${index}-${++sequence}`;
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
    const reply = await find(type, event => event.type === "response" && event.id === id, 0, timeout);
    assert.equal(reply.data.success, true, JSON.stringify(reply.data));
    return reply;
  };
  async function tool(name, params) {
    const after = events.length, start = performance.now();
    await rpc("prompt", { message: `background fixture ${JSON.stringify({ name, params })}` });
    const result = await find(name, event => event.type === "tool_execution_end" && event.toolName === name, after);
    assert.equal(result.data.isError, false, JSON.stringify(result.data));
    await find("agent_settled", event => event.type === "agent_settled", after);
    return { result: result.data.result, ms: result.at - start };
  }
  async function verify(deadline = performance.now() + 15000) {
    const after = events.length;
    await rpc("prompt", { message: "/harness-doctor" });
    const { data } = await find("Runtime Doctor", event => event.type === "extension_ui_request" && event.method === "notify" &&
      event.message?.includes("Runtime Doctor"), after);
    const rows = data.message.split("\n");
    proof.doctor = rows.filter(row => row.includes("execution.process") || row.includes("execution.embedded") || row.includes("execution.profile"));
    const observed = proof.doctor.find(row => row.includes("execution.process.background-tasks"));
    if (proof.doctor.some(row => row.includes("execution.profile (pending)")) && performance.now() < deadline) {
      await delay(250);
      return verify(deadline);
    }
    assert.match(observed ?? "", new RegExp(`\\bbackend=${expected}\\b`), data.message);
    const subagents = proof.doctor.find(row => row.includes("execution.process (process-mode)"));
    assert.match(subagents ?? "", new RegExp(`\\bbackend=${expected}\\b`), data.message);
    if (mode === "embedded") {
      const embedded = proof.doctor.find(row => row.includes("execution.embedded (embedded-shared)"));
      assert.match(embedded ?? "", new RegExp(`\\bpid=${child.pid}\\b`), data.message);
      assert.match(embedded, new RegExp(`\\bserverVersion=${artifact.packages["pi-better-server"].version}\\b`));
    }
  }
  const host = { child, proof, verify, tool, get ready() { return rpc("get_state", {}, 105000).then(reply => { proof.startupMs = reply.at - started; }); },
    async close() {
      const closing = performance.now();
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        proof.exit = await exited;
        proof.exitMs = performance.now() - closing;
        assert.deepEqual(proof.exit, { code: 0, signal: null }, `PID ${child.pid} exceeded graceful shutdown or failed. See ${stderr} and ${log}`);
      }
      finally { clearTimeout(kill); }
    } };
  hosts.push(host);
  return host;
}

function processSnapshot() {
  if (process.platform === "win32") return null;
  return execFileSync("ps", ["-ax", "-o", "pid=,ppid=,rss=,time=,comm="], { encoding: "utf8", env: { ...env, LC_ALL: "C" } })
    .trim().split("\n").flatMap(line => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!match) return [];
      const [, pid, ppid, rss, cpuTime, command] = match;
      return [{ pid: Number(pid), ppid: Number(ppid), rssKiB: Number(rss), cpuTime, command }];
    });
}
function capture() {
  const at = Date.now();
  const processRows = processSnapshot();
  const probePids = readdirSync(samples).map(path => Number(path.split("-")[0]));
  const owned = new Set([...hosts.map(host => host.child.pid), ...probePids, ...(report.daemonOwners ?? []).map(owner => owner.pid)]);
  while (processRows) {
    const children = processRows.filter(row => owned.has(row.ppid) && !owned.has(row.pid));
    if (!children.length) break;
    for (const row of children) owned.add(row.pid);
  }
  return { at, processes: processRows?.filter(row => owned.has(row.pid)) ?? null };
}

try {
  save();
  if (mode === "daemon") {
    if (process.platform !== "win32") assert.ok(Buffer.byteLength(join(transport, "pi-server.sock")) <= 103, "Use a private, unused transport directory with a shorter absolute path");
    mkdirSync(transport, { mode: 0o700 });
    ownsTransport = true;
  }
  stage = "install-fixture";
  const npm = join(agent, "npm");
  mkdirSync(npm, { mode: 0o700 });
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(join(prepared, "npm", name), join(npm, name));
  symlinkSync(join(prepared, "tarballs"), join(agent, "tarballs"), "junction");
  const installLog = join(root, "install.log");
  const installArgs = ["ci", "--offline", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund"];
  report.install = { command: "npm", args: installArgs, cwd: npm, log: installLog };
  const fd = openSync(installLog, "w", 0o600);
  try {
    execFileSync("npm", installArgs, { cwd: npm, env: { ...env, NODE_OPTIONS: "", npm_config_userconfig: join(root, "npmrc"),
      npm_config_globalconfig: join(root, "global-npmrc") }, stdio: ["ignore", fd, fd], timeout: 30000 });
  } catch (error) {
    throw new Error(`${error.message}\n${readFileSync(installLog, "utf8").slice(-2500)}`, { cause: error });
  } finally { closeSync(fd); }
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:pi-better-harness"],
    piBetterHarness: { runtime: { executionMode: { embedded: "auto", daemon: "managed", direct: "direct" }[mode] } } }));
  stage = "startup";
  const ready = Array.from({ length: count }, (_, index) => foreground(index).ready);
  save();
  await Promise.all(ready);
  if (mode === "daemon") {
    stage = "daemon-startup";
    save();
    await until("verified daemon transport", () => {
      const owner = inspectDaemonOwner(transport);
      return owner.status === "live" && ownerIdentityVerified(owner.owner);
    }, 40000);
  }
  stage = "effective-mode";
  save();
  // Bound concurrent diagnostics and keep them outside the measured window.
  for (let index = 0; index < hosts.length; index += 4) {
    await Promise.all(hosts.slice(index, index + 4).map(host => host.verify()));
    save();
  }
  if (mode === "daemon") {
    const daemon = inspectDaemonOwner(transport);
    assert.equal(daemon.status, "live", JSON.stringify(daemon));
    assert.ok(ownerIdentityVerified(daemon.owner));
    assert.ok(!hosts.some(host => host.child.pid === daemon.owner.pid));
    report.daemonOwners = [daemon, inspectDaemonOwner(transport, "guardian-owner")].flatMap(entry => entry.owner ? [entry.owner] : []);
  } else {
    assert.ok(!existsSync(join(transport, "daemon-owner")), "Unexpected daemon for a local hosting mode");
  }
  stage = "idle-sample";
  report.windows.idle = { start: capture() };
  save();
  await delay(windowMs);
  report.windows.idle.end = capture();
  stage = "first-tool";
  save();
  await Promise.all(hosts.map(async host => { host.proof.firstToolMs = (await host.tool("bg_task_list", {})).ms; }));
  if (scenario === "mixed") {
    stage = "mixed-workload";
    save();
    await mixedWorkload();
  }
  report.verified = true;
} catch (error) {
  report.firstFailure = { stage, error: String(error.stack ?? error), evidence: root };
} finally {
  stage = "cleanup";
  save();
  if (scenario === "mixed" && !existsSync(gate)) {
    try { writeFileSync(gate, "release", { mode: 0o600 }); }
    catch (error) { report.cleanupFailures.push(String(error)); }
  }
  for (const result of await Promise.allSettled(hosts.map(host => host.close()))) {
    if (result.status === "rejected") report.cleanupFailures.push(String(result.reason));
  }
  if (ownsTransport) {
    try {
      // Stop only the owner published under the fresh fixture transport.
      const daemon = inspectDaemonOwner(transport);
      if (daemon.status === "live") {
        assert.ok(ownerIdentityVerified(daemon.owner), "Refusing to signal an unverified daemon");
        process.kill(daemon.owner.pid, "SIGTERM");
        await until("daemon exit", () => !ownerIdentityVerified(daemon.owner), 8000);
      }
      assert.notEqual(daemon.status, "ambiguous", JSON.stringify(daemon));
      await until("guardian exit", () => inspectDaemonOwner(transport, "guardian-owner").status !== "live", 8000);
      rmSync(transport, { recursive: true });
    } catch (error) { report.cleanupFailures.push(String(error.stack ?? error)); }
  }
  stage = "finished";
  save();
}
if (report.firstFailure || report.cleanupFailures.length) {
  console.error(report.firstFailure ?? report.cleanupFailures);
  process.exitCode = 1;
}
