import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { arch, cpus, loadavg, release, totalmem } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { inspectDaemonOwner, ownerIdentityVerified } from "../../packages/pi-better-server/src/daemon-owner.ts";
import { observedCompletions, selectedRecipientFences } from "./installed-runtime-observations.mjs";

const [input, output, mode, countArg = "1", windowArg = "5000", transportArg] = process.argv.slice(2);
const count = Number(countArg), windowMs = Number(windowArg);
const scenario = process.env.PI_BASELINE_SCENARIO ?? "idle";
const ownerObservationMode = process.env.PI_BASELINE_OWNER_OBSERVATION ?? "candidate";
const nodeArchive = process.env.PI_BASELINE_DAEMON_NODE_ARCHIVE;
const daemonManifest = process.env.PI_BASELINE_DAEMON_RUNTIME_MANIFEST;
const reopenFrom = process.env.PI_BASELINE_REOPEN_REPORT;
const supervisorPeerCount = process.env.PI_BASELINE_SUPERVISOR_PEERS;
const dropSupervisorHint = process.env.PI_BASELINE_SUPERVISOR_DROP_HINT === "1";
const editedSupervisorReceipt = process.env.PI_BASELINE_SUPERVISOR_EDITED_RECEIPT === "1";
const shutdownBatch = Number(process.env.PI_BASELINE_SHUTDOWN_BATCH ?? count);
const traceFirstTool = process.env.PI_BASELINE_FIRST_TOOL_TRACE === "1";
const expected = { embedded: "embedded", daemon: "managed", direct: "direct" }[mode];
assert.ok(input && output && expected && [1, 2, 3, 4, 16, 17, 18, 32].includes(count) && Number.isSafeInteger(windowMs) && windowMs >= 1000,
  "Usage: node measure-installed-runtime.mjs PREPARED NEW_OUTPUT embedded|daemon|direct [1|2|3|4|16|17|18|32] [WINDOW_MS] [NEW_TRANSPORT_DIR]");
assert.ok(process.env.npm_config_cache && isAbsolute(process.env.npm_config_cache), "Set npm_config_cache to an absolute fixture cache path");
assert.ok(["idle", "mixed", "historical", "supervisor", "investigation", "lifecycle", "owner-observation"].includes(scenario),
  "PI_BASELINE_SCENARIO must be idle, mixed, historical, supervisor, investigation, lifecycle, or owner-observation");
const investigation = scenario === "investigation";
const dueInvestigation = process.env.PI_BASELINE_INVESTIGATION_DUE === "1";
const crashInvestigation = process.env.PI_BASELINE_INVESTIGATION_CRASH === "1";
const lateInvestigation = process.env.PI_BASELINE_INVESTIGATION_LATE === "1";
const investigationScenarios = process.env.PI_BASELINE_INVESTIGATION_SCENARIOS === "1";
const investigationReview = process.env.PI_BASELINE_INVESTIGATION_REVIEW === "1";
const investigationMatrix = process.env.PI_BASELINE_INVESTIGATION_MATRIX === "1";
const nextGeneration = process.env.PI_BASELINE_INVESTIGATION_NEXT_PREPARED;
const directObservation = process.env.PI_BASELINE_DIRECT_OBSERVE === "1";
assert.ok(dueInvestigation || investigationReview ? investigation && mode === "embedded" && count === 2 :
  !investigation || mode === "embedded" && [1, 4, 16, 32].includes(count),
  "Installed investigation uses 1, 4, 16, or 32 Embedded foregrounds, or two for the offline and review replays");
assert.ok(!directObservation || scenario === "idle" && mode === "direct" && count === 2,
  "Direct observation requires two foregrounds with the explicit retained-generation entry");
assert.ok(!crashInvestigation || dueInvestigation, "The claimant crash requires the offline due-work fixture");
assert.ok(!lateInvestigation || dueInvestigation && !crashInvestigation, "Late result replay needs the offline due-work case without SIGKILL");
assert.ok(!investigationScenarios || investigation, "Scoped scenario checks require an installed investigation");
assert.ok(!investigationReview || investigation && count === 2 && !dueInvestigation, "Review replay needs two Embedded hosts and a separate active turn");
assert.ok(!investigationMatrix || investigation && !dueInvestigation && !investigationReview, "Matrix uses the regular installed investigation journey");
assert.ok(!nextGeneration || isAbsolute(nextGeneration) && dueInvestigation && !lateInvestigation && !crashInvestigation,
  "Use an absolute prepared artifact for the compatible offline restart");
assert.ok(scenario !== "owner-observation" || mode === "embedded" && [2, 17].includes(count),
  "Owner observation requires an Embedded owner and 1 or 16 unrelated Pi sessions");
assert.ok(!process.env.PI_BASELINE_OWNER_OBSERVATION || scenario === "owner-observation" && ["baseline", "candidate"].includes(ownerObservationMode),
  "PI_BASELINE_OWNER_OBSERVATION must be baseline or candidate and requires the owner-observation scenario");
assert.ok(scenario !== "historical" || count === 17 && mode !== "direct", "The shared historical fixture requires 17 Embedded or Daemon foregrounds");
assert.ok(scenario !== "supervisor" || (supervisorPeerCount || count >= 4) && mode !== "direct", "Supervisor requires Embedded or Daemon foregrounds");
assert.ok(!supervisorPeerCount || scenario === "supervisor" && ["1", "16"].includes(supervisorPeerCount) && count === Number(supervisorPeerCount) + 2,
  "The scoped Supervisor fixture needs one Background owner, one target, and 1 or 16 selected peers");
assert.ok(!editedSupervisorReceipt || scenario === "supervisor" && !reopenFrom,
  "An edited receipt requires a fresh selected Supervisor fixture");
assert.ok(scenario !== "lifecycle" || mode !== "direct", "The lifecycle fixture checks shared cancellation revisions and callback receipts in Embedded or Daemon");
assert.ok(!reopenFrom || scenario === "supervisor" && mode === "embedded" && isAbsolute(reopenFrom),
  "Reopen requires an absolute report path from a stopped Embedded Supervisor fixture");
assert.ok(!nodeArchive || mode === "daemon" && isAbsolute(nodeArchive), "A private absolute Node archive path requires Daemon mode");
assert.ok(!daemonManifest || mode === "daemon" && isAbsolute(daemonManifest) && !nodeArchive,
  "An absolute staged runtime manifest requires Daemon mode and excludes a Node archive input");
assert.ok(Number.isSafeInteger(shutdownBatch) && shutdownBatch > 0, "Shutdown batch size must be a positive integer");
const prepared = realpathSync(input), root = resolve(output);
const priorRoot = reopenFrom && dirname(realpathSync(reopenFrom));
const state = priorRoot || root;
const agent = join(state, "agent"), samples = join(root, "samples"), project = join(state, "project");
const transport = resolve(transportArg ?? join(agent, "server"));
const json = path => JSON.parse(readFileSync(path, "utf8"));
const artifact = json(join(prepared, "prepared.json"));
assert.ok(artifact.ready);
let launchingArtifact = artifact;
const piDir = join(prepared, "pi", "node_modules", "@earendil-works", "pi-coding-agent");
const pi = join(piDir, json(join(piDir, "package.json")).bin.pi);
const fake = fileURLToPath(new URL("../../packages/pi-better-server/test/fixtures/agent/extensions/fake.ts", import.meta.url));
const modeProbe = fileURLToPath(new URL("./installed-runtime-mode.ts", import.meta.url));
const probe = new URL("./installed-runtime-probe.mjs", import.meta.url).href;
const home = join(root, "home"), temp = join(root, "tmp");
for (const path of [root, home, temp, samples, ...(reopenFrom ? [] : [agent, project])]) mkdirSync(path, { mode: 0o700 });
const report = { mode, count, scenario, windowMs, shutdownBatch, source: artifact.source, packages: artifact.packages, pi: artifact.pi,
  embeddedServerIdentity: artifact.embeddedServerIdentity,
  machine: { platform: process.platform, arch: arch(), release: release(), cpu: cpus()[0]?.model, logicalCpus: cpus().length, totalMemory: totalmem(), node: process.version },
  setup: "fresh disposable agent and runtime state, offline model, npm tarballs prepared before startup",
  provision: { nodeArchive: nodeArchive ?? null, daemonManifest: daemonManifest ?? null,
    daemonForegroundOrder: mode === "daemon" ? daemonManifest ? "all Pi processes attach" : "first Pi provisions, remaining Pi processes attach" : null },
  samples, transport, foregrounds: [], windows: {}, cleanupFailures: [] };
