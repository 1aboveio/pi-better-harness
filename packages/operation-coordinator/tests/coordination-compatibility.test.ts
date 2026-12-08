import assert from "node:assert/strict";
import { execFileSync, fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openStore, OPERATION_REVISIONS } from "../index.ts";
import { parentOwner, registerOperation } from "./support.ts";

const fixture = fileURLToPath(new URL("./fixtures/coordination-consumer.mjs", import.meta.url));
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const productionBase = "675852f9e740db1d3e0fa2dbd91b401baa27461a";
const bootstrapFile = "packages/pi-better-subagents/managed-launch-bootstrap.mjs";
let prior: string;
let legacy: string;
const deadline = { timeout: 30_000 };

before(() => {
    prior = mkdtempSync(join(tmpdir(), "coordination-production-base-"));
    // A pinned Git tree keeps the prior client independent of candidate schema setup.
    const archive = execFileSync("git", ["archive", productionBase, "packages/operation-coordinator", bootstrapFile,
        ...["process-identity.mjs", "shared-windows-native.mjs", "launch-digest.mjs"].map(name => `packages/pi-better-subagents/${name}`)],
    { cwd: repo, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
    execFileSync("tar", ["-xf", "-", "-C", prior], { input: archive, timeout: 10_000 });
    legacy = join(prior, "packages/operation-coordinator/index.ts");
});
after(() => { if (prior) rmSync(prior, { recursive: true, force: true }); });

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
        exited,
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
    assert.equal((await old.request("epoch", { id: "before-layout-refusal" })).result, 1);
    const db = new DatabaseSync(path);
    cleanup.push(() => db.close());
    const readEpoch = () => db.prepare("SELECT value FROM coordinator_state WHERE key='cancellation-runtime'").get()?.value;
    const original = readEpoch();
    db.exec("UPDATE schema_meta SET value='99' WHERE key='coordination_layout'");
    assert.match((await old.request("epoch", { id: "after-layout-refusal" })).message, /coordination-compatibility/);
    assert.equal(readEpoch(), original);
    db.exec("UPDATE schema_meta SET value='1' WHERE key='coordination_layout'");

    await old.request("close");
    assert.equal((await old.request("open", { path, legacy })).ok, true);
    assert.equal((await old.request("register", { id: "old-restarted" })).ok, true);
    assert.equal(store.getOperationRevision("old-restarted")?.revision, 1);
    await old.terminate();
    assert.throws(() => store.contractCoordination(), { code: "migration-deferred", message: /Legacy Direct, Daemon and worker absence/ });
});

