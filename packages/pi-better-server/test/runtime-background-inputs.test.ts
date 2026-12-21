import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { BackgroundObservation } from "../src/runtime/background.ts";
import { WorkReadModel, type WorkScope } from "../src/runtime/read-model.ts";
const { openStore } = await import(new URL("../../operation-coordinator/index.ts", import.meta.url).href);

test("independent scoped read workers do no foreign task work on journal, file and repair changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "background-scoped-workers-"));
  const directory = join(root, "supervisor");
  const path = join(root, "shared.sqlite");
  const store = openStore({ path });
  const models = ["owner", "other", "third"].map(sessionId => {
    const model = new WorkReadModel(root, sessionId, { coordinatorPath: path, processLocalIndexes: true,
      baseDir: join(root, "runs"), durableDir: join(root, "archive"), supervisorDirectory: directory, intervalMs: 60000 });
    const scope = { background: true, cwd: root, sessionId };
    return { model, scope };
  });
  const owner = { kind: "parent-session" as const, workspace: root, sessionId: "owner" };
  const taskId = "bgs_00000000000000000001";
  const operationId = "scoped-operation";
  const releases: (() => void)[] = [];
  const metrics = () => models.map(({ model }) => ({ ...model.backgroundCounters }));
  const assertForeignIdle = (before: ReturnType<typeof metrics>) => {
    for (const [i, after] of metrics().entries()) if (i) {
      for (const key of ["exactOperationQueries", "inputStats", "runnerSnapshots", "dependencyQueries", "repairEntries"] as const)
        assert.equal(after[key], before[i]![key], `${models[i]!.scope.sessionId} ${key}`);
    }
  };
  try {
    mkdirSync(join(directory, "observed"), { recursive: true });
    store.registerOperation({ operationId, taskId, launchToken: operationId, owner, observer: { kind: "local-supervisor", version: "1" } });
    for (const { model, scope } of models) {
      await model.reconcile();
      model.snapshot(scope);
      releases.push(model.onChange(() => {}, scope));
      await model.reconcile();
    }
    assert.equal(models[0]!.model.snapshot(models[0]!.scope).rows[0]?.meta.id, taskId);
    const before = metrics();
    const sidecar = join(directory, "observed", `${taskId}.json`);
    writeFileSync(sidecar, JSON.stringify({ name: "updated task" }));
    store.recordTerminalOutcome({ operationId, eventId: "terminal", owner, outcome: "succeeded", evidence: [{ kind: "terminal-record", ref: taskId }] });
    for (const { model } of models) await model.reconcile();
    await new Promise<void>(resolve => setImmediate(resolve));
    for (const { model } of models) await model.reconcile();
    assertForeignIdle(before);
    const visible = models[0]!.model.snapshot(models[0]!.scope).rows[0]?.meta;
    assert.equal(visible?.terminalOutcome, "succeeded");
    assert.equal(visible?.name, "updated task");
    for (const { model, scope } of models.slice(1)) assert.deepEqual(model.snapshot(scope).rows, []);
    const beforeRepair = metrics();
    writeFileSync(sidecar + ".tmp", JSON.stringify({ name: "repair without journal" }));
    renameSync(sidecar + ".tmp", sidecar);
    for (const { model } of models) await model.reconcile();
    assertForeignIdle(beforeRepair);
    assert.equal(models[0]!.model.snapshot(models[0]!.scope).rows[0]?.meta.name, "repair without journal");
    // A new demand must independently catch up even after discarded foreign hints.
    const third = models[2]!;
    assert.equal(third.model.snapshot({ ...third.scope, sessionId: owner.sessionId }).rows[0]?.meta.terminalOutcome, "succeeded");
    assert.equal(third.model.snapshot({ ...third.scope, backgroundAll: true }).rows[0]?.meta.id, taskId);
    await models[0]!.model.reconcile();
    releases[0]!();
    await models[0]!.model.reconcile();
    const released = metrics()[0]!;
    const nextId = "bgs_00000000000000000002";
    store.registerOperation({ operationId: "next", taskId: nextId, launchToken: "next", owner, observer: { kind: "local-supervisor", version: "1" } });
    await models[0]!.model.reconcile();
    assert.equal(metrics()[0]!.exactOperationQueries, released.exactOperationQueries);
    assert.equal(metrics()[0]!.inputStats, released.inputStats);
    assert.ok(models[0]!.model.snapshot(models[0]!.scope).rows.some(row => row.meta.id === nextId), "an explicit new read restores running inventory");
  } finally {
    releases.forEach(release => release());
    await Promise.all(models.map(({ model }) => model.close()));
    store.close(); rmSync(root, { recursive: true, force: true });
  }
});

