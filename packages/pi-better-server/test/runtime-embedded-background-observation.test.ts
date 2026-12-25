import assert from "node:assert/strict";
import fs, { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { on, once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import test, { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { openStore } from "../../operation-coordinator/index.ts";
import { createLocalSupervisor, supervisorPaths, supervisorTaskIdForToken } from "../../pi-better-background-tasks/src/supervisor/index.ts";
import { readStartToken } from "../../pi-better-background-tasks/src/supervisor/identity.ts";
import { claimLaunch, readLaunchRecord, writeLaunchRecord } from "../../pi-better-background-tasks/src/supervisor/store.ts";
import { DEFAULT_CLAIM_GRACE_MS, SUPERVISOR_RECORD_VERSION } from "../../pi-better-background-tasks/src/supervisor/types.ts";
import { startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";
import { openSharedBackground, sharedResultSupervisionPage } from "../src/runtime/shared-background.ts";
import { SHARED_OBSERVATION_CAPABILITY, type ObservationCoverageProvider, type ObservationWriter } from "../src/runtime/shared-observation.ts";
import { withFixtureCleanup } from "./support/fixture-outcome.ts";

const count = () => ({ grantPages: 0, ownerLookups: 0, deadlineReads: 0, processProbes: 0 });
const build = "verified-background-build";
type ForegroundStartup = { counts: ReturnType<typeof count>; instanceId: string; mutations: { active: number; leases: number } };

function instrument(tracker: typeof mock, ownerPid: number) {
  const counts = count();
  const { all, get } = StatementSync.prototype;
  tracker.method(StatementSync.prototype, "all", function (this: StatementSync, ...args: Parameters<typeof all>) {
    if (this.sourceSQL.includes("WITH page AS MATERIALIZED") && this.sourceSQL.includes("operations_phase")) counts.grantPages++;
    return all.apply(this, args);
  });
  tracker.method(StatementSync.prototype, "get", function (this: StatementSync, ...args: unknown[]) {
    if (typeof args[0] === "string" && args[0].startsWith("shared-background-operation-v1:")) counts.ownerLookups++;
    return Reflect.apply(get, this, args);
  });
  const read = fs.readFileSync;
  tracker.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
    if (String(args[0]).endsWith("/result-observation-v1")) counts.deadlineReads++;
    return read(...args);
  });
  syncBuiltinESMExports();
  const kill = process.kill;
  tracker.method(process, "kill", (pid: number, signal: number | string) => {
    if (pid === ownerPid && signal === 0) counts.processProbes++;
    return kill(pid, signal);
  });
  return () => {
    const result = { ...counts };
    Object.assign(counts, count());
    return result;
  };
}

// This isolated fixture starts every Embedded writer through the same private
// admission function. Each is enrolled before it can run its first recovery.
function admission(agent: string, contract: ObservationWriter["coordination"]): ObservationCoverageProvider {
  let enrolled = false;
  const path = join(agent, "fixture-writer-inventory");
  return (source, instanceId) => {
    assert.equal(source, "background");
    if (!enrolled) {
      appendFileSync(path, `${instanceId}\n`, { mode: 0o600 });
      enrolled = true;
    }
    const writers: ObservationWriter[] = readFileSync(path, "utf8").trim().split("\n").map(id => ({
      instanceId: id, buildId: build, coordination: contract, role: "serving",
      observationCapabilities: [SHARED_OBSERVATION_CAPABILITY], sources: { background: "fenced" }, schedules: ["background"],
    }));
    return { status: "verified", writers };
  };
}

function registerBackground(store: ReturnType<typeof openStore>, shared: ReturnType<typeof openSharedBackground>,
    owner: { kind: "parent-session"; workspace: string; sessionId: string }, operationId: string, taskId: string, token: string, writer = shared.owner) {
  const journal = store.backgroundRequests();
  journal.accept(owner.sessionId, operationId, "digest", writer, { capacity: 4 });
  journal.dispatch(owner.sessionId, operationId, writer);
  journal.operation(owner.sessionId, operationId, { operationId, taskId, token }, writer);
  store.registerOperation({ operationId, taskId, launchToken: token, owner,
    observer: { kind: "local-supervisor", version: "1" }, supervision: { hostId: "admitting" } });
  store.handoffResultSupervision({ operationId, expectedHostId: "admitting", hostId: `server:${writer.instance}`,
    epoch: writer.instance, directory: shared.supervisorDirectory,
    capability: { adapter: "background-results-v1", captured: {}, current: {} } });
  journal.finish(owner.sessionId, operationId, { taskId }, writer);
}

if (!isMainThread) {
  const { agent, contract, now, ownerPid } = workerData;
  // Leave startup retry timers live while independent SQLite handles open.
  mock.timers.enable({ apis: ["Date"], now });
  const report = instrument(mock, ownerPid);
  const host = await startSharedEmbeddedBackground(agent, { observationBuildId: build, observationCoverage: admission(agent, contract) });
  await host.client.ready;
  await host.observation?.run();
  const port = parentPort!;
  port.postMessage({ counts: report(), instanceId: host.instanceId, mutations: host.mutationMetrics() } satisfies ForegroundStartup);
  port.on("message", async (command: string) => {
    if (command === "stop") {
      await host.stop();
      assert.deepEqual(host.mutationMetrics(), { active: 0, leases: 0 });
      port.close();
      return;
    }
    mock.timers.tick(1000);
    await host.observation?.run();
    port.postMessage(report());
  });
} else test("Embedded recovery discovery has the same cost with 1, 16 and 32 unrelated foregrounds", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 60_000,
}, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-embedded-discovery-")));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const report = instrument(t.mock, process.pid);
  const workers: { worker: Worker; nextMessage: () => Promise<unknown> }[] = [];
  const instances = new Set<string>();
  let hostToStop: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
  let storeToClose: ReturnType<typeof openStore> | undefined;
  await withFixtureCleanup(async () => {
    const shared = openSharedBackground(agent, "fixture-admitting-host");
    shared.activate();
    const store = storeToClose = openStore({ path: shared.database, sharedBackground: true });
    const contract = store.coordinationStatus();
    const host = hostToStop = await startSharedEmbeddedBackground(agent, { observationBuildId: build, observationCoverage: admission(agent, contract) });
    await host.client.ready;
    await host.observation!.run();
    report();
    const journal = store.backgroundRequests();
    const owner = { kind: "parent-session", workspace: agent, sessionId: "running-task-owner" } as const;
    const operationId = "running-task", taskId = "bgs_0123456789abcdefabcd", token = "running-token";
    journal.accept(owner.sessionId, "request", "digest", shared.owner, { capacity: 4 });
    journal.dispatch(owner.sessionId, "request", shared.owner);
    journal.operation(owner.sessionId, "request", { operationId, taskId, token }, shared.owner);
    store.registerOperation({ operationId, taskId, launchToken: token, owner,
      observer: { kind: "local-supervisor", version: "1" }, supervision: { hostId: "admitting" } });
    store.handoffResultSupervision({ operationId, expectedHostId: "admitting", hostId: `server:${shared.owner.instance}`,
      epoch: shared.owner.instance, directory: shared.supervisorDirectory,
      capability: { adapter: "background-results-v1", captured: {}, current: {} } });
    journal.finish(owner.sessionId, "request", { taskId }, shared.owner);

    const addForeground = async () => {
      // The source graph is erasable TypeScript. Each worker owns a real host and
      // SQLite handle without initializing another tsx loader and transform graph.
      const worker = new Worker(new URL(import.meta.url), { execArgv: [],
        workerData: { agent, contract, now, ownerPid: process.pid } });
      const messages = on(worker, "message", { close: ["exit"], signal: t.signal });
      const nextMessage = async () => {
        const message = await messages.next();
        assert.ok(!message.done, "Embedded foreground exited before replying");
        return message.value[0];
      };
      workers.push({ worker, nextMessage });
      const startup = await nextMessage() as ForegroundStartup;
      assert.deepEqual(startup.counts, count());
      assert.deepEqual(startup.mutations, { active: 1, leases: 1 });
      assert.notEqual(startup.instanceId, host.instanceId);
      assert.ok(!instances.has(startup.instanceId), "each worker owns a distinct Embedded foreground");
      instances.add(startup.instanceId);
    };
    const runPeers = () => Promise.all(workers.map(async ({ worker, nextMessage }) => {
      worker.postMessage("tick");
      assert.deepEqual(await nextMessage(), count());
    }));
    await addForeground();
    for (const peers of [1, 16, 32]) {
      while (workers.length < peers) await Promise.all(Array.from({ length: Math.min(4, peers - workers.length) }, addForeground));
      t.mock.timers.tick(1000);
      await Promise.all([host.observation!.run(), runPeers()]);
      const observed = report();
      t.diagnostic(`${peers} unrelated foregrounds ${JSON.stringify(observed)}`);
      assert.deepEqual(observed, { grantPages: 1, ownerLookups: 1, deadlineReads: 0, processProbes: 1 });
      await host.observation!.run();
      assert.deepEqual(report(), count(), "no scan or probe before the next due deadline");
    }
    assert.equal(store.getOperation(operationId)?.terminalRevision, 0);

    const absent = { ...shared.owner, start: "different-admitting-process" };
    const interrupted = Array.from({ length: 36 }, (_, index) => `interrupted-${index}`);
    for (const key of interrupted) journal.accept(owner.sessionId, key, "digest", absent, { capacity: 64 });
    const recovered = () => interrupted.filter(key => journal.read(owner.sessionId, key)?.state === "returned").length;
    for (const expected of [16, 32, 36]) {
      await host.observation!.run();
      assert.equal(recovered(), expected, "one batch can advance only one bounded reservation page");
    }
    await Promise.all(workers.map(async ({ worker }) => {
      const exited = once(worker, "exit", { signal: t.signal });
      worker.postMessage("stop");
      assert.deepEqual(await exited, [0]);
    }));
  }, async () => {
    t.mock.timers.reset();
    try {
      await Promise.all(workers.map(({ worker }) => worker.terminate()));
    } finally {
      try { await hostToStop?.stop(); }
      finally {
        storeToClose?.close();
        t.mock.restoreAll();
        syncBuiltinESMExports();
        if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgent;
        if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
        rmSync(agent, { recursive: true, force: true });
      }
    }
  });
});

