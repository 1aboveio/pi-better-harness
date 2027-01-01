import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DaemonClient, HOSTED_CANCELLATION_CAPABILITY, HOSTED_INPUT_CAPABILITY } from "../src/index.ts";
import { encodeLine, type CancellationReceipt, type HostedInputReceiptRequest } from "../src/protocol.ts";
import { Client, gate, llmCalls, makeEnv, spawnDaemon, waitFor, type Env } from "./helpers.ts";
import { hostedContract } from "./support/hosted-contract.ts";

async function start(t: TestContext, env: Env) {
  const daemon = await spawnDaemon(env);
  t.after(() => daemon.child.kill("SIGKILL"));
  return {
    socketPath: daemon.socketPath,
    async connect() {
      const client = await Client.connect(daemon.socketPath);
      t.after(() => client.close());
      return client;
    },
    async crash() {
      const exited = once(daemon.child, "exit");
      assert.equal(daemon.child.kill("SIGKILL"), true);
      assert.deepEqual(await exited, [null, "SIGKILL"]);
    },
  };
}

async function call(client: Client, command: Record<string, unknown>) {
  const reply = await client.request(command);
  assert.equal(reply.success, true, reply.error);
  return reply;
}

async function create(client: Client, env: Env): Promise<string> {
  return (await call(client, { type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } })).sessionId;
}

async function turn(client: Client, env: Env, sessionId: string, name: string): Promise<string> {
  await call(client, { type: "prompt", sessionId, message: `tool ${name}` });
  await waitFor(`${name} tool starts`, gate(env, name).started);
  return (await call(client, { type: "get_state", sessionId })).data.runId;
}