for (const mode of ["global", "history", "one-shot"] as const) test(`scoped Background work follows current ${mode} demand`, async () => {
  const root = mkdtempSync(join(tmpdir(), "background-ended-demand-"));
  const path = join(root, "shared.sqlite");
  const store = openStore({ path });
  const model = new WorkReadModel(root, "local", { coordinatorPath: path, processLocalIndexes: true,
    baseDir: join(root, "runs"), durableDir: join(root, "archive"), supervisorDirectory: join(root, "supervisor"), intervalMs: 60000 });
  const local = { background: true, cwd: root, sessionId: "local" };
  const foreign = { ...local, sessionId: "other" };
  const scope = mode === "history" ? { ...local, backgroundHistory: true }
    : mode === "global" ? { ...local, backgroundAll: true } : foreign;
  const release: (() => void)[] = [];
  const register = (n: number) => {
    const taskId = `bgs_${String(n).padStart(20, "0")}`;
    store.registerOperation({ operationId: taskId, taskId, launchToken: taskId,
      owner: { kind: "parent-session", workspace: root, sessionId: foreign.sessionId }, observer: { kind: "local-supervisor", version: "1" } });
    return taskId;
  };
  const historyReady = async (history: WorkScope) => {
    const deadline = Date.now() + 3000;
    do {
      const snapshot = model.snapshot(history);
      if (snapshot.status === "ready") return snapshot.rows.map(row => row.meta.id);
      await yieldTurn();
    } while (Date.now() < deadline);
    assert.fail("Background history did not catch up");
  };
  try {
    await model.reconcile();
    release.push(model.onChange(() => {}, local));
    model.snapshot(local);
    if (mode === "one-shot") {
      assert.deepEqual(model.snapshot(scope).rows, []);
    } else {
      const first = model.onChange(() => {}, scope), second = model.onChange(() => {}, scope);
      release.push(first, second);
      model.snapshot(scope);
      first();
      first();
      const before = model.backgroundCounters;
      const historyReads = before.history!.operationReads;
      const activeId = register(1);
      await model.reconcile();
      assert.ok(model.backgroundCounters.inputStats > before.inputStats, "overlapping demand still includes foreign inventory");
      if (mode === "global") assert.ok(model.snapshot(scope).rows.some(row => row.meta.id === activeId));
      else {
        assert.deepEqual(await historyReady(scope), []);
        assert.ok(model.backgroundCounters.history!.operationReads > historyReads, "the active history index processes changes");
      }
      second();
    }
    await model.reconcile();
    const before = model.backgroundCounters;
    const idleHistoryQueries = before.history!.operationQueries;
    const endedId = register(3);
    await model.reconcile();
    await yieldTurn();
    await model.reconcile();
    const after = model.backgroundCounters;
    assert.equal(after.exactOperationQueries, before.exactOperationQueries, "ended demand cannot query foreign operations");
    assert.equal(after.inputStats, before.inputStats, "ended demand cannot inspect foreign inputs");
    assert.equal(after.history!.operationQueries, idleHistoryQueries, "ended history cannot query the archive");
    assert.equal(model.snapshot(local).rows.some(row => row.meta.id === endedId), false);
    if (mode === "history") assert.ok((await historyReady({ ...scope, backgroundAll: true })).includes(endedId));
    else assert.ok(model.snapshot(scope).rows.some(row => row.meta.id === endedId));
    await model.reconcile();
    const restored = model.backgroundCounters;
    register(4);
    await model.reconcile();
    assert.equal(model.backgroundCounters.exactOperationQueries, restored.exactOperationQueries);
    assert.equal(model.backgroundCounters.inputStats, restored.inputStats);
  } finally {
    release.forEach(off => off());
    await model.close(); store.close(); rmSync(root, { recursive: true, force: true });
  }
});

