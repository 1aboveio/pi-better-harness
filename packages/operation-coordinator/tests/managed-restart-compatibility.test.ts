import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openStore, SHARED_BACKGROUND_DATABASE, SHARED_BACKGROUND_DIRECTORY } from "../index.ts";

const base = "675852f9e740db1d3e0fa2dbd91b401baa27461a";
const repo = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const driver = fileURLToPath(new URL("./fixtures/managed-restart.mjs", import.meta.url));
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
const ownershipRequired = /coordination-compatibility: managed launch recovery requires a runtime that verifies execution ownership/;

function files(root: string) {
    return readdirSync(root, { recursive: true, withFileTypes: true })
        .map(entry => {
            const path = join(entry.parentPath, entry.name);
            const name = path.slice(root.length + 1);
            if (/^operation-coordinator\.sqlite(?:-\w+)?$/.test(name)) return [];
            return [[name, entry.isDirectory() ? "directory" : digest(readFileSync(path))]];
        }).flat().sort(([left], [right]) => left.localeCompare(right));
}

function snapshot(path: string, agent: string, registry: string) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all();
        return {
            database: Object.fromEntries(tables.map(({ name }) => [String(name), db.prepare(
                `SELECT * FROM "${String(name).replaceAll('"', '""')}"`).all()
                .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))])),
            files: { agent: files(agent), registry: files(registry) },
        };
    } finally { db.close(); }
}

test("the exported shared Background boundary isolates fresh requests in both pinned coordinator startup orders", {
    timeout: 15_000, skip: process.platform !== "darwin" && process.platform !== "linux",
}, async t => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "shared-background-boundary-")));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const prior = join(scratch, "prior");
    mkdirSync(prior, { mode: 0o700 });
    execFileSync("tar", ["-xf", "-", "-C", prior], { timeout: 10_000, input: git("archive", base, "packages/operation-coordinator", "package.json") });
    const { openStore: pinned } = await import(pathToFileURL(join(prior, "packages/operation-coordinator/src/store.ts")).href) as typeof import("../index.ts");
    const filesAndBytes = (root: string) => readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
        const path = join(entry.parentPath, entry.name);
        return [path.slice(root.length + 1), entry.isDirectory() ? "directory" : digest(readFileSync(path))];
    }).sort(([left], [right]) => left.localeCompare(right));
    const evidence = [];
    for (const order of ["shared-first", "legacy-first"]) {
        const agent = join(scratch, order);
        mkdirSync(agent, { mode: 0o700 });
        const normal = join(agent, "operation-coordinator.sqlite");
        const isolated = join(agent, SHARED_BACKGROUND_DIRECTORY);
        const path = join(isolated, SHARED_BACKGROUND_DATABASE);
        const observations: Record<string, unknown> = { order, before: filesAndBytes(agent) };
        let legacy: ReturnType<typeof pinned> | undefined;
        let shared: ReturnType<typeof openStore> | undefined;
        try {
            if (order === "legacy-first") {
                legacy = pinned({ path: normal });
                legacy.backgroundRequests().accept("fixture", "legacy", "legacy-digest");
            }
            const before = filesAndBytes(agent);
            assert.throws(() => openStore({ path: normal, sharedBackground: true }), /reserved database/);
            assert.deepEqual(filesAndBytes(agent), before);
            observations.refusalBefore = before;
            observations.refusalAfter = filesAndBytes(agent);
            assert.throws(() => openStore({ path, sharedBackground: true }), {
                code: "coordination-compatibility", message: /reserved database in a canonical private namespace/,
            });
            assert.deepEqual(filesAndBytes(agent), before);
            observations.missingNamespaceAfter = filesAndBytes(agent);
            mkdirSync(isolated, { mode: 0o700 });
            const emptyNamespace = filesAndBytes(agent);
            assert.throws(() => openStore({ path: join(isolated, "operation-coordinator.sqlite"), sharedBackground: true }), /reserved database/);
            assert.deepEqual(filesAndBytes(agent), emptyNamespace);
            shared = openStore({ path, sharedBackground: true });
            legacy ??= pinned({ path: normal });
            const legacyJournal = legacy.backgroundRequests();
            const legacyBefore = filesAndBytes(agent).filter(([file]) => file.startsWith("operation-coordinator.sqlite"));
            const request = shared.backgroundRequests().accept("fixture", "key", "digest",
                { instance: "fixture", pid: process.pid, start: "fixture" }, { capacity: 1 });
            assert.equal(request.record.sharedExecution, true);
            assert.deepEqual(filesAndBytes(agent).filter(([file]) => file.startsWith("operation-coordinator.sqlite")), legacyBefore);
            assert.equal(legacyJournal.read("fixture", "key"), undefined);
            assert.equal(shared.backgroundRequests().read("fixture", "legacy"), undefined);
            observations.isolatedAfter = filesAndBytes(agent);
            observations.visibleToAlreadyOpenPinnedHandle = false;
        } finally { shared?.close(); legacy?.close(); }
        evidence.push(observations);
    }
    const previousAgent = join(scratch, "pilot");
    const previousRoot = join(previousAgent, SHARED_BACKGROUND_DIRECTORY);
    mkdirSync(previousRoot, { mode: 0o700, recursive: true });
    const previousDb = pinned({ path: join(previousRoot, "operation-coordinator.sqlite") });
    previousDb.backgroundRequests().accept("fixture", "previous", "previous-digest");
    previousDb.close();
    const pilotBefore = filesAndBytes(previousAgent);
    assert.throws(() => openStore({ path: join(previousRoot, SHARED_BACKGROUND_DATABASE), sharedBackground: true }), /reserved database/);
    const pilotAfter = filesAndBytes(previousAgent);
    assert.deepEqual(pilotAfter, pilotBefore);
    const evidenceDir = process.env.PI_MANAGED_RESTART_EVIDENCE;
    if (evidenceDir) {
        mkdirSync(evidenceDir, { recursive: true });
        writeFileSync(join(evidenceDir, "shared-background-boundary.json"), JSON.stringify({ base, orders: evidence, pilot: { before: pilotBefore, after: pilotAfter } }, null, 2));
    }
});

