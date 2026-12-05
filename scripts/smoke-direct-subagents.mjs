import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { userInfo } from "node:os";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { continuationModels, startContinuationModel } from "../packages/pi-better-server/test/support/subagent-offline-model.ts";

// Accept an installed Harness entrypoint or a standalone Subagents entrypoint.
const extension = resolve(process.argv[2]);
const backgroundExtension = process.argv[3] ? resolve(process.argv[3]) : undefined;
const dir = mkdtempSync(join(tmpdir(), "direct-smoke-"));
const agentDir = join(dir, "agent");
mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
process.env.PI_OFFLINE = "1";
process.env.PATH = [resolve("node_modules/.bin"), process.env.PATH].join(delimiter);
for (const key of ["TMPDIR", "TEMP", "TMP"]) process.env[key] = dir;
const model = await startContinuationModel(dir);
const serverDir = realpathSync(dir);
const pipeHash = createHash("sha256").update(userInfo().homedir.toLowerCase()).update("\0").update(serverDir.toLowerCase()).digest("hex");
const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\pi-better-server-" + pipeHash : join(serverDir, "pi-server.sock");
let managedConnections = 0;
let runtime = "offline";
let submissions = 0;
const connections = new Set();
const probe = createServer(socket => {
    managedConnections++;
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    createInterface({ input: socket }).on("line", line => {
        const { id, type, requiredCapabilities } = JSON.parse(line);
        const reply = (data) => socket.write(JSON.stringify({ id, success: true, data }) + "\n");
        const refuse = (error) => socket.write(JSON.stringify({ id, success: false, error }) + "\n");
        if (type === "hello" && runtime === "offline") return refuse("runtime-unavailable: fixture offline");
        if (type === "hello" && runtime === "catalog only" && requiredCapabilities.includes("runtime-subagent-launch-v1")) {
            return refuse("capability-mismatch: required runtime capability is unavailable");
        }
        if (type === "hello") return reply({ instanceId: "smoke", capabilities: [] });
        if (type === "runtime_bind_catalog_host" || type === "runtime_register_catalog") return reply({});
        if (type !== "runtime_launch_subagent") return refuse("Unsupported fixture request");
        submissions++;
        if (runtime === "lost receipt") return socket.destroy();
        if (runtime === "refused") return refuse("Launch denied by policy");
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
        piBetterHarness: { subagents: { executionMode: "direct" }, backgroundTasks: { executionMode: "direct" } } }));
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
    const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const settingsManager = SettingsManager.create(dir, agentDir);
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noExtensions: true,
        additionalExtensionPaths: [extension, ...(backgroundExtension ? [backgroundExtension] : [])], noSkills: true, noContextFiles: true });
    await loader.reload();
    const manager = SessionManager.create(dir, dir);
    ({ session } = await createAgentSession({ cwd: dir, agentDir, settingsManager, sessionManager: manager, resourceLoader: loader }));
    await session.bindExtensions({ mode: "rpc" });
    const runner = session.extensionRunner;
    const ctx = runner.createContext();
    assert.equal(session.model?.provider, "test");
    const call = async (name, params, signal) => {
        const tool = runner.getAllRegisteredTools().find(item => item.definition.name === name)?.definition;
        assert.ok(tool, name);
        const result = await tool.execute(randomUUID(), params, signal, undefined, ctx);
        assert.ok(!result.isError, JSON.stringify(result));
        return result;
    };
    assert.equal((await call("subagent_settings", {})).details.executionMode, "direct");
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
    assert.equal((await call("subagent_settings", {})).details.executionMode, "managed");
    writeFileSync(registration, "{}");
    await assert.rejects(() => call("subagent_spawn", { ...options, prompt: "Refuse managed admission." }), /registration/i);
    delete saved.piBetterHarness.subagents.executionMode;
    writeFileSync(settingsPath, JSON.stringify(saved));
    assert.equal((await call("subagent_settings", {})).details.executionMode, "auto");
    const spawn = () => call("subagent_spawn", { ...options, prompt: "Return the deterministic answer.", callback: false });
    await assert.rejects(spawn, /registration/i);
    writeFileSync(registration, JSON.stringify({ version: 1, agentDir: realpathSync(agentDir), serverDir }));
    await assert.rejects(() => call("subagent_spawn", { ...options, session_id: "prior", prompt: "Resume." }), /continuation requires Managed/);
    await assert.rejects(() => call("subagent_spawn", { ...options, prompt: "Cancelled." }, AbortSignal.abort()), /abort/i);
    assert.match(JSON.stringify(await call("agents_catalog", { action: "list" })), /role\.explorer/);
    const fallback = await spawn();
    assert.equal(fallback.details.executionMode, "direct");
    await waitFor(async () => (await call("subagent_result", { id: fallback.details.runId })).details.status === "completed");
    assert.match((await call("subagent_list", {})).content[0].text, new RegExp(fallback.details.runId));
    assert.equal(submissions, 0);
    runtime = "catalog only";
    const autoBatch = await call("subagent_spawn_batch", { shared: options, jobs: [
        { role: "reviewer", prompt: "Return the deterministic answer." },
        { role: "explorer", prompt: "Return the deterministic answer." },
    ] });
    assert.equal(autoBatch.details.executionMode, "direct");
    assert.equal(autoBatch.details.launched.length, 2);
    for (const {id} of autoBatch.details.launched) {
        await waitFor(async () => (await call("subagent_result", { id })).details.status === "completed");
    }
    assert.equal(submissions, 0);
    runtime = "online";
    assert.equal((await spawn()).details.runId, "managed-fixture");
    runtime = "refused";
    await assert.rejects(spawn, /Launch denied by policy/);
    runtime = "lost receipt";
    await assert.rejects(spawn, /outcome_unknown/);
    assert.equal(submissions, 3);
    assert.equal((await call("subagent_result", { id: fallback.details.runId })).details.status, "completed");
    assert.match((await call("subagent_list", { source: "direct" })).content[0].text, new RegExp(fallback.details.runId));
    console.log("Direct workers and auto routing passed: single and batch fallback, recovery, policy refusal and lost receipt.", extension);
} finally {
    await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session?.dispose();
    await model.close();
    for (const socket of connections) socket.destroy();
    await new Promise(resolve => probe.close(resolve));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