for (const workspace of ["canonical", "alias"] as const) for (const returnsBy of ["read", "subscribe"] as const) {
  for (const keepLocal of [false, true]) test(`returning Background ${returnsBy} refreshes pending callbacks (${workspace}, ${keepLocal ? "local subscription" : "no subscription"})`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "background-pending-resume-")));
    const alias = join(root, "alias");
    const path = join(root, "shared.sqlite");
    const store = openStore({ path, now: () => Date.now() - 60000 });
    const model = new WorkReadModel(root, "local", { coordinatorPath: path, processLocalIndexes: true,
      baseDir: join(root, "runs"), durableDir: join(root, "archive"), supervisorDirectory: join(root, "supervisor"), intervalMs: 60000 });
    const local = { background: true, cwd: root, sessionId: "local" };
    const returning = { ...local, cwd: workspace === "alias" ? alias : root, sessionId: "returning" };
    const owner = { kind: "parent-session" as const, workspace: root, sessionId: returning.sessionId };
    const finish = (n: number) => {
      const taskId = `bgs_${String(n).padStart(20, "0")}`;
      store.registerOperation({ operationId: taskId, taskId, launchToken: taskId, owner, observer: { kind: "local-supervisor", version: "1" } });
      store.recordTerminalOutcome({ operationId: taskId, eventId: taskId, owner, outcome: "succeeded", evidence: [{ kind: "terminal-record", ref: taskId }] });
      return taskId;
    };
    const callbackRows = () => model.snapshot(returning).rows.map(({ meta }) => [meta.id, meta.callbackPending]);
    let releaseLocal: (() => void) | undefined;
    let releaseReturning: (() => void) | undefined;
    try {
      if (workspace === "alias") symlinkSync(root, alias, "junction");
      const acknowledged = finish(1);
      await model.reconcile();
      if (keepLocal) {
        releaseLocal = model.onChange(() => {}, local);
        assert.deepEqual(model.snapshot(local).rows, []);
      }
      assert.deepEqual(callbackRows(), [[acknowledged, true]]);
      await model.reconcile();

      const before = model.backgroundCounters;
      assert.equal(store.setParentCallbackPending(acknowledged, false), true);
      const pending = finish(2);
      await model.reconcile();
      const after = model.backgroundCounters;
      for (const key of ["exactOperationQueries", "inputStats", "repairEntries"] as const) assert.equal(after[key], before[key], key);

      if (returnsBy === "subscribe") releaseReturning = model.onChange(() => {}, returning);
      assert.deepEqual(callbackRows(), [[pending, true]], "the first returning snapshot uses committed callback state");
    } finally {
      releaseReturning?.(); releaseLocal?.();
      await model.close(); store.close(); rmSync(root, { recursive: true, force: true });
    }
  });
}

