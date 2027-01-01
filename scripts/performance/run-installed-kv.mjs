import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { arch, cpus, freemem, release, totalmem } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectDaemonOwner, ownerIdentityVerified } from "../../packages/pi-better-server/src/daemon-owner.ts";
import { launchPi, until, workerReady } from "./installed-kv-host.mjs";
import { installedKvBackends, installedKvContext, installedKvDeadlines, installedKvManifest, installedKvProviders } from "./installed-kv-manifest.mjs";
import { startEngine } from "./kv-engine.mjs";
import { validateTrial } from "./kv-measurement.mjs";
import { assertPrefix, enginePrompt, requestDigests, requestParts, sha256, toolNames } from "./kv-prefix.mjs";
import { reply } from "./kv-session.mjs";

const [input, output, mode, api, scenario = "long", measurement = "measured"] = process.argv.slice(2);
assert.ok(input && output && Object.hasOwn(installedKvBackends, mode) && installedKvProviders.includes(api) &&
  ["restart", "long", "peers1", "peers16", "automatic", "oneShot", "subagent", "reconnect", "omitCompaction"].includes(scenario) &&
  (scenario !== "reconnect" || mode === "daemon") &&
  (measurement === "structure" || ["measured", "tokenize"].includes(measurement) && ["restart", "long"].includes(scenario)),
"Usage: node run-installed-kv.mjs PREPARED NEW_OUTPUT embedded|direct|daemon PROVIDER [long|restart|peers1|peers16|automatic|oneShot|subagent|reconnect|omitCompaction] [measured|structure|tokenize]");
const peerCount = { peers1: 1, peers16: 16 }[scenario] ?? 0;
const expected = installedKvManifest(mode, api, scenario);
const cache = process.env.PI_KV_CACHE;
assert.ok(measurement === "structure" || cache, "Set PI_KV_CACHE to the pinned engine cache");
const work = resolve(output), prepared = resolve(input);
const agent = join(work, "agent"), cwd = join(work, "project");
const parse = path => JSON.parse(readFileSync(path, "utf8"));
const artifact = parse(join(prepared, "prepared.json"));
assert.ok(artifact.ready && /^[a-f0-9]{40}$/.test(artifact.source), "Expected an installed artifact with a full source SHA");
if (process.env.PI_KV_SHA) assert.equal(artifact.source, process.env.PI_KV_SHA, "Wrong installed candidate SHA");
const npm = join(prepared, "npm"), piRoot = join(prepared, "pi", "node_modules", "@earendil-works", "pi-coding-agent");
const pi = join(piRoot, parse(join(piRoot, "package.json")).bin.pi);
const dependencyDigests = Object.fromEntries(["pi", "npm"].map(dir => [dir, sha256(readFileSync(join(prepared, dir, "package-lock.json")))]));
mkdirSync(work, { mode: 0o700 });
const localTransport = join(realpathSync(work), "s");
const privateTransport = mode !== "direct" && Buffer.byteLength(join(localTransport, "pi-server.sock")) > 103;
const transport = privateTransport ? mkdtempSync(join(realpathSync("/tmp"), "pi-installed-kv-")) : localTransport;
for (const dir of [agent, cwd, ...(privateTransport ? [] : [transport]), join(work, "home"), join(work, "tmp")]) mkdirSync(dir, { mode: 0o700 });
const started = performance.now();
const report = { version: 1, case: expected.trial, sha: artifact.source, hostMode: mode, executor: "native-agent-session",
  provider: api, scenario, measurement, status: "failed", expected, dependencyDigests, packages: artifact.packages, pi: artifact.pi,
  machine: { platform: process.platform, arch: arch(), release: release(), node: process.version, cpus: cpus().length,
    cpuModel: cpus()[0]?.model, totalMemoryBytes: totalmem(), availableMemoryAtStart: freemem() },
  hosts: [], turns: [], structuralTurns: [], controls: [], auxiliary: [], recovery: {}, cleanupFailures: [] };
let step = "initialize", engine, previous, planIndex = 0, pending;
const hosts = [];
function save() {
  writeFileSync(join(work, "report.tmp"), JSON.stringify({ ...report, step, wallMs: performance.now() - started }, null, 2) + "\n", { mode: 0o600 });
  renameSync(join(work, "report.tmp"), join(work, "report.json"));
}

function publicFailure(error) {
  const first = String(error.message).split("\n", 1)[0];
  // Provider/SDK exceptions can contain input or command arguments. The peer,
  // backend, prefix and engine diagnostics below contain fixture metadata only.
  if (/^installed (?:direct|embedded|managed) backend unavailable: /.test(first)) return first;
  if (/^[a-z-]+: cached prefix changed at (?:body|headers)[\w.\[\]]+$/.test(first)) return first;
  if (/^(?:llama-server completion (?:header|body) deadline \(\d+ ms\)|initial: expected \d+–\d+ input tokens, got \d+|tokenized input exceeds context or is empty)$/.test(first)) return first;
  if (/^installed-kv-v1\/[a-z\d/-]+: .+$/.test(first)) return first;
  return `${error.name} at ${step}; detailed diagnostics are private`;
}

