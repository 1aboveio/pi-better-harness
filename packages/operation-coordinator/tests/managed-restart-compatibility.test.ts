import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openStore } from "../index.ts";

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

    for (const scenario of ["empty", "compatible", "unsupported", "foreign"] as const) await t.test(scenario, async st => {
        const root = join(scratch, scenario), agent = join(root, "agent"), temp = join(root, "tmp");
        const transport = join(root, "server"), registry = join(temp, "pi-better-subagents");
        mkdirSync(agent, { recursive: true, mode: 0o700 });
        mkdirSync(registry, { recursive: true, mode: 0o700 });
        const path = join(agent, "operation-coordinator.sqlite");
        const run = (source: string) => {
            const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), driver, source, dependencies, agent, transport], {
                cwd: root, timeout: 10_000, encoding: "utf8",
                env: { PATH: process.env.PATH, HOME: root, TMPDIR: temp, PI_CODING_AGENT_DIR: agent,
                    TSX_DISABLE_CACHE: "1", NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE },
            });
            assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`);
            const probe = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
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
        const attempts = scenario === "empty" ? [] : [attempt(id, scenario === "unsupported" ? "unsupported" : "prepared")];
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
