import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Script } from "node:vm";

// macOS's default temp path leaves little room for agent/server/pi-server.sock.
const root = mkdtempSync(join(tmpdir(), "bg-"));
const agentDir = join(root, "agent");
mkdirSync(agentDir, { mode: 0o700 });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
process.env.PI_OFFLINE = "1";
delete process.env.PI_SERVER_DIR;
const settings = join(agentDir, "settings.json");
const autoCache = process.env.PI_TEST_BACKGROUND_AUTO_CACHE;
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
  if (process.platform === "win32" && !autoCache) process.env.PI_SERVER_RUNTIME_ROOT = join(root, "offline-cache");
  const { continuationModels, startContinuationModel } = await import("./packages/pi-better-server/test/support/subagent-offline-model.ts");
  model = await startContinuationModel(root, prompt => modelRequests.set(prompt, (modelRequests.get(prompt) ?? 0) + 1));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
}

const { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, SessionManager } = await import("@earendil-works/pi-coding-agent");
const runtimeIdleMs = 2000;
// The recovered runtime has no hosted sessions, so daemonIdleMs does not govern its exit.
if (autoCache) process.env.PI_SERVER_RUNTIME_IDLE_MS = String(runtimeIdleMs);
let runtime;
let managedOwners;
let testFailed = false;
const text = result => result.content.map(part => part.text).join("\n");
async function eventually(check, describe = () => "Timed out waiting for Direct task evidence") {
  const deadline = Date.now() + 12_000;
  while (!await check()) {
    if (Date.now() >= deadline) assert.fail(describe());
    await delay(50);
  }
}
const spec = code => ({ shell: false, argv: [process.execPath, "-e", code] });
const probe = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; } };

async function inspectManagedRuntime() {
  const background = dirname(createRequire(extensions[0]).resolve("pi-better-background-tasks/package.json"));
  const clientRoot = join(background, "runtime-client");
  const { inspectDaemonOwner, ownerIdentityVerified, ownerIsAlive, sameOwner } =
    await import(pathToFileURL(join(clientRoot, "src/daemon-owner.mjs")));
  const canonicalAgent = realpathSync(agentDir);
  const serverDir = join(canonicalAgent, "server");
  const inspect = () => [inspectDaemonOwner(serverDir), inspectDaemonOwner(serverDir, "guardian-owner")];
  const exited = owner => {
    if (!owner || !ownerIsAlive(owner)) return true;
    // macOS may retain an exited, unreaped child that still answers signal 0.
    if (process.platform !== "darwin") return false;
    try {
      return /^Z/.test(execFileSync("/bin/ps", ["-o", "state=", "-p", String(owner.pid)], { encoding: "utf8", timeout: 1000 }).trim());
    } catch { return !ownerIsAlive(owner); }
  };
  return {
    async attest() {
      const { runtimeStatus } = await import(pathToFileURL(join(clientRoot, "src/runtime/client.mjs")));
      const { socketPathFor } = await import(pathToFileURL(join(clientRoot, "src/runtime/socket.mjs")));
      const registration = JSON.parse(readFileSync(join(canonicalAgent, "server-registration-v1.json"), "utf8"));
      assert.equal(registration.agentDir, canonicalAgent);
      assert.equal(registration.serverDir, serverDir);
      const artifact = JSON.parse(readFileSync(join(clientRoot, `artifacts/${process.platform}-${process.arch}.json`), "utf8"));
      const status = await runtimeStatus(socketPathFor(serverDir), canonicalAgent, artifact);
      const owners = inspect().map(record => {
        assert.equal(record.status, "live");
        assert.ok(ownerIdentityVerified(record.owner));
        return record.owner;
      });
      assert.equal(status.instanceId, owners[0].token);
      assert.equal(status.hostedSessions, 0);
      assert.equal(status.lifecycle.runtimeIdleMs, runtimeIdleMs);
      console.log(`Recovered the fixture runtime (daemon ${owners[0].pid}, guardian ${owners[1].pid}, ${status.hostedSessions} hosted sessions, runtime idle ${runtimeIdleMs} ms)`);
      return owners;
    },
    async waitForExit(owners) {
      let records = inspect();
      const observed = owners ?? records.map(record => record.owner);
      const started = performance.now();
      await eventually(() => {
        records = inspect();
        for (const [index, record] of records.entries()) {
          if (record.status === "live" && observed[index]) {
            assert.ok(sameOwner(record.owner, observed[index]), "Fixture runtime owner changed during cleanup");
          }
        }
        return records.every(record => record.status === "missing") && observed.every(exited);
      }, () => `Fixture runtime did not release both owners: ${JSON.stringify(records)} (observed ${JSON.stringify(observed)})`);
      if (owners) {
        const checkpoint = JSON.parse(readFileSync(join(serverDir, "clean-stop.json"), "utf8"));
        assert.equal(checkpoint.token, owners[0].token);
        assert.equal(checkpoint.pid, owners[0].pid);
        assert.equal(checkpoint.reason, "clean-stop");
        assert.equal(checkpoint.idleEvidence.lifecycle.runtimeIdleMs, runtimeIdleMs);
        console.log(`Fixture Managed daemon and guardian exited after clean idle shutdown (${Math.round(performance.now() - started)} ms after foreground disposal)`);
      }
    },
  };
}

