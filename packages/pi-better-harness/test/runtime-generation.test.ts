import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import backgroundTasks from "../../pi-better-background-tasks/src/index.ts";
import { nativeBackground } from "../../pi-better-background-tasks/src/test-support/native-background.ts";
import { retainInstalledGeneration } from "../extensions/runtime-generation/generation.ts";
import { observeTaskRecord, taskRecordWriter } from "../extensions/runtime-generation/task-record.ts";

const posix = process.platform === "darwin" || process.platform === "linux";

test("retains the npm module closure once per process and excludes npm configuration", { skip: !posix }, t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "wave0-generation-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const installed = join(agent, "npm", "node_modules", "pi-better-harness");
  mkdirSync(installed, { recursive: true, mode: 0o700 });
  writeFileSync(join(agent, "npm", "package-lock.json"), "{}");
  writeFileSync(join(agent, "npm", ".npmrc"), "fixture only");
  const marker = join(installed, "lazy.js");
  writeFileSync(marker, "A");
  symlinkSync(marker, join(installed, "absolute-link"));
  assert.throws(() => retainInstalledGeneration(agent, installed), /escapes the npm tree/);
  rmSync(join(installed, "absolute-link"));
  symlinkSync("lazy.js", join(installed, "relative-link"));
  const retained = retainInstalledGeneration(agent, installed);
  writeFileSync(marker, "B");
  assert.equal(retainInstalledGeneration(agent, installed), retained);
  assert.equal(readFileSync(join(retained, "relative-link"), "utf8"), "A");
  assert.equal(existsSync(join(retained, "../../.npmrc")), false);
});

test("task observation is scoped, versioned and owned by a single producer", { skip: !posix }, t => {
  const agent = mkdtempSync(join(tmpdir(), "wave0-task-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const id = "bg_direct_abc_def_1";
  const task = { id, workspace: "/private/work", sessionId: "owner-session", status: "running" };
  const publish = taskRecordWriter(agent);
  assert.deepEqual(observeTaskRecord(agent, task.workspace, id), { status: "unavailable" });
  publish(task);
  assert.throws(() => taskRecordWriter(agent)({ ...task, sessionId: "other" }), /EEXIST/);
  assert.deepEqual(observeTaskRecord(agent, "/foreign", id), { status: "unavailable" });
  assert.deepEqual(observeTaskRecord(agent, task.workspace, id), { ...task, version: 1, exitCode: null });
  publish({ ...task, status: "succeeded", exitCode: 0 });
  assert.deepEqual(observeTaskRecord(agent, task.workspace, id), { ...task, version: 1, status: "succeeded", exitCode: 0 });
  const path = join(agent, "runtime-task-records-wave0", `${id}.json`);
  writeFileSync(path, JSON.stringify({ ...task, version: 2, exitCode: 0 }));
  assert.throws(() => observeTaskRecord(agent, task.workspace, id), /Unsupported task record/);
  assert.throws(() => publish({ ...task, status: "failed", exitCode: 1 }), /changed outside its owner/);
  writeFileSync(path, JSON.stringify({ ...task, version: 1, status: "future-state", exitCode: null }));
  assert.throws(() => observeTaskRecord(agent, task.workspace, id), /Unsupported task record/);
  chmodSync(path, 0o644);
  assert.throws(() => observeTaskRecord(agent, task.workspace, id), /Unsafe task record/);
});

test("closing a foreground publishes cancellation for its active Direct task", { skip: !posix, timeout: 10_000 }, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "wave0-close-")));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  let owner: Awaited<ReturnType<typeof nativeBackground>> | undefined;
  try {
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ piBetterHarness: { runtime: { executionMode: "direct" } } }));
    owner = await nativeBackground({ cwd: agent, factory: pi => backgroundTasks(pi, { observeDirectTask: taskRecordWriter(agent) }) });
    const result = await owner.execute("bg_task_spawn", {
      shell: false, argv: [process.execPath, "-e", "setTimeout(() => {}, 15_000)"], callback: false,
    });
    const id = result.match(/bg_direct_[a-z0-9]+_[a-z0-9]+_\d+/)?.[0];
    assert.ok(id, result);
    const running = observeTaskRecord(agent, agent, id);
    assert.equal(running.status, "running");
    assert.equal("sessionId" in running && running.sessionId, owner.manager.getSessionId());
    const status = await owner.execute("bg_task_status", { id, verbose: true });
    const pid = Number(status.match(/"pid": (\d+)/)?.[1]);
    assert.ok(Number.isSafeInteger(pid) && pid > 0, status);
    process.kill(pid, 0);

    const closing = owner;
    owner = undefined;
    const warnings = t.mock.method(console, "error", () => {});
    await closing.close();

    assert.deepEqual(observeTaskRecord(agent, agent, id), { ...running, status: "cancelled" });
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    const storage = join(agent, "background-direct");
    const retained = readdirSync(storage);
    assert.equal(retained.length, 1, "keep evidence when POSIX whole-tree cleanup is unproven");
    assert.equal(existsSync(join(storage, retained[0]!, "tasks", id, "meta.json")), true);
    assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes("Direct Background cleanup unconfirmed")));
  } finally {
    try { await owner?.close(); }
    finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(agent, { recursive: true, force: true });
    }
  }
});