function persisted(env: Env, sessionId: string, operationId: string) {
  const db = new DatabaseSync(join(env.serverDir, "hosted-inputs.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    return db.prepare("SELECT receipt FROM hosted_cancellations WHERE session_id = ? AND operation_id = ?").get(sessionId, operationId)?.receipt;
  } finally { db.close(); }
}

hostedContract("lost-cancellation", "a dropped combined reply can be recovered after B starts and again after a daemon crash", { timeout: 45_000 }, async (t, env, record) => {
  env.vars.PI_FAKE_INPUT_LEDGER = "1";
  const server = await start(t, env);
  const owner = await server.connect();
  const drop = await server.connect();
  const sessionId = await create(owner, env);
  const wire = await DaemonClient.connect(server.socketPath);
  t.after(() => wire.close());
  assert.ok(wire.server?.capabilities?.includes(HOSTED_INPUT_CAPABILITY));
  assert.ok(wire.server?.capabilities?.includes(HOSTED_CANCELLATION_CAPABILITY));
  const receiptRequest = (messageId: string): HostedInputReceiptRequest => ({ type: "get_hosted_input_receipt", sessionId, messageId });
  const expectedRunId = await turn(owner, env, sessionId, "A");
  const restored = { steering: ["tool withdrawn-steer"], followUp: ["tool withdrawn-follow"] };
  const original = { type: "cancel_run", sessionId, operationId: "escape-A", expectedRunId, action: "abort_and_dequeue" };
  const steeringA = { type: "steer", sessionId, message: restored.steering[0], messageId: "steering-A" };
  const followA = { type: "follow_up", sessionId, message: restored.followUp[0], messageId: "follow-A" };
  await call(owner, steeringA);
  await call(owner, followA);
  const withdrawn = await Promise.all([steeringA, followA].map(async ({ messageId }) => {
    const evidence = await wire.getHostedInputReceipt(sessionId, messageId);
    assert.equal(evidence.received.status, "confirmed");
    assert.equal(evidence.handedToPi.status, "confirmed");
    assert.deepEqual(evidence.history, { status: "unknown" });
    assert.deepEqual(evidence.modelRequest, { status: "unknown" });
    return evidence;
  }));
  // The transport harness drops the response after observing it cross the socket.
  // The caller resumes with only its original operation, not the response body.
  const discarded = drop.responseFor("discarded-response").then(() => drop.close());
  drop.sendRaw(encodeLine({ ...original, id: "discarded-response" }));
  await discarded;
  assert.equal(typeof persisted(env, sessionId, original.operationId), "string");
  assert.equal(gate(env, "A").finished(), true);

  const runB = await turn(owner, env, sessionId, "B");
  await call(owner, { type: "steer", sessionId, message: "B steering" });
  const followB = { type: "follow_up", sessionId, message: "B follow-up", messageId: "follow-B" };
  assert.equal((await call(owner, followB)).data.disposition, "queued");
  const queuedB = await wire.getHostedInputReceipt(sessionId, followB.messageId);
  assert.equal(queuedB.handedToPi.status, "confirmed");
  assert.deepEqual(queuedB.history, { status: "unknown" });
  assert.deepEqual(queuedB.modelRequest, { status: "unknown" });
  const reconnect = await server.connect();
  const request = { ...original, retryOnly: true };
  const { data: receipt } = await call(reconnect, request);
  assert.deepEqual(receipt, { sessionId, action: original.action, operationId: original.operationId, expectedRunId, status: "terminated", queue: restored });
  assert.deepEqual((await call(reconnect, original)).data, receipt);
  for (const changed of [{ action: "dequeue" }, { expectedRunId: runB }]) {
    const mismatch = await reconnect.request({ ...request, ...changed });
    assert.equal(mismatch.success, false);
    assert.match(mismatch.error, /different request/);
    assert.equal(mismatch.data, undefined);
  }
  const anotherSession = await create(reconnect, env);
  const isolated = await reconnect.request({ ...request, sessionId: anotherSession });
  assert.equal(isolated.success, false);
  assert.match(isolated.error, /No hosted cancellation/);
  assert.equal(isolated.data, undefined);
  await assert.rejects(wire.getHostedInputReceipt(anotherSession, steeringA.messageId), /No hosted input/);
  const late = { ...original, operationId: "late-A" };
  const rejected = (await call(reconnect, late)).data;
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.error, /run changed/);
  assert.deepEqual((await call(reconnect, { ...late, retryOnly: true })).data, rejected);
  const { state } = (await call(owner, { type: "client_snapshot", sessionId })).data;
  assert.equal(state.runId, runB);
  assert.equal(state.isStreaming, true);
  assert.deepEqual(state.steering, ["B steering"]);
  assert.deepEqual(state.followUp, ["B follow-up"]);
  assert.equal(gate(env, "B").finished(), false);
  record("B active", { cancellations: [receipt, rejected], receipts: [...withdrawn, queuedB],
    outcomes: { steering: state.steering, followUp: state.followUp, isolated: isolated.error } });
  gate(env, "B").release();
  await waitFor("B's follow-up reached the provider", () => llmCalls(env).some(call => call.messages.at(-1)?.text === "B follow-up"));
  await waitFor("B finished", async () => !(await call(owner, { type: "get_state", sessionId })).data.isStreaming);
  const deliveredB = await wire.getHostedInputReceipt(sessionId, followB.messageId);
  assert.deepEqual(deliveredB.handedToPi, queuedB.handedToPi);
  if (deliveredB.history.status !== "confirmed" || deliveredB.modelRequest.status !== "confirmed") {
    assert.fail(`B's follow-up lacked delivery evidence: ${JSON.stringify(deliveredB)}`);
  }
  const { entryId } = deliveredB.history;
  const { data: { entries } } = await call(owner, { type: "get_entries", sessionId });
  const entry = entries.find((row: { id: string }) => row.id === entryId);
  assert.equal(entry?.message.role, "user");
  assert.deepEqual(entry.message.content, [{ type: "text", text: followB.message }]);
  const requests = readFileSync(env.logFile + ".requests", "utf8").trim().split("\n").map(line => JSON.parse(line));
  const providerRequest = requests.find(messages => messages.at(-1)?.content?.[0]?.text === followB.message);
  const providerMessage = providerRequest?.[deliveredB.modelRequest.messageIndex];
  assert.deepEqual(providerMessage, entry.message);
  assert.equal(Object.hasOwn(providerMessage, "piBetterHostedInputReceipt"), false);
  for (const evidence of withdrawn) assert.deepEqual(await wire.getHostedInputReceipt(sessionId, evidence.messageId), evidence);
  await server.crash();

  const restarted = await start(t, env);
  const after = await restarted.connect();
  assert.deepEqual((await call(after, request)).data, receipt);
  assert.deepEqual((await call(after, { ...late, retryOnly: true })).data, rejected);
  await call(after, { ...steeringA, retryOnly: true });
  for (const evidence of [...withdrawn, deliveredB]) {
    assert.deepEqual((await call(after, { ...receiptRequest(evidence.messageId) })).data, evidence);
  }
  const { data } = await call(after, { type: "get_messages", sessionId });
  assert.doesNotMatch(JSON.stringify(data.messages), /withdrawn-steer|withdrawn-follow/);
  assert.doesNotMatch(JSON.stringify(llmCalls(env)), /withdrawn-steer|withdrawn-follow/);
  assert.equal(readFileSync(env.logFile + ".tools", "utf8"), "A\nB\n");
  assert.equal(data.messages.at(-1)?.content?.[0]?.text, "echo:B follow-up");
  record("after restart", { entries: (await call(after, { type: "get_entries", sessionId })).data.entries,
    receipts: [...withdrawn, deliveredB], cancellations: [receipt, rejected] });
  t.diagnostic("A's withdrawn messages kept unknown history and model evidence; B's follow-up matched its history and provider request; restart retained both kinds of receipt; tool calls A=1 B=1 withdrawn=0");
});

