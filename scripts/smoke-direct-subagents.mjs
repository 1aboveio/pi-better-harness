import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { userInfo } from "node:os";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { continuationModels, startContinuationModel } from "../packages/pi-better-server/test/support/subagent-offline-model.ts";

// Accept an installed Harness entrypoint or a standalone Subagents entrypoint.
const extension = resolve(process.argv[2]);
const backgroundExtension = process.argv[3] ? resolve(process.argv[3]) : undefined;
assert.ok(existsSync(extension), `Missing installed extension entrypoint ${extension}`);
if (backgroundExtension) assert.ok(existsSync(backgroundExtension), `Missing installed extension entrypoint ${backgroundExtension}`);
const dir = mkdtempSync(join(tmpdir(), "sa-"));
let agentDir = join(dir, "agent");
mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
process.env.PI_OFFLINE = "1";
// The offline fallback must miss even after an earlier install warmed the user's cache.
if (process.platform === "win32") {
    delete process.env.PI_SERVER_RUNTIME_ROOT;
    process.env.LOCALAPPDATA = join(dir, "local");
    mkdirSync(process.env.LOCALAPPDATA);
}
process.env.PATH = [resolve("node_modules/.bin"), process.env.PATH].join(delimiter);
for (const key of ["TMPDIR", "TEMP", "TMP"]) process.env[key] = dir;
const requests = [];
const model = await startContinuationModel(dir, prompt => requests.push(prompt));
// Deep checkout paths can exceed the Unix socket limit even with a private TMPDIR.
const socketParent = realpathSync(process.env.PI_TEST_DIRECT_SOCKET_PARENT ?? dir);
const serverDir = join(socketParent, "s"), absentTransport = join(socketParent, "o");
mkdirSync(serverDir, { mode: 0o700 });
mkdirSync(absentTransport, { mode: 0o700 });
const pipeHash = createHash("sha256").update(userInfo().homedir.toLowerCase()).update("\0").update(serverDir.toLowerCase()).digest("hex");
const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\pi-better-server-" + pipeHash : join(serverDir, "pi-server.sock");
const manifestName = `${process.platform}-${process.arch}.json`;
const directManifest = join(dirname(extension), "runtime-client/artifacts", manifestName);
const manifestPath = existsSync(directManifest) ? directManifest
    : join(dirname(createRequire(extension).resolve("pi-better-subagents/package.json")), "runtime-client/artifacts", manifestName);