const requests = [], outputs = [], errors = [];
const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
  try {
    assert.equal(req.url, api === "openai-responses" ? "/v1/responses" : "/v1/chat/completions");
    const request = { body: await json(req), headers: req.headers };
    requests.push(request);
    reply(res, api, requests.length, outputs.shift() ?? {}, { streamText: true });
  } catch (error) {
    errors.push(error.message);
    res.destroy();
  }
});
const env = { PATH: `${join(prepared, "pi", "node_modules", ".bin")}${delimiter}${process.env.PATH}`,
  HOME: join(work, "home"), TMPDIR: join(work, "tmp"), TMP: join(work, "tmp"), TEMP: join(work, "tmp"), LC_ALL: "C",
  PI_CODING_AGENT_DIR: agent, PI_SERVER_DIR: transport, PI_SERVER_AGENT: "pi",
  PI_OFFLINE: "1", npm_config_offline: "true", npm_config_cache: process.env.npm_config_cache,
};
const worker = { directory: join(agent, "kv-worker"), entered: join(cwd, "subagent-entered"),
  release: join(cwd, "subagent-release"), defaultMarker: join(cwd, "subagent-default") };
if (peerCount) {
  env.PI_KV_COUNTER_DIR = join(work, "counters");
  env.PI_KV_RELEASE_GATE = join(work, "release-worker");
  mkdirSync(env.PI_KV_COUNTER_DIR);
  env.NODE_OPTIONS = `--import=${new URL("./installed-kv-counters.mjs", import.meta.url).href}`;
}

function configure() {
  const port = server.address().port;
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: { api,
    baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "offline-fixture",
    models: [{ id: "local", name: "Local", contextWindow: installedKvContext, maxTokens: 1024 }] } } }), { mode: 0o600 });
  let subagents;
  if (scenario === "subagent") {
    mkdirSync(worker.directory);
    symlinkSync(join(prepared, "pi", "node_modules"), join(worker.directory, "node_modules"), "dir");
    const provider = join(worker.directory, "provider.ts"), defaults = join(worker.directory, "defaults.mjs");
    copyFileSync(fileURLToPath(new URL("../../packages/pi-better-server/test/support/subagent-offline-model.ts", import.meta.url)), provider);
    writeFileSync(defaults, `import { writeFileSync } from "node:fs"; export default () => writeFileSync(${JSON.stringify(worker.defaultMarker)}, String(process.pid));\n`);
    Object.assign(env, { LAUNCH_WORKSPACE: cwd, LAUNCH_ENTERED: worker.entered, LAUNCH_RELEASE: worker.release });
    writeFileSync(join(agent, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline-fixture" } }), { mode: 0o600 });
    subagents = { defaultTools: "read", defaultExtensions: [defaults], providerExtensions: { openai: provider } };
  }
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:pi-better-harness"],
    retry: { enabled: false }, cacheWarming: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 32 },
    piBetterHarness: { runtime: { executionMode: { embedded: "auto", daemon: "managed", direct: "direct" }[mode] },
      goal: { version: 1, autoContinue: false }, subagents, ...(scenario === "automatic" && { dynamicWorkflow: "on" }) },
  }));
  execFileSync("git", ["init", "--quiet", "--template="], { cwd, env });
}

async function startPi(sessionFile) {
  const fd = openSync(join(work, `pi-${hosts.length}.stderr`), "w", 0o600);
  const args = ["--mode", "rpc", "--provider", "fixture", "--model", "local", "-e",
    fileURLToPath(new URL("./installed-kv-probe.mjs", import.meta.url))];
  let host;
  try { host = launchPi({ pi, args, cwd, env, sessionFile, stderr: fd }); }
  finally { closeSync(fd); }
  hosts.push(host);
  const { result: state } = await host.rpc("get_state", {}, 65_000);
  assert.ok(state?.sessionId && state.sessionFile && state.model?.id === "local", "Pi did not open the pinned fixture model and file-backed session");
  const statuses = await host.mode(installedKvBackends[mode]);
  const proof = { pid: host.pid, session: sha256(state.sessionId), sessionFile: sha256(state.sessionFile),
    backend: statuses, readyMs: performance.now() - host.start };
  report.hosts.push(proof);
  return Object.assign(host, { state, proof });
}

