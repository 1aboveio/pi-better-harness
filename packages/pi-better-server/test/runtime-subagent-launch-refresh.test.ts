import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { processMatchesStart } from "../src/daemon-owner.ts";
import { WorkQueryExecutor } from "../src/runtime/query-executor.ts";
import { startDaemon } from "../src/server.ts";
import { makeEnv, waitFor } from "./helpers.ts";

test("overlapping managed launch receipts share one trailing liveness refresh", { timeout: 30_000 }, async t => {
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

  const daemon = await startDaemon({ serverDir: env.serverDir, sessionIdleMs: 0, daemonIdleMs: 0 });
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
    for (const id of launched) {
      const { pid, pidStartTime } = JSON.parse(readFileSync(join(env.root, "pi-better-subagents/runs", id, "meta.json"), "utf8"));
      try { await waitFor(`fixture worker ${id} to exit`, () => !processMatchesStart(pid, pidStartTime), 3000); }
      catch (error) {
        if (processMatchesStart(pid, pidStartTime)) process.kill(pid, "SIGKILL");
        throw error;
      }
    }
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
