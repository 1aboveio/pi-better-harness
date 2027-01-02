import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DaemonClient } from "../src/index.ts";
import { Client, gate, llmCalls, makeEnv, waitFor, type Env } from "./helpers.ts";

const fixture = fileURLToPath(new URL("./support/hosted-queue-recovery-daemon.ts", import.meta.url));

function durableEnv() {
  const env = makeEnv();
  env.vars.PI_FAKE_DURABLE_FOCUSED = "1";
  return env;
}

async function boot(t: TestContext, env: Env, fault = "none") {
  const child = fork(fixture, [fault], { env: { ...process.env, ...env.vars, PI_FAKE_INPUT_LEDGER: "1" },
    stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: [] });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", text => { stderr += text; });
  const exited = once(child, "exit");
  t.after(async () => { child.kill("SIGKILL"); await exited; });
  const socket = await Promise.race([
    once(child, "message").then(([path]) => String(path)),
    exited.then(([code, signal]) => { throw new Error(`Daemon startup ended (${code ?? signal}): ${stderr}`); }),
  ]);
  const client = await DaemonClient.connect(socket);
  t.after(() => client.close());
  return { client, socket, async kill() {
    child.kill("SIGKILL");
    assert.deepEqual(await exited, [null, "SIGKILL"], stderr);
    client.close();
  } };
}

async function create(client: DaemonClient, env: Env) {
  const reply = await client.call({ type: "create_session", executor: "pi-durable", cwd: env.cwd,
    model: { provider: "fake", modelId: "fake-1" } });
  assert.equal(reply.data.executor, "pi-durable");
  return reply.sessionId!;
}

function checkpoint(env: Env, sessionId: string) {
  const db = new DatabaseSync(join(env.serverDir, "durable", `${sessionId}.sqlite`), { readOnly: true, timeout: 1000 });
  try {
    return db.prepare("SELECT id, kind, status, record FROM tasks WHERE kind IN ('pi.generation', 'pi.tool') ORDER BY id").all();
  } finally { db.close(); }
}