async function record(request, host, timing) {
  const planned = expected.turns[planIndex++];
  assert.ok(planned, "unexpected foreground request");
  step = planned.id;
  const digests = requestDigests(request);
  const { max_completion_tokens, max_tokens, max_output_tokens } = request.body;
  report.structuralTurns.push({ turn: planned.id, digests, hostPid: host.pid,
    outputLimits: { max_completion_tokens, max_tokens, max_output_tokens }, ...timing });
  save();
  if (previous && planned.eligibility !== "explicit-change") assertPrefix(previous, request, planned.id, { newHistory: planned.eligibility === "post-compaction" });
  previous = request;
  save();
  if (!engine) return;
  if (measurement === "tokenize") {
    const total = (await engine.tokenize(enginePrompt(request))).length;
    report.structuralTurns.at(-1).tokenizedTotal = total;
    save();
    assert.ok(total + 1 < installedKvContext, "tokenized input exceeds context");
    if (planned.eligibility === "cold") assert.ok(total >= expected.minCold && total <= expected.maxCold, "cold input outside manifest");
    return;
  }
  const observed = await engine.observe(enginePrompt(request), planned.eligibility === "cold" ? expected : undefined, total => {
    report.structuralTurns.at(-1).tokenizedTotal = total;
    save();
  });
  const { engine: kind, engineSha256, modelSha256, context } = engine.identity;
  report.turns.push({ trial: expected.trial, turn: planned.id, eligibility: planned.eligibility, digests,
    engine: kind, engineSha256, modelSha256, context, ...observed, ratio: observed.cache_n / observed.total });
  save();
}

async function conversation(host, action, ids) {
  assert.deepEqual(expected.turns.slice(planIndex, planIndex + ids.length).map(turn => turn.id), ids, "unexpected turn order in fixture");
  const index = requests.length, eventIndex = host.events.length, begin = performance.now();
  step = ids[0];
  const { ackMs } = await action();
  await host.find("agent settled", event => event.type === "agent_settled", eventIndex);
  assert.equal(errors.length, 0, "loopback provider request failed");
  assert.equal(outputs.length, 0, "unconsumed provider output");
  assert.equal(requests.length - index, ids.length, `${step}: unexpected outbound request count`);
  const firstText = host.events.slice(eventIndex).find(({ data }) => data.type === "message_update" && data.assistantMessageEvent?.type === "text_delta");
  assert.ok(firstText || ids.length > 1, `${step}: no Pi text delta`);
  const settled = host.events.slice(eventIndex).find(({ data }) => data.type === "agent_settled");
  const tools = host.events.slice(eventIndex).filter(({ data }) => data.type === "tool_execution_start" || data.type === "tool_execution_end")
    .map(({ data, at }) => ({ name: data.toolName, event: data.type, elapsedMs: at - begin }));
  const timing = { scope: "interaction", ackMs, ...(firstText && { scriptedFirstTextMs: firstText.at - begin }), elapsedMs: settled.at - begin, tools };
  const captured = requests.slice(index);
  for (const request of captured) await record(request, host, timing);
  return captured.at(-1);
}

const prompt = (host, message, ...ids) => conversation(host, () => host.rpc("prompt", { message }), ids);
function queueTool(name, args) { outputs.push({ tool: { name, arguments: JSON.stringify(args) } }); }
function toolResult(host, from, name) {
  const result = host.events.slice(from).find(({ data }) => data.type === "tool_execution_end" && data.toolName === name)?.data;
  assert.ok(result && !result.isError, `${name}: installed tool operation failed`);
  return result.result;
}
const contains = (request, value) => JSON.stringify(requestParts(request).history).includes(value);

function verifyWake(host, { request, before, offset, id, status }) {
  const deliveries = host.events.slice(offset).filter(({ data }) => data.type === "message_start" &&
    data.message?.customType === "background-completion-batch" && String(data.message.content).includes(id));
  assert.equal(deliveries.length, 1, "expected one callback delivery to the owner");
  const added = requestParts(request).history.slice(requestParts(before).history.length);
  assert.ok(added.some(item => {
    const text = JSON.stringify(item);
    return text.includes(id) && text.includes(`status=${status}`);
  }), "the appended owner request did not contain the identified successful callback");
  return deliveries.length;
}

const idlePeerState = peer => ({ session: peer.proof.session, transcript: sha256(readFileSync(peer.state.sessionFile)),
  modelStarts: peer.events.filter(({ data }) => data.type === "agent_start").length,
  deliveries: peer.events.filter(({ data }) => data.type === "message_start" && data.message?.customType === "background-completion-batch").length });

function counters(phase) {
  return Object.fromEntries(readdirSync(env.PI_KV_COUNTER_DIR).filter(name => name.endsWith(".json"))
    .map(name => { const row = parse(join(env.PI_KV_COUNTER_DIR, name)); return [name, phase ? row[phase] : row]; }));
}

function counterDelta(before, after) {
  return Object.fromEntries(["reads", "bulkReads", "directoryScans", "processStarts"].map(key => [key,
    Object.entries(after).reduce((sum, [id, value]) => sum + value[key] - (before[id]?.[key] ?? 0), 0)]));
}

