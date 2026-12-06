import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const installedModel = new URL("./subagent-offline-model.mts", import.meta.url);
const { continuationModels, startContinuationModel } = await import(existsSync(installedModel) ? installedModel.href
  : new URL("../../packages/pi-better-server/test/support/subagent-offline-model.ts", import.meta.url).href);

const [mode, ...entries] = process.argv.slice(2);
assert.ok(["direct", "auto", "mixed"].includes(mode));
const root = mkdtempSync(join(tmpdir(), "pi-profile-"));
const agentDir = join(root, "agent");
mkdirSync(agentDir, { mode: 0o700 });
const windows = process.platform === "win32";
const local = join(root, "local-app-data");
const legacy = join(agentDir, "managed-runtime");
const scenarios = { enabled: true, scenarios: ["scope-review", "shared-decisions", "commitment-followup", "delivery-drift", "ci-observation"] };
const settingsPath = join(agentDir, "settings.json");
const writeSettings = (runtime, backgroundTasks = "inherit") => writeFileSync(settingsPath, JSON.stringify({
  defaultProvider: "test", defaultModel: "model", piBetterHarness: { runtime: { executionMode: runtime },
    backgroundTasks: { executionMode: backgroundTasks }, supervisorMode: scenarios },
}));
writeSettings(mode === "mixed" ? "direct" : mode, mode === "mixed" ? "managed" : "inherit");
Object.assign(process.env, { PI_CODING_AGENT_DIR: agentDir, PI_SERVER_DIR: join(root, "s"), PI_SERVER_RUNTIME_ROOT: legacy,
  LOCALAPPDATA: local, PI_OFFLINE: "1", PATH: [resolve("node_modules/.bin"), process.env.PATH].join(delimiter) });
if (windows && mode !== "direct") {
  for (const path of [legacy, join(local, "PiBetter", "managed-runtime"), join(local, "Programs", "PiBetter", "managed-runtime")]) {
    mkdirSync(path, { recursive: true });
    execFileSync(join(process.env.SystemRoot, "System32", "icacls.exe"), [path, "/grant", "*S-1-5-32-545:(OI)(CI)RX"], { windowsHide: true });
  }
}

let startups = 0, foregroundHellos = 0;
const countStartup = worker => { if (worker.threadName === "pi-managed-startup") startups++; };
process.on("worker", countStartup);
const socketWrite = Socket.prototype.write;
Socket.prototype.write = function (chunk, ...args) {
  // Count requests even if a native named-pipe open already refused the socket.
  if (typeof chunk === "string" && chunk.includes('"type":"hello"')) foregroundHellos++;
  return socketWrite.call(this, chunk, ...args);
};

