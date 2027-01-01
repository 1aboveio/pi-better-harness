import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { OwnershipStore } from "../src/core/ownership.ts";
import { DaemonClient, startDaemon } from "../src/index.ts";
import { HostedInputStore } from "../src/hosted-input-store.ts";
import { ownershipPathFor } from "../src/paths.ts";
import { type HostedInputReceipt, type HostedInputRequest } from "../src/protocol.ts";
import { Client, gate, llmCalls, makeEnv, waitFor, type Env } from "./helpers.ts";
import { hostedContract } from "./support/hosted-contract.ts";

async function boot(t: TestContext, env: Env, fault = "none") {
  const child = fork(fileURLToPath(new URL("./support/hosted-queue-recovery-daemon.ts", import.meta.url)), [fault], {
    env: { ...process.env, ...env.vars, PI_FAKE_INPUT_LEDGER: "1" }, stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: [],
  });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", text => { stderr += text; });
  const exited = once(child, "exit");
  t.after(async () => { child.kill("SIGKILL"); await exited; });
  const socketPath = await Promise.race([
    once(child, "message").then(([path]) => String(path)),
    exited.then(([code, signal]) => { throw new Error(`Daemon startup ended (${code ?? signal}): ${stderr}`); }),
  ]);
  const client = await DaemonClient.connect(socketPath);
  t.after(() => client.close());
  async function submitAtAcceptance(input: HostedInputRequest) {
    let outcome: { response: Awaited<ReturnType<DaemonClient["request"]>> } | { error: string } | undefined;
    void client.request({ ...input }).then(
      response => outcome = { response },
      error => outcome = { error: String(error) },
    );
    const diagnostics = () => `request=${outcome ? JSON.stringify(outcome) : "unanswered"}, exitCode=${child.exitCode}, signal=${child.signalCode}\n${stderr}`;
    const committed = gate(env, "input-committed");
    try {
      await waitFor("post-commit input checkpoint", () => {
        if (committed.started()) return true;
        if (outcome || child.exitCode !== null || child.signalCode !== null) {
          throw new Error("Request or daemon exited before the commit checkpoint");
        }
        return false;
      });
    } catch (cause) {
      throw new Error(`Hosted input ${input.messageId} did not reach the commit checkpoint: ${diagnostics()}`, { cause });
    }
    return async () => {
      const observed = await waitFor("socket outcome after the commit checkpoint", () => outcome).catch(cause => {
        throw new Error(`Hosted input ${input.messageId} never settled after commit: ${diagnostics()}`, { cause });
      });
      assert.deepEqual(observed, { error: "Error: connection closed" }, diagnostics());
    };
  }
  return { client, submitAtAcceptance, async assertCleanExit() {
    const status = await waitFor("daemon clean exit", () => child.exitCode !== null || child.signalCode !== null ? exited : undefined)
      .catch(cause => { throw new Error(`Daemon did not exit after the commit checkpoint\n${stderr}`, { cause }); });
    assert.deepEqual(status, [0, null], stderr);
  }, async stop(signal?: "SIGKILL") {
    if (signal) child.kill(signal);
    else child.send("stop");
    assert.deepEqual(await exited, signal ? [null, signal] : [0, null], stderr);
    client.close();
  } };
}