function completionReads(before, after, host, peers) {
  const peerPids = new Set(peers.map(peer => peer.pid));
  const reads = { owner: {}, peer: {}, other: {} };
  for (const [id, record] of Object.entries(after)) {
    const pid = Number(id.split("-")[0]);
    const counts = reads[pid === host.pid ? "owner" : peerPids.has(pid) ? "peer" : "other"];
    for (const [source, total] of Object.entries(record.readSources)) {
      const increment = total - (before[id]?.readSources[source] ?? 0);
      if (increment) counts[source] = (counts[source] ?? 0) + increment;
    }
  }
  return reads;
}

async function background(host, peers = []) {
  const peerState = () => peers.map(idlePeerState);
  const peersBefore = peerState();
  const afterSetup = peerCount ? counters() : undefined;
  const gate = join(work, "release-worker"), ready = join(work, "worker-ready");
  pending = gate;
  const taskScript = `const fs = require('node:fs'); const [ready, gate] = process.argv.slice(1);
fs.writeFileSync(ready, String(process.pid), { flag: 'wx' }); const until = Date.now() + 120000;
const timer = setInterval(() => { if (fs.existsSync(gate) || Date.now() >= until) { clearInterval(timer);
  if (fs.existsSync(gate)) console.log('installed-kv-result'); else process.exitCode = 1; } }, 20);`;
  const offset = host.events.length;
  queueTool("bg_task_spawn", { name: "installed-kv-completion", shell: false, callback: true, timeout_seconds: 120,
    argv: [process.execPath, "-e", taskScript, ready, gate] });
  await prompt(host, "Start one check and report when it finishes.", "background-launch", "background-launched");
  const launch = toolResult(host, offset, "bg_task_spawn");
  const id = launch.details?.id;
  assert.ok(id, "Background spawn did not return a task ID");
  assert.equal(launch.details.executionMode, installedKvBackends[mode]);
  await until("Background worker entered its barrier", () => existsSync(ready));
  const activeStart = peerCount ? counters() : undefined;
  const idleMs = 1_000;
  if (peerCount) await delay(idleMs);
  const beforeWake = previous;
  const wakeOffset = host.events.length;
  const wake = await conversation(host, async () => { writeFileSync(gate, ""); return {}; }, ["background-wake"]);
  const deliveries = verifyWake(host, { request: wake, before: beforeWake, offset: wakeOffset, id, status: "succeeded" });
  const beforeRelease = peerCount ? counters("beforeRelease") : undefined;
  const afterWake = peerCount ? counters() : undefined;
  const completion = peerCount ? counters("completion") : undefined;
  const maintenance = peerCount ? counters("maintenance") : undefined;
  const resultOffset = host.events.length;
  queueTool("bg_task_log", { id });
  await prompt(host, "Read the exact check result.", "background-result", "background-result-read");
  assert.ok(toolResult(host, resultOffset, "bg_task_log").content.some(item => item.text?.includes("installed-kv-result")), "owner could not retrieve exact task result");
  const peersAfter = peerState();
  assert.deepEqual(peersAfter, peersBefore, "completion triggered an unrelated peer model turn, delivery or transcript write");
  report.background = { pid: Number(readFileSync(ready, "utf8")), task: sha256(id), deliveries, correctResult: true };
  if (peerCount) {
    assert.deepEqual(peerState(), peersBefore, "peer activity after callback settlement");
    assert.ok(Object.keys(afterSetup).length >= peerCount + 1, "missing installed peer instrumentation");
    report.isolation = { peers: peerCount, peersBefore, peersAfter,
      setup: counterDelta({}, afterSetup), admission: counterDelta(afterSetup, activeStart),
      periodic: { wallMs: idleMs, ...counterDelta(activeStart, beforeRelease), readsByRoleAndSource: completionReads(activeStart, beforeRelease, host, peers) },
      completion: { ...counterDelta({}, completion), readsByRoleAndSource: completionReads({}, completion, host, peers) },
      concurrentMaintenance: { ...counterDelta({}, maintenance), readsByRoleAndSource: completionReads({}, maintenance, host, peers) },
      inspection: counterDelta(afterWake, counters()),
      unrelatedModelRequests: 0, unrelatedTranscriptWrites: 0, ownerDeliveries: deliveries };
  }
}

