import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openStore, SHARED_BACKGROUND_DATABASE, SHARED_BACKGROUND_DIRECTORY } from "../index.ts";
import { SHARED_OBSERVATION_SCOPE } from "../src/shared-observation.ts";

const supported = process.platform === "darwin" || process.platform === "linux";

function database(t: TestContext) {
    const agent = mkdtempSync(join(realpathSync(tmpdir()), "observation-store-"));
    const root = join(agent, SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    let now = 1_000;
    const stores: ReturnType<typeof openStore>[] = [];
    t.after(() => {
        for (const store of stores) store.close();
        rmSync(agent, { recursive: true, force: true });
    });
    const open = () => {
        const store = openStore({ path, now: () => now, sharedBackground: true, busyTimeoutMs: 0 });
        stores.push(store);
        return store;
    };
    return { agent, path, open, setTime: (at: number) => { now = at; } };
}

test("result scope handoff cannot disable the reserved observation lease", { skip: !supported }, t => {
    const db = database(t);
    const store = db.open();
    assert.throws(() => store.handoffResultScope({ scope: SHARED_OBSERVATION_SCOPE, expectedDiscovery: null, grants: [] }),
        { code: "validation" });
    const peer = db.open();
    assert.equal(peer.resultScopeManaged(SHARED_OBSERVATION_SCOPE), false);
    assert.equal(peer.sharedObservationLease().acquire("observer", () => true, ["background"])?.epoch, 1);
});

test("observation takeover fences stale renewals and rolls back an expired SQLite commit", { skip: !supported }, t => {
    const db = database(t);
    const first = db.open(), second = db.open();
    const a = first.sharedObservationLease(), b = second.sharedObservationLease();
    const authorized = () => true;
    const record = { operationId: "pending", taskId: "task-pending", launchToken: "launch-pending",
        owner: { kind: "parent-session" as const, sessionId: "owner", workspace: db.agent },
        observer: { kind: "local-supervisor", version: "1" }, supervision: { hostId: "original-owner" } };
    first.registerOperation(record);
    assert.equal(b.acquire("unverified", () => false), null);
    const original = a.acquire("first", authorized)!;
    assert.equal(original.epoch, 1);
    assert.equal(b.acquire("second", authorized), null);
    first.setUpgradeFence("foreground-upgrade");
    assert.throws(() => first.registerOperation({ ...record, operationId: "another", taskId: "task-another" }), /runtime-draining/);
    first.setUpgradeFence(null);
    db.setTime(original.expiresAt - 1);
    const renewed = a.renew(original, authorized)!;
    assert.equal(renewed.epoch, original.epoch);
    assert.ok(renewed.expiresAt > original.expiresAt);
    const finish = (store: typeof first, eventId: string) => {
        store.recordTerminalOutcome({ operationId: record.operationId, owner: record.owner,
            eventId, outcome: "succeeded", reason: "fixture finished" });
        return true as const;
    };
    assert.equal(a.commit(original, authorized, () => {
        finish(first, "expired-result");
        db.setTime(renewed.expiresAt);
        return true;
    }), false);
    assert.equal(second.getOperation(record.operationId)?.phase, "running");
    assert.equal(a.renew(original, authorized), null);
    const other = database(t).open().sharedObservationLease().acquire("other-root", authorized)!;
    assert.equal(other.epoch, 1);
    const successor = b.acquire("second", authorized)!;
    assert.equal(successor.epoch, original.epoch + 1);
    assert.equal(a.release(original), false);
    assert.equal(a.commit(original, authorized, () => finish(first, "stale-result")), false);
    assert.equal(b.commit(successor, () => false, () => finish(second, "unverified-result")), false);
    first.close();
    assert.equal(db.open().getOperation(record.operationId)?.phase, "running");
    assert.equal(b.commit(successor, authorized, () => finish(second, "recovered-result")), true);
    assert.equal(db.open().getOperation(record.operationId)?.phase, "terminal");
    assert.equal(b.release(successor), true);
    assert.equal(db.open().sharedObservationLease().acquire("third", authorized)?.epoch, successor.epoch + 1);
});

test("SQLite contention and ambiguous claims cannot grant observation authority", { skip: !supported }, t => {
    const db = database(t);
    const first = db.open(), second = db.open();
    const a = first.sharedObservationLease(), b = second.sharedObservationLease();
    const authorized = () => true;
    const blocker = new DatabaseSync(db.path);
    try {
        blocker.exec("BEGIN IMMEDIATE");
        assert.throws(() => a.acquire("first", authorized), { code: "store-busy" });
        assert.throws(() => b.acquire("second", authorized), { code: "store-busy" });
        blocker.exec("ROLLBACK");
        const holder = a.acquire("first", authorized)!;
        assert.equal(holder.epoch, 1);
        blocker.exec("BEGIN IMMEDIATE");
        assert.throws(() => a.commit(holder, authorized, () => assert.fail("busy commit ran")), { code: "store-busy" });
        blocker.exec("ROLLBACK");
        blocker.prepare("UPDATE discovery_claims SET token='unknown' WHERE scope=?").run(SHARED_OBSERVATION_SCOPE);
        db.setTime(holder.expiresAt);
        assert.throws(() => b.acquire("second", authorized), { code: "store-corruption" });
        assert.throws(() => a.commit(holder, authorized, () => assert.fail("ambiguous commit ran")), { code: "store-corruption" });
    } finally { blocker.close(); }
});

test("a verified source's turn survives reopen, excludes competing sources and expires when abandoned", { skip: !supported }, t => {
    const db = database(t);
    const store = db.open();
    const incumbent = store.sharedObservationLease();
    const candidateStore = db.open();
    const candidate = candidateStore.sharedObservationLease();
    const authorized = () => true;
    const active = incumbent.acquire("background", authorized, ["background"])!;

    assert.equal(candidate.acquire("subagents", () => false, ["subagents"]), null);
    assert.equal(incumbent.renew(active, authorized, ["background"])?.epoch, active.epoch);
    const blocker = new DatabaseSync(db.path);
    try {
        blocker.exec("BEGIN IMMEDIATE");
        assert.equal(candidate.acquire("covered-background", authorized, ["background"]), null);
        assert.throws(() => candidate.acquire("subagents", authorized, ["subagents"]), { code: "store-busy" });
        blocker.exec("ROLLBACK");

        assert.equal(candidate.acquire("subagents", authorized, ["subagents"]), null);
        blocker.exec("BEGIN IMMEDIATE");
        assert.equal(candidate.acquire("subagents", authorized, ["subagents"]), null);
        blocker.exec("ROLLBACK");
    } finally { blocker.close(); }
    candidateStore.close();
    assert.equal(incumbent.renew(active, authorized, ["background"]), null);
    assert.equal(incumbent.release(active), true);
    const reopened = db.open().sharedObservationLease();
    assert.equal(reopened.acquire("another-background", authorized, ["background"]), null);

    db.setTime(active.expiresAt * 3);
    const next = reopened.acquire("another-background", authorized, ["background"])!;
    assert.equal(next.epoch, active.epoch + 1);
});