async function create(client: DaemonClient, env: Env): Promise<string> {
  const reply = await client.call({ type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
  return reply.sessionId!;
}

function readState(env: Env, sessionId: string, messageId: string) {
  const path = join(env.serverDir, "hosted-inputs.sqlite");
  if (!existsSync(path)) return undefined;
  const db = new DatabaseSync(path, { readOnly: true, timeout: 1_000 });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'hosted_input_dispatch'").get()) return undefined;
    return db.prepare(`SELECT state, response FROM hosted_inputs LEFT JOIN hosted_input_dispatch USING (session_id, message_id)
      WHERE session_id = ? AND message_id = ?`).get(sessionId, messageId);
  } finally { db.close(); }
}

function toolCalls(env: Env): string[] {
  const file = env.logFile + ".tools";
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

async function history(client: DaemonClient, sessionId: string) {
  const { data } = await client.call({ type: "get_entries", sessionId });
  return data.entries.filter((entry: { type: string }) => entry.type === "message");
}

async function observedReceipt(client: DaemonClient, { sessionId, messageId }: HostedInputRequest): Promise<HostedInputReceipt> {
  return waitFor("correlated model receipt", async () => {
    const receipt = await client.getHostedInputReceipt(sessionId, messageId!);
    return receipt.modelRequest.status === "confirmed" ? receipt : undefined;
  });
}

for (const fault of ["accepted", "clean-stop"] as const) {
  hostedContract(fault === "accepted" ? "crash-before-handoff" : "shutdown-before-handoff",
    `${fault}: accepted idle steer runs once after reopen and its completed receipt survives another kill`, { timeout: 30_000 }, async (t, env, record) => {
    const first = await boot(t, env, fault);
    const sessionId = await create(first.client, env);
    const handed = { type: "follow_up", sessionId, messageId: "already-handed", message: "tool already-handed" } as const;
    if (fault === "clean-stop") {
      assert.equal((await first.client.call(handed)).data.disposition, "queued");
      assert.equal((await first.client.getHostedInputReceipt(sessionId, handed.messageId)).handedToPi.status, "confirmed");
    }
    const { data: { runId } } = await first.client.call({ type: "get_state", sessionId });
    const input = { type: "steer", sessionId, expectedRunId: runId, messageId: "checkpoint", message: "tool recovered" } as const;
    const assertLostReply = await first.submitAtAcceptance(input);
    const pending = { state: "pending", response: null };
    if (fault === "accepted") {
      assert.deepEqual({ ...readState(env, sessionId, input.messageId) }, pending);
      await first.stop("SIGKILL");
    } else {
      await first.assertCleanExit();
      assert.equal(existsSync(join(env.serverDir, "clean-stop.json")), true);
    }
    await assertLostReply();
    assert.deepEqual({ ...readState(env, sessionId, input.messageId) }, pending);
    assert.deepEqual(llmCalls(env), []);
    assert.deepEqual(toolCalls(env), []);
    record("before handoff", { outcomes: { lostReply: true, providerRequests: llmCalls(env).length, toolEffects: toolCalls(env) } });

    const second = await boot(t, env);
    await waitFor("recovered tool crossing the real tool boundary", gate(env, "recovered").started);
    gate(env, "recovered").release();
    const receipt = await observedReceipt(second.client, input);
    assert.equal(receipt.handedToPi.status, "confirmed");
    assert.equal(receipt.history.status, "confirmed");
    const user = (await history(second.client, sessionId)).find((entry: any) => entry.message.role === "user");
    assert.equal(receipt.history.status === "confirmed" && receipt.history.entryId, user.id);
    assert.equal(user.message.content[0].text, input.message);
    await waitFor("tool result and final answer in history", async () => (await history(second.client, sessionId)).some((entry: any) =>
      entry.message.role === "assistant" && entry.message.content[0]?.text === "tool-done:gate:recovered"));
    assert.ok((await history(second.client, sessionId)).some((entry: any) =>
      entry.message.role === "toolResult" && entry.message.content[0]?.text === "gate:recovered"));
    const settled = await second.client.call({ ...input, retryOnly: true });
    const receipts = [receipt];
    if (fault === "clean-stop") {
      const prior = await second.client.getHostedInputReceipt(sessionId, handed.messageId);
      assert.equal(prior.handedToPi.status, "confirmed");
      assert.equal(prior.history.status, "unknown");
      assert.equal(prior.modelRequest.status, "unknown");
      assert.equal((await second.client.call({ ...handed, retryOnly: true })).data.disposition, "queued");
      receipts.push(prior);
    }
    await second.stop("SIGKILL");
    const third = await boot(t, env);
    assert.deepEqual(await third.client.getHostedInputReceipt(sessionId, input.messageId), receipt);
    assert.deepEqual((await third.client.call({ ...input, retryOnly: true })).data, settled.data);
    assert.deepEqual(toolCalls(env), ["recovered"]);
    assert.equal(llmCalls(env).filter(call => call.messages.at(-1)?.text === input.message).length, 1);
    assert.equal((await history(third.client, sessionId)).filter((entry: any) => entry.message.role === "user").length, 1);
    record("after repeat restart", { entries: (await third.client.call({ type: "get_entries", sessionId })).data.entries,
      receipts, outcomes: { retry: settled.data } });
    t.diagnostic(`${fault}: durable pending with zero model/tool calls, then one correlated user entry, initial provider request and tool call across two reopens`);
  });
}

hostedContract("crash-after-handoff", "a kill after real tool consumption with receipt writes unavailable preserves uncertainty and never replays", { timeout: 30_000 }, async (t, env, record) => {
  const first = await boot(t, env, "no-receipt");
  const sessionId = await create(first.client, env);
  const input = { type: "prompt", sessionId, messageId: "checkpoint", message: "tool ambiguous" } as const;
  const reply = await first.client.request(input);
  assert.equal(reply.success, false);
  await waitFor("side effect before receipt", gate(env, "ambiguous").started);
  assert.deepEqual({ ...readState(env, sessionId, input.messageId) }, { state: "attempted", response: null });
  const receipt = await first.client.getHostedInputReceipt(sessionId, input.messageId);
  assert.equal(receipt.recovery?.status, "pending_verification");
  assert.equal(receipt.handedToPi.status, "unknown");
  assert.equal(receipt.history.status, "unknown");
  assert.equal(receipt.modelRequest.status, "unknown");
  assert.deepEqual(toolCalls(env), ["ambiguous"]);
  assert.equal(llmCalls(env).length, 1);
  record("before crash", { receipts: [receipt], outcomes: { reply: reply.error, toolEffects: toolCalls(env) } });
  await first.stop("SIGKILL");
  for (let restart = 0; restart < 2; restart++) {
    const reopened = await boot(t, env);
    assert.deepEqual(await reopened.client.getHostedInputReceipt(sessionId, input.messageId), receipt);
    const retry = await reopened.client.request({ ...input, retryOnly: true });
    assert.equal(retry.success, false);
    assert.match(retry.error ?? "", /Pi outcome is unknown/);
    assert.equal((await history(reopened.client, sessionId)).filter((entry: any) => entry.message.role === "user").length, 1);
    assert.deepEqual(toolCalls(env), ["ambiguous"]);
    assert.equal(llmCalls(env).length, 1);
    record(`restart ${restart + 1}`, { entries: (await reopened.client.call({ type: "get_entries", sessionId })).data.entries,
      receipts: [await reopened.client.getHostedInputReceipt(sessionId, input.messageId)], outcomes: { retry: retry.error } });
    await reopened.stop();
  }
  t.diagnostic("receipt writes suppressed after actual consumption: original query remained pending_verification across two restarts, 1 user entry, 1 model call and 1 tool call");
});

hostedContract("late-evidence", "matching late evidence resolves the original uncertain receipt", { timeout: 30_000 }, async (t, env, record) => {
  env.vars.PI_FAKE_HELD_INPUT = "delayed evidence";
  const { client } = await boot(t, env, "late-evidence");
  const sessionId = await create(client, env);
  const input = { type: "prompt", sessionId, messageId: "checkpoint", message: env.vars.PI_FAKE_HELD_INPUT } as const;
  const submitted = client.request(input);
  const held = gate(env, "before-pi-admits");
  await waitFor("held Pi preflight", held.started);
  const pending = await client.getHostedInputReceipt(sessionId, input.messageId);
  assert.equal(pending.recovery?.status, "pending_verification");
  record("held input", { receipts: [pending] });
  held.release();
  assert.equal((await submitted).success, false);
  const receipt = await observedReceipt(client, input);
  assert.equal(receipt.messageId, input.messageId);
  assert.equal(receipt.history.status, "confirmed");
  assert.equal(receipt.handedToPi.status, "unknown");
  assert.equal(receipt.recovery, undefined);
  assert.equal(llmCalls(env).length, 1);
  await waitFor("late-evidence answer", async () => (await history(client, sessionId)).some((entry: any) =>
    entry.message.role === "assistant" && entry.message.content[0]?.text === `echo:${input.message}`));
  record("after provider request", { entries: (await client.call({ type: "get_entries", sessionId })).data.entries, receipts: [receipt] });
});

test("recovery honors acceptance order and rejects withdrawn, stale active-run, changed-writer, and legacy rows", { timeout: 40_000 }, async t => {
  const env = makeEnv();
  const first = await boot(t, env, "hold-dispatch");
  const original = await create(first.client, env);
  const stale = await create(first.client, env);
  const moved = await create(first.client, env);
  async function hold(sessionId: string, messageId: string, type: HostedInputRequest["type"], message: string) {
    const { data: { runId } } = await first.client.call({ type: "get_state", sessionId });
    const reply = await first.client.request({ type, sessionId, messageId, message, expectedRunId: runId });
    assert.equal(reply.success, false);
    assert.match(reply.error ?? "", /dispatch could not be recorded/);
    assert.equal((await first.client.getHostedInputReceipt(sessionId, messageId)).recovery?.status, "pending");
    return runId;
  }
  const runId = await hold(original, "held-withdrawn", "steer", "withdrawn");
  await first.client.call({ type: "cancel_run", sessionId: original, action: "dequeue", expectedRunId: runId });
  await hold(original, "held-z", "follow_up", "queued first");
  await hold(original, "held-a", "follow_up", "queued second");
  await hold(original, "held-starter", "prompt", "start recovered queue");
  await hold(moved, "held-epoch", "prompt", "old epoch");
  await first.client.call({ type: "prompt", sessionId: stale, message: "tool old-run", messageId: "starter" });
  await waitFor("original active target", gate(env, "old-run").started);
  await hold(stale, "held-stale", "steer", "invalid active run");
  await first.stop("SIGKILL");

  const owner = new OwnershipStore(ownershipPathFor(env.serverDir));
  owner.fence(moved, "test-move");
  owner.retire(moved, "test-move", "temporary-owner");
  owner.acquire(moved, 1, "return-move");
  const db = new DatabaseSync(join(env.serverDir, "hosted-inputs.sqlite"));
  try {
    db.prepare("INSERT INTO hosted_inputs (session_id, message_id, target, payload) VALUES (?, ?, ?, ?)")
      .run(original, "legacy", "{}", JSON.stringify({ type: "prompt", message: "legacy indeterminate" }));
  } finally { db.close(); }

  const second = await boot(t, env);
  await observedReceipt(second.client, { type: "follow_up", sessionId: original, messageId: "held-a", message: "queued second" });
  const statuses = await Promise.all([[original, "held-withdrawn"], [stale, "held-stale"], [moved, "held-epoch"], [original, "legacy"]].map(
    ([sessionId, messageId]) => second.client.getHostedInputReceipt(sessionId!, messageId!)));
  assert.deepEqual(statuses.map(receipt => receipt.recovery?.status), ["withdrawn", "invalidated", "invalidated", "pending_verification"]);
  assert.match(JSON.stringify(statuses[1]?.recovery), /original run target/);
  assert.match(JSON.stringify(statuses[2]?.recovery), /writer changed/);
  const expected = ["tool old-run", "start recovered queue", "queued first", "queued second"];
  assert.deepEqual(llmCalls(env).map(call => call.messages.at(-1)?.text), expected);
  const entries = await history(second.client, original);
  assert.deepEqual(entries.filter((entry: any) => entry.message.role === "user").map((entry: any) => entry.message.content[0].text), expected.slice(1));
  assert.deepEqual(toolCalls(env), ["old-run"]);
  t.diagnostic("reverse-sorting IDs reached Pi in durable admission order; withdrawal, active-run expiry, changed writer and legacy ambiguity produced no model input");
});

test("reopening a target visits only its pending inputs with 1 or 16 unrelated subscribed sessions", { timeout: 30_000 }, async t => {
  const env = makeEnv();
  const originalEnv = { ...process.env };
  Object.assign(process.env, env.vars);
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(originalEnv, key)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  });
  const daemon = await startDaemon({ serverDir: env.serverDir });
  const client = await Client.connect(daemon.socketPath);
  t.after(async () => { client.close(); await daemon.stop(); });
  const createSession = async () => {
    const result = await client.request({ type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
    assert.equal(result.success, true, result.error);
    return String(result.sessionId);
  };
  const unrelated: string[] = [];
  for (const size of [1, 16]) {
    while (unrelated.length < size) unrelated.push(await createSession());
    const sessionId = await createSession();
    const messageId = `reopen-${size}`;
    const plan = t.mock.method(HostedInputStore.prototype, "beginAttempt", () => { throw new Error("hold intent"); });
    try {
      const result = await client.request({ type: "prompt", sessionId, messageId, message: messageId });
      assert.match(result.error, /dispatch could not be recorded/);
    } finally { plan.mock.restore(); }
    await daemon.registry.release(sessionId);
    const reads = t.mock.method(HostedInputStore.prototype, "pending");
    const attempts = t.mock.method(HostedInputStore.prototype, "beginAttempt");
    const replies = t.mock.method(HostedInputStore.prototype, "complete");
    const evidence = t.mock.method(HostedInputStore.prototype, "recordEvidence");
    const visits = t.mock.method(daemon.registry.ownership, "get");
    const baseline = client.events.length;
    try {
      const opened = await client.request({ type: "open_session", sessionId });
      assert.equal(opened.success, true, opened.error);
      await waitFor("recovered session settled", () => daemon.registry.get(sessionId)?.session.isIdle);
      const query = await client.request({ type: "get_hosted_input_receipt", sessionId, messageId });
      assert.equal(query.data?.modelRequest.status, "confirmed");
      assert.deepEqual(reads.mock.calls.map(call => call.arguments), [[sessionId]]);
      assert.deepEqual(attempts.mock.calls.map(call => call.arguments), [[sessionId, messageId]]);
      assert.deepEqual(replies.mock.calls.map(call => call.arguments.slice(0, 2)), [[sessionId, messageId]]);
      assert.deepEqual(evidence.mock.calls.map(call => call.arguments.slice(0, 3)),
        ["handedToPi", "history", "modelRequest"].map(stage => [sessionId, messageId, stage]));
      // open_session's existing idle accounting can enumerate the registry. The recovery store and event fan-out stay scoped.
      assert.equal(client.events.slice(baseline).some(event => unrelated.includes(event.sessionId)), false);
      t.diagnostic(`${size} unrelated sessions: 1 scoped pending read, 1 attempt, 1 reply, 3 evidence writes, 0 unrelated events, ${visits.mock.callCount()} total ownership reads including open_session and explicit receipt queries`);
    } finally {
      for (const method of [reads, attempts, replies, evidence, visits]) method.mock.restore();
    }
  }
});

for (const action of ["dequeue", "abort_and_dequeue"] as const) {
  test(`${action} during recovery persists withdrawal across restart and leaves run B alone`, { timeout: 30_000 }, async t => {
    const env = makeEnv();
    const first = await boot(t, env, "hold-dispatch");
    const sessionId = await create(first.client, env);
    const queued = { type: "follow_up", sessionId, messageId: "held-queued", message: "recovered into Pi queue" } as const;
    const held = { type: "follow_up", sessionId, messageId: "held-first", message: "blocked follow-up" } as const;
    const next = { type: "prompt", sessionId, messageId: "held-next", message: "tool withdrawn-during-recovery" } as const;
    for (const input of [queued, held, next]) {
      assert.match((await first.client.request(input)).error ?? "", /dispatch could not be recorded/);
      assert.equal((await first.client.getHostedInputReceipt(sessionId, input.messageId)).recovery?.status, "pending");
    }
    await first.stop();
    env.vars.PI_FAKE_HELD_INPUT = held.message;
    const second = await boot(t, env);
    await waitFor("earlier recovery attempt stays in SDK preflight", gate(env, "before-pi-admits").started);
    const { data: { state } } = await second.client.call({ type: "client_snapshot", sessionId });
    assert.deepEqual(state.followUp, [queued.message]);
    const operationId = action === "abort_and_dequeue" ? next.messageId : undefined;
    const cancel = { type: "cancel_run", sessionId, action, expectedRunId: state.runId, operationId } as const;
    const { data: cancellation } = await second.client.call(cancel);
    const recoveredQueue = { steering: [], followUp: [queued.message] };
    assert.deepEqual(cancellation, operationId ? { sessionId, action, operationId, expectedRunId: state.runId,
      status: "accepted", queue: recoveredQueue } : recoveredQueue);
    const withdrawn = await second.client.getHostedInputReceipt(sessionId, next.messageId);
    assert.equal(withdrawn.recovery?.status, "withdrawn");
    assert.deepEqual({ ...readState(env, sessionId, next.messageId) }, { state: "withdrawn", response: null });
    await second.stop("SIGKILL");

    const { client } = await boot(t, env, "hold-dispatch");
    assert.deepEqual(await client.getHostedInputReceipt(sessionId, next.messageId), withdrawn);
    assert.match((await client.request({ ...next, retryOnly: true })).error ?? "", /withdrawn/);
    assert.equal((await client.getHostedInputReceipt(sessionId, held.messageId)).recovery?.status, "pending_verification");
    assert.equal((await client.call({ ...queued, retryOnly: true })).data.disposition, "queued");
    assert.deepEqual(await history(client, sessionId), []);
    assert.deepEqual(llmCalls(env), []);

    await client.call({ type: "prompt", sessionId, message: "tool run-B" });
    const tool = gate(env, "run-B");
    await waitFor("run B holds its tool", tool.started);
    const { data: { runId: runB } } = await client.call({ type: "get_state", sessionId });
    const pendingB = { type: "follow_up", sessionId, messageId: "held-B", message: "B's durable claim", expectedRunId: runB } as const;
    const queuedB = { type: "follow_up", sessionId, messageId: "queued-B", message: "B's native queue", expectedRunId: runB } as const;
    assert.match((await client.request(pendingB)).error ?? "", /dispatch could not be recorded/);
    assert.equal((await client.call(queuedB)).data.disposition, "queued");

    if (operationId) {
      assert.deepEqual((await client.call({ ...cancel, retryOnly: true })).data, cancellation);
      assert.deepEqual((await client.call(cancel)).data, cancellation);
      assert.match((await client.request({ ...cancel, expectedRunId: runB })).error ?? "", /different request/);
      const other = await create(client, env);
      assert.match((await client.request({ ...cancel, sessionId: other, retryOnly: true })).error ?? "", /No hosted cancellation/);
      await assert.rejects(client.getHostedInputReceipt(other, next.messageId), /No hosted input/);
      const late = (await client.call({ ...cancel, operationId: "late-A" })).data;
      assert.equal(late.status, "rejected");
      assert.match(late.error, /run changed/);
    } else {
      assert.match((await client.request(cancel)).error ?? "", /run changed/);
    }
    const { data: { state: after } } = await client.call({ type: "client_snapshot", sessionId });
    assert.equal(after.runId, runB);
    assert.deepEqual(after.followUp, [queuedB.message]);
    assert.equal(tool.finished(), false);
    assert.equal((await client.getHostedInputReceipt(sessionId, pendingB.messageId)).recovery?.status, "pending");
    const withdrawals = readFileSync(env.logFile + ".withdrawals", "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(withdrawals, [[sessionId, state.runId]]);
    tool.release();
    await observedReceipt(client, queuedB);
    assert.deepEqual(toolCalls(env), ["run-B"]);
    assert.deepEqual(llmCalls(env).map(call => call.messages.at(-1)?.text), ["tool run-B", "gate:run-B", queuedB.message]);
    assert.doesNotMatch(JSON.stringify(await history(client, sessionId)), /recovered into Pi queue|blocked follow-up|withdrawn-during-recovery/);
    t.diagnostic(`${action}: one scoped withdrawal, three original input claims retained, run B's durable claim and native queue unchanged by late A`);
  });
}

test("recovery passes through the execution permissions loaded on reopen", { timeout: 30_000 }, async t => {
  const env = makeEnv();
  const first = await boot(t, env, "clean-stop");
  const sessionId = await create(first.client, env);
  const input = { type: "prompt", sessionId, messageId: "checkpoint", message: "tool blocked-by-policy" } as const;
  const assertLostReply = await first.submitAtAcceptance(input);
  await first.assertCleanExit();
  await assertLostReply();
  assert.equal(readState(env, sessionId, input.messageId)?.state, "pending");

  writeFileSync(join(env.agentDir, "extensions", "guard.ts"), `export default function (pi) {
    pi.on("input", (event) => event.source === "rpc" && event.text === "tool blocked-by-policy"
      ? { action: "handled" } : { action: "continue" });
  }`);
  const second = await boot(t, env);
  const reply = await second.client.call({ ...input, retryOnly: true });
  assert.equal(reply.data.disposition, "handled");
  const receipt = await second.client.getHostedInputReceipt(sessionId, input.messageId);
  assert.equal(receipt.handedToPi.status, "confirmed");
  assert.equal(receipt.history.status, "unknown");
  assert.deepEqual(await history(second.client, sessionId), []);
  assert.deepEqual(llmCalls(env), []);
  assert.deepEqual(toolCalls(env), []);
});
