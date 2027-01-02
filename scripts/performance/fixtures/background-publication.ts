import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { openStore } from "../../../packages/operation-coordinator/index.ts";
import { openDatabase } from "../../../packages/operation-coordinator/src/sqlite.ts";
import { WorkQueries } from "../../../packages/pi-better-server/src/runtime/queries.ts";
import { WorkReadModel, type WorkSnapshot } from "../../../packages/pi-better-server/src/runtime/read-model.ts";
import { WorkClient } from "../../../packages/pi-better-server/src/runtime/work-client.mjs";

type Frame = { snapshot: WorkSnapshot; previousSeq: number };
export type RuntimeTrace = (phase: string, data?: object) => void;
type Fault = "none" | "drop" | "duplicate" | "leak";

async function replaySnapshots(root: string, initial: WorkSnapshot, terminal: Frame, trace: RuntimeTrace) {
  // Replay serialized publications in the same reader used by the runtime socket.
  const receive = (value: object) => stream.emit("data", JSON.stringify(value) + "\n");
  const stream = Object.assign(new EventEmitter(), {
    setEncoding() {}, destroy() {}, write(line: string) {
      const { id, type } = JSON.parse(line);
      receive({ id, success: true, data: type === "hello" ? {} : initial });
      return true;
    },
  });
  const client = new WorkClient(stream, root);
  try {
    await client.subscribe({ background: true, cwd: root, sessionId: "owner" });
    const receiveFrame = (frame: Frame) => receive({ type: "event", event: { type: "runtime_snapshot", ...frame } });
    receiveFrame(terminal);
    receiveFrame({ snapshot: initial, previousSeq: 0 });
    assert.equal(client.snapshot.seq, terminal.snapshot.seq, "a reordered frame must not revert the terminal view");
    receiveFrame(terminal);
    assert.deepEqual(client.snapshot.rows.map(row => row.meta.operationId), terminal.snapshot.rows.map(row => row.meta.operationId));
    trace("wire-replay", { sequence: [terminal.snapshot.seq, initial.seq, terminal.snapshot.seq], retained: client.snapshot.seq });
  } finally { client.close(); }
}

