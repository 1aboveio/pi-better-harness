import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { foregroundProfile } from "../../pi-better-subagents/shared-runtime-profile.ts";
import { DaemonClient } from "../src/client.ts";
import { startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";
import { Client, llmCalls, makeEnv, spawnDaemon, waitFor } from "./helpers.ts";

test("the daemon defaults to native and streams results from an explicit Durable session", { timeout: 40_000 }, async t => {
  const env = makeEnv();
  env.vars.PI_FAKE_DURABLE_FOCUSED = "1";
  const daemon = await spawnDaemon(env);
  const exited = once(daemon.child, "exit");
  t.after(async () => { daemon.child.kill("SIGKILL"); await exited; });
  const client = await DaemonClient.connect(daemon.socketPath);
  t.after(() => client.close());
  assert.equal(client.server?.piVersion, "1.0.0");
  const observer = await Client.connect(daemon.socketPath);
  t.after(() => observer.close());
  const create = { type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } };
  const native = await client.call(create);
  const durable = await client.call({ ...create, executor: "pi-durable" });
  // Omitted selection keeps the legacy native summary shape and uses a native session file.
  assert.equal(Object.hasOwn(native.data, "executor"), false);
  assert.equal(durable.data.executor, "pi-durable");
  for (const [executor, { sessionId }] of [["native", native], ["pi-durable", durable]] as const) {
    const subscribed = await observer.request({ type: "subscribe", sessionId });
    assert.equal(subscribed.success, true, subscribed.error);
    await client.call({ type: "prompt", sessionId, message: `hello ${executor}` });
    await waitFor(`${executor} assistant event`, () => observer.events.some(row => row.sessionId === sessionId &&
      row.event.type === "message_end" && row.event.message.role === "assistant"));
    const reply = await client.call({ type: "get_last_assistant_text", sessionId });
    assert.equal(reply.data.text, `echo:hello ${executor}`);
  }
  assert.ok(native.data.sessionFile.endsWith(".jsonl") && existsSync(native.data.sessionFile));
  assert.equal(existsSync(join(env.serverDir, "durable", `${native.sessionId}.sqlite`)), false);
  assert.ok(existsSync(join(env.serverDir, "durable", `${durable.sessionId}.sqlite`)));
  assert.equal(llmCalls(env).length, 2);
});

for (const mode of ["embedded", "direct"] as const) {
  test(`${mode} keeps the foreground session usable without a hosted executor`, { timeout: 20_000 }, async t => {
    const env = makeEnv();
    const saved = [...Object.keys(env.vars), "PI_SUBAGENT_DURABLE_DIR"].map(name => [name, process.env[name]] as const);
    Object.assign(process.env, env.vars);
    if (mode === "embedded") delete process.env.PI_SUBAGENT_DURABLE_DIR;
    t.after(() => {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    if (mode === "direct") {
      writeFileSync(join(env.agentDir, "settings.json"), JSON.stringify({ piBetterHarness: { runtime: { executionMode: "direct" } } }));
    }
    const component = mode === "embedded" ? "backgroundTasks" : "subagents";
    const profile = foregroundProfile(env.agentDir, component, {
      client: new URL("../src/runtime/client.ts", import.meta.url),
      async verifyState() {},
    });
    if (mode === "embedded") {
      profile.offerEmbedded({ start: () => startSharedEmbeddedBackground(env.agentDir) });
      t.after(() => profile.stopEmbedded());
    }
    const decision = await profile.start();
    assert.equal(decision.managed.status, "not-requested");
    assert.equal(decision.backends[component], mode, decision.refusals?.[component]?.message);
    const embedded = profile.embedded()?.connect();
    t.after(() => embedded?.close());
    if (mode === "embedded") {
      assert.ok(embedded);
      assert.ok((await embedded.ready).capabilities?.includes("runtime-background-state-v1"));
    }
    const assertHostedUnavailable = async () => {
      if (embedded) {
        await assert.rejects(embedded.request("create_session", { executor: "pi-durable", cwd: env.cwd }),
          /Unsupported Embedded runtime command/);
      } else {
        assert.equal(profile.capabilityStatus().managed, "not-requested");
      }
    };
    await assertHostedUnavailable();

    const resourceLoader = new DefaultResourceLoader({ cwd: env.cwd, agentDir: env.agentDir });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd: env.cwd, agentDir: env.agentDir, resourceLoader,
      sessionManager: SessionManager.inMemory(env.cwd) });
    t.after(() => session.dispose());
    await session.bindExtensions({});
    const model = session.modelRuntime.getModel("fake", "fake-1");
    assert.ok(model);
    await session.setModel(model);
    await session.prompt(`hello ${mode}`);
    assert.equal(session.getLastAssistantText(), `echo:hello ${mode}`);
    await assertHostedUnavailable();
    assert.equal(llmCalls(env).length, 1);
  });
}