const env = { PATH: `${join(prepared, "pi", "node_modules", ".bin")}${delimiter}${process.env.PATH}`, HOME: home, LC_ALL: "C",
  TMPDIR: temp, TMP: temp, TEMP: temp, NODE_OPTIONS: `--import=${probe}`, PI_BASELINE_SAMPLES: samples, PI_CODING_AGENT_DIR: agent,
  PI_SERVER_DIR: transport, PI_SERVER_AGENT: "pi", PI_FAKE_BACKGROUND_TOOLS: "1", PI_FAKE_GATE_DIR: root, PI_SANDBOX_RECOVERY_SNAPSHOT: "off",
  ...((investigation || scenario === "supervisor") && { PI_BETTER_HARNESS_ENABLE_SUPERVISOR: "1" }),
  ...(investigation && { PI_OFFLINE: "1", PI_HARNESS_WEB_UI: "1", PI_BASELINE_INVESTIGATION: "1", PI_BETTER_STALL_MS: "1" }),
  ...(investigationMatrix && { PI_BASELINE_INVESTIGATION_MATRIX: "1" }),
  ...(["supervisor", "lifecycle", "owner-observation"].includes(scenario) && { PI_BASELINE_DETAIL: "1" }),
  ...(dropSupervisorHint && { PI_BASELINE_SUPERVISOR_DROP_HINT: "1" }),
  ...(traceFirstTool && { PI_BASELINE_FIRST_TOOL_TRACE: "1" }),
  ...(traceFirstTool && process.env.PI_BASELINE_FIRST_TOOL_PROFILE === "1" && { PI_BASELINE_FIRST_TOOL_PROFILE: "1" }),
  npm_config_cache: process.env.npm_config_cache, npm_config_registry: "https://registry.npmjs.org", npm_config_ignore_scripts: "true" };
const hosts = [];
const gate = join(root, "finish-background-fixture");
const ownedTasks = [];
const sessions = [];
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

async function openFixtureStore(npm) {
  const { openStore, SHARED_BACKGROUND_DIRECTORY, SHARED_BACKGROUND_DATABASE } = await import(pathToFileURL(join(npm,
    "node_modules/pi-better-server/src/runtime/domain/coordinator/index.mjs")).href);
  const sharedBackground = mode === "embedded";
  const directory = sharedBackground ? join(agent, SHARED_BACKGROUND_DIRECTORY) : agent;
  if (sharedBackground && !existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, sharedBackground ? SHARED_BACKGROUND_DATABASE : "operation-coordinator.sqlite");
  return { path, store: openStore({ path, sharedBackground }) };
}

async function prepareHistory(npm) {
  const { path, store } = await openFixtureStore(npm);
  const owner = { kind: "parent-session", sessionId: "historical-fixture-owner", workspace: project };
  try {
    for (let index = 0; index < 2558; index++) {
      const operationId = `fixture-history-${index}`;
      const taskId = `bgs_${index.toString(16).padStart(20, "0")}`;
      store.registerOperation({ operationId, taskId, launchToken: operationId, owner, observer: { kind: "local-supervisor", version: "1" } });
      store.recordTerminalOutcome({ operationId, eventId: operationId, owner, outcome: "succeeded", evidence: [{ kind: "terminal-record", ref: operationId }] });
    }
  } finally { store.close(); }
  report.history = { path, terminal: 2558, runningTarget: 11 };
}

function verifyHistory() {
  const db = new DatabaseSync(report.history.path, { readOnly: true });
  try {
    const rows = db.prepare("SELECT phase, count(*) AS count FROM operations GROUP BY phase ORDER BY phase").all();
    report.history.atActiveWindow = Object.fromEntries(rows.map(row => [row.phase, row.count]));
    assert.deepEqual(report.history.atActiveWindow, { running: 11, terminal: 2558 });
  } finally { db.close(); }
}

async function mixedWorkload(taskCount) {
  const lifecycle = scenario === "lifecycle";
  const ownerObservation = scenario === "owner-observation";
  const callbacks = lifecycle || ownerObservation;
  const worker = `const fs = require('node:fs');
    const [gate, marker] = process.argv.slice(1);
    fs.appendFileSync(marker, 'started\\n');
    const expiry = Date.now() + ${windowMs + 25000};
    const timer = setInterval(() => {
      if (!fs.existsSync(gate) && Date.now() < expiry) return;
      clearInterval(timer);
      if (fs.existsSync(gate)) fs.appendFileSync(marker, 'finished\\n');
      else process.exitCode = 1;
    }, 25);`;
  report.tasks = [];
  const owner = hosts[0];
  const callbackStart = owner.eventCount();
  const started = performance.now();
  if (ownerObservation) {
    report.ownerObservation = { unrelated: count - 1, validation: ownerObservationMode };
    report.ownerObservation.before = ownerProbesByPid();
  }
  for (let index = 0; index < taskCount + Number(lifecycle); index++) {
    const marker = join(root, `worker-${index}.txt`);
    const { result, ms } = await owner.tool("bg_task_spawn", { name: `fixture-${index}`, shell: false, callback: callbacks && index < taskCount,
      timeout_seconds: Math.ceil(windowMs / 1000) + 30, argv: [process.execPath, "-e", worker, gate, marker] });
    const id = result.details?.id;
    assert.ok(id, JSON.stringify(result));
    const operationId = result.details?.operationId;
    if (callbacks) assert.ok(typeof operationId === "string" && operationId, `Missing durable operation ID for ${id}`);
    const proof = { id, ...(callbacks && { operationId }), marker, launchMs: ms, owner: owner.child.pid };
    ownedTasks.push(proof);
    report.tasks.push(proof);
    save();
    await until(`worker ${id} did not start`, () => existsSync(marker));
  }
  if (scenario === "historical") verifyHistory();
  report.windows.active = { start: capture() };
  save();
  await delay(windowMs);
  report.windows.active.end = capture();
  if (ownerObservation) {
    report.ownerObservation.beforeRelease = ownerProbesByPid();
    report.ownerObservation.beforeReleaseMs = performance.now() - started;
  }
  if (lifecycle) {
    const proof = ownedTasks.pop();
    const started = performance.now();
    const params = { id: proof.id, request_id: "baseline-single-cancellation" };
    const stop = await owner.tool("bg_task_stop", params);
    report.cancellation = { id: proof.id, reply: stop.result, replyMs: stop.ms };
    save();
    proof.terminal = await until(`cancelled status for ${proof.id}`, async () => {
      const { result } = await owner.tool("bg_task_status", { id: proof.id, verbose: true });
      const text = result.content[0]?.text;
      return /\bcancelled\b/i.test(text) && text;
    });
    report.cancellation.terminalObservedMs = performance.now() - started;
    report.cancellation.retry = (await owner.tool("bg_task_stop", params)).result;
    assert.deepEqual(report.cancellation.retry, stop.result, "Retry changed the cancellation receipt");
    const { result } = await owner.tool("bg_task_status", { id: proof.id, verbose: true });
    const original = JSON.parse(proof.terminal);
    const current = JSON.parse(result.content[0].text);
    assert.equal(current.status, "cancelled");
    assert.equal(current.terminalRevision, original.terminalRevision);
    save();
  }
  const peerStarts = hosts.slice(1).map(host => host.agentStarts());
  const released = performance.now();
  writeFileSync(gate, "release", { mode: 0o600 });
  const callbackEvents = () => owner.completionsSince(callbackStart);
  try {
    if (callbacks) await until("owner completion callbacks", () => observedCompletions(ownedTasks, callbackEvents()), 8000);
    for (const proof of ownedTasks) {
      await until(`worker ${proof.id} did not complete`, () => readFileSync(proof.marker, "utf8").includes("finished"));
      assert.equal(readFileSync(proof.marker, "utf8"), "started\nfinished\n", `Unexpected execution or completion count for ${proof.id}`);
      proof.terminal = await until(`terminal status for ${proof.id}`, async () => {
        const { result } = await owner.tool("bg_task_status", { id: proof.id, verbose: true });
        const text = result.content[0]?.text;
        return /\bsucceeded\b/.test(text) && text;
      });
      if (callbacks) assert.equal(JSON.parse(proof.terminal).operationId, proof.operationId, `Terminal operation for ${proof.id}`);
      proof.terminalObservedMs = performance.now() - released;
    }
    if (callbacks) {
      assert.ok(observedCompletions(ownedTasks, callbackEvents()), "Owner callbacks missing a durable completion event");
      for (const [index, host] of hosts.slice(1).entries()) {
        assert.equal(host.completionsSince(0).length, 0);
        assert.equal(host.agentStarts(), peerStarts[index]);
      }
    }
    if (lifecycle) {
      assert.equal(readFileSync(report.tasks.at(-1).marker, "utf8"), "started\n");
      report.lifecycleCounters = supervisorCounters();
    }
    if (ownerObservation) {
      const terminal = JSON.parse(ownedTasks[0].terminal);
      assert.equal(terminal.status, "succeeded");
      assert.equal(terminal.terminalRevision, 1);
      report.ownerObservation.completedMs = performance.now() - started;
    }
  } finally {
    if (callbacks) {
      report.callbacks = callbackEvents().map(({ at, message }) => ({ latencyMs: at - released, message }));
      save();
    }
  }
}