async function subagent(host, peer) {
  const peerBefore = idlePeerState(peer);
  pending = worker.release;
  const from = host.events.length;
  queueTool("subagent_spawn", { name: "installed-kv-subagent", prompt: "Wait for the barrier and verify its result.",
    callback: true, model: "openai/gpt-4.1", tools: "read", skills: [] });
  const before = await prompt(host, "Run one delegated check.", "subagent-launch", "subagent-launched");
  step = "subagent-worker-ready";
  const launch = toolResult(host, from, "subagent_spawn");
  const id = launch.details?.runId;
  assert.ok(launch.details?.launched && id, "Subagent admission did not produce a run ID");
  assert.equal(launch.details.executionMode, installedKvBackends[mode]);
  const proof = await until("Subagent provider and default extension bootstrap", () => workerReady(worker), 25_000);
  assert.equal(proof.model, "gpt-4.1");
  assert.notEqual(proof.pid, host.pid);
  const offset = host.events.length;
  const wake = await conversation(host, async () => { writeFileSync(worker.release, ""); return {}; }, ["subagent-wake"]);
  // Managed assignments publish the durable operation outcome. Local runs publish the Subagent terminal state.
  const deliveries = verifyWake(host, { request: wake, before, offset, id, status: mode === "daemon" ? "succeeded" : "completed" });
  const inspection = host.events.length;
  queueTool("subagent_result", { id });
  await prompt(host, "Read the delegated result.", "subagent-result", "subagent-result-read");
  assert.ok(toolResult(host, inspection, "subagent_result").content.some(item => item.text?.includes("real-worker-bootstrap-complete")),
    "owner could not retrieve the real Subagent result");
  assert.deepEqual(idlePeerState(peer), peerBefore, "Subagent completion affected the peer");
  report.subagent = { workerPid: proof.pid, model: proof.model, task: sha256(id), deliveries, correctResult: true,
    unrelatedModelRequests: 0, unrelatedTranscriptWrites: 0 };
}

