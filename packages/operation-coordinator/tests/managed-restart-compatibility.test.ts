import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openStore, SHARED_BACKGROUND_DATABASE, SHARED_BACKGROUND_DIRECTORY } from "../index.ts";
import { continuationModels, startContinuationModel } from "../../pi-better-server/test/support/subagent-offline-model.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { preparePinnedRuntime, productionBase as base } from "./fixtures/pinned-managed-runtime.ts";

const repo = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const driver = fileURLToPath(new URL("./fixtures/managed-restart.mjs", import.meta.url));
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
const ownershipRequired = /coordination-compatibility: managed launch recovery requires a runtime that verifies execution ownership/;
const sdkPackage = "node_modules/@earendil-works/pi-coding-agent";

function lockedRuntime(source: string, lock: Buffer) {
    const dependencies = realpathSync(join(source, "node_modules"));
    const { packages } = JSON.parse(lock.toString());
    const installed = JSON.parse(readFileSync(join(dependencies, ".package-lock.json"), "utf8")).packages;
    const verifyPackage = (name: string, version: unknown) => {
        const expected = packages[name];
        assert.ok(expected?.resolved, `${source}: missing locked artifact for ${name}`);
        assert.equal(version, expected.version, `${source}: ${name} loaded version differs from its lock`);
        // Some entries from the historical SDK's npm shrinkwrap have no
        // integrity field. Compare the install and source locks as recorded.
        for (const key of ["version", "resolved", "integrity"]) {
            assert.equal(installed[name]?.[key], expected[key], `${source}: ${name} installed ${key} differs from its lock`);
        }
    };
    const loader = createRequire(join(source, "package.json")).resolve("tsx");
    assert.ok(realpathSync(loader).startsWith(join(dependencies, "tsx", "dist") + sep), `${source}: expected the local tsx loader`);
    assert.ok(packages[sdkPackage]?.integrity, `${source}: Pi SDK is missing a locked integrity hash`);
    verifyPackage("node_modules/tsx", JSON.parse(readFileSync(join(dependencies, "tsx/package.json"), "utf8")).version);
    return { source, dependencies, loader, sdkPath: join(dependencies, "@earendil-works/pi-coding-agent"),
        sdkVersion: packages[sdkPackage].version, verifyPackage };
}

function files(root: string, include = (_name: string) => true) {
    return readdirSync(root, { recursive: true, withFileTypes: true })
        .map(entry => {
            const path = join(entry.parentPath, entry.name);
            const name = path.slice(root.length + 1);
            if (!include(name) || /^operation-coordinator\.sqlite(?:-\w+)?$/.test(name)) return [];
            return [[name, entry.isDirectory() ? "directory" : digest(readFileSync(path))]];
        }).flat().sort(([left], [right]) => left.localeCompare(right));
}