if (isMainThread) for (const mode of ["legacy", "fenced"]) test(`Embedded ${mode} expires missing launches at 24 hours and keeps earlier results`, {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 15_000,
}, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-embedded-expiry-")));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const durable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  const shared = openSharedBackground(agent, "admitting-host");
  shared.activate();
  const store = openStore({ path: shared.database, sharedBackground: true });
  const peer = openSharedBackground(agent, "observer");
  const owner = { kind: "parent-session", workspace: agent, sessionId: "owner" } as const;
  let host: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
  const supervisor = createLocalSupervisor({ directory: shared.supervisorDirectory });
  let running: string | undefined;
  try {
    const { taskId } = await supervisor.start({ token: "done-token", operationId: "done", cwd: agent,
      argv: [process.execPath, "-e", "process.exit(0)"] });
    running = (await supervisor.start({ token: "active-token", operationId: "active", cwd: agent, timeoutSeconds: 30,
      argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"] })).taskId;
    const active = supervisorPaths(shared.supervisorDirectory, running);
    const deadline = performance.now() + 5_000;
    while ((!existsSync(active.command) || !supervisor.snapshot(taskId)?.terminal) && performance.now() < deadline) await delay(20);
    assert.ok(existsSync(active.command));
    assert.equal(supervisor.snapshot(taskId)?.status, "succeeded");
    const missing = "bgs_0123456789abcdefabcd";
    const paths = supervisorPaths(shared.supervisorDirectory, missing);
    const now = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now });
    registerBackground(store, shared, owner, "done", taskId, "done-token");
    registerBackground(store, shared, owner, "active", running, "active-token");
    registerBackground(store, shared, owner, "missing", missing, "missing-token", { ...shared.owner, start: "exited" });
    t.mock.timers.tick(24 * 60 * 60 * 1000 - 1);
    if (mode === "fenced") {
      host = await startSharedEmbeddedBackground(agent, { observationBuildId: build, observationCoverage: admission(agent, store.coordinationStatus()) });
      await host.client.ready;
    }
    const check = async () => {
      if (host) await host.observation!.run();
      else sharedResultSupervisionPage(peer, store, store.backgroundRequests(), 0);
    };
    await check();
    assert.equal(store.getOperation("missing")?.phase, "running");
    assert.equal(store.getOperation("done")?.phase, "running");
    assert.equal(existsSync(active.stop), false);
    t.mock.timers.tick(1);
    await check();
    await check();
    const expired = store.getOperation("missing")!;
    assert.equal(expired.terminalRevision, 1);
    assert.equal(expired.terminalOutcome, "failed");
    assert.match(expired.terminalReason!, /24-hour/);
    assert.equal(existsSync(paths.dir), false, "missing evidence never creates a task directory");
    assert.equal(store.getOperation("done")?.terminalOutcome, "succeeded");
    assert.equal(store.backgroundRequests().hasSharedRecoveryWork(), false);
    assert.equal(JSON.parse(readFileSync(active.stop, "utf8")).token, "active-token");
    assert.equal(store.getOperation("active")?.terminalOutcome, "failed");
    const stopDeadline = performance.now() + 5_000;
    while (!supervisor.snapshot(running)?.terminal && performance.now() < stopDeadline) await delay(20);
    assert.equal(supervisor.snapshot(running)?.status, "cancelled");
  } finally {
    if (running) await supervisor.stop(running);
    await host?.stop();
    store.close();
    t.mock.timers.reset();
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (durable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = durable;
    rmSync(agent, { recursive: true, force: true });
  }
});

if (isMainThread) test("Embedded takeover imports late exact Background evidence once and preserves owner delivery", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 20_000,
}, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-embedded-result-takeover-")));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  const shared = openSharedBackground(agent, "fixture-admitting-host");
  shared.activate();
  const store = openStore({ path: shared.database, sharedBackground: true });
  const supervisor = createLocalSupervisor({ directory: shared.supervisorDirectory });
  const release = join(agent, "release-runner");
  const operationId = "late-exact-result", token = "late-exact-token";
  const owner = { kind: "parent-session", workspace: agent, sessionId: "original-owner" } as const;
  let host: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
  let taskId: string | undefined;
  const waitFor = async (path: string) => {
    const deadline = performance.now() + 5000;
    while (!existsSync(path) && performance.now() < deadline) await delay(20);
    assert.ok(existsSync(path), `Expected ${path}`);
  };
  const check = async () => {
    t.mock.timers.tick(1000);
    await host!.observation!.run();
  };
  let publicationAttempts = 0;
  try {
    ({ taskId } = await supervisor.start({ token, operationId, cwd: agent, timeoutSeconds: 15,
      argv: [process.execPath, "-e", "const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync(process.argv[1])) { process.stdout.write('exact late output'); clearInterval(timer); } }, 20)", release] }));
    const paths = supervisorPaths(shared.supervisorDirectory, taskId!);
    await waitFor(paths.command);
    const claim = JSON.parse(readFileSync(paths.claim, "utf8"));
    delete claim.pidStartTime;
    delete claim.linuxStartToken;
    writeFileSync(paths.claim, JSON.stringify(claim));
    registerBackground(store, shared, owner, operationId, taskId!, token);
    const originalOwner = store.getOperation(operationId)?.owner;
    assert.ok(originalOwner);
    store.setParentCallbackPending(taskId!, true);

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const options = () => ({ observationBuildId: build, observationCoverage: admission(agent, store.coordinationStatus()) });
    host = await startSharedEmbeddedBackground(agent, { ...options(), onStage(stage) {
      if (stage === "before-result-commit") {
        publicationAttempts++;
        t.mock.timers.tick(6000);
      }
    } });
    await host.client.ready;
    await host.observation!.run();
    assert.equal(store.getOperation(operationId)?.terminalRevision, 0, "live owner retains authority");

    const replaced = { ...shared.owner, start: "different-admitting-process" };
    const db = new DatabaseSync(shared.database);
    try {
      db.prepare("UPDATE coordinator_state SET value=? WHERE key=?").run(JSON.stringify(replaced), `shared-background-operation-v1:${operationId}`);
    } finally { db.close(); }
    const missing = "bgs_1123456789abcdefabcd";
    registerBackground(store, shared, owner, "missing-launch", missing, "missing-token", replaced);
    const journal = store.backgroundRequests();
    journal.accept(owner.sessionId, "accepted-only", "digest", replaced, { capacity: 4 });
    journal.accept(owner.sessionId, "dispatch-unknown", "digest", replaced, { capacity: 4 });
    journal.dispatch(owner.sessionId, "dispatch-unknown", replaced);

    await check();
    assert.equal(store.getOperation("missing-launch")?.terminalRevision, 0);
    assert.equal(existsSync(supervisorPaths(shared.supervisorDirectory, missing).launch), false);
    assert.deepEqual(journal.read(owner.sessionId, "accepted-only")?.result, {
      content: [{ type: "text", text: "The original host exited before dispatch." }],
      details: { status: "not_launched", operations: [] },
    });
    assert.equal((journal.read(owner.sessionId, "dispatch-unknown")?.result as { details: { status: string } }).details.status, "outcome_unknown");

    t.mock.timers.tick(31_000);
    await host.observation!.run();
    await host.observation!.run();
    assert.equal(store.getOperation(operationId)?.terminalRevision, 0, "ambiguous runner identity leaves the operation running");
    assert.equal(store.claimSharedParentCallbacks(owner, [], host.instanceId).length, 0);

    // The result arrives on disk without a coordinator write or a notification.
    writeFileSync(release, "");
    await waitFor(paths.result);
    const fence = new DatabaseSync(paths.fenceDb);
    try {
      fence.exec("BEGIN IMMEDIATE");
      await check();
      assert.equal(publicationAttempts, 0);
      assert.equal(store.getOperation(operationId)?.terminalRevision, 0, "busy task fence defers even an exact terminal result");
    } finally { fence.close(); }
    await check();
    assert.equal(publicationAttempts, 1);
    assert.equal(store.getOperation(operationId)?.terminalRevision, 0, "lease expires inside the fenced commit");
    assert.equal(store.claimSharedParentCallbacks(owner, [], host.instanceId).length, 0);
    await host.stop();
    host = await startSharedEmbeddedBackground(agent, options());
    await host.client.ready;
    await host.observation!.run();

    const operation = store.getOperation(operationId);
    assert.equal(operation?.terminalRevision, 1);
    assert.equal(operation.terminalOutcome, "succeeded");
    assert.deepEqual(operation.owner, originalOwner);
    assert.equal(readFileSync(paths.stdout, "utf8"), "exact late output");
    assert.equal(store.claimSharedParentCallbacks({ ...owner, sessionId: "unrelated" }, [], host.instanceId).length, 0);
    const callbacks = store.claimSharedParentCallbacks(owner, [], host.instanceId);
    assert.deepEqual(callbacks.map(record => [record.operationId, record.terminalRevision]), [[operationId, 1]]);
    assert.ok(store.receiptSharedParentCallback(owner, operationId, host.instanceId));
    await check();
    assert.equal(store.getOperation(operationId)?.terminalEventId, operation.terminalEventId);
    assert.equal(store.claimSharedParentCallbacks(owner, [], host.instanceId).length, 0);
  } finally {
    await host?.stop();
    t.mock.timers.reset();
    writeFileSync(release, "");
    try { if (taskId) await supervisor.stop(taskId); }
    finally {
      store.close();
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
      rmSync(agent, { recursive: true, force: true });
    }
  }
});

