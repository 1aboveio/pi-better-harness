import test from "node:test";
import assert from "node:assert/strict";
import { HostSourceWatches, watchSource } from "../src/runtime/source-watch.ts";
import { EventEmitter } from "node:events";
import { WorkReadModel } from "../src/runtime/read-model.ts";
import { mkdtempSync, mkdirSync, readdirSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the first real write after an empty inventory publishes without registration warmup", { timeout: 10000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "source-first-write-")); mkdirSync(join(root, "runs"));
  const model = new WorkReadModel(root, "first-write", { baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000 });
  let timer: ReturnType<typeof setTimeout> | undefined, off: (() => void) | undefined;
  try {
    await model.reconcile();
    assert.equal(model.snapshot({}).status, "ready"); assert.equal(model.snapshot({}).rows.length, 0);
    const published = new Promise<void>((resolve, reject) => {
      off = model.onChange(() => { if (model.snapshot({}).rows[0]?.meta.name === "before-root") resolve(); });
      timer = setTimeout(() => reject(new Error("first write missed its publication deadline")), 1000);
    });
    const directory = join(root, "runs", "sa_metadata_gap"); mkdirSync(directory);
    writeFileSync(join(directory, "meta.json"), JSON.stringify({ id: "sa_metadata_gap", cwd: root, status: "completed", startedAt: 1, name: "before-root" }));
    await published;
    assert.equal(model.metrics.metadataReads, 1);
    assert.equal(model.metrics.sourceWork.repair.paths, 0);
  } finally { clearTimeout(timer); off?.(); await model.close(); rmSync(root, { recursive: true, force: true }); }
});

test("unsubscribe revokes callbacks immediately but retiring streams retain their capacity", async () => {
  let callback!: (name?: string) => void, release!: () => void;
  const host = new HostSourceWatches((_path, changed) => { callback = changed; return () => new Promise<void>(resolve => { release = resolve; }); }, 1);
  const messages: any[] = [], send = (message: any) => messages.push(message);
  host.handle(0, { type: "source-watch-subscribe", id: 1, path: "/source" }, send);
  callback("a"); callback("b"); callback("c");
  assert.equal(messages.filter(value => value.type === "source-watch-event").length, 1);
  host.handle(0, { type: "source-watch-consumed", id: 1 }, send);
  assert.deepEqual(messages.at(-1).names, ["b", "c"], "coalescing retains precise source names");
  host.handle(0, { type: "source-watch-unsubscribe", id: 1 }, send);
  const count = messages.length; callback("after-revoke");
  assert.equal(messages.length, count);
  assert.deepEqual(host.metrics(), { allocated: 1, retiring: 1, stopFailures: 0 });
  host.handle(1, { type: "source-watch-subscribe", id: 1, path: "/replacement" }, send);
  assert.match(messages.at(-1).error, /capacity/);
  await Promise.resolve(); release(); await host.close();
  assert.equal(host.metrics().allocated, 0);
});

test("process exit immediately revokes callbacks and defers native stops as one batch", async () => {
  const callbacks: Array<() => void> = [];
  const stops: number[] = [];
  const host = new HostSourceWatches((_path, changed) => {
    const id = callbacks.push(changed);
    return async () => { stops.push(id); };
  });
  const messages: unknown[] = [];
  for (const id of [1, 2]) {
    host.handle(0, { type: "source-watch-subscribe", id, path: "/source" }, message => messages.push(message));
  }
  const pending: Array<() => void> = [];
  host.deferStopsForExit(stop => pending.push(stop));
  const before = messages.length;
  for (const change of callbacks) change();
  assert.equal(messages.length, before);
  await host.revoke(0);
  await host.close();
  assert.deepEqual(stops, []);
  assert.equal(pending.length, 1);
  pending[0]!();
  await host.close();
  assert.deepEqual(stops, [1, 2]);
  assert.equal(host.metrics().allocated, 0);
});

test("failed native stop remains counted and stale generations cannot allocate or deliver", async () => {
  let callback!: (name?: string) => void;
  const host = new HostSourceWatches((_path, changed) => { callback = changed; return async () => { throw new Error("stop refused"); }; }, 1);
  const messages: any[] = [], send = (message: any) => messages.push(message);
  host.handle(2, { type: "source-watch-subscribe", id: 1, path: "/source" }, send);
  await assert.rejects(host.revoke(2), /stop refused/);
  callback("late");
  host.handle(2, { type: "source-watch-subscribe", id: 2, path: "/late" }, send);
  assert.equal(messages.length, 1);
  assert.deepEqual(host.metrics(), { allocated: 1, retiring: 1, stopFailures: 1 });
});