for (const order of ["fresh", "legacy-open-first", "legacy-journal-first", "previous-marker-no-journal", "previous-marker-with-journal"]) {
    test(`schema-4 expansion protects the production launch journal (${order})`, deadline, async t => {
        const { path, cleanup } = scratch(t);
        const previousMarker = order.startsWith("previous-marker-");
        const journalExists = order === "legacy-journal-first" || order === "previous-marker-with-journal";
        if (previousMarker) {
            openStore({ path }).close();
            const db = new DatabaseSync(path);
            try {
                // Recreate the previous release's completed expansion before a journal existed.
                db.exec(`DROP TABLE IF EXISTS subagent_management;
                    DROP TABLE IF EXISTS subagent_launch_intents;
                    UPDATE schema_meta SET value='1' WHERE key='coordination_authority_guards'`);
            } finally { db.close(); }
        }

        const old = consumer(cleanup);
        if (order !== "fresh") {
            assert.equal((await old.request("open", { path, legacy })).ok, true);
            if (journalExists) assert.deepEqual(await old.request("journal", { id: "retained" }), { ok: true, result: { epoch: 1, state: "accepted" } });
        }
        const store = openStore({ path });
        cleanup.push(() => store.close());
        const db = new DatabaseSync(path, { readOnly: true });
        cleanup.push(() => db.close());
        const tables = ["subagent_launch_intents", "subagent_management"];
        assert.deepEqual(db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
            AND name IN (?, ?) ORDER BY name`).all(...tables).map(row => row.name), tables,
        "expanded schema must already contain both production journal tables");
        for (const table of tables) {
            const guards = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name=? AND name<>'coordination_subagent_recovery_insert' ORDER BY name").all(table);
            assert.deepEqual(guards.map(row => row.name), ["delete", "insert", "update"].map(event => `coordination_${table}_${event}`),
                `expanded schema must guard all ownership writes to ${table}`);
            assert.ok(guards.every(row => /coordination_layout/.test(String(row.sql)) && /RAISE\(ABORT/.test(String(row.sql))));
        }
        assert.match(String(db.prepare("SELECT sql FROM sqlite_master WHERE name='coordination_subagent_recovery_insert'").get()?.sql), /verifies execution ownership/);
        assert.equal(store.hasSubagentManagement(), journalExists, "empty provisioned tables must leave startup recovery idle");
        if (journalExists) {
            assert.equal(db.prepare("SELECT epoch FROM subagent_management WHERE singleton=1").get()?.epoch, 1);
            assert.equal(db.prepare("SELECT state FROM subagent_launch_intents WHERE request_key='retained'").get()?.state, "accepted");
        }
        if (order === "fresh") assert.equal((await old.request("open", { path, legacy })).ok, true);
        assert.deepEqual(await old.request("journal", { id: "compatible" }), { ok: true, result: { epoch: 1, state: "accepted" } });
        assert.equal(store.hasSubagentManagement(), true);
        const journal = store.subagentLaunchJournal();
        assert.equal(journal.read("owner", "compatible")?.state, "accepted");
        journal.finish("owner", "compatible", 1, { status: "complete" });
        assert.equal(journal.read("owner", "compatible")?.state, "returned");
    });
}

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
    assert.throws(() => db.exec("UPDATE operations SET phase='future'"), /layout or record state/);
    assert.equal(store.getOperationRevision("guarded")?.revision, 1);
    const journal = store.subagentLaunchJournal();
    assert.equal(store.cancellationRuntimeEpoch("before"), 1);
    assert.equal(journal.epoch("before"), 1);
    journal.accept("owner", "request", "digest", 1);
    const snapshot = () => ({
        state: db.prepare("SELECT * FROM coordinator_state ORDER BY key").all(),
        management: db.prepare("SELECT * FROM subagent_management").all(),
        intents: db.prepare("SELECT * FROM subagent_launch_intents").all(),
    });
    const beforeRefusal = snapshot();
    db.exec("UPDATE schema_meta SET value='99' WHERE key='coordination_layout'");
    assert.throws(() => openStore({ path }), { code: "coordination-compatibility" });
    for (const mutate of [
        () => store.recordSupervision({ operationId: "guarded", owner: parentOwner, health: "unmonitored", reason: "fixture supervisor stopped" }),
        () => store.cancellationRuntimeEpoch("after"),
        () => store.setUpgradeFence("after"),
        () => store.subagentLaunchJournal(),
        () => journal.epoch("after"),
        () => journal.finish("owner", "request", 1, { result: "after" }),
    ]) assert.throws(mutate, { code: "coordination-compatibility" });
    assert.deepEqual(snapshot(), beforeRefusal);
    db.exec("UPDATE schema_meta SET value='1' WHERE key='coordination_layout'");
    assert.equal(store.getOperationRevision("guarded")?.revision, 1);
    assert.equal(store.getOperation("guarded")?.health, "active");
});

test("production launch intent guards upgrade without overwriting unknown records", deadline, async t => {
    const { path, cleanup } = scratch(t);
    const old = consumer(cleanup);
    assert.equal((await old.request("open", { path, legacy })).ok, true);
    for (const id of ["intent", "attempt", "malformed", "valid-old", "valid-current"]) {
        assert.equal((await old.request("journal", { id })).ok, true);
    }
    openStore({ path }).close();
    assert.equal((await old.request("finish-journal", { id: "valid-old" })).ok, true);
    const compatible = openStore({ path });
    compatible.subagentLaunchJournal().finish("owner", "valid-current", 1, { status: "complete" });
    compatible.close();
    const db = new DatabaseSync(path);
    cleanup.push(() => db.close());
    // Reproduce marker 2's layout-only update guard in the disposable database.
    db.exec(`DROP TRIGGER coordination_subagent_launch_intents_update;
        CREATE TRIGGER coordination_subagent_launch_intents_update BEFORE UPDATE ON subagent_launch_intents
        WHEN (SELECT value FROM schema_meta WHERE key='coordination_layout') <> '1'
        BEGIN SELECT RAISE(ABORT, 'coordination-compatibility'); END;
        UPDATE schema_meta SET value='2' WHERE key='coordination_authority_guards';
        UPDATE subagent_launch_intents SET state='unrecognized' WHERE request_key='intent';
        UPDATE subagent_launch_intents SET attempts='[{"id":"attempt","state":"unrecognized"}]' WHERE request_key='attempt';
        UPDATE subagent_launch_intents SET attempts='{' WHERE request_key='malformed';`);
    const priorRows = db.prepare("SELECT * FROM subagent_launch_intents ORDER BY request_key").all();
    const store = openStore({ path });
    cleanup.push(() => store.close());
    const journal = store.subagentLaunchJournal();
    assert.throws(() => journal.recoverEpoch("restart", () => assert.fail("unsupported records reached ownership checks")), /journal contains unsupported records/);
    assert.equal(db.prepare("SELECT value FROM schema_meta WHERE key='coordination_authority_guards'").get()?.value, "5");
    for (const id of ["intent", "attempt", "malformed"]) {
        assert.throws(() => journal.finish("owner", id, 1, { status: "complete" }), { code: "coordination-compatibility" });
        const refused = await old.request("finish-journal", { id });
        assert.equal(refused.ok, false);
        assert.match(refused.message, /coordination-compatibility/);
    }
    assert.deepEqual(db.prepare("SELECT * FROM subagent_launch_intents ORDER BY request_key").all(), priorRows);
});

test("the production raw worker bootstrap is excluded from enrolled stores", { ...deadline, skip: process.platform === "win32" }, t => {
    const { path, cleanup } = scratch(t);
    const compatible = openStore({ path });
    cleanup.push(() => compatible.close());
    const admitted = compatible.subagentLaunchJournal();
    const epoch = admitted.epoch("fixture-manager");
    const owner = "fixture-owner";
    const preflight = { model: "fixture", tools: ["read"] };
    // The fixture keys are in canonical order for the production digest.
    const preflightDigest = createHash("sha256").update(JSON.stringify(preflight)).digest("hex");
    const preflightPath = join(dirname(path), "preflight.json");
    writeFileSync(preflightPath, JSON.stringify(preflight), { mode: 0o600 });
    const attempt = (id: string) => {
        const leasePath = join(dirname(path), `${id}.lease`);
        writeFileSync(leasePath, JSON.stringify({ token: "fixture-lease", sessionId: "session", attemptId: id }), { mode: 0o600 });
        admitted.accept(owner, id, "digest", epoch);
        const record = admitted.prepare(owner, id, epoch, { id, sessionId: "session", lease: "fixture-lease", leasePath,
            preflightPath, preflightDigest, capacityOwner: { pid: process.pid, start: "fixture" }, recipe: {}, permissions: {} });
        return { owner, key: id, id, epoch, token: record.token };
    };
    const current = join(repo, bootstrapFile);
    const previous = join(prior, bootstrapFile);
    const runWorker = (entry: string, database: string, proof: ReturnType<typeof attempt>) => {
        const result = spawnSync(process.execPath, [entry], { cwd: dirname(path), timeout: 5_000, encoding: "utf-8",
            env: { PATH: process.env.PATH, PI_MANAGED_SUBAGENT: JSON.stringify({ ...proof, path: database }) } });
        assert.ifError(result.error);
        return result;
    };
    const legacyProof = attempt("legacy");
    const currentProof = attempt("current");
    const refusedProof = attempt("refused");
    const unknownProof = attempt("unknown-intent");
    const unknownAttemptProof = attempt("unknown-attempt");
    for (const [entry, proof] of [[previous, legacyProof], [current, currentProof]] as const) {
        const published = runWorker(entry, path, proof);
        assert.equal(published.status, 0, published.stderr);
        assert.equal(admitted.attempt(proof.id)?.bootstrapped, true);
        assert.ok(admitted.attempt(proof.id)?.writerStartTime);
    }
    const db = new DatabaseSync(path);
    cleanup.push(() => db.close());
    db.exec("UPDATE schema_meta SET value='99' WHERE key='coordination_layout'");
    for (const entry of [current, previous]) {
        const refused = runWorker(entry, path, refusedProof);
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /coordination-compatibility/);
        assert.equal(admitted.attempt(refusedProof.id)?.bootstrapped, undefined);
    }
    db.exec("UPDATE schema_meta SET value='1' WHERE key='coordination_layout'");
    db.exec(`DROP TRIGGER coordination_subagent_launch_intents_update;
        UPDATE schema_meta SET value='2' WHERE key='coordination_authority_guards';
        UPDATE subagent_launch_intents SET state='unrecognized' WHERE request_key='unknown-intent';
        UPDATE subagent_launch_intents SET attempts=json_insert(attempts, '$[#]', json('{"id":"sibling","state":"unrecognized"}'))
            WHERE request_key='unknown-attempt';`);
    openStore({ path }).close();
    for (const proof of [unknownProof, unknownAttemptProof]) {
        const row = () => db.prepare("SELECT state,attempts FROM subagent_launch_intents WHERE request_key=?").get(proof.key);
        const before = row();
        for (const entry of [previous, current]) {
            const refused = runWorker(entry, path, proof);
            assert.equal(refused.status, 1);
            assert.match(refused.stderr, /coordination-compatibility/);
            assert.deepEqual(row(), before);
        }
    }

    const enrolledPath = join(dirname(path), "enrolled.sqlite");
    const options = { path: enrolledPath, coordination: { enrolled: { role: "owner", buildId: "fixture" } } } as const;
    const enrolled = openStore(options);
    cleanup.push(() => enrolled.close());
    assert.throws(() => enrolled.subagentLaunchJournal(), /enrolled stores exclude the legacy worker bootstrap/i);
    const enrolledDb = new DatabaseSync(enrolledPath);
    cleanup.push(() => enrolledDb.close());
    const legacyDenied = runWorker(previous, enrolledPath, refusedProof);
    assert.equal(legacyDenied.status, 1);
    assert.match(legacyDenied.stderr, /epoch\/token is no longer admitted/);
    const workerDenied = runWorker(current, enrolledPath, refusedProof);
    assert.equal(workerDenied.status, 1);
    assert.match(workerDenied.stderr, /managed worker requires the compatible schema-4/);
    assert.equal(enrolled.hasSubagentManagement(), false);
    assert.equal(enrolled.contractCoordination(), true);
    assert.match(runWorker(previous, enrolledPath, refusedProof).stderr, /epoch\/token is no longer admitted/);

    const unproven = openStore({ ...options, path: join(dirname(path), "unproven.sqlite") });
    cleanup.push(() => unproven.close());
    const unprovenDb = new DatabaseSync(unproven.path);
    cleanup.push(() => unprovenDb.close());
    // Model a store created before the exclusion was enforced from first use.
    unprovenDb.exec("DELETE FROM schema_meta WHERE key='enrolled_worker_exclusion'");
    assert.throws(() => unproven.contractCoordination(), { code: "migration-deferred", message: /worker exclusion cannot be verified/ });
    assert.equal(unproven.schemaVersion, 5);
});

test("bounded contraction prunes abandoned handles while preserving a live worker", { ...deadline, skip: process.platform === "win32" }, async t => {
    const { path, cleanup } = scratch(t);
    const store = openStore({ path, coordination: { enrolled: { role: "owner", buildId: "current" } } });
    cleanup.push(() => store.close());
    registerOperation(store, { operationId: "retained" });
    const abandoned = consumer(cleanup);
    const live = consumer(cleanup);
    assert.equal((await live.request("open", { path, role: "worker", protocol: 1, buildId: "live" })).ok, true);
    assert.deepEqual(await abandoned.request("abandon-workers", { path }), { ok: true, result: 257 });
    assert.deepEqual(await abandoned.exited, [0, null]);
    const db = new DatabaseSync(path, { readOnly: true });
    cleanup.push(() => db.close());
    const incompatible = () => db.prepare("SELECT pid FROM coordination_consumers WHERE protocol=1").all().map(row => row.pid);
    assert.equal(incompatible().length, 258);
    assert.throws(() => store.contractCoordination(), { code: "migration-deferred" });
    assert.ok(incompatible().length <= 3);
    assert.equal(store.schemaVersion, 5);
    assert.throws(() => store.contractCoordination(), { code: "migration-deferred" });
    assert.deepEqual(incompatible(), [live.pid]);
    await live.terminate();
    assert.equal(store.contractCoordination(), true);
    assert.equal(store.getOperationRevision("retained")?.revision, 1);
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
