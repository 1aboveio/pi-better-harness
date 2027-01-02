import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { DaemonClient, HOSTED_INPUT_CAPABILITY } from "../src/index.ts";
import { HostedInputStore } from "../src/hosted-input-store.ts";
import { encodeLine } from "../src/protocol.ts";
import { RemoteClientSession } from "../src/remote-client/session.ts";
import { deliverMessage } from "../src/remote/steer.ts";
import { Client, gate, llmCalls, makeEnv, spawnDaemon, waitFor, type Env } from "./helpers.ts";
import { hostedContract } from "./support/hosted-contract.ts";
import { startHostedContractServer } from "./support/hosted-contract-server.ts";

const image = {
  type: "image", mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
};

function lines(env: Env, suffix: string): string[] {
  const path = env.logFile + suffix;
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

function inputs(env: Env): string[] {
  return lines(env, ".inputs").map(line => JSON.parse(line).text);
}

function readClaims(env: Env, sessionId: string) {
  const db = new DatabaseSync(join(env.serverDir, "hosted-inputs.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT message_id, target, payload, response FROM hosted_inputs WHERE session_id = ? ORDER BY message_id").all(sessionId)
      .map(row => ({ id: row.message_id, target: JSON.parse(String(row.target)), payload: JSON.parse(String(row.payload)),
        response: row.response === null ? null : JSON.parse(String(row.response)) }));
  } finally { db.close(); }
}

async function create(client: Client, env: Env): Promise<string> {
  const reply = await client.request({ type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
  assert.equal(reply.success, true, reply.error);
  return reply.sessionId;
}

async function connect(t: TestContext, socketPath: string) {
  const client = await Client.connect(socketPath);
  t.after(() => client.close());
  return client;
}

async function rpc(client: Client, id: string, body: Record<string, unknown>) {
  const response = client.responseFor(id);
  client.sendRaw(encodeLine({ ...body, id }));
  return response;
}

hostedContract("lost-input-reply", "a lost reply and concurrent retries with distinct RPC IDs claim and admit input once across restart", { timeout: 45_000 }, async (t, env, record) => {
  env.vars.PI_FAKE_HELD_INPUT = "tool once";
  env.vars.PI_FAKE_INPUT_LEDGER = "1";
  const child = await spawnDaemon(env);
  t.after(() => child.child.kill("SIGKILL"));
  const sent = await connect(t, child.socketPath);
  const a = await connect(t, child.socketPath);
  const b = await connect(t, child.socketPath);
  const sessionId = await create(sent, env);
  const { data: { runId } } = await sent.request({ type: "get_state", sessionId });
  assert.ok(runId);
  const original = { type: "prompt", sessionId, messageId: "first-message", message: "tool once", expectedRunId: runId };
  sent.sendRaw(encodeLine({ ...original, id: "discarded-rpc" }));
  const before = gate(env, "before-pi-admits");
  await waitFor("first SDK admission held in preflight", before.started);
  sent.close();
  const retryA = rpc(a, "retry-A", { ...original, retryOnly: true });
  const retryB = rpc(b, "retry-B", original);
  // A read on each socket proves both retry commands reached dispatch while preflight was held.
  await Promise.all([a.request({ type: "get_state", sessionId }), b.request({ type: "get_state", sessionId })]);
  assert.deepEqual(inputs(env), [original.message]);
  const claimed = readClaims(env, sessionId);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0]!.id, original.messageId);
  assert.equal(claimed[0]!.response, null);
  before.release();

  const replies = await Promise.all([retryA, retryB]);
  assert.deepEqual(replies.map(reply => reply.id), ["retry-A", "retry-B"]);
  assert.equal(replies[0].success, true, replies[0].error);
  assert.deepEqual(replies[0].data, replies[1].data);
  const tool = gate(env, "once");
  await waitFor("tool starts", tool.started);
  tool.release();
  await waitFor("the tool's final reply reached history", async () => (await a.request({ type: "get_messages", sessionId })).data.messages.some(
    (message: { role: string; content: Array<{ text?: string }> }) => message.role === "assistant" && message.content[0]?.text === "tool-done:gate:once"));
  assert.deepEqual(lines(env, ".tools"), ["once"]);
  assert.equal(llmCalls(env).filter(call => call.messages.at(-1)?.text === original.message).length, 1);
  const receiptRequest = { type: "get_hosted_input_receipt", sessionId, messageId: original.messageId };
  const beforeRestart = await a.request(receiptRequest);
  assert.equal(beforeRestart.success, true, beforeRestart.error);
  assert.ok((await a.request({ type: "get_messages", sessionId })).data.messages.some(
    (message: { role: string; content: Array<{ text?: string }> }) => message.role === "toolResult" && message.content[0]?.text === "gate:once"));
  for (const stage of ["received", "handedToPi", "history", "modelRequest"]) assert.equal(beforeRestart.data[stage].status, "confirmed");
  record("before restart", { receipts: [beforeRestart.data], outcomes: { replies: replies.map(reply => reply.data) } });

  const exited = once(child.child, "exit");
  child.child.kill("SIGKILL");
  await exited;
  const restarted = await spawnDaemon(env);
  t.after(() => restarted.child.kill("SIGKILL"));
  const after = await connect(t, restarted.socketPath);
  const replay = await rpc(after, "after-restart", { ...original, retryOnly: true });
  assert.deepEqual(replay, { ...replies[0], id: "after-restart" });
  assert.deepEqual((await after.request(receiptRequest)).data, beforeRestart.data);
  assert.deepEqual(inputs(env), [original.message]);
  assert.deepEqual(lines(env, ".tools"), ["once"]);
  assert.equal(readClaims(env, sessionId).length, 1);
  record("after restart", { entries: (await after.request({ type: "get_entries", sessionId })).data.entries,
    receipts: [(await after.request(receiptRequest)).data], outcomes: { retry: replay.data } });
});

test("a killed in-flight input stays unknown and cannot start a new turn", { timeout: 45_000 }, async t => {
  const env = makeEnv();
  env.vars.PI_FAKE_HELD_INPUT = "held message";
  const first = await spawnDaemon(env);
  t.after(() => first.child.kill("SIGKILL"));
  const client = await connect(t, first.socketPath);
  const sessionId = await create(client, env);
  const submission = { type: "steer", sessionId, message: "held message", messageId: "in-flight" };
  const receiptRequest = { type: "get_hosted_input_receipt", sessionId, messageId: submission.messageId };
  client.sendRaw(encodeLine({ ...submission, id: "lost" }));
  await waitFor("input handler crossed SDK boundary", gate(env, "before-pi-admits").started);
  // The gate can become visible before the daemon commits its handoff receipt.
  // Query through the daemon before the separate SQLite connection reads the claim.
  const held = await client.request(receiptRequest);
  assert.equal(held.success, true, held.error);
  assert.equal(held.data.received.status, "confirmed");
  assert.equal(held.data.handedToPi.status, "confirmed");
  assert.deepEqual(held.data.history, { status: "unknown" });
  assert.deepEqual(held.data.modelRequest, { status: "unknown" });
  const claims = readClaims(env, sessionId);
  assert.deepEqual(claims.map(({ id, response }) => ({ id, response })), [{ id: submission.messageId, response: null }]);
  const exited = once(first.child, "exit");
  first.child.kill("SIGKILL");
  await exited;
  const second = await spawnDaemon(env);
  t.after(() => second.child.kill("SIGKILL"));
  const reopened = await connect(t, second.socketPath);
  const receipt = await reopened.request(receiptRequest);
  assert.equal(receipt.success, true, receipt.error);
  assert.deepEqual(receipt.data, held.data);
  const replay = await reopened.request(submission);
  assert.equal(replay.success, false);
  assert.match(replay.error, /Pi outcome is unknown/);
  assert.deepEqual(inputs(env), [submission.message]);
  assert.deepEqual(llmCalls(env), []);
  assert.deepEqual(readClaims(env, sessionId), claims);
});

async function fixture(t: TestContext, vars: Record<string, string> = {}, { periodicMaintenance = true, env = makeEnv() } = {}) {
  const originalEnv = { ...process.env };
  Object.assign(process.env, env.vars, { PI_FAKE_INPUT_LEDGER: "1" }, vars);
  const daemon = await startHostedContractServer({ serverDir: env.serverDir }, env.vars.PI_HOSTED_CONTRACT_CASE);
  // The work-count cases measure RPCs, while the daemon timer sweeps all sessions.
  if (!periodicMaintenance) t.mock.method(daemon, "sweepIdle", async () => {});
  t.after(async () => {
    try { await daemon.stop(); }
    finally {
      for (const key of Object.keys(process.env)) if (!Object.hasOwn(originalEnv, key)) delete process.env[key];
      Object.assign(process.env, originalEnv);
    }
  });
  const client = await connect(t, daemon.socketPath);
  return { env, daemon, client, sessionId: await create(client, env) };
}

hostedContract("identical-inputs", "per-ID receipts link identical queued inputs to separate history and provider requests", { timeout: 30_000 }, async (t, env, record) => {
  const { daemon, client, sessionId } = await fixture(t, { PI_FAKE_RECEIPT_INTERCEPT: "1" }, { env });
  const wire = await DaemonClient.connect(daemon.socketPath);
  t.after(() => wire.close());
  const remote = await RemoteClientSession.connect(wire, sessionId);
  t.after(() => remote.dispose());
  const receipt = (messageId: string) => wire.getHostedInputReceipt(sessionId, messageId);
  const tool = gate(env, "receipt-tool");
  await wire.call({ type: "steer", sessionId, message: "tool receipt-tool", messageId: "starter" });
  await waitFor("tool started and remains held", tool.started);
  assert.equal((await receipt("starter")).modelRequest.status, "confirmed");
  assert.equal(tool.finished(), false);

  const queued = { type: "follow_up", sessionId, message: "identical input", images: [image] };
  for (const messageId of ["first", "second"]) {
    assert.equal((await wire.call({ ...queued, messageId })).data.disposition, "queued");
  }
  const refused = await wire.request({ type: "steer", message: "/slow rejected-tool", messageId: "refused", sessionId });
  assert.equal(refused.success, false);
  assert.match(refused.error!, /Extension command .* cannot be queued/);
  const rejectedBeforePi = await wire.request({ type: "prompt", message: "no queuing behavior", messageId: "not-handed", sessionId });
  assert.match(rejectedBeforePi.error!, /Agent is already processing/);
  const intercepted = await wire.call({ type: "steer", message: "receipt extension echo", messageId: "intercepted", sessionId });
  assert.equal(intercepted.data.disposition, "handled");
  const pending = [];
  const tracked = ["first", "second", "refused", "not-handed", "intercepted"];
  for (const messageId of tracked) {
    const evidence = await receipt(messageId);
    assert.equal(evidence.received.status, "confirmed");
    assert.equal(evidence.handedToPi.status, messageId === "not-handed" ? "unknown" : "confirmed");
    assert.deepEqual(evidence.history, { status: "unknown" });
    assert.deepEqual(evidence.modelRequest, { status: "unknown" });
    pending.push(evidence);
  }
  const changed = await wire.request({ ...queued, messageId: "first", images: [{ ...image, data: "YQ==" }] });
  assert.equal(changed.success, false);
  assert.match(changed.error!, /different request/);
  assert.equal(changed.data, undefined);
  record("held tool", { receipts: pending, outcomes: { refused: refused.error, rejectedBeforePi: rejectedBeforePi.error,
    interception: intercepted.data, changedAttachment: changed.error } });
  assert.equal(llmCalls(env).length, 1);
  assert.equal(gate(env, "rejected-tool").started(), false);
  tool.release();
  await remote.waitForIdle();

  const requests = lines(env, ".requests").map(line => JSON.parse(line));
  const userContent = [{ type: "text", text: queued.message }, image];
  const matching = requests.filter(messages => messages.some((message: any) => message.role === "user" && message.content?.[0]?.text === queued.message));
  assert.equal(matching.length, 3, "two follow-up requests and the extension's request");
  assert.deepEqual(matching.slice(0, 2).map(messages => messages.filter((message: any) => message.role === "user" && message.content?.[0]?.text === queued.message).length), [1, 2]);
  assert.deepEqual(matching[2].at(-1).content, [{ type: "text", text: "receipt extension echo" }]);
  assert.deepEqual(requests[1].slice(0, requests[0].length), requests[0]);
  assert.deepEqual(lines(env, ".tools"), ["receipt-tool"]);

  const { data: { entries: history } } = await wire.call({ type: "get_entries", sessionId });
  const historyIds = history.filter((entry: any) => entry.message?.role === "user" && entry.message.content?.[0]?.text === queued.message).map((entry: any) => entry.id);
  assert.equal(historyIds.length, 2);
  const [first, second] = await Promise.all([receipt("first"), receipt("second")]);
  for (const [index, evidence] of [first, second].entries()) {
    assert.deepEqual(evidence.history, { status: "confirmed", entryId: historyIds[index] });
    assert.equal(evidence.modelRequest.status, "confirmed");
    if (evidence.modelRequest.status === "confirmed") {
      const requestMessage = matching[index][evidence.modelRequest.messageIndex];
      assert.equal(requestMessage, matching[index].at(-1));
      assert.deepEqual(requestMessage.content, userContent);
      assert.deepEqual(requestMessage, history.find((entry: any) => entry.id === historyIds[index]).message);
    }
  }
  assert.notDeepEqual(first.modelRequest, second.modelRequest);
  if (first.modelRequest.status === "confirmed" && second.modelRequest.status === "confirmed") {
    assert.notEqual(first.modelRequest.requestId, second.modelRequest.requestId);
  }
  for (const id of ["refused", "not-handed", "intercepted"]) {
    const evidence = await receipt(id);
    assert.deepEqual(evidence.history, { status: "unknown" });
    assert.deepEqual(evidence.modelRequest, { status: "unknown" });
  }
  assert.equal(history.filter((entry: any) => entry.message?.content?.[0]?.text === "receipt extension echo").length, 1);
  assert.equal(history.at(-1).message?.content?.[0]?.text, "echo:receipt extension echo");
  await wire.call({ ...queued, messageId: "first", retryOnly: true });
  assert.deepEqual(await receipt("first"), first);
  assert.deepEqual(await receipt("second"), second);
  assert.equal(lines(env, ".requests").length, requests.length);

  const other = await create(client, env);
  await assert.rejects(wire.getHostedInputReceipt(other, "first"), /No hosted input/);
  const receipts = await Promise.all(["starter", ...tracked].map(receipt));
  await wire.call({ type: "move_fence", sessionId, moveId: "handoff-fence" });
  const denied = await wire.request({ type: "get_hosted_input_receipt", sessionId, messageId: "first" });
  assert.match(denied.error!, /fenced for a move/);
  assert.equal(denied.data, undefined);
  record("settled", { entries: history, receipts, sessionDenial: { sessionId, error: denied.error! } });
  t.diagnostic(`matched ${historyIds.length} disk entries to ${matching.length} raw requests, with separate first-inclusion receipts`);
});

hostedContract("filtered-input", "a provider request after an uncorrelated context projection leaves model evidence unknown", { timeout: 30_000 }, async (t, env, record) => {
  const { daemon, sessionId } = await fixture(t, { PI_FAKE_RECEIPT_CONTEXT: "1" }, { env });
  const wire = await DaemonClient.connect(daemon.socketPath);
  t.after(() => wire.close());
  const remote = await RemoteClientSession.connect(wire, sessionId);
  t.after(() => remote.dispose());
  await wire.call({ type: "prompt", sessionId, message: "removed from request", messageId: "filtered" });
  await remote.waitForIdle();
  assert.equal(llmCalls(env).length, 1);
  assert.equal(llmCalls(env)[0]!.messages.some(message => message.role === "user"), false);
  const evidence = await wire.getHostedInputReceipt(sessionId, "filtered");
  assert.equal(evidence.history.status, "confirmed");
  const { data: { entries } } = await wire.call({ type: "get_entries", sessionId });
  assert.ok(entries.some((entry: any) =>
    evidence.history.status === "confirmed" && entry.id === evidence.history.entryId && entry.message?.content?.[0]?.text === "removed from request"));
  assert.deepEqual(evidence.modelRequest, { status: "unknown" });
  await wire.call({ type: "close_session", sessionId });
  assert.deepEqual(await wire.getHostedInputReceipt(sessionId, "filtered"), evidence);
  assert.match((await wire.request({ type: "get_messages", sessionId })).error!, /Session not open/);
  record("closed session", { entries, receipts: [evidence] });
});

test("recording and reading evidence touches only the target with one or sixteen unrelated subscribed sessions", { timeout: 30_000 }, async t => {
  const { client, daemon, env, sessionId } = await fixture(t, {}, { periodicMaintenance: false });
  const get = daemon.registry.get.bind(daemon.registry);
  const unrelated: string[] = [];
  for (const size of [1, 16]) {
    while (unrelated.length < size) unrelated.push(await create(client, env));
    const visits = t.mock.method(daemon.registry.ownership, "blockedReason");
    const reads = t.mock.method(HostedInputStore.prototype, "receipt");
    const writes = t.mock.method(HostedInputStore.prototype, "recordEvidence");
    const lookups = t.mock.method(HostedInputStore.prototype, "lookup");
    const claims = t.mock.method(HostedInputStore.prototype, "claim");
    const replies = t.mock.method(HostedInputStore.prototype, "complete");
    const start = client.events.length;
    const messageId = `target-${size}`;
    try {
      const submission = await client.request({ type: "prompt", sessionId, messageId, message: "inspect work counts" });
      assert.equal(submission.success, true, submission.error);
      await waitFor("target SDK turn settled", () => get(sessionId)?.session.isIdle);
      const query = await client.request({ type: "get_hosted_input_receipt", sessionId, messageId });
      assert.equal(query.success, true, query.error);
      assert.equal(query.data.modelRequest.status, "confirmed");
      assert.deepEqual(writes.mock.calls.map(call => call.arguments.slice(0, 3)),
        ["handedToPi", "history", "modelRequest"].map(stage => [sessionId, messageId, stage]));
      for (const method of [claims, lookups, replies, reads]) {
        assert.deepEqual(method.mock.calls.map(call => call.arguments.slice(0, 2)), [[sessionId, messageId]]);
      }
      assert.deepEqual(visits.mock.calls.map(call => call.arguments[0]), [sessionId, sessionId, sessionId]);
      assert.deepEqual([...new Set(client.events.slice(start).map(event => event.sessionId))], [sessionId]);
      t.diagnostic(`${size} unrelated sessions: 1 lookup, 1 claim, 1 reply write, 3 evidence writes, 1 receipt read, 3 ownership checks, 0 unrelated events`);
    } finally {
      for (const method of [visits, reads, writes, lookups, claims, replies]) method.mock.restore();
    }
  }
});

hostedContract("active-steering", "active steering and follow-up keep their order and attachments, with immutable IDs", { timeout: 30_000 }, async (t, env, record) => {
  const { daemon, client, sessionId } = await fixture(t, {}, { env });
  const wire = await DaemonClient.connect(daemon.socketPath);
  t.after(() => wire.close());
  const remote = await RemoteClientSession.connect(wire, sessionId);
  t.after(() => remote.dispose());
  assert.ok(wire.server?.capabilities?.includes(HOSTED_INPUT_CAPABILITY));
  await wire.call({ type: "steer", sessionId, message: "tool barrier", messageId: "start" });
  const barrier = gate(env, "barrier");
  await waitFor("active tool", barrier.started);
  const { data: { runId } } = await wire.call({ type: "get_state", sessionId });
  const steering = { type: "steer", sessionId, message: "change course", images: [image], messageId: "steering", expectedRunId: runId };
  const follow = { type: "follow_up", sessionId, message: "finish later", messageId: "follow" };
  const steerReply = await wire.call(steering);
  const followReply = await wire.call(follow);
  await wire.call({ ...follow, messageId: "same-text-another-id" });
  const alternate = { type: "prompt", sessionId, message: "prompt in follow-up queue", messageId: "alternate", streamingBehavior: "followUp" };
  await wire.call(alternate);
  const mismatches = [
    { ...steering, expectedRunId: "other-target" }, { ...steering, type: "follow_up" },
    { ...steering, message: "different text" }, { ...steering, images: [{ ...image, data: "YQ==" }] },
    { ...alternate, streamingBehavior: "steer" },
  ];
  for (const changed of mismatches) {
    const refusal = await wire.request(changed);
    assert.equal(refusal.success, false);
    assert.equal(refusal.error, "Hosted input message ID already used for a different request");
    assert.equal(refusal.data, undefined);
  }
  assert.equal(llmCalls(env).length, 1);
  barrier.release();
  await waitFor("follow-ups after tool and steering", () => llmCalls(env).some(call => call.messages.at(-1)?.text === alternate.message));
  await remote.waitForIdle();
  assert.deepEqual((await wire.call({ ...steering, retryOnly: true })).data, steerReply.data);
  assert.deepEqual((await wire.call({ ...follow, retryOnly: true })).data, followReply.data);
  const previousTarget = await wire.request({ ...steering, messageId: "new-id-with-stale-target" });
  assert.match(previousTarget.error!, /Remote run changed/);
  assert.deepEqual(inputs(env), ["tool barrier", steering.message, follow.message, follow.message, alternate.message]);
  const [initial, steered] = lines(env, ".requests").map(line => JSON.parse(line));
  assert.equal(steered.at(-2).role, "toolResult");
  assert.deepEqual(steered.at(-1).content, [{ type: "text", text: steering.message }, image]);
  assert.equal(initial[0].role, "system");
  assert.deepEqual(steered.slice(0, initial.length), initial);
  const claims = readClaims(env, sessionId);
  assert.equal(claims.length, 5);
  const claim = claims.find(row => row.id === steering.messageId)!;
  assert.deepEqual(claim.payload.images, [image]);
  assert.equal(claim.target.runId, runId);
  const { data: { entries } } = await wire.call({ type: "get_entries", sessionId });
  assert.equal(entries.at(-1).message?.content?.[0]?.text, `echo:${alternate.message}`);
  record("settled", { entries, receipts: await Promise.all(["start", steering.messageId, follow.messageId, "same-text-another-id", alternate.messageId]
    .map(id => wire.getHostedInputReceipt(sessionId, id))), outcomes: { steer: steerReply.data, followUp: followReply.data, staleRun: previousTarget.error } });

  const other = await create(client, env);
  const lookup = await wire.request({ ...follow, sessionId: other, retryOnly: true });
  assert.match(lookup.error!, /No hosted input/);
  assert.equal(lookup.data, undefined);
  await wire.call({ ...follow, sessionId: other, message: "independent scope" });
  assert.equal(readClaims(env, sessionId).find(row => row.id === follow.messageId)!.payload.message, follow.message);
  assert.equal(readClaims(env, other)[0]!.payload.message, "independent scope");

  daemon.registry.ownership.fence(sessionId, "move-in-progress");
  const blocked = await wire.request({ ...follow, retryOnly: true });
  assert.match(blocked.error!, /fenced for a move/);
  assert.equal(blocked.data, undefined);
});

test("an idle target cannot claim or queue fresh guarded input during preflight", { timeout: 30_000 }, async t => {
  const { env, client, sessionId } = await fixture(t);
  process.env.PI_FAKE_HELD_INPUT = "held";
  const { data: { runId } } = await client.request({ type: "get_state", sessionId });
  assert.ok(runId);
  const start = client.request({ type: "prompt", sessionId, message: "held", messageId: "start" });
  const before = gate(env, "before-pi-admits");
  try {
    await waitFor("input hook held before agent_start", before.started);
    const guardedInputs = [
      { type: "steer", messageId: "late-steer" },
      { type: "follow_up", messageId: "late-follow-up" },
      { type: "prompt", streamingBehavior: "steer", messageId: "late-prompt-steer" },
      { type: "prompt", streamingBehavior: "followUp", messageId: "late-prompt-follow-up" },
    ];
    const replies = await Promise.all(guardedInputs.map(command => client.request({
      ...command, sessionId, message: command.messageId, expectedRunId: runId,
    })));
    assert.deepEqual(replies.map(({ command, success, error }) => ({ command, success, error })), guardedInputs.map(({ type }) => ({
      command: type, success: false, error: "Remote run changed; hosted input skipped",
    })));
    assert.deepEqual(readClaims(env, sessionId).map(row => row.id), ["start"]);
    assert.equal((await client.request({ type: "get_state", sessionId })).data.pendingMessageCount, 0);
    assert.deepEqual(inputs(env), ["held"]);
  } finally {
    before.release();
    await start;
  }
});

test("preflight inputs use the starting turn's queue and retry with their original disposition", { timeout: 30_000 }, async t => {
  const { env, daemon, client, sessionId } = await fixture(t);
  process.env.PI_FAKE_HELD_INPUT = "starting prompt";
  const start = client.request({ type: "prompt", sessionId, message: "starting prompt", messageId: "start" });
  const before = gate(env, "before-pi-admits");
  await waitFor("starting prompt held before streaming", before.started);
  assert.equal((await client.request({ type: "get_state", sessionId })).data.isStreaming, false);
  const steer = { type: "prompt", message: "preflight steer", streamingBehavior: "steer", images: [image], messageId: "preflight-steer", sessionId };
  const follow = { type: "follow_up", message: "preflight follow-up", messageId: "preflight-follow-up", sessionId };
  const queued = await Promise.all([client.request(steer), client.request(follow)]);
  for (const response of queued) assert.equal(response.data.disposition, "queued");
  assert.equal(llmCalls(env).length, 0);
  before.release();
  assert.equal((await start).success, true);
  await waitFor("settled preflight queue", () => daemon.registry.get(sessionId)?.session.isIdle);
  const modelInputs = lines(env, ".requests").map(line => JSON.parse(line));
  assert.deepEqual(modelInputs[0].at(-1).content, [{ type: "text", text: steer.message }, image]);
  assert.equal(modelInputs.at(-1).at(-1).content[0].text, follow.message);
  for (const [index, command] of [steer, follow].entries()) {
    const response = await client.request({ ...command, retryOnly: true });
    assert.deepEqual(response.data, queued[index].data);
  }
  assert.deepEqual(inputs(env), ["starting prompt", steer.message, follow.message]);
  assert.equal(readClaims(env, sessionId).length, 3);
});

hostedContract("input-write-faults", "a failed claim leaves no dispatched input and a failed acknowledgement preserves the in-flight fence", { timeout: 30_000 }, async (t, env, record) => {
  const { daemon, client, sessionId } = await fixture(t, {}, { env });
  const saved = { type: "prompt", sessionId, message: "swallow seed", messageId: "seed" };
  assert.equal((await client.request(saved)).data.disposition, "handled");
  await waitFor("seed command settled", () => !daemon.registry.get(sessionId)?.turnActive);
  const db = new DatabaseSync(join(env.serverDir, "hosted-inputs.sqlite"));
  t.after(() => db.close());
  db.exec(`
    CREATE TRIGGER block_claim BEFORE INSERT ON hosted_inputs WHEN NEW.message_id = 'before'
      BEGIN SELECT RAISE(ABORT, 'injected claim write failure'); END;
    CREATE TRIGGER block_ack BEFORE UPDATE ON hosted_inputs WHEN NEW.message_id = 'after'
      BEGIN SELECT RAISE(ABORT, 'injected acknowledgement write failure'); END;
  `);
  const before = { type: "steer", sessionId, message: "must not be delivered", messageId: "before" };
  const failed = await client.request(before);
  assert.equal(failed.success, false);
  assert.match(failed.error, /storage unavailable; no input was handed to Pi/);
  assert.deepEqual(inputs(env), [saved.message]);
  assert.deepEqual(readClaims(env, sessionId).map(row => row.id), [saved.messageId]);
  db.exec("DROP TRIGGER block_claim");
  const missing = await client.request({ ...before, retryOnly: true });
  assert.match(missing.error, /No hosted input/);

  const after = { type: "prompt", sessionId, message: "swallow acknowledgement", messageId: "after" };
  const unknown = await client.request(after);
  assert.equal(unknown.success, false);
  assert.match(unknown.error, /Pi outcome is unknown/);
  db.exec("DROP TRIGGER block_ack");
  const repeated = await client.request(after);
  assert.equal(repeated.error, unknown.error);
  assert.deepEqual(inputs(env), [saved.message, after.message]);
  assert.equal(readClaims(env, sessionId).find(row => row.id === after.messageId)!.response, null);
  await waitFor("acknowledgement command settled", () => !daemon.registry.get(sessionId)?.turnActive);

  await daemon.registry.maintenance.withIdleSessions("reload", async () => {
    const during = await client.request({ ...saved, retryOnly: true });
    assert.equal(during.success, false);
    assert.match(during.error, /extensions are being updated/);
    assert.equal(during.data, undefined);
  });
  assert.equal((await client.request({ ...saved, retryOnly: true })).data.disposition, "handled");
  const evidence = await client.request({ type: "get_hosted_input_receipt", sessionId, messageId: after.messageId });
  assert.equal(evidence.success, true, evidence.error);
  assert.equal(evidence.data.recovery.status, "pending_verification");
  assert.deepEqual(llmCalls(env), []);
  record("write failures and retries", { receipts: [evidence.data], outcomes: { failedClaim: failed.error, missing: missing.error,
    failedAcknowledgement: unknown.error, retry: repeated.error } });
});

test("a lost CLI steer reply retains the selected command and message ID after the turn ends", { timeout: 30_000 }, async t => {
  const { env, daemon, client, sessionId } = await fixture(t);
  const wire = await DaemonClient.connect(daemon.socketPath);
  t.after(() => wire.close());
  await wire.call({ type: "prompt", sessionId, message: "tool cli-steer" });
  const barrier = gate(env, "cli-steer");
  await waitFor("tool makes CLI select steer", barrier.started);
  const send = wire.call.bind(wire);
  wire.call = async command => {
    const response = await send(command);
    if (command.type === "steer") throw new Error("discarded CLI response");
    return response;
  };
  const message = "CLI steering";
  let messageId: string | undefined;
  await assert.rejects(deliverMessage(wire, sessionId, message), (error: Error) => {
    messageId = /the original steer with messageId (\S+) and retryOnly true/.exec(error.message)?.[1];
    return Boolean(messageId);
  });
  barrier.release();
  await waitFor("steered run finishes", () => daemon.registry.get(sessionId)?.session.isIdle);
  const replay = await rpc(client, "cli-retry", { type: "steer", sessionId, message, messageId, retryOnly: true });
  assert.equal(replay.data.disposition, "queued");
  assert.deepEqual(inputs(env), ["tool cli-steer", message]);

  const unnegotiated = await DaemonClient.connect(daemon.socketPath, { hello: false });
  t.after(() => unnegotiated.close());
  await assert.rejects(unnegotiated.request({ type: "steer", sessionId, message, messageId: "absent", retryOnly: true }), /does not support guarded hosted input/);
});

test("the native remote adapter accepts a caller-supplied ID for an explicit retry on a replacement connection", { timeout: 30_000 }, async t => {
  const { sessionId, daemon, env } = await fixture(t);
  const first = await DaemonClient.connect(daemon.socketPath);
  t.after(() => first.close());
  const remote = await RemoteClientSession.connect(first, sessionId);
  const send = first.call.bind(first);
  first.call = async command => {
    const response = await send(command);
    if (command.type === "prompt") throw new Error("transport lost response");
    return response;
  };
  const request = { messageId: "adapter-message" };
  const message = "swallow adapter input";
  await assert.rejects(remote.prompt(message, request), /transport lost response.*adapter-message/);
  first.close();
  await waitFor("original controller released", () => daemon.registry.get(sessionId)?.hasController === false);
  const second = await DaemonClient.connect(daemon.socketPath);
  t.after(() => second.close());
  const replacement = await RemoteClientSession.connect(second, sessionId);
  assert.equal(await replacement.prompt(message, { ...request, retryOnly: true }), "handled");
  assert.deepEqual(inputs(env), [message]);
});

test("a repeat visits only its addressed session with one or sixteen unrelated sessions", { timeout: 30_000 }, async t => {
  const { client, daemon, env, sessionId } = await fixture(t, {}, { periodicMaintenance: false });
  const request = { type: "prompt", sessionId, message: "swallow repeated", messageId: "repeat" };
  assert.equal((await client.request(request)).data.disposition, "handled");
  await waitFor("original command settled", () => !daemon.registry.get(sessionId)?.turnActive);
  // get_state flushes the session log before replying on the same socket.
  const original = await client.request({ type: "get_state", sessionId });
  assert.equal(original.success, true, original.error);
  assert.ok(original.data.lastSeq > 0);
  assert.equal(client.events.at(-1)?.seq, original.data.lastSeq);
  const get = daemon.registry.get.bind(daemon.registry);
  const blockedReason = daemon.registry.ownership.blockedReason.bind(daemon.registry.ownership);
  const visits: string[] = [];
  const unrelated: string[] = [];
  let oneSessionVisits: number | undefined;
  for (const size of [1, 16]) {
    while (unrelated.length < size) unrelated.push(await create(client, env));
    const start = client.events.length;
    const inspectSession = t.mock.method(daemon.registry, "get", (id: string) => { visits.push(id); return get(id); });
    const inspectOwnership = t.mock.method(daemon.registry.ownership, "blockedReason", (id: string) => { visits.push(id); return blockedReason(id); });
    visits.length = 0;
    try {
      assert.equal((await client.request({ ...request, retryOnly: true })).data.disposition, "handled");
      assert.ok(visits.length > 0);
      assert.deepEqual([...new Set(visits)], [sessionId]);
      oneSessionVisits ??= visits.length;
      assert.equal(visits.length, oneSessionVisits);
    } finally {
      inspectSession.mock.restore();
      inspectOwnership.mock.restore();
    }
    const after = await client.request({ type: "get_state", sessionId });
    assert.equal(after.success, true, after.error);
    assert.deepEqual(client.events.slice(start), []);
    assert.equal(after.data.lastSeq, original.data.lastSeq);
  }
  assert.deepEqual(inputs(env), [request.message]);
});
