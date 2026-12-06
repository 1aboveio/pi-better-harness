import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { WorkClient } from "../src/runtime/work-client.mjs";
import { connectRuntimeSocket } from "../src/runtime/windows-native.ts";
import { privateRuntimeNode } from "./private-runtime-node.ts";

test("a wedged reader cannot delay the configured idle fence after the last client disconnects", { timeout: 10000 }, async () => {
  const root = realpathSync(mkdtempSync("/tmp/idle-wedge-runtime-"));
  const agent = join(root, "agent"); mkdirSync(agent);
  const child = fork(new URL("./support/slow-query-daemon.ts", import.meta.url), [], {
    execPath: privateRuntimeNode().node, execArgv: ["--import", "tsx"],
    env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SERVER_DIR: join(root, "server"), TMPDIR: root,
      PI_SERVER_RUNTIME_IDLE_MS: "100", PI_TEST_EXIT_ON_IDLE: "1" }, stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let client: WorkClient | undefined;
  const exited = once(child, "exit");
  let errors = ""; child.stderr!.on("data", chunk => { errors += chunk; });
  try {
    const [started] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error(errors); })]);
    client = new WorkClient(started.socket, agent); await client.ready; await client.get({});
    const wedged = once(child, "message"); child.send("wedge");
    assert.equal((await wedged)[0].type, "wedged");
    const wedgeControl = performance.now();
    await client.request("runtime_get_status");
    await client.request("runtime_cancellation_status");
    assert.ok(performance.now() - wedgeControl < 1000, "control must not queue behind a wedged reader");
    client.close();
    const [code, signal] = await exited;
    assert.equal(code, 0, errors); assert.equal(signal, null);
    const checkpoint = JSON.parse(readFileSync(join(root, "server", "clean-stop.json"), "utf8"));
    assert.equal(checkpoint.idleEvidence.lifecycle.runtimeIdleMs, 100);
    assert.deepEqual(checkpoint.idleEvidence.obligations, []);
    assert.ok(checkpoint.idleEvidence.at >= checkpoint.idleEvidence.deadline);
  } finally {
    client?.close();
    if (child.exitCode === null && child.signalCode === null) { child.send("stop"); await exited; }
    rmSync(root, { recursive: true, force: true });
  }
});

test("real daemon isolates caller timeout, controls and worker recovery for two socket clients", { timeout: 20000 }, async t => {
  const root = realpathSync(mkdtempSync("/tmp/slow-runtime-"));
  const agent = join(root, "agent"); mkdirSync(agent);
  const child = fork(new URL("./support/slow-query-daemon.ts", import.meta.url), [], {
    execPath: privateRuntimeNode().node, execArgv: ["--import", "tsx"],
    env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SERVER_DIR: join(root, "server"), TMPDIR: root },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let errors = ""; child.stderr!.on("data", chunk => { errors += chunk; });
  const clients: WorkClient[] = [];
  let legacy: ReturnType<typeof connectRuntimeSocket> | undefined;
  try {
    const [started] = await Promise.race([once(child, "message"), once(child, "exit").then(() => { throw new Error(errors); })]);
    for (let i = 0; i < 2; i++) { const client = new WorkClient(started.socket, agent); clients.push(client); await client.ready; }
    const [a, b] = clients;
    await b!.subscribe({});
    const epoch = b!.snapshot!.instanceId;
    legacy = connectRuntimeSocket(started.socket);
    const lines = createInterface({ input: legacy });
    const legacyRequest = async (message: object) => {
      const response = once(lines, "line");
      legacy!.write(JSON.stringify(message) + "\n");
      return JSON.parse((await response)[0]);
    };
    const hello = await legacyRequest({ id: "work-1", type: "hello", protocolVersion: 1, runtimeRoot: agent });
    assert.equal(hello.success, true);
    const scope = { id: "sa_slow" };
    const blocked = once(child, "message");
    const began = performance.now();
    const legacyRead = legacyRequest({ id: "work-2", type: "runtime_get_snapshot", scope });
    assert.equal((await blocked)[0].type, "query-blocked");

    const coalesced = [a!, b!].map(client => {
      const read = client.request("runtime_get_snapshot", { scope });
      const trace = client.lastSnapshotTrace!;
      return { trace, rejection: assert.rejects(read, { message: /runtime-timeout/, snapshotTrace: trace }) };
    });
    await new Promise(resolve => setTimeout(resolve, 1000));
    const other = b!.request("runtime_get_snapshot", { scope: { limit: 2 } });
    const queued = b!.lastSnapshotTrace!;
    const control = performance.now();
    const status = await b!.request("runtime_get_status");
    assert.equal(status.hostedSessions, 0);
    assert.deepEqual(await a!.request("runtime_unsubscribe"), { unsubscribed: true });
    const controlMs = performance.now() - control;
    const oldReply = await legacyRead;
    assert.equal(oldReply.id, "work-2");
    assert.equal(oldReply.success, false);
    assert.match(oldReply.error, /runtime-timeout/);
    await Promise.all(coalesced.map(({ rejection }) => rejection));
    assert.equal((await other).status, "ready");
    const timeoutMs = performance.now() - began;
    const metrics = await b!.request("runtime_get_metrics");
    assert.equal(metrics.executor.restarts, 0);
    assert.equal(metrics.executor.singleflightHits, 2);
    const [first, second] = coalesced.map(({ trace }) => {
      assert.ok(trace.receivedAt! >= trace.sentAt);
      assert.equal(trace.timedOutAt, undefined);
      const remote = metrics.snapshotTraces.find((entry: any) => entry.id === trace.id);
      assert.ok(trace.sentAt <= remote.serverReceivedAt);
      assert.ok(remote.workerStartedAt <= remote.serverReceivedAt, "joined a read that the worker had already started");
      assert.ok(remote.replySentAt >= remote.serverReceivedAt);
      assert.equal(remote.blockingReadType, undefined);
      return remote;
    });
    assert.notEqual(first.id, second.id);
    assert.equal(first.workerStartedAt, second.workerStartedAt);
    assert.equal(metrics.snapshotTraces.some((trace: any) => trace.id === oldReply.id), false);
    const queuedTrace = metrics.snapshotTraces.find((entry: any) => entry.id === queued.id);
    assert.equal(queuedTrace.blockingReadType, "runtime_get_snapshot");
    assert.ok(queuedTrace.workerStartedAt >= queuedTrace.serverReceivedAt);
    assert.ok(queuedTrace.replySentAt >= queuedTrace.workerStartedAt && queued.receivedAt! >= queuedTrace.workerStartedAt);
    assert.equal(b!.snapshot!.instanceId, epoch);
    child.send("release-query");
    const wedged = once(child, "message"); child.send("wedge");
    assert.equal((await wedged)[0].type, "wedged");
    const restart = performance.now();
    const until = Date.now() + 7000;
    while (b!.snapshot?.instanceId === epoch || b!.snapshot?.status !== "ready") {
      assert.ok(Date.now() < until, "daemon did not recover its read worker");
      await b!.request("runtime_get_status");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal((await b!.request("runtime_get_metrics")).executor.restarts, 1);
    t.diagnostic(JSON.stringify({ timeoutMs, controlMs, restartMs: performance.now() - restart,
      metrics: await b!.request("runtime_get_metrics") }));
  } finally {
    legacy?.destroy();
    clients.forEach(client => client.close());
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit"); child.send("stop");
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      await exited; clearTimeout(timer);
    }
    rmSync(root, { recursive: true, force: true });
  }
});