const sentinel = "INSTALLED_153K_SENTINEL";
const summary = "Installed KV compacted summary.";
function verifyCompaction(host, before, compacted) {
  const entries = readFileSync(host.state.sessionFile, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  assert.ok(entries.some(row => row.type === "compaction" && row.summary === summary) &&
    contains(compacted, summary) && !contains(compacted, sentinel), "missing persisted compaction or the removed history was resent");
  assertPrefix(before, compacted, "first post-compaction request", { newHistory: true });
}

async function omittedCompaction(host) {
  const before = await prompt(host, `${sentinel} ${"Inventory item ".repeat(100)}`, "initial");
  assert.ok(contains(before, sentinel), "omission control did not contain the old history");
  const after = await prompt(host, "Read the compacted summary.", "omitted-compaction");
  assert.ok(contains(after, sentinel), "omission control lost its original history");
  assert.throws(() => verifyCompaction(host, before, after), /missing persisted compaction or the removed history was resent/);
  report.controls.push({ id: "missing-compaction", rejected: true });
}

async function longTail(host) {
  step = "reload";
  save();
  const beforeReload = requests.length, reloadStart = performance.now();
  await host.rpc("prompt", { message: "/kv-reload" });
  assert.equal(requests.length, beforeReload, "reload sent a model request");
  report.recovery.reloadMs = performance.now() - reloadStart;
  await prompt(host, "Continue after reloading.", "after-reload");
  await background(host);
  await prompt(host, "/goal Inspect the synthetic inventory", "goal-start");
  await host.rpc("prompt", { message: "/goal pause" });
  const paused = await prompt(host, "Explain the current pause.", "paused");
  assert.ok(contains(paused, "is paused"), "Goal pause guidance missing");
  await prompt(host, "/goal resume", "resumed");
  const startCompaction = requests.length;
  const before = previous;
  outputs.push({ text: summary });
  await host.rpc("compact");
  assert.equal(requests.length, startCompaction + 1, "expected one auxiliary compaction request");
  report.auxiliary.push({ kind: "compaction", digests: requestDigests(requests.at(-1)) });
  const compacted = await prompt(host, "Read the compacted summary.", "compacted");
  verifyCompaction(host, before, compacted);
  await prompt(host, "Review what was retained.", "compaction-follow-up");
  await prompt(host, "Check it again.", "compaction-follow-up-two");
}

async function workflow(host, initial) {
  const automatic = scenario === "automatic";
  assert.equal(toolNames(initial).includes("dynamic_workflow"), automatic, "initial workflow tool eligibility");
  const definition = { objective: "Run the checks", criteria: ["Checks passed"],
    steps: [{ id: "build", title: "Build package", output: "Build log" }] };
  let offset = host.events.length;
  queueTool("dynamic_workflow", { action: "define", definition });
  await prompt(host, automatic ? "Plan and execute one workflow." : `/harness-settings dynamic-workflow ${definition.objective}`, "define", "defined");
  const activation = requests[1];
  assert.ok(toolNames(activation).includes("dynamic_workflow"), "workflow tool missing at activation");
  const { history, settings } = requestParts(activation);
  assert.ok(JSON.stringify([settings.instructions, ...history.filter(item => ["system", "developer"].includes(item.role))])
    .includes("<dynamic_workflow>"), "workflow section missing at activation");
  if (!automatic) {
    const { content } = history.findLast(item => item.role === "user");
    const text = typeof content === "string" ? content : content.map(part => part.text).join("\n");
    assert.ok(text === `Plan a dynamic workflow for the current task.\n${definition.objective}`, "unexpected one-shot user input");
  }
  const accepted = toolResult(host, offset, "dynamic_workflow").details?.run;
  assert.equal(accepted?.objective, definition.objective);
  offset = host.events.length;
  queueTool("dynamic_workflow", { action: "submit", step: "build", runId: accepted.id, revision: accepted.revision, result: "Built" });
  await prompt(host, "Record the build.", "submit", "submitted");
  const submitted = toolResult(host, offset, "dynamic_workflow").details?.run;
  assert.equal(submitted?.history.at(-1)?.result, "Built");
  offset = host.events.length;
  queueTool("dynamic_workflow", { action: "finish", runId: accepted.id, revision: submitted.revision,
    evidence: [{ criterion: "Checks passed", result: "Build verified" }] });
  await prompt(host, "Finish the workflow.", "finish", "finished");
  assert.ok(toolResult(host, offset, "dynamic_workflow").details?.run?.evidence);
  const ordinary = await prompt(host, "Explain the result.", "ordinary");
  assert.ok(toolNames(ordinary).includes("dynamic_workflow"), "finishing a workflow removed the named tool");
  if (automatic) assertPrefix(initial, requests[1], "automatic workflow definition");
}

async function warmPeers(count = peerCount) {
  const peers = [];
  for (let i = 0; i < count; i++) {
    const peer = await startPi();
    const index = requests.length, offset = peer.events.length;
    await peer.rpc("prompt", { message: `Independent peer ${i + 1}.` });
    await peer.find("peer warmup settled", event => event.type === "agent_settled", offset);
    assert.equal(requests.length - index, 1, "unexpected peer warmup requests");
    peers.push(peer);
  }
  assert.equal(new Set(peers.map(peer => peer.proof.session)).size, count, "peer sessions were reused");
  return peers;
}

async function reconnect(host) {
  const owner = inspectDaemonOwner(transport);
  assert.ok(owner.status === "live" && ownerIdentityVerified(owner.owner) && owner.owner.pid !== host.pid, "no verified external Managed owner");
  const root = join(agent, "npm", "node_modules", "pi-better-server", "src");
  const { DaemonClient } = await import(pathToFileURL(join(root, "client.ts")).href);
  const { HOSTED_INPUT_CAPABILITY } = await import(pathToFileURL(join(root, "protocol.ts")).href);
  const socket = join(transport, "pi-server.sock");
  const connections = [];
  const connect = async () => {
    const client = await DaemonClient.connect(socket, { signal: AbortSignal.timeout(5_000), hello: { piVersion: artifact.pi.version } });
    connections.push(client);
    assert.ok(client.server.capabilities?.includes(HOSTED_INPUT_CAPABILITY), "installed runtime lacks guarded hosted input");
    return client;
  };
  const events = [];
  const hosted = { pid: owner.owner.pid, events, find: (label, match, offset) =>
    until(label, () => events.slice(offset).find(({ data }) => match(data))) };
  let sessionId;
  try {
    const first = await connect();
    ({ sessionId } = await first.call({ type: "create_session", cwd, model: { provider: "fixture", modelId: "local" } }));
    assert.ok(sessionId, "Managed daemon did not open a hosted session");
    const listen = client => client.onEvent(frame => {
      if (frame.sessionId === sessionId) events.push({ at: performance.now(), data: frame.event });
    });
    listen(first);
    const submitted = { type: "prompt", sessionId, messageId: "kv-reconnect-input", message: "Review the synthetic hosted inventory." };
    let receipt;
    const submit = async (client, command) => {
      const started = performance.now();
      receipt = (await client.call(command)).data;
      return { ackMs: performance.now() - started };
    };
    await conversation(hosted, () => submit(first, submitted), ["initial"]);
    const admitted = receipt;
    assert.ok(admitted, "guarded hosted prompt did not return an admission receipt");
    const history = (await first.call({ type: "get_messages", sessionId })).data.messages;
    const before = (await first.call({ type: "get_state", sessionId })).data;
    const disconnected = new Promise(resolve => first.onClose(resolve));
    const began = performance.now();
    first.close();
    await disconnected;
    await assert.rejects(first.call({ type: "get_state", sessionId }), /connection closed/);
    step = "reconnect";
    const second = await connect();
    const after = (await second.call({ type: "get_state", sessionId })).data;
    assert.equal(after.sessionId, before.sessionId);
    assert.equal(after.runId, before.runId);
    assert.ok(sha256(JSON.stringify((await second.call({ type: "get_messages", sessionId })).data.messages)) === sha256(JSON.stringify(history)),
      "hosted history changed during reconnect");
    const count = requests.length;
    const delivery = await second.getHostedInputReceipt(sessionId, submitted.messageId);
    assert.equal(delivery.messageId, submitted.messageId);
    for (const stage of ["received", "handedToPi", "history"]) {
      assert.equal(delivery[stage]?.status, "confirmed", `missing hosted ${stage} evidence`);
    }
    assert.ok(delivery.history.entryId, "missing hosted history entry ID");
    // A context hook can rewrite the SDK transcript. Preserve the server's
    // uncertainty and check the actual loopback request independently.
    const modelRequest = delivery.modelRequest;
    if (modelRequest.status === "confirmed") {
      assert.ok(modelRequest.requestId && Number.isSafeInteger(modelRequest.messageIndex) && modelRequest.messageIndex >= 0,
        "missing hosted request identifiers");
    } else assert.deepEqual(modelRequest, { status: "unknown" });
    const sent = requestParts(requests[0]).history.filter(item => item.role === "user");
    assert.ok(sent.length === 1 && JSON.stringify(sent[0].content).includes(submitted.message), "hosted input missing from provider request");
    const replay = await second.call({ ...submitted, retryOnly: true });
    assert.deepEqual(replay.data, admitted, "same hosted message ID did not recover its receipt");
    assert.equal(requests.length, count, "receipt recovery replayed the model request");
    report.recovery.reconnect = { ms: performance.now() - began, session: sha256(sessionId), daemonPid: owner.owner.pid,
      receiptRecovered: true, duplicateRequests: 0, delivery: { historyEntry: sha256(delivery.history.entryId),
        modelRequestStatus: modelRequest.status, ...(modelRequest.status === "confirmed" && {
          requestId: sha256(modelRequest.requestId), messageIndex: modelRequest.messageIndex }),
        providerRequest: requestDigests(requests[0]).request } };
    listen(second);
    await second.call({ type: "subscribe", sessionId });
    await conversation(hosted, () => submit(second, { type: "prompt", sessionId, messageId: "kv-reconnect-next",
      message: "Continue the hosted inventory after reconnect." }), ["after-reconnect"]);
    await second.call({ type: "close_session", sessionId });
  } finally {
    for (const client of connections) client.close();
  }
}

// Size against the actual installed provider framing in a disposable session.
// Only the final, independently captured request may enter the inference slot.
async function sizeInventory(host) {
  const unit = "The cat sat on the mat. ";
  const payload = repeats => `${sentinel} ${unit.repeat(repeats)}`;
  if (!engine) return payload(6_500);
  step = "size-input";
  const counts = [1, 101];
  const probe = payload(counts[0]);
  const offset = host.events.length;
  await host.rpc("prompt", { message: probe });
  await host.find("sizing session settled", event => event.type === "agent_settled", offset);
  assert.equal(requests.length, 1, "unexpected sizing request count");
  const original = requests.pop();
  const framed = enginePrompt(original);
  assert.equal(framed.split(probe).length, 2, "expected one inventory in the serialized request");
  const count = async repeats => (await engine.tokenize(framed.replace(probe, payload(repeats)))).length;
  const base = await count(counts[0]);
  const slope = (await count(counts[1]) - base) / (counts[1] - counts[0]);
  assert.ok(slope > 0, "invalid inventory token slope");
  const repeats = Math.round((153_000 - base) / slope) + counts[0];
  assert.ok(repeats > 0 && repeats < 20_000, "inventory outside bounded sizing range");
  const predicted = await count(repeats);
  assert.ok(predicted >= expected.minCold && predicted <= expected.maxCold, "sizing probe outside cold range");
  report.sizing = { base, tokensPerRepeat: slope, repeats, predicted, probeSession: host.proof.session };
  await host.close();
  return payload(repeats);
}

try {
  step = "install-candidate";
  save();
  const installStarted = performance.now();
  const installation = join(agent, "npm");
  mkdirSync(installation, { mode: 0o700 });
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(join(npm, name), join(installation, name));
  symlinkSync(join(prepared, "tarballs"), join(agent, "tarballs"), "dir");
  const installLog = openSync(join(work, "install.log"), "w", 0o600);
  try {
    execFileSync("npm", ["ci", "--offline", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund"], {
      cwd: installation, env: { ...env, NODE_OPTIONS: "", npm_config_userconfig: join(work, "npmrc"), npm_config_globalconfig: join(work, "global-npmrc") },
      timeout: 45_000, stdio: ["ignore", installLog, installLog],
    });
  } finally { closeSync(installLog); }
  const installed = parse(join(installation, "node_modules", ".package-lock.json")).packages;
  for (const [name, { integrity, version }] of Object.entries(artifact.packages)) {
    const entry = installed[`node_modules/${name}`];
    assert.ok(entry?.integrity === integrity && entry.version === version, `installed candidate mismatch for ${name}`);
  }
  report.installMs = performance.now() - installStarted;
  if (mode === "daemon") {
    step = "managed-stage";
    save();
    const fd = openSync(join(work, "managed-stage.log"), "w", 0o600);
    const stageStarted = performance.now();
    try {
      const result = execFileSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./stage-installed-kv-daemon.mjs", import.meta.url)), join(agent, "npm")], {
        env: { ...env, npm_config_offline: "false" }, timeout: 150_000, stdio: ["ignore", "pipe", fd], encoding: "utf8",
      });
      report.managedBuild = JSON.parse(result);
    } finally { closeSync(fd); }
    report.managedStageMs = performance.now() - stageStarted;
    env.PI_SERVER_NODE_VERSION = report.managedBuild.nodeVersion;
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  configure();
  step = "installed-startup";
  save();
  let host = await startPi();
  assert.equal(requests.length, 0, "startup sent a model request");
  const peers = await warmPeers(scenario === "subagent" ? 1 : peerCount);
  if (measurement !== "structure") {
    step = "engine-startup";
    engine = await startEngine({ cache: resolve(cache), work, context: installedKvContext, deadlines: installedKvDeadlines });
    report.engine = engine.identity;
  }
  if (measurement === "measured") {
    step = "erased-slot-control";
    const short = { headers: {}, body: { model: "local", [api === "openai-responses" ? "input" : "messages"]:
      [{ role: "user", content: "Check the fixture." }] } };
    const control = { ...expected, trial: `${expected.trial}/controls`, turns: [{ id: "erased-slot", eligibility: "warm" }] };
    await engine.observe(enginePrompt(short));
    const warm = await engine.observe(enginePrompt(short));
    assert.ok(warm.cache_n > 0, "erase control failed to warm its short input");
    await engine.reset();
    const reading = await engine.observe(enginePrompt(short));
    const row = { ...reading, trial: control.trial, turn: "erased-slot", eligibility: "warm", digests: requestDigests(short),
      engine: engine.identity.engine, engineSha256: engine.identity.engineSha256, modelSha256: engine.identity.modelSha256,
      context: engine.identity.context, ratio: reading.cache_n / reading.total };
    assert.throws(() => validateTrial(control, engine.identity, [row]), /reuse 0 must exceed 0\.95/);
    report.controls.push({ id: "erased-slot", observed: row });
    // The independent candidate starts from an empty slot after the short control.
    await engine.reset();
    save();
  }
  if (scenario === "omitCompaction") {
    await omittedCompaction(host);
  } else if (scenario === "reconnect") {
    await reconnect(host);
  } else if (scenario === "restart" || scenario === "long") {
    const inventory = await sizeInventory(host);
    if (engine) {
      host = await startPi();
      assert.notEqual(host.proof.session, report.sizing.probeSession, "sizing history leaked into the measured session");
      assert.equal(requests.length, 0, "unexpected request before cold input");
    }
    await prompt(host, inventory, "initial");
    step = "restart";
    const before = host, restartStart = performance.now();
    await before.close();
    host = await startPi(before.state.sessionFile);
    assert.notEqual(host.pid, before.pid, "restart must change the Pi process");
    assert.equal(host.state.sessionId, before.state.sessionId, "restart opened the wrong session");
    report.recovery.restartMs = performance.now() - restartStart;
    await prompt(host, "Continue the same inventory after restart.", "after-restart");
    if (scenario === "long") await longTail(host);
  } else {
    const initial = await prompt(host, "Review a synthetic inventory.", "initial");
    if (peerCount) await background(host, peers);
    else if (scenario === "subagent") await subagent(host, peers[0]);
    else await workflow(host, initial);
  }
  assert.equal(planIndex, expected.turns.length, "fixture omitted a planned request");
  if (measurement === "measured") validateTrial(expected, engine.identity, report.turns);
  report.status = measurement === "measured" ? "passed" : measurement === "tokenize" ? "tokenized-only" : "structure-passed";
} catch (error) {
  report.firstFailure = { step, error: publicFailure(error) };
  console.error(`${step}: ${error.message}`);
} finally {
  step = "cleanup";
  save();
  if (pending && !existsSync(pending)) writeFileSync(pending, "");
  const engineCleanup = Promise.allSettled([engine?.close()]);
  for (let i = 0; i < hosts.length; i += 2) {
    const results = await Promise.allSettled(hosts.slice(i, i + 2).map(host => host.close()));
    report.cleanupFailures.push(...results.filter(result => result.status === "rejected").map(result => result.reason.message));
  }
  for (const result of await engineCleanup) if (result.status === "rejected") report.cleanupFailures.push(result.reason.message);
  if (mode === "daemon") {
    try {
      const daemon = inspectDaemonOwner(transport);
      const guardian = inspectDaemonOwner(transport, "guardian-owner");
      assert.ok([daemon, guardian].every(entry => entry.status !== "ambiguous"), "ambiguous fixture runtime owner");
      const supervisor = guardian.status === "live" ? guardian : daemon;
      if (supervisor.status === "live") {
        assert.ok(ownerIdentityVerified(supervisor.owner), "refusing to stop an unverified runtime owner");
        process.kill(supervisor.owner.pid, "SIGTERM");
      }
      await until("fixture runtime exit", () => [inspectDaemonOwner(transport), inspectDaemonOwner(transport, "guardian-owner")]
        .every(entry => entry.status !== "live" && entry.status !== "ambiguous"), 8_000);
    } catch (error) { report.cleanupFailures.push(error.message); }
  }
  if (privateTransport && report.cleanupFailures.length === 0) rmSync(transport, { recursive: true });
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  report.machine.availableMemoryAtEnd = freemem();
  if (report.cleanupFailures.length || report.firstFailure) {
    report.status = "failed";
    process.exitCode = 1;
  }
  step = "finished";
  save();
}
