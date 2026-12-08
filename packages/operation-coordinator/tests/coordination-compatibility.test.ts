import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openStore, OPERATION_REVISIONS } from "../index.ts";
import { parentOwner, registerOperation } from "./support.ts";

const fixture = fileURLToPath(new URL("./fixtures/coordination-consumer.mjs", import.meta.url));
const legacy = process.env.PBH_TEST_BASE_COORDINATOR ?? "fixture";
const deadline = { timeout: 30_000 };

function scratch(t: TestContext) {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "coordination-compatibility-"));
    const cleanup: Array<() => void | Promise<void>> = [];
    t.after(async () => {
        try { await Promise.all(cleanup.map(dispose => Promise.resolve().then(dispose))); }
        finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
    });
    return { path: join(dir, "operations.sqlite"), cleanup };
}

function consumer(cleanup: Array<() => void | Promise<void>>) {
    const child = fork(fixture, [], {
        execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"],
        env: Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "TMPDIR", "TEMP", "TMP"].map(name => [name, process.env[name]])),
    });
    const exited = once(child, "exit");
    cleanup.push(async () => { child.kill("SIGKILL"); await exited; });
    return {
        pid: child.pid,
        async terminate() { child.kill("SIGKILL"); await exited; },
        async request(action: string, args: Record<string, unknown> = {}) {
            const response = once(child, "message", { signal: AbortSignal.timeout(10_000) });
            child.send({ action, ...args });
            return (await response)[0];
        },
        openBehindLock(args: Record<string, unknown>) {
            const ready = once(child, "message", { signal: AbortSignal.timeout(10_000) });
            const finished = ready.then(async ([message]) => {
                assert.deepEqual(message, { attempting: true });
                return (await once(child, "message", { signal: AbortSignal.timeout(10_000) }))[0];
            });
            child.send({ action: "open", ...args, announceAttempt: true });
            return { ready, finished };
        },
    };
}

test("already-open and restarted legacy writers preserve operation revisions through concurrent expansion", deadline, async t => {
    const { path, cleanup } = scratch(t);
    const old = consumer(cleanup);
    assert.equal((await old.request("open", { path, legacy })).ok, true);
    assert.equal((await old.request("register", { id: "before-expansion" })).ok, true);
    const first = consumer(cleanup);
    const second = consumer(cleanup);
    const blocker = new DatabaseSync(path);
    blocker.exec("BEGIN IMMEDIATE");
    const openers = [first.openBehindLock({ path, protocol: 1 }), second.openBehindLock({ path, protocol: 2 })];
    try { await Promise.all(openers.map(opener => opener.ready)); }
    finally { blocker.close(); }
    const results = await Promise.all(openers.map(opener => opener.finished));
    assert.ok(results.every(result => result.ok), JSON.stringify(results));
    assert.deepEqual(results.map(result => result.result.protocol), [1, 2]);
    assert.notEqual(first.pid, second.pid);
    assert.notEqual(old.pid, process.pid);

    const store = openStore({ path, coordination: { requires: { capabilities: [OPERATION_REVISIONS] } } });
    cleanup.push(() => store.close());
    assert.equal(store.getOperationRevision("before-expansion")?.revision, 0);
    assert.equal((await second.request("register", { id: "mixed" })).ok, true);
    assert.equal(store.getOperationRevision("mixed")?.revision, 1);
    assert.equal((await old.request("supervise", { id: "mixed" })).ok, true);
    assert.deepEqual((await old.request("read", { id: "mixed" })).result, { phase: "running", health: "unmonitored", terminalOutcome: null });
    const record = store.getOperationRevision("mixed")!;
    assert.equal(record.recordVersion, 1);
    assert.equal(record.revision, 2);
    store.recordTerminalOutcome({ operationId: "mixed", owner: record.operation.owner, eventId: "terminal-event", outcome: "succeeded", reason: "fixture completed" });
    assert.equal(store.getOperationRevision("mixed")?.revision, 3);
    assert.equal((await old.request("read", { id: "mixed" })).result.terminalOutcome, "succeeded");

    await old.request("close");
    assert.equal((await old.request("open", { path, legacy })).ok, true);
    assert.equal((await old.request("register", { id: "old-restarted" })).ok, true);
    assert.equal(store.getOperationRevision("old-restarted")?.revision, 1);
    await old.terminate();
    assert.throws(() => store.contractCoordination(), { code: "migration-deferred", message: /Legacy Direct, Daemon and worker absence/ });
});