function ownerProbesByPid(final = false) {
  return Object.fromEntries(hosts.map(({ child: { pid } }) => {
    const path = join(samples, `${pid}-0.jsonl`);
    const row = readFileSync(path, "utf8").trimEnd().split("\n").at(-1);
    const sample = JSON.parse(row);
    const probes = sample.detail?.executionOwnerProbes;
    assert.ok(sample.pid === pid && sample.threadId === 0 && Number.isSafeInteger(probes) && probes >= 0,
      `Missing or invalid native owner probe telemetry in ${path}`);
    if (final) assert.equal(sample.final, true, `Missing exit sample in ${path}`);
    return [pid, probes];
  }));
}

function verifyOwnerObservation(observation) {
  observation.final = ownerProbesByPid(true);
  let beforeRelease = 0, total = 0;
  for (const { child: { pid } } of hosts) {
    const first = observation.before[pid], released = observation.beforeRelease[pid], last = observation.final[pid];
    assert.ok(first <= released && released <= last, `Native owner probe counter regressed for PID ${pid}`);
    beforeRelease += released - first;
    total += last - first;
  }
  observation.preReleaseReads = beforeRelease;
  observation.total = total;
  assert.ok(beforeRelease > 0, "No native owner probes sampled while the task was active");
  if (ownerObservationMode === "baseline") return;

  const ownerPid = hosts[0].child.pid;
  assert.equal(observation.final[ownerPid] - observation.before[ownerPid], 0, "The admitting host probed its own execution owner");
  // The task fence admits one verifier per second across all peers. Allow a
  // sample at the boundary and measure through durable completion, not shutdown.
  const preReleaseLimit = Math.ceil(observation.beforeReleaseMs / 1000) + 1;
  const totalLimit = Math.ceil(observation.completedMs / 1000) + 1;
  observation.limits = { preRelease: preReleaseLimit, total: totalLimit };
  assert.ok(beforeRelease <= preReleaseLimit && total <= totalLimit,
    `Native owner verification fanned out across ${observation.unrelated} peers: pre-release ${beforeRelease}/${preReleaseLimit}, total ${total}/${totalLimit}`);
}

async function supervisorSettings() {
  const { SessionManager } = await import(pathToFileURL(join(piDir, json(join(piDir, "package.json")).exports["."].import)).href);
  for (let index = 0; index < count; index++) {
    const dir = join(root, `session-${index}`);
    mkdirSync(dir, { mode: 0o700 });
    const manager = SessionManager.create(project, dir);
    const user = manager.appendMessage({ role: "user", content: "Verify one local Supervisor delivery", timestamp: Date.now() });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fixture ready" }], api: "fake-api", provider: "fake", model: "fake-1", stopReason: "stop", timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    let observation;
    if (index === 1) {
      const outcome = manager.appendCustomEntry("pi-better-harness:outcome", { version: 1,
        outcome: { status: "active", objective: "Verify one local Supervisor delivery", doneWhen: [], boundaries: [] } });
      observation = { id: `baseline-${index}`, at: Date.now(), branch: outcome, trigger: "repeated-read", outcome,
        outcomeRevision: `${outcome}/${user}/`, evidenceRevision: "baseline-offline-evidence", settingsRevision: "baseline-selected-v1",
        evidence: "Synthetic repeated read", timing: "Fixture observation", gate: { source: "Rule", result: "review", reason: "Synthetic observation" } };
      manager.appendCustomEntry("pi-better-harness:supervisor-stall-evidence", { id: observation.id, branch: outcome,
        outcomeRevision: observation.outcomeRevision, settingsRevision: observation.settingsRevision });
    }
    sessions.push({ id: manager.getSessionId(), path: manager.getSessionFile(), selected: supervisorPeerCount ? index > 0 : index === 1 || index === 2, observation });
  }
  report.supervisor = { sessions, ...(supervisorPeerCount && { selectedPeers: Number(supervisorPeerCount), dropSupervisorHint }) };
  return { supervisorMode: { enabled: true, scope: "selected", sessionIds: sessions.filter(session => session.selected).map(({ id }) => id),
    scenarios: ["stall-diagnosis"], revision: "baseline-selected-v1", gate: { mode: "Rule", classifier: "", cooldownSeconds: 45, conditions: ["repeated-read"] } } };
}

async function investigationSettings() {
  const { SessionManager } = await import(pathToFileURL(join(piDir, json(join(piDir, "package.json")).exports["."].import)).href);
  for (let index = 0; index < count; index++) {
    const manager = SessionManager.create(project, join(agent, "sessions"));
    manager.appendMessage({ role: "user", content: index === 0 ? "Check the current build." : "Work on a separate task.", timestamp: Date.now() });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Ready" }], api: "fake-api", provider: "fake", model: "fake-1", stopReason: "stop", timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    sessions.push({ id: manager.getSessionId(), path: manager.getSessionFile() });
  }
  mkdirSync(join(agent, "agents"), { mode: 0o700 });
  writeFileSync(join(agent, "agents/settings.json"), JSON.stringify({ version: 1, defaults: { "role.supervisor": { model: "openai/gpt-4.1", effort: "off" } } }));
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline" } }), { mode: 0o600 });
  writeFileSync(join(project, "build-map.txt"), "The fixture points at the archive instead of the current build.");
  writeFileSync(join(project, "archive.txt"), "The archived build is idle.");
  const model = fileURLToPath(new URL("../../packages/pi-better-server/test/support/investigation-model.ts", import.meta.url));
  const selected = dueInvestigation ? sessions.slice(0, 1) : sessions;
  return { supervisorMode: { enabled: true, scope: "selected", sessionIds: selected.map(session => session.id), revision: "installed-investigation-v1",
    scenarios: ["stall-diagnosis", "scope-review"], gate: { mode: "Rule", classifier: "", conditions: ["repeated-read"], cooldownSeconds: 0 } },
    subagents: { providerExtensions: { openai: model } } };
}

const consoleFile = index => join(root, `console-private-${sessions[index].id}.json`);

async function installedConsole(host, index) {
  const privateFile = consoleFile(index);
  await host.prompt("/fixture-console");
  const { url, token } = await until("installed Console ready", () => existsSync(privateFile) && json(privateFile), 10000);
  rmSync(privateFile);
  const origin = new URL(url).origin;
  const post = (op, fields = {}, authorized = true) => fetch(`${origin}/api`, { method: "POST", signal: AbortSignal.timeout(5000),
    headers: { origin, "content-type": "application/json", ...(authorized && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ action: "supervisor_reviews", op, ...fields }) });
  async function api(op, fields) {
    const response = await post(op, fields);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.result;
  }
  api.refused = async (op, fields) => {
    const response = await post(op, fields);
    const payload = await response.json();
    assert.equal(response.status, 400, JSON.stringify(payload));
    return payload.error;
  };
  assert.equal((await post("pending", {}, false)).status, 403);
  return api;
}

