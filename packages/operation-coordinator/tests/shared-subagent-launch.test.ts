import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { openStore, SHARED_BACKGROUND_DATABASE, SHARED_BACKGROUND_DIRECTORY } from "../index.ts";
import { admitSharedSubagent, installSharedSubagentAdmission } from "../src/shared-subagent-admission.ts";
import { SHARED_EXECUTION_CAPACITY } from "../src/shared-subagent-launch.ts";
import { createContext } from "../src/sqlite.ts";
import { cleanupHarnesses, createHarness } from "./support.ts";

afterEach(cleanupHarnesses);

for (const parents of [12, 32]) {
    test(`serves all ${parents} continuously retrying Embedded parents with six-start batches`, t => {
        const db = new DatabaseSync(":memory:");
        t.after(() => db.close());
        let now = 0;
        const context = createContext(db, { now: () => now });
        installSharedSubagentAdmission(context);
        const reserve = (parent: string, count: number) => context.transaction(() => admitSharedSubagent(context, parent, count, true));
        assert.equal(reserve("warm", 32).admitted, true);
        const starts = Array<number>(parents).fill(0);
        const next = Array<number>(parents).fill(0);
        for (; now < 60_000; now += 250) {
            for (let i = 0; i < parents; i++) {
                if (now < next[i]) continue;
                const result = reserve(`parent-${i}`, 6);
                if (result.admitted) starts[i] += 6;
                const backoff = result.admitted ? 250 : result.retryAfterMs;
                assert.ok(backoff >= 250, JSON.stringify(result));
                next[i] = now + backoff;
            }
        }
        assert.ok(starts.every(count => count > 0), `Embedded starts per parent: ${JSON.stringify(starts)}`);
        assert.ok(starts.reduce((sum, count) => sum + count, 0) <= 720, "aggregate refill is at most 12 starts/s");
    });
}