function snapshot(path: string, agent: string, registry: string, includeAgent?: (name: string) => boolean) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all();
        return {
            database: Object.fromEntries(tables.map(({ name }) => [String(name), db.prepare(
                `SELECT * FROM "${String(name).replaceAll('"', '""')}"`).all()
                .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))])),
            files: { agent: files(agent, includeAgent), registry: files(registry) },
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
            assert.throws(() => openStore({ path, sharedBackground: true }), /private POSIX namespace/);
            assert.deepEqual(filesAndBytes(agent), before);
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
    timeout: 110_000, skip: process.platform === "win32",
}, async t => {
    // Keep socket paths within the platform limit, including on hosted macOS.
    const scratch = realpathSync(mkdtempSync("/tmp/p1117-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const prior = join(scratch, "prior");
    preparePinnedRuntime(repo, prior);
    const lock = readFileSync(join(prior, "package-lock.json"));
    assert.deepEqual(lock, git("show", `${base}:package-lock.json`));
    const currentLock = readFileSync(join(repo, "package-lock.json"));
    const historicalRuntime = lockedRuntime(prior, lock);
    const candidateRuntime = lockedRuntime(repo, currentLock);
    assert.notEqual(historicalRuntime.dependencies, candidateRuntime.dependencies);
    const args = (runtime: ReturnType<typeof lockedRuntime>, agent: string, transport: string) =>
        ["--import", runtime.loader, driver, runtime.source, runtime.dependencies, agent, transport];
    const verify = (runtime: ReturnType<typeof lockedRuntime>, agent: string, probe: any) => {
        assert.equal(probe.sdkPath, runtime.sdkPath);
        assert.equal(probe.sdkVersion, runtime.sdkVersion);
        assert.equal(probe.sdkAgentDir, agent);
        for (const [name, version] of Object.entries(probe.packages)) runtime.verifyPackage(name, version);
        for (const { name, sha256 } of probe.modules) {
            const source = runtime === historicalRuntime ? git("show", `${base}:${name}`) : readFileSync(join(runtime.source, name));
            assert.equal(sha256, digest(source), name);
        }
        return probe;
    };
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
        const env = { PATH: process.env.PATH, HOME: root, TMPDIR: temp, PI_CODING_AGENT_DIR: agent,
            PI_OFFLINE: "1", TSX_DISABLE_CACHE: "1", NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE };
        const run = (runtime: ReturnType<typeof lockedRuntime>) => {
            const result = spawnSync(process.execPath, args(runtime, agent, transport), { cwd: root, timeout: 10_000, encoding: "utf8", env });
            assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`);
            return verify(runtime, agent, JSON.parse(result.stdout.trim().split("\n").at(-1)!));
        };
        const observed: Record<string, unknown> = evidence[scenario] = {};
        const original = observed.original = run(historicalRuntime);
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
            const child = spawn(process.execPath, [...args(historicalRuntime, agent, transport), "pause-after-epoch"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe", gate] });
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
                    const candidate = observed.replacement = run(candidateRuntime);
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
                    const pinned = observed.pinnedRestart = verify(historicalRuntime, agent, JSON.parse(output));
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
        const pinned = observed.pinnedRestart = run(historicalRuntime);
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

        const candidate = observed.candidateRestart = run(candidateRuntime);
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

    for (const order of ["legacy-first", "shared-first"]) await t.test(`live shared Subagent stays private in ${order} order`, { timeout: 25_000 }, async st => {
        const root = join(scratch, order), agent = join(root, "agent"), temp = join(root, "tmp"), transport = join(root, "server");
        const workspace = join(root, "project");
        const legacyDb = join(agent, "operation-coordinator.sqlite");
        const sharedRoot = join(agent, SHARED_BACKGROUND_DIRECTORY);
        const sharedDb = join(sharedRoot, SHARED_BACKGROUND_DATABASE);
        const registry = join(temp, "pi-better-subagents");
        for (const directory of [agent, registry, workspace]) mkdirSync(directory, { recursive: true, mode: 0o700 });
        execFileSync("git", ["init", "--quiet"], { cwd: workspace, timeout: 3_000 });
        execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "Fixture"], { cwd: workspace, timeout: 3_000 });
        const env = { PATH: process.env.PATH, HOME: root, TMPDIR: temp, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", TSX_DISABLE_CACHE: "1" };
        const observed: Record<string, unknown> = evidence[order] = { status: "started" };
        const children: { child: ReturnType<typeof spawn>; exited: Promise<unknown> }[] = [];
        let workerPid: number | undefined;
        let modelRequests = 0;
        const prompt = "Hold the isolated worker";
        const model = await startContinuationModel(root, received => {
            modelRequests++;
            if (received.endsWith(prompt)) writeFileSync(join(root, `control-${digest(Buffer.from(received))}.json`), JSON.stringify({ holdForForegroundExit: true }));
        });
        st.after(async () => {
            for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            if (workerPid) try { process.kill(-workerPid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
            await Promise.all(children.map(({ exited }) => exited));
            await model.close();
        });
        writeFileSync(join(agent, "models.json"), JSON.stringify(continuationModels(model.baseUrl)), { mode: 0o600 });
        const session = SessionManager.create(workspace, root);
        session.appendMessage({ role: "user", content: "Shared Subagent isolation fixture", timestamp: Date.now() });
        session.appendMessage({ role: "assistant", content: [{ type: "text", text: "Ready" }], api: "openai-completions", provider: "test", model: "model",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() });
        session.appendThinkingLevelChange("off");
        const keep = (child: ReturnType<typeof spawn>) => {
            const exited = once(child, "exit");
            children.push({ child, exited });
            return exited;
        };
        const until = async <T>(label: string, read: () => T | undefined) => {
            const deadline = Date.now() + 8_000;
            while (Date.now() < deadline) {
                const result = read();
                if (result !== undefined) return result;
                await delay(20);
            }
            throw new Error(`Timed out: ${order} ${label}`);
        };
        function foreground(name: string) {
            const log = openSync(join(root, `${name}.log`), "w", 0o600);
            const fixture = fileURLToPath(new URL("../../pi-better-server/test/support/shared-subagent-foreground.ts", import.meta.url));
            const cli = join(candidateRuntime.sdkPath, "dist/cli.js");
            const child = spawn(process.execPath, [cli, "--mode", "rpc", "--session", session.getSessionFile()!, "--no-extensions", "-e", fixture], {
                cwd: workspace, env: { ...env, SHARED_SUBAGENT_FIXTURE: root, SHARED_SUBAGENT_HOST: name }, stdio: ["pipe", log, log],
            });
            closeSync(log);
            const exited = keep(child);
            let sequence = 0;
            const read = (suffix: string) => until(`${name} ${suffix}`, () => {
                const failed = join(root, `${name}.failure.json`);
                if (existsSync(failed)) throw new Error(readFileSync(failed, "utf8"));
                const file = join(root, `${name}.${suffix}.json`);
                if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
                if (child.exitCode !== null || child.signalCode !== null) throw new Error(readFileSync(join(root, `${name}.log`), "utf8"));
            });
            const send = (request: object) => {
                const file = join(root, `${name}.request-${++sequence}.json`);
                writeFileSync(`${file}.tmp`, JSON.stringify(request));
                renameSync(`${file}.tmp`, file);
            };
            const ready = read("ready").then(hello => {
                assert.equal(hello.piPackageDir, candidateRuntime.sdkPath);
                assert.equal(hello.piVersion, candidateRuntime.sdkVersion);
                candidateRuntime.verifyPackage(sdkPackage, hello.piVersion);
                assert.equal(hello.sessionId, session.getSessionId());
                return hello;
            });
            return { ready, call(request: object) { send(request); return read(`reply-${sequence}`); }, async close() {
                send({ tool: "quit" }); child.stdin!.end();
                assert.deepEqual(await exited, [0, null]);
            } };
        }
        const legacySnapshot = () => snapshot(legacyDb, agent, registry, name =>
            name === "server-registration-v1.json" || /^(subagents|subagent-launch-admission)(\/|$)/.test(name));
        const startPinned = async () => {
            const child = spawn(process.execPath, [...args(historicalRuntime, agent, transport), "observe"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
            const exits = keep(child);
            const lines = createInterface({ input: child.stdout! });
            let stderr = "";
            child.stderr!.on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
            const next = async () => {
                const [line] = await Promise.race([once(lines, "line", { signal: AbortSignal.timeout(8_000) }), exits.then(() => { throw new Error(stderr); })]);
                return JSON.parse(line);
            };
            const state = verify(historicalRuntime, agent, await next());
            assert.equal(state.pid, child.pid);
            assert.equal(state.subagentManagement.runtimeEpoch, 1);
            assert.match(state.refusal, /launch-authority-refused/);
            observed.pinned = state;
            return { async inspect(id: string) {
                const response = next();
                child.stdin!.write(`${JSON.stringify({ id, detail: true })}\n`);
                return response;
            }, async close() { child.stdin!.end(); assert.deepEqual(await exits, [0, null], stderr); } };
        };

        let legacy = order === "legacy-first" ? await startPinned() : undefined;
        const beforeLegacy = legacy && legacySnapshot();
        if (legacy) {
            const alias = join(sharedRoot, "subagents", "runs");
            mkdirSync(join(sharedRoot, "subagents"), { mode: 0o700, recursive: true });
            symlinkSync(registry, alias);
            const refusal = foreground("aliased-shared-root");
            await assert.rejects(refusal.ready, /shared Subagents require private state directories/);
            const isolated = new DatabaseSync(sharedDb, { readOnly: true });
            try { assert.equal(isolated.prepare("SELECT name FROM sqlite_master WHERE name='shared_subagent_intents_v1'").get(), undefined); }
            finally { isolated.close(); }
            assert.deepEqual(legacySnapshot(), beforeLegacy);
            rmSync(alias);
            observed.aliasRefusedBeforeSubagentJournal = true;
        }
        const owner = foreground("shared-owner");
        const hello = await owner.ready;
        observed.candidateForeground = hello;
        assert.equal(hello.root, sharedRoot);
        const params = { prompt, model: "test/model", clean: true, tools: "read", callback: false, git_clone_workspace: true, skills: [] };
        const launch = { tool: "subagent_spawn", key: "legacy-isolation", params };
        const receipt = await owner.call(launch);
        const id = receipt.details?.runId;
        assert.ok(id, JSON.stringify(receipt));
        await until("worker reached offline model", () => modelRequests === 1 ? true : undefined);
        const db = new DatabaseSync(sharedDb, { readOnly: true });
        st.after(() => db.close());
        const attempt = db.prepare("SELECT data,outcome FROM shared_subagent_attempts_v1 WHERE id=?");
        const original = attempt.get(id)!;
        const proof = JSON.parse(String(original.data));
        workerPid = proof.writerPid;
        assert.equal(proof.capacityOwner.pid, hello.pid);
        assert.equal(proof.bootstrapped, true);
        const meta = join(sharedRoot, "subagents", "runs", id, "meta.json");
        const metaBytes = readFileSync(meta), metaDigest = digest(metaBytes);
        const checkout = join(temp, `pi-embedded-subagent-workspaces-${digest(Buffer.from(sharedRoot))}`, id);
        assert.equal(JSON.parse(metaBytes.toString()).cwd, checkout);
        assert.equal(existsSync(join(checkout, ".git")), true);
        assert.equal(existsSync(join(temp, "pi-better-subagent-workspaces", id)), false);
        if (beforeLegacy) assert.deepEqual(legacySnapshot(), beforeLegacy);
        else assert.equal(existsSync(legacyDb), false);
        legacy ??= await startPinned();
        const legacyWhileLive = legacySnapshot();
        assert.deepEqual(legacyWhileLive.database.subagent_launch_intents, []);
        assert.deepEqual(legacyWhileLive.files.registry.filter(([name]) => name.includes(id)), []);
        const legacyView = await legacy.inspect(id);
        assert.deepEqual(legacyView.rows, []);
        assert.deepEqual(attempt.get(id), original);
        assert.equal(digest(readFileSync(meta)), metaDigest);

        const peer = foreground("shared-peer");
        await peer.ready;
        assert.equal((await peer.call(launch)).details.runId, id);
        const inspect = { tool: "subagent_result", key: "inspect", params: { id } };
        assert.deepEqual(await peer.call(inspect), { id, status: "running", outcome: null, verified: true });
        assert.equal((await peer.call({ tool: "subagent_stop", key: "stop", params: { id } })).status, "requested");
        await until("original owner's terminal receipt", () => attempt.get(id)?.outcome === "killed" ? true : undefined);
        workerPid = undefined;
        for (const client of [owner, peer]) assert.equal((await client.call(inspect)).outcome, "killed");
        assert.deepEqual((await legacy.inspect(id)).rows, []);
        assert.deepEqual(legacySnapshot(), legacyWhileLive);
        assert.equal(modelRequests, 1);
        observed.result = { id, owner: hello.instance, pid: proof.writerPid, checkout, legacyRows: 0, legacyStateUnchanged: true,
            unchangedDuringLegacyStartup: metaDigest, terminalOutcome: "killed", executions: modelRequests };
        await Promise.all([owner.close(), peer.close(), legacy.close()]);
        observed.status = "passed";
    });
});