async function installedInvestigation() {
  const owner = hosts[0];
  const api = await installedConsole(owner, 0);
  const scope = { workspace: project, sessionId: sessions[0].id };
  const events = () => api("events", { ...scope, trigger: "repeated-read" });
  report.investigation = { scope, ungrantedRuntimeRefused: true, unauthorizedHttpStatus: 403 };
  await until("opted-in installed owner", async () => (await events()).coverage === "Owning Pi connected.");
  if (!dueInvestigation) {
    await until("selected installed recipient writer fences", () =>
      selectedRecipientFences(join(agent, "embedded-shared-background-v1/catalog-host-admission"), project, sessions));
  }
  const peerTurns = hosts.slice(1).map(host => host.agentStarts());
  const investigationStarted = performance.now();
  report.windows.investigation = { start: capture() };
  if (dueInvestigation) writeFileSync(join(project, "check-due"), String(Date.now() + 16000));
  const fixtureCase = investigationReview ? "live" : dueInvestigation ? "durable" : "correction";
  await owner.prompt(`Check the current build. Start by reading archive.txt. case=${fixtureCase}`);
  const finding = await until("installed investigation decision", async () => (await events()).events.find(row => row.diagnosis), 25000);
  report.investigation.finding = finding;
  save();
  assert.equal(finding.investigation?.status, "accepted", JSON.stringify(finding));
  assert.deepEqual(finding.investigation.evidence.map(({ source, target }) => [source, target]), [["file", "build-map.txt"]]);
  assert.equal(finding.work.status, "ran");
  const deliveries = (index = 0) => readFileSync(sessions[index].path, "utf8").trimEnd().split("\n").map(JSON.parse)
    .filter(entry => entry.type === "custom_message" && entry.customType === "pi-better-harness:supervisor-delivery");
  assert.deepEqual(deliveries(), []);
  const draft = await api("open", { id: finding.reviewId });
  assert.equal(draft.sessionId, scope.sessionId);
  const editedText = "Read current-build.txt only.\nReport the exact build identifier.";
  assert.notEqual(editedText, draft.draft);
  const started = performance.now();
  const confirmation = { id: finding.reviewId, expectedRevision: draft.revision, evidenceRevision: draft.evidenceRevision, editedText };
  if (investigationReview) {
    stage = "investigation-active-steering";
    await until("foreground tool held open", () => existsSync(join(root, "supervisor-live-tool.started")));
    const waiting = await api("confirm", confirmation);
    assert.equal(waiting.handoff, "awaiting-boundary");
    assert.ok(!existsSync(join(root, "supervisor-live-tool.finished")));
    assert.deepEqual(deliveries(), []);
    writeFileSync(join(root, "supervisor-live-tool.release"), "release");
    const append = join(root, "supervisor-live-append.started");
    await until("native steering before persistence", () => existsSync(append), 8000);
    const queued = await api("open", { id: finding.reviewId });
    assert.equal(queued.handoff, "queued");
    assert.equal(queued.transcript, "unverified");
    assert.ok(!queued.receipt);
    assert.deepEqual(deliveries(), []);
    report.investigation.activeSteering = { waiting: waiting.handoff, queued, nativeMessage: json(append) };
    save();
    writeFileSync(join(root, "supervisor-live-append.release"), "release");
  } else await api("confirm", confirmation);
  const approved = await until("installed edited Supervisor receipt", async () => {
    const review = await api("open", { id: finding.reviewId });
    return review.receipt && review;
  }, 8000);
  assert.equal(approved.approvedText, editedText);
  assert.deepEqual(deliveries().map(({ id, content }) => ({ id, content })), [{ id: approved.receipt.entryId, content: editedText }]);
  for (let index = 1; index < hosts.length; index++) assert.deepEqual(deliveries(index), []);
  assert.deepEqual(hosts.slice(1).map(host => host.agentStarts()), peerTurns, "Investigation or receipt woke a peer model");
  report.windows.investigation.end = capture();
  Object.assign(report.investigation, { approved, receiptMs: performance.now() - started, totalMs: performance.now() - investigationStarted,
    peers: peerTurns.length, unrelatedModelWakes: 0, unrelatedDeliveries: 0 });
  if (investigationScenarios) {
    stage = "investigation-scoped-observations";
    const selection = { ...scope, eventId: finding.id, subjectId: finding.subjectId, eventBranch: finding.branch };
    const effectEvidence = "The fixture owner recorded a separate observation after the receipt.";
    const observed = await api("event-effect", { ...selection, behavior: "observed", effectEvidence });
    assert.equal(observed.delivery.receipt.entryId, approved.receipt.entryId);
    assert.equal(observed.effect.attribution, "unknown");
    assert.equal(observed.effect.operatorFeedback.evidence, effectEvidence);
    const window = { from: finding.at, through: finding.at };
    const metrics = await api("pilot-metrics", { ...scope, ...window });
    assert.deepEqual(metrics.missedReports, { count: 0, observations: 1, unobservedProblems: null });
    assert.equal(metrics.deliveries, 1);
    assert.equal(metrics.investigationCost.timedManagedAttempts, 1);
    const peerMetrics = hosts.length > 1 ? await api("pilot-metrics", { ...scope, sessionId: sessions[1].id, ...window }) : undefined;
    if (peerMetrics) assert.deepEqual(peerMetrics.missedReports, { count: 0, observations: 0, unobservedProblems: null });
    report.investigation.scenarios = { metrics, peerMetrics, effect: observed.effect };
    save();
  }
  if (investigationMatrix) await installedInvestigationMatrix(api, scope, finding, deliveries, approved);
  if (investigationReview) {
    stage = "investigation-saved-reviews";
    await owner.prompt("/fixture-seed-reviews");
    const seedPath = join(root, "saved-reviews.json");
    const saved = await until("persisted review fixture", () => existsSync(seedPath) && json(seedPath));
    const selection = { ...scope, eventId: saved.current.eventId, subjectId: saved.subjectId, eventBranch: saved.branch };
    const recovered = await api("event-recovery", selection);
    assert.equal(recovered.available, true);
    assert.deepEqual(recovered.commitments.map(({ id, status, evidence }) => ({ id, status, evidence })),
      [{ id: "fixture-remedy", status: "failed", evidence: "fixture-failure" }]);
    assert.match(await api.refused("event-recovery", { ...selection, sessionId: sessions[1].id }), /unavailable for this owner/);
    assert.match(await api.refused("event-recovery", { ...selection, eventBranch: "fixture-wrong-branch" }), /unavailable for this owner/);
    await owner.close();
    const reopened = foreground(0, "owner-review-reopened");
    await reopened.ready;
    await reopened.verify();
    const reopenedApi = await installedConsole(reopened, 0);
    await until("saved review owner attached", async () => (await reopenedApi("events", scope)).coverage === "Owning Pi connected.");
    assert.deepEqual(await reopenedApi("event-recovery", selection), recovered);
    const confirm = async row => {
      const review = await reopenedApi("open", { id: row.reviewId });
      assert.equal(review.decision, "pending");
      assert.equal(review.branch, saved.branch);
      return reopenedApi("confirm", { id: row.reviewId, expectedRevision: review.revision, evidenceRevision: review.evidenceRevision });
    };
    assert.equal((await reopenedApi("event-detail", selection)).trigger, "scope-review");
    assert.equal((await confirm(saved.current)).decision, "confirmed");
    const receipt = await until("reopened scope review receipt", async () => (await reopenedApi("open", { id: saved.current.reviewId })).receipt, 8000);
    assert.equal(deliveries().filter(entry => entry.id === receipt.entryId).length, 1);
    await reopened.prompt("/fixture-change-plan");
    assert.equal((await confirm(saved.changed)).decision, "stale");
    assert.deepEqual(deliveries().map(entry => entry.id), [approved.receipt.entryId, receipt.entryId]);
    assert.deepEqual(deliveries(1), []);
    report.investigation.savedReviews = { ...saved, recovered, currentDecision: "confirmed", changedDecision: "stale", receipt,
      wrongOwnerRecoveryRefused: true, wrongBranchRecoveryRefused: true };
    save();
  }
  if (!dueInvestigation) return;
  const peer = hosts[1], peerApi = await installedConsole(peer, 1);
  const after = await peerApi("event-detail", { ...scope, eventId: finding.id });
  assert.equal(after.investigation?.runId, finding.investigation.runId);
  assert.equal(after.nextCheck?.status, "queued");
  assert.deepEqual(deliveries(1), []);
  const { id, due } = after.nextCheck;
  report.investigation.offline = { peerSaw: after, id, due };
  save();
  await Promise.all([owner.close(), peer.close()]);
  assert.ok(Date.now() < due, "all Embedded hosts must exit before the check is due");
  await delay(due - Date.now() + 100);
  const database = join(agent, "embedded-shared-background-v1/shared-background.sqlite");
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const offline = db.prepare("SELECT status, fence FROM supervisor_work WHERE id=?").get(id);
    assert.equal(offline.status, "queued");
    assert.equal(offline.fence, 0);
    report.investigation.offline.stayedPending = true;
  } finally { db.close(); }
  assert.equal(readFileSync(join(project, "model-runs"), "utf8"), "immediate\n");
  save();
  if (nextGeneration) {
    stage = "investigation-install-compatible-generation";
    const replacement = json(join(nextGeneration, "prepared.json"));
    assert.ok(replacement.ready);
    assert.notEqual(replacement.source, artifact.source);
    assert.notEqual(replacement.packages["pi-better-server"].integrity, artifact.packages["pi-better-server"].integrity);
    assert.deepEqual(replacement.pi, artifact.pi);
    const code = "src/runtime/domain/subagents/managed-launch-host.domain.mjs";
    const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");
    const before = hash(join(agent, "npm/node_modules/pi-better-server", code));
    installPackages(nextGeneration, replacement, "compatible-install.log");
    const after = hash(join(agent, "npm/node_modules/pi-better-server", code));
    assert.notEqual(after, before);
    launchingArtifact = replacement;
    report.investigation.compatibleGeneration = { source: replacement.source, packages: replacement.packages, file: code, before, after };
  }
  if (crashInvestigation || lateInvestigation) writeFileSync(join(project, "hold-first-claimant"), "hold");
  let reopened = foreground(0, "owner-reopened");
  await reopened.ready;
  await reopened.verify();
  let former;
  if (crashInvestigation || lateInvestigation) {
    stage = lateInvestigation ? "investigation-late-result" : "investigation-claimant-crash";
    const entered = join(project, "entered-crash");
    await until("first claimant worker reached the scripted model gate", () => existsSync(entered));
    function claim() {
      const reader = new DatabaseSync(database, { readOnly: true });
      try { return reader.prepare("SELECT fence, owner, status FROM supervisor_work WHERE id=?").get(id); }
      finally { reader.close(); }
    }
    const before = claim();
    assert.equal(before.status, "running");
    const formerPid = reopened.child.pid;
    const workerPid = Number(readFileSync(entered, "utf8"));
    const race = { formerPid, workerPid, before };
    if (lateInvestigation) {
      report.investigation.offline.late = race;
      former = reopened;
      writeFileSync(join(project, "release-crash"), "complete the original worker");
      const marker = join(root, "late-result-entered.json");
      race.resultBarrier = await until("former claimant reached the completed result", () => existsSync(marker) && json(marker));
      assert.equal(race.resultBarrier.pid, formerPid);
    } else {
      report.investigation.offline.crash = { ...race, crashedPid: formerPid };
      await reopened.crash();
    }
    save();
    reopened = foreground(0, "owner-successor");
    await reopened.ready;
    await reopened.verify();
    const successor = await until("successor fenced the original claim", () => {
      const after = claim();
      return after.fence > before.fence && after.owner !== before.owner && after;
    }, 20000);
    Object.assign(report.investigation.offline.late ?? report.investigation.offline.crash, { successorPid: reopened.child.pid, successor });
    save();
    if (crashInvestigation) writeFileSync(join(project, "release-crash"), "release");
  }
  const reopenedApi = await installedConsole(reopened, 0);
  if (nextGeneration) {
    const recorded = await reopenedApi("event-detail", { ...scope, eventId: finding.id });
    assert.deepEqual(recorded.investigation, finding.investigation);
    assert.equal(recorded.nextCheck.id, id);
    assert.equal(recorded.delivery.receipt.entryId, approved.receipt.entryId);
    report.investigation.compatibleGeneration.observedPriorReceipt = recorded.delivery.receipt.entryId;
  }
  const followUp = await until("installed follow-up after every host was offline", async () => {
    const row = await reopenedApi("event-detail", { ...scope, eventId: id });
    return row.diagnosis && (!former || row.reviewId || row.work.status !== "ran") && row;
  });
  report.investigation.offline.followUp = followUp;
  assert.equal(followUp.work.status, "ran", JSON.stringify(followUp));
  assert.equal(followUp.investigation?.status, "accepted");
  if (former) {
    const late = report.investigation.offline.late;
    assert.ok(late.resultBarrier.file.includes(`/${followUp.investigation.runId}/`), "Successor accepted the original completed worker");
    writeFileSync(join(root, "release-late-result"), "release former claimant");
    const checks = join(root, "late-result-ownership.jsonl");
    late.refusal = await until("former claimant submitted with its original fence and was refused", () =>
      existsSync(checks) && readFileSync(checks, "utf8").trimEnd().split("\n").map(JSON.parse)
        .find(row => row.pid === late.formerPid && row.id === id && row.owner === late.before.owner && row.fence === late.before.fence));
    assert.equal(late.refusal.owned, false);
    assert.deepEqual(await reopenedApi("event-detail", { ...scope, eventId: id }), followUp);
    await former.close();
  }
  const executions = readFileSync(join(project, "model-runs"), "utf8");
  if (crashInvestigation) {
    assert.match(executions, /^immediate\nfollow-up\n(?:follow-up\n)?$/);
    report.investigation.offline.crash.executions = executions;
  } else assert.equal(executions, "immediate\nfollow-up\n");
  assert.equal(deliveries().length, 1);
  save();
  await reopened.close();
  if (former) {
    stage = "investigation-wrong-branch";
    const { SessionManager } = await import(pathToFileURL(join(piDir, json(join(piDir, "package.json")).exports["."].import)).href);
    const open = () => SessionManager.open(sessions[0].path);
    const session = open();
    const original = session.getBranch();
    const ancestor = original.find(entry => entry.type === "message" && entry.message.role === "user");
    assert.ok(ancestor && ancestor.id !== followUp.branch);
    assert.ok(original.some(entry => entry.id === followUp.branch));
    session.branch(ancestor.id);
    const sibling = session.appendCustomEntry("fixture:sibling-branch", {});
    const wrongBranch = foreground(0, "owner-wrong-branch");
    await wrongBranch.ready;
    await wrongBranch.verify();
    const wrongBranchApi = await installedConsole(wrongBranch, 0);
    await until("same-session sibling branch attached", async () =>
      (await wrongBranchApi("events", { ...scope, includeSubject: true })).coverage === "Owning Pi connected.");
    const draft = await wrongBranchApi("open", { id: followUp.reviewId });
    assert.equal(draft.sessionId, scope.sessionId);
    assert.equal(draft.decision, "pending");
    assert.equal(draft.branch, followUp.branch);
    const refused = await wrongBranchApi("confirm", { id: draft.id, expectedRevision: draft.revision, evidenceRevision: draft.evidenceRevision,
      editedText: "Fixture stale steering must never be appended." });
    assert.equal(refused.decision, "stale");
    assert.equal(refused.receipt, undefined);
    await wrongBranch.close();
    const branch = open().getBranch();
    assert.ok(branch.some(entry => entry.id === sibling));
    assert.ok(!branch.some(entry => entry.id === followUp.branch || entry.id === approved.receipt.entryId));
    assert.deepEqual(deliveries().map(({ id, content }) => ({ id, content })), [{ id: approved.receipt.entryId, content: editedText }]);
    report.investigation.wrongBranch = { sessionId: scope.sessionId, branch: sibling, originalBranch: followUp.branch, decision: refused.decision, deliveries: 0 };
    save();
  }
  stage = "investigation-incompatible";
  const mutation = new DatabaseSync(database);
  try { mutation.exec("UPDATE schema_meta SET value='99' WHERE key='schema_version'"); }
  finally { mutation.close(); }
  const digest = () => createHash("sha256").update(readFileSync(database)).digest("hex");
  const before = digest();
  const incompatible = foreground(0, "owner-incompatible");
  await incompatible.ready;
  const doctor = await incompatible.doctor();
  assert.match(doctor, /execution\.embedded \(embedded-unavailable\)[^\n]*observedSchema=99[^\n]*admission=not-submitted/);
  assert.match(doctor, /execution\.profile[^\n]*unavailable=Supervisor\b/);
  await incompatible.close();
  assert.equal(digest(), before);
  assert.equal(readFileSync(join(project, "model-runs"), "utf8"), executions);
  report.investigation.incompatible = { refusedSchema: 99, databaseUnchanged: true, doctor };
}

