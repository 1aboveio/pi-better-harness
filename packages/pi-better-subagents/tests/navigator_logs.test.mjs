import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "./isolate-registry.mjs";
import { logReadMetrics } from "../log-cursor.ts";
import { localNavigatorLogs } from "../navigator-logs.ts";

for (const unrelated of [1, 16]) test(`one log append with ${unrelated} unrelated Navigator sessions`, async t => {
    const dir = mkdtempSync(join(tmpdir(), "navigator-logs-"));
    const changes = [];
    const sessions = [];
    t.after(() => {
        for (const { logs } of sessions) logs.dispose();
        rmSync(dir, { recursive: true, force: true });
    });
    const turn = JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 7, output: 3 } } }) + "\n";
    for (let i = 0; i <= unrelated; i++) {
        const path = join(dir, `${i}.log`);
        writeFileSync(path, turn);
        const logs = localNavigatorLogs(() => changes.push(i));
        const paths = new Map([["worker", path]]);
        sessions.push({ logs, paths });
        logs.sync(paths);
    }
    await t.waitFor(() => {
        for (const { logs } of sessions) assert.match(logs.display("worker")?.spend ?? "", /^10 tok/);
    });
    changes.length = 0;
    const { reads, displayFolded } = logReadMetrics;
    for (let i = 0; i < 60; i++) for (const { logs, paths } of sessions) logs.sync(paths);
    const target = sessions[0];
    appendFileSync(target.paths.get("worker"), turn);
    await t.waitFor(() => assert.match(target.logs.display("worker")?.spend ?? "", /^20 tok/));
    assert.deepEqual(changes, [0]);
    assert.equal(logReadMetrics.displayFolded - displayFolded, 1);
    assert.equal(logReadMetrics.reads - reads, 1);
    target.logs.sync(new Map());
    assert.equal(target.logs.display("worker"), undefined);
});