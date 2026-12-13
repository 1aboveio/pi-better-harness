import test from "node:test";
import { openSync, writeSync, closeSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync, renameSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { WorkReadModel, type WorkSnapshot } from "../src/runtime/read-model.ts";
import { WorkQueries } from "../src/runtime/queries.ts";

// These tests drive source changes at precise scan boundaries. Native file
// events and Darwin's discovery pass would otherwise race the injected write.
function manualModel(root: string, instance: string) {
  const model = new WorkReadModel(root, instance, {
    baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000,
    watch: () => Object.assign(new EventEmitter(), { ready: Promise.resolve(), close() {} }),
  });
  clearInterval((model as any).discoveryTimer);
  return model;
}

test("A staged source race degrades A but preserves verified B frames and cursor", async () => {
  const root = mkdtempSync(join(tmpdir(), "scope-source-race-"));
  const write = (id: string, cwd: string, name: string) => {
    mkdirSync(join(root, "runs", id), { recursive: true });
    writeFileSync(join(root, "runs", id, "meta.json"), JSON.stringify({ id, cwd, name, status: "completed", startedAt: 1 }));
  };
  const a = join(root, "a"), b = join(root, "b");
  write("sa_a", a, "old"); write("sa_b1", b, "b1"); write("sa_b2", b, "b2");
  const model = manualModel(root, "scope-race");
  try {
    await model.reconcile();
    const scope = { cwd: b, limit: 1 }, first = model.snapshot(scope);
    let bFrames = 0;
    const aFrames: any[] = [];
    model.onChange(() => bFrames++, scope);
    model.onChange(() => aFrames.push(model.snapshot({ cwd: a })), { cwd: a });
    write("sa_a", a, "staged");
    const reader = (model as any).reader, revision = reader.revision.bind(reader);
    reader.revision = () => { write("sa_a", a, "committed-during-verification"); reader.revision = revision; return revision(); };
    await (model as any).scan([join(root, "runs/sa_a/meta.json")]);
    assert.equal(model.observation().status, "degraded", "aggregate observation retains the failure");
    assert.match(aFrames[0]?.reason, /Source changed during observation/);
    assert.equal(aFrames[0]?.rows[0].meta.name, "old", "unpublished staging is not visible");
    assert.equal(bFrames, 0, "unrelated content sends no scoped frames");
    assert.match(model.snapshot({ cwd: a }).reason!, /Source changed during observation/);
    assert.equal(model.snapshot({ cwd: a }).rows[0]!.meta.name, "old");
    assert.equal(model.snapshot(scope).status, "ready");
    assert.equal(model.snapshot(scope).scopeRevision, first.scopeRevision);
    assert.equal(model.snapshot({ ...scope, cursor: first.nextCursor }).rows.length, 1);
    await model.reconcile();
    assert.equal(model.snapshot({ cwd: a }).status, "ready");
    assert.equal(model.snapshot({ cwd: a }).rows[0]!.meta.name, "committed-during-verification");
    assert.equal(bFrames, 0);
    assert.equal(model.snapshot({ ...scope, cursor: first.nextCursor }).rows.length, 1);
    write("sa_a", a, "staged-move");
    reader.revision = () => { write("sa_a", b, "moved-into-B-during-verification"); reader.revision = revision; return revision(); };
    await (model as any).scan([join(root, "runs/sa_a/meta.json")]);
    assert.equal(model.snapshot(scope).status, "degraded", "concurrent destination membership affects B");
    assert.ok(bFrames > 0);
    await model.reconcile();
    model.invalidate("Source root unavailable");
    assert.equal(model.snapshot(scope).status, "degraded", "unknown root failures still affect B");
    assert.ok(bFrames > 0);
  } finally { await model.close(); rmSync(root, { recursive: true, force: true }); }
});

test("verification retries a changed archive when only the live run was hinted", async () => {
  const root = mkdtempSync(join(tmpdir(), "scope-archive-race-"));
  const durableDir = join(root, "durable");
  const id = "sa_race";
  const meta = { id, cwd: root, sessionId: id, status: "completed", startedAt: 1,
    recipe: { version: 1, sessionId: id, cwd: root, sessionDir: join(durableDir, "sessions") } };
  const runDir = join(root, "runs", id);
  const archives = join(durableDir, "attempts");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(archives, { recursive: true });
  const live = join(runDir, "meta.json"), archive = join(archives, id + ".json");
  writeFileSync(live, JSON.stringify(meta));
  writeFileSync(archive, JSON.stringify({ version: 1, meta }));
  const model = manualModel(root, "archive-race");
  try {
    await model.reconcile();
    writeFileSync(live, JSON.stringify({ ...meta, name: "updated" }));
    appendFileSync(archive, "\n");
    await (model as any).scan([live]);
    assert.match(model.observation().reason!, /Source changed during observation/);
    await model.reconcile(false);
    assert.equal(model.snapshot({ id }).status, "ready");
    assert.equal(model.snapshot({ id }).rows[0]!.meta.name, "updated");
  } finally { await model.close(); rmSync(root, { recursive: true, force: true }); }
});

test("verification retries a removed run when only its updated archive was hinted", async () => {
  const root = mkdtempSync(join(tmpdir(), "removed-run-"));
  const durableDir = join(root, "durable");
  const id = "sa_removed", live = join(root, "runs", id, "meta.json");
  const archive = join(durableDir, "attempts", id + ".json");
  const archived = { id, cwd: root, sessionId: id, status: "completed", startedAt: 1,
    recipe: { version: 1, sessionId: id, cwd: root, sessionDir: join(durableDir, "sessions") } };
  mkdirSync(join(root, "runs", id), { recursive: true });
  mkdirSync(join(durableDir, "attempts"), { recursive: true });
  writeFileSync(live, JSON.stringify({ ...archived, name: "original" }));
  writeFileSync(archive, JSON.stringify({ version: 1, meta: archived }));
  const model = new WorkReadModel(root, "removed-run", { baseDir: root, durableDir, intervalMs: 60000 });
  try {
    await model.reconcile();
    for (const watcher of (model as any).watchers.values()) watcher.close();
    for (const entry of (model as any).rootParents.values()) entry.watcher.close();
    writeFileSync(archive, JSON.stringify({ version: 1, meta: { ...archived, name: "archived" } }));
    rmSync(live);
    await (model as any).scan([archive]);
    assert.equal(model.snapshot({ id }).rows[0]!.meta.name, "original");
    await model.reconcile(false);
    assert.equal(model.snapshot({ id }).status, "ready");
    assert.equal(model.snapshot({ id }).rows[0]!.meta.name, "archived");
  } finally { await model.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a held partial A write degrades A but sends no unrelated B frames", async () => {
  const root = mkdtempSync(join(tmpdir(), "scope-malformed-"));
  const put = (id: string, cwd: string) => {
    mkdirSync(join(root, "runs", id), { recursive: true });
    writeFileSync(join(root, "runs", id, "meta.json"), JSON.stringify({ id, cwd, status: "completed", startedAt: 1 }));
  };
  const a = join(root, "a"), b = join(root, "b");
  put("sa_a", a); put("sa_b1", b); put("sa_b2", b);
  const model = new WorkReadModel(root, "partial-json", { baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000 });
  let held: number | undefined;
  try {
    await model.reconcile();
    for (const watcher of (model as any).watchers.values()) watcher.close();
    for (const entry of (model as any).rootParents.values()) entry.watcher.close();
    const scope = { cwd: b, limit: 1 }, first = model.snapshot(scope);
    let frames = 0;
    model.onChange(() => frames++, scope);
    const path = join(root, "runs/sa_a/meta.json");
    held = openSync(path, "w"); writeSync(held, '{"id":');
    await (model as any).scan([path]);
    assert.equal(model.observation().status, "degraded");
    assert.equal(model.snapshot({ cwd: a }).status, "degraded");
    assert.match(model.snapshot({ cwd: a }).reason!, /SyntaxError/);
    assert.equal(model.snapshot({ cwd: a }).rows[0]!.meta.id, "sa_a");
    assert.equal(frames, 0, "unrelated content sends no scoped frames");
    assert.equal(model.snapshot(scope).status, "ready");
    assert.equal(model.snapshot({ ...scope, cursor: first.nextCursor }).rows.length, 1);
    writeFileSync(join(root, "settings.json"), "{");
    await (model as any).scan([path]);
    assert.equal(model.snapshot(scope).status, "degraded", "a global health source failure cannot be hidden by attributed A");
    rmSync(join(root, "settings.json"));
    writeSync(held, JSON.stringify({ id: "sa_a", cwd: b, status: "completed", startedAt: 1 }), 0, "utf8");
    closeSync(held); held = undefined;
    await model.reconcile();
    assert.equal(model.snapshot({ cwd: b }).totalMatching, 3, "a valid move affects its destination");
    assert.ok(frames > 0);
    assert.throws(() => model.snapshot({ ...scope, cursor: first.nextCursor }), /resync_required/);
    writeFileSync(join(root, "runs/sa_b1/meta.json"), "{");
    await (model as any).scan([join(root, "runs/sa_b1/meta.json")]);
    assert.equal(model.snapshot(scope).status, "degraded", "B's own parse failure remains visible");
    model.invalidate("Unknown source root failure");
    assert.equal(model.snapshot({ cwd: a }).status, "degraded");
  } finally { if (held !== undefined) closeSync(held); await model.close(); rmSync(root, { recursive: true, force: true }); }
});

test("an unrelated unverified assignment cannot be hidden by an attributed partial source", async () => {
  const root = mkdtempSync(join(tmpdir(), "scope-global-assignment-"));
  const a = join(root, "a"), b = join(root, "b"), c = join(root, "c");
  const put = (id: string, cwd: string, extra = {}) => {
    mkdirSync(join(root, "runs", id), { recursive: true });
    writeFileSync(join(root, "runs", id, "meta.json"), JSON.stringify({ id, cwd, status: "completed", startedAt: 1, ...extra }));
  };
  put("sa_a", a); put("sa_b", b); put("sa_c", c);
  const model = new WorkReadModel(root, "global-assignment", { baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000 });
  let held: number | undefined;
  try {
    await model.reconcile();
    for (const watcher of (model as any).watchers.values()) watcher.close();
    for (const entry of (model as any).rootParents.values()) entry.watcher.close();
    const path = join(root, "runs/sa_a/meta.json");
    held = openSync(path, "w"); writeSync(held, '{"id":');
    await (model as any).scan([path]);
    assert.equal(model.snapshot({ cwd: b }).status, "ready");
    put("sa_c", c, { operations: { conversationId: "missing-coordinator-worker", workspace: c } });
    await (model as any).scan([path, join(root, "runs/sa_c/meta.json")]);
    assert.equal(model.snapshot({ id: "sa_c" }).rows[0]!.assignment.verified, false);
    assert.equal(model.snapshot({ cwd: b }).status, "degraded", "unverified assignment coverage remains global even while A has an attributed parse failure");
  } finally {
    if (held !== undefined) closeSync(held);
    await model.close(); rmSync(root, { recursive: true, force: true });
  }
});

test("ten scoped observers see one committed update and separate partial-write recovery epochs", async t => {
  const root = mkdtempSync(join(tmpdir(), "scope-commit-"));
  const directory = join(root, "runs/sa_committed"), path = join(directory, "meta.json");
  const meta = { id: "sa_committed", cwd: root, status: "completed", startedAt: 1, name: "verified" };
  mkdirSync(directory, { recursive: true });
  writeFileSync(path, JSON.stringify(meta));
  const model = new WorkReadModel(root, "commit-epochs", { baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000 });
  const dispose: Array<() => void> = [];
  let held: number | undefined;
  try {
    await model.reconcile();
    // Control observation boundaries without a native process/socket replay.
    for (const watcher of (model as any).watchers.values()) watcher.close();
    for (const entry of (model as any).rootParents.values()) entry.watcher.close();
    const scope = { cwd: root, limit: 1 };
    const observations = Array.from({ length: 10 }, () => [] as ReturnType<WorkReadModel["snapshot"]>[]);
    for (const frames of observations) dispose.push(model.onChange(() => frames.push(model.snapshot(scope)), scope));
    const scan = () => (model as any).scan([path]);
    const assertEpoch = (index: number, status: string, name: string) => {
      for (const frames of observations) {
        assert.equal(frames.length, index + 1, "one notification per observer per source identity");
        assert.equal(frames[index]!.status, status);
        assert.equal(frames[index]!.rows[0]!.meta.name, name);
        assert.equal(frames[index]!.scopeRevision, observations[0]![index]!.scopeRevision);
      }
    };
    const staged = `${path}.sharing.tmp`;
    writeFileSync(staged, JSON.stringify({ ...meta, name: "committed" }));
    await scan();
    assert.ok(observations.every(frames => frames.length === 0), "staging does not change the visible source");
    renameSync(staged, path);
    await scan();
    assertEpoch(0, "ready", "committed");
    await scan();
    assertEpoch(0, "ready", "committed");
    const verified = observations[0]![0]!.rows[0]!;
    held = openSync(path, "w"); writeSync(held, '{"id":');
    await scan();
    assertEpoch(1, "degraded", "committed");
    for (const frames of observations) {
      assert.match(frames[1]!.reason!, /SyntaxError/);
      assert.deepEqual(frames[1]!.rows[0]!.meta, verified.meta);
      assert.equal(frames[1]!.rows[0]!.sourceRevision, verified.sourceRevision);
    }
    await scan();
    assertEpoch(1, "degraded", "committed");
    writeSync(held, JSON.stringify({ ...meta, name: "recovered" }), 0, "utf8");
    closeSync(held); held = undefined;
    await scan();
    assertEpoch(2, "ready", "recovered");
    assert.equal(new Set(observations[0]!.map(frame => frame.scopeRevision)).size, 3);
    t.diagnostic(JSON.stringify({ observers: observations.length, epochs: observations[0]!.map(frame => ({
      status: frame.status, reason: frame.reason, scopeRevision: frame.scopeRevision, name: frame.rows[0]!.meta.name,
    })) }));
  } finally {
    if (held !== undefined) closeSync(held);
    dispose.forEach(stop => stop());
    await model.close(); rmSync(root, { recursive: true, force: true });
  }
});

test("A health deadlines advance without invalidating B subscription or cursor", async t => {
  const root = mkdtempSync(join(tmpdir(), "scope-deadlines-"));
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const a = join(root, "a"), b = join(root, "b");
  writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: { subagents: { healthQuietMs: 1000, healthStaleMs: 5000 } } }));
  for (const [id, cwd, status] of [["sa_a", a, "running"], ["sa_b1", b, "completed"], ["sa_b2", b, "completed"]]) {
    const dir = join(root, "runs", id!); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, cwd, status, pid: process.pid, spawnPid: process.pid, startedAt: 1000 }));
    writeFileSync(join(dir, "output.log"), "{}\n");
  }
  const model = new WorkReadModel(root, "deadline-scopes", { baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000 });
  try {
    await model.reconcile();
    const scope = { cwd: b, limit: 1 }, page = model.snapshot(scope), before = model.metrics;
    let changes = 0;
    model.onChange(() => changes++, scope);
    assert.equal(model.snapshot({ cwd: a }).nextDeadline, 2000);
    for (const [time, expected] of [[2000, 6000], [6000, null]] as const) {
      now = time; await model.reconcile();
      assert.equal(model.snapshot({ cwd: a }).nextDeadline, expected);
      assert.equal(changes, 0);
      assert.equal(model.snapshot(scope).scopeRevision, page.scopeRevision);
      assert.equal(model.snapshot({ ...scope, cursor: page.nextCursor }).rows.length, 1);
    }
    assert.equal(model.metrics.logProjections, before.logProjections);
    assert.equal(model.metrics.assignmentProjections, before.assignmentProjections);
    assert.equal(model.metrics.healthRecomputations - before.healthRecomputations, 2);
  } finally { await model.close(); t.mock.restoreAll(); rmSync(root, { recursive: true, force: true }); }
});