async function installedInvestigationMatrix(api, scope, finding, deliveries, approved) {
  const peer = count === 1 ? 0 : 1;
  const unrelatedScope = { ...scope, sessionId: sessions[peer].id };
  // The Console can only confirm via the host with the matching native recipient.
  const unrelatedApi = peer === 0 ? api : await installedConsole(hosts[peer], peer);
  if (peer !== 0) await until("unrelated owner attached", async () =>
    (await unrelatedApi("events", unrelatedScope)).coverage === "Owning Pi connected.");
  const starts = () => hosts.map(host => host.agentStarts());
  const findInvestigation = async (host, consoleApi, ownerScope, instruction, except) => {
    const started = performance.now();
    await host.prompt(instruction);
    const row = await until(instruction, async () => (await consoleApi("events", { ...ownerScope, trigger: "repeated-read" })).events
      .find(item => !except.has(item.id) && item.diagnosis));
    assert.equal(row.work.status, "ran", JSON.stringify(row));
    assert.equal(row.investigation?.status, "accepted");
    assert.deepEqual(row.investigation.evidence.map(({ source, target }) => [source, target]), [["file", "build-map.txt"]]);
    return { row, elapsedMs: performance.now() - started };
  };
  stage = "matrix-unrelated";
  const before = starts();
  const existing = new Set((await unrelatedApi("events", unrelatedScope)).events.map(row => row.id));
  report.windows.unrelated = { start: capture() };
  const unrelated = await findInvestigation(hosts[peer], unrelatedApi, unrelatedScope, "Inspect the unrelated archived build. case=correction", existing);
  assert.notEqual(unrelated.row.subjectId, finding.subjectId);
  const draft = await unrelatedApi("open", { id: unrelated.row.reviewId });
  const editedText = "Inspect only the unrelated fixture build.";
  await unrelatedApi("confirm", { id: draft.id, expectedRevision: draft.revision, evidenceRevision: draft.evidenceRevision, editedText });
  const receipt = await until("unrelated exact receipt", async () => (await unrelatedApi("open", { id: draft.id })).receipt);
  report.windows.unrelated.end = capture();
  const wakes = starts().map((n, index) => n - before[index]);
  assert.deepEqual(wakes, hosts.map((_, index) => Number(index === peer)));
  assert.equal((await api("event-detail", { ...scope, eventId: finding.id })).delivery.receipt.entryId, approved.receipt.entryId);
  const expectedReceipts = hosts.map((_, index) => [
    ...(index === 0 ? [{ id: approved.receipt.entryId, content: approved.approvedText }] : []),
    ...(index === peer ? [{ id: receipt.entryId, content: editedText }] : []),
  ]);
  const assertReceipts = () => assert.deepEqual(hosts.map((_, index) => deliveries(index).map(({ id, content }) => ({ id, content }))), expectedReceipts);
  assertReceipts();
  report.investigation.matrix = { unrelated: { ...unrelated, owner: unrelatedScope, receipt, wakes, expectedReceipts } };
  save();

  stage = "matrix-burst-setup";
  const due = Date.now() + 16000;
  writeFileSync(join(project, "check-due"), String(due));
  const previous = new Set((await api("events", scope)).events.map(row => row.id));
  const parents = [];
  for (const instruction of ["Check the earlier build. case=burst", "Check the current burst build. case=burst"]) {
    const { row } = await findInvestigation(hosts[0], api, scope, instruction, previous);
    previous.add(row.id);
    assert.equal(row.nextCheck.status, "queued");
    assert.equal(row.nextCheck.due, due);
    parents.push(row);
  }
  assert.notEqual(parents[0].subjectId, parents[1].subjectId);
  const expected = ["cancelled", "ran"];
  const checks = parents.map(row => row.nextCheck.id);
  const beforeBurst = starts();
  report.investigation.matrix.burst = { due, parents, checks, expected };
  save();
  stage = "matrix-burst";
  assert.ok(Date.now() < due);
  await delay(Math.max(0, due - Date.now() - 500));
  report.windows.dueBurst = { start: capture() };
  assert.ok(report.windows.dueBurst.start.at < due, "burst capture must begin before the common deadline");
  const results = await Promise.all(checks.map(id => until(`due disposition ${id}`, async () => {
    const row = await api("event-detail", { ...scope, eventId: id });
    return !["queued", "running"].includes(row.work?.status) && { row, observedAt: Date.now() };
  })));
  report.windows.dueBurst.end = capture();
  assert.deepEqual(results.map(({ row }) => row.work.status), expected);
  assert.deepEqual(results.map(({ row }) => row.investigation?.status), [undefined, "accepted"]);
  assert.equal(new Set([...parents.map(row => row.investigation.runId), results[1].row.investigation.runId]).size, 3);
  assert.deepEqual(starts(), beforeBurst);
  assertReceipts();
  Object.assign(report.investigation.matrix.burst, { results, wakes: starts().map((n, i) => n - beforeBurst[i]) });
  const modelRuns = readFileSync(join(project, "matrix-model-runs.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const runIds = [finding, unrelated.row, ...parents, results[1].row].map(row => row.investigation.runId);
  assert.equal(new Set(runIds).size, 5, "Each accepted decision must have its own managed run");
  assert.deepEqual(modelRuns.map(({ sessionId, followUp }) => [sessionId, followUp]), [
    [scope.sessionId, false], [unrelatedScope.sessionId, false], [scope.sessionId, false], [scope.sessionId, false], [scope.sessionId, true],
  ]);
  assert.equal(new Set(modelRuns.map(row => row.pid)).size, runIds.length);
  report.investigation.matrix.modelRuns = await until("lifetime CPU for every managed model process", () => {
    const runs = modelRuns.map((row, index) => {
      const path = join(samples, `${row.pid}-0.jsonl`);
      if (!existsSync(path)) return;
      const log = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
      const final = log.at(-1);
      if (final.final && final.cpu) return { ...row, runId: runIds[index], firstAt: log[0].at, endedAt: final.at, cpu: final.cpu };
    });
    return runs.every(Boolean) && runs;
  });
  for (const [name, index] of [["investigation", 0], ["unrelated", 1], ["dueBurst", 4]]) {
    const worker = report.investigation.matrix.modelRuns[index];
    const { start, end } = report.windows[name];
    assert.ok(start.at <= worker.firstAt && worker.endedAt <= end.at, `Managed worker escaped ${name} window`);
  }
}

function supervisorCounters() {
  const result = { fullReviewList: {}, targetedReviewRead: {}, recipientRevisionRead: {}, sharedDirectoryEvents: {},
    walCallbacks: 0, recipientHintCallbacks: 0, executionOwnerProbes: 0 };
  for (const name of readdirSync(samples)) {
    const text = readFileSync(join(samples, name), "utf8");
    const row = text.trimEnd().split("\n").at(-1);
    let detail;
    try { detail = JSON.parse(row).detail; } catch { continue; }
    if (!detail) continue;
    for (const key of ["fullReviewList", "targetedReviewRead", "recipientRevisionRead", "sharedDirectoryEvents"]) {
      for (const [id, count] of Object.entries(detail[key])) result[key][id] = (result[key][id] ?? 0) + count;
    }
    result.walCallbacks += detail.walCallbacks;
    result.recipientHintCallbacks += detail.recipientHintCallbacks;
    result.executionOwnerProbes += detail.executionOwnerProbes;
  }
  return result;
}

async function selectedSupervisorWorkload(npm) {
  const selected = sessions.filter(session => session.selected);
  const recipientRoot = mode === "embedded" ? join(agent, "embedded-shared-background-v1") : agent;
  report.supervisor.attachments = await until("selected Supervisor recipient writer fences", () =>
    selectedRecipientFences(join(recipientRoot, "catalog-host-admission"), project, selected), 8000);
  report.supervisor.before = supervisorCounters();
  const turns = hosts.map(host => host.agentStarts());
  await mixedWorkload(3);
  await delay(500);
  report.supervisor.after = supervisorCounters();
  report.supervisor.modelTurns = hosts.map((host, index) => host.agentStarts() - turns[index]);
  assert.deepEqual(report.supervisor.modelTurns.slice(1), Array(count - 1).fill(0), "Background writes caused an unrelated model turn");
  save();
  if (supervisorPeerCount) {
    assert.deepEqual(report.supervisor.after.fullReviewList, report.supervisor.before.fullReviewList, "Unrelated Background writes caused a full review read");
    assert.equal(report.supervisor.after.recipientHintCallbacks, report.supervisor.before.recipientHintCallbacks, "Unrelated Background writes caused a recipient hint");
  }
  const target = selected[0], observation = target.observation;
  const reviewTurns = hosts.map(host => host.agentStarts());
  const { store } = await openFixtureStore(npm);
  try {
    const journal = store.supervisorEvents(), reviews = store.supervisorReviews();
    const row = journal.record({ workspace: project, sessionId: target.id }, observation);
    const originalText = "Inspect the synthetic task result.";
    const draft = journal.diagnose(row, "Draft ready", { originalText, verification: "One native Supervisor message" });
    const review = reviews.getById(draft.reviewId);
    const approvedText = editedSupervisorReceipt ? "Inspect the synthetic worker's result.\nRecord the exit status." : originalText;
    const started = performance.now();
    const confirmed = reviews.decide({ id: review.id, owner: review.owner }, { action: "confirm", expectedReviewRevision: review.revision,
      expectedEvidenceRevision: review.evidenceRevision, current: { outcomeRevision: observation.outcome, evidenceRevision: observation.evidenceRevision },
      ...(editedSupervisorReceipt && { approvedText }) });
    assert.equal(confirmed.delivery.approvedText, approvedText);
    const readDelivery = () => reviews.getById(review.id).delivery;
    const receipt = () => {
      const delivery = readDelivery();
      return delivery.receipt && delivery;
    };
    report.supervisor.liveReceipt = { windowMs: 8000, reviewId: review.id, committed: confirmed.delivery,
      ...(editedSupervisorReceipt && { originalText, approvedText }) };
    let result;
    try {
      result = await until("targeted Supervisor receipt", receipt, report.supervisor.liveReceipt.windowMs);
      report.supervisor.liveReceipt.latencyMs = performance.now() - started;
    } catch (error) {
      if (error.message !== `targeted Supervisor receipt: timed out after ${report.supervisor.liveReceipt.windowMs} ms`) throw error;
      report.supervisor.liveReceipt.miss = error.message;
      report.firstFailure = { stage, error: error.message, evidence: root };
    }
    report.supervisor.liveReceipt.observed = Boolean(result);
    report.supervisor.liveReceipt.delivery = readDelivery();
    if (supervisorPeerCount) await delay(350);
    report.supervisor.liveReceipt.counters = supervisorCounters();
    if (supervisorPeerCount && result) {
      save();
      const before = report.supervisor.after;
      const after = report.supervisor.liveReceipt.counters;
      for (const session of sessions) {
        assert.equal((after.fullReviewList[session.id] ?? 0) - (before.fullReviewList[session.id] ?? 0), Number(session === target), session.id);
        if (session !== target) assert.equal(after.targetedReviewRead[session.id], before.targetedReviewRead[session.id], session.id);
      }
      assert.deepEqual(hosts.map(host => host.agentStarts()), reviewTurns, "Review synchronization started a model turn");
    }
    if (!result) {
      save();
      const index = sessions.indexOf(target);
      await hosts[index].close();
      const recovering = performance.now();
      const replacement = foreground(index, `${index}-reopened`);
      report.supervisor.recovery = { pid: replacement.child.pid, before: supervisorCounters(), windowMs: 8000 };
      try {
        await replacement.ready;
        await replacement.verify();
        result = await until("reopened Supervisor recipient receipt", receipt, report.supervisor.recovery.windowMs);
        report.supervisor.recovery.observed = true;
        report.supervisor.recovery.latencyMs = performance.now() - recovering;
      } finally {
        await delay(300);
        report.supervisor.recovery.delivery = readDelivery();
        report.supervisor.recovery.after = supervisorCounters();
        save();
      }
    }
    assert.equal(result.attempts, 1);
    assert.equal(result.approvedText, confirmed.delivery.approvedText);
    verifySupervisorMessage(sessions.indexOf(target), result);
    report.supervisor.delivery = { id: result.deliveryId, recipient: target.id, attempts: result.attempts, latencyMs: performance.now() - started };
  } finally { store.close(); }
}

async function reopenStoppedRecipient(npm) {
  const prior = json(reopenFrom);
  assert.equal(prior.source, artifact.source);
  assert.deepEqual(prior.packages, artifact.packages);
  assert.deepEqual(prior.pi, artifact.pi);
  assert.ok(prior.mode === mode && prior.scenario === scenario && prior.count === count);
  assert.ok(prior.supervisor.liveReceipt?.miss, "Expected a recorded live receipt miss");
  for (const { pid } of prior.foregrounds) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `Prior fixture PID ${pid} still exists`);
  }
  sessions.push(...prior.supervisor.sessions);
  const { reviewId, delivery: before } = prior.supervisor.liveReceipt;
  const index = sessions.findIndex(({ id }) => id === before.owner.sessionId);
  assert.ok(index >= 0 && sessions[index].selected);
  assert.ok(sessions.every(({ path }) => realpathSync(path).startsWith(`${state}${sep}`)));
  const { store } = await openFixtureStore(npm);
  const reviews = store.supervisorReviews();
  const readDelivery = () => reviews.getById(reviewId).delivery;
  try {
    assert.deepEqual(readDelivery(), before);
    const started = performance.now();
    const replacement = foreground(index, `${index}-reopened`);
    report.supervisor = { sessions, recovery: { from: reopenFrom, before, pid: replacement.child.pid, windowMs: 8000 } };
    save();
    await replacement.ready;
    await replacement.verify();
    const delivery = await until("reopened Supervisor recipient receipt", () => {
      const current = readDelivery();
      return current.receipt && current;
    }, report.supervisor.recovery.windowMs);
    report.supervisor.recovery.latencyMs = performance.now() - started;
    assert.equal(delivery.attempts, 1);
    verifySupervisorMessage(index, delivery);
  } finally {
    if (report.supervisor) {
      await delay(300);
      report.supervisor.recovery.after = readDelivery();
      report.supervisor.recovery.counters = supervisorCounters();
      save();
    }
    store.close();
  }
}

