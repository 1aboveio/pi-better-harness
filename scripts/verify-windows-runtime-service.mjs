import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

async function verifyWorkerTree(runtime, staging) {
  const { windowsProcessStart, stopWindowsProcess } = await import(pathToFileURL(join(runtime.root, "src/runtime/windows-native.ts")));
  const marker = join(staging, "worker-pids.json"), launcher = join(staging, "test-cli.mjs");
  writeFileSync(launcher, `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const leaf = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
    writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.pid, leaf.pid]));
    setTimeout(() => {}, 60000);
  `);
  const options = { cwd: staging, windowsHide: true, stdio: "ignore" };
  const other = spawn(runtime.node, ["-e", "setTimeout(() => {}, 60000)"], options);
  const worker = spawn(runtime.node, [join(runtime.root, "src/runtime/domain/subagents/child-runtime.mjs"), launcher], options);
  const deadline = Date.now() + 10000;
  try {
    while (!existsSync(marker)) {
      assert.equal(worker.exitCode, null, "worker bootstrap exited before publishing its child PIDs");
      assert.ok(Date.now() < deadline, "worker startup timed out");
      await delay(50);
    }
    const descendants = JSON.parse(readFileSync(marker, "utf8"));
    const start = windowsProcessStart(worker.pid), otherStart = windowsProcessStart(other.pid);
    assert.ok(start && otherStart && descendants.every(pid => windowsProcessStart(pid)));
    assert.throws(() => stopWindowsProcess(worker.pid, "1"), /creation time differs/);
    assert.throws(() => stopWindowsProcess(other.pid, undefined), /verify/);
    stopWindowsProcess(worker.pid, start);
    while (descendants.some(pid => { try { process.kill(pid, 0); return true; } catch { return false; } })) {
      assert.ok(Date.now() < deadline, "worker descendants survived termination");
      await delay(50);
    }
    assert.equal(windowsProcessStart(other.pid), otherStart);
    console.log(`Stopped worker ${worker.pid} and descendants ${descendants.join(", ")}; unrelated process ${other.pid} retained its identity.`);
  } finally { worker.kill(); other.kill(); }
}

async function verifyOwnerLock(runtime, staging) {
  const module = pathToFileURL(join(runtime.root, "src/daemon-owner.ts")).href;
  const { claimDaemonOwner, currentOwnerIdentity, inspectDaemonOwner } = await import(module);
  const directory = join(staging, "owner fixture");
  mkdirSync(directory);
  const release = claimDaemonOwner(directory);
  const tryClaim = `import { claimDaemonOwner } from ${JSON.stringify(module)};
    try { claimDaemonOwner(${JSON.stringify(directory)})(); process.exitCode=1; }
    catch (error) { if (!String(error).includes("already running")) throw error; }`;
  try { execFileSync(runtime.node, ["--input-type=module", "-e", tryClaim], { windowsHide: true }); }
  finally { release(); }
  const lock = join(directory, "daemon-owner");
  const owner = currentOwnerIdentity();
  const record = join(lock, `owner-${owner.token}.json`);
  mkdirSync(lock);
  writeFileSync(record, JSON.stringify({ ...owner, start: undefined }));
  assert.equal(inspectDaemonOwner(directory).status, "ambiguous");
  assert.throws(() => claimDaemonOwner(directory), /already running/);
  writeFileSync(record, JSON.stringify({ ...owner, start: "1" }));
  assert.equal(inspectDaemonOwner(directory).status, "dead");
  claimDaemonOwner(directory)();
  assert.equal(inspectDaemonOwner(directory).status, "missing");
  rmSync(directory, { recursive: true });
  console.log("Concurrent claimant refused, ambiguous live owner preserved and stale creation time safely reclaimed.");
}

export async function verifyWindowsService(runtime, staging, exchange) {
  await verifyOwnerLock(runtime, staging);
  await verifyWorkerTree(runtime, staging);
  const agent = join(staging, "agent profile"), server = join(agent, "server");
  mkdirSync(server, { recursive: true });
  const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SERVER_DIR: server,
    PI_SERVER_RUNTIME_IDLE_MS: "12000", PI_SERVER_DAEMON_IDLE_MS: "12000" };
  const log = join(staging, "service.log");
  const fd = openSync(log, "a");
  const cli = spawn(runtime.node, [runtime.entrypoint, "--agent", "pi"], {
    cwd: runtime.root, env, windowsHide: true, detached: true, stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  const exit = new Promise(resolve => cli.once("exit", resolve));
  const { socketPathFor } = await import(pathToFileURL(join(runtime.root, "src/runtime/socket.ts")));
  const pipe = socketPathFor(server);
  const rootModule = pathToFileURL(join(runtime.root, "src/daemon-owner.ts")).href;
  const statusModule = pathToFileURL(join(runtime.root, "src/runtime/client.ts")).href;
  const probe = `import {runtimeStatus} from ${JSON.stringify(statusModule)};
    const result=await runtimeStatus(${JSON.stringify(pipe)}, ${JSON.stringify(agent)}, {build:${JSON.stringify(runtime.build)}});
    console.log(JSON.stringify(result));`;
  const freshClient = () => JSON.parse(execFileSync(runtime.node, ["--input-type=module", "-e", probe],
    { env, encoding: "utf8", windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }));
  try {
    const deadline = Date.now() + 30000;
    let first;
    do {
      try { first = freshClient(); break; } catch (cause) {
        if (cli.exitCode !== null || Date.now() > deadline) throw new Error("Windows service startup: " + readFileSync(log, "utf8"), { cause });
        await delay(200);
      }
    } while (true);
    const second = freshClient();
    assert.equal(second.instanceId, first.instanceId);
    const { inspectDaemonOwner, ownerIdentityVerified } = await import(rootModule);
    const owner = inspectDaemonOwner(server);
    assert.equal(owner.status, "live");
    assert.equal(owner.owner.token, first.instanceId);
    assert.ok(ownerIdentityVerified(owner.owner));
    assert.equal(ownerIdentityVerified({ ...owner.owner, start: "1" }), false);
    writeFileSync(join(exchange, "pipe.txt"), pipe, { flag: "wx" });
    while (!existsSync(join(exchange, "denied"))) {
      if (existsSync(join(exchange, "failed")) || Date.now() > deadline) throw new Error("Cross-user denial check failed or timed out");
      await delay(100);
    }
    assert.equal(freshClient().instanceId, first.instanceId);
    console.log(`Two fresh clients reconnected to service ${first.instanceId}, pid ${owner.owner.pid}, creation time ${owner.owner.start}. Foreign account denied.`);
    const code = await Promise.race([exit, delay(45000, "timeout", { ref: false })]);
    assert.equal(code, 0, readFileSync(log, "utf8"));
    assert.equal(inspectDaemonOwner(server).status, "missing");
  } catch (error) {
    console.error(readFileSync(log, "utf8"));
    throw error;
  }
}