test("content revisions route old and new scopes while unrelated cursors survive", async () => {
  const root = mkdtempSync(join(tmpdir(), "scope-revisions-"));
  const a = join(root, "a"), b = join(root, "b"), c = join(root, "c");
  const write = (id: string, cwd: string, name = id, status = "completed") => {
    mkdirSync(join(root, "runs", id), { recursive: true });
    writeFileSync(join(root, "runs", id, "meta.json"), JSON.stringify({ id, cwd, name, status,
      callbackOrigin: { cwd, sessionId: "parent" }, startedAt: 1 }));
  };
  write("sa_a", a); write("sa_b1", b); write("sa_b2", b); write("sa_c", c);
  const model = new WorkReadModel(root, "scope-revisions", { baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000 });
  const changes = { a: 0, b: 0, c: 0 };
  try {
    await model.reconcile();
    for (const [key, cwd] of Object.entries({ a, b, c })) model.onChange(() => changes[key as keyof typeof changes]++, { cwd });
    const scope = { cwd: b, limit: 1 }, first = model.snapshot(scope);
    const unchanged = () => {
      assert.equal(changes.b, 0);
      assert.equal(model.snapshot(scope).scopeRevision, first.scopeRevision);
      assert.equal(model.snapshot({ ...scope, cursor: first.nextCursor }).rows.length, 1);
    };
    appendFileSync(join(root, "runs/sa_a/output.log"), JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "progress" }] } }) + "\n");
    await model.reconcile(); unchanged();
    write("sa_a", c, "moved"); await model.reconcile(); unchanged();
    assert.ok(changes.a > 0); assert.ok(changes.c > 0);
    write("sa_a", c, "terminal", "failed"); await model.reconcile(); unchanged();
    rmSync(join(root, "runs/sa_a"), { recursive: true }); await model.reconcile(); unchanged();
    assert.throws(() => model.snapshot({ ...scope, sessionId: "other", cursor: first.nextCursor }), /resync_required/);
    write("sa_b1", b, "changed"); await model.reconcile();
    assert.ok(changes.b > 0);
    assert.throws(() => model.snapshot({ ...scope, cursor: first.nextCursor }), /resync_required/);
    const fresh = model.snapshot(scope);
    assert.equal(model.snapshot({ ...scope, cursor: fresh.nextCursor }).rows.length, 1);
    const entries = (model as any).scopes as Map<string, { used: number }>;
    for (const entry of entries.values()) entry.used = Date.now() - 300000;
    assert.throws(() => model.snapshot({ ...scope, cursor: fresh.nextCursor }), /retention expired/);
    assert.equal(model.snapshot(scope).rows.length, 1, "an expired page can restart from a fresh bounded page");
  } finally { await model.close(); rmSync(root, { recursive: true, force: true }); }
});