test("shared Background projection retains committed authority without deriving it from display state", async () => {
  const root = mkdtempSync(join(tmpdir(), "background-terminal-authority-"));
  const store = openStore({ path: join(root, "operation-coordinator.sqlite") });
  const observation = new BackgroundObservation(root, join(root, "supervisor"));
  const owner = { kind: "parent-session" as const, workspace: root, sessionId: "parent" };
  const scope = { background: true, cwd: root, sessionId: owner.sessionId };
  try {
    store.registerOperation({ operationId: "authority", taskId: "bgs_00000000000000000001", launchToken: "authority", owner,
      observer: { kind: "local-supervisor", version: "1" } });
    const pending = observation.read(scope)[0];
    assert.equal(pending.terminalRevision, 0);
    assert.equal(pending.terminalOutcome, null);
    store.recordTerminalOutcome({ operationId: "authority", eventId: "committed", owner, outcome: "succeeded",
      evidence: [{ kind: "terminal-record", ref: "committed" }] });
    observation.refresh();
    const committed = observation.read(scope)[0];
    assert.ok(committed.terminalRevision > 0);
    assert.equal(committed.terminalOutcome, "succeeded");
    assert.equal(committed.signal, null);
    assert.equal(committed.exitCode, null, "committed outcome alone is not runner exit evidence");
  } finally { await observation.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Background constructor attaches its inbox and repair state to the query owner's handle", async () => {
  const root = mkdtempSync(join(tmpdir(), "background-connection-"));
  const model = new WorkReadModel(root, "shared-inboxes", { baseDir: join(root, "runs"), durableDir: join(root, "archive"), intervalMs: 60000 });
  try {
    const derived = (model as any).db;
    assert.equal((model as any).background.inbox, undefined);
    assert.equal((model as any).background.ready, false);
    assert.deepEqual(derived.prepare("PRAGMA database_list").all().map((row: any) => row.name), ["main"]);
    assert.equal(model.metrics.checkpoints.acquisitionAttempts, 0, "construction must not acquire checkpoints");
    await model.reconcile();
    assert.equal((model as any).db, derived, "initialization retains the same query owner");
    const inbox = (model as any).background.inbox;
    assert.equal(inbox.db, derived);
    assert.equal(inbox.prefix, "background_inbox.");
    assert.deepEqual(new Set(derived.prepare("PRAGMA database_list").all().map((row: any) => row.name)),
      new Set(["main", "log_checkpoints", "assignment_inbox", "background_inbox"]));
    assert.ok(derived.prepare("SELECT name FROM log_checkpoints.sqlite_master WHERE name='checkpoints'").get());
    assert.deepEqual(derived.prepare("PRAGMA database_list").all().map((row: any) => row.name), ["main", "log_checkpoints", "assignment_inbox", "background_inbox"]);
    assert.equal(model.metrics.checkpoints.acquisitionAttempts, 1);
    assert.ok(derived.prepare("SELECT name FROM background_inbox.sqlite_master WHERE name='background_file_repair'").get());
    assert.equal(derived.prepare("SELECT name FROM main.sqlite_master WHERE name='background_file_repair'").get(), undefined);
    assert.equal(derived.prepare("SELECT name FROM assignment_inbox.sqlite_master WHERE name='background_file_repair'").get(), undefined);
    assert.equal(derived.prepare("SELECT name FROM log_checkpoints.sqlite_master WHERE name='background_file_repair'").get(), undefined);
    assert.equal(model.metrics.indexConnections, 1);
  } finally { await model.close(); rmSync(root, { recursive: true, force: true }); }
});

test("one Background task input changes only its projection and dependent wait query", async () => {
  const root = mkdtempSync(join(tmpdir(), "background-inputs-"));
  const directory = join(root, "supervisor");
  const store = openStore({ path: join(root, "operation-coordinator.sqlite") });
  const observation = new BackgroundObservation(root, directory);
  const owner = { kind: "parent-session" as const, workspace: root, sessionId: "parent" };
  const scope = { background: true, cwd: root, sessionId: "parent" };
  const ids = Array.from({ length: 96 }, (_, i) => `bgs_${i.toString(16).padStart(20, "0")}`);
  mkdirSync(join(directory, "observed"), { recursive: true });
  try {
    for (const taskId of ids) {
      store.registerOperation({ operationId: taskId, taskId, launchToken: taskId, owner,
        observer: { kind: "local-supervisor", version: "1" } });
      store.recordTerminalOutcome({ operationId: taskId, eventId: taskId, owner, outcome: "succeeded",
        evidence: [{ kind: "terminal-record", ref: taskId }] });
    }
    assert.equal(observation.read(scope).length, 96);
    const before = { ...observation.metrics };
    store.registerOperation({ operationId: "unrelated", taskId: "unrelated", launchToken: "unrelated", owner,
      observer: { kind: "other", version: "1" } });
    observation.refresh();
    assert.equal(observation.metrics.runnerSnapshots, before.runnerSnapshots);
    assert.equal(observation.metrics.dependencyQueries, before.dependencyQueries);
    assert.ok(observation.metrics.inputStats > before.inputStats, "bounded file repair work remains explicitly counted");

    const path = join(directory, "observed", `${ids[0]}.json`);
    writeFileSync(path + ".tmp", JSON.stringify({ name: "changed" }));
    renameSync(path + ".tmp", path);
    for (let page = 0; page < 4; page++) observation.refresh();
    assert.equal(observation.metrics.runnerSnapshots, before.runnerSnapshots + 1);
    assert.equal(observation.read(scope).find(row => row.id === ids[0]).name, "changed");
    const dependencies = observation.metrics.dependencyQueries;
    const { wait } = store.registerWait({ waitId: "exact-wait", owner, dependencies: [{ operationId: ids[0]! }], continuationNote: "Read result" });
    observation.refresh();
    assert.equal(observation.metrics.runnerSnapshots, before.runnerSnapshots + 2);
    assert.equal(observation.metrics.dependencyQueries, dependencies + 1);
    assert.equal(observation.read(scope).find(row => row.id === ids[0]).waits[0].waitId, "exact-wait");
    const beforeCancel = { ...observation.metrics };
    store.cancelWait({ waitId: "exact-wait", generation: wait.generation, expectedCancelEpoch: 0, owner, reason: "no continuation needed" });
    observation.refresh();
    assert.equal(observation.read(scope).find(row => row.id === ids[0]).waits.length, 0);
    assert.equal(observation.metrics.dependencyQueries, beforeCancel.dependencyQueries + 1);
    assert.equal(observation.metrics.runnerSnapshots, beforeCancel.runnerSnapshots + 1);

    writeFileSync(path, "{");
    for (let page = 0; page < 4 && observation.status !== "degraded"; page++) observation.refresh();
    assert.equal(observation.status, "degraded");
    assert.equal(observation.read(scope).find(row => row.id === ids[0]).name, "changed");
    writeFileSync(path, JSON.stringify({ name: "recovered" }));
    for (let page = 0; page < 4; page++) observation.refresh();
    assert.equal(observation.status, "ready");
    assert.equal(observation.read(scope).find(row => row.id === ids[0]).name, "recovered");
  } finally { await observation.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("ending an assignment removes the ready wait from only its cached terminal dependency", async () => {
  const root = mkdtempSync(join(tmpdir(), "background-assignment-disarm-"));
  const store = openStore({ path: join(root, "operation-coordinator.sqlite") });
  const observation = new BackgroundObservation(root, join(root, "supervisor"));
  const recipient = { kind: "parent-session", workspace: root, sessionId: "parent" };
  const owner = { kind: "worker-conversation", workspace: root, sessionId: "worker" };
  const scope = { background: true, cwd: root, sessionId: recipient.sessionId };
  try {
    store.registerAssignment({ assignmentId: "assignment", owner, recipient });
    const taskId = "bgs_00000000000000000000";
    for (let i = 0; i <= 16; i++) {
      const id = `bgs_${i.toString(16).padStart(20, "0")}`;
      const taskOwner = i === 0 ? owner : { ...recipient, sessionId: `unrelated-${i}` };
      store.registerOperation({ operationId: id, taskId: id, launchToken: id, owner: taskOwner,
        observer: { kind: "local-supervisor", version: "1" } });
      store.recordTerminalOutcome({ operationId: id, eventId: id, owner: taskOwner, outcome: "succeeded",
        evidence: [{ kind: "terminal-record", ref: id }] });
      if (i) observation.read({ ...scope, sessionId: taskOwner.sessionId });
    }
    const { wait } = store.registerWait({ waitId: "interpret", owner, origin: { assignmentRef: "assignment" },
      dependencies: [{ operationId: taskId }], continuationNote: "Interpret the result" });
    assert.deepEqual(observation.read(scope).find(row => row.id === taskId)?.waits,
      [{ waitId: wait.waitId, generation: wait.generation, phase: "ready" }]);
    observation.refresh();
    const before = structuredClone(observation.metrics), revision = store.getChangeRevision();
    store.recordAssignmentOutcome({ assignmentId: "assignment", owner, recipient, outcome: "cancelled",
      revision: 1, reason: "Stopped", processUncertain: false, evidence: [], waits: [wait] });
    observation.refresh();
    assert.equal(observation.metrics.sourceWork.active.stats - before.sourceWork.active.stats, 8,
      "the changed worker's eight files are checked once across all subscribed parents");
    assert.equal(store.getWait(wait).phase, "held");
    assert.deepEqual(observation.read({ ...scope, id: taskId }).find(row => row.id === taskId)?.waits, []);
    assert.equal(observation.metrics.dependencyQueries - before.dependencyQueries, 1);
    assert.equal(store.getChangeRevision(), revision, "disarming the wait must not wake unrelated callback recovery");
  } finally { await observation.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

for (const count of [1, 16]) test(`running inventory reuses ${count} unrelated global terminal projections`, async () => {
  const root = mkdtempSync(join(tmpdir(), "background-global-"));
  const store = openStore({ path: join(root, "operation-coordinator.sqlite") });
  const observation = new BackgroundObservation(root, join(root, "supervisor"));
  const scope = { background: true, backgroundAll: true, cwd: root, sessionId: "owner" };
  try {
    for (let i = 0; i <= count; i++) {
      const id = `bgs_${i.toString(16).padStart(20, "0")}`;
      const owner = { kind: "parent-session", workspace: root, sessionId: i ? `quiet-${i}` : "owner" };
      store.registerOperation({ operationId: id, taskId: id, launchToken: id, owner,
        observer: { kind: "local-supervisor", version: "1" } });
      if (i) store.recordTerminalOutcome({ operationId: id, eventId: id, owner, outcome: "succeeded",
        evidence: [{ kind: "terminal-record", ref: id }] });
    }
    observation.read(scope);
    observation.refresh();
    const before = observation.metrics.inputStats;
    observation.refresh({ pollLegacy: false, checkRunning: true });
    assert.equal(observation.metrics.inputStats - before, 8);
    assert.equal(observation.query(scope, undefined, true).rows.length, count + 1);
  } finally { await observation.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("unchanged Background repair positions do not write the shared derived handle", async () => {
  const root = mkdtempSync(join(tmpdir(), "background-idle-writes-"));
  const store = openStore({ path: join(root, "operation-coordinator.sqlite") });
  const model = new WorkReadModel(root, "idle-repair", { baseDir: root, durableDir: join(root, "archive"), intervalMs: 60000 });
  const observation = (model as any).background;
  try {
    await model.reconcile();
    observation.read({ background: true, cwd: root, sessionId: "parent" });
    observation.refresh();
    const db = (model as any).db;
    db.exec("CREATE TEMP TRIGGER reject_idle_repair BEFORE INSERT ON background_inbox.background_file_repair BEGIN SELECT RAISE(ABORT,'unchanged repair attempted a write'); END");
    const before = db.prepare("SELECT total_changes() AS n").get().n;
    for (let i = 0; i < 3; i++) assert.equal(observation.refresh(), false);
    assert.equal(db.prepare("SELECT total_changes() AS n").get().n, before);
  } finally { await model.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("recent Background terminals expire through deadline work without a caller refresh", async t => {
  const root = mkdtempSync(join(tmpdir(), "background-expiry-"));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 200000 });
  const store = openStore({ path: join(root, "operation-coordinator.sqlite"), now: () => Date.now() });
  const published = t.mock.fn();
  const observation = new BackgroundObservation(root, join(root, "supervisor"), undefined, published);
  const owner = { kind: "parent-session" as const, workspace: root, sessionId: "parent" };
  const scope = { background: true, cwd: root, sessionId: "parent" };
  try {
    store.registerOperation({ operationId: "expiry", taskId: "bgs_00000000000000000001", launchToken: "expiry", owner,
      observer: { kind: "local-supervisor", version: "1" } });
    store.recordTerminalOutcome({ operationId: "expiry", eventId: "expiry", owner, outcome: "succeeded", evidence: [{ kind: "terminal-record", ref: "expiry" }] });
    store.setParentCallbackPending("bgs_00000000000000000001", false);
    assert.equal(observation.read(scope).length, 1);
    observation.refresh();
    t.mock.timers.tick(30001);
    assert.equal(observation.read(scope).length, 0, "an explicit read sees the expiry before scheduled publication");
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(published.mock.callCount(), 1, "the read does not consume the subscription update");
    assert.equal(observation.read(scope).length, 0);
  } finally { await observation.close(); store.close(); t.mock.timers.reset(); rmSync(root, { recursive: true, force: true }); }
});
