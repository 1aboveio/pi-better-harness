import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ManagedSubagentHost } from "../managed-launch-host.ts";
import { baseDir, getRegistryIoMetrics, logPathFor, resetRegistryIoMetrics, writeMeta } from "../registry.ts";

test("managed health coalesces hints before I/O and retries blocked work without another hint", async t => {
    const root = baseDir();
    const instance = "health-test";
    let admitted = false;
    let attempts = 0;
    let releases = 0;
    const host = new ManagedSubagentHost(root, instance, undefined, undefined, undefined, undefined, 30000, () => {
        attempts++;
        if (admitted) return () => { releases++; };
    });
    t.after(() => host.close());
    const id = "sa_health_1";
    const meta = { id, status: "running", pid: process.pid, spawnPid: process.pid, cwd: process.cwd(),
        sessionId: id, startedAt: Date.now(), promptPreview: "work", logPath: logPathFor(id),
        management: { root, instance, epoch: host.epoch } };
    writeMeta(meta);
    writeMeta({ ...meta, id: "sa_foreign_2", management: { ...meta.management, epoch: host.epoch + 1 } });
    const batches = [];
    // Control only the OS event source. Late notifications from fixture setup
    // would otherwise count a second run in the single-run I/O budget.
    const watcher = new EventEmitter();
    watcher.close = () => watcher.removeAllListeners();
    const watch = t.mock.method(fs, "watch", (_path, _opts, listener) => watcher.on("change", listener));
    syncBuiltinESMExports();
    t.after(() => { watch.mock.restore(); syncBuiltinESMExports(); });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const close = host.observeHealth(ids => {
        batches.push([...ids]);
        if (batches.length === 1) throw new Error(`Timed out writing metadata for ${id}`);
    });
    t.after(close);
    const hint = () => watcher.emit("change", "change", `${id}/meta.json`);
    resetRegistryIoMetrics();
    hint();
    await nextTurn();
    assert.equal(attempts, 1);
    for (let i = 0; i < 32; i++) hint();
    await nextTurn();
    assert.equal(attempts, 1);
    assert.equal(getRegistryIoMetrics().metadataFileReads, 0);
    admitted = true;
    host.healthChanged("sa_foreign_2");
    t.mock.timers.tick(1000);
    await nextTurn();
    assert.deepEqual(batches, [[id]]);
    assert.equal(releases, 1);
    for (let i = 0; i < 32; i++) hint();
    await nextTurn();
    assert.equal(attempts, 2);
    t.mock.timers.tick(1000);
    await nextTurn();
    assert.deepEqual(batches, [[id], [id]]);
    assert.equal(releases, 2);
    for (const count of [1, 16, 32]) {
        resetRegistryIoMetrics();
        for (let i = 0; i < count; i++) hint();
        assert.equal(getRegistryIoMetrics().metadataFileReads, 0);
        await nextTurn();
        assert.equal(getRegistryIoMetrics().metadataFileReads, 1);
        assert.equal(batches.length, 2);
    }
    t.mock.timers.tick(15000);
    await nextTurn();
    assert.deepEqual(batches, [[id], [id], [id]], "unchanged active work still reaches its deadline");
    close();
    t.mock.timers.tick(15000);
    await nextTurn();
    assert.equal(batches.length, 3);
});
