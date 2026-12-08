import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const fixture = fileURLToPath(import.meta.url);
const json = path => JSON.parse(readFileSync(path, "utf8"));
const load = path => import(pathToFileURL(path).href);
const harnessAt = agent => join(agent, "npm", "node_modules", "pi-better-harness");
const stateAt = agent => join(agent, "runtime-generations-windows-v1");
const version = async root => (await import(pathToFileURL(join(root, "package.json")).href, { with: { type: "json" } })).default.version;

// Loaded by the real host Node/Pi CLI, alongside the installed retained Direct entry.
export default function probe(pi) {
  pi.on("session_start", async (_event, ctx) => {
    let paths;
    pi.events.emit("pi-better-harness:runtime-generation-path-v1", { reply(value) { paths = value; } });
    assert.ok(paths, "The retained Direct entry did not activate");
    const agent = process.env.PI_CODING_AGENT_DIR;
    const { retainInstalledGeneration } = await load(join(paths.root, "extensions/runtime-generation/generation.ts"));
    const generation = retainInstalledGeneration(agent, harnessAt(agent));
    assert.equal(generation.root, paths.root);
    process.on("message", async action => {
      try {
        if (action === "inspect") {
          process.send({ version: await version(paths.root) });
        } else if (action === "stale") {
          const stale = join(stateAt(agent), `live-${process.pid}-staleA`);
          mkdirSync(stale);
          const { createWindowsGenerationLease } = await load(join(paths.root, "extensions/runtime-generation/windows-lease.ts"));
          closeSync(createWindowsGenerationLease(stale));
          const unrelated = spawn(process.execPath, ["-e", waitForFile, join(ctx.cwd, "release-unrelated")], {
            detached: true, stdio: "ignore", windowsHide: true,
          });
          await once(unrelated, "spawn");
          unrelated.unref();
          process.send({ stale: basename(stale), unrelated: unrelated.pid });
        } else if (action === "start") {
          const { createLocalSupervisor } = await load(join(paths.root, "node_modules/pi-better-background-tasks/src/supervisor/supervisor.ts"));
          const supervisor = createLocalSupervisor({ directory: join(ctx.cwd, "supervisor"), generationLease: generation.leaseFd });
          const result = await supervisor.start({ token: "generation-retention", cwd: ctx.cwd, timeoutSeconds: 150,
            argv: [process.execPath, "-e", waitForFile, join(ctx.cwd, "release-runner"), join(paths.root, "package.json")] });
          assert.equal(result.claimed, true, readFileSync(join(result.taskDir, "events.log"), "utf8"));
          process.send({ taskDir: result.taskDir, runner: result.inspection.claim.pid });
        }
      } catch (error) {
        process.send({ error: error.stack ?? String(error) });
      }
    });
    process.send({ root: paths.root, reclaimed: paths.reclaimed, pid: process.pid, node: process.execPath });
  });
}

// Both processes are bounded even when a fixture assertion fails. The runner's
// real command reads the old generation for the first time after Pi exits.
const waitForFile = `const fs = require('node:fs');
const deadline = Date.now() + 145000;
const timer = setInterval(() => {
  if (Date.now() > deadline) process.exit(2);
  if (!fs.existsSync(process.argv[1])) return;
  clearInterval(timer);
  if (process.argv[2]) console.log(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).version);
}, 50);`;

async function select(agent) {
  const installed = harnessAt(agent);
  const { retainInstalledGeneration } = await load(join(installed, "extensions/runtime-generation/generation.ts"));
  const selection = retainInstalledGeneration(agent, installed);
  console.log(JSON.stringify({ root: selection.root, reclaimed: selection.reclaimed, version: await version(selection.root) }));
}

async function eventually(probe, message, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (!probe()) {
    assert.ok(Date.now() < deadline, message);
    await delay(50);
  }
}

