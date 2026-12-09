import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openStore } from "../../operation-coordinator/index.ts";
import { createLocalSupervisor, supervisorTaskIdForToken } from "../../pi-better-background-tasks/src/supervisor/index.ts";
// @ts-expect-error Generated canonical terminal publication rule.
import { supervisorTerminalPublication } from "../src/runtime/domain/background/terminal-publication.mjs";
import { WorkClient } from "../src/runtime/work-client.mjs";
import { startDaemon, type Daemon } from "../src/server.ts";

test("shared Server previews and applies only verified, unreferenced Background artifacts", { timeout: 30_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "background-retention-")));
  const serverDir = process.env.PI_RETENTION_SHORT_FIXTURE === "1" ? join(process.cwd(), "r") : mkdtempSync(join(tmpdir(), "rt-"));
  if (process.env.PI_RETENTION_SHORT_FIXTURE === "1") mkdirSync(serverDir, { mode: 0o700 });
  const agent = join(root, "agent");
  mkdirSync(agent, { mode: 0o700 });
  const directory = join(root, "pi-better-background-tasks", "supervisor");
  mkdirSync(join(directory, "observed"), { recursive: true, mode: 0o700 });
  const supervisor = createLocalSupervisor({ directory });
  // The fixture clock makes completed work old without waiting or touching its timestamp files.
  const cutoff = Date.now() - 1_000;
  const database = join(agent, "operation-coordinator.sqlite");
  const store = openStore({ path: database, now: () => cutoff - 1000 });
  const owner = { kind: "parent-session" as const, sessionId: "owner", workspace: root };
  const observer = { kind: "local-supervisor", version: "1" };
  const env = { TMPDIR: root, TMP: root, TEMP: root, PI_CODING_AGENT_DIR: agent };
  const startupIntent = ["PI_SERVER_ACTIVATION_ID", "PI_SERVER_ROLLBACK_OPERATION_ID", "PI_SERVER_ROLLBACK_PERMIT", "PI_SERVER_RUNTIME_MANIFEST"];
  const previous = [...Object.keys(env), ...startupIntent].map(key => [key, process.env[key]] as const);
  for (const key of startupIntent) delete process.env[key];
  Object.assign(process.env, env);
  let daemon: Daemon | undefined;
  let client: WorkClient | undefined;
  const sidecar = (task: string) => join(directory, "observed", task + ".json");
  const context = { kind: "process", parentOrigin: { cwd: root, sessionId: owner.sessionId }, callback: false, dismissedAt: cutoff };
  const db = new DatabaseSync(database);
  const fixtures = new Map<string, { taskId: string; path: string }>();
  async function completed(operationId: string, overrides: Record<string, unknown> = {}) {
    const token = `retention:${operationId}`;
    const taskId = supervisorTaskIdForToken(token);
    const { operation } = store.registerOperation({ operationId, taskId, launchToken: token, owner, observer });
    await supervisor.start({ token, operationId, cwd: root, argv: [process.execPath, "-e", "console.log('retained')"] });
    await t.waitFor(() => assert.ok(supervisor.snapshot(taskId)?.result));
    await t.waitFor(() => {
      const pid = supervisor.snapshot(taskId)?.claim?.pid;
      assert.ok(pid);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    });
    store.recordTerminalOutcome(supervisorTerminalPublication(operation, supervisor.snapshot(taskId)!));
    writeFileSync(sidecar(taskId), JSON.stringify({ ...context, ...overrides }));
    // The real callback consumer clears the index after observing suppression or delivery.
    store.setParentCallbackPending(taskId, false);
    const path = join(directory, "tasks", taskId);
    fixtures.set(operationId, { taskId, path });
    return { taskId, path };
  }
  try {
    daemon = await startDaemon({ serverDir, daemonIdleMs: 0, sessionIdleMs: 0 });
    client = new WorkClient(daemon.socketPath, agent, ["runtime-background-state-v1"]);
    await client.ready;
    const call = (action: string, options = {}) => client!.request("runtime_background_retention", { action, cutoff, ...options });
    const [eligible, late, pending, claimed, interrupted, linked, delivered] = await Promise.all([
      completed("eligible"), completed("late"), completed("pending"),
      completed("claimed", { callback: true, callbackClaimToken: "active-claim", callbackPendingAt: cutoff }),
      completed("interrupted"), completed("linked"),
      completed("delivered", { callback: true, callbackDeliveredAt: cutoff }),
    ]);
    store.setParentCallbackPending(pending.taskId, true);
    db.prepare("INSERT INTO coordinator_state VALUES (?,?)").run("shared-background-callback-v1:delivered",
      JSON.stringify({ state: "delivered", writer: "exact-writer", terminalRevision: 1 }));
    const origin = join(root, "foreign-artifacts");
    mkdirSync(origin);
    writeFileSync(join(origin, "sentinel"), "external");
    symlinkSync(origin, join(linked.path, "stop.json"), "junction");
    store.registerOperation({ operationId: "active", taskId: supervisorTaskIdForToken("active"), launchToken: "active", owner, observer });
    store.registerOperation({ operationId: "unknown", taskId: supervisorTaskIdForToken("unknown"), launchToken: "unknown", owner,
      observer: { kind: "unknown-observer", version: "1" } });
    store.registerOperation({ operationId: "parked", taskId: supervisorTaskIdForToken("parked"), launchToken: "parked",
      owner: { ...owner, kind: "worker-conversation", sessionId: "worker" }, observer });
    store.recordTerminalOutcome({ operationId: "parked", eventId: "done", outcome: "succeeded", reason: "fixture worker finished its task",
      owner: { ...owner, kind: "worker-conversation", sessionId: "worker" } });
    const tasks = join(directory, "tasks");
    const moved = join(root, "moved-tasks");
    renameSync(tasks, moved);
    symlinkSync(moved, tasks, "junction");
    const blocked = await call("preview");
    assert.deepEqual(blocked.held.find((entry: any) => entry.operationId === "eligible").reasons, ["unowned-artifact"]);
    assert.deepEqual(blocked.eligible, []);
    assert.ok(existsSync(join(linked.path, "stdout.log")));
    rmSync(tasks);
    renameSync(moved, tasks);
    const first = await call("preview", { limit: 2 });
    assert.equal(first.eligible.length + first.held.length, 2);
    assert.equal(first.nextAfter, "claimed");
    const preview = await call("preview");
    await assert.rejects(call("apply", { operationIds: Array.from({ length: 17 }, (_, i) => `over-limit-${i}`) }), /distinct operation IDs/);
    assert.deepEqual(preview.eligible.map((entry: any) => entry.operationId), ["delivered", "eligible", "interrupted", "late"]);
    assert.deepEqual(Object.fromEntries(preview.held.map((entry: any) => [entry.operationId, entry.reasons])), {
      active: ["nonterminal"], claimed: ["unsettled-sidecar-callback"], linked: ["unowned-artifact"], parked: ["continuation"],
      pending: ["parent-callback"], unknown: ["unknown-observer"],
    });
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='background_history_retention'").get(), undefined);
    for (const { taskId, path } of fixtures.values()) {
      assert.ok(existsSync(sidecar(taskId)));
      assert.ok(existsSync(join(path, "stdout.log")));
    }
    const { wait } = store.registerWait({ owner, waitId: "unconsumed", dependencies: [{ operationId: "late" }], continuationNote: "Keep result" });
    store.recordEvidencePin({ waitId: wait.waitId, generation: wait.generation, operationId: "late", terminalRevision: 1,
      kind: "log", ref: join(late.path, "stdout.log") });
    const pinnedLog = store.recordEvidencePin({ waitId: wait.waitId, generation: wait.generation, operationId: "late", terminalRevision: 1,
      kind: "log", ref: interrupted.path + "/./stdout.log" }).pin;
    assert.ok((await call("preview")).held.find((entry: any) => entry.operationId === "late").reasons.includes("evidence-pin"));
    assert.deepEqual((await call("preview")).held.find((entry: any) => entry.operationId === "interrupted")?.reasons, ["evidence-pin-path"]);
    const pinned = await call("apply", { operationIds: ["interrupted"] });
    assert.deepEqual(pinned.removed, []);
    assert.deepEqual(pinned.held[0].reasons, ["evidence-pin-path"]);
    assert.ok(existsSync(join(interrupted.path, "stdout.log")));
    const alternateDirectory = join(root, "task-alias");
    symlinkSync(interrupted.path, alternateDirectory, "junction");
    const aliasedLog = join(alternateDirectory, "stdout.log");
    db.prepare("UPDATE evidence_pins SET ref=? WHERE pin_id=?").run(aliasedLog, pinnedLog.pinId);
    assert.deepEqual((await call("apply", { operationIds: ["interrupted"] })).held[0].reasons, ["evidence-pin-path"]);
    const applied = await call("apply", { operationIds: ["eligible", "late", "delivered", "linked"] });
    assert.deepEqual(applied.removed, ["eligible", "delivered"]);
    assert.deepEqual(applied.held.map((entry: any) => entry.operationId), ["late", "linked"]);
    for (const fixture of [eligible, delivered]) {
      assert.equal(existsSync(fixture.path), false);
      assert.equal(existsSync(sidecar(fixture.taskId)), false);
    }
    assert.equal(store.getOperation("eligible"), null);
    assert.equal(JSON.parse(db.prepare("SELECT value FROM coordinator_state WHERE key='shared-background-callback-v1:delivered'").get()!.value as string).writer, "exact-writer");
    for (const fixture of [late, pending, claimed, linked]) assert.ok(existsSync(join(fixture.path, "stdout.log")));
    assert.ok(existsSync(join(origin, "sentinel")));
    store.cancelWait({ owner, waitId: wait.waitId, generation: wait.generation, expectedCancelEpoch: wait.cancelEpoch,
      reason: "fixture finished checking the held wait" });
    // Evidence recorded before a reservation may become an outbox pin later.
    store.registerOperation({ operationId: "linked-result", taskId: supervisorTaskIdForToken("linked-result"), launchToken: "linked-result", owner, observer });
    store.recordTerminalOutcome({ operationId: "linked-result", eventId: "linked-done", owner, outcome: "succeeded",
      evidence: [{ kind: "log", ref: aliasedLog }] });
    const reservation = store.reserveBackgroundHistory("interrupted", cutoff, () => []);
    assert.ok(reservation.token);
    assert.deepEqual(store.removeBackgroundHistory("interrupted", cutoff, "foreign-token", () => assert.fail("foreign reservation entered deletion")),
      ["retention-reservation-changed"]);
    db.prepare("INSERT INTO coordinator_state VALUES (?,?)").run("shared-background-callback-v1:interrupted",
      JSON.stringify({ state: "handoff-unknown", writer: "exact-writer", terminalRevision: 1 }));
    assert.deepEqual(store.removeBackgroundHistory("interrupted", cutoff, reservation.token, () => assert.fail("claimed callback entered deletion")),
      ["callback-handoff"]);
    db.prepare("UPDATE coordinator_state SET value=json_set(value,'$.state','delivered') WHERE key=?")
      .run("shared-background-callback-v1:interrupted");
    assert.throws(() => store.removeBackgroundHistory("interrupted", cutoff, reservation.token, () => {
      unlinkSync(join(interrupted.path, "stdout.log"));
      throw new Error("interrupted after unlink");
    }), /interrupted after unlink/);
    const reopened = openStore({ path: database });
    try {
      assert.ok(reopened.getOperation("interrupted"));
      assert.equal(existsSync(join(interrupted.path, "stdout.log")), false);
      assert.throws(() => reopened.registerWait({ owner,
        dependencies: [{ operationId: "interrupted" }], continuationNote: "Must remain fenced" }), /background-history-retention/);
      assert.throws(() => reopened.registerWait({ owner, waitId: "linked-wait",
        dependencies: [{ operationId: "linked-result" }], continuationNote: "Cannot pin removed evidence during delivery" }), /background-history-retention/);
      assert.equal(reopened.getWait({ waitId: "linked-wait", generation: 1 }), null);
      const assignment = { assignmentId: "external-evidence", owner: { ...owner, sessionId: "worker", kind: "worker-conversation" as const }, recipient: owner };
      reopened.registerAssignment(assignment);
      assert.throws(() => reopened.recordAssignmentOutcome({ ...assignment, revision: 1, outcome: "failed",
        reason: "Fixture assignment", evidence: [{ kind: "log", ref: aliasedLog }], waits: [], processUncertain: false }), /background-history-retention/);
      assert.equal(reopened.getAssignmentOutcome(assignment.assignmentId), null);
      const next = reopened.registerWait({ owner, dependencies: [{ operationId: "late" }], continuationNote: "Keep independent result" }).wait;
      const pin = { waitId: next.waitId, generation: next.generation, operationId: "late", terminalRevision: 1, kind: "log" as const };
      const removedLog = join(interrupted.path, "stdout.log");
      for (const ref of [removedLog, interrupted.path + "/./stdout.log", aliasedLog]) {
        assert.throws(() => reopened.recordEvidencePin({ ...pin, ref }), /background-history-retention/);
      }
      const independent = reopened.recordEvidencePin({ ...pin, ref: late.path + "/./stdout.log" });
      assert.ok(independent.recorded);
      assert.throws(() => db.prepare("UPDATE evidence_pins SET ref=? WHERE pin_id=?").run(removedLog, independent.pin.pinId), /background-history-retention/);
      assert.throws(() => db.prepare(`INSERT INTO evidence_pins (pin_id, wait_id, generation, operation_id, terminal_revision, kind, ref, pinned_at)
        VALUES ('direct-pin', ?, ?, 'late', 1, 'log', ?, ?)`).run(next.waitId, next.generation, removedLog, cutoff), /background-history-retention/);
      assert.throws(() => reopened.registerOperation({ operationId: "eligible", taskId: eligible.taskId,
        launchToken: "retention:eligible", owner, observer }), /background-history-retention/);
      assert.throws(() => db.prepare("UPDATE operations SET task_id=? WHERE operation_id='active'").run(eligible.taskId), /background-history-retention/);
      const retry = await call("apply", { operationIds: ["interrupted"] });
      assert.deepEqual(retry.removed, []);
      assert.deepEqual(retry.held[0].reasons, ["retention-reservation"]);
    } finally { reopened.close(); }
    t.diagnostic(JSON.stringify({ preview: { eligible: preview.eligible.length, held: preview.held.length },
      apply: { removed: applied.removed.length, held: applied.held.length }, interruptedFences: 1 }));
  } finally {
    client?.close(); db.close(); store.close();
    try { await daemon?.stop(); }
    finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
      rmSync(serverDir, { recursive: true, force: true });
    }
  }
});