test("unknown requirements, layout and record states refuse without overwriting data", deadline, t => {
    const { path, cleanup } = scratch(t);
    for (const requires of [{ protocol: 3 }, { operationRecordVersion: 2 }, { capabilities: ["wave-0-observation-v1"] }]) {
        assert.throws(() => openStore({ path, coordination: { requires } }), { code: "coordination-compatibility" });
    }
    assert.equal(existsSync(path), false);
    const store = openStore({ path });
    const db = new DatabaseSync(path);
    cleanup.push(() => { db.close(); store.close(); });
    registerOperation(store, { operationId: "guarded", owner: parentOwner });
    assert.throws(() => db.exec("UPDATE operations SET phase='future'"), /unknown layout or record state/);
    assert.equal(store.getOperationRevision("guarded")?.revision, 1);
    db.exec("UPDATE schema_meta SET value='99' WHERE key='coordination_layout'");
    assert.throws(() => openStore({ path }), { code: "coordination-compatibility" });
    assert.throws(() => store.recordSupervision({ operationId: "guarded", owner: parentOwner, health: "unmonitored", reason: "fixture supervisor stopped" }), /unknown layout/);
    db.exec("UPDATE schema_meta SET value='1' WHERE key='coordination_layout'");
    assert.equal(store.getOperationRevision("guarded")?.revision, 1);
    assert.equal(store.getOperation("guarded")?.health, "active");
});

test("enrolled contraction waits for independent owners and surviving workers and commits once", { ...deadline, skip: process.platform === "win32" }, async t => {
    const { path, cleanup } = scratch(t);
    const owner = consumer(cleanup);
    const worker = consumer(cleanup);
    const next = consumer(cleanup);
    const store = openStore({ path, coordination: { enrolled: { role: "owner", buildId: "generation-c" } } });
    cleanup.push(() => store.close());
    registerOperation(store, { operationId: "retained" });
    assert.equal(store.schemaVersion, 5);
    assert.equal((await owner.request("open", { path, protocol: 1, role: "owner", buildId: "generation-a" })).ok, true);
    assert.equal((await worker.request("open", { path, protocol: 1, role: "worker", buildId: "generation-b" })).ok, true);
    assert.equal((await next.request("open", { path, protocol: 2, role: "owner", buildId: "generation-d" })).ok, true);
    const old = consumer(cleanup);
    assert.match((await old.request("open", { path, legacy })).message, /version 5/);
    assert.throws(() => store.contractCoordination(), new RegExp(`incompatible (owner|worker) PID (${owner.pid}|${worker.pid})`, "i"));
    await owner.terminate();
    assert.throws(() => store.contractCoordination(), new RegExp(`worker PID ${worker.pid}`));
    assert.equal(store.schemaVersion, 5);
    await worker.terminate();
    const [other, local] = await Promise.all([next.request("contract"), Promise.resolve().then(() => store.contractCoordination())]);
    assert.equal(other.ok, true);
    assert.equal(Number(other.result) + Number(local), 1);
    assert.equal(store.schemaVersion, 6);
    assert.equal(store.getOperationRevision("retained")?.revision, 1);
    assert.equal((await next.request("register", { id: "after-contract" })).ok, true);
    assert.equal(store.getOperationRevision("after-contract")?.revision, 1);
    assert.match((await old.request("open", { path, legacy })).message, /version 6/);
    assert.match((await old.request("open", { path, protocol: 1, role: "worker", buildId: "generation-b" })).message, /minimum 2/);
});

test("enrollment refuses an existing legacy store or aliased SQLite path", { ...deadline, skip: process.platform === "win32" }, t => {
    const { path } = scratch(t);
    openStore({ path }).close();
    chmodSync(path, 0o600);
    const coordination = { enrolled: { role: "owner", buildId: "test-build" } } as const;
    assert.throws(() => openStore({ path, coordination }), /unenrolled legacy/);
    const alias = `${path}.alias`;
    symlinkSync(path, alias);
    assert.throws(() => openStore({ path: alias, coordination }), /private regular SQLite files/);
});