function verifySupervisorMessage(index, delivery) {
  for (const [position, session] of sessions.entries()) {
    const entries = readFileSync(session.path, "utf8").trimEnd().split("\n").map(JSON.parse).filter(entry =>
      entry.customType === "pi-better-harness:supervisor-delivery" && entry.details?.deliveryId === delivery.deliveryId);
    assert.deepEqual(entries.map(entry => ({ id: entry.id, content: entry.content })),
      position === index ? [{ id: delivery.receipt?.entryId, content: delivery.approvedText }] : []);
  }
}

function foreground(index, label = String(index)) {
  const args = [pi, "--mode", "rpc", "--provider", "fake", "--model", "fake-1", "-e", fake];
  if (sessions[index]) args.push("--session", sessions[index].path);
  if (investigation) args.push("-e", fileURLToPath(new URL("./installed-investigation-console.ts", import.meta.url)));
  if (directObservation) args.push("--no-extensions", "-e", join(agent, "npm/node_modules/pi-better-harness/extensions/runtime-generation/index.ts"));
  const lightweight = (mode === "daemon" || count >= 16) && index !== 0;
  if (lightweight) args.push("-e", modeProbe);
  const log = join(root, `pi-${label}.jsonl`), stderr = join(root, `pi-${label}.stderr`);
  const started = performance.now();
  const foregroundEnv = { ...env, ...(lateInvestigation && label === "owner-reopened" && { PI_BASELINE_LATE_RESULT_DIRECTORY: root }),
    ...(investigationReview && { PI_BASELINE_INVESTIGATION_REVIEW: "1" }) };
  const child = spawn(process.execPath, args, { cwd: project, env: foregroundEnv, stdio: ["pipe", "pipe", "pipe"] });
  const foregroundArtifact = launchingArtifact;
  const proof = { pid: child.pid, command: process.execPath, args, cwd: project, log, stderr };
  report.foregrounds.push(proof);
  const events = [];
  let sequence = 0, exit, closing;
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
    const execution = await find(name, event => event.type === "tool_execution_start" && event.toolName === name, after);
    const result = await find(name, event => event.type === "tool_execution_end" && event.toolName === name, after);
    assert.equal(result.data.isError, false, JSON.stringify(result.data));
    await find("agent_settled", event => event.type === "agent_settled", after);
    return { result: result.data.result, ms: result.at - start, phases: {
      promptAt: performance.timeOrigin + start, toolStartAt: performance.timeOrigin + execution.at,
      toolEndAt: performance.timeOrigin + result.at, beforeToolMs: execution.at - start, toolMs: result.at - execution.at,
    } };
  }
  async function doctor() {
    const after = events.length;
    await rpc("prompt", { message: "/harness-doctor" });
    const { data } = await find("Runtime Doctor", event => event.type === "extension_ui_request" && event.method === "notify" &&
      event.message?.includes("Runtime Doctor"), after);
    return data.message;
  }
  async function verify(deadline = performance.now() + 15000) {
    const after = events.length;
    if (lightweight) {
      const prefix = "baseline-mode ";
      await rpc("prompt", { message: "/baseline-mode" });
      const { data } = await find("installed process mode", event => event.type === "extension_ui_request" && event.method === "notify" &&
        event.message?.startsWith(prefix), after);
      proof.modeReport = JSON.parse(data.message.slice(prefix.length));
      const modes = ["backgroundTasks", "subagents"].map(component => proof.modeReport.find(mode => mode.component === component)?.backend);
      if (modes.includes(undefined) && performance.now() < deadline) {
        await delay(250);
        return verify(deadline);
      }
      assert.deepEqual(modes, [expected, expected], data.message);
      return;
    }
    const message = await doctor();
    const rows = message.split("\n");
    proof.doctor = rows.filter(row => row.includes("execution.process") || row.includes("execution.embedded") || row.includes("execution.profile"));
    const observed = proof.doctor.find(row => row.includes("execution.process.background-tasks"));
    if (proof.doctor.some(row => row.includes("execution.profile (pending)")) && performance.now() < deadline) {
      await delay(250);
      return verify(deadline);
    }
    assert.match(observed ?? "", new RegExp(`\\bbackend=${expected}\\b`), message);
    const subagents = proof.doctor.find(row => row.includes("execution.process (process-mode)"));
    assert.match(subagents ?? "", new RegExp(`\\bbackend=${expected}\\b`), message);
    if (mode === "embedded") {
      const embedded = proof.doctor.find(row => row.includes("execution.embedded (embedded-shared)"));
      assert.match(embedded ?? "", new RegExp(`\\bpid=${child.pid}\\b`), message);
      assert.match(embedded, new RegExp(`\\bserverVersion=${foregroundArtifact.packages["pi-better-server"].version}\\b`));
      if (foregroundArtifact.embeddedServerIdentity !== undefined) {
        assert.equal(embedded.match(/\bserverIdentity=(\S+)/)?.[1], foregroundArtifact.embeddedServerIdentity,
          `Runtime Doctor must identify the prepared Embedded Server package. See ${log}`);
      }
    }
  }
  const host = { child, proof, verify, doctor, tool, prompt: message => rpc("prompt", { message }), agentStarts: () => events.filter(({ data }) => data.type === "agent_start").length,
    eventCount: () => events.length,
    completionsSince: after => events.slice(after).flatMap(({ data, at }) => data.type === "message_start" &&
      data.message?.customType === "background-completion-batch" ? [{ message: data.message, at }] : []),
    get ready() { return rpc("get_state", {}, 105000).then(reply => {
      proof.startupMs = reply.at - started;
      if (directObservation) proof.sessionId = reply.data.data.sessionId;
      if (sessions[index]) assert.equal(reply.data.data.sessionId, sessions[index].id);
    }); },
    crash() { return closing ??= (async () => {
      assert.ok(child.kill("SIGKILL"), `Failed to crash fixture PID ${child.pid}`);
      proof.exit = await exited;
      assert.deepEqual(proof.exit, { code: null, signal: "SIGKILL" });
    })(); },
    close() { return closing ??= (async () => {
      const began = performance.now();
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        proof.exit = await exited;
        proof.exitMs = performance.now() - began;
        assert.deepEqual(proof.exit, { code: 0, signal: null }, `PID ${child.pid} exceeded graceful shutdown or failed. See ${stderr} and ${log}`);
      }
      finally { clearTimeout(kill); }
    })(); } };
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
  const processes = processRows?.filter(row => owned.has(row.pid)) ?? null;
  if (process.platform === "linux") for (const row of processes) {
    try {
      const stats = readFileSync(`/proc/${row.pid}/smaps_rollup`, "utf8");
      const kib = field => Number(stats.match(new RegExp(`^${field}:\\s+(\\d+) kB$`, "m"))?.[1]);
      const pss = kib("Pss"), privateMemory = kib("Private_Clean") + kib("Private_Dirty");
      if (Number.isFinite(pss) && Number.isFinite(privateMemory)) {
        row.pssKiB = pss;
        row.privateKiB = privateMemory;
      } else row.memoryError = "smaps_rollup fields unavailable";
    } catch (error) { row.memoryError = error.code ?? String(error); }
  }
  return { at, processes, ...(investigationMatrix && { load: loadavg() }) };
}