async function run(agent, npm, packs) {
  assert.equal(`${process.platform}-${process.arch}`, "win32-x64");
  const cwd = process.cwd(); // Existing SDK install and tsx loader.
  const npmRoot = join(agent, "npm");
  const installed = harnessAt(agent);
  const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", NODE_DISABLE_COMPILE_CACHE: "1" };
  const npmArgs = ["--prefer-offline", "--no-audit", "--no-fund", "--ignore-scripts"];
  const invoke = (args, options = {}) => execFileSync(process.execPath, args, {
    cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", timeout: 120000, ...options,
  });
  const install = paths => invoke([npm, "install", "--save-exact", ...npmArgs, "--prefix", npmRoot, ...paths]);
  mkdirSync(npmRoot, { recursive: true });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ piBetterHarness: { runtime: { executionMode: "direct" } } }));
  writeFileSync(join(npmRoot, "package.json"), '{"private":true}');
  install([...packs, "@earendil-works/pi-coding-agent@1.7.0", "@earendil-works/pi-ai@1.7.0", "@earendil-works/pi-tui@1.7.0"]);
  const old = packs.find(path => basename(path).startsWith("pi-better-harness-"));
  assert.ok(old);
  const aVersion = json(join(installed, "package.json")).version;
  const stage = join(agent, "pack-b"), bVersion = "999.0.0-generation-test";
  mkdirSync(stage);
  execFileSync(join(process.env.SystemRoot, "System32", "tar.exe"), ["-xf", old, "--strip-components=1", "-C", stage], { windowsHide: true });
  const manifestPath = join(stage, "package.json");
  writeFileSync(manifestPath, JSON.stringify({ ...json(manifestPath), version: bVersion }));
  invoke([npm, "pack", "--ignore-scripts", "--pack-destination", agent], { cwd: stage });
  const next = join(agent, `pi-better-harness-${bVersion}.tgz`);
  assert.ok(existsSync(next));

  const pi = join(cwd, "node_modules", "@earendil-works", "pi-coding-agent");
  const bin = json(join(pi, "package.json")).bin;
  const entry = join(installed, "extensions/runtime-generation/index.ts");
  const owner = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(pi, typeof bin === "string" ? bin : bin.pi),
    "--mode", "rpc", "--no-extensions", "--extension", entry, "--extension", fixture], {
    cwd: agent, env, windowsHide: true, stdio: ["pipe", "inherit", "inherit", "ipc"],
  });
  const ownerExit = once(owner, "exit");
  async function message(action) {
    const response = once(owner, "message", { signal: AbortSignal.timeout(60000) });
    if (action) owner.send(action);
    const [data] = await response;
    assert.ok(!data.error, data.error);
    return data;
  }
  const selectArgs = ["--import", "tsx", fixture, "--select", agent];
  const sweep = () => JSON.parse(invoke(selectArgs));
  const release = name => writeFileSync(join(agent, name), "release");
  let interrupted;
  let firstFailure;
  try {
    const a = await message();
    assert.equal(a.pid, owner.pid);
    assert.equal(a.node, process.execPath);
    const { stale, unrelated } = await message("stale");
    const uncertain = join(stateAt(agent), `live-${process.pid}-absent`);
    mkdirSync(uncertain);
    install([next]);
    const b = sweep();
    assert.equal(b.version, bVersion);
    assert.ok(b.reclaimed.includes(stale), "An unrelated live PID delayed reclamation");
    assert.ok(existsSync(uncertain), "A missing lease was interpreted as released");
    assert.ok(existsSync(a.root), "The live foreground's copy disappeared during update");
    assert.equal((await message("inspect")).version, aVersion);
    const { taskDir, runner } = await message("start");

    // Stop real npm after reification replaced the package, before it can commit
    // the hidden installed lock. The preload is confined to this one fixture npm.
    const barrier = join(agent, "npm-before-hidden-lock"), preload = join(agent, "pause-npm.cjs");
    writeFileSync(preload, `const fs = require('node:fs/promises');
const write = fs.writeFile;
fs.writeFile = async function (path, ...args) {
  if (String(path).endsWith('/.package-lock.json') || String(path).endsWith('\\\\.package-lock.json')) {
    await write(${JSON.stringify(barrier)}, 'ready');
    await require('node:timers/promises').setTimeout(45000);
  }
  return write.call(this, path, ...args);
};`);
    interrupted = spawn(process.execPath, ["--require", preload, npm, "install", "--save-exact", ...npmArgs,
      "--prefix", npmRoot, old], { cwd, env, stdio: "inherit", windowsHide: true });
    const interruptedExit = once(interrupted, "exit");
    await eventually(() => existsSync(barrier), "npm did not reach the hidden-lock commit barrier", 45000);
    assert.equal(json(join(installed, "package.json")).version, aVersion, "Rollback had not reified before interruption");
    interrupted.kill("SIGKILL");
    await interruptedExit;
    assert.throws(() => execFileSync(process.execPath, selectArgs, { cwd, env, windowsHide: true, timeout: 60000 }),
      /Cannot select a committed Runtime generation/);
    assert.equal((await message("inspect")).version, aVersion);
    install([old]);
    assert.equal(sweep().version, aVersion);

    owner.kill("SIGKILL");
    await ownerExit;
    process.kill(runner, 0);
    assert.equal(sweep().version, aVersion);
    assert.ok(existsSync(a.root), "A surviving Background runner did not retain generation A");
    release("release-runner");
    const terminal = join(taskDir, "result.json");
    await eventually(() => existsSync(terminal), "The surviving runner did not publish its result");
    assert.equal(json(terminal).exitCode, 0, JSON.stringify(json(terminal)));
    assert.equal(readFileSync(join(taskDir, "stdout.log"), "utf8").trim(), aVersion);
    // PID observations are test evidence only. Production uses the lease handle.
    await eventually(() => { try { process.kill(runner, 0); return false; } catch (error) { if (error.code === "ESRCH") return true; throw error; } },
      "The completed runner did not exit");
    const reclaimed = sweep().reclaimed;
    assert.ok(reclaimed.includes(basename(dirname(dirname(a.root)))) && !existsSync(a.root), "A was not reclaimed after final release");
    process.kill(unrelated, 0);
    assert.ok(existsSync(uncertain));

    const untrusted = join(installed, "extensions/runtime-generation/task-record.ts");
    execFileSync(join(process.env.SystemRoot, "System32", "icacls.exe"), [untrusted, "/grant", "*S-1-1-0:R"], { windowsHide: true });
    assert.throws(() => execFileSync(process.execPath, selectArgs, { cwd, env, windowsHide: true, timeout: 60000 }),
      /task-record\.ts: untrusted Allow access mask/);
    console.log(JSON.stringify({ check: "Windows installed generation retention", aVersion, bVersion, hostNode: process.version,
      foregroundPid: owner.pid, runnerPid: runner, interruptedReification: true, rollback: true, reclaimedAfterExit: true, unsafeAclRefused: true }));
  } catch (error) {
    firstFailure = error;
    throw error;
  } finally {
    try {
      if (interrupted?.exitCode === null && interrupted.signalCode === null) interrupted.kill("SIGKILL");
      release("release-runner");
      release("release-unrelated");
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      await ownerExit;
    } catch (error) {
      console.error("Windows generation fixture cleanup failed", error);
      if (!firstFailure) throw error;
    }
  }
}

if (process.argv[2] === "--select") await select(resolve(process.argv[3]));
if (process.argv[2] === "--generation-test") await run(resolve(process.argv[3]), process.argv[4], process.argv.slice(5));
