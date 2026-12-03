import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export async function verifyWindowsService(runtime, staging, exchange) {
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
      if (Date.now() > deadline) throw new Error("Timed out waiting for cross-user denial");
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