export async function backgroundPublication(root: string, unrelated: number, history: number, trace: RuntimeTrace, fault: Fault = "none", seed = 1427) {
  mkdirSync(root, { recursive: true });
  let now = Date.now() - 100_000;
  const path = join(root, "operation-coordinator.sqlite");
  const store = openStore({ path, now: () => now });
  const model = new WorkReadModel(root, "lifecycle", { baseDir: join(root, "raw"), durableDir: join(root, "archive"),
    supervisorDirectory: join(root, "supervisor"), intervalMs: 60_000 });
  const owner = (sessionId: string) => ({ kind: "parent-session", workspace: root, sessionId });
  const observer = { kind: "local-supervisor", version: "1" };
  const clients: ReturnType<typeof attach>[] = [];
  const attach = (sessionId: string) => {
    const frames: Frame[] = [];
    const scope = { background: true, cwd: root, sessionId };
    // Keep the production subscription and encoder. Faults affect only the final transport.
    const socket = Object.assign(new EventEmitter(), { writableLength: 0, write(line: string) {
      const frame = JSON.parse(line).event as Frame;
      if (sessionId === "owner" && fault === "drop") return true;
      frames.push(frame);
      if (sessionId === "owner" && fault === "duplicate") frames.push(frame);
      return true;
    } });
    const query = new WorkQueries(model, socket as unknown as Socket);
    clients.push({ query, frames, scope });
    return clients.at(-1)!;
  };
  const register = (index: number, sessionId: string) => {
    const taskId = `bgs_${index.toString(16).padStart(20, "0")}`;
    store.registerOperation({ operationId: taskId, taskId, launchToken: taskId, owner: owner(sessionId), observer });
    return taskId;
  };
  const finish = (id: string, sessionId: string) => store.recordTerminalOutcome({ operationId: id, eventId: `done:${id}`,
    owner: owner(sessionId), outcome: "succeeded", evidence: [{ kind: "terminal-record", ref: id }] });
  const subscribe = ({ query, scope }: ReturnType<typeof attach>) => query.handle({ type: "runtime_subscribe", scope }) as WorkSnapshot;
  try {
    trace("warm", { unrelated, history, seed });
    if (history) {
      // Seed settled records without manufacturing launch and delivery traffic
      // for each old task. The live operation still uses its normal commits.
      const db = openDatabase(path, { busyTimeoutMs: 5000 });
      try {
        const seeded = db.prepare(`WITH RECURSIVE history(n, id, session) AS (
          SELECT 0, printf('bgs_%020x', 100), 'other-0' UNION ALL
          SELECT n + 1, printf('bgs_%020x', n + 101), 'other-' || ((n + 1) % ?) FROM history WHERE n + 1 < ?
        ) INSERT INTO operations(operation_id, task_id, launch_token, owner_kind, owner_workspace, owner_session_id,
          observer_kind, observer_version, phase, health, terminal_revision, terminal_outcome, terminal_event_id,
          created_at, updated_at, terminal_at)
        SELECT id, id, id, 'parent-session', ?, session, 'local-supervisor', '1', 'terminal', 'active', 1, 'succeeded',
          'done:' || id, ?, ?, ? FROM history`).run(unrelated, history, root, now, now, now);
        assert.equal(Number(seeded.changes), history);
      } finally { db.close(); }
    }
    for (let i = 0; i < unrelated; i++) register(history + 100 + i, `other-${i}`);
    now = Date.now();
    const id = register(1, "owner");
    await model.reconcile();
    const background = (model as unknown as { background: {
      changeMetrics: { operationRepairComplete: boolean };
      refresh(): void;
    } }).background;
    const recipient = attach("owner");
    const initial = subscribe(recipient);
    assert.equal(initial.rows[0]?.meta.operationId, id);
    assert.equal(initial.rows[0]?.meta.terminal, false);
    for (let i = 0; i < unrelated; i++) subscribe(attach(`other-${i}`));
    // Replay a fixed sequence of legal attaches/disposes. Always include one disposed owner.
    for (let i = 0; i < 4; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const session = i === 0 ? "owner" : `other-${seed % unrelated}`;
      const transient = attach(session);
      subscribe(transient);
      trace("attach-dispose", { session });
      if (i !== 0 || fault !== "leak") transient.query.close();
    }
    // Drain cold repair after subscription demand has settled.
    for (let page = 0; !background.changeMetrics.operationRepairComplete && page < history + 2; page++) background.refresh();
    assert.equal(background.changeMetrics.operationRepairComplete, true, "history warmup converges");
    const beforeIdle = model.backgroundCounters.exactOperationQueries;
    await model.reconcile(false);
    const idleLookups = model.backgroundCounters.exactOperationQueries - beforeIdle;
    trace("idle", { idleLookups });
    assert.equal(idleLookups, 0);
    background.refresh();
    const beforeLegacy = model.backgroundCounters.registry.indexRevisionChecks;
    background.refresh();
    trace("legacy-maintenance", { indexRevisionChecks: model.backgroundCounters.registry.indexRevisionChecks - beforeLegacy });
    const snapshot = model.snapshot.bind(model);
    let snapshots = 0;
    model.snapshot = scope => { snapshots++; return snapshot(scope); };
    assert.equal(recipient.frames.length, 0, "idle owner received a publication");
    trace("terminal", { id, recipient: "owner" });
    finish(id, "owner");
    for (let page = 0; !background.changeMetrics.operationRepairComplete && page < history + 2; page++) background.refresh();
    const before = model.backgroundCounters;
    model.prepareBackgroundQuery();
    const after = model.backgroundCounters;
    const observed = { taskLookups: after.exactOperationQueries - before.exactOperationQueries, snapshots,
      unrelatedNotifications: clients.slice(1, unrelated + 1).flatMap(client => client.frames).length,
      disposedNotifications: clients.slice(unrelated + 1).flatMap(client => client.frames).length,
      ownerNotifications: recipient.frames.length };
    const limits = { taskLookups: 1, snapshots: 1, unrelatedNotifications: 0, disposedNotifications: 0, ownerNotifications: 1 };
    trace("publication", { observed, limits, legacyChecks: after.registry.indexRevisionChecks - before.registry.indexRevisionChecks });
    assert.equal(observed.disposedNotifications, 0, "disposed subscription received a publication");
    assert.equal(observed.ownerNotifications, 1, "expected exactly one owner delivery");
    assert.deepEqual(observed, limits);
    assert.equal(recipient.frames[0]?.previousSeq, initial.seq);
    const result = recipient.frames[0]?.snapshot.rows.find(row => row.meta.operationId === id);
    assert.equal(result?.meta.terminalOutcome, "succeeded");
    await replaySnapshots(root, initial, recipient.frames[0]!, trace);
    // A repeated terminal event and clean recovery ticks must not redo useful work.
    finish(id, "owner");
    for (let i = 0; i < 3; i++) await model.reconcile(false);
    trace("converged", { frames: recipient.frames.length, exactLookups: model.backgroundCounters.exactOperationQueries - after.exactOperationQueries });
    assert.equal(recipient.frames.length, 1, "terminal replay fanned out again");
    assert.equal(model.backgroundCounters.exactOperationQueries, after.exactOperationQueries, "idle reconciliation repeated the exact lookup");
    return { observed, limits };
  } finally {
    clients.forEach(({ query }) => query.close());
    try { await model.close(); } finally { store.close(); }
  }
}
