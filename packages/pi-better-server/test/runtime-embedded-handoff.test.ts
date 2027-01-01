import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { foregroundProfile, type EmbeddedHandoffResult, type EmbeddedHost } from "../../pi-better-background-tasks/src/shared-runtime-profile.ts";
import { readAdmissionStartToken } from "../../pi-better-background-tasks/src/process-identity.ts";
import { openStore, SHARED_BACKGROUND_DATABASE } from "../../operation-coordinator/index.ts";
import { stageSharedEmbeddedBackground, startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";
import { SHARED_OBSERVATION_CAPABILITY, type ObservationWriter } from "../src/runtime/shared-observation.ts";
import { requestHandoffBackground } from "./support/embedded-handoff-grant.ts";

for (const fault of ["locked-replacement", "after-stop-file", "receipt-rollback"]) {
  test(`Embedded cancellation keeps one exact receipt across ${fault}`, {
    skip: !["darwin", "linux"].includes(process.platform), timeout: 20000,
  }, async t => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "embedded-stop-")));
    const agent = join(directory, "agent");
    mkdirSync(agent, { mode: 0o700 });
    const env = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_SUBAGENT_DURABLE_DIR: process.env.PI_SUBAGENT_DURABLE_DIR };
    process.env.PI_CODING_AGENT_DIR = agent;
    delete process.env.PI_SUBAGENT_DURABLE_DIR;
    t.after(() => {
      for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      rmSync(directory, { recursive: true, force: true });
    });
    let published = 0;
    const host = await startSharedEmbeddedBackground(agent, { onStage(stage) {
      if (stage !== "after-stop-file") return;
      published++;
      if (fault === "after-stop-file") throw new Error("interrupted after durable stop");
    } });
    const db = new DatabaseSync(join(host.root, SHARED_BACKGROUND_DATABASE));
    const request = requestHandoffBackground(directory);
    try {
      const { id, operationId } = (await request(host, "bg_task_spawn", { shell: false, callback: true,
        argv: [process.execPath, "-e", "console.log('ready');setInterval(()=>{},1000)"], timeout_seconds: 15,
      }, "749d1a800ac365c2b920433e293545df74e81598323c4fcb31cc8c9681e168f8")).details;
      const until = async (description: string, check: () => Promise<boolean>) => {
        const deadline = performance.now() + 6000;
        do { if (await check()) return; await delay(25); } while (performance.now() < deadline);
        assert.fail(description);
      };
      await until("runner started", async () => (await request(host, "__background_log", { id, lines: 2 })).stdout === "ready");
      const taskDir = join(host.root, "supervisor", "tasks", id);
      const stopPath = join(taskDir, "stop.json");
      const rename = fs.renameSync;
      let writes = 0;
      t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (to === stopPath && ++writes > 1) throw Object.assign(new Error("stop file locked"), { code: "EPERM" });
        return rename(from, to);
      });
      syncBuiltinESMExports();
      if (fault === "receipt-rollback") db.exec(`CREATE TRIGGER reject_cancel BEFORE UPDATE OF result_json ON task_cancellation_requests
        WHEN json_extract(NEW.result_json,'$.status')='cancelled' BEGIN SELECT RAISE(ABORT,'injected receipt rollback'); END`);
      const stop = async () => (await request(host, "bg_task", { id, action: "stop", request_id: "original-stop" },
        "55d174475db6a833691f0e0d55de87970a760c167ceb5cc5b8be9ff9a5338e77")).content[0].text;
      const first = await stop();
      if (fault === "locked-replacement") assert.match(first, /^Cancellation request: original-stop/);
      else assert.match(first, /outcome_unknown/);
      const callbacks = async () => (await request(host, "__background_poll", {})).deliveries.filter(
        (item: { receiptId: string }) => item.receiptId === `background-terminal:${operationId}`);
      await until("one cancellation callback", async () => {
        const offered = await callbacks();
        if (!offered.length) return false;
        assert.equal(offered.length, 1);
        assert.deepEqual(await request(host, "__background_receipt", { token: offered[0].token, delivered: true }), { receipted: true });
        return true;
      });
      const rows = () => db.prepare("SELECT result_json FROM task_cancellation_requests WHERE operation_id=?").all(operationId)
        .map(row => JSON.parse(String(row.result_json)));
      const confirmed = [{ status: "cancelled", terminal: true }];
      if (fault === "receipt-rollback") {
        db.exec("DROP TRIGGER reject_cancel");
        for (const path of [stopPath, join(taskDir, "result.json")]) {
          const original = readFileSync(path, "utf8");
          writeFileSync(path, JSON.stringify({ ...JSON.parse(original), token: "different-launch" }));
          try {
            assert.match(await stop(), /outcome_unknown/);
            assert.deepEqual(rows(), [{ status: "outcome_unknown", terminal: false }]);
          } finally { writeFileSync(path, original); }
        }
      } else assert.deepEqual(rows(), confirmed, "result supervision repairs a late result without another stop");
      assert.match(await stop(), /^Cancellation request: original-stop/);
      assert.deepEqual(rows(), confirmed);
      assert.equal(writes, 1);
      assert.equal(published, 1);
      assert.deepEqual(await callbacks(), [], "replaying the stop must not reissue the delivered callback");
      const op = db.prepare("SELECT terminal_revision,terminal_outcome FROM operations WHERE operation_id=?").get(operationId);
      assert.equal(op?.terminal_revision, 1);
      assert.equal(op?.terminal_outcome, "cancelled");
    } finally {
      t.mock.restoreAll(); syncBuiltinESMExports();
      db.close(); await host.stop();
    }
  });
}

