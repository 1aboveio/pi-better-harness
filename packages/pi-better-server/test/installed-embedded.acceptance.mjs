import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openStore } from "../src/runtime/domain/coordinator/index.mjs";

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

async function doctor(host, executionOwnerPid) {
  const after = host.events.length;
  await host.rpc("prompt", { message: "/harness-doctor" });
  const result = await host.find(event => event.type === "extension_ui_request" && event.method === "notify" &&
    event.message?.includes("Runtime Doctor"), after);
  const row = result.message.split("\n").find(line => line.includes("execution.embedded (embedded-shared)"));
  assert.ok(row, result.message);
  assert.match(row, new RegExp(`pid=${host.child.pid}\\b`));
  assert.match(row, /\bprotocol=2\b/);
  assert.match(row, /\bstorageSchema=4\b/);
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
  config.packages = ["npm:pi-better-harness"];
  config.piBetterHarness = { supervisorMode: { enabled: true, scenarios: ["stall-diagnosis"], revision: "installed-embedded" } };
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
  report.a.doctor = await doctor(a);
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
  report.b.doctor = await doctor(b, a.child.pid);
  assert.notEqual(report.a.doctor.match(/retainedGeneration=(\S+)/)?.[1], report.b.doctor.match(/retainedGeneration=(\S+)/)?.[1]);
  const observed = await b.tool("bg_task_status", { id, verbose: true });
  assert.equal(observed.isError, false, JSON.stringify(observed));
  assert.match(observed.result.content[0].text, /running/);
  const stopped = await b.tool("bg_task_stop", { id });
  assert.equal(stopped.isError, false, JSON.stringify(stopped));
  assert.match(stopped.result.content[0].text, /stop|cancel/i);
  assert.equal(readFileSync(marker, "utf8"), "started\n");
  report.b.stopped = id;
  report.stage = "contention";
  const coordinatorPath = join(agent, "embedded-shared-background-v1/shared-background.sqlite");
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
  const entries = file => readFileSync(file, "utf8").trimEnd().split("\n").map(JSON.parse);
  const callbacks = () => entries(session).filter(entry => entry.customType === "background-completion-batch" && entry.details?.completionEventIds?.includes(callbackId));
  await until("No native Background completion", () => callbacks().length);
  assert.equal(callbacks().length, 1);
  report.backgroundCompletion = callbacks()[0].id;
  report.stage = "session-lifecycle";
  await b.rpc("prompt", { message: "/reload" });
  assert.equal(await doctor(b), report.b.doctor);
  assert.equal((await b.rpc("get_state")).sessionFile, session);
  const fork = await b.rpc("clone");
  assert.equal(fork.cancelled, false);
  assert.notEqual((await b.rpc("get_state")).sessionFile, session);
  const foreignStop = await b.tool("bg_task_stop", { id });
  assert.match(foreignStop.result.content[0].text, /not_accepted: task belongs to another execution owner/);
  assert.equal((await b.rpc("new_session")).cancelled, false);
  assert.equal((await b.rpc("switch_session", { sessionPath: session })).cancelled, false);
  assert.equal(await doctor(b), report.b.doctor);
  assert.equal(callbacks().length, 1);
  report.lifecycle = ["reload", "fork", "new", "resume"];
  report.stage = "independent-work";
  for (const [host, label] of [[a, "retained-A"], [b, "new-B"]]) {
    const next = await launch(host, join(root, `${label}.executions`), false);
    assert.equal(next.isError, false, JSON.stringify(next));
    assert.equal(next.result.details.executionMode, "embedded");
  }
  assert.equal(existsSync(join(agent, "server-registration-v1.json")), false);
  report.stage = "last-foreground-exit";
  const gate = join(root, "release-last-foreground-task"), effect = join(root, "last-foreground-task-result");
  const pending = await a.tool("bg_task_spawn", { shell: false, callback: false, timeout_seconds: 20,
    argv: [process.execPath, "-e", "const fs=require('node:fs');const t=setInterval(()=>{if(fs.existsSync(process.argv[1])){clearInterval(t);fs.appendFileSync(process.argv[2],'finished');}},25);", gate, effect] });
  assert.equal(pending.isError, false, JSON.stringify(pending));
  const running = pending.result.details.id;
  await close(b);
  await close(a);
  writeFileSync(gate, "release");
  await until("Detached runner did not finish its already-admitted command", () => existsSync(effect));
  assert.equal(readFileSync(effect, "utf8"), "finished");
  const recovered = foreground("embedded-recover", session);
  const status = await recovered.tool("bg_task_status", { id: running, verbose: true });
  assert.equal(status.isError, false, JSON.stringify(status));
  assert.match(status.result.content[0].text, /succeeded/);
  await close(recovered);
  report.lastForegroundExit = { task: running, detachedRunnerFinished: true, terminalResultObservedOnResume: true };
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
  report.stage = "strict-direct-and-policy";
  await close(hosts.at(-1));
  config.piBetterHarness.runtime = { executionMode: "direct" };
  writeFileSync(settings, JSON.stringify(config));
  const direct = foreground("explicit-direct");
  const local = await launch(direct, join(root, "explicit-direct.executions"), false);
  assert.equal(local.result.details.executionMode, "direct", JSON.stringify(local));
  assert.equal(local.result.details.capabilities.durableWaits, false);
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
  assert.match(unavailable.message, /execution\.profile[^\n]+enabled=Subagent launches\b/);
  assert.match(unavailable.message, /execution\.embedded[^\n]+failureStage=embedded-coordination/);
  assert.equal(existsSync(refusedMarker), false);
  assert.equal(existsSync(join(agent, "server-registration-v1.json")), false);
  await close(degraded);
  assert.equal(digest(), before);
  report.degraded = { refused: refused.result.content[0].text, databaseUnchanged: true, isolatedSubagents: true };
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
  if (report.exits.some(exit => exit.code !== 0)) {
    report.cleanupFailure = { stage: "foreground shutdown", exits: report.exits };
    process.exitCode = 1;
  }
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
}
