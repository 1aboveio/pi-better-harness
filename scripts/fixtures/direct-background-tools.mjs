import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = mkdtempSync(join(tmpdir(), "pi-direct-background-"));
const agentDir = join(root, "agent");
mkdirSync(agentDir, { mode: 0o700 });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
process.env.PI_OFFLINE = "1";
process.env.PI_SERVER_DAEMON_IDLE_MS = "2000";
delete process.env.PI_SERVER_DIR;
const settings = join(agentDir, "settings.json");
const mode = executionMode => writeFileSync(settings, JSON.stringify({ piBetterHarness: {
  subagents: { executionMode: "direct" }, backgroundTasks: { executionMode },
} }));
mode("direct");

const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const autoCache = process.env.PI_TEST_BACKGROUND_AUTO_CACHE;
const extensions = process.argv.slice(2).map(path => resolve(path));
assert.ok(extensions.length, "Pass the installed Background Tasks entrypoint");
const settingsManager = SettingsManager.create(root, agentDir);
const loader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager, noExtensions: true,
  additionalExtensionPaths: extensions, noSkills: true, noContextFiles: true });
const manager = SessionManager.create(root, root);
let session;
let testFailed = false;
const text = result => result.content.map(part => part.text).join("\n");
async function eventually(check) {
  const deadline = Date.now() + 12_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for Direct task evidence");
    await delay(50);
  }
}
const spec = code => ({ shell: false, argv: [process.execPath, "-e", code] });
const probe = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; } };

try {
  await loader.reload();
  ({ session } = await createAgentSession({ cwd: root, agentDir, settingsManager, sessionManager: manager, resourceLoader: loader }));
  await session.bindExtensions({ mode: "rpc" });
  const runner = session.extensionRunner;
  const ctx = runner.createContext();
  const call = async (name, args, signal) => {
    const tool = runner.getAllRegisteredTools().find(item => item.definition.name === name)?.definition;
    assert.ok(tool, name);
    const result = await tool.execute(randomUUID(), args, signal, undefined, ctx);
    assert.ok(!result.isError, text(result));
    return result;
  };
  function assertDirect(result) {
    assert.equal(result.details?.executionMode, "direct", text(result));
    assert.equal(result.details.owner.sessionId, manager.getSessionId());
    assert.equal(result.details.capabilities.durableWaits, false);
  }
  const spawn = await call("bg_task_spawn", spec('console.log("direct-spawn-output")'));
  assertDirect(spawn);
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

  const longRunning = async (name, timeout_seconds) => {
    const pidFile = join(root, `${name}.pid`);
    const task = await call("bg_task_spawn", { ...spec(`const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); setInterval(() => {}, 1000);`), callback: false, timeout_seconds });
    assertDirect(task);
    await eventually(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")) > 0);
    return { id: task.details.id, pid: Number(readFileSync(pidFile, "utf8")) };
  };
  const timed = await longRunning("timeout", 3);
  await eventually(async () => text(await call("bg_task_status", timed)).includes("timed_out"));
  await eventually(() => !probe(timed.pid));
  const stopped = await longRunning("stop", 20);
  mode("managed");
  assert.match(text(await call("bg_task_stop", { id: stopped.id })), /cleanup confirmed/);
  await eventually(() => !probe(stopped.pid));
  mode("direct");
  assert.ok(!existsSync(join(agentDir, "server-registration-v1.json")), "Direct initialized Managed runtime");
  assert.ok(!existsSync(join(agentDir, "background-tool-admission")), "Direct used Managed admission");
  if (autoCache) {
    assert.equal(process.platform, "win32");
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
    const once = spec(`require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'ran\n'); console.log('auto-output')`);
    mode("managed");
    await assert.rejects(() => call("bg_task_spawn", once), /no usable Windows runtime root/);
    assert.ok(!existsSync(marker));
    mode("auto");
    const cancelled = AbortSignal.abort();
    await assert.rejects(() => call("bg_task_spawn", once, cancelled), /cancel|abort/i);
    const fallback = await call("bg_task_spawn", { ...once, callback: false });
    assertDirect(fallback);
    assert.match(fallback.details.fallbackReason, /no usable Windows runtime root/);
    await eventually(async () => text(await call("bg_task_status", { id: fallback.details.id })).includes("succeeded"));
    assert.equal(readFileSync(marker, "utf8"), "ran\n");
    const watched = await call("bg_task_watch", { ...once, callback: false, success_when: { type: "exit_code", equals: 0 } });
    assertDirect(watched);
    await eventually(async () => text(await call("bg_task_status", { id: watched.details.id })).includes("succeeded"));
    assert.equal(readFileSync(marker, "utf8"), "ran\nran\n");
    process.env.LOCALAPPDATA = originalLocal;
    process.env.PI_SERVER_RUNTIME_ROOT = autoCache;
    const recovered = await call("bg_task_spawn", { ...once, callback: false });
    assert.equal(recovered.details.executionMode, "managed", text(recovered));
    await eventually(async () => text(await call("bg_task_log", { id: recovered.details.id })).includes("auto-output"));
    assert.equal(readFileSync(marker, "utf8"), "ran\nran\nran\n");
    assertDirect(await call("bg_task_status", { id: fallback.details.id }));
    console.log("Synthetic Windows runtime ACL refusal and exactly-once Auto spawn/watch passed; later launch used Managed");
    mode("direct");
  }
  const shutdown = await longRunning("shutdown", 20);
  await runner.emit({ type: "session_shutdown", reason: "reload" });
  await eventually(() => !probe(shutdown.pid));
  console.log("Direct installed batch, watch, list, managed capability refusal, timeout, owned stop after mode change, and reload cleanup passed");
} catch (error) {
  testFailed = true;
  throw error;
} finally {
  try {
    await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session?.dispose();
    if (autoCache) await eventually(() => !existsSync(join(agentDir, "server", "daemon-owner")));
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.error(`Direct Background fixture cleanup failed at ${root}`, error);
    if (!testFailed) throw error;
  }
}