assert.ok(existsSync(manifestPath), `Missing installed runtime manifest ${manifestPath}`);
const { build } = JSON.parse(readFileSync(manifestPath, "utf8"));
let managedConnections = 0;
let runtime = "offline";
let submissions = 0;
const connections = new Set();
const probe = createServer(socket => {
    managedConnections++;
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    createInterface({ input: socket }).on("line", line => {
        const { id, type, requiredCapabilities, runtimeRoot } = JSON.parse(line);
        const reply = (data) => socket.write(JSON.stringify({ id, success: true, data }) + "\n");
        const refuse = (error) => socket.write(JSON.stringify({ id, success: false, error }) + "\n");
        if (type === "hello" && runtime === "offline") return refuse("runtime-unhealthy: hello timed out");
        if (type === "hello") {
            const capabilities = ["runtime-status-v1", "runtime-state-v1", "runtime-subscriptions-v1", "runtime-catalog-v1"];
            if (runtime !== "catalog only") capabilities.push("runtime-subagent-launch-v1");
            if (runtime !== "catalog only" && runtime !== "old launch host") capabilities.push("runtime-subagent-foreground-model-view-v1");
            if (runtime === "launch offline" && requiredCapabilities?.includes("runtime-subagent-launch-v1")) {
                return refuse("runtime-unhealthy: hello timed out");
            }
            if (requiredCapabilities?.some(capability => !capabilities.includes(capability))) {
                return refuse("capability-mismatch: required runtime capability is unavailable");
            }
            return reply({ instanceId: "smoke", agentDir: runtimeRoot, protocolVersion: 1,
                build, nodeVersion: build.nodeVersion, capabilities });
        }
        if (type === "runtime_get_status") return reply({ instanceId: "smoke", agentDir: realpathSync(agentDir), serverDir });
        if (type === "runtime_bind_catalog_host" || type === "runtime_register_catalog") return reply({});
        if (type === "runtime_subscribe" || type === "runtime_get_snapshot") return reply({ instanceId: "smoke",
            status: "ready", seq: 1, scopeRevision: "1", totalMatching: 0, rows: [] });
        if (type !== "runtime_launch_subagent") return refuse("Unsupported fixture request");
        submissions++;
        if (runtime === "lost receipt") return socket.destroy();
        if (runtime === "refused") return refuse("runtime-unavailable: launch denied by policy");
        if (runtime === "partial batch") {
            const receipt = { status: "partial", launched: [{ job: 1, name: "reviewer", id: "managed-first" }],
                failed: [{ job: 2, name: "explorer", reason: "fixture admission refused" }], skipped: [] };
            return reply({ details: receipt, structuredContent: receipt, content: [{ type: "text", text: "Partial Managed receipt" }] });
        }
        return reply({ content: [{type: "text", text: "Managed receipt"}], details: { launched: true, runId: "managed-fixture" } });
    });
});
await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(socketPath, resolve); });
const registration = join(agentDir, "server-registration-v1.json");
writeFileSync(registration, JSON.stringify({ version: 1, agentDir: realpathSync(agentDir), serverDir }));
let session;
async function waitFor(check) {
    const deadline = Date.now() + 60000;
    while (!await check()) {
        assert.ok(Date.now() < deadline, "Timed out waiting for Direct worker evidence");
        await delay(100);
    }
}
try {
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "test", defaultModel: "model",
        piBetterHarness: { runtime: { executionMode: "direct" }, subagents: { executionMode: "inherit" } } }));
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
    const { createAgentSession, createEventBus, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    let eventBus, manager;
    async function bindSession() {
        eventBus = createEventBus();
        const settingsManager = SettingsManager.create(dir, agentDir);
        const loader = new DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, eventBus, noExtensions: true,
            additionalExtensionPaths: [extension, ...(backgroundExtension ? [backgroundExtension] : [])], noSkills: true, noContextFiles: true });
        await loader.reload();
        assert.deepEqual(loader.getExtensions().errors, []);
        manager = SessionManager.create(dir, dir);
        ({ session } = await createAgentSession({ cwd: dir, agentDir, settingsManager, sessionManager: manager, resourceLoader: loader }));
        await session.bindExtensions({ mode: "rpc" });
    }
    async function bindMode(label, mode, transport) {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        session.dispose();
        agentDir = join(dir, label);
        process.env.PI_CODING_AGENT_DIR = agentDir;
        mkdirSync(agentDir);
        writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "test", defaultModel: "model",
            piBetterHarness: { subagents: { executionMode: mode }, backgroundTasks: { executionMode: "direct" } } }));
        writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
        writeFileSync(join(agentDir, "server-registration-v1.json"), JSON.stringify(transport
            ? { version: 1, agentDir: realpathSync(agentDir), serverDir: transport } : {}));
        await bindSession();
    }
    await bindSession();
    assert.equal(session.model?.provider, "test");
    const call = async (name, params, signal) => {
        const runner = session.extensionRunner;
        const tool = runner.getAllRegisteredTools().find(item => item.definition.name === name)?.definition;
        assert.ok(tool, name);
        const result = await tool.execute(randomUUID(), params, signal, undefined, runner.createContext());
        assert.ok(!result.isError, JSON.stringify(result));
        return result;
    };
    assert.deepEqual((await call("subagent_settings", {})).details.runtimeMode,
        { requestedMode: "inherit", effectiveMode: "direct", source: "global" });
    assert.match(JSON.stringify(await call("agents_catalog", { action: "list" })), /role\.explorer/);
    const options = { model: "test/model", thinking: "off", tools: "read", skills: [], isolation: false };
    await assert.rejects(() => call("subagent_spawn", { ...options, session_id: "prior", prompt: "Resume." }), /continuation requires Managed/);
    if (process.platform === "win32") {
        await assert.rejects(() => call("subagent_spawn", { ...options, sandbox: true, prompt: "Require confinement." }), /sandbox unavailable/i);
    }
    if (backgroundExtension) {
        const marker = join(dir, "bridge-command-launches.txt");
        const command = { shell: false, argv: [process.execPath, "-e",
            `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`], callback: false };
        const ordinary = await call("bg_task_spawn", command);
        assert.equal(ordinary.details.executionMode, "direct");
        await waitFor(async () => (await call("bg_task_status", { id: ordinary.details.id })).content[0].text.includes("succeeded"));
        const refusedPrompt = "This worker must never begin.";
        const digest = prompt => createHash("sha256").update(prompt).digest("hex");
        const before = await call("subagent_list", { source: "direct" });
        await assert.rejects(() => call("subagent_spawn", { ...options, prompt: refusedPrompt,
            tools: "read,bg_task_spawn,bg_task_status,bg_task_log,wait_for_operations,acknowledge_operation_result" }),
        /Run ordinary background work in the owning foreground session, or select Managed Subagents and Background Tasks/);
        assert.deepEqual(await call("subagent_list", { source: "direct" }), before);
        assert.ok(!existsSync(join(dir, `request-${digest(refusedPrompt)}.json`)));
        for (const [name, args] of [
            ["bg_task_spawn", command],
            ["wait_for_operations", { task_ids: [ordinary.details.id], continuation_note: "Wait from the worker" }],
        ]) {
            const prompt = `Try the worker operation ${name}.`;
            const key = digest(prompt);
            const toolCallId = `attempt-${name}`;
            writeFileSync(join(dir, `control-${key}.json`), JSON.stringify({ captureToolExchange: true }));
            writeFileSync(join(dir, `tool-call-${key}.json`), JSON.stringify({ id: toolCallId, name, arguments: args }));
            const worker = await call("subagent_spawn", { ...options, prompt, callback: false });
            const resultPath = join(dir, `tool-results-${key}.json`);
            await waitFor(async () => {
                const status = (await call("subagent_result", { id: worker.details.runId })).details.status;
                assert.doesNotMatch(status ?? "", /failed|parked|lost|cancelled/);
                return status === "completed";
            });
            const loadout = JSON.parse(readFileSync(join(dir, `tool-loadout-${key}.json`), "utf8"));
            assert.match(JSON.stringify(loadout.system), /Direct Subagents cannot use the worker operation bridge.*owning foreground session.*Managed Subagents and Background Tasks/);
            for (const tool of ["bg_task_spawn", "bg_task_watch", "wait_for_operations", "acknowledge_operation_result", "report_assignment_result"]) {
                assert.ok(!loadout.toolNames.includes(tool), `Direct worker advertised ${tool}`);
            }
            const { toolResponses } = JSON.parse(readFileSync(resultPath, "utf8"));
            assert.equal(toolResponses.length, 1);
            assert.equal(toolResponses[0].tool_call_id, toolCallId);
            assert.match(JSON.stringify(toolResponses[0].content), /not found|unknown tool|not available/i);
        }
        assert.equal(readFileSync(marker, "utf8"), "ran\n", "Worker operation replayed the foreground command");
        assert.equal(managedConnections, 0, "Direct worker operation reached the Managed socket");
        assert.ok(!existsSync(join(agentDir, "background-tool-admission")));
        assert.ok(!existsSync(join(agentDir, "subagent-launch-admission")));
        assert.ok(!existsSync(join(agentDir, "operation-coordinator.sqlite")));
        console.log("Installed Direct workers refused bridge admission and attempted spawn/wait without Managed contact, parking, or replay", backgroundExtension);
    }
    const batch = await call("subagent_spawn_batch", { shared: options,
        jobs: ["explorer", "reviewer"].map(role => ({ role, prompt: "Return the deterministic answer." })) });
    assert.equal(batch.details.launched.length, 2, JSON.stringify(batch));
    assert.equal(batch.details.executionMode, "direct");
    assert.equal(batch.details.requestedExecutionMode, "direct");
    assert.deepEqual(batch.structuredContent, batch.details);
    for (const {id} of batch.details.launched) {
        await waitFor(async () => {
            const result = await call("subagent_result", { id });
            assert.doesNotMatch(result.content[0].text, / · failed · /);
            return /INITIAL ANSWER/.test(result.content[0].text) && result.details.status === "completed";
        });
        assert.match(JSON.stringify(await call("subagent_output", { id })), /INITIAL ANSWER/);
    }
    await waitFor(() => manager.getBranch().some(entry => entry.type === "custom_message" && entry.customType === "background-completion-batch" && JSON.stringify(entry).includes(batch.details.launched[0].id)));
    const prompt = "Wait for Direct cancellation.";
    const key = createHash("sha256").update(prompt).digest("hex");
    writeFileSync(join(dir, "control-" + key + ".json"), JSON.stringify({ sleepMs: 90000 }));
    const slow = await call("subagent_spawn", { ...options, prompt, callback: false });
    await waitFor(() => existsSync(join(dir, "request-" + key + ".json")));
    const settingsPath = join(agentDir, "settings.json");
    const saved = JSON.parse(readFileSync(settingsPath));
    saved.piBetterHarness.subagents.executionMode = "managed";
    writeFileSync(settingsPath, JSON.stringify(saved));
    await call("subagent_stop", { id: slow.details.runId });
    assert.equal((await call("subagent_result", { id: slow.details.runId })).details.status, "cancelled");
    assert.equal(managedConnections, 0, "Direct operations must not connect to a registered daemon");
    assert.ok(!existsSync(join(agentDir, "subagent-launch-admission")));
    const invalid = i => ({ prompt: `Direct failed start ${i}`, git_clone_workspace: true });
    await assert.rejects(() => call("subagent_spawn_batch", { shared: options,
        jobs: Array.from({ length: 7 }, (_, i) => invalid(i)) }), /Batch of 7 jobs exceeds available capacity/);
    const burstJobs = Array.from({ length: 160 }, (_, i) => invalid(i));
    const admittedPrompt = "Direct launch-available backfill";
    burstJobs[1] = { prompt: admittedPrompt };
    const burstStart = performance.now();
    const burst = await call("subagent_spawn_batch", { shared: { ...options, callback: false }, jobs: burstJobs, onCapacity: "launch-available" });
    const { launched, failed, skipped } = burst.details;
    assert.deepEqual(launched.map(job => job.job), [2]);
    assert.ok(failed.length > 0 && failed.every(job => /Choose either live checkout/.test(job.reason)));
    assert.ok(skipped.length > 0);
    assert.equal(launched.length + failed.length + skipped.length, burstJobs.length);
    assert.ok(launched.length + failed.length <= 32 + Math.ceil((performance.now() - burstStart) * 12 / 1000));
    assert.match(burst.content[0].text, /launch rate capacity reached.*Retry after/);
    await waitFor(async () => (await call("subagent_result", { id: launched[0].id })).details.status === "completed");
    assert.equal(requests.filter(value => value === admittedPrompt).length, 1);
    assert.equal(managedConnections, 0);
    console.log("Direct launch pressure", JSON.stringify({ launched: launched.length, failed: failed.length, skipped: skipped.length }));
    const directRunIds = async () => (await call("subagent_list", { source: "direct", limit: 10, max_bytes: 4096 })).content[0].text.match(/sa_[a-z0-9]+_[a-z0-9]+/g);
    assert.equal((await call("subagent_settings", {})).details.executionMode, "direct");
    await bindMode("managed-unavailable", "managed", serverDir);
    await assert.rejects(() => call("subagent_spawn", { ...options, prompt: "Refuse unavailable explicit Managed." }), /hello timed out/);
    await bindMode("managed-invalid", "managed");
    await assert.rejects(() => call("subagent_spawn", { ...options, prompt: "Refuse managed admission." }), /registration/i);
    await bindMode("auto-invalid", "auto");
    assert.deepEqual((await call("subagent_settings", {})).details.runtimeMode,
        { requestedMode: "auto", effectiveMode: "auto", source: "component" });
    const spawn = (prompt = "Return the deterministic answer.") => call("subagent_spawn", { ...options, prompt, callback: false });
    await assert.rejects(spawn, /registration/i);
    await bindMode("auto-offline", "auto", absentTransport);
    const beforeRefusedRuns = await directRunIds();
    await assert.rejects(() => call("subagent_spawn", { ...options, session_id: "prior", prompt: "Resume." }), /continuation requires Managed/);
    await assert.rejects(() => call("subagent_spawn_batch", { shared: { ...options, allow_nested: true }, jobs: [{ prompt: "Nested job." }] }), /Nested delegation requires Managed/);
    await assert.rejects(() => call("subagent_spawn", { ...options, workflow: { runId: "inactive", step: "1" } }), /Durable workflow assignments require Managed/);
    await assert.rejects(() => call("subagent_spawn", { ...options, prompt: "Cancelled." }, AbortSignal.abort()), /abort/i);
    if (process.platform === "win32") {
        await assert.rejects(() => call("subagent_spawn", { ...options, sandbox: true, prompt: "Auto must honor required confinement." }), /sandbox unavailable/i);
    }
    const policyChannel = "pi-better-sandbox:policy";
    eventBus.emit(policyChannel, { state: "enabled", permissions: { enabled: true, commands: false, network: false,
        projectFiles: "read", outsideProject: "off", storedCredentials: "off" } });
    await assert.rejects(() => spawn("Forbidden by the Main sandbox."), /Main sandbox profile disables commands/);
    eventBus.emit(policyChannel, { state: "inactive" });
    const unsafeAdmission = join(agentDir, "subagent-launch-admission");
    writeFileSync(unsafeAdmission, "not an admission directory");
    await assert.rejects(spawn, /Unsafe launch admission directory/);
    rmSync(unsafeAdmission);
    assert.deepEqual(await directRunIds(), beforeRefusedRuns);
    assert.match(JSON.stringify(await call("agents_catalog", { action: "list" })), /role\.explorer/);
    const fallback = await spawn();
    assert.equal(fallback.details.executionMode, "direct");
    assert.equal(fallback.details.requestedExecutionMode, "auto");
    assert.equal(fallback.details.fallback.stage, "runtime-cache-miss");
    assert.equal(fallback.details.fallback.admission, "not-submitted");
    assert.equal(fallback.details.fallback.reason, "infrastructure-unavailable");
    await waitFor(async () => (await call("subagent_result", { id: fallback.details.runId })).details.status === "completed");
    assert.match((await call("subagent_list", {})).content[0].text, new RegExp(fallback.details.runId));
    assert.equal(submissions, 0);
    const batchParams = { shared: options, jobs: [
        { role: "reviewer", prompt: "Return the deterministic answer." },
        { role: "explorer", prompt: "Return the deterministic answer." },
    ] };
    const autoBatch = await call("subagent_spawn_batch", batchParams);
    assert.equal(autoBatch.details.executionMode, "direct");
    assert.equal(autoBatch.details.fallback.stage, "runtime-cache-miss");
    assert.equal(autoBatch.details.launched.length, 2);
    assert.deepEqual(autoBatch.structuredContent, autoBatch.details);
    for (const {id} of autoBatch.details.launched) {
        await waitFor(async () => (await call("subagent_result", { id })).details.status === "completed");
    }
    assert.equal(submissions, 0);
    assert.equal((await call("subagent_result", { id: fallback.details.runId })).details.status, "completed");
    for (const id of [fallback.details.runId, ...autoBatch.details.launched.map(run => run.id)]) {
        assert.ok((await directRunIds()).includes(id), `Direct run ${id} is missing from the foreground list`);
    }
    runtime = "catalog only";
    await bindMode("auto-managed", "auto", serverDir);
    const beforeManaged = await directRunIds();
    await assert.rejects(() => call("subagent_spawn", { ...options, workflow: { runId: "inactive", step: "1" } }), /No active workflow authorized/);
    await assert.rejects(() => call("subagent_spawn_batch", batchParams), /capability-mismatch/);
    runtime = "launch offline";
    await assert.rejects(() => call("subagent_spawn_batch", batchParams), /hello timed out/);
    assert.equal(submissions, 0);
    runtime = "old launch host";
    await assert.rejects(() => call("subagent_spawn_batch", batchParams), /runtime cannot use the foreground model view.*No child was started/);
    assert.equal(submissions, 0, "An incompatible catalog launch must stop before Managed submission");
    assert.deepEqual(await directRunIds(), beforeManaged, "An incompatible catalog launch must not start Direct workers");
    const managed = await spawn();
    assert.equal(managed.details.runId, "managed-fixture");
    assert.equal(managed.details.executionMode, "managed");
    runtime = "refused";
    await assert.rejects(() => spawn("Managed policy refusal control."), /launch denied by policy/);
    runtime = "lost receipt";
    await assert.rejects(() => spawn("Lost managed receipt control."), /outcome_unknown/);
    assert.equal(submissions, 3);
    assert.deepEqual(await directRunIds(), beforeManaged, "A managed refusal or lost receipt must not launch Direct");
    assert.deepEqual(requests.filter(prompt => ["Managed policy refusal control.", "Lost managed receipt control.",
        "Forbidden by the Main sandbox."].includes(prompt)), []);
    runtime = "partial batch";
    const partial = await call("subagent_spawn_batch", batchParams);
    assert.deepEqual(partial.details.launched.map(job => job.id), ["managed-first"]);
    assert.equal(partial.structuredContent.executionMode, "managed");
    assert.equal(partial.details.fallback, undefined);
    assert.equal(submissions, 4);
    assert.deepEqual(await directRunIds(), beforeManaged, "A partial Managed batch must not launch Direct");
    console.log("Direct workers and auto routing passed: fallback, old host catalog refusal, Managed batch, policy refusal and lost receipt.", extension);
} finally {
    await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session?.dispose();
    await model.close();
    for (const socket of connections) socket.destroy();
    await new Promise(resolve => probe.close(resolve));
    // These may live outside the fixture directory when an alternate parent is supplied.
    if (socketParent !== realpathSync(dir)) {
        rmSync(serverDir, { recursive: true, force: true });
        rmSync(absentTransport, { recursive: true, force: true });
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
