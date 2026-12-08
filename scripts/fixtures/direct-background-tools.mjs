import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// macOS's default temp path leaves little room for agent/server/pi-server.sock.
const root = mkdtempSync(join(tmpdir(), "bg-"));
const agentDir = join(root, "agent");
mkdirSync(agentDir, { mode: 0o700 });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
process.env.PI_OFFLINE = "1";
delete process.env.PI_SERVER_DIR;
const settings = join(agentDir, "settings.json");
const combined = process.argv.includes("--combined");
const extensions = process.argv.slice(2).filter(arg => arg !== "--combined").map(path => resolve(path));
assert.ok(extensions.length && extensions.every(existsSync), "Pass the installed Background Tasks and optional Subagents entrypoints");
let model;
const modelRequests = new Map();
let subagents = "inherit";
const mode = (executionMode, subagentOverride = subagents) => {
  subagents = subagentOverride;
  writeFileSync(settings, JSON.stringify({ defaultProvider: "test", defaultModel: "model", piBetterHarness: {
    runtime: { executionMode: "direct" }, subagents: { executionMode: subagents }, backgroundTasks: { executionMode },
  } }));
};
mode("inherit");
if (combined) {
  process.env.PATH = [resolve("node_modules/.bin"), process.env.PATH].join(delimiter);
  const { continuationModels, startContinuationModel } = await import("./packages/pi-better-server/test/support/subagent-offline-model.ts");
  model = await startContinuationModel(root, prompt => modelRequests.set(prompt, (modelRequests.get(prompt) ?? 0) + 1));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
}

const { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, SessionManager } = await import("@earendil-works/pi-coding-agent");
let runtime;
let testFailed = false;
const text = result => result.content.map(part => part.text).join("\n");
async function eventually(check, describe = () => "Timed out waiting for Direct task evidence") {
  const deadline = Date.now() + 12_000;
  while (!await check()) {
    if (Date.now() >= deadline) assert.fail(await describe());
    await delay(50);
  }
}
const spec = code => ({ shell: false, argv: [process.execPath, "-e", code] });
const probe = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; } };

