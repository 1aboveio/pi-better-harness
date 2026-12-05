import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { continuationModels, startContinuationModel } from "./subagent-offline-model.mts";

// One installed package, one foreground session, and a separate agent for status.
const [entry, subagents, agent, policy, workspace, mode] = process.argv.slice(2);
const baseline = process.argv.includes("--baseline");
const registration = "server-registration-v1.json";
const phase = "runtime-cache-root";
const cacheRefusal = /untrusted Allow access mask 0x1201bf/i;
const runtimeClient = resolve(subagents, "runtime-client/src/runtime");
const { ensureWindowsDirectory } = await import(pathToFileURL(join(runtimeClient, "windows-directory.mjs")));
ensureWindowsDirectory(agent);
const temp = join(workspace, "temp");
mkdirSync(temp);
Object.assign(process.env, { PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_BETTER_CALLBACK_BATCH_MS: "50",
    LOCALAPPDATA: policy, TEMP: temp, TMP: temp, TMPDIR: temp,
    PATH: [resolve("node_modules/.bin"), process.env.PATH].join(delimiter) });
for (const name of ["PI_SERVER_RUNTIME_ROOT", "PI_SERVER_DIR", "PI_SERVER_COMMAND", "PI_SUBAGENT_DURABLE_DIR"]) delete process.env[name];

function assertNoAdmission(root) {
    for (const name of ["subagent-launch-admission", "server/daemon.log", "server/daemon-owner"]) {
        assert.equal(existsSync(join(root, name)), false, `${root}: unexpected ${name}`);
    }
    assert.equal(existsSync(join(temp, "pi-better-subagents/runs")), false, "Managed registry must have no runs");
}

if (mode === "auto") {
    if (process.argv.includes("--doctor")) {
        const doctor = spawnSync(process.execPath, [resolve("node_modules/pi-better-harness/bin/pi-better-doctor.mjs"), "--json"], {
            env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" }, encoding: "utf8", timeout: 30_000, windowsHide: true,
        });
        if (doctor.error) throw doctor.error;
        assert.equal(doctor.status, 0, doctor.stderr);
        const report = JSON.parse(doctor.stdout);
        const rejected = report.checks.filter(check => check.stage === "cache" && check.reason === "untrusted-allow");
        assert.deepEqual(rejected.map(check => check.id), ["cache.local-app-data-cache", "cache.agent-cache", "cache.programs-cache"]);
        for (const check of rejected) {
            assert.equal(check.evidence.rightsMask, "0x1201bf");
            assert.ok(report.primaryBlockers.includes(check.id));
        }
        assert.equal(report.checks.find(check => check.id === "auto.fallback")?.reason, "no-launch-receipt");
        assert.deepEqual(readdirSync(agent), [], "Passive Doctor must not register or populate the agent");
        console.log("Runtime Doctor matched the three corporate cache refusals without starting a runtime");
    }
    const statusAgent = agent + "-status";
    const status = spawnSync(process.execPath, [join(runtimeClient, "status-cli.mjs")], {
        env: { ...process.env, PI_CODING_AGENT_DIR: statusAgent }, encoding: "utf8", timeout: 30_000, windowsHide: true,
    });
    console.log("Managed-only status", JSON.stringify({ exit: status.status, error: status.stderr }));
    if (status.error) throw status.error;
    assert.equal(status.status, 1, status.stderr);
    assert.match(status.stderr, /no usable Windows runtime root/i);
    assert.equal((status.stderr.match(new RegExp(cacheRefusal.source, "gi")) ?? []).length, 3, status.stderr);
    assertNoAdmission(statusAgent);
}

