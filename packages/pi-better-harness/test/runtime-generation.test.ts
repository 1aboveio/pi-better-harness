import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { pathToFileURL } from "node:url";
import backgroundTasks from "../../pi-better-background-tasks/src/index.ts";
import { nativeBackground } from "../../pi-better-background-tasks/src/test-support/native-background.ts";
import { retainInstalledGeneration } from "../extensions/runtime-generation/generation.ts";
import { observeTaskRecord, taskRecordWriter } from "../extensions/runtime-generation/task-record.ts";

const posix = process.platform === "darwin" || process.platform === "linux";

function provision(agent: string) {
  const npm = join(agent, "npm"), modules = join(npm, "node_modules");
  const installed = join(modules, "pi-better-harness");
  mkdirSync(installed, { recursive: true, mode: 0o700 });
  const entry = { version: "1.0.0" };
  const packages = { "node_modules/pi-better-harness": entry };
  writeFileSync(join(installed, "package.json"), JSON.stringify(entry));
  const commit = () => {
    writeFileSync(join(npm, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } }));
    writeFileSync(join(modules, ".package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
  };
  return { installed, commit };
}

test("retains the npm module closure once per process and excludes npm configuration", { skip: !posix }, t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "wave0-generation-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const { installed, commit } = provision(agent);
  writeFileSync(join(agent, "npm", ".npmrc"), "fixture only");
  const marker = join(installed, "lazy.js");
  writeFileSync(marker, "A");
  symlinkSync(marker, join(installed, "absolute-link"));
  commit();
  assert.throws(() => retainInstalledGeneration(agent, installed), /escapes the npm tree/);
  rmSync(join(installed, "absolute-link"));
  symlinkSync("lazy.js", join(installed, "relative-link"));
  commit();
  const retained = retainInstalledGeneration(agent, installed);
  writeFileSync(marker, "B");
  assert.equal(retainInstalledGeneration(agent, installed), retained);
  assert.equal(readFileSync(join(retained.root, "relative-link"), "utf8"), "A");
  assert.equal(existsSync(join(retained.root, "../../.npmrc")), false);
});

test("refuses a stable unfinished npm tree without publishing a copy", { skip: !posix }, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "generation-interrupted-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const { installed, commit } = provision(agent);
  const file = join(installed, "late.ts");
  writeFileSync(file, "old");
  commit();
  // Let filesystems with coarse ctime distinguish the interrupted write.
  await new Promise(resolve => setTimeout(resolve, 25));
  writeFileSync(file, "new");
  assert.throws(() => retainInstalledGeneration(agent, installed), /changed after npm committed/);
  assert.deepEqual(readdirSync(join(agent, "runtime-generations-wave0")), []);
});

test("reclaims only after an inherited reader exits, including after foreground death", { skip: !posix, timeout: 10_000 }, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "generation-lease-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const { installed, commit } = provision(agent);
  commit();
  const source = pathToFileURL(join(import.meta.dirname, "../extensions/runtime-generation/generation.ts")).href;
  const select = `import { retainInstalledGeneration } from ${JSON.stringify(source)};
    const selection = retainInstalledGeneration(${JSON.stringify(agent)}, ${JSON.stringify(installed)});`;
  const owner = spawn(process.execPath, ["--input-type=module", "-e", `${select}
    const { spawn } = await import('node:child_process');
    const worker = spawn(process.execPath, ['-e', "setInterval(()=>{}, 1000)"], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', selection.leaseFd],
    });
    console.log(JSON.stringify({ root: selection.root, worker: worker.pid }));
    setInterval(()=>{}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => owner.kill());
  const [data] = await once(owner.stdout, "data");
  const { root, worker } = JSON.parse(String(data));
  t.after(() => { try { process.kill(worker); } catch { /* worker exited */ } });
  const exited = once(owner, "exit");
  owner.kill("SIGKILL");
  await exited;
  function sweep() {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", select], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return existsSync(root);
  }
  assert.equal(sweep(), true);
  process.kill(worker, "SIGKILL");
  for (let attempt = 0; attempt < 10; attempt++) if (!sweep()) return;
  assert.fail("generation remained after the inherited reader exited");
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