try {
  runtime = await createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({ cwd, agentDir, resourceLoaderOptions: {
      noExtensions: true, additionalExtensionPaths: extensions, noSkills: true, noContextFiles: true,
    } });
    return { ...await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
  }, { cwd: root, agentDir, sessionManager: SessionManager.create(root, root) });
  runtime.setRebindSession(session => session.bindExtensions({ mode: "rpc" }));
  await runtime.session.bindExtensions({ mode: "rpc" });
  const loader = runtime.services.resourceLoader;
  const manager = runtime.session.sessionManager;
  const call = async (name, args, signal) => {
    const runner = runtime.session.extensionRunner;
    const tool = runner.getAllRegisteredTools().find(item => item.definition.name === name)?.definition;
    assert.ok(tool, name);
    const result = await tool.execute(randomUUID(), args, signal, undefined, runner.createContext());
    assert.ok(!result.isError, text(result));
    return result;
  };
  function assertDirect(result) {
    assert.equal(result.details?.executionMode, "direct", text(result));
    assert.equal(result.details.owner.sessionId, runtime.session.sessionManager.getSessionId());
    assert.equal(result.details.capabilities.durableWaits, false);
  }
  const assertMode = (actual, requestedMode, effectiveMode, source) => assert.deepEqual(actual, { requestedMode, effectiveMode, source });
  const runSubagent = async (prompt) => {
    const worker = await call("subagent_spawn", { model: "test/model", thinking: "off", tools: "read", skills: [], isolation: false,
      callback: false, prompt });
    assert.equal(worker.details.executionMode, "direct");
    await eventually(async () => {
      const result = await call("subagent_result", { id: worker.details.runId });
      assert.doesNotMatch(text(result), / · failed · /);
      return result.details.status === "completed" && text(result).includes("INITIAL ANSWER");
    });
    assert.equal(modelRequests.get(prompt), 1, "the offline model saw exactly one request for this worker prompt");
    return worker.details;
  };
  const spawn = await call("bg_task_spawn", spec('console.log("direct-spawn-output")'));
  assertDirect(spawn);
  assertMode(spawn.details.runtimeMode, "inherit", "direct", "global");
  if (combined) {
    const statuses = [];
    loader.eventBus.emit("harness-runtime-mode:request-v1", { reply: status => statuses.push(status) });
    assert.deepEqual(statuses.map(status => status.component).sort(), ["backgroundTasks", "subagents"]);
    assert.ok(statuses.every(status => status.effectiveMode === "direct" && status.backends.managed.availability.status === "untested"));
    assertMode((await call("subagent_settings", {})).details.runtimeMode, "inherit", "direct", "global");
    assertMode((await runSubagent("Global Direct offline worker")).runtimeMode, "inherit", "direct", "global");
  }
  const { id } = spawn.details;
  assert.ok(id);
  await eventually(async () => text(await call("bg_task_status", { id })).includes("succeeded"));
  assert.match(text(await call("bg_task_log", { id })), /direct-spawn-output/);
  await eventually(() => manager.getBranch().some(entry => entry.type === "custom_message" && entry.customType === "background-completion-batch" && JSON.stringify(entry).includes(id)));
  console.log("Direct installed spawn produced output, status and a completion callback", id);
  const batch = await call("bg_task_spawn_batch", { jobs: ["one", "two"].map(key => spec(`console.log("batch-${key}")`)) });
  assertDirect(batch);
  assert.equal(batch.details.launched.length, 2);
  for (const job of batch.details.launched) {
    await eventually(async () => text(await call("bg_status", { action: "status", id: job.id })).includes("succeeded"));
    assert.match(text(await call("bg_task", { action: "log", id: job.id })), /batch-(one|two)/);
  }
  const watch = await call("bg_task", { action: "watch", ...spec('console.log("direct-watch-output")'),
    success_when: { type: "stdout_contains", value: "direct-watch-output" } });
  assertDirect(watch);
  assert.match(text(await call("bg_task_log", { id: watch.details.id })), /direct-watch-output/);
  assert.match(text(await call("bg_task_list", {})), new RegExp(watch.details.id));
  assert.ok(!runtime.session.getActiveToolNames().some(name => name === "wait_for_operations" || name === "watch_delivery"));

  const longRunning = async (name, timeout_seconds, callback = false) => {
    const pidFile = join(root, `${name}.pid`);
    const task = await call("bg_task_spawn", { ...spec(`const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      require('node:fs').appendFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]) + '\\n'); setInterval(() => {}, 1000);`), callback, timeout_seconds });
    assertDirect(task);
    await eventually(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"));
    const launches = () => readFileSync(pidFile, "utf8").trim().split("\n").map(JSON.parse);
    const pids = launches()[0];
    return { id: task.details.id, pids, launches };
  };
  const timed = await longRunning("timeout", 3);
  let lastTimedStatus;
  const describeTimeout = async (checkpoint) => {
    const evidence = { taskId: timed.id, lastStatus: lastTimedStatus?.slice(0, 1024) };
    let launcherPid;
    try {
      const result = await call("bg_task_status", { id: timed.id, verbose: true });
      const meta = JSON.parse(result.content[0].text);
      launcherPid = meta.pid;
      evidence.task = { status: meta.status, startedAt: meta.startedAt, deadlineAt: meta.deadlineAt,
        endedAt: meta.endedAt, stopError: meta.stopError, ownedProcessCleanup: meta.ownedProcessCleanup,
        exitCode: meta.lastExitCode, signal: meta.lastSignal };
    } catch (error) { evidence.statusReadError = String(error).slice(0, 512); }
    const [commandPid, descendantPid] = timed.pids;
    evidence.processes = Object.entries({ launcher: launcherPid, command: commandPid, descendant: descendantPid })
      .filter(([, pid]) => Number.isSafeInteger(pid) && pid > 0)
      .map(([role, pid]) => {
        try { return { role, pid, present: probe(pid) }; }
        catch (error) { return { role, pid, probeError: error.code ?? String(error).slice(0, 200) }; }
      });
    return `Timed out waiting for Direct timeout task ${checkpoint}: ${JSON.stringify(evidence)}`;
  };
  await eventually(async () => {
    lastTimedStatus = text(await call("bg_task_status", { id: timed.id }));
    if (!lastTimedStatus.includes("timed_out")) return false;
    if (process.platform !== "win32") assert.match(lastTimedStatus, /Whole-tree cleanup is unproven/);
    return true;
  }, () => describeTimeout("status timed_out"));
  await eventually(() => timed.pids.every(pid => !probe(pid)), () => describeTimeout("command and descendant to exit"));
  const stopped = await longRunning("stop", 20);
  mode("managed");
  const stopReceipt = text(await call("bg_task_stop", { id: stopped.id }));
  assert.match(stopReceipt, process.platform === "win32" ? /cleanup confirmed/ : /Whole-tree cleanup is unproven/);
  await eventually(() => stopped.pids.every(pid => !probe(pid)));
  mode("inherit");

  // Persist a transcript entry so the original owner can be reopened through /resume.
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Offline fixture session" }],
    api: "openai-completions", provider: "test", model: "model", stopReason: "stop", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  assert.ok(existsSync(manager.getSessionFile()));
  const outgoing = await longRunning("session-new", 60, true);
  async function replaceSession(action, task, replace) {
    assert.ok(task.pids.every(probe), "Expected the outgoing command and its descendant to be running");
    const started = performance.now();
    let teardownMs;
    runtime.setBeforeSessionInvalidate(() => { teardownMs = performance.now() - started; });
    assert.deepEqual(await replace(), { cancelled: false });
    runtime.setBeforeSessionInvalidate(undefined);
    assert.ok(teardownMs < 5_000, `Outgoing session teardown took ${teardownMs} ms`);
    await eventually(() => task.pids.every(pid => !probe(pid)));
    const replacementMs = performance.now() - started;
    assert.ok(replacementMs < 10_000, `Session replacement and cleanup took ${replacementMs} ms`);
    await assert.rejects(() => call("bg_task_status", { id: task.id, all: true }), /unavailable to this live session/);
    assert.ok(!text(await call("bg_task_list", { all: true })).includes(task.id));
    assert.ok(!JSON.stringify(runtime.session.sessionManager.getBranch()).includes(task.id), "Replacement received an outgoing callback");
    assert.deepEqual(task.launches(), [task.pids]);
    console.log(`Real SDK ${action}: outgoing teardown ${Math.round(teardownMs)} ms, replacement with both processes gone ${Math.round(replacementMs)} ms, one recorded launch`);
  }
  await replaceSession("newSession", outgoing, () => runtime.newSession());
  if (process.platform !== "win32") {
    const storage = join(agentDir, "background-direct");
    const retained = readdirSync(storage).find(dir => existsSync(join(storage, dir, "tasks", outgoing.id, "meta.json")));
    assert.ok(retained, "Expected POSIX shutdown to retain task evidence");
    const evidence = JSON.parse(readFileSync(join(storage, retained, "tasks", outgoing.id, "meta.json"), "utf8"));
    assert.equal(evidence.status, "cancelled");
    assert.match(evidence.ownedProcessCleanup, /^posix-group-/);
    assert.ok(existsSync(evidence.logPath), "Expected POSIX shutdown to retain the task log");
  }
  assert.notEqual(runtime.session.sessionManager.getSessionId(), manager.getSessionId());
  const replacement = await longRunning("session-resume", 60, true);
  await replaceSession("switchSession", replacement, () => runtime.switchSession(manager.getSessionFile()));
  assert.equal(runtime.session.sessionManager.getSessionId(), manager.getSessionId());
  await assert.rejects(() => call("bg_task_stop", { id: outgoing.id, all: true }), /unavailable to this live session/);
  assert.ok(!text(await call("bg_task_list", { all: true })).includes(outgoing.id));
  assert.deepEqual(outgoing.launches(), [outgoing.pids]);
  console.log("Real SDK new/resume replaced both owners, cleaned up both live process trees within the bound, and did not adopt or replay either command");

  assert.ok(!existsSync(join(agentDir, "server-registration-v1.json")), "Direct initialized Managed runtime");
  assert.ok(!existsSync(join(agentDir, "background-tool-admission")), "Direct used Managed admission");
  assert.ok(!existsSync(join(agentDir, "subagent-launch-admission")), "Direct Subagents used Managed admission");
  if (combined) console.log("Global Direct ran both installed components with real processes and no Managed startup");
  const shutdown = await longRunning("shutdown", 20);
  await runtime.session.reload();
  await eventually(() => shutdown.pids.every(pid => !probe(pid)));
  console.log("Direct installed batch, watch, list, managed capability refusal, timeout, owned stop after mode change, and reload cleanup passed");
} catch (error) {
  testFailed = true;
  throw error;
} finally {
  try {
    try { await runtime?.dispose(); }
    finally { await model?.close(); }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.error(`Direct Background fixture cleanup failed at ${root}`, error);
    if (!testFailed) throw error;
  }
}
