import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, read, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import backgroundTasks from "../../pi-better-background-tasks/src/index.ts";
import { nativeBackground } from "../../pi-better-background-tasks/src/test-support/native-background.ts";
import { readWindowsInstalledTree, retainInstalledGeneration } from "../extensions/runtime-generation/generation.ts";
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
  return { installed, entry, commit };
}

const readChunk = promisify(read);

test("Windows tree reports a file's ACL before its ctime and preserves walk-order failures", async t => {
  const agent = mkdtempSync(join(tmpdir(), "generation-acl-order-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const { installed, commit } = provision(agent);
  const npm = join(agent, "npm"), stale = join(installed, "a"), later = join(installed, "b");
  writeFileSync(stale, "a");
  writeFileSync(later, "b");
  commit();
  await delay(25);
  writeFileSync(stale, "a");
  const committed = lstatSync(join(npm, "node_modules", ".package-lock.json"), { bigint: true });
  assert.ok(lstatSync(stale, { bigint: true }).ctimeNs > committed.ctimeNs);

  const aclRefusal = new Error("untrusted Allow access mask");
  const verify = async (unsafe: string) => {
    const opened = new Map<number, string>();
    try {
      return await readWindowsInstalledTree(npm, () => {}, path => {
        if (path === unsafe) throw aclRefusal;
        const fd = openSync(path, "r");
        opened.set(fd, path);
        return fd;
      }, undefined, async (...args) => {
        assert.notEqual(opened.get(args[0]), stale, "Read a file whose ctime is past the lock commit");
        return readChunk(...args);
      });
    } finally {
      for (const fd of opened.keys()) assert.throws(() => fstatSync(fd), { code: "EBADF" });
    }
  };
  await assert.rejects(verify(stale), error => error === aclRefusal);
  await assert.rejects(verify(later), /Installed path changed after npm committed .*a$/);
});

test("Windows tree content reads overlap with bounded buffers and keep the serial digests", async t => {
  const agent = mkdtempSync(join(tmpdir(), "generation-overlap-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const { installed, commit } = provision(agent);
  for (let index = 0; index < 12; index++) writeFileSync(join(installed, `data-${index}`), Buffer.alloc(70000, index));
  commit();
  const npm = join(agent, "npm");
  const content = createHash("sha256"), fingerprint = createHash("sha256");
  const stamp = (path: string) => {
    const stat = lstatSync(path, { bigint: true });
    return [stat.dev, stat.ino, stat.ctimeNs, stat.size, stat.mode].map(String);
  };
  const publicLock = join(npm, "package-lock.json"), hiddenLock = join(npm, "node_modules", ".package-lock.json");
  fingerprint.update(JSON.stringify([stamp(publicLock), stamp(hiddenLock)]));
  fingerprint.update(readFileSync(publicLock)).update(readFileSync(hiddenLock));
  function serial(path: string, key: string): number {
    const stat = lstatSync(path);
    fingerprint.update(JSON.stringify([key, stamp(path)]));
    content.update(JSON.stringify([key, stat.isDirectory() ? "directory" : String(stat.size)]));
    if (stat.isDirectory()) return readdirSync(path).filter(name => name !== ".package-lock.json").sort().reduce((total, name) => total + serial(join(path, name), `${key}/${name}`), 0);
    content.update(createHash("sha256").update(readFileSync(path)).digest());
    return stat.size;
  }
  const bytes = serial(join(npm, "node_modules"), "node_modules");
  let active = 0, peak = 0, largest = 0;
  const actual = await readWindowsInstalledTree(npm, () => {}, path => openSync(path, "r"), undefined, async (...args) => {
    largest = Math.max(largest, args[1].length);
    peak = Math.max(peak, ++active);
    try { await delay(8); return await readChunk(...args); }
    finally { active--; }
  });
  assert.deepEqual(actual, { bytes, fingerprint: fingerprint.digest("hex"), contents: content.digest("hex") });
  assert.equal(peak, 4);
  assert.equal(largest, 65536);
});

test("Windows tree waits for peer reads and rejects a replaced file even with identical bytes", { skip: !posix }, async t => {
  const agent = mkdtempSync(join(tmpdir(), "generation-read-race-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const { installed, commit } = provision(agent);
  const replaced = join(installed, "a"), failed = join(installed, "b");
  writeFileSync(replaced, "same");
  writeFileSync(failed, "peer");
  commit();
  const opened = new Map<number, string>();
  let peerCompleted = false;
  const selected = readWindowsInstalledTree(join(agent, "npm"), () => {}, path => {
    const fd = openSync(path, "r");
    opened.set(fd, path);
    return fd;
  }, undefined, async (...args) => {
    const path = opened.get(args[0]);
    if (path === replaced) {
      renameSync(path, join(agent, "removed-object"));
      writeFileSync(path, "same");
    }
    if (path === failed) {
      await delay(20);
      peerCompleted = true;
      throw new Error("peer read failed");
    }
    return readChunk(...args);
  });
  await assert.rejects(selected, /Installed file changed during reading .*a$/);
  assert.ok(peerCompleted);
  for (const fd of opened.keys()) assert.throws(() => fstatSync(fd), { code: "EBADF" });
});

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

test("concurrent starts publish one Server build and subsequent starts skip the source walk", { skip: !posix, timeout: 30_000 }, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "shared-build-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const npm = join(agent, "npm"), modules = join(npm, "node_modules");
  const installed = join(modules, "pi-better-harness");
  const harness = "node_modules/pi-better-harness", server = harness + "/node_modules/pi-better-server";
  const dependency = "node_modules/@runtime/helper";
  const unrelated = "node_modules/other-plugin";
  const packages = {
    [harness]: { version: "1", integrity: "h", dependencies: { "pi-better-server": "1", "other-plugin": "1" } },
    [server]: { version: "1", integrity: "s", dependencies: { "@runtime/helper": "1" }, optionalDependencies: { absent: "1" } },
    [dependency]: { version: "1", integrity: "d" },
    [unrelated]: { version: "1", integrity: "u" },
  };
  const commit = () => {
    writeFileSync(join(npm, "package-lock.json"), JSON.stringify({ lockfileVersion: 3,
      packages: { ...packages, "node_modules/absent": { optional: true, version: "1" } } }));
    writeFileSync(join(modules, ".package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
  };
  for (const [key, entry] of Object.entries(packages)) {
    mkdirSync(join(npm, key), { recursive: true });
    writeFileSync(join(npm, key, "package.json"), JSON.stringify(entry));
  }
  symlinkSync(agent, join(npm, unrelated, "must-not-visit"));
  writeFileSync(join(npm, server, "entry.js"), "export default 1");
  commit();
  const source = pathToFileURL(join(import.meta.dirname, "../extensions/runtime-generation/generation.ts")).href;
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { retainInstalledGeneration, resolveRetainedDependency } from ${JSON.stringify(source)};
    const modules = ${JSON.stringify(modules)}, copies = [], walks = [];
    const { cpSync, readdirSync, openSync } = fs;
    if (process.argv[1] === "interrupt") fs.openSync = (path, ...args) => {
      if (String(path).endsWith("/lease")) fs.renameSync(modules + "/.replacement", modules + "/.package-lock.json");
      return openSync(path, ...args);
    };
    fs.cpSync = (path, ...args) => { copies.push(path); return cpSync(path, ...args); };
    fs.readdirSync = (path, ...args) => {
      if (String(path).startsWith(modules)) walks.push(path);
      return readdirSync(path, ...args);
    };
    syncBuiltinESMExports();
    const { root } = retainInstalledGeneration(${JSON.stringify(agent)}, ${JSON.stringify(installed)});
    const entry = resolveRetainedDependency(root, "pi-better-server/entry.js");
    console.log(JSON.stringify({ root, entry, copies, walks }));`;
  async function start() {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script]);
    return JSON.parse(stdout) as { root: string; entry: string; copies: string[]; walks: string[] };
  }
  const starts = await Promise.all(Array.from({ length: 16 }, start));
  const { root, entry } = starts[0]!;
  assert.equal(new Set(starts.map(s => s.root)).size, 1);
  assert.deepEqual(starts.flatMap(s => s.copies).sort(), [harness, server, dependency].map(key => join(npm, key)).sort());
  assert.equal(starts.filter(s => s.walks.length).length, 1);
  assert.ok(starts.every(s => !s.walks.includes(modules)));
  assert.equal(readFileSync(entry, "utf8"), "export default 1");
  assert.equal(existsSync(join(root, "../other-plugin")), false);
  packages[unrelated]!.integrity = "new-unrelated-tarball";
  commit();
  assert.deepEqual(await start(), { root, entry, copies: [], walks: [] });
  writeFileSync(join(modules, ".replacement"), readFileSync(join(modules, ".package-lock.json")));
  await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, "interrupt"]),
    /npm lock changed during runtime selection/);
  assert.deepEqual(await start(), { root, entry, copies: [], walks: [] });
  const manifest = join(npm, server, "package.json");
  writeFileSync(manifest, JSON.stringify({ version: "2" }));
  await assert.rejects(start(), /Cannot select a committed Runtime generation/);
  writeFileSync(manifest, JSON.stringify(packages[server]));
  packages[dependency]!.integrity = "new-helper-tarball";
  commit();
  const updated = await start();
  assert.notEqual(updated.root, root);
  assert.equal(existsSync(root), false);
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
  assert.deepEqual(readdirSync(join(agent, "runtime-generations-wave0")), ["publication.sqlite"]);
});

test("reclaims only after an inherited reader exits, including after foreground death", { skip: !posix, timeout: 10_000 }, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "generation-lease-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const { installed, entry, commit } = provision(agent);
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
  entry.version = "2.0.0";
  writeFileSync(join(installed, "package.json"), JSON.stringify(entry));
  commit();
  assert.equal(sweep(), true, "worker still holds the retired build");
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