test("shared retry order survives coordinator reopen and cleans up only inactive owners", t => {
    const root = join(realpathSync(dirname(createHarness().path)), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    let now = 10_000;
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const hold = { instance: "hold", pid: 100, start: "hold" };
    const head = { instance: "first", pid: 101, start: "head" };
    const first = openStore({ path, sharedBackground: true, now: () => now });
    try {
        const journal = first.sharedSubagentLaunchJournal();
        journal.accept("hold", "hold", "payload", hold);
        assert.equal(journal.reserveBounded("hold", "hold", hold, 32).admitted, true);
        journal.accept("head", "first", "payload", head);
        assert.equal(journal.reserveBounded("head", "first", head, 6).admitted, false);
        const inactive = { instance: "inactive", pid: 102, start: "inactive" };
        journal.accept("inactive", "wait", "payload", inactive);
        assert.equal(journal.reserveBounded("inactive", "wait", inactive, 1).admitted, false);
        now += 4500;
        journal.accept("head", "retry", "payload", head);
        assert.deepEqual(journal.reserveBounded("head", "retry", head, 6), { admitted: false, reason: "execution-slots", retryAfterMs: 250 });
        journal.finish("hold", "hold", hold, {});
    } finally { first.close(); }

    now += 500;
    const reopened = openStore({ path, sharedBackground: true, now: () => now });
    t.after(() => reopened.close());
    const journal = reopened.sharedSubagentLaunchJournal();
    const newcomer = { instance: "new", pid: 103, start: "new" };
    journal.accept("new", "wait", "payload", newcomer);
    assert.deepEqual(journal.reserveBounded("new", "wait", newcomer, 1), { admitted: false, reason: "owner-queue", retryAfterMs: 250 });
    assert.equal(journal.admissionStatus().queuedOwners, 2, "only the live head and newcomer remain");
    const successor = { ...head, instance: "successor" };
    journal.accept("head-next-branch", "turn", "payload", successor);
    assert.equal(journal.reserveBounded("head-next-branch", "turn", successor, 6).admitted, true);
    assert.equal(journal.reserveBounded("new", "wait", newcomer, 1).admitted, true);
    assert.equal(journal.admissionStatus().queuedOwners, 0);
});

test("shared launch refill rebases a refused request across connections after a backward clock change", t => {
    const root = join(realpathSync(dirname(createHarness().path)), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    let now = 3_600_000;
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const a = openStore({ path, sharedBackground: true, now: () => now });
    const b = openStore({ path, sharedBackground: true, now: () => now });
    t.after(() => { a.close(); b.close(); });
    const first = a.sharedSubagentLaunchJournal(), peer = b.sharedSubagentLaunchJournal();
    const writer = { instance: "original", pid: 100, start: "parent" };
    first.accept("owner", "burst", "payload", writer);
    assert.equal(first.reserveBounded("owner", "burst", writer, 32).admitted, true);
    first.finish("owner", "burst", writer, {});
    now = 0;
    first.accept("owner", "corrected", "payload", writer);
    assert.deepEqual(first.reserveBounded("owner", "corrected", writer, 1), { admitted: false, reason: "launch-rate", retryAfterMs: 250 });
    first.finish("owner", "corrected", writer, {});
    now = 250;
    const successor = { ...writer, instance: "replacement" };
    peer.accept("owner", "retry", "payload", successor);
    assert.equal(peer.reserveBounded("owner", "retry", successor, 3).admitted, true);
    assert.equal(peer.reserveBounded("owner", "retry", successor, 1).admitted, false);
    assert.equal(peer.admissionStatus().chargedStarts, 35);
});

test("delegation charges survive coordinator reopen and bound starts and continuations independently", () => {
    const fixture = createHarness();
    const first = fixture.store.subagentLaunchJournal();
    const epoch = first.epoch("manager");
    const delegation = { root: "root", depth: 1 };
    assert.equal(first.chargeDelegation(epoch, delegation, "root", false), true);
    assert.throws(() => first.chargeDelegation(epoch, { ...delegation, depth: 4 }, "too-deep", false), /depth limit/);
    for (let i = 0; i < 12; i++) assert.equal(first.chargeDelegation(epoch, { ...delegation, depth: 2 }, `resume-${i}`, true), true);
    const reopened = openStore({ path: fixture.path });
    try {
        const second = reopened.subagentLaunchJournal();
        assert.equal(second.chargeDelegation(epoch, delegation, "resume-0", true), false);
        assert.throws(() => second.chargeDelegation(epoch, delegation, "one-resume-too-many", true), /continuation limit/);
        for (let i = 0; i < 35; i++) assert.equal(second.chargeDelegation(epoch, { ...delegation, depth: 3 }, `nested-${i}`, false), true);
        assert.throws(() => second.chargeDelegation(epoch, delegation, "one-start-too-many", false), /total start limit/);
        const successor = second.epoch("successor");
        assert.throws(() => first.chargeDelegation(epoch, delegation, "stale", false), /stale-runtime-epoch/);
        assert.throws(() => second.chargeDelegation(successor, delegation, "overflow", false), /total start limit/);
    } finally { reopened.close(); }
});

test("bounded shared reservations charge failed starts, serve queued parents, and leave controls responsive", {
    skip: process.platform !== "darwin" && process.platform !== "linux",
}, t => {
    const root = join(realpathSync(dirname(createHarness().path)), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    let now = 10_000;
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    const stores = [openStore({ path, sharedBackground: true, now: () => now }), openStore({ path, sharedBackground: true, now: () => now })];
    t.after(() => stores.forEach(store => store.close()));
    const [first, peer] = stores.map(store => store.sharedSubagentLaunchJournal());
    const a = { instance: "A", pid: 100, start: "a" }, b = { instance: "B", pid: 101, start: "b" };
    const background = stores[1].backgroundRequests();
    background.accept("bg", "existing", "digest", b, { capacity: 32 });
    const accept = (owner: string, key: string, writer = a, journal = first) => journal.accept(owner, key, "digest", writer);
    accept("scope-a", "bad-starts");
    assert.equal(first.reserveBounded("scope-a", "bad-starts", a, 31).admitted, true);
    accept("scope-b", "wait", b, peer);
    assert.deepEqual(peer.reserveBounded("scope-b", "wait", b, 1), { admitted: false, reason: "execution-slots", retryAfterMs: 250 });
    const attempt = first.prepare("scope-a", "bad-starts", a, { id: "sa_failed", sessionId: "child", lease: "lease", leasePath: "/lease",
        preflightPath: "/preflight", preflightDigest: "digest", capacityOwner: a, recipe: {}, permissions: {} });
    assert.equal(peer.stop(attempt.id, "scope-a").status, "requested");
    assert.equal(first.refuseSpawn(attempt.id, b), false);
    assert.equal(first.refuseSpawn(attempt.id, a), true);
    assert.equal(peer.lookup(attempt.id)?.outcome, "not_launched");
    first.finish("scope-a", "bad-starts", a, { failed: 31 });
    assert.equal(accept("scope-a", "bad-starts", b, peer).prior, true);
    assert.throws(() => first.reserveBounded("scope-a", "bad-starts", a, 1), /already returned/);
    assert.equal(peer.admissionStatus().chargedStarts, 31);

    accept("another-branch-a", "new-key", { ...a, instance: "A-next" });
    const tryAgain = () => first.reserveBounded("another-branch-a", "new-key", { ...a, instance: "A-next" }, 1);
    assert.equal(tryAgain().admitted, false, "a new generation and branch cannot overtake B");
    assert.equal(peer.reserveBounded("scope-b", "wait", b, 1).admitted, true);
    assert.deepEqual(tryAgain(), { admitted: false, reason: "launch-rate", retryAfterMs: 250 });
    for (let i = 0; i < 40; i++) {
        const writer = { instance: `extra-${i}`, pid: 200 + i, start: "extra" };
        accept(`extra-${i}`, "wait", writer);
        first.reserveBounded(`extra-${i}`, "wait", writer, 1);
    }
    assert.equal(peer.admissionStatus().queuedOwners, 32);
    assert.equal(first.admissionStatus().chargedStarts, 32);
    now += 5001;
    assert.equal(peer.admissionStatus().queuedOwners, 0);
    assert.equal(tryAgain().admitted, true);
    first.finish("another-branch-a", "new-key", { ...a, instance: "A-next" }, {});
    peer.finish("scope-b", "wait", b, {});
    background.finish("bg", "existing", {}, b);
    assert.deepEqual(first.ownedSlots(a), []);
    assert.deepEqual(peer.ownedSlots(b), []);
    assert.equal(first.admissionStatus().chargedStarts, 33);
});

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
    assert.deepEqual(observed.ownedSlots(owner), []);
    assert.equal(launch.reserve("branch", "key", owner, SHARED_EXECUTION_CAPACITY - 1), true);
    assert.throws(() => bg.accept("background", "overflow", "digest", foreign, capacity), /capacity reached/);
    launch.prepare("branch", "key", owner, input);
    launch.spawned("branch", "key", owner, input.id, 300, "worker-start");
    assert.throws(() => observed.stop(input.id, "foreign-branch"), /exact Subagent owner/);
    assert.equal(observed.stop(input.id, "branch").status, "requested");
    assert.equal(observed.claimStop(input.id, foreign), false);
    assert.equal(launch.claimStop(input.id, owner), true);
    assert.equal(launch.claimStop(input.id, owner), false);

    assert.deepEqual(observed.ownedSlots({ ...owner, start: "reused-pid" }), []);
    assert.deepEqual(observed.ownedSlots({ ...owner, pid: foreign.pid }), []);
    assert.deepEqual(observed.ownedSlots({ ...owner, instance: foreign.instance }), []);
    const token = observed.claimInspection(() => {})!;
    const slots = observed.inspectionSlots(token)!;
    assert.equal(slots.length, SHARED_EXECUTION_CAPACITY - 1);
    const bound = slots.find(slot => slot.id === input.id)!;
    const unbound = slots.filter(slot => slot.id === undefined);
    observed.recoverInspectionSlot(token, unbound[0]!, () => {}, () => false);
    assert.equal(observed.ownedSlots(owner).length, SHARED_EXECUTION_CAPACITY - 1);
    for (const slot of unbound) observed.recoverInspectionSlot(token, slot, () => {}, candidate => candidate.pid === owner.pid);
    assert.deepEqual(observed.ownedSlots(owner), [input.id]);
    observed.recoverInspectionSlot(token, bound, () => {}, candidate => candidate.pid === owner.pid);
    assert.equal(observed.lookup(input.id)?.outcome, null);
    assert.equal(observed.settle(input.id, foreign, "completed"), false);
    observed.recoverInspectionSlot(token, bound, () => {}, candidate => candidate.pid === owner.pid || candidate.start === "worker-start");
    assert.equal(observed.lookup(input.id)?.outcome, "outcome_unknown");
    assert.deepEqual(observed.ownedSlots(owner), []);
    assert.equal(observed.accept("branch", "key", "content", foreign).prior, true);
    assert.equal(launch.settle(input.id, owner, "completed"), false);
});

test("shared Subagent inspections recover only under a current fence and exact slot", {
    skip: process.platform !== "darwin" && process.platform !== "linux",
}, t => {
    const root = join(realpathSync(dirname(createHarness().path)), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(root, { mode: 0o700 });
    const path = join(root, SHARED_BACKGROUND_DATABASE);
    let time = 60_000;
    const options = { path, sharedBackground: true, now: () => time, busyTimeoutMs: 0 } as const;
    const first = openStore(options), second = openStore(options);
    const reader = new DatabaseSync(path);
    t.after(() => { second.close(); reader.close(); });
    const writer = first.sharedSubagentLaunchJournal(), peer = second.sharedSubagentLaunchJournal();
    const verify = () => {};
    const absent = () => true;
    const version = () => reader.prepare("PRAGMA data_version").get()!.data_version;

    const idleVersion = version();
    assert.equal(writer.inspectionDue(), false);
    assert.equal(writer.claimInspection(verify), undefined);
    assert.equal(version(), idleVersion);

    const owner = { instance: "original", pid: 100, start: "original-start" };
    writer.accept("branch", "key", "content", owner);
    assert.equal(writer.reserve("branch", "key", owner, 1), true);
    // Both connections see a due round. Only one commits a claim.
    assert.equal(writer.inspectionDue(), true);
    assert.equal(peer.inspectionDue(), true);
    reader.exec("BEGIN IMMEDIATE");
    try { assert.throws(() => writer.claimInspection(verify), { code: "store-busy" }); }
    finally { reader.exec("ROLLBACK"); }
    const token = writer.claimInspection(verify)!;
    const claimedVersion = version();
    assert.equal(peer.claimInspection(verify), undefined);
    assert.equal(version(), claimedVersion);
    const [reservation] = writer.inspectionSlots(token)!;
    assert.ok(reservation);
    writer.prepare("branch", "key", owner, { id: "sa_fenced", sessionId: "child", lease: "lease", leasePath: "/lease",
        preflightPath: "/preflight", preflightDigest: "digest", capacityOwner: owner, recipe: {}, permissions: {} });
    writer.recoverInspectionSlot(token, reservation, verify, absent);
    assert.deepEqual(writer.ownedSlots(owner), ["sa_fenced"]);
    const [attempt] = writer.inspectionSlots(token)!;
    assert.ok(attempt);
    first.close();
    assert.equal(peer.inspectionDue(), false);
    time += 1000;
    assert.equal(peer.inspectionDue(), true);
    const renewed = peer.claimInspection(verify)!;
    assert.equal(peer.inspectionSlots(token), undefined);
    peer.recoverInspectionSlot(token, attempt, verify, absent);
    assert.equal(peer.lookup("sa_fenced")?.outcome, null);
    assert.throws(() => peer.recoverInspectionSlot(renewed, attempt, () => { throw new Error("namespace replaced"); }, absent), /namespace replaced/);
    assert.equal(peer.lookup("sa_fenced")?.outcome, null);

    time -= 5000;
    assert.equal(peer.inspectionDue(), true);
    const corrected = peer.claimInspection(verify)!;
    peer.recoverInspectionSlot(renewed, attempt, verify, absent);
    assert.equal(peer.lookup("sa_fenced")?.outcome, null);
    peer.recoverInspectionSlot(corrected, attempt, verify, () => { time += 1000; return true; });
    assert.equal(peer.lookup("sa_fenced")?.outcome, null, "expiry during an identity recheck must fence mutation");
    const restarted = peer.claimInspection(verify)!;
    peer.recoverInspectionSlot(restarted, attempt, verify, absent);
    assert.equal(peer.lookup("sa_fenced")?.outcome, "outcome_unknown");
    assert.equal(peer.accept("branch", "key", "content", owner).prior, true);
    assert.equal(peer.inspectionDue(), false);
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