let managedRuntime;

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
  await assert.rejects(() => call("wait_for_operations", { task_ids: [watch.details.id], continuation_note: "wait" }), /live-session callbacks/);
  await assert.rejects(() => call("watch_delivery", {}), /require Managed/);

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
  await eventually(async () => {
    const status = text(await call("bg_task_status", { id: timed.id }));
    if (!status.includes("timed_out")) return false;
    if (process.platform !== "win32") assert.match(status, /Whole-tree cleanup is unproven/);
    return true;
  });
  await eventually(() => timed.pids.every(pid => !probe(pid)));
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
  if (combined && !autoCache) {
    const marker = join(root, "portable-auto-launches.txt");
    const once = spec(`require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`);
    new Script(once.argv[2], { filename: "Offline fallback fixture child" });
    mode("managed", "auto");
    assertMode((await call("subagent_settings", {})).details.runtimeMode, "auto", "auto", "component");
    await assert.rejects(() => call("bg_task_spawn", once), /Offline cache miss/);
    assert.ok(!existsSync(marker));
    mode("auto");
    const fellBack = await call("bg_task_spawn", { ...once, callback: false });
    assertDirect(fellBack);
    assertMode(fellBack.details.runtimeMode, "auto", "auto", "component");
    assert.match(fellBack.details.fallback?.message, /Offline cache miss/);
    assert.equal(fellBack.details.fallback.stage, "runtime-cache-miss");
    assert.equal(fellBack.details.fallback.admission, "not-submitted");
    await eventually(async () => text(await call("bg_task_status", { id: fellBack.details.id })).includes("succeeded"));
    assert.equal(readFileSync(marker, "utf8"), "ran\n");
    const worker = await runSubagent("Auto fallback offline worker");
    assertMode(worker.runtimeMode, "auto", "auto", "component");
    assert.equal(worker.fallback?.stage, "runtime-cache-miss");
    assert.equal(worker.fallback?.admission, "not-submitted");
    mode("inherit", "inherit");
    const retained = await call("bg_task_status", { id: fellBack.details.id });
    assertMode(retained.details.runtimeMode, "auto", "auto", "component");
    assert.deepEqual(retained.details.fallback, fellBack.details.fallback);
    console.log("Both explicit Auto overrides won over global Direct and real cold-cache fallback executed once per request");
  }
  if (autoCache) {
    assert.equal(process.platform, "win32");
    managedRuntime = await inspectManagedRuntime();
    // Add an unrelated Users ACE to dedicated fixture cache roots. The
    // runtime's native ACL validator must refuse all of these locations.
    const local = join(root, "restricted-local"), legacy = join(agentDir, "managed-runtime");
    for (const path of [legacy, join(local, "PiBetter", "managed-runtime"), join(local, "Programs", "PiBetter", "managed-runtime")]) {
      mkdirSync(path, { recursive: true });
      execFileSync("icacls.exe", [path, "/grant", "*S-1-5-32-545:(OI)(CI)RX"], { windowsHide: true });
    }
    const originalLocal = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = local;
    process.env.PI_SERVER_RUNTIME_ROOT = legacy;
    const marker = join(root, "auto-launches.txt");
    const once = spec(`require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'ran\\n'); console.log('auto-output')`);
    new Script(once.argv[2], { filename: "Auto fallback fixture child" });
    mode("managed");
    await assert.rejects(() => call("bg_task_spawn", once), /no usable Windows runtime root/);
    assert.ok(!existsSync(marker));
    mode("auto");
    const cancelled = AbortSignal.abort();
    await assert.rejects(() => call("bg_task_spawn", once, cancelled), /cancel|abort/i);
    const fallback = await call("bg_task_spawn", { ...once, callback: false });
    assertDirect(fallback);
    assert.match(fallback.details.fallbackReason, /no usable Windows runtime root/);
    assert.equal(fallback.details.fallback.stage, "runtime-cache-root");
    assert.equal(fallback.details.fallback.admission, "not-submitted");
    await eventually(async () => text(await call("bg_task_status", { id: fallback.details.id })).includes("succeeded"));
    assert.equal(readFileSync(marker, "utf8"), "ran\n");
    const watched = await call("bg_task_watch", { ...once, callback: false, success_when: { type: "exit_code", equals: 0 } });
    assertDirect(watched);
    assert.deepEqual(watched.details.fallback, fallback.details.fallback);
    await eventually(async () => text(await call("bg_task_status", { id: watched.details.id })).includes("succeeded"));
    assert.equal(readFileSync(marker, "utf8"), "ran\nran\n");
    process.env.LOCALAPPDATA = originalLocal;
    process.env.PI_SERVER_RUNTIME_ROOT = autoCache;
    const recovered = await call("bg_task_spawn", { ...once, callback: false });
    assert.equal(recovered.details.executionMode, "managed", text(recovered));
    managedOwners = await managedRuntime.attest();
    await eventually(async () => text(await call("bg_task_log", { id: recovered.details.id })).includes("auto-output"));
    assert.equal(readFileSync(marker, "utf8"), "ran\nran\nran\n");
    assertDirect(await call("bg_task_status", { id: fallback.details.id }));
    const managed = await call("bg_task_spawn", { ...spec('console.log("managed-retention"); setInterval(() => {}, 1000);'), callback: false });
    assert.equal(managed.details.executionMode, "managed");
    mode("inherit");
    await eventually(async () => text(await call("bg_task_log", { id: managed.details.id })).includes("managed-retention"));
    const stoppedManaged = await call("bg_task_stop", { id: managed.details.id });
    assert.equal(stoppedManaged.details.executionMode, "managed");
    await eventually(async () => /cancelled/.test(text(await call("bg_task_status", { id: managed.details.id }))));
    console.log("Synthetic Windows runtime ACL refusal and exactly-once Auto spawn/watch passed; later launch used Managed");
    mode("direct");
  }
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
    await managedRuntime?.waitForExit(managedOwners);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.error(`Direct Background fixture cleanup failed at ${root}`, error);
    if (!testFailed) throw error;
  }
}
