import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { DaemonClient, HOSTED_INPUT_CAPABILITY, startDaemon } from "../src/index.ts";
import { encodeLine } from "../src/protocol.ts";
import { RemoteClientSession } from "../src/remote-client/session.ts";
import { deliverMessage } from "../src/remote/steer.ts";
import { Client, gate, llmCalls, makeEnv, spawnDaemon, waitFor, type Env } from "./helpers.ts";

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

test("a lost reply and concurrent retries with distinct RPC IDs claim and admit input once across restart", { timeout: 45_000 }, async t => {
  const env = makeEnv();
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
  await waitFor("settled history", async () => (await a.request({ type: "get_messages", sessionId })).data.messages.some(
    (entry: { role: string }) => entry.role === "toolResult"));
  assert.deepEqual(lines(env, ".tools"), ["once"]);
  assert.equal(llmCalls(env).filter(call => call.messages.at(-1)?.text === original.message).length, 1);

  const exited = once(child.child, "exit");
  child.child.kill("SIGKILL");
  await exited;
  const restarted = await spawnDaemon(env);
  t.after(() => restarted.child.kill("SIGKILL"));
  const after = await connect(t, restarted.socketPath);
  const replay = await rpc(after, "after-restart", { ...original, retryOnly: true });
  assert.deepEqual(replay, { ...replies[0], id: "after-restart" });
  assert.deepEqual(inputs(env), [original.message]);
  assert.deepEqual(lines(env, ".tools"), ["once"]);
  assert.equal(readClaims(env, sessionId).length, 1);
});

test("a killed in-flight input stays unknown and cannot start a new turn", { timeout: 45_000 }, async t => {
  const env = makeEnv();
  env.vars.PI_FAKE_HELD_INPUT = "held message";
  const first = await spawnDaemon(env);
  t.after(() => first.child.kill("SIGKILL"));
  const client = await connect(t, first.socketPath);
  const sessionId = await create(client, env);
  const submission = { type: "steer", sessionId, message: "held message", messageId: "in-flight" };
  client.sendRaw(encodeLine({ ...submission, id: "lost" }));
  await waitFor("input handler crossed SDK boundary", gate(env, "before-pi-admits").started);
  assert.equal(readClaims(env, sessionId)[0]!.response, null);
  const exited = once(first.child, "exit");
  first.child.kill("SIGKILL");
  await exited;
  const second = await spawnDaemon(env);
  t.after(() => second.child.kill("SIGKILL"));
  const reopened = await connect(t, second.socketPath);
  const replay = await reopened.request(submission);
  assert.equal(replay.success, false);
  assert.match(replay.error, /Pi outcome is unknown/);
  assert.deepEqual(inputs(env), [submission.message]);
  assert.deepEqual(llmCalls(env), []);
  assert.equal(readClaims(env, sessionId).length, 1);
});

async function fixture(t: TestContext) {
  const env = makeEnv();
  const originalEnv = { ...process.env };
  Object.assign(process.env, env.vars, { PI_FAKE_INPUT_LEDGER: "1" });
  const daemon = await startDaemon({ serverDir: env.serverDir });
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

test("active steering and follow-up keep their order and attachments, with immutable IDs", { timeout: 30_000 }, async t => {
  const { env, daemon, client, sessionId } = await fixture(t);
  const wire = await DaemonClient.connect(daemon.socketPath);
  t.after(() => wire.close());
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
  await waitFor("fully settled", () => daemon.registry.get(sessionId)?.session.isIdle);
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

test("a failed claim leaves no input in Pi, and a failed acknowledgement preserves the in-flight fence", { timeout: 30_000 }, async t => {
  const { env, daemon, client, sessionId } = await fixture(t);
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
  const { client, daemon, env, sessionId } = await fixture(t);
  const request = { type: "prompt", sessionId, message: "swallow repeated", messageId: "repeat" };
  assert.equal((await client.request(request)).data.disposition, "handled");
  await waitFor("original command settled", () => !daemon.registry.get(sessionId)?.turnActive);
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
      assert.deepEqual(client.events.slice(start), []);
      oneSessionVisits ??= visits.length;
      assert.equal(visits.length, oneSessionVisits);
    } finally {
      inspectSession.mock.restore();
      inspectOwnership.mock.restore();
    }
  }
  assert.deepEqual(inputs(env), [request.message]);
});
