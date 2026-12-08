import { getAgentDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { startEmbeddedProbe } from "pi-better-server/src/runtime/embedded.ts";
import { acquireMutationStore } from "pi-better-server/src/runtime/mutation-store.ts";
// @ts-expect-error Generated canonical admission identity module.
import { readAdmissionStartToken } from "pi-better-server/src/runtime/domain/background-service/process-identity.domain.mjs";

const stopParams = (id: string) => ({ id, action: "stop", request_id: "embedded-cancel" });
const stopDigest = "55d174475db6a833691f0e0d55de87970a760c167ceb5cc5b8be9ff9a5338e77";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const report: Record<string, any> = { foregroundPid: process.pid, execPath: process.execPath, pi: VERSION, node: process.version,
      platform: process.platform, arch: process.arch, stagesMs: {} };
    const lag = monitorEventLoopDelay({ resolution: 5 });
    lag.enable();
    const start = performance.now();
    const finish = (name: string) => { report.stagesMs[name] = performance.now() - start; };
    const agentDir = getAgentDir();
    const owner = { kind: "parent-session", workspace: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() };
    const scope = { background: true, cwd: owner.workspace, sessionId: owner.sessionId };
    const marker = join(ctx.cwd, "command-pid");
    let host: ReturnType<typeof startEmbeddedProbe> | undefined;
    let taskId: string | undefined;
    let invoke: ((tool: string, params: unknown, parametersDigest?: string, policy?: unknown) => Promise<any>) | undefined;
    try {
      host = startEmbeddedProbe(agentDir, message => console.error(message));
      assert.throws(() => startEmbeddedProbe(agentDir), /requires fresh task state/);
      const { client, pid, threadId } = host;
      Object.assign(report, { hostPid: pid, hostThread: threadId });
      const hello = await client.ready;
      assert.equal(hello.piVersion, VERSION);
      assert.equal(hello.nodeVersion, process.versions.node);
      assert.ok(!hello.build);
      assert.ok(!hello.capabilities.includes("native-client-v1"));
      await assert.rejects(client.request("list_sessions"), /Unsupported Embedded/);
      await assert.rejects(client.request("runtime_cancel_task", { credential: "invalid" }), /permission-unavailable/);
      finish("hello");
      await client.subscribe(scope);
      const events: Array<{ id: string; status: string; seq: number }> = [];
      const unsubscribe = client.onChange(snapshot => {
        for (const row of snapshot.rows) events.push({ id: row.meta.id, status: row.meta.status, seq: snapshot.seq });
      });
      const directory = join(agentDir, "background-tool-admission");
      mkdirSync(directory, { mode: 0o700 });
      invoke = async (tool, params, parametersDigest, policy) => {
        const id = randomUUID(), secret = randomBytes(32).toString("hex"), path = join(directory, `${id}.json`);
        writeFileSync(path, JSON.stringify({ version: 2, id, secretHash: createHash("sha256").update(secret).digest("hex"),
          instanceId: hello.instanceId, key: randomUUID(), tool, params, parametersDigest, policy, owner,
          branchIds: ctx.sessionManager.getBranch().flatMap(entry => "id" in entry ? [entry.id] : []), projectTrusted: ctx.isProjectTrusted(),
          pid: process.pid, start: readAdmissionStartToken(process.pid) }), { flag: "wx", mode: 0o600 });
        try { return await client.request("runtime_background_tool", { authority: { id, secret } }); }
        finally { rmSync(path, { force: true }); }
      };
      const command = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`;
      const params = { shell: false, argv: [process.execPath, "-e", command], callback: false, timeout_seconds: 20 };
      const spawnDigest = "749d1a800ac365c2b920433e293545df74e81598323c4fcb31cc8c9681e168f8";
      await assert.rejects(client.request("runtime_background_tool", { authority: { id: randomUUID(), secret: "0".repeat(64) } }), /ENOENT/);
      await assert.rejects(invoke("bg_task_spawn", params, "wrong-digest"), /capability-mismatch/);
      const blocked = await invoke("bg_task_spawn", params, spawnDigest, { state: "failed", reason: "probe policy refusal" });
      assert.match(JSON.stringify(blocked), /probe policy refusal|sandbox.*failed/i);
      assert.equal(existsSync(marker), false);
      const result = await invoke("bg_task_spawn", params, spawnDigest);
      taskId = result.details?.id;
      assert.ok(taskId && result.details?.operationId, JSON.stringify(result));
      finish("launch");
      const until = async (label: string, predicate: () => boolean) => {
        const deadline = performance.now() + 6000;
        while (!predicate()) {
          assert.ok(performance.now() < deadline, label);
          await delay(20);
        }
      };
      await until("real command and running subscription event", () => existsSync(marker) && events.some(e => e.id === taskId && e.status === "running"));
      finish("runningEvent");
      const query = await client.get({ ...scope, id: taskId, detail: true });
      assert.equal(query.rows.find(row => row.meta.id === taskId)?.meta.status, "running");
      finish("query");
      const pidOfCommand = Number(readFileSync(marker, "utf8"));
      const taskDir = join(tmpdir(), "pi-better-background-tasks", "supervisor", "tasks", taskId);
      const claim = JSON.parse(readFileSync(join(taskDir, "claim.json"), "utf8"));
      const processTable = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" }).trim().split("\n").map(line => {
        const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)!;
        return { pid: Number(pid), parent: Number(parent), command };
      });
      const expectedPids = new Set([process.pid, pidOfCommand, claim.pid]);
      const processes = processTable.filter(item => expectedPids.has(item.pid) || expectedPids.has(item.parent));
      report.processes = processes;
      assert.ok(processes.some(item => item.pid === claim.pid));
      assert.ok(processes.some(item => item.pid === pidOfCommand));
      const sockets = execFileSync("lsof", ["-nP", "-a", "-p", [...expectedPids].join(","), "-F", "ptn"], { encoding: "utf8" });
      report.socketEntries = [...sockets.matchAll(/^t(unix|IPv[46])\nn(.*)$/gmi)].map(([, type, name]) => ({ type, name }));
      assert.ok(report.socketEntries.every(({ type, name }: {type: string; name: string}) =>
        type.toLowerCase() === "unix" && /^(->|\(none\)|type=)/.test(name)), JSON.stringify(report.socketEntries));
      const cancelled = await invoke("bg_task", stopParams(taskId), stopDigest);
      assert.match(JSON.stringify(cancelled), /cancelled/i);
      finish("cancel");
      await until("terminal subscription event", () => events.some(e => e.id === taskId && e.status === "cancelled"));
      const terminal = (await client.get({ ...scope, id: taskId, detail: true })).rows.find(row => row.meta.id === taskId)?.meta;
      assert.equal(terminal?.status, "cancelled");
      const stopFile = join(taskDir, "stop.json");
      const stopTime = statSync(stopFile).mtimeMs;
      assert.match(JSON.stringify(await invoke("bg_task", stopParams(taskId), stopDigest)), /cancelled/i);
      assert.equal(statSync(stopFile).mtimeMs, stopTime, "replay must not rewrite the stop intent");
      const lease = acquireMutationStore(agentDir);
      try {
        const durable = lease.store.getOperation(result.details.operationId);
        assert.equal(durable.terminalRevision, 1);
        assert.equal(durable.terminalOutcome, "cancelled");
        report.terminal = { id: taskId, operationId: result.details.operationId, status: terminal.status, terminal: terminal.terminal,
          durableRevision: durable.terminalRevision, replayKeptStopIntent: true };
      } finally { lease.release(); }
      report.events = events;
      const metrics = await client.request("runtime_get_metrics");
      report.readWorker = { sqlite: metrics.sqlite, queries: metrics.queryCount, indexConnections: metrics.indexConnections, mutationSqlite: host.mutationMetrics() };
      assert.ok(metrics.queryCount > 0);
      unsubscribe();
      await client.request("runtime_unsubscribe");
      finish("terminal");
    } catch (error) { report.firstFailure = String((error as Error).stack ?? error); }
    finally {
      try { if (taskId && !report.terminal) await invoke?.("bg_task", stopParams(taskId), stopDigest); }
      catch (error) { report.cleanupFailure = String(error); }
      try {
        if (host) {
          const stopping = host.stop();
          assert.equal(host.stop(), stopping);
          await stopping;
        }
      } catch (error) { report.shutdownFailure = String(error); }
      lag.disable();
      report.eventLoopDelayMs = { p95: lag.percentile(95) / 1e6, max: lag.max / 1e6 };
      finish("shutdown");
      report.runtimeArtifacts = ["server-registration-v1.json", "server", "daemon-owner", "guardian-owner", "runtime-cache"]
        .filter(name => existsSync(join(agentDir, name)));
      writeFileSync(process.env.PI_EMBEDDED_REPORT!, JSON.stringify(report, null, 2));
      ctx.shutdown();
    }
  });
}
