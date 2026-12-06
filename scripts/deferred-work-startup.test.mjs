import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { promisify } from "node:util";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import background from "../packages/pi-better-background-tasks/src/index.ts";
import goal from "../packages/pi-better-goal/src/index.ts";
import subagents from "../packages/pi-better-subagents/index.ts";
import supervisor from "../packages/pi-better-harness/extensions/supervisor/index.ts";

for (const resumed of [false, true]) {
  test(`ordinary Pi input with a stalled runtime handshake in a ${resumed ? "restored" : "fresh"} session`, { timeout: 15000 }, async t => {
    const root = realpathSync(mkdtempSync("/tmp/pi-startup-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    const sockets = new Set();
    const requests = [];
    const subscriptions = [];
    const handshake = Promise.withResolvers();
    const { build } = JSON.parse(readFileSync(new URL(`../packages/pi-better-subagents/runtime-client/artifacts/${process.platform}-${process.arch}.json`, import.meta.url)));
    const owner = { agentDir: root, serverDir: root, instanceId: "fixture" };
    const snapshot = { status: "ready", instanceId: "fixture", scopeRevision: "1", seq: 1, rows: [], totalMatching: 0 };
    const server = createServer(socket => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
      createInterface({ input: socket }).on("line", async line => {
        const request = JSON.parse(line);
        requests.push(request.type);
        if (request.type === "hello") await handshake.promise;
        if (request.type === "runtime_subscribe") subscriptions.push(request.scope);
        const data = request.type === "hello" ? { ...owner, build, nodeVersion: build.nodeVersion, protocolVersion: 1, capabilities: request.requiredCapabilities } :
          request.type === "runtime_get_status" ? owner :
          request.type === "runtime_background_tool" ? { tasks: [], legacyRows: [], deliveries: [] } : snapshot;
        if (!socket.destroyed) socket.write(JSON.stringify({ id: request.id, success: true, data }) + "\n");
      });
    });
    let session;
    t.after(async () => {
      handshake.resolve();
      if (session) {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        session.dispose();
      }
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    });
    server.listen(join(root, "pi-server.sock"));
    await once(server, "listening");
    writeFileSync(join(root, "server-registration-v1.json"), JSON.stringify({ version: 1, agentDir: root, serverDir: root }));
    writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: {
      supervisorMode: { enabled: true, scenarios: ["commitment-followup"] },
    } }));
    const sessions = join(root, "sessions");
    mkdirSync(sessions);
    let manager = SessionManager.create(root, sessions);
    if (resumed) {
      const file = manager.getSessionFile();
      writeFileSync(file, JSON.stringify(manager.getHeader()) + "\n");
      manager = SessionManager.open(file, sessions);
    }
    const settingsManager = SettingsManager.inMemory();
    const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
      modelsPath: join(root, "models.json"), modelsStorePath: join(root, "models-store.json") });
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const provider = {
      baseUrl: "https://example.invalid", apiKey: "test", api: "openai-completions",
      models: [{ id: "offline", name: "Offline", input: ["text"], reasoning: false, contextWindow: 16000, maxTokens: 100, cost }],
      streamSimple(model) {
        const stream = createAssistantMessageEventStream();
        const message = { role: "assistant", content: [{ type: "text", text: "fixture reply" }], api: model.api,
          provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
          usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } };
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
        return stream;
      },
    };
    modelRuntime.registerProvider("startup-test", provider);
    const resourceLoader = new DefaultResourceLoader({
      cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true,
      noContextFiles: true, noPromptTemplates: true, noThemes: true,
      extensionFactories: [subagents, background, goal, supervisor, pi => pi.registerProvider("startup-test", provider)],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    ({ session } = await createAgentSession({ cwd: root, agentDir: root, sessionManager: manager, settingsManager, resourceLoader,
      modelRuntime, model: modelRuntime.getModel("startup-test", "offline") }));
    await session.bindExtensions({ mode: "rpc" });
    await t.waitFor(() => assert.ok(requests.includes("hello")));
    await session.prompt("ordinary input");
    assert.equal(session.messages.at(-1)?.content[0]?.text, "fixture reply");
    for (const name of ["subagent_list", "bg_task_list"]) {
      assert.ok(session.getActiveToolNames().includes(name));
      assert.ok(session.getToolDefinition(name).parameters.properties.limit);
    }
    assert.ok(!session.getActiveToolNames().includes("wait_for_operations"), "Managed waits must remain hidden during startup");
    assert.ok(!session.getActiveToolNames().includes("supervisor_followup"));
    handshake.resolve();
    await t.waitFor(() => assert.ok(session.getActiveToolNames().includes("wait_for_operations")));
    await t.waitFor(() => assert.ok(session.getActiveToolNames().includes("supervisor_followup")));
    assert.equal(requests.filter(type => type === "runtime_get_status").length, 1);
    if (resumed) {
      await t.waitFor(() => assert.ok(subscriptions.some(scope => scope.background) && subscriptions.some(scope => !scope.background)));
      assert.ok(subscriptions.every(scope => scope.sessionId === manager.getSessionId()));
    } else {
      // Goal may request scoped activity during the completed ordinary turn.
      assert.ok(subscriptions.every(scope => scope.sessionId === manager.getSessionId()));
      const ctx = session.extensionRunner.createContext();
      const list = session.getToolDefinition("subagent_list");
      const results = Promise.all(["a", "b"].map(key => list.execute(key, { limit: 1 }, undefined, undefined, ctx)));
      for (const result of await results) assert.ok(!result.isError);
      assert.equal(requests.filter(type => type === "runtime_get_status").length, 1);
      assert.ok(subscriptions.some(scope => !scope.background && scope.sessionId === manager.getSessionId()));
      const inspect = session.getToolDefinition("get_background_activity");
      const activity = await inspect.execute("inspect-work", {}, undefined, undefined, ctx);
      assert.equal(activity.details.coverage, "verified");
      assert.ok(subscriptions.some(scope => scope.background));
    }
    for (const socket of sockets) socket.destroy();
    const ctx = session.extensionRunner.createContext();
    const taskId = "bgs_00000000000000000001";
    const log = session.getToolDefinition("bg_task_log");
    const afterDisconnect = requests.filter(type => type === "runtime_background_tool").length;
    await log.execute("same-owner-log", { id: taskId }, undefined, undefined, ctx);
    assert.ok(requests.filter(type => type === "runtime_background_tool").length > afterDisconnect);
    owner.instanceId = "another-owner";
    for (const socket of sockets) socket.destroy();
    const spawn = session.getToolDefinition("bg_task_spawn");
    const before = requests.filter(type => type === "runtime_background_tool").length;
    await assert.rejects(spawn.execute("no-replacement", { command: "must not launch" }, undefined, undefined, ctx), /Managed runtime owner changed/);
    for (const name of ["bg_task_log", "bg_task_stop"]) {
      const tool = session.getToolDefinition(name);
      await assert.rejects(tool.execute(name, { id: taskId }, undefined, undefined, ctx), /Managed runtime owner changed/);
    }
    assert.equal(requests.filter(type => type === "runtime_background_tool").length, before);
    assert.equal(requests.filter(type => type === "runtime_get_status").length, 1);
    if (resumed) {
      // The replacement serves the same canonical root, but only a new process
      // may verify it and issue a query to it.
      const code = `
        import { foregroundProfile } from ${JSON.stringify(new URL("../packages/harness-settings/runtime-profile.ts", import.meta.url).href)};
        const client = new URL(${JSON.stringify(new URL("../packages/pi-better-subagents/runtime-client/src/runtime/client.mjs", import.meta.url).href)});
        const profile = foregroundProfile(process.env.PI_CODING_AGENT_DIR, 'subagents', { client, verifyState: async () => {} });
        const startup = await profile.start();
        if (startup.managed.status !== 'available') throw profile.componentUnavailable('subagents');
        const { WorkClient } = await import(client.href);
        const work = new WorkClient(${JSON.stringify(join(root, "pi-server.sock"))}, startup.managed.owner.agentDir);
        try {
          const hello = await work.ready;
          if (hello.instanceId !== startup.managed.owner.instanceId) throw Error('owner changed during recovery');
          await work.get({ cwd: startup.managed.owner.agentDir, limit: 1 });
          console.log(hello.instanceId);
        } finally { work.close(); }
      `;
      const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { timeout: 10_000 });
      assert.equal(stdout.trim(), "another-owner");
      assert.equal(requests.filter(type => type === "runtime_get_status").length, 2);
      assert.equal(requests.filter(type => type === "runtime_background_tool").length, before);
    }
  });
}