test("Embedded replacement admits new work and restores scoped reads while the old owner can still cancel", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 30000,
}, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "embedded-handoff-")));
  const agent = join(directory, "agent");
  mkdirSync(agent, { mode: 0o700 });
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  const oldDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  const profile = foregroundProfile(agent, "backgroundTasks", { client: new URL(import.meta.url), async verifyState() {} });
  let busyHandoff: Promise<EmbeddedHandoffResult> | undefined;
  const old = await startSharedEmbeddedBackground(agent, { observationBuildId: "A", onStage(stage) {
    if (stage !== "accepted" || busyHandoff) return;
    busyHandoff = profile.handoffEmbedded({ generation: "B", async stage() {
      assert.fail("Busy handoff must defer before staging");
    }, revalidate: async () => true });
  } });
  profile.offerEmbedded({ generation: "A", start: async () => old });
  const store = openStore({ path: join(old.root, SHARED_BACKGROUND_DATABASE), sharedBackground: true });
  const scope = { background: true, cwd: directory, sessionId: "owner" };
  const request = requestHandoffBackground(directory);
  const spawn = (host: EmbeddedHost, label: string) => request(host, "bg_task_spawn", {
    shell: false, argv: [process.execPath, "-e", `console.log(${JSON.stringify(label)}); setInterval(() => {}, 1000)`],
    callback: true, timeout_seconds: 20,
  }, "749d1a800ac365c2b920433e293545df74e81598323c4fcb31cc8c9681e168f8");
  const stop = (host: EmbeddedHost, id: string, sessionId?: string) => request(host, "bg_task", {
    id, action: "stop", request_id: `stop-${id}`,
  }, "55d174475db6a833691f0e0d55de87970a760c167ceb5cc5b8be9ff9a5338e77", sessionId);
  try {
    assert.equal((await profile.start()).backends.backgroundTasks, "embedded");
    const observer = profile.connectEmbeddedObservation();
    await observer.subscribe(scope);
    const first = (await spawn(old, "old runner")).details;
    const deferred = await busyHandoff;
    assert.equal(deferred?.status, "deferred");
    await deferred.ready;
    assert.equal(store.backgroundRequests().executionOwner(first.operationId)?.instance, old.instanceId);
    const log = (host: EmbeddedHost, id: string) => request(host, "__background_log", { id, lines: 10 });
    let before;
    for (let attempt = 0; attempt < 80; attempt++) {
      before = await log(old, first.id);
      if (before.stdout === "old runner") break;
      await delay(25);
    }
    assert.equal(before.stdout, "old runner");

    let next!: Awaited<ReturnType<typeof stageSharedEmbeddedBackground>>;
    const stage = async () => next = await stageSharedEmbeddedBackground(agent, { observationBuildId: "B" });
    const failed = await profile.handoffEmbedded({ generation: "B", stage, revalidate: async () => false });
    assert.deepEqual(failed, { status: "blocked", cause: "candidate-unverified", reason: "Error: Embedded candidate verification is no longer current" });
    assert.equal(next.client.closed, true);
    assert.equal(profile.servingEmbedded()?.instanceId, old.instanceId);
    assert.equal(observer.snapshot.instanceId, old.instanceId);

    type Host = Awaited<ReturnType<typeof startSharedEmbeddedBackground>>;
    const writer = (host: Host, buildId: string): ObservationWriter => ({ instanceId: host.instanceId, buildId,
      role: "serving", coordination: host.coordinationStatus()!, sources: { background: "fenced" },
      schedules: ["background"], observationCapabilities: [SHARED_OBSERVATION_CAPABILITY] });
    let writers = [writer(old, "A")];
    const seen: string[] = [];
    let observeStarted!: () => void;
    let finishObservation!: () => void;
    const observing = new Promise<void>(resolve => { observeStarted = resolve; });
    const resume = new Promise<void>(resolve => { finishObservation = resolve; });
    const register = (host: Host, block = false) => host.observation!.register({
      id: "background", coverage: () => ({ status: "verified", writers }),
      due: () => { seen.push(`due:${host.instanceId}`); return { revision: 1, items: [{ id: first.id }] }; },
      revision: () => 1,
      async observe() { if (block) { observeStarted(); await resume; } return first.id; },
      commit: () => true,
      committed: () => { seen.push(`commit:${host.instanceId}`); },
    });
    register(old, true);
    const oldBatch = old.observation!.run();
    await observing;
    const switched = await profile.handoffEmbedded({ generation: "B", stage, async revalidate() {
      assert.throws(() => profile.embeddedRoute("background", { admission: true }), /admission is paused/);
      await assert.rejects(spawn(next, "staged command"), /candidate is staged/);
      register(next);
      // Even a premature serving claim in the inventory cannot override staging.
      writers = [writer(next, "B"), { ...writer(old, "A"), sources: { background: "stopped" } }];
      await next.observation!.run();
      assert.deepEqual(seen, [`due:${old.instanceId}`]);
      return true;
    } }).finally(finishObservation);
    assert.deepEqual(switched, { status: "switched", generation: "B", instanceId: next.instanceId });
    assert.equal(old.handoff?.phase, "retained");
    assert.equal(next.handoff?.phase, "serving");
    await oldBatch;
    await old.observation!.run();
    await next.observation!.run();
    assert.deepEqual(seen.slice(0, 3), [`due:${old.instanceId}`, `due:${next.instanceId}`, `commit:${next.instanceId}`]);
    assert.equal(seen.includes(`commit:${old.instanceId}`), false);
    assert.equal(observer.snapshot.instanceId, next.instanceId);
    assert.ok(observer.snapshot.rows.some((row: any) => row.meta.id === first.id));
    await assert.rejects(spawn(old, "stale command"), /admissions are fenced/);
    await assert.rejects(request(old, "__background_poll", {}), /delivery is fenced/);
    const pollOnBranch = (branchIds: string[]) => request(next, "__background_poll", {}, undefined, "owner", undefined, branchIds);
    const descendant = await pollOnBranch(["original-branch", "descendant"]);
    assert.ok(descendant.tasks.some((task: any) => task.id === first.id));
    assert.equal(descendant.revision, observer.snapshot.scopeRevision);
    assert.equal(descendant.detailRevisions[first.id], observer.snapshot.rows.find((row: any) => row.meta.id === first.id).sourceRevision);
    const sibling = await pollOnBranch(["sibling"]);
    assert.deepEqual(sibling.tasks, []);
    assert.deepEqual(sibling.detailRevisions, {});
    assert.deepEqual(sibling.deliveries, []);
    const second = (await spawn(profile.embeddedRoute("background", { admission: true })!, "new runner")).details;
    assert.equal(store.backgroundRequests().executionOwner(second.operationId)?.instance, next.instanceId);
    const oldControl = profile.embeddedRoute("background", { taskId: first.id });
    assert.equal(oldControl, old);
    assert.deepEqual(await log(oldControl, first.id), before);
    const denied = await stop(oldControl, first.id, "unrelated").catch(error => String(error));
    assert.match(JSON.stringify(denied), /another execution owner|not_accepted|permission/);
    assert.equal(store.getOperation(first.operationId)?.phase, "running");
    await stop(oldControl, first.id);
    await stop(next, second.id);
    const deadline = performance.now() + 8000;
    while (!old.client.closed && performance.now() < deadline) await delay(25);
    assert.equal(old.client.closed, true, "old host retires after its original execution ends");
    assert.equal(store.getOperation(first.operationId)?.terminalOutcome, "cancelled");
    assert.equal(store.getOperation(first.operationId)?.terminalRevision, 1);
    assert.equal(next.client.closed, false);
    const foreign = await request(next, "__background_poll", {}, undefined, "unrelated");
    assert.deepEqual(foreign.deliveries, []);
    const poll = (host = next) => request(host, "__background_poll", {});
    const offered = (await poll()).deliveries.find((item: any) => item.notification.operationId === first.operationId);
    assert.equal(offered.receiptId, `background-terminal:${first.operationId}`);
    const third = await profile.handoffEmbedded({ generation: "C", stage, revalidate: async () => true });
    assert.equal(third.status, "switched");
    assert.deepEqual(await request(next, "__background_receipt", { token: offered.token, delivered: true },
      undefined, "owner", undefined, ["sibling"]), { receipted: false });
    assert.deepEqual(await request(next, "__background_receipt", { token: offered.token, delivered: true }), { receipted: true });
    assert.ok((await poll()).deliveries.every((item: any) => item.receiptId !== offered.receiptId));
  } finally {
    try { await profile.stopEmbedded(); }
    finally {
      store.close();
      if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldAgent;
      if (oldDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = oldDurable;
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("Embedded recovers the same completion after acceptance followed by process death before receipt", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 30000,
}, async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "embedded-handoff-crash-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const agent = join(directory, "agent");
  mkdirSync(agent, { mode: 0o700 });
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  const oldDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => {
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgent;
    if (oldDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = oldDurable;
  });
  const fixture = new URL("./support/embedded-handoff-crash.ts", import.meta.url);
  await assert.rejects(promisify(execFile)(process.execPath, ["--import", "tsx", fixture.pathname, directory], {
    timeout: 15000, env: { ...process.env, PI_CODING_AGENT_DIR: agent },
  }), { signal: "SIGKILL" });
  const accepted = JSON.parse(readFileSync(join(directory, "accepted.json"), "utf8"));
  const replacement = await startSharedEmbeddedBackground(agent);
  const request = requestHandoffBackground(directory);
  const database = join(replacement.root, SHARED_BACKGROUND_DATABASE);
  const store = openStore({ path: database, sharedBackground: true });
  try {
    const operation = store.getOperation(accepted.notification.operationId)!;
    assert.equal(operation.terminalRevision, 1);
    assert.equal(operation.terminalOutcome, "succeeded");
    const owner = operation.owner;
    const start = readAdmissionStartToken(process.pid);
    assert.ok(start);
    const register = (id: string) => {
      store.registerOperation({ operationId: id, taskId: `task-${id}`, launchToken: `token-${id}`, owner,
        observer: { kind: "local-supervisor", version: "1" }, supervision: { hostId: "live-peer" } });
    };
    const finish = (ids: string[]) => {
      for (const id of ids) register(id);
      const fixture = new DatabaseSync(database);
      try { fixture.prepare(`UPDATE operations SET terminal_revision=1,terminal_at=100,phase='terminal'
        WHERE operation_id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids)); }
      finally { fixture.close(); }
    };
    finish(Array.from({ length: 128 }, (_, index) => `a-held-${String(index).padStart(3, "0")}`));
    const peer = { instance: "live-peer", pid: process.pid, start };
    for (let page = 0; page < 8; page++) {
      assert.equal(store.claimSharedParentCallbacks(owner, ["original-branch"], peer.instance, { owner: peer, absent: () => false }).length, 16);
    }
    const { wait } = store.registerWait({ waitId: "read-the-result", owner, dependencies: [{ operationId: operation.operationId }], continuationNote: "Read completed command." });
    const ref = { waitId: wait.waitId, generation: wait.generation };
    const foreign = await request(replacement, "__background_poll", {}, undefined, "other-session");
    assert.deepEqual(foreign.deliveries, []);
    const fullPage = (batch: number) => Array.from({ length: 16 }, (_, index) => `z-fresh-${batch}-${String(index).padStart(2, "0")}`);
    const firstFresh = fullPage(1);
    finish(firstFresh);
    const firstPage = await request(replacement, "__background_poll", {});
    assert.deepEqual(firstPage.deliveries.map((item: any) => item.token), firstFresh);
    assert.ok(Number.isFinite(firstPage.retryAfterMs));
    const secondFresh = fullPage(2);
    finish(secondFresh);
    const nextPage = await request(replacement, "__background_poll", {});
    assert.equal(nextPage.deliveries.length, 16);
    assert.deepEqual(nextPage.deliveries.find((item: any) => item.token === accepted.token), accepted);
    assert.equal(nextPage.retryAfterMs, undefined);
    assert.equal(store.getWait(ref)?.phase, "ready");
    const receipt = () => request(replacement, "__background_receipt", { token: accepted.token, delivered: true });
    assert.deepEqual(await receipt(), { receipted: true });
    store.recordEvidenceRead({ ...ref, owner, operationId: operation.operationId, terminalRevision: 1 });
    store.acknowledgeResult({ ...ref, owner, disposition: "continue", note: "Read result.", terminalRevisions: [{ operationId: operation.operationId, revision: 1 }] });
    assert.equal(store.getWait(ref)?.phase, "consumed");
    const remainder = (await request(replacement, "__background_poll", {})).deliveries;
    assert.deepEqual([...nextPage.deliveries, ...remainder].map(item => item.token).sort(), [accepted.token, ...secondFresh].sort());
    assert.deepEqual((await request(replacement, "__background_poll", {})).deliveries, []);
    assert.equal(store.getWait(ref)?.phase, "consumed");
    assert.equal(store.getOperation(operation.operationId)?.terminalRevision, 1);
    assert.equal(readFileSync(join(directory, "executions"), "utf8"), "started\n");
  } finally {
    store.close();
    await replacement.stop();
  }
});
