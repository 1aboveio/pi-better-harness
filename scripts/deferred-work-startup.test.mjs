import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { claimDaemonOwner, inspectDaemonOwner } from "../packages/pi-better-server/src/daemon-owner.ts";
import { foregroundProfile } from "../packages/harness-settings/runtime-profile.ts";
import { verifyManagedFallbackState } from "../packages/harness-settings/runtime-fallback-state.ts";
import { openStore } from "../packages/operation-coordinator/index.ts";

for (const [resumed, supervisorFlag] of [[false, undefined], [false, "1"], [true, "1"]]) {
  test(`ordinary Pi input with a stalled runtime handshake in a ${resumed ? "restored" : "fresh"} session (Supervisor ${supervisorFlag ?? "unset"})`, { timeout: 15000 }, async t => {
    const previousFlag = process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR;
    if (supervisorFlag) process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR = supervisorFlag;
    else delete process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR;
    t.after(() => {
      if (previousFlag === undefined) delete process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR;
      else process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR = previousFlag;
    });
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
    if (supervisorFlag) {
      await t.waitFor(() => assert.ok(session.getActiveToolNames().includes("supervisor_followup")));
      assert.ok(session.getActiveToolNames().includes("supervisor_consult"));
    } else {
      assert.deepEqual(session.getActiveToolNames().filter(name => name.startsWith("supervisor_")), []);
      assert.ok(!foregroundProfile(root).capabilityStatus().enabled.some(name => name.startsWith("Supervisor")));
    }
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

test("explicit task tools verify existing state after a cache-only startup failure", { timeout: 15_000 }, async t => {
  const root = realpathSync(mkdtempSync("/tmp/pi-existing-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const release = claimDaemonOwner(root);
  const recorded = inspectDaemonOwner(root);
  assert.equal(recorded.status, "live");
  const owner = { agentDir: root, serverDir: root, instanceId: recorded.owner.token };
  const requests = [];
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    createInterface({ input: socket }).on("line", line => {
      const request = JSON.parse(line);
      requests.push(request.type);
      const data = request.type === "hello" ? { ...owner, capabilities: request.requiredCapabilities } :
        request.type === "runtime_background_tool" ? { content: [{ type: "text", text: "existing Background task" }] } :
        { status: "ready", instanceId: owner.instanceId, scopeRevision: "1", seq: 1, rows: [], totalMatching: 0 };
      socket.write(JSON.stringify({ id: request.id, success: true, data }) + "\n");
    });
  });
  let session;
  t.after(async () => {
    if (session) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    release();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const socketPath = join(root, "pi-server.sock");
  server.listen(socketPath);
  await once(server, "listening");
  chmodSync(socketPath, 0o600);
  const registration = join(root, "server-registration-v1.json");
  writeFileSync(registration, JSON.stringify({ version: 1, agentDir: root, serverDir: root }), { mode: 0o666 });
  chmodSync(registration, 0o666);
  const client = new URL(`data:text/javascript,${encodeURIComponent(`export function ensureRuntimeInBackground() {
    throw Object.assign(new Error('Fixture executable cache is unavailable'), {
      code: 'MANAGED_STARTUP_UNAVAILABLE', phase: 'runtime-cache-root',
    });
  }`)}`);
  const profile = foregroundProfile(root);
  const verifyState = () => verifyManagedFallbackState(root, new URL("../packages/pi-better-subagents/runtime-client/src/runtime/", import.meta.url));
  profile.join("subagents", { client, verifyState });
  profile.join("backgroundTasks", { client, verifyState });
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager,
    noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    extensionFactories: [subagents, background] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const manager = SessionManager.inMemory(root);
  ({ session } = await createAgentSession({ cwd: root, agentDir: root, sessionManager: manager, settingsManager, resourceLoader }));
  await session.bindExtensions({ mode: "rpc" });
  const startup = await profile.start();
  assert.equal(startup.managed.failure.stage, "runtime-cache-root");
  assert.deepEqual(startup.backends, {});
  assert.match(startup.refusals.backgroundTasks.message, /Unsafe runtime registration/);

  const ctx = session.extensionRunner.createContext();
  const taskId = "bgs_00000000000000000001";
  const calls = [
    ["bg_task_log", { id: taskId }], ["bg_task_stop", { id: taskId }], ["subagent_list", { source: "managed", all: true, limit: 1 }],
  ];
  const run = (name, params, phase) => session.getToolDefinition(name).execute(`${phase}-${name}`, params, undefined, undefined, ctx);
  for (const [name, params] of calls) await assert.rejects(run(name, params, "unsafe"), /Unsafe runtime registration/);
  assert.deepEqual(requests, [], "refusing untrusted registration must precede network and task requests");

  chmodSync(registration, 0o600);
  chmodSync(socketPath, 0o666);
  for (const [name, params] of calls) await assert.rejects(run(name, params, "unsafe-socket"), /Unsafe runtime socket/);
  assert.deepEqual(requests, [], "refusing an unsafe socket must precede network and task requests");

  chmodSync(socketPath, 0o600);
  const admission = join(root, "background-tool-admission");
  for (const [name, params] of calls.slice(0, 2)) {
    await assert.rejects(run(name, params, "unknown-task"), /original Managed Background owner cannot be verified/);
  }
  assert.deepEqual(requests, [], "missing launch evidence must refuse before connecting");
  assert.equal(existsSync(admission), false, "missing launch evidence must refuse before grant creation");

  // Seed the exact receipt produced by an owned launch, then exercise the existing transport double.
  const launchKey = "original-launch", operationId = "op_owned_fixture";
  const launchDetails = { id: taskId, operationId };
  const journalOwner = JSON.stringify([root, manager.getSessionId()]);
  const database = join(root, "operation-coordinator.sqlite");
  const store = openStore({ path: database });
  try {
    const journal = store.backgroundRequests();
    journal.accept(journalOwner, launchKey, "fixture", { instance: recorded.owner.token, pid: recorded.owner.pid, start: recorded.owner.start });
    journal.dispatch(journalOwner, launchKey);
    journal.operation(journalOwner, launchKey, { operationId, taskId, token: "fixture" });
    journal.finish(journalOwner, launchKey, { details: launchDetails });
  } finally { store.close(); }
  chmodSync(database, 0o600);
  manager.appendMessage({ role: "toolResult", toolCallId: launchKey, toolName: "bg_task_spawn",
    content: [{ type: "text", text: "Owned Background launch receipt" }], details: launchDetails, isError: false, timestamp: Date.now() });

  const expectedOwner = owner.instanceId;
  owner.instanceId = "wrong-owner";
  for (const [name, params] of calls) {
    await assert.rejects(run(name, params, "mismatch"), name.startsWith("bg_")
      ? /Managed Background owner changed before submission/ : /Managed runtime owner changed/);
  }
  assert.equal(requests.filter(type => type === "hello").length, calls.length, "each mismatch reached the verified transport handshake");
  assert.equal(requests.filter(type => type === "runtime_background_tool" || type === "runtime_get_snapshot").length, 0);
  assert.equal(existsSync(admission), false, "changed owner must refuse before grant creation");

  owner.instanceId = expectedOwner;
  for (const [name, params] of calls) {
    const result = await run(name, params, "trusted");
    assert.ok(!result.isError, JSON.stringify(result));
    if (name.startsWith("bg_")) assert.match(result.content[0].text, /existing Background task/);
  }
  assert.equal(requests.filter(type => type === "runtime_background_tool").length, 2);
  assert.deepEqual(readdirSync(admission), [], "confirmed original-owner grants are removed after use");
  assert.equal(requests.filter(type => type === "runtime_get_snapshot").length, 1);
  assert.ok(!requests.includes("runtime_get_status"), "explicit recovery must not reopen the startup decision");
});