function launchStagedDaemon(npm) {
  const manifest = realpathSync(daemonManifest);
  const releaseRoot = dirname(manifest);
  const { build, node, entrypoint } = json(manifest);
  const require = createRequire(join(npm, "node_modules/pi-better-harness/package.json"));
  const background = dirname(require.resolve("pi-better-background-tasks/package.json"));
  const pin = json(join(background, "runtime-client/artifacts",
    `${process.platform}-${process.arch}.json`)).build;
  assert.equal(build.contentId, pin.contentId, "Staged daemon release must match the installed Background package pin");
  for (const path of [node, entrypoint]) {
    const childPath = relative(releaseRoot, realpathSync(path));
    assert.ok(childPath && childPath !== ".." && !childPath.startsWith(`..${sep}`) && !isAbsolute(childPath));
  }
  const args = [entrypoint, "--agent", "pi"];
  const log = join(root, "daemon.log");
  report.daemonLaunch = { command: node, args, cwd: transport, log, build };
  const fd = openSync(log, "w", 0o600);
  try {
    const child = spawn(node, args, { cwd: transport, env, stdio: ["ignore", fd, fd] });
    child.on("error", error => { report.daemonLaunch.error = String(error); });
    child.on("exit", (code, signal) => { report.daemonLaunch.exit = { code, signal }; });
  } finally { closeSync(fd); }
}

