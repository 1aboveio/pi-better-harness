import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { continuationModels, startContinuationModel } from "../packages/pi-better-server/test/support/subagent-offline-model.ts";

// Accept an installed Harness entrypoint or a standalone Subagents entrypoint.
const extension = resolve(process.argv[2]);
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
const probe = createServer(socket => { managedConnections++; socket.destroy(); });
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
        piBetterHarness: { subagents: { executionMode: "direct" } } }));
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
    const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const settingsManager = SettingsManager.create(dir, agentDir);
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noExtensions: true,
        additionalExtensionPaths: [extension], noSkills: true, noContextFiles: true });
    await loader.reload();
    const manager = SessionManager.create(dir, dir);
    ({ session } = await createAgentSession({ cwd: dir, agentDir, settingsManager, sessionManager: manager, resourceLoader: loader }));
    await session.bindExtensions({ mode: "rpc" });
    const runner = session.extensionRunner;
    const ctx = runner.createContext();
    assert.equal(session.model?.provider, "test");
    const call = async (name, params) => {
        const tool = runner.getAllRegisteredTools().find(item => item.definition.name === name)?.definition;
        assert.ok(tool, name);
        const result = await tool.execute(randomUUID(), params, undefined, undefined, ctx);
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
    console.log("Direct registered tools, multi-role completion, live callback and cancellation passed:", extension);
} finally {
    await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session?.dispose();
    await model.close();
    await new Promise(resolve => probe.close(resolve));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
