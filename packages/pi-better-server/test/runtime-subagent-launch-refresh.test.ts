import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { killProcessTree } from "../../pi-better-subagents/spawn.ts";
import { processMatchesStart } from "../src/daemon-owner.ts";
import { WorkQueryExecutor } from "../src/runtime/query-executor.ts";
import { startSourceRuntime } from "./support/source-runtime.ts";
import { makeEnv, waitFor } from "./helpers.ts";
import { privateRuntimeNode } from "./private-runtime-node.ts";

const privateNode = privateRuntimeNode().node;
const needsPrivateNode = privateNode !== realpathSync(process.execPath);

test("overlapping managed launch receipts share one trailing liveness refresh", { timeout: needsPrivateNode ? 40_000 : 30_000 }, async t => {
  // The liveness probe and the real daemon must execute in the same process.
  if (needsPrivateNode) {
    const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
    try {
      const { stdout } = await promisify(execFile)(privateNode, [
        "--import", "tsx", "--import", "../../scripts/isolate-registry.mjs",
        "--test", "--test-reporter=tap", fileURLToPath(import.meta.url),
      ], { cwd: fileURLToPath(new URL("..", import.meta.url)), env, signal: t.signal });
      t.diagnostic(stdout.trim());
    } catch (error) {
      const child = error as Error & { stdout?: string; stderr?: string };
      if (child.stdout) t.diagnostic(child.stdout.trim());
      if (child.stderr) t.diagnostic(child.stderr.trim());
      throw error;
    }
    return;
  }

  const env = makeEnv();
  const release = join(env.cwd, "release");
  Object.assign(process.env, env.vars, { TMPDIR: env.root, LAUNCH_WORKSPACE: env.cwd,
    LAUNCH_ENTERED: join(env.cwd, "entered"), LAUNCH_RELEASE: release });
  writeFileSync(join(env.agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline-fixture" } }));
  writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ piBetterHarness: { subagents: {
    maxConcurrent: 2, defaultTools: "read", providerExtensions: { openai: new URL("./support/subagent-offline-model.ts", import.meta.url).pathname },
  } } }));

  let finishFirstRefresh!: () => void;
  const firstRefresh = new Promise<void>(resolve => { finishFirstRefresh = resolve; });
  let refreshCount = 0;
  let trailingReasons: Awaited<ReturnType<WorkQueryExecutor["livenessReasons"]>> | undefined;
  const readLiveness = WorkQueryExecutor.prototype.livenessReasons;
  t.mock.method(WorkQueryExecutor.prototype, "livenessReasons", async function (this: WorkQueryExecutor) {
    if (++refreshCount === 1) {
      await firstRefresh;
      throw new Error("fixture read failure");
    }
    return trailingReasons = await readLiveness.call(this);
  });

  const daemon = await startSourceRuntime({ serverDir: env.serverDir, sessionIdleMs: 0, daemonIdleMs: 0 });
  t.after(async () => { finishFirstRefresh(); await daemon.stop(); });
  writeFileSync(join(env.agentDir, "server-registration-v1.json"), JSON.stringify({ version: 1, agentDir: env.agentDir, serverDir: env.serverDir }));
  const parent = fork(new URL("./support/subagent-launch-sdk.mjs", import.meta.url), [], {
    execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  parent.stderr!.on("data", data => { stderr += data; });
  const exited = once(parent, "exit");
  t.after(async () => {
    if (parent.connected) parent.send({ stop: true });
    const kill = setTimeout(() => parent.kill("SIGKILL"), 2000);
    try { await exited; } finally { clearTimeout(kill); }
  });

  const launched = new Set<string>();
  t.after(async () => {
    writeFileSync(release, "release");
    await Promise.all([...launched].map(async id => {
      const { pid, pidStartTime } = JSON.parse(readFileSync(join(env.root, "pi-better-subagents/runs", id, "meta.json"), "utf8"));
      const workerExited = () => !processMatchesStart(pid, pidStartTime);
      const label = `fixture worker ${id} to exit`;
      // The offline provider can finish normally once the release file exists.
      // On macOS a group signal can fail while the worker is exiting.
      const released = await waitFor(label, workerExited, 1000).catch(() => false);
      if (released || workerExited()) return;
      killProcessTree(pid, "SIGKILL");
      await waitFor(label, workerExited, 3000);
    }));
  });
  assert.equal((await Promise.race([once(parent, "message"), exited.then(() => { throw new Error(stderr); })]))[0].ready, true);
  const launch = async (key: string) => {
    const response = once(parent, "message");
    parent.send({ key, params: { prompt: "Execute fixture", model: "openai/gpt-4.1", callback: false, tools: "read", skills: [] } });
    const [message] = await response;
    assert.equal(message.error, undefined, `${message.stack ?? message.error}\n${stderr}`);
    assert.equal(message.result.details.launched, true);
    const id: string = message.result.details.runId;
    launched.add(id);
    return id;
  };

  const first = await launch("first");
  const later = await launch("later");
  assert.notEqual(later, first);
  assert.equal(await launch("first"), first);
  assert.equal(await launch("later"), later);
  assert.equal(refreshCount, 1, "successful receipts should return without queuing more reads behind the held refresh");

  finishFirstRefresh();
  const reasons = await waitFor("trailing liveness refresh after the read failure", () => trailingReasons, 5000);
  assert.equal(refreshCount, 2, "all later receipts require only one trailing refresh");
  assert.ok(reasons.some(reason => reason.id === later), "the trailing refresh observes the later launch");
});