if (isMainThread) test("a rejected Embedded batch exposes no proposed loss and the successor imports only durable loss", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 15_000,
}, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-embedded-loss-rollback-")));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
    rmSync(agent, { recursive: true, force: true });
  });
  const shared = openSharedBackground(agent, "fixture-admitting-host");
  shared.activate();
  const store = openStore({ path: shared.database, sharedBackground: true });
  const directory = shared.supervisorDirectory;
  const supervisor = createLocalSupervisor({ directory });
  const owner = { kind: "parent-session", workspace: agent, sessionId: "loss-owner" } as const;
  const absent = { instance: shared.owner.instance, pid: 2147483647, start: "exited-owner" };
  const tasks = [
    { operationId: "dead-runner", claimed: true },
    { operationId: "unclaimed", claimed: false },
    { operationId: "late-claim", claimed: false },
  ].map(task => ({ ...task, taskId: supervisorTaskIdForToken(task.operationId) }));
  const lateClaim = tasks.find(task => task.operationId === "late-claim")!;
  const lostTasks = tasks.filter(task => task !== lateClaim);
  const runnerStart = readStartToken(process.pid);
  assert.ok(runnerStart);
  const claimAsLive = ({ operationId, taskId }: typeof lateClaim) => claimLaunch(directory, taskId, {
    version: SUPERVISOR_RECORD_VERSION, taskId, token: operationId,
    pid: process.pid, pidStartTime: runnerStart, claimedAt: Date.now(),
  });
  const paths = (taskId: string) => supervisorPaths(directory, taskId);
  const options = () => ({ observationBuildId: build, observationCoverage: admission(agent, store.coordinationStatus()) });
  let host: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  try {
    for (const { operationId, taskId, claimed } of tasks) {
      const launch = { version: SUPERVISOR_RECORD_VERSION, taskId, token: operationId, operationId,
        kind: "process" as const, command: { argv: [process.execPath, "-e", "void 0"], cwd: agent },
        requestHash: operationId, createdAt: now - DEFAULT_CLAIM_GRACE_MS - 1, maxLogBytes: 1024, environment: "inherited" as const };
      assert.ok(writeLaunchRecord(directory, launch));
      const admitted = readLaunchRecord(directory, taskId);
      assert.ok(admitted.value, admitted.error);
      if (claimed) {
        const claim = claimLaunch(directory, taskId, { version: SUPERVISOR_RECORD_VERSION, taskId, token: operationId,
          pid: absent.pid, pidStartTime: "exited-runner", claimedAt: launch.createdAt });
        assert.equal(claim.status, "claimed");
      }
      registerBackground(store, shared, owner, operationId, taskId, operationId, absent);
      store.setParentCallbackPending(taskId, true);
    }
    const before = store.resultSupervisionChanges();
    let proposed = 0;
    host = await startSharedEmbeddedBackground(agent, { ...options(), onStage(stage) {
      if (stage === "before-result-commit" && ++proposed === 1) t.mock.timers.tick(6000);
    } });
    await host.client.ready;
    await host.observation!.run();
    assert.equal(proposed, tasks.length);
    for (const { operationId, taskId } of tasks) {
      assert.equal(existsSync(paths(taskId).lost), false);
      assert.equal(supervisor.snapshot(taskId)?.terminal, false);
      assert.equal(store.getOperation(operationId)?.terminalRevision, 0);
      assert.deepEqual(store.listOperationEvidence(operationId), []);
    }
    assert.deepEqual(store.resultSupervisionChanges(before).operationIds, []);
    assert.deepEqual(store.claimSharedParentCallbacks(owner, [], host.instanceId), []);

    await host.stop();
    let accepted = 0;
    host = await startSharedEmbeddedBackground(agent, { ...options(), onStage(stage) {
      // All three losses have been proposed by the time the last proposal reaches this hook.
      if (stage === "before-result-commit" && ++accepted === tasks.length) assert.equal(claimAsLive(lateClaim).status, "claimed");
    } });
    await host.client.ready;
    await host.observation!.run();
    assert.equal(accepted, tasks.length);
    assert.equal(supervisor.snapshot(lateClaim.taskId)?.status, "running", "fresh claim defeats the proposed loss");
    for (const { operationId, taskId, claimed } of lostTasks) {
      assert.equal(supervisor.snapshot(taskId)?.lost?.token, operationId);
      assert.equal(store.getOperation(operationId)?.terminalRevision, 0, "the successor has yet to import the durable loss");
      assert.equal(existsSync(paths(taskId).claim), claimed);
      assert.equal(existsSync(paths(taskId).stop), false);
    }
    assert.deepEqual(store.resultSupervisionChanges(before).operationIds, []);
    assert.deepEqual(store.claimSharedParentCallbacks(owner, [], host.instanceId), []);

    t.mock.timers.tick(1000);
    await host.observation!.run();
    assert.equal(store.getOperation(lateClaim.operationId)?.terminalRevision, 0);
    for (const { operationId, taskId } of lostTasks) {
      const operation = store.getOperation(operationId);
      assert.equal(operation?.terminalOutcome, "lost");
      assert.equal(operation.terminalRevision, 1);
      assert.ok(store.listOperationEvidence(operationId, 1).some(entry => entry.ref === "lost.json"));
      assert.deepEqual(store.backgroundRequests().executionOwner(operationId), absent);
      const claim = claimAsLive({ operationId, taskId, claimed: false });
      assert.equal(claim.status, "lost", "the state fence refuses execution after durable loss");
    }
    const callbacks = store.claimSharedParentCallbacks(owner, [], host.instanceId);
    assert.deepEqual(callbacks.map(row => [row.operationId, row.terminalRevision]).sort(), lostTasks.map(task => [task.operationId, 1]));
    for (const row of callbacks) assert.ok(store.receiptSharedParentCallback(owner, row.operationId, host.instanceId));
    t.mock.timers.tick(1000);
    await host.observation!.run();
    assert.deepEqual(store.claimSharedParentCallbacks(owner, [], host.instanceId), []);
  } finally {
    await host?.stop();
    store.close();
  }
});