const requests = [];
const model = await startContinuationModel(workspace, prompt => {
    if (prompt.startsWith("Output the fixture answer for ") || prompt.startsWith("Unsafe shared state control")) requests.push(prompt);
});
let session, failed = false;
async function waitFor(check, label) {
    const deadline = Date.now() + 60_000;
    while (!await check()) {
        assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
        await delay(100);
    }
}
try {
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "test", defaultModel: "model",
        ...(mode === "direct" ? { piBetterHarness: { subagents: { executionMode: mode } } } : {}) }));
    writeFileSync(join(agent, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
    const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const settingsManager = SettingsManager.create(workspace, agent);
    const loader = new DefaultResourceLoader({ cwd: workspace, agentDir: agent, settingsManager, noExtensions: true,
        additionalExtensionPaths: [resolve(entry)], noSkills: true, noContextFiles: true });
    await loader.reload();
    const manager = SessionManager.create(workspace, workspace);
    ({ session } = await createAgentSession({ cwd: workspace, agentDir: agent, settingsManager, sessionManager: manager, resourceLoader: loader }));
    await session.bindExtensions({ mode: "rpc" });
    assert.equal(session.model?.provider, "test");
    const runner = session.extensionRunner;
    const ctx = runner.createContext();
    async function call(name, params) {
        const tool = runner.getAllRegisteredTools().find(item => item.definition.name === name)?.definition;
        assert.ok(tool, `Missing registered tool ${name}`);
        return tool.execute(randomUUID(), params, undefined, undefined, ctx);
    }
    assert.equal((await call("subagent_settings", {})).details.executionMode, mode);
    assert.equal(existsSync(join(agent, registration)), false, "Public launch must start with no registered runtime");
    const options = { model: "test/model", thinking: "off", tools: "read", skills: [], isolation: false, callback: true };
    if (mode === "auto" && !baseline) {
        const manifest = resolve(runtimeClient, "../../artifacts/win32-x64.json");
        const saved = manifest + ".fixture-backup";
        const unsafe = join(agent, "runtime-read-repair");
        // Missing installation data forces a refusal before runtimeRoot can register a transport.
        renameSync(manifest, saved);
        try {
            symlinkSync(workspace, unsafe, "junction");
            try {
                await assert.rejects(() => call("subagent_spawn", { ...options, prompt: "Unsafe shared state control before registration" }),
                    /runtime-read-repair.*reparse point/i);
                assert.equal(existsSync(join(agent, registration)), false);
                assertNoAdmission(agent);
                const registry = join(temp, "pi-better-subagents");
                assert.ok(!existsSync(registry) || !readdirSync(registry).some(name => name.startsWith("direct-")),
                    "Refused launch must not allocate a Direct owner");
                console.log("Unsafe shared state refused before registration", JSON.stringify({ package: entry, mode, path: unsafe, manifest }));
            } finally { rmSync(unsafe); }
        } finally { renameSync(saved, manifest); }
    }
    const prompts = [];
    const ids = [];
    for (const name of mode === "auto" ? ["subagent_spawn", "subagent_spawn_batch"] : ["subagent_spawn"]) {
        const jobs = (name === "subagent_spawn" ? ["single"] : ["batch-first", "batch-second"])
            .map(job => ({ name: job, prompt: `Output the fixture answer for ${job}.` }));
        let receipt;
        try {
            receipt = await call(name, jobs.length === 1 ? { ...options, ...jobs[0] } : { shared: options, jobs });
            if (receipt.isError) throw new Error(JSON.stringify(receipt));
        } catch (error) {
            console.error("Public launch failure", JSON.stringify({ package: entry, mode, name, error: String(error) }));
            if (!baseline || mode !== "auto" || !cacheRefusal.test(String(error))) throw error;
            assertNoAdmission(agent);
            continue;
        }
        const launched = jobs.length === 1 ? [receipt.details.runId] : receipt.details.launched.map(job => job.id);
        console.log("Public launch receipt", JSON.stringify({ package: entry, mode, name, details: receipt.details }));
        if (!baseline || mode === "auto") assert.equal(receipt.details.executionMode, "direct");
        if (!baseline) {
            if (jobs.length > 1) assert.deepEqual(receipt.structuredContent, receipt.details);
            assert.equal(receipt.details.requestedExecutionMode, mode);
            assert.deepEqual(receipt.details.runtimeMode, mode === "auto"
                ? { requestedMode: "inherit", effectiveMode: "auto", source: "default" }
                : { requestedMode: "direct", effectiveMode: "direct", source: "component" });
            assert.deepEqual(receipt.details.executionCapabilities, { durableContinuation: false, durableAssignments: false, workerWaits: false, nestedDelegation: false });
            if (mode === "auto") {
                assert.equal(receipt.details.fallback.stage, phase);
                assert.equal(receipt.details.fallback.reason, "infrastructure-unavailable");
                assert.equal(receipt.details.fallback.admission, "not-submitted");
                assert.equal((receipt.details.fallback.message.match(new RegExp(cacheRefusal.source, "gi")) ?? []).length, 3);
            } else assert.equal(receipt.details.fallback, undefined);
        }
        assert.equal(launched.length, jobs.length);
        assert.ok(launched.every(id => typeof id === "string"));
        ids.push(...launched);
        prompts.push(...jobs.map(job => job.prompt));
        for (const id of launched) {
            await waitFor(async () => {
                const result = await call("subagent_result", { id });
                assert.notEqual(result.details?.status, "failed", JSON.stringify(result));
                return result.details?.status === "completed" && /INITIAL ANSWER/.test(result.content[0].text);
            }, `completed result ${id}`);
            assert.match(JSON.stringify(await call("subagent_output", { id })), /INITIAL ANSWER/);
            await waitFor(() => manager.getBranch().some(event => event.type === "custom_message" &&
                event.customType === "background-completion-batch" && JSON.stringify(event).includes(id)), `completion callback ${id}`);
        }
    }
    assertNoAdmission(agent);
    assert.equal(existsSync(join(agent, registration)), mode === "auto", "Direct must not attempt managed startup");
    const registry = join(temp, "pi-better-subagents");
    const attempts = existsSync(registry) ? readdirSync(registry).filter(name => name.startsWith("direct-"))
        .flatMap(name => {
            const runs = join(registry, name, "runs");
            return existsSync(runs) ? readdirSync(runs).map(id => JSON.parse(readFileSync(join(runs, id, "meta.json"), "utf8"))) : [];
        }) : [];
    assert.deepEqual(attempts.map(run => run.id).sort(), ids.toSorted());
    assert.equal(new Set(attempts.map(run => run.pid)).size, ids.length);
    assert.ok(attempts.every(run => run.pid > 0 && !run.management));
    assert.deepEqual(requests.toSorted(), prompts.toSorted(), "Expected exactly one loopback request per job and no extra workers");
    console.log("Worker and callback evidence", JSON.stringify({ package: entry, mode, result: "completed", ids,
        pids: attempts.map(run => run.pid), loopbackRequests: requests.length, managedAdmission: false }));

    if (mode === "auto" && !baseline) {
        // State is shared with managed launches even though cache installation failed.
        const unsafe = join(agent, "runtime-read-repair");
        symlinkSync(workspace, unsafe, "junction");
        try {
            await assert.rejects(() => call("subagent_spawn", { ...options, prompt: "Unsafe shared state control" }), /runtime-read-repair.*reparse point/i);
        } finally { rmSync(unsafe); }
        assert.equal(requests.length, ids.length);
        assertNoAdmission(agent);
        console.log("Unsafe shared state refused", JSON.stringify({ package: entry, mode, path: unsafe }));
    }
} catch (error) {
    failed = true;
    console.error("Corporate fixture failed", JSON.stringify({ package: entry, mode }), error);
    throw error;
} finally {
    try {
        await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        session?.dispose();
    } catch (error) {
        console.error("Corporate fixture session cleanup failed", error);
        if (!failed) process.exitCode = 1;
    } finally { await model.close(); }
}
