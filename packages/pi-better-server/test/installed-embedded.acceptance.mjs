import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [pi, root] = process.argv.slice(2);
assert.ok(pi && root && process.env.COEXIST_REGISTRY);
const agent = join(root, "agent"), cwd = join(root, "project");
const settings = join(agent, "settings.json"), reportPath = join(root, "embedded.json");
const model = fileURLToPath(new URL("./fixtures/agent/extensions/fake.ts", import.meta.url));
const json = path => JSON.parse(readFileSync(path, "utf8"));
const artifacts = json(join(root, "artifacts.json"));
const env = { PATH: `${dirname(pi)}${delimiter}${process.env.PATH}`, HOME: join(root, "home"), LC_ALL: "C", TMPDIR: join(root, "tmp"),
  PI_CODING_AGENT_DIR: agent, PI_FAKE_BACKGROUND_TOOLS: "1", PI_FAKE_GATE_DIR: root, PI_SANDBOX_RECOVERY_SNAPSHOT: "off",
  npm_config_cache: process.env.npm_config_cache, npm_config_registry: process.env.COEXIST_REGISTRY, npm_config_ignore_scripts: "true" };
const hosts = [];
const report = { stage: "startup", pi: artifacts.piVersion, node: process.version };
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

function foreground(label, session) {
  const args = ["--mode", "rpc", "--provider", "fake", "--model", "fake-1", "-e", model];
  if (session) args.push("--session", session);
  const child = spawn(pi, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const exit = opened(child), log = join(root, `${label}.log`), events = [];
  const start = performance.now();
  let sequence = 0;
  createInterface({ input: child.stdout }).on("line", line => {
    appendFileSync(log, `${line}\n`);
    try { events.push(JSON.parse(line)); } catch { /* Startup diagnostics are kept in the log. */ }
  });
  child.stderr.on("data", bytes => appendFileSync(log, bytes));
  child.stdin.on("error", () => { /* Exit is checked by the caller. */ });
  const find = (predicate, after = 0) => until(`${label}: missing Pi event, see ${log}`, () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited early, see ${log}`);
    return events.slice(after).find(predicate);
  });
  const rpc = async (type, fields = {}) => {
    const id = `${label}-${++sequence}`;
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
    const reply = await find(event => event.id === id && event.type === "response");
    assert.equal(reply.success, true, JSON.stringify(reply));
    return reply.data;
  };
  const tool = async (name, params) => {
    const after = events.length;
    await rpc("prompt", { message: `background fixture ${JSON.stringify({ name, params })}` });
    const done = await find(event => event.type === "tool_execution_end" && event.toolName === name, after);
    await until(`${label}: turn did not finish`, async () => !(await rpc("get_state")).isStreaming);
    return done;
  };
  const host = { child, exit, events, find, rpc, tool, log, start };
  hosts.push(host);
  return host;
}

const launch = (host, marker, hold) => host.tool("bg_task_spawn", { shell: false, callback: true, timeout_seconds: 30,
  argv: [process.execPath, "-e", `const fs=require('node:fs');fs.appendFileSync(process.argv[1], 'started\\n');console.log('embedded-proof');${hold ? "setInterval(()=>{},1000);" : ""}`, marker] });
function installed(generation) {
  const lock = json(join(agent, "npm/package-lock.json")).packages;
  for (const name of ["pi-better-harness", "pi-better-server"]) {
    const version = generation[name];
    assert.equal(lock[`node_modules/${name}`].version, version);
    assert.equal(lock[`node_modules/${name}`].integrity, artifacts.integrity[`${name}@${version}`]);
  }
}

try {
  installed(artifacts.candidate);
  const config = json(settings);
  config.piBetterHarness = { subagents: { executionMode: "direct" } };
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
  await until("A command did not start", () => existsSync(marker));
  const session = (await a.rpc("get_state")).sessionFile;
  assert.ok(session);
  report.stage = "update-with-active-A";
  writeFileSync(join(root, "latest"), artifacts.next["pi-better-harness"]);
  const update = spawn(pi, ["update", "--extensions", "--no-approve"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const updateExit = opened(update);
  for (const stream of [update.stdout, update.stderr]) stream.on("data", bytes => appendFileSync(join(root, "embedded-update.log"), bytes));
  const timer = setTimeout(() => update.kill("SIGKILL"), 25000);
  try { assert.deepEqual(await updateExit, { code: 0, signal: null }); }
  finally { clearTimeout(timer); }
  installed(artifacts.next);
  report.stage = "observe-and-stop-from-B";
  const b = foreground("embedded-B", session);
  await b.rpc("get_state");
  report.b = { pid: b.child.pid, startupMs: performance.now() - b.start };
  const observed = await b.tool("bg_task_status", { id, verbose: true });
  assert.equal(observed.isError, false, JSON.stringify(observed));
  assert.match(observed.result.content[0].text, /running/);
  const stopped = await b.tool("bg_task_stop", { id });
  assert.equal(stopped.isError, false, JSON.stringify(stopped));
  assert.match(stopped.result.content[0].text, /stop|cancel/i);
  assert.equal(readFileSync(marker, "utf8"), "started\n");
  report.b.stopped = id;
  report.stage = "independent-work";
  for (const [host, label] of [[a, "retained-A"], [b, "new-B"]]) {
    const next = await launch(host, join(root, `${label}.executions`), false);
    assert.equal(next.isError, false, JSON.stringify(next));
    assert.equal(next.result.details.executionMode, "embedded");
  }
  assert.equal(existsSync(join(agent, "server-registration-v1.json")), false);
  report.stage = "done";
} catch (error) {
  report.firstFailure = String(error.stack ?? error);
  console.error(`Installed Embedded failed at ${report.stage}: ${report.firstFailure}`);
  process.exitCode = 1;
} finally {
  for (const host of hosts) host.child.stdin.end();
  const timer = setTimeout(() => { for (const host of hosts) host.child.kill("SIGKILL"); }, 5000);
  report.exits = await Promise.all(hosts.map(host => host.exit));
  clearTimeout(timer);
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
}