function verifiedDaemon() {
  const owner = inspectDaemonOwner(transport);
  return owner.status === "live" && ownerIdentityVerified(owner.owner);
}

function installPackages(input, expectedArtifact, logName) {
  const npm = join(agent, "npm");
  mkdirSync(npm, { mode: 0o700, recursive: true });
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(join(input, "npm", name), join(npm, name));
  const tarballs = join(agent, "tarballs");
  rmSync(tarballs, { force: true });
  symlinkSync(join(input, "tarballs"), tarballs, "junction");
  const log = join(root, logName);
  const args = ["ci", "--offline", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund"];
  const fd = openSync(log, "w", 0o600);
  try {
    execFileSync("npm", args, { cwd: npm, env: { ...env, NODE_OPTIONS: "", npm_config_userconfig: join(root, "npmrc"),
      npm_config_globalconfig: join(root, "global-npmrc") }, stdio: ["ignore", fd, fd], timeout: 30000 });
  } catch (error) { throw new Error(`${error.message}\n${readFileSync(log, "utf8").slice(-2500)}`, { cause: error }); }
  finally { closeSync(fd); }
  if (nextGeneration || investigationMatrix) {
    const lock = json(join(npm, "node_modules/.package-lock.json")).packages;
    for (const [name, expected] of Object.entries(expectedArtifact.packages)) {
      assert.equal(lock[`node_modules/${name}`].integrity, expected.integrity);
    }
  }
  return { command: "npm", args, cwd: npm, log };
}

async function measure() {
  save();
  if (mode === "daemon") {
    if (process.platform !== "win32") assert.ok(Buffer.byteLength(join(transport, "pi-server.sock")) <= 103, "Use a private, unused transport directory with a shorter absolute path");
    mkdirSync(transport, { mode: 0o700 });
    ownsTransport = true;
    if (nodeArchive) {
      const name = basename(nodeArchive);
      assert.match(name, /^node-v[\w.]+-[\w-]+-[a-f0-9]{64}\.(?:tar\.(?:gz|xz)|zip)$/);
      const cache = join(agent, "managed-runtime");
      mkdirSync(cache, { mode: 0o700 });
      copyFileSync(nodeArchive, join(cache, name));
    }
  }
  stage = "install-fixture";
  const npm = join(agent, "npm");
  if (reopenFrom) {
    stage = "supervisor-reopen";
    return reopenStoppedRecipient(npm);
  }
  report.install = installPackages(prepared, artifact, "install.log");
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:pi-better-harness"],
    piBetterHarness: { runtime: { executionMode: { embedded: "auto", daemon: "managed", direct: "direct" }[mode] },
      ...(scenario === "supervisor" && await supervisorSettings()), ...(investigation && await investigationSettings()) } }));
  if (scenario === "historical") {
    stage = "seed-history";
    save();
    await prepareHistory(npm);
  }
  if (daemonManifest) {
    stage = "daemon-prelaunch";
    launchStagedDaemon(npm);
    save();
    await until("verified staged daemon transport", () => {
      assert.ok(!report.daemonLaunch.error && !report.daemonLaunch.exit, JSON.stringify(report.daemonLaunch));
      return verifiedDaemon();
    }, 10000);
  }
  stage = "startup";
  const first = mode === "daemon" && !daemonManifest ? 1 : count;
  const ready = Array.from({ length: first }, (_, index) => foreground(index).ready);
  save();
  await Promise.all(ready);
  if (mode === "daemon" && !daemonManifest) {
    stage = "daemon-startup";
    save();
    await until("verified daemon transport", verifiedDaemon, 40000);
    await hosts[0].verify();
    const peers = Array.from({ length: count - 1 }, (_, index) => foreground(index + 1).ready);
    save();
    await Promise.all(peers);
  }
  stage = "effective-mode";
  save();
  // Bound concurrent diagnostics and keep them outside the measured window.
  for (let index = 0; index < hosts.length; index += 4) {
    if (!directObservation) await Promise.all(hosts.slice(index, index + 4).map(host => host.verify()));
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
  const toolHosts = scenario === "supervisor" ? hosts.slice(0, 1) : hosts;
  await Promise.all(toolHosts.map(async host => {
    const first = await host.tool("bg_task_list", {});
    if (directObservation) assert.equal(first.result.details.executionMode, "direct");
    host.proof.firstToolMs = first.ms;
    host.proof.firstToolPhases = first.phases;
  }));
  if (directObservation) {
    stage = "direct-observation";
    const [owner, observer] = hosts;
    const launched = await owner.tool("bg_task_spawn", { argv: [process.execPath, "-e", "process.exit(0)"], shell: false, callback: false });
    const id = launched.result.details.id;
    assert.match(id, /^bg_direct_/);
    const observed = await until("Direct peer observed terminal task", async () => {
      const { result } = await observer.tool("runtime_task_observe", { id });
      return result.details.status === "succeeded" && result.details;
    });
    assert.deepEqual(observed, { version: 1, id, workspace: project, sessionId: owner.proof.sessionId, status: "succeeded", exitCode: 0 });
    assert.notEqual(observer.proof.sessionId, owner.proof.sessionId);
    report.directObservation = { observed, observerSessionId: observer.proof.sessionId };
  }
  if (scenario !== "idle") {
    stage = `${scenario}-workload`;
    save();
    if (investigation) await installedInvestigation();
    else if (scenario === "supervisor") await selectedSupervisorWorkload(npm);
    else await mixedWorkload(scenario === "historical" ? 11 : scenario === "owner-observation" ? 1 : 3);
  }
}

try {
  await measure();
  report.verified = !report.firstFailure;
} catch (error) {
  const failure = { stage, error: String(error.stack ?? error), evidence: root };
  if (report.firstFailure) report.followupFailure = failure;
  else report.firstFailure = failure;
} finally {
  stage = "cleanup";
  save();
  if (investigation) for (const [index] of sessions.entries()) rmSync(consoleFile(index), { force: true });
  if ((crashInvestigation || lateInvestigation) && !existsSync(join(project, "release-crash"))) writeFileSync(join(project, "release-crash"), "cleanup");
  if (lateInvestigation && !existsSync(join(root, "release-late-result"))) writeFileSync(join(root, "release-late-result"), "cleanup");
  if (investigationReview) for (const name of ["supervisor-live-tool", "supervisor-live-append"])
    if (!existsSync(join(root, `${name}.release`))) writeFileSync(join(root, `${name}.release`), "cleanup");
  if (scenario !== "idle" && !reopenFrom && !existsSync(gate)) {
    try { writeFileSync(gate, "release", { mode: 0o600 }); }
    catch (error) { report.cleanupFailures.push(String(error)); }
  }
  for (let index = 0; index < hosts.length; index += shutdownBatch) {
    const results = await Promise.allSettled(hosts.slice(index, index + shutdownBatch).map(host => host.close()));
    for (const result of results) {
      if (result.status === "rejected") report.cleanupFailures.push(String(result.reason));
    }
    save();
  }
  if (ownsTransport) {
    try {
      const daemonLog = join(transport, "daemon.log");
      if (existsSync(daemonLog)) copyFileSync(daemonLog, join(root, "daemon.log"));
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
  if (report.ownerObservation?.completedMs !== undefined) {
    try { verifyOwnerObservation(report.ownerObservation); }
    catch (error) {
      const failure = { stage: "owner-observation-telemetry", error: String(error.stack ?? error), evidence: samples };
      if (report.firstFailure) report.followupFailure = failure;
      else report.firstFailure = failure;
      report.verified = false;
    }
  }
  report.verified = !report.firstFailure && report.cleanupFailures.length === 0;
  stage = "finished";
  save();
}
if (report.firstFailure || report.cleanupFailures.length) {
  console.error(report.firstFailure ?? report.cleanupFailures);
  process.exitCode = 1;
}
