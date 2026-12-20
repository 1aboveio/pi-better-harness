import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

function installed(t) {
    const root = mkdtempSync(join(tmpdir(), "native-bootstrap-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const pkg = join(root, "node_modules/pi-better-subagents");
    const source = fileURLToPath(new URL("../", import.meta.url));
    cpSync(source, pkg, { recursive: true, filter: path => {
        const relative = path.slice(source.length);
        return !relative || relative.startsWith("shared-operation-coordinator")
            || (!relative.includes("/") && /\.(mjs|ts|json)$/.test(relative));
    } });
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.PI_MANAGED_SUBAGENT;
    // The enclosing checkout may have dependencies that a standalone install lacks.
    const isolatedImports = `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(${JSON.stringify(pathToFileURL(pkg + "/").href)})
        && !specifier.startsWith('node:') && !specifier.startsWith('.') && !specifier.startsWith('file:')) {
        throw Object.assign(new Error('Unbundled bootstrap dependency: ' + specifier), { code: 'ERR_MODULE_NOT_FOUND' });
    }
    return next(specifier, context);
} });`;
    const run = (entry, proof, args = [], extraEnv = {}) => spawnSync(process.execPath, [
        "--import", `data:text/javascript,${encodeURIComponent(isolatedImports)}`, join(pkg, entry), ...args,
    ], {
        cwd: root, env: { ...env, ...(proof && { PI_MANAGED_SUBAGENT: JSON.stringify(proof) }), ...extraEnv },
        encoding: "utf8", timeout: 10000,
    });
    return { root, pkg, run };
}

test("standalone runtime status on a fresh agent does not create runtime state", t => {
    const root = mkdtempSync(join(tmpdir(), "passive-runtime-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cli = fileURLToPath(new URL("../runtime-client/src/runtime/status-cli.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [cli], {
        encoding: "utf8", timeout: 5000, env: { ...process.env, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1" },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /server-registration-v1\.json/);
    assert.deepEqual(readdirSync(root), []);
});

test("standalone client reports the missing runtime artifact or unsupported host with the appropriate recovery action", t => {
    const root = mkdtempSync(join(tmpdir(), "missing runtime "));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    // Exercise the generated client shipped with Subagents, with its manifest absent.
    const client = join(root, "runtime-client");
    cpSync(fileURLToPath(new URL("../runtime-client/", import.meta.url)), client, {
        recursive: true, filter: path => basename(path) !== "artifacts",
    });
    const result = spawnSync(process.execPath, [join(client, "src/runtime/status-cli.mjs"), "--start"], {
        encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: root, PI_OFFLINE: "1" },
    });
    const platform = `${process.platform}-${process.arch}`;
    assert.equal(result.status, 1, result.stderr);
    if (["darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64", "win32-x64"].includes(platform)) {
        assert.ok(result.stderr.includes(`invalid managed runtime installation for ${platform}`), result.stderr);
        assert.ok(result.stderr.includes(join(client, "artifacts", `${platform}.json`)), result.stderr);
        assert.match(result.stderr, /reinstall.*pi-better-server/i);
    } else {
        assert.ok(result.stderr.includes(`does not support managed Subagents and Background Tasks on ${platform}`), result.stderr);
        assert.doesNotMatch(result.stderr, /reinstall/i);
        if (process.platform === "win32") assert.ok(result.stderr.includes("https://github.com/1aboveio/pi-better-harness/issues/917"));
    }
});

test("installed native bootstrap loads without a TypeScript loader, including unmanaged launches", t => {
    const { run } = installed(t);
    const result = run("managed-launch-bootstrap.mjs");
    assert.equal(result.status, 0, result.stderr);
    const task = run("task-runtime.mjs");
    assert.equal(task.status, 1);
    assert.match(task.stderr, /Missing trusted runtime paths/, task.stderr);
    const worker = run("managed-worker.mjs");
    assert.equal(worker.status, 1);
    const [major, minor] = process.versions.node.split(".").map(Number);
    const supported = major >= 24 || (major === 22 && minor >= 19);
    assert.match(worker.stderr, supported
        ? /Managed worker has no admitted launch intent/
        : /Managed subagents require Node 22\.19\.0/);
});

test("installed Direct wrapper reaches the model without borrowing checkout dependencies", { skip: process.platform === "win32" }, t => {
    const { root, run } = installed(t);
    const piCli = process.env.PI_TEST_DIRECT_BOOTSTRAP_PI ?? fileURLToPath(new URL("../../../node_modules/.bin/pi", import.meta.url));
    const plan = join(root, "preflight.json"), provider = join(root, "provider.mjs"), evidence = join(root, "provider-entered");
    writeFileSync(plan, JSON.stringify({ model: "native-test/test", tools: ["read"], providers: [], modelGroups: [], declarations: [], fingerprints: [] }));
    writeFileSync(provider, `import { writeFileSync } from 'node:fs';
export default pi => pi.registerProvider('native-test', {
    baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture', api: 'native-bootstrap-test',
    models: [{ id: 'test', name: 'Test', reasoning: false, input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
    streamSimple(model) {
        writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({ model: model.id, tools: pi.getActiveTools() }));
        throw new Error('FIXTURE_MODEL_REACHED');
    }
});`);
    const result = run("child-runtime.mjs", undefined, [piCli, "--no-extensions", "--extension", provider, "--no-skills",
        "--no-prompt-templates", "--no-context-files", "--no-session", "--tools", "read", "--model", "native-test/test", "--print", "fixture"],
    { PI_CODING_AGENT_DIR: join(root, "agent"), PI_SUBAGENT_PREFLIGHT: plan, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" });
    assert.equal(result.error, undefined, result.stderr);
    assert.match(result.stderr + result.stdout, /FIXTURE_MODEL_REACHED/);
    assert.deepEqual(JSON.parse(readFileSync(evidence, "utf8")), { model: "test", tools: ["read"] });
});

test("installed native bootstrap verifies admission and records exactly one writer", async t => {
    const { root, pkg, run } = installed(t);
    const preflightPath = join(root, "preflight.json"), policyPath = join(root, "policy.json"), leasePath = join(root, "lease.json");
    writeFileSync(preflightPath, '{"tools":["read"],"model":"fixture"}');
    writeFileSync(policyPath, '{"tools":["read"]}');
    writeFileSync(leasePath, JSON.stringify({ token: "lease", sessionId: "session", attemptId: "attempt" }));
    // Compute independently, including key order, to keep persisted digests compatible.
    const preflightDigest = createHash("sha256").update('{"model":"fixture","tools":["read"]}').digest("hex");
    const policyDigest = createHash("sha256").update('{"tools":["read"]}').digest("hex");
    const attempt = { id: "attempt", token: "token", state: "prepared", lease: "lease", sessionId: "session", leasePath, preflightPath, preflightDigest, policyPath, policyDigest };
    const proof = { path: join(root, "coordinator.sqlite"), owner: "owner", key: "key", id: "attempt", epoch: 1, token: "token" };
    const db = new DatabaseSync(proof.path);
    t.after(() => db.close());
    db.exec(`CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta VALUES ('schema_version','4');
        CREATE TABLE subagent_management (singleton INTEGER PRIMARY KEY, epoch INTEGER);
        INSERT INTO subagent_management VALUES (1, 1);
        CREATE TABLE subagent_launch_intents (owner TEXT, request_key TEXT, epoch INTEGER, state TEXT, attempts TEXT)`);
    const save = value => db.prepare("INSERT INTO subagent_launch_intents VALUES ('owner', 'key', 1, 'accepted', ?)").run(JSON.stringify([value]));
    save(attempt);
    const snapshot = () => db.prepare("SELECT state, attempts FROM subagent_launch_intents").get();
    db.exec("UPDATE subagent_launch_intents SET state='unrecognized'");
    const unknownIntent = snapshot();
    const refused = run("managed-launch-bootstrap.mjs", proof);
    assert.deepEqual({ status: refused.status, row: snapshot() }, { status: 1, row: unknownIntent });
    assert.match(refused.stderr, /coordination-compatibility/);
    db.exec("UPDATE subagent_launch_intents SET state='accepted'");
    db.prepare("UPDATE subagent_launch_intents SET attempts=?").run(JSON.stringify([attempt, { id: "sibling", state: "unrecognized" }]));
    const unknownAttempt = snapshot();
    const refusedAttempt = run("managed-launch-bootstrap.mjs", proof);
    assert.deepEqual({ status: refusedAttempt.status, row: snapshot() }, { status: 1, row: unknownAttempt });
    assert.match(refusedAttempt.stderr, /unknown managed launch attempt record/);
    db.prepare("UPDATE subagent_launch_intents SET attempts=?").run(JSON.stringify([attempt]));
    const denied = run("managed-launch-bootstrap.mjs", { ...proof, token: "wrong" });
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /epoch\/token is no longer admitted/);
    const accepted = run("managed-launch-bootstrap.mjs", proof);
    assert.equal(accepted.status, 0, accepted.stderr);
    const [recorded] = JSON.parse(db.prepare("SELECT attempts FROM subagent_launch_intents").get().attempts);
    assert.equal(recorded.bootstrapped, true);
    assert.ok(recorded.writerPid > 0);
    assert.ok(recorded.writerStartTime);
    const replay = run("managed-launch-bootstrap.mjs", proof);
    assert.equal(replay.status, 1);
    assert.match(replay.stderr, /token already has a writer/);
    // The native entry and registry must use the same process identity implementation.
    const { processStartToken } = await import(pathToFileURL(join(pkg, "process-identity.mjs")));
    assert.ok(processStartToken(process.pid));
});

test("installed native shared worker admits exactly one writer on an observation-protected root", {
    skip: process.platform !== "darwin" && process.platform !== "linux",
}, async t => {
    const { root, pkg, run } = installed(t);
    const { openStore, SHARED_BACKGROUND_DIRECTORY, SHARED_BACKGROUND_DATABASE } = await import("../shared-operation-coordinator/index.ts");
    const { sharedProcessStartToken } = await import(pathToFileURL(join(pkg, "process-identity.mjs")));
    const shared = join(realpathSync(root), SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(shared, { mode: 0o700 });
    const path = join(shared, SHARED_BACKGROUND_DATABASE);
    const store = openStore({ path, sharedBackground: true, initializeSharedObservation: true });
    try {
        const journal = store.sharedSubagentLaunchJournal();
        const writer = { instance: "foreground", pid: process.pid, start: sharedProcessStartToken(process.pid) };
        assert.ok(writer.start);
        const owner = "owner", key = "request", id = "attempt", sessionId = "session";
        const leasePath = join(root, "lease.json"), preflightPath = join(root, "preflight.json");
        const preflight = '{"tools":["read"]}', lease = "conversation-lease";
        writeFileSync(leasePath, JSON.stringify({ token: lease, sessionId, attemptId: id }));
        writeFileSync(preflightPath, preflight);
        journal.accept(owner, key, "request-digest", writer);
        assert.equal(journal.reserve(owner, key, writer, 1), true);
        const attempt = journal.prepare(owner, key, writer, { id, sessionId, leasePath, lease, preflightPath,
            preflightDigest: createHash("sha256").update(preflight).digest("hex") });
        const proof = { path, shared: 1, owner, key, id, token: attempt.token };
        const denied = run("managed-launch-bootstrap.mjs", { ...proof, token: "wrong" });
        assert.equal(denied.status, 1, denied.stderr);
        assert.match(denied.stderr, /Shared Subagent owner or launch token changed/);
        assert.deepEqual(journal.lookup(id).attempt, attempt);
        const accepted = run("managed-launch-bootstrap.mjs", proof);
        assert.equal(accepted.status, 0, accepted.stderr);
        const recorded = journal.lookup(id).attempt;
        assert.equal(recorded.bootstrapped, true);
        assert.ok(recorded.writerPid > 0 && recorded.sharedWriterStart);
        const replay = run("managed-launch-bootstrap.mjs", proof);
        assert.equal(replay.status, 1, replay.stderr);
        assert.match(replay.stderr, /token already has a writer/);
        assert.deepEqual(journal.lookup(id).attempt, recorded);
    } finally { store.close(); }
});