hostedContract("crash-during-cancellation", "a crash after dequeue and abort initiation leaves an indeterminate receipt and cannot touch the next run", { timeout: 45_000 }, async (t, env, record) => {
  env.vars.PI_FAKE_HOLD_GATE_ON_ABORT = "crashed";
  const server = await start(t, env);
  const client = await server.connect();
  const sessionId = await create(client, env);
  const expectedRunId = await turn(client, env, sessionId, "crashed");
  const original = { type: "cancel_run", sessionId, operationId: "indeterminate", expectedRunId, action: "abort_and_dequeue" };
  const withdrawn = { type: "steer", sessionId, message: "tool crash-withdrawn", messageId: "crash-steering" };
  await call(client, withdrawn);
  client.sendRaw(encodeLine({ ...original, id: "interrupted-rpc" }));
  await waitFor("Pi signaled abort while the tool remains held", () => existsSync(join(env.gateDir, "crashed.aborted")));
  assert.equal((await call(client, { type: "get_state", sessionId })).data.pendingMessageCount, 0);
  assert.equal(gate(env, "crashed").finished(), false);
  assert.equal(persisted(env, sessionId, original.operationId), null);
  record("aborting before receipt", { outcomes: { pendingMessageCount: 0, toolStillHeld: true } });
  await server.crash();

  const after = await (await start(t, env)).connect();
  const next = await turn(after, env, sessionId, "after-crash");
  await call(after, { type: "steer", sessionId, message: "next turn only" });
  const expected = { sessionId, operationId: original.operationId, action: "abort_and_dequeue", expectedRunId,
    status: "pending_verification" } satisfies CancellationReceipt;
  const cancellations: CancellationReceipt[] = [];
  for (const request of [original, { ...original, retryOnly: true }]) {
    const { data } = await call(after, request);
    assert.deepEqual(data, expected);
    cancellations.push(data);
  }
  await call(after, withdrawn);
  const { state } = (await call(after, { type: "client_snapshot", sessionId })).data;
  assert.equal(state.runId, next);
  assert.deepEqual(state.steering, ["next turn only"]);
  assert.equal(gate(env, "after-crash").finished(), false);
  gate(env, "after-crash").release();
  await waitFor("next turn steering reached the provider", () => llmCalls(env).some(call => call.messages.at(-1)?.text === "next turn only"));
  assert.doesNotMatch(JSON.stringify(llmCalls(env)), /crash-withdrawn/);
  const { entries } = await waitFor("next turn's final answer is persisted", async () => {
    const { data } = await call(after, { type: "get_entries", sessionId });
    return data.entries.at(-1)?.message?.content?.[0]?.text === "echo:next turn only" ? data : undefined;
  });
  assert.equal(readFileSync(env.logFile + ".tools", "utf8"), "crashed\nafter-crash\n");
  record("after restart", { entries, cancellations, outcomes: { steering: state.steering } });
  t.diagnostic("SIGKILL after zero queued inputs and an observed abort signal, with the tool held and final SQLite receipt absent; restart reports pending verification");
});