test("watch event overflow is bounded and forwards a scoped repair hint", async () => {
  let callback!: (name?: string) => void;
  const host = new HostSourceWatches((_path, changed) => { callback = changed; return async () => {}; });
  const messages: any[] = [], send = (message: any) => messages.push(message);
  host.handle(0, { type: "source-watch-subscribe", id: 1, path: "/source" }, send);
  callback("first");
  for (let i = 0; i < 1000; i++) callback(String(i));
  assert.equal(messages.filter(message => message.type === "source-watch-event").length, 1);
  host.handle(0, { type: "source-watch-consumed", id: 1 }, send);
  assert.equal(messages.at(-1).names.length, 129);
  assert.equal(messages.at(-1).names.at(-1), undefined);
  await host.close();
});

test("backend registration failure returns an error without consuming capacity", () => {
  const host = new HostSourceWatches(() => { throw new Error("registration refused"); });
  const messages: any[] = [];
  host.handle(0, { type: "source-watch-subscribe", id: 1, path: "/source" }, value => messages.push(value));
  assert.match(messages[0].error, /registration refused/);
  assert.equal(host.metrics().allocated, 0);
});

test("Darwin discovers a delayed first commit and rebinds replacements with directory events withheld", {
  skip: process.platform !== "darwin", timeout: 10000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "source-delayed-"));
  const runs = join(root, "runs"), id = "sa_delayed", directory = join(runs, id), path = join(directory, "meta.json");
  mkdirSync(runs);
  const model = new WorkReadModel(root, "delayed", { baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000,
    watch: (path, listener, mode) => mode === "file" ? watchSource(path, listener, mode)
      : Object.assign(new EventEmitter(), { ready: Promise.resolve(), close() {} }) });
  const wait = async (seen: () => boolean) => {
    const deadline = performance.now() + 1000;
    while (!seen()) {
      assert.ok(performance.now() < deadline, "missing discovery or publication");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  try {
    await model.reconcile();
    let last: string | undefined;
    model.onChange(() => { last = model.snapshot({}).rows[0]?.meta.name; });
    mkdirSync(directory);
    await wait(() => model.metrics.sourceWork.entity.batches === 1);
    for (const name of ["first", "second", "third"]) {
      writeFileSync(path + ".tmp", JSON.stringify({ id, cwd: root, status: "completed", startedAt: 1, name }));
      renameSync(path + ".tmp", path);
      await wait(() => last === name);
    }
    assert.equal(model.metrics.metadataReads, 3);
    assert.equal(model.metrics.sourceWork.repair.paths, 0);
    assert.equal(model.metrics.completedMetadataWatchers, 1);
  } finally { await model.close(); rmSync(root, { recursive: true, force: true }); }
  assert.equal(model.metrics.completedMetadataWatchers, 0);
});

test("Darwin raw run watches leave file descriptors available for Background admission", { skip: process.platform !== "darwin" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "source-fd-budget-"));
  const baseline = readdirSync("/dev/fd").length;
  const runs = join(root, "runs");
  for (let i = 0; i < 48; i++) {
    const id = "sa_fd_" + i;
    mkdirSync(join(runs, id), { recursive: true });
    writeFileSync(join(runs, id, "meta.json"), JSON.stringify({ id, cwd: root, status: "completed", startedAt: i + 1 }));
  }
  const model = new WorkReadModel(root, "fd-budget", { baseDir: root, durableDir: join(root, "durable"), intervalMs: 60000 });
  try {
    await model.reconcile();
    assert.ok(model.metrics.sourceWatchers >= 48, "all run directories subscribed");
    assert.equal(model.metrics.completedMetadataWatchers, 16);
    assert.equal(model.metrics.activeMetadataWatchers, 0);
    const growth = readdirSync("/dev/fd").length - baseline;
    assert.ok(growth < 120, `48 run subscriptions consumed ${growth} file descriptors`);
    const id = "sa_fd_47";
    const update = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error("missed nested metadata change")); }, 5000);
      const off = model.onChange(() => {
        if (model.snapshot({ id }).rows[0]?.meta.name === "updated") { clearTimeout(timer); off(); resolve(); }
      });
    });
    writeFileSync(join(runs, id, "meta.json"), JSON.stringify({ id, cwd: root, status: "completed", startedAt: 48, name: "updated" }));
    await update;
  } finally { await model.close(); rmSync(root, { recursive: true, force: true }); }
});
