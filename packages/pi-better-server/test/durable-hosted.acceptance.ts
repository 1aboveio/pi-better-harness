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

test("an empty reopen restores the model route without adding a model change to history", { timeout: 25_000 }, async t => {
  const env = durableEnv();
  const first = await boot(t, env);
  const executors = ["native", "pi-durable"] as const;
  const sessions = await Promise.all(executors.map(executor => first.client.call({ type: "create_session", executor, cwd: env.cwd,
    model: { provider: "fake", modelId: "fake-1" } })));
  for (const summary of sessions) {
    const sessionId = summary.sessionId!;
    const { data } = await first.client.call({ type: "get_entries", sessionId });
    t.diagnostic(`${summary.data.executor} before reopen: ${data.entries.map((row: { type: string }) => row.type).join(", ")}`);
    assert.equal(data.entries.filter((row: { type: string }) => row.type === "model_change").length, 1);
  }
  assert.equal(existsSync(sessions[0]!.data.sessionFile), false, "native setup-only history never reached disk");
  await first.kill();
  const { client } = await boot(t, env);
  const observed = [];
  for (const [index, summary] of sessions.entries()) {
    const sessionId = summary.sessionId!;
    const reopened = await client.call({ type: "open_session", sessionId });
    assert.equal(reopened.data.executor, executors[index]);
    assert.equal(reopened.data.model, "fake/fake-1");
    const { data } = await client.call({ type: "get_entries", sessionId });
    const types = data.entries.map((row: { type: string }) => row.type);
    observed.push(types);
    t.diagnostic(`${executors[index]} after reopen: ${types.join(", ")}, model ${reopened.data.model}`);
  }
  assert.deepEqual(llmCalls(env), []);
  assert.deepEqual(observed, [["thinking_level_change"], ["thinking_level_change"]]);
});

test("Durable cancellation preserves exactly the tool result committed before the abort", { timeout: 25_000 }, async t => {
  const env = durableEnv();
  env.vars.PI_FAKE_HOLD_GATE_ON_ABORT = "before-commit";
  env.vars.PI_FAKE_HOLD_RESULT_CONTEXT = "gate:after-commit";
  const { client } = await boot(t, env);
  const sessionId = await create(client, env);
  const history = async () => (await client.call({ type: "get_entries", sessionId })).data.entries;
  const state = async () => (await client.call({ type: "get_state", sessionId })).data;
  const toolResults = async () => (await history()).filter((row: { message?: { role: string } }) => row.message?.role === "toolResult");
  const assistants = async () => (await history()).filter((row: { message?: { role: string } }) => row.message?.role === "assistant");
  const before = gate(env, "before-commit");
  const after = gate(env, "after-commit");
  const commitBoundary = gate(env, "after-tool-commit");
  t.after(() => { before.release(); after.release(); commitBoundary.release(); });

  await client.call({ type: "prompt", sessionId, message: "tool before-commit" });
  await waitFor("effect with tool still running", before.started);
  const beforeTask = checkpoint(env, sessionId).find(row => row.kind === "pi.tool" && row.status === "running");
  assert.ok(beforeTask);
  assert.deepEqual(await toolResults(), []);
  const first = client.call({ type: "cancel_run", sessionId, expectedRunId: (await state()).runId, action: "abort", operationId: "before-commit" });
  void first.catch(() => undefined);
  await waitFor("abort signal before tool result", () => existsSync(join(env.gateDir, "before-commit.aborted")));
  assert.deepEqual(await toolResults(), []);
  before.release();
  assert.equal((await first).data.status, "terminated");
  assert.equal(before.finished(), true);
  const [aborted] = await toolResults();
  assert.equal(aborted.message.isError, true);
  assert.match(aborted.message.content[0].text, /Tool gate was aborted/);
  const abortOutcome = JSON.parse(String(checkpoint(env, sessionId).find(row => row.id === beforeTask.id)?.record)).state.outcome;
  assert.equal(abortOutcome.status, "aborted");
  assert.equal(aborted.id, String(abortOutcome.result.entryId));
  assert.equal(llmCalls(env).length, 1);
  const [original] = await assistants();
  assert.equal(original.message.stopReason, "toolUse");
  assert.equal((await assistants()).length, 1, "the aborted run retains only its actual assistant response");

  await client.call({ type: "prompt", sessionId, message: "tool after-commit" });
  await waitFor("second tool running", after.started);
  const afterTask = checkpoint(env, sessionId).find(row => row.kind === "pi.tool" && row.status === "running");
  assert.ok(afterTask);
  after.release();
  await waitFor("result committed and next provider call held", commitBoundary.started);
  const [, completed] = await toolResults();
  assert.equal(completed.message.isError, false);
  assert.equal(completed.message.content[0].text, "gate:after-commit");
  const completion = JSON.parse(String(checkpoint(env, sessionId).find(row => row.id === afterTask.id)?.record)).state.outcome;
  assert.equal(completion.status, "completed");
  assert.equal(completed.id, String(completion.result.entryId));
  const second = client.call({ type: "cancel_run", sessionId, expectedRunId: (await state()).runId, action: "abort", operationId: "after-commit" });
  void second.catch(() => undefined);
  await waitFor("the next generation is marked before releasing context", () => checkpoint(env, sessionId)
    .some(row => row.kind === "pi.generation" && row.status !== "terminal" && JSON.parse(String(row.record)).abortRequested === true));
  commitBoundary.release();
  assert.equal((await second).data.status, "terminated");
  assert.deepEqual(await toolResults(), [aborted, completed]);
  assert.equal(llmCalls(env).length, 2, "no provider continuation after either abort mark");
  assert.deepEqual(effects(env), ["before-commit", "after-commit"]);
  t.diagnostic("Before commit: the returning tool was aborted. After commit: the same completed result survived abort. Two provider requests and two tool effects total.");
});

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
  const committedBeforeCrash = (await first.client.call({ type: "get_entries", sessionId })).data.entries;
  assert.deepEqual(committedBeforeCrash.map((entry: { type: string; message?: { role: string } }) => entry.message?.role ?? entry.type),
    ["thinking_level_change", "model_change", "system", "user", "assistant"]);
  assert.equal((await first.client.getHostedInputReceipt(sessionId, input.messageId)).recovery?.status, "pending_verification");
  await first.kill();

  const second = await boot(t, env);
  const reopened = await second.client.call({ type: "open_session", sessionId });
  assert.equal(reopened.data.executor, "pi-durable");
  const interrupted = checkpoint(env, sessionId).find(row => row.id === task.id);
  assert.equal(interrupted?.status, "terminal");
  const outcome = JSON.parse(String(interrupted?.record)).state.outcome;
  assert.equal(outcome.status, "aborted");
  const after = await second.client.getHostedInputReceipt(sessionId, input.messageId);
  assert.equal(after.recovery?.status, "pending_verification");
  assert.deepEqual(after.modelRequest, { status: "unknown" });
  const retry = await second.client.request({ ...input, retryOnly: true });
  assert.equal(retry.success, false);
  assert.match(retry.error!, /Pi outcome is unknown/);
  const { data } = await second.client.call({ type: "get_entries", sessionId });
  assert.deepEqual(data.entries.slice(0, committedBeforeCrash.length), committedBeforeCrash);
  const abortResult = data.entries[committedBeforeCrash.length];
  assert.equal(abortResult.id, String(outcome.result.entryId));
  assert.equal(abortResult.message.role, "toolResult");
  assert.equal(abortResult.message.isError, true);
  assert.match(abortResult.message.content[0].text, /Tool gate was aborted/);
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
