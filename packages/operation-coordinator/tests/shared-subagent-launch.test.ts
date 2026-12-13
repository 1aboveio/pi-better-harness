import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { openStore, SHARED_BACKGROUND_DATABASE, SHARED_BACKGROUND_DIRECTORY } from "../index.ts";
import { SHARED_EXECUTION_CAPACITY } from "../src/shared-subagent-launch.ts";
import { cleanupHarnesses, createHarness } from "./support.ts";

afterEach(cleanupHarnesses);

test("shared Subagent admission retains exact slots through contention and ambiguous owner exit", {
    skip: process.platform !== "darwin" && process.platform !== "linux",
}, t => {
    const legacy = createHarness();
    assert.throws(() => legacy.store.sharedSubagentLaunchJournal(), /private Embedded namespace/);
    const root = join(realpathSync(dirname(legacy.path)), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const original = openStore({ path, sharedBackground: true, busyTimeoutMs: 25 });
    const peer = openStore({ path, sharedBackground: true, busyTimeoutMs: 25 });
    const lock = new DatabaseSync(path);
    t.after(() => { lock.close(); peer.close(); original.close(); });
    const launch = original.sharedSubagentLaunchJournal();
    const owner = { instance: "original", pid: 100, start: "original-start" };
    const foreign = { instance: "peer", pid: 200, start: "peer-start" };
    const capacity = { capacity: SHARED_EXECUTION_CAPACITY };
    const bg = peer.backgroundRequests();
    const input = { id: "sa_test_one", sessionId: "child", lease: "lease", leasePath: "/lease", preflightPath: "/preflight", preflightDigest: "digest",
        capacityOwner: owner, recipe: {}, permissions: {} };

    lock.exec("BEGIN IMMEDIATE");
    try { assert.throws(() => launch.accept("branch", "key", "content", owner), /Another process is writing/); }
    finally { lock.exec("ROLLBACK"); }
    assert.equal(launch.read("branch", "key"), undefined);
    assert.equal(launch.accept("branch", "key", "content", owner).prior, false);
    lock.exec("BEGIN IMMEDIATE");
    try {
        const observed = peer.sharedSubagentLaunchJournal();
        assert.equal(observed.accept("branch", "key", "content", foreign).prior, true);
        assert.throws(() => observed.accept("branch", "new-key", "content", foreign), { code: "store-busy" });
        assert.equal(observed.read("branch", "new-key"), undefined);
    }
    finally { lock.exec("ROLLBACK"); }
    const observed = peer.sharedSubagentLaunchJournal();
    assert.equal(observed.accept("branch", "key", "content", foreign).prior, true);
    assert.throws(() => observed.accept("branch", "key", "other-content", foreign), /request-conflict/);
    assert.throws(() => observed.reserve("branch", "key", foreign, 1), /stale-execution-owner/);
    assert.throws(() => launch.prepare("branch", "key", owner, input), /requires an aggregate reservation/);

    bg.accept("background", "request", "digest", foreign, capacity);
    assert.equal(launch.reserve("branch", "key", owner, SHARED_EXECUTION_CAPACITY), false);
    assert.deepEqual(observed.active(), []);
    assert.equal(launch.reserve("branch", "key", owner, SHARED_EXECUTION_CAPACITY - 1), true);
    assert.throws(() => bg.accept("background", "overflow", "digest", foreign, capacity), /capacity reached/);
    launch.prepare("branch", "key", owner, input);
    launch.spawned("branch", "key", owner, input.id, 300, "worker-start");
    assert.throws(() => observed.stop(input.id, "foreign-branch"), /exact Subagent owner/);
    assert.equal(observed.stop(input.id, "branch").status, "requested");
    assert.equal(observed.claimStop(input.id, foreign), false);
    assert.equal(launch.claimStop(input.id, owner), true);
    assert.equal(launch.claimStop(input.id, owner), false);

    observed.recover("branch", "key", undefined, () => false);
    assert.equal(observed.active().length, SHARED_EXECUTION_CAPACITY - 1);
    observed.recover("branch", "key", undefined, candidate => candidate.pid === owner.pid);
    assert.deepEqual(observed.active().map(slot => slot.id), [input.id]);
    observed.recover("branch", "key", input.id, candidate => candidate.pid === owner.pid);
    assert.equal(observed.lookup(input.id)?.outcome, null);
    assert.equal(observed.settle(input.id, foreign, "completed"), false);
    observed.recover("branch", "key", input.id, candidate => candidate.pid === owner.pid || candidate.start === "worker-start");
    assert.equal(observed.lookup(input.id)?.outcome, "outcome_unknown");
    assert.deepEqual(observed.active(), []);
    assert.equal(observed.accept("branch", "key", "content", foreign).prior, true);
    assert.equal(launch.settle(input.id, owner, "completed"), false);
});

test("shared Subagent journal requires a write lock for fresh and incomplete schema", {
    skip: process.platform !== "darwin" && process.platform !== "linux",
}, t => {
    const root = join(realpathSync(dirname(createHarness().path)), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const original = openStore({ path, sharedBackground: true, busyTimeoutMs: 0 });
    const peer = openStore({ path, sharedBackground: true, busyTimeoutMs: 0 });
    const lock = new DatabaseSync(path);
    t.after(() => { lock.close(); peer.close(); original.close(); });

    lock.exec("BEGIN IMMEDIATE");
    try { assert.throws(() => original.sharedSubagentLaunchJournal(), { code: "store-busy" }); }
    finally { lock.exec("ROLLBACK"); }
    const owner = { instance: "original", pid: 100, start: "original-start" };
    const intent = original.sharedSubagentLaunchJournal().accept("branch", "key", "content", owner);

    // Model an older journal with its tables and records but without an additive index.
    lock.exec("DROP INDEX shared_subagent_attempt_page_v1; BEGIN IMMEDIATE");
    try { assert.throws(() => peer.sharedSubagentLaunchJournal(), { code: "store-busy" }); }
    finally { lock.exec("ROLLBACK"); }
    const observed = peer.sharedSubagentLaunchJournal();
    assert.equal(observed.read("branch", "key")?.writer, intent.writer);
    assert.ok(lock.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='shared_subagent_attempt_page_v1'").get());
});