test("activity stays within workspace, origin session and exact run scopes", async () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-scopes-"));
  const workspace = join(root, "project");
  const runs = join(root, "runs");
  const records = [
    { id: "sa_own", cwd: workspace, sessionId: "parent", status: "running" },
    { id: "sa_child", cwd: join(workspace, "nested"), sessionId: "parent", status: "running" },
    { id: "sa_other_session", cwd: workspace, sessionId: "other", status: "running" },
    { id: "sa_other_workspace", cwd: workspace + "-other", sessionId: "parent", status: "running" },
    { id: "sa_done", cwd: workspace, sessionId: "parent", status: "completed" },
  ];
  for (const record of records) {
    mkdirSync(join(runs, record.id), { recursive: true });
    writeFileSync(join(runs, record.id, "meta.json"), JSON.stringify({ ...record,
      sessionId: `worker-${record.id}`, callbackOrigin: { cwd: record.cwd, sessionId: record.sessionId },
      pid: process.pid, spawnPid: process.pid, startedAt: 1 }));
  }
  const model = new WorkReadModel(root, "scope-instance", { baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000 });
  try {
    await model.reconcile();
    assert.equal(model.snapshot().activity.active, 4);
    assert.equal(model.snapshot({ cwd: workspace, limit: 1 }).activity.active, 3);
    assert.equal(model.snapshot({ cwd: workspace, sessionId: "parent" }).activity.active, 1);
    const history = model.snapshot({ cwd: workspace, sessionId: "parent", active: false });
    assert.equal(history.rows.length, 1);
    assert.equal(history.activity.active, 1, "history filters cannot hide the scope's live activity");
    assert.equal(model.snapshot({ cwd: workspace, sessionId: "missing" }).activity.active, 0);
    assert.equal(model.snapshot({ id: "sa_own" }).activity.active, 1);
    assert.equal(model.snapshot({ id: "sa_done" }).activity.active, 0);
  } finally { await model.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a failing detail subscriber requests resync without failing shared publication", () => {
  const callbacks = new Set<() => void>();
  let failDetail = false;
  const model = {
    instanceId: "subscription-instance",
    snapshot(scope: { detail?: boolean }) {
      if (failDetail && scope.detail) throw new Error("state-degraded: log changed during observation");
      return { instanceId: "subscription-instance", seq: 1, rows: [] };
    },
    onChange(callback: () => void) { callbacks.add(callback); return () => { callbacks.delete(callback); }; },
  } as unknown as WorkReadModel;
  const socket = () => {
    const stream = Object.assign(new EventEmitter(), { destroyed: false, writableLength: 0,
      writes: [] as string[], write(line: string) { this.writes.push(line); return true; } });
    return stream;
  };
  const detailSocket = socket(), listSocket = socket();
  const detail = new WorkQueries(model, detailSocket as unknown as Socket);
  const list = new WorkQueries(model, listSocket as unknown as Socket);
  try {
    detail.handle({ type: "runtime_subscribe", scope: { id: "sa_detail", detail: true } });
    list.handle({ type: "runtime_subscribe", scope: {} });
    failDetail = true;
    assert.doesNotThrow(() => { for (const callback of callbacks) callback(); });
    assert.equal(callbacks.size, 1, "only the failed subscription is detached");
    const failure = JSON.parse(detailSocket.writes[0]!).event;
    assert.equal(failure.type, "resync_required");
    assert.match(failure.reason, /log changed/);
    assert.equal(JSON.parse(listSocket.writes[0]!).event.type, "runtime_snapshot");
    failDetail = false;
    detail.handle({ type: "runtime_subscribe", scope: { id: "sa_detail", detail: true } });
    assert.equal(callbacks.size, 2, "the detail reader can subscribe again after resync");
  } finally { detail.close(); list.close(); }
});