const requests = [];
const model = await startContinuationModel(root, prompt => requests.push(prompt));
let runtime, firstFailure;
try {
  writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
  const { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, SessionManager } =
    await import("@earendil-works/pi-coding-agent");
  runtime = await createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({ cwd, agentDir, resourceLoaderOptions: {
      noExtensions: true, additionalExtensionPaths: entries.map(entry => resolve(entry)), noSkills: true, noContextFiles: true,
    } });
    return { ...await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
  }, { cwd: root, agentDir, sessionManager: SessionManager.create(root, root) });
  runtime.setRebindSession(session => session.bindExtensions({ mode: "rpc" }));
  await runtime.session.bindExtensions({ mode: "rpc" });
  const registered = () => new Map(runtime.session.extensionRunner.getAllRegisteredTools().map(({ definition }) => [definition.name, definition]));
  function call(name, args, signal) {
    const tool = registered().get(name);
    assert.ok(tool, `Missing ${name}`);
    return tool.execute(randomUUID(), args, signal, undefined, runtime.session.extensionRunner.createContext());
  }
  const status = () => {
    const results = [];
    runtime.services.resourceLoader.eventBus.emit("harness-runtime-mode:request-v1", { reply: value => results.push(value) });
    assert.equal(results.length, 2);
    return Object.fromEntries(results.map(value => [value.component, value]));
  };
  const spawn = code => ({ shell: false, argv: [process.execPath, "-e", code], callback: false });
  const subagent = { model: "test/model", thinking: "off", tools: "read", skills: [], isolation: false, callback: false,
    prompt: "Output the fixture answer for the startup profile." };
  const refused = windows ? /no usable Windows runtime root/i : /Offline cache miss/i;
  const background = mode === "mixed" ? assert.rejects(call("bg_task_spawn", spawn("throw Error('must not launch')")), refused)
    : call("bg_task_spawn", spawn('console.log("profile-output")'));
  const [worker, task] = await Promise.all([call("subagent_spawn", subagent), background]);
  const selected = status();
  assert.equal(worker.details.executionMode, "direct", JSON.stringify(worker));
  assert.equal(selected.subagents.backend, "direct");
  assert.equal(startups, mode === "direct" ? 0 : 1);
  if (mode === "auto") {
    assert.equal(selected.subagents.fallback.stage, windows ? "runtime-cache-root" : "runtime-cache-miss");
    assert.deepEqual(selected.subagents.fallback, selected.backgroundTasks.fallback);
  }
  if (task) {
    assert.equal(task.details.executionMode, "direct", JSON.stringify(task));
    assert.equal(task.details.owner.sessionId, runtime.session.sessionManager.getSessionId());
  }
  async function eventually(check) {
    const deadline = Date.now() + 20_000;
    while (!await check()) { assert.ok(Date.now() < deadline, "Timed out waiting for task evidence"); await delay(50); }
  }
  await eventually(async () => (await call("subagent_result", { id: worker.details.runId })).details.status === "completed");
  if (task) await eventually(async () => JSON.stringify(await call("bg_task_log", { id: task.details.id })).includes("profile-output"));
  if (mode === "auto") {
    const unsafe = join(agentDir, windows ? "runtime-read-repair" : "background-tool-admission");
    if (windows) symlinkSync(root, unsafe, "junction");
    else { mkdirSync(unsafe); chmodSync(unsafe, 0o777); }
    try {
      const trustRefusal = windows ? /runtime-read-repair.*reparse point/i : /Unsafe launch admission directory/;
      await assert.rejects(call("subagent_spawn", subagent), trustRefusal);
      await assert.rejects(call("bg_task_spawn", spawn("throw Error('must not launch')")), trustRefusal);
    } finally { rmSync(unsafe, { recursive: true, force: true }); }
  }
  const checkGates = async () => {
    const tools = registered();
    assert.ok(![...tools.keys()].some(name => name.startsWith("supervisor_") || name === "wait_for_operations" || name === "watch_delivery"));
    const catalog = await call("agents_catalog", { action: "list" });
    assert.equal(catalog.details.wrote, false);
    const runner = runtime.session.extensionRunner;
    const systemPromptOptions = { cwd: root, sections: {} };
    const result = runner.emitBeforeAgentStart.length === 2
      ? await runner.emitBeforeAgentStart({ prompt: "Profile fixture" }, systemPromptOptions)
      : await runner.emitBeforeAgentStart("Profile fixture", undefined, "Fixture", systemPromptOptions);
    assert.doesNotMatch(JSON.stringify([result, systemPromptOptions]), /supervisor_(?:review|followup|request_decision)|wait_for_operations|watch_delivery/);
  };
  await checkGates();
  writeSettings("managed");
  await runtime.session.reload();
  await checkGates();
  await runtime.newSession();
  await checkGates();
  assert.equal(status().subagents.backend, "direct");
  assert.equal(status().subagents.effectiveMode, mode === "auto" ? "auto" : "direct");
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")).piBetterHarness.supervisorMode, scenarios);
  assert.equal(startups, mode === "direct" ? 0 : 1);
  assert.equal(foregroundHellos, 0, "Disabled consumers sent managed IPC");
  for (const path of ["s/daemon.log", "s/daemon-owner", "agent/subagent-launch-admission", "agent/background-tool-admission"]) {
    assert.equal(existsSync(join(root, path)), false, path);
  }
  assert.deepEqual(requests, [subagent.prompt]);
  console.log(JSON.stringify({ mode, startups, foregroundHellos, modelRequests: requests.length, worker: worker.details.runId, background: task?.details.id }));
} catch (error) {
  firstFailure = error;
  throw error;
} finally {
  Socket.prototype.write = socketWrite;
  process.off("worker", countStartup);
  try {
    try { await runtime?.dispose(); }
    finally { await model.close(); }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.error("Startup profile fixture cleanup failed", root, error);
    if (!firstFailure) throw error;
  }
}
