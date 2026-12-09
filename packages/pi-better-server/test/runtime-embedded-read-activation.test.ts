import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";

test("Embedded opens one read worker for concurrent authorized reads and closes it on stop", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "embedded-read-activation-")));
  const agent = join(directory, "agent");
  mkdirSync(agent, { mode: 0o700 });
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  const oldDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  const workerCount = () => (process.report!.getReport() as { workers: unknown[] }).workers.length;
  const baseline = workerCount();
  let host: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
  try {
    host = await startSharedEmbeddedBackground(agent);
    const first = host.client;
    const second = host.connect();
    const hellos = await Promise.all([first.ready, second.ready]);
    assert.ok(hellos.every(hello => hello.instanceId === host?.instanceId));
    const idle = await first.request("runtime_get_metrics");
    assert.equal(idle.executor.worker, "inactive");
    assert.deepEqual(await second.request("runtime_unsubscribe"), { unsubscribed: true });
    await assert.rejects(first.get({ cwd: directory, sessionId: "owner" }), /native branch grant/);
    await assert.rejects(first.get({ background: true, sessionId: "owner" }), /Session scope requires cwd/);
    const scope = { background: true, cwd: directory, sessionId: "owner" };
    chmodSync(host.root, 0o777);
    await assert.rejects(first.get(scope), /shared Background requires private canonical directories/);
    assert.equal(workerCount(), baseline);

    chmodSync(host.root, 0o700);
    const snapshots = await Promise.all([first.get(scope), second.subscribe(scope)]);
    assert.deepEqual(snapshots.map(snapshot => snapshot.instanceId), [host.instanceId, host.instanceId]);
    let snapshot = snapshots[0]!;
    const deadline = performance.now() + 4000;
    while (snapshot.status === "rebuilding" && performance.now() < deadline) {
      await delay(20);
      snapshot = await first.get(scope);
    }
    assert.equal(snapshot.status, "ready", snapshot.reason);
    assert.equal(workerCount(), baseline + 1);
    assert.equal(host.capabilityActivity().resultSupervision.state, "prepared");
    await second.request("runtime_unsubscribe");
    const retirementDeadline = performance.now() + 7500;
    while (workerCount() > baseline && performance.now() < retirementDeadline) await delay(50);
    assert.equal(workerCount(), baseline);
    assert.equal(host.capabilityActivity().reads.state, "prepared");

    const reopened = await first.get(scope);
    assert.notEqual(reopened.instanceId, snapshot.instanceId);
    assert.equal(workerCount(), baseline + 1);
    await host.stop();
    assert.ok(first.closed && second.closed);
    assert.equal(workerCount(), baseline);
    assert.deepEqual(host.mutationMetrics(), { active: 0, leases: 0 });
  } finally {
    try { await host?.stop(); }
    finally {
      if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldAgent;
      if (oldDurable === undefined) delete process.env.PI_SUBAGENT_DURABLE_DIR;
      else process.env.PI_SUBAGENT_DURABLE_DIR = oldDurable;
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