test("a detail read between a log append and indexing recovers on the same subscription", async t => {
  const root = mkdtempSync(join(tmpdir(), "scope-live-detail-"));
  const id = "sa_detail", dir = join(root, "runs", id), log = join(dir, "output.log");
  const event = (text: string) => JSON.stringify({ type: "message_update", message: { role: "assistant", content: text } }) + "\n";
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, cwd: root, startedAt: 1, status: "running", pid: process.pid }));
  writeFileSync(log, event("first"));
  const model = manualModel(root, "live-detail");
  const events: any[] = [];
  const socket = Object.assign(new EventEmitter(), { write(line: string) { events.push(JSON.parse(line).event); return true; } });
  const queries = new WorkQueries(model, socket as unknown as Socket);
  const scope = { id, detail: true };
  try {
    await model.reconcile();
    let unrelatedUpdates = 0;
    for (let i = 0; i < 16; i++) model.onChange(() => unrelatedUpdates++, { cwd: root, sessionId: `unrelated-${i}` });
    const before = model.metrics.logProjections;
    appendFileSync(log, event("second"));
    const pending = queries.handle({ type: "runtime_subscribe", scope }) as WorkSnapshot;
    assert.equal(pending.status, "rebuilding");
    assert.deepEqual(pending.rows, []);
    assert.equal(model.snapshot({ id }).status, "ready");
    await model.reconcile();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "runtime_snapshot");
    assert.equal(events[0].snapshot.rows[0].detail.transcript.entries[0].content[0].text, "second");
    assert.equal(unrelatedUpdates, 0);
    assert.equal(model.metrics.logProjections - before, 1);

    const oversized = { type: "message_end", message: { role: "assistant", content: "x".repeat(1600 * 1024) } };
    writeFileSync(log, JSON.stringify(oversized) + "\n");
    model.fileHint(dir, "output.log");
    await model.reconcile();
    await t.waitFor(() => assert.equal(events.at(-1)?.snapshot?.status, "degraded"));
    const rejected = events.at(-1).snapshot;
    assert.equal(rejected.status, "degraded");
    assert.match(rejected.reason, /detail exceeds/);
    assert.equal(rejected.rows[0].meta.id, id);
    assert.equal(rejected.rows[0].detail, undefined);
    writeFileSync(log, event("fits again"));
    model.fileHint(dir, "output.log");
    await model.reconcile();
    await t.waitFor(() => assert.equal(events.at(-1)?.snapshot?.rows[0]?.detail?.transcript.entries[0].content[0].text, "fits again"));
  } finally { queries.close(); await model.close(); rmSync(root, { recursive: true, force: true }); }
});

