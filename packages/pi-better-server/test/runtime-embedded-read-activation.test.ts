import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stageSharedEmbeddedBackground, startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";
import { SHARED_BACKGROUND_DATABASE } from "../../operation-coordinator/index.ts";
// @ts-expect-error Generated native grant checks.
import { backgroundParametersDigest } from "../src/runtime/domain/background-service/managed-authority.domain.mjs";
// @ts-expect-error Generated native process identity.
import { readAdmissionStartToken } from "../src/runtime/domain/background-service/process-identity.domain.mjs";
import { CursorFields, ListParams } from "../../pi-better-background-tasks/src/list-schema.ts";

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
    const grants = join(host.root, "background-tool-admission");
    mkdirSync(grants, { mode: 0o700 });
    const list = (parametersDigest: string, projection?: string) => {
      const id = randomUUID(), secret = randomBytes(32).toString("hex");
      writeFileSync(join(grants, `${id}.json`), JSON.stringify({ id, version: 2, instanceId: host!.instanceId,
        secretHash: createHash("sha256").update(secret).digest("hex"), key: id, tool: "bg_task_list", params: {}, parametersDigest,
        owner: { kind: "parent-session", workspace: directory, sessionId: "owner" }, branchIds: [],
        pid: process.pid, start: readAdmissionStartToken(process.pid), projectTrusted: true }), { mode: 0o600 });
      return first.request("runtime_background_tool", { authority: { id, secret }, ...(projection && { projection }) });
    };
    await assert.rejects(list(backgroundParametersDigest(CursorFields)), /capability-mismatch: Background tool schema/);
    await assert.rejects(list(backgroundParametersDigest(CursorFields), "background-list-v1"), /capability-mismatch: Background tool schema/);
    await assert.rejects(list(backgroundParametersDigest(ListParams), "unknown"), /unsupported Background list projection/);
    assert.equal(host.capabilityActivity().background.state, "prepared");
    assert.equal(workerCount(), baseline);
    const digest = backgroundParametersDigest(ListParams);
    const history = join(host.root, "subagents", "runs", "sa_unrelated");
    mkdirSync(history, { recursive: true, mode: 0o700 });
    writeFileSync(join(history, "meta.json"), JSON.stringify({ id: "sa_unrelated", cwd: directory,
      sessionId: "another-session", status: "completed", startedAt: 1, callback: false }));
    writeFileSync(join(history, "output.log"), '{"type":"agent_end"}\n');
    assert.deepEqual((await list(digest, "background-list-v1")).backgroundList.rows, []);
    assert.equal(host.capabilityActivity().background.state, "prepared");
    assert.equal(workerCount(), baseline + 1);
    const snapshots = await Promise.all([first.get(scope), second.subscribe(scope)]);
    assert.deepEqual(snapshots.map(snapshot => snapshot.instanceId), [host.instanceId, host.instanceId]);
    let snapshot = snapshots[0]!;
    const deadline = performance.now() + 4000;
    while (snapshot.status === "rebuilding" && performance.now() < deadline) {
      await delay(20);
      snapshot = await first.get(scope);
    }
    assert.equal(snapshot.status, "ready", snapshot.reason);
    const metrics = await first.request("runtime_get_metrics");
    assert.equal(metrics.sourceWatchers, 0, "Background subscriptions must not watch Subagent history");
    assert.equal(metrics.scheduling.repairEntries, 0);
    assert.equal(metrics.logReads.bytes, 0);
    const legacy = await list(digest);
    assert.match(legacy.content?.[0]?.text ?? "", /No background tasks found/);
    assert.equal(legacy.backgroundList, undefined);
    assert.equal(host.capabilityActivity().background.state, "prepared");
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

test("transient Subagent journal contention preserves the staged host's launch authority", {
  skip: !["darwin", "linux"].includes(process.platform),
}, async () => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "embedded-journal-contention-")));
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  const oldDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  let host, candidate;
  try {
    // Open the existing mutation connection first, leaving the optional
    // Subagent journal uninstalled so the competing writer blocks that step.
    host = await startSharedEmbeddedBackground(agent);
    const lock = new DatabaseSync(join(host.root, SHARED_BACKGROUND_DATABASE));
    lock.exec("BEGIN IMMEDIATE");
    const released = new Promise<void>(resolve => setImmediate(() => {
      try { lock.exec("COMMIT"); } finally { lock.close(); resolve(); }
    }));
    try {
      candidate = await stageSharedEmbeddedBackground(agent, { sharedSubagents: true, ordinarySubagents: true });
      const hello = await candidate.client.ready;
      assert.ok(hello.capabilities?.includes("runtime-shared-subagent-tools-v1"), candidate.sharedSubagentRefusal);
      assert.equal(candidate.handoff?.phase, "staged");
    } finally { await released; }
  } finally {
    await candidate?.stop();
    await host?.stop();
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
    if (oldDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = oldDurable;
    rmSync(agent, { recursive: true, force: true });
  }
});