test("pinned production daemon refuses unsafe restart before changing authority or task files", {
    timeout: 75_000, skip: process.platform === "win32",
}, async t => {
    // Keep socket paths within the platform limit, including on hosted macOS.
    const scratch = realpathSync(mkdtempSync("/tmp/p1117-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const prior = join(scratch, "prior");
    mkdirSync(prior, { mode: 0o700 });
    execFileSync("tar", ["-xf", "-", "-C", prior], { timeout: 10_000, input: git("archive", base,
        "package.json", "package-lock.json", "packages/pi-better-server/src", "packages/pi-better-server/scripts/private-runtime") });
    const lock = readFileSync(join(prior, "package-lock.json"));
    const currentLock = readFileSync(join(repo, "package-lock.json"));
    const priorPackages = JSON.parse(lock.toString()).packages;
    const currentPackages = JSON.parse(currentLock.toString()).packages;
    // The archived daemon can borrow locked third-party modules. The probe
    // rejects any resolution that escapes into a candidate workspace package.
    const dependencies = realpathSync(join(repo, "node_modules"));
    symlinkSync(dependencies, join(prior, "node_modules"), "junction");
    const evidence: Record<string, unknown> = { base, lockSha256: digest(lock), candidateLockSha256: digest(currentLock), candidate: git("rev-parse", "HEAD").toString().trim() };
    const evidenceDir = process.env.PI_MANAGED_RESTART_EVIDENCE;
    if (evidenceDir) t.after(() => {
        mkdirSync(evidenceDir, { recursive: true });
        writeFileSync(join(evidenceDir, "managed-restart.json"), JSON.stringify(evidence, null, 2));
    });

    for (const scenario of ["empty", "compatible", "unsupported", "foreign", "epoch-first-empty", "epoch-first-compatible", "epoch-first-historical"] as const) await t.test(scenario, async st => {
        const root = join(scratch, scenario), agent = join(root, "agent"), temp = join(root, "tmp");
        const transport = join(root, "server"), registry = join(temp, "pi-better-subagents");
        mkdirSync(agent, { recursive: true, mode: 0o700 });
        mkdirSync(registry, { recursive: true, mode: 0o700 });
        const path = join(agent, "operation-coordinator.sqlite");
        const args = (source: string) => ["--import", import.meta.resolve("tsx"), driver, source, dependencies, agent, transport];
        const env = { PATH: process.env.PATH, HOME: root, TMPDIR: temp, PI_CODING_AGENT_DIR: agent,
            TSX_DISABLE_CACHE: "1", NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE };
        const verify = (source: string, probe: any) => {
            assert.equal(probe.sdkPath, join(dependencies, "@earendil-works/pi-coding-agent"));
            for (const [name, version] of Object.entries(probe.packages)) {
                assert.equal(version, currentPackages[name]?.version, name);
                if (source === prior) {
                    for (const key of ["version", "resolved", "integrity"]) {
                        assert.equal(currentPackages[name]?.[key], priorPackages[name]?.[key], `${name} ${key} differs from production lock`);
                    }
                }
            }
            if (source === prior) {
                for (const { name, sha256 } of probe.modules) assert.equal(sha256, digest(git("show", `${base}:${name}`)), name);
            }
            return probe;
        };
        const run = (source: string) => {
            const result = spawnSync(process.execPath, args(source), { cwd: root, timeout: 10_000, encoding: "utf8", env });
            assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`);
            return verify(source, JSON.parse(result.stdout.trim().split("\n").at(-1)!));
        };
        const observed: Record<string, unknown> = evidence[scenario] = {};
        const original = observed.original = run(prior);
        assert.match(original.refusal, /launch-authority-refused/);
        assert.equal(original.subagentManagement.runtimeEpoch, 1);

        const id = "sa_fixture_1", foreignId = "sa_fixture_2";
        const frozen = (id: string) => ({ id, name: "Offline recovery fixture", status: "running", pid: 0,
            cwd: root, startedAt: 1000, logPath: join(registry, "runs", id, "output.log"), spawnPid: 0,
            sessionId: `conversation-${id}`, management: { root: agent, instance: original.instanceId, epoch: 1 }, callback: false });
        const attempt = (id: string, state = "prepared") => ({ id, sessionId: frozen(id).sessionId, state,
            token: "offline-fixture-token", lease: "offline-fixture-lease", recoveryMeta: frozen(id) });
        const historical = scenario === "epoch-first-historical";
        const attempts = scenario.endsWith("empty") ? [] : [attempt(id, historical || scenario === "unsupported" ? "unsupported" : "prepared")];
        let checkOwner: (() => Promise<void>) | undefined;
        if (scenario === "foreign") {
            attempts.push(attempt(foreignId));
            const task = spawn(process.execPath, ["--eval", "process.on('message', () => process.send(process.pid))"], {
                env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"] });
            const exited = once(task, "exit");
            st.after(async () => { task.kill("SIGKILL"); await exited; });
            const runDir = join(registry, "runs", foreignId);
            mkdirSync(runDir, { recursive: true });
            const owner = { ...frozen(foreignId), management: { root: join(root, "foreign-agent"), instance: "foreign-instance", epoch: 7 }, pid: task.pid };
            writeFileSync(join(runDir, "meta.json"), JSON.stringify(owner));
            writeFileSync(join(runDir, "output.log"), "original owner's output\n");
            checkOwner = async () => {
                const reply = once(task, "message", { signal: AbortSignal.timeout(3000) });
                task.send("probe");
                observed.foreignWriterPid = (await reply)[0];
                assert.equal(observed.foreignWriterPid, task.pid);
            };
        }
        const db = new DatabaseSync(path);
        try {
            db.prepare("INSERT INTO subagent_launch_intents VALUES (?, ?, ?, 1, 'accepted', ?, NULL)")
                .run("original-owner", "original-request", "offline-fixture", JSON.stringify(attempts));
        } finally { db.close(); }

        if (scenario.startsWith("epoch-first")) {
            const fifo = join(root, "release-recovery");
            execFileSync("mkfifo", ["-m", "600", fifo], { timeout: 3000 });
            // Bootstrap the FIFO without blocking the parent, then give the
            // child a separate open file description in blocking mode.
            const bootstrap = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
            const release = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
            closeSync(bootstrap);
            const gate = openSync(fifo, constants.O_RDONLY);
            const child = spawn(process.execPath, [...args(prior), "pause-after-epoch"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe", gate] });
            closeSync(gate);
            const exit = once(child, "exit");
            assert.ok(child.stdout && child.stderr);
            const lines = createInterface({ input: child.stdout });
            let stderr = "";
            child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
            try {
                const [line] = await once(lines, "line", { signal: AbortSignal.timeout(10_000) });
                const paused = observed.paused = JSON.parse(line);
                assert.equal(paused.paused, true);
                assert.equal(paused.pid, child.pid);
                assert.match(paused.stack.join("\n"), /SubagentLaunchJournal\.epoch/);
                assert.equal(paused.owner.epoch, 2);
                assert.notEqual(paused.owner.instance, original.instanceId);
                const lock = join(transport, "daemon-owner");
                const ownerFile = `owner-${paused.owner.instance}.json`;
                assert.deepEqual(readdirSync(lock), [ownerFile]);
                const ownerBytes = readFileSync(join(lock, ownerFile), "utf8");
                const owner = observed.transportOwner = JSON.parse(ownerBytes);
                assert.equal(owner.pid, child.pid);
                assert.equal(owner.token, paused.owner.instance);
                const before = observed.before = snapshot(path, agent, temp);
                assert.equal(before.database.subagent_launch_intents[0].state, "accepted");
                assert.ok(!before.files.registry.some(([name]) => name.endsWith("meta.json")));
                const live = openStore({ path });
                try {
                    assert.equal(live.coordinationStatus().storageSchema, 4);
                    assert.throws(() => live.subagentLaunchJournal().accept("candidate", "new-request", "digest", 2), /Managed launch admission deferred/);
                    assert.throws(() => live.subagentLaunchJournal(paused.owner.instance), /Managed launch admission deferred/);
                } finally { live.close(); }
                const deferred = observed.deferred = snapshot(path, agent, temp);
                assert.equal(readFileSync(join(lock, ownerFile), "utf8"), ownerBytes);
                assert.deepEqual(deferred.files, before.files);
                assert.deepEqual(deferred.database.subagent_launch_intents, before.database.subagent_launch_intents);
                assert.deepEqual(deferred.database.subagent_management, before.database.subagent_management);
                assert.equal(deferred.database.schema_meta.find(row => row.key === "coordination_authority_guards")?.value, "1");
                assert.equal(deferred.database.subagent_recovery_admission, undefined);
                if (historical) {
                    // The old owner has authority over that historical row. Stop
                    // it at the admission boundary while its task state is intact.
                    child.kill("SIGKILL");
                    assert.deepEqual(await exit, [null, "SIGKILL"]);
                    const candidate = observed.replacement = run(repo);
                    assert.match(candidate.refusal, /journal contains unsupported records/);
                    assert.equal(candidate.subagentManagement, null);
                    const after = observed.afterReplacement = snapshot(path, agent, temp);
                    assert.deepEqual(after.files, before.files);
                    assert.deepEqual(after.database.subagent_launch_intents, before.database.subagent_launch_intents);
                    assert.deepEqual(after.database.subagent_management, before.database.subagent_management);
                    assert.deepEqual(after.database.subagent_recovery_admission, []);
                    assert.equal(after.database.schema_meta.find(row => row.key === "coordination_authority_guards")?.value, "5");
                } else {
                    const result = once(lines, "line", { signal: AbortSignal.timeout(10_000) });
                    assert.equal(writeSync(release, Buffer.from([1])), 1);
                    const [output] = await result;
                    const pinned = observed.pinnedRestart = verify(prior, JSON.parse(output));
                    assert.equal(pinned.pid, paused.pid);
                    assert.equal(pinned.instanceId, paused.owner.instance);
                    assert.match(pinned.refusal, /launch-authority-refused/);
                    assert.equal(pinned.subagentManagement.runtimeEpoch, 2);
                    assert.deepEqual(await exit, [0, null], stderr);
                    const after = observed.afterPinned = snapshot(path, agent, temp);
                    assert.equal(after.database.subagent_launch_intents.length, 1);
                    const [intent] = after.database.subagent_launch_intents;
                    assert.equal(intent.state, "returned");
                    assert.deepEqual(JSON.parse(String(intent.attempts)), attempts);
                    if (scenario === "epoch-first-compatible") {
                        const [publication] = pinned.metadataWrites;
                        assert.equal(pinned.metadataWrites.length, 1);
                        assert.equal(publication.pid, child.pid);
                        assert.equal(publication.path, join(registry, "runs", id, "meta.json"));
                        assert.match(publication.stack.join("\n"), /new ManagedSubagentHost/);
                        assert.deepEqual(JSON.parse(String(intent.result)).details.runs, [{ runId: id, sessionId: frozen(id).sessionId, status: "lost" }]);
                        const meta = JSON.parse(readFileSync(join(registry, "runs", id, "meta.json"), "utf8"));
                        assert.equal(meta.pid, 0);
                        assert.equal(meta.management.instance, pinned.instanceId);
                        assert.equal(meta.management.epoch, paused.owner.epoch);
                        assert.ok(meta.endedAt);
                    } else {
                        assert.deepEqual(after.files, before.files);
                    }
                }
            } finally {
                if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
                closeSync(release);
                await exit;
                lines.close();
            }
            return;
        }

        openStore({ path }).close(); // Install the candidate guard before starting the old daemon again.
        const before = observed.before = snapshot(path, agent, temp);
        const pinned = observed.pinnedRestart = run(prior);
        const afterPinned = observed.afterPinned = snapshot(path, agent, temp);
        assert.notEqual(pinned.instanceId, original.instanceId, "restart must use a freshly acquired daemon owner");
        if (scenario === "empty") {
            assert.match(pinned.refusal, /launch-authority-refused/);
            assert.equal(pinned.subagentManagement.runtimeEpoch, 2);
            assert.equal(afterPinned.database.subagent_launch_intents[0].state, "returned");
            assert.deepEqual(afterPinned.files, before.files);
            return;
        }
        assert.match(pinned.refusal, ownershipRequired);
        assert.equal(pinned.subagentManagement, null);
        assert.deepEqual(afterPinned, before, "pinned refusal preserves all authoritative rows and task files");

        const candidate = observed.candidateRestart = run(repo);
        const afterCandidate = observed.afterCandidate = snapshot(path, agent, temp);
        if (scenario === "compatible") {
            assert.match(candidate.refusal, /launch-authority-refused/);
            assert.equal(candidate.subagentManagement.runtimeEpoch, 2);
            const [intent] = afterCandidate.database.subagent_launch_intents;
            assert.equal(intent.state, "returned");
            assert.deepEqual(JSON.parse(String(intent.attempts)), attempts);
            assert.deepEqual(JSON.parse(String(intent.result)).details.runs, [{ runId: id, sessionId: frozen(id).sessionId, status: "lost" }]);
            const meta = JSON.parse(readFileSync(join(registry, "runs", id, "meta.json"), "utf8"));
            assert.equal(meta.status, "lost");
            assert.equal(meta.pid, 0);
            assert.ok(meta.endedAt);
            assert.equal(meta.management.instance, candidate.instanceId);
        } else {
            assert.match(candidate.refusal, scenario === "unsupported" ? /journal contains unsupported records/ : /launch-recovery-owner-unverified: sa_fixture_2/);
            assert.equal(candidate.subagentManagement, null);
            assert.deepEqual(afterCandidate, before, "candidate refusal preserves all authoritative rows and task files");
        }
        assert.deepEqual(afterCandidate.database.subagent_recovery_admission, [], "epoch admission cannot outlive its transaction");
        await checkOwner?.();
    });
});