test("the line console reads A's abort receipt on reconnect while B's question stays pending", { timeout: 30_000 }, async t => {
  const env = makeEnv();
  const server = await start(t, env);
  const client = await server.connect();
  const sessionId = await create(client, env);
  const runId = await turn(client, env, sessionId, "console-A");
  async function consolePeer() {
    const cli = fileURLToPath(new URL("../src/remote-cli.ts", import.meta.url));
    const peer = spawn(process.execPath, [cli, "console", sessionId], { cwd: env.cwd, env: { ...process.env, ...env.vars }, stdio: "pipe" });
    t.after(() => peer.kill("SIGKILL"));
    const closed = once(peer, "close");
    let stdout = "";
    let stderr = "";
    peer.stdout.on("data", data => { stdout += data; });
    peer.stderr.on("data", data => { stderr += data; });
    await waitFor("line console attached", () => stdout.includes("-- attached to "));
    return {
      send: (command: string) => peer.stdin.write(`${command}\n`),
      output: () => stdout,
      async close() {
        peer.stdin.end();
        assert.deepEqual(await closed, [0, null], stderr);
      },
    };
  }
  const first = await consolePeer();
  assert.match(first.output(), /\/abort-result <operation-id> <run-id> reads its receipt/);
  first.send("/abort");
  const lookup = await waitFor("console prints its receipt lookup", () => first.output().match(/Cancellation receipt lookup: (\/abort-result [^\n]+)/)?.[1]);
  assert.equal(lookup.split(" ").at(-1), runId);
  await waitFor("console observes termination", () => first.output().includes("Cancellation terminated"));
  await first.close();
  const second = await consolePeer();
  await call(client, { type: "prompt", sessionId, message: "ask B question" });
  await waitFor("B's question is displayed", () => second.output().includes("? B question"));
  const { data: before } = await call(client, { type: "get_state", sessionId });
  assert.notEqual(before.runId, runId);
  assert.equal(before.needsInput.length, 1);
  second.send(lookup);
  await waitFor("the next console reads A's termination", () => second.output().includes("Cancellation terminated"));
  second.send(`${lookup} extra`);
  await waitFor("malformed lookup gets its usage error", () => second.output().includes("error: Usage: /abort-result <operation-id> <run-id>"));
  second.send(`/abort-result ${lookup.split(" ")[1]} ${before.runId}`);
  await waitFor("mismatched lookup gets its RPC error", () => second.output().includes("error: Hosted cancellation operation ID already used for a different request"));

  const { data: pending } = await call(client, { type: "get_state", sessionId });
  assert.equal(pending.runId, before.runId);
  assert.equal(pending.isStreaming, true);
  assert.deepEqual(pending.needsInput, before.needsInput);
  const answer = "the operator's answer";
  second.send(answer);
  const history = await waitFor("B receives the ordinary operator answer", async () => {
    const { data } = await call(client, { type: "get_messages", sessionId });
    const messages = JSON.stringify(data.messages);
    return messages.includes(`answer:${answer}`) ? messages : undefined;
  });
  assert.doesNotMatch(history, /\/abort-result/);
  assert.doesNotMatch(JSON.stringify(llmCalls(env)), /\/abort-result/);
  assert.deepEqual((await call(client, { type: "get_state", sessionId })).data.needsInput, []);
  await second.close();
  t.diagnostic("A's receipt and lookup errors left B's original dialog pending until the ordinary answer; no lookup entered B's history or provider requests");
});