for (const count of [1, 16]) test(`a transcript replacement refreshes only the matching detail with ${count} unrelated subscribers`, async t => {
  const root = mkdtempSync(join(tmpdir(), "scope-replaced-log-"));
  const id = "sa_detail", dir = join(root, "runs", id), log = join(dir, "output.log");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, cwd: root, status: "completed", startedAt: 1 }));
  const write = (text: string) => {
    writeFileSync(log + ".new", JSON.stringify({ type: "message_update", message: { role: "assistant", content: text } }) + "\n");
    utimesSync(log + ".new", 1000, 1000);
    renameSync(log + ".new", log);
  };
  write("first");
  const model = new WorkReadModel(root, "replaced-log", { baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000 });
  const scope = { id, detail: true };
  try {
    await model.reconcile();
    const first = model.snapshot(scope);
    assert.equal(first.rows[0]?.detail?.transcript.entries[0].content[0].text, "first");
    const list = model.snapshot({});
    let unrelated = 0, updates = 0;
    for (let i = 0; i < count; i++) {
      model.onChange(() => unrelated++, i % 2 ? { id: "other-" + i, detail: true } : { cwd: root, sessionId: "other-" + i });
    }
    const unsubscribe = model.onChange(() => updates++, scope);
    const revision = t.mock.method(model, "contentRevision");
    const scans = t.mock.method(model["scopes"], Symbol.iterator);
    write("other");
    await model.reconcile();
    t.diagnostic(JSON.stringify({ count, checks: revision.mock.callCount(), sweeps: scans.mock.callCount(), updates, unrelated }));
    assert.equal(updates, 1);
    assert.equal(unrelated, 0);
    assert.equal(revision.mock.callCount(), 1);
    assert.equal(scans.mock.callCount(), 0);
    assert.equal(model.snapshot({}).scopeRevision, list.scopeRevision);
    const next = model.snapshot(scope);
    assert.notEqual(next.scopeRevision, first.scopeRevision, "the worker must invalidate its encoded snapshot too");
    assert.equal(next.rows[0]?.detail?.transcript.entries[0].content[0].text, "other");
    unsubscribe();
    write("third");
    await model.reconcile();
    assert.equal(revision.mock.callCount(), 1);
    assert.equal(updates, 1);
  } finally { await model.close(); rmSync(root, { recursive: true, force: true }); }
});