function effects(env: Env) {
  const file = env.logFile + ".tools";
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

test("Durable enforces input, provider and tool permission on the public route", { timeout: 30_000 }, async t => {
  const env = durableEnv();
  const { client, socket } = await boot(t, env);
  const sessionId = await create(client, env);
  const observer = await Client.connect(socket);
  t.after(() => observer.close());
  assert.equal((await observer.request({ type: "subscribe", sessionId })).success, true);

  const deny = await client.request({ type: "prompt", sessionId, messageId: "deny-admit", message: "deny admission" });
  assert.equal(deny.success, false);
  assert.match(deny.error!, /input permission check failed/);
  assert.deepEqual(checkpoint(env, sessionId), []);
  assert.deepEqual(llmCalls(env), []);

  await client.call({ type: "prompt", sessionId, messageId: "deny-effect", message: "deny provider" });
  await waitFor("provider refusal event", () => observer.events.some(row => row.sessionId === sessionId &&
    row.event.type === "prompt_error" && /context permission check failed/.test(row.event.error)));
  const receipt = await client.getHostedInputReceipt(sessionId, "deny-effect");
  assert.equal(receipt.history.status, "confirmed");
  assert.deepEqual(receipt.modelRequest, { status: "unknown" });
  assert.deepEqual(llmCalls(env), []);

  await client.call({ type: "prompt", sessionId, messageId: "deny-tool", message: "tool denied-tool" });
  await waitFor("blocked tool is represented as an error result", async () => (await client.call({ type: "get_messages", sessionId })).data.messages
    .some((message: { role: string; toolName?: string; isError?: boolean }) => message.role === "toolResult" && message.toolName === "gate" && message.isError));
  assert.equal(gate(env, "denied-tool").started(), false);
  assert.deepEqual(effects(env), []);
  assert.ok(llmCalls(env).some(call => call.messages.at(-1)?.text === "tool denied-tool"));
});

test("Durable restores the original tool checkpoint without a second provider or tool effect", { timeout: 35_000 }, async t => {
  const env = durableEnv();
  const first = await boot(t, env, "no-receipt");
  const sessionId = await create(first.client, env);
  const input = { type: "prompt", sessionId, messageId: "checkpoint", message: "tool durable-crash" };
  const reply = await first.client.request(input);
  assert.equal(reply.success, false);
  await waitFor("external effect", gate(env, "durable-crash").started);
  assert.deepEqual(effects(env), ["durable-crash"]);
  assert.equal(llmCalls(env).length, 1);
  const task = checkpoint(env, sessionId).find(row => row.kind === "pi.tool" && row.status === "running");
  assert.ok(task, "the real SDK stored a live tool checkpoint before the effect");
  assert.equal((await first.client.getHostedInputReceipt(sessionId, input.messageId)).recovery?.status, "pending_verification");
  await first.kill();

  const second = await boot(t, env);
  const reopened = await second.client.call({ type: "open_session", sessionId });
  assert.equal(reopened.data.executor, "pi-durable");
  assert.equal(checkpoint(env, sessionId).find(row => row.id === task.id)?.status, "terminal");
  const after = await second.client.getHostedInputReceipt(sessionId, input.messageId);
  assert.equal(after.recovery?.status, "pending_verification");
  assert.deepEqual(after.modelRequest, { status: "unknown" });
  const retry = await second.client.request({ ...input, retryOnly: true });
  assert.equal(retry.success, false);
  assert.match(retry.error!, /Pi outcome is unknown/);
  const { data } = await second.client.call({ type: "get_entries", sessionId });
  assert.equal(data.entries.filter((entry: { message?: { role: string } }) => entry.message?.role === "user").length, 1);
  assert.equal(llmCalls(env).length, 1);
  assert.deepEqual(effects(env), ["durable-crash"]);

  await second.client.call({ type: "prompt", sessionId, messageId: "new-input", message: "explicit new input" });
  await waitFor("new input finishes", async () => (await second.client.call({ type: "get_last_assistant_text", sessionId })).data.text === "echo:explicit new input");
  assert.equal(llmCalls(env).length, 2);
  assert.deepEqual(effects(env), ["durable-crash"]);
});

test("Durable scoped cancellation rejects a late request against an earlier run", { timeout: 30_000 }, async t => {
  const env = durableEnv();
  const { client } = await boot(t, env);
  const sessionId = await create(client, env);
  await client.call({ type: "prompt", sessionId, message: "tool cancel-first" });
  await waitFor("first effect is active", gate(env, "cancel-first").started);
  const first = (await client.call({ type: "get_state", sessionId })).data.runId;
  const cancel = await client.call({ type: "cancel_run", sessionId, action: "abort", expectedRunId: first, operationId: "cancel-first" });
  assert.equal(cancel.data.status, "terminated");

  await client.call({ type: "prompt", sessionId, message: "tool cancel-second" });
  await waitFor("replacement effect is active", gate(env, "cancel-second").started);
  const second = (await client.call({ type: "get_state", sessionId })).data.runId;
  assert.notEqual(second, first);
  const late = await client.request({ type: "cancel_run", sessionId, action: "abort", expectedRunId: first });
  assert.equal(late.success, false);
  assert.match(late.error!, /run changed/);
  assert.equal(gate(env, "cancel-second").finished(), false);
  gate(env, "cancel-second").release();
  await waitFor("replacement completes", async () => (await client.call({ type: "get_last_assistant_text", sessionId })).data.text === "tool-done:gate:cancel-second");
  assert.deepEqual(effects(env), ["cancel-first", "cancel-second"]);
});

test("Durable finishes agent_settled before admitting another prompt", { timeout: 20_000 }, async t => {
  const env = makeEnv();
  env.vars.PI_FAKE_DURABLE_FOCUSED = "0";
  const { client, socket } = await boot(t, env);
  const sessionId = await create(client, env);
  const observer = await Client.connect(socket);
  t.after(() => observer.close());
  assert.equal((await observer.request({ type: "subscribe", sessionId })).success, true);
  const held = gate(env, "settle");
  writeFileSync(join(env.gateDir, "settle.hold"), "1");
  t.after(held.release);

  await client.call({ type: "prompt", sessionId, message: "first turn" });
  await waitFor("the settled handler is held", held.started);
  assert.equal((await client.call({ type: "get_last_assistant_text", sessionId })).data.text, "echo:first turn");
  const next = client.call({ type: "prompt", sessionId, messageId: "next-turn", message: "second turn" });
  void next.catch(() => undefined);
  const receipt = await waitFor("the next prompt has reached the ledger", async () => {
    try { return await client.getHostedInputReceipt(sessionId, "next-turn"); }
    catch (error) {
      if (!(error instanceof Error) || !/No hosted input/.test(error.message)) throw error;
    }
  });
  assert.deepEqual(receipt.handedToPi, { status: "unknown" });
  assert.deepEqual(llmCalls(env).map(call => call.messages.at(-1)?.text), ["first turn"]);
  assert.equal(observer.events.some(row => row.event.type === "agent_settled"), false);

  held.release();
  assert.equal((await next).data.disposition, "started");
  await waitFor("both committed turns settle", () => observer.events.filter(row => row.event.type === "agent_settled").length === 2);
  assert.deepEqual(llmCalls(env).map(call => call.messages.at(-1)?.text), ["first turn", "second turn"]);
  const boundaries = observer.events.map(row => row.event.type).filter(type => type === "agent_start" || type === "agent_settled");
  assert.deepEqual(boundaries, ["agent_start", "agent_settled", "agent_start", "agent_settled"]);
});
