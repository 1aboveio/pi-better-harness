import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { DaemonClient } from "../src/client.ts";
import { HostedInputStore } from "../src/hosted-input-store.ts";
import { socketPathFor } from "../src/paths.ts";
import { encodeLine, HOSTED_CANCELLATION_CAPABILITY, HOSTED_INPUT_CAPABILITY, HOSTED_INPUT_RECEIPT_CAPABILITY,
  HOSTED_INPUT_SNAPSHOT_CAPABILITY, LineDecoder, type CancellationIdentity } from "../src/protocol.ts";
import { RemoteClientSession } from "../src/remote-client/session.ts";
import { startDaemon } from "../src/server.ts";
import { Client, gate, llmCalls, makeEnv, waitFor } from "./helpers.ts";

const image = {
  type: "image", mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
};

async function fixture(t: TestContext) {
  const env = makeEnv();
  const logs: string[] = [];
  Object.assign(process.env, env.vars, { PI_FAKE_INPUT_LEDGER: "1" });
  const daemon = await startDaemon({ serverDir: env.serverDir, eventLog: { maxEvents: 24, ringSize: 4 }, log: line => logs.push(line) });
  const sockets: { close(): void }[] = [];
  t.after(async () => {
    for (const socket of sockets) socket.close();
    await daemon.stop();
  });
  const wire = async (path = daemon.socketPath) => {
    const client = await DaemonClient.connect(path);
    sockets.push(client);
    return client;
  };
  const raw = async () => {
    const client = await Client.connect(daemon.socketPath);
    sockets.push(client);
    return client;
  };
  const owner = await wire();
  const create = async (client = owner) => (await client.call({
    type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" },
  })).sessionId as string;
  const sessionId = await create();
  return { env, daemon, owner, create, wire, raw, sessionId, logs };
}

type Frame = Record<string, any>;

/** Let the real daemon answer, then control when frames reach the client. */
async function proxy(t: TestContext, path: string, target: string,
  fromDaemon: (frame: Frame, forward: () => void, disconnect: () => void) => void) {
  if (process.platform !== "win32") mkdirSync(dirname(path), { recursive: true });
  const sockets = new Set<Socket>();
  const requests: Frame[] = [];
  const server = createServer(front => {
    const back = connect(target);
    for (const socket of [front, back]) {
      sockets.add(socket);
      socket.setEncoding("utf8");
      socket.once("close", () => { sockets.delete(socket); front.destroy(); back.destroy(); });
      socket.on("error", () => socket.destroy());
    }
    const commands = new LineDecoder(line => {
      requests.push(JSON.parse(line));
      back.write(`${line}\n`);
    }, () => front.destroy());
    const events = new LineDecoder(line => fromDaemon(JSON.parse(line), () => {
      if (!front.destroyed) front.write(`${line}\n`);
    }, () => front.destroy()), () => back.destroy());
    front.on("data", chunk => commands.push(String(chunk)));
    back.on("data", chunk => events.push(String(chunk)));
  });
  server.listen(path);
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return requests;
}

function ledger(env: ReturnType<typeof makeEnv>, change: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(join(env.serverDir, "hosted-inputs.sqlite"));
  try { change(db); } finally { db.close(); }
}

test("reconnect recovers pruned per-ID receipts and a dropped cancellation reply while the next turn runs", { timeout: 25_000 }, async t => {
  const { env, daemon, owner, wire, raw, sessionId } = await fixture(t);
  const old = await wire();
  const initial = await RemoteClientSession.connect(old, sessionId);
  await initial.prompt("finished before disconnect", { messageId: "finished" });
  await initial.waitForIdle();
  assert.equal((await initial.getHostedInputReceipt("finished")).modelRequest.status, "confirmed");
  const oldCursor = { sinceSeq: initial.lastSeq, generation: initial.generation };
  const oldEvents: Frame[] = [];
  old.onEvent(event => oldEvents.push(event));
  const oldClosed = onceClose(old);
  old.close();
  await oldClosed;
  assert.deepEqual(initial.getHostedInputStatus("finished"), { status: "unavailable" });

  ledger(env, db => db.prepare("INSERT INTO hosted_inputs (session_id,message_id,target,payload) VALUES (?,?,?,?)")
    .run(sessionId, "old-pending-row", "{}", JSON.stringify({ type: "prompt", message: "must never execute" })));

  const firstTool = gate(env, "before-cancel");
  const preflight = gate(env, "before-pi-admits");
  const barrier = gate(env, "reconnect");
  for (const gate of [firstTool, preflight, barrier]) t.after(gate.release);
  await owner.call({ type: "prompt", sessionId, message: "tool before-cancel", messageId: "starter" });
  await waitFor("tool held before cancellation", firstTool.started);
  const retained = await raw();
  const replay = await retained.request({ type: "subscribe", sessionId, ...oldCursor });
  assert.equal(replay.data.truncated, false);
  await waitFor("retained receipt replay", () => retained.events.some(event => event.event.messageId === "starter"));
  assert.equal(retained.events[0].seq, oldCursor.sinceSeq + 1);
  const { data: { runId } } = await owner.call({ type: "get_state", sessionId });
  // The two ledgers must accept the same session and identifier independently.
  const cancellation: CancellationIdentity = { operationId: "withdrawn", expectedRunId: runId, action: "abort_and_dequeue" };
  const cancel = { type: "cancel_run", sessionId, ...cancellation };
  const withdrawn = "tool withdrawn-private";
  await owner.call({ type: "steer", sessionId, messageId: cancellation.operationId, message: withdrawn });

  const path = socketPathFor(join(env.root, "proxy"));
  const snapshots: { frame: Frame; forward: () => void }[] = [];
  const subscriptions: Frame[] = [];
  const duplicated: number[] = [];
  let dropCancellation = true;
  const requests = await proxy(t, path, daemon.socketPath, (frame, forward, disconnect) => {
    if (frame.command === "cancel_run" && dropCancellation) {
      dropCancellation = false;
      disconnect();
      return;
    }
    if (frame.command === "client_snapshot" && frame.data?.hostedInputs && snapshots.length < 2) {
      snapshots.push({ frame, forward });
      return;
    }
    if (frame.command === "subscribe") subscriptions.push(frame);
    forward();
    if (frame.event?.messageId === "between") { duplicated.push(frame.seq); forward(); }
  });
  const replacement = await wire(path);
  for (const capability of [HOSTED_INPUT_CAPABILITY, HOSTED_INPUT_RECEIPT_CAPABILITY, HOSTED_INPUT_SNAPSHOT_CAPABILITY, HOSTED_CANCELLATION_CAPABILITY]) {
    assert.ok(replacement.server?.capabilities?.includes(capability), capability);
  }
  const attached = RemoteClientSession.connect(replacement, sessionId);
  const first = await waitFor("first snapshot held at socket", () => snapshots[0]);
  const hosted = daemon.registry.get(sessionId)!;
  const clears = t.mock.method(hosted.session, "clearQueue");
  const aborts = t.mock.method(hosted.session, "abort");
  assert.deepEqual(first.frame.data.hostedInputs.queuedMessageIds, ["withdrawn"]);
  const interrupted = await wire(path);
  await assert.rejects(interrupted.call(cancel), /connection closed/);
  assert.equal(firstTool.finished(), true);

  const expectedCancellation = { sessionId, ...cancellation, status: "terminated", queue: { steering: [withdrawn], followUp: [] } };
  const heldInput = process.env.PI_FAKE_HELD_INPUT;
  process.env.PI_FAKE_HELD_INPUT = "tool reconnect";
  const startNext = owner.call({ type: "prompt", sessionId, message: "tool reconnect", messageId: "next-run" });
  try {
    await waitFor("B's prompt held in Pi preflight", preflight.started);
    const early = await replacement.call({ ...cancel, retryOnly: true });
    assert.deepEqual(early.data, expectedCancellation);
    assert.equal(preflight.finished(), false);
  } finally {
    if (heldInput === undefined) delete process.env.PI_FAKE_HELD_INPUT;
    else process.env.PI_FAKE_HELD_INPUT = heldInput;
    preflight.release();
  }
  await startNext;
  await waitFor("B's tool held across snapshot recovery", barrier.started);
  await owner.call({ type: "steer", sessionId, messageId: "queued", message: "queued after tool", images: [image] });
  for (let n = 0; n < 36; n++) hosted.publishRuntimeEvent({ type: "fixture_progress", n });
  first.forward();
  const second = await waitFor("recovery snapshot held at socket", () => snapshots[1]);
  assert.equal(subscriptions[0]?.data.truncated, true);
  assert.equal(subscriptions[0]?.data.replayed, 0);
  const queuedAtCut = second.frame.data.hostedInputs.queuedMessageIds;
  assert.deepEqual(queuedAtCut, ["queued"]);
  assert.ok(second.frame.data.hostedInputs.receipts.some((item: Frame) => item.messageId === "finished" && item.modelRequest.status === "confirmed"));
  await owner.call({ type: "follow_up", sessionId, messageId: "between", message: "queued during snapshot" });
  second.forward();
  const remote = await attached;
  assert.equal(subscriptions[1]?.data.truncated, false);
  assert.deepEqual(subscriptions[1]?.data.generation, remote.generation);
  assert.ok(duplicated.length > 0);
  assert.equal(remote.lastSeq, subscriptions[1]?.data.lastSeq);
  assert.deepEqual(await remote.readCancellation(cancellation), expectedCancellation);
  assert.equal(barrier.finished(), false);
  assert.deepEqual(remote.getSteeringMessages(), ["queued after tool"]);
  assert.deepEqual(remote.getFollowUpMessages(), ["queued during snapshot"]);
  assert.equal(clears.mock.callCount(), 1);
  assert.equal(aborts.mock.callCount(), 1);
  for (const id of ["queued", "between", "withdrawn", "old-pending-row", "finished"]) {
    const status = remote.getHostedInputStatus(id);
    assert.equal(status.status, "available");
    assert.deepEqual(status.receipt, await remote.getHostedInputReceipt(id));
    assert.equal(status.queued, id === "queued" || id === "between", id);
    if (id === "old-pending-row") {
      for (const item of [status.receipt.handedToPi, status.receipt.history, status.receipt.modelRequest]) assert.deepEqual(item, { status: "unknown" });
    }
    if (id === "withdrawn") {
      assert.equal(status.receipt.handedToPi.status, "confirmed");
      assert.deepEqual(status.receipt.history, { status: "unknown" });
      assert.deepEqual(status.receipt.modelRequest, { status: "unknown" });
    }
  }
  const lateEvents: Frame[] = [];
  remote.subscribe(event => { lateEvents.push(event); });
  const oldCount = oldEvents.length;
  barrier.release();
  await waitFor("live receipt and queue updates", () => {
    const queued = remote.getHostedInputStatus("queued");
    const between = remote.getHostedInputStatus("between");
    return queued.status === "available" && !queued.queued && queued.receipt.modelRequest.status === "confirmed" &&
      between.status === "available" && !between.queued && between.receipt.modelRequest.status === "confirmed";
  });
  await remote.waitForIdle();
  const receivedBetween = lateEvents.filter(event => event.type === "hosted_input_receipt" && event.messageId === "between");
  assert.deepEqual(receivedBetween.flatMap(event => Object.keys(event.evidence)).sort(), ["history", "modelRequest"]);
  assert.equal(oldEvents.length, oldCount);
  assert.ok(remote.messages.some(message => message.content?.some?.((part: Frame) => part.type === "image" && part.data === image.data)));
  assert.deepEqual(readFileSync(env.logFile + ".tools", "utf8").trim().split("\n"), ["before-cancel", "reconnect"]);
  assert.deepEqual(readFileSync(env.logFile + ".inputs", "utf8").trim().split("\n").map(line => JSON.parse(line).text),
    ["finished before disconnect", "tool before-cancel", withdrawn, "tool reconnect", "queued after tool", "queued during snapshot"]);
  const calls = llmCalls(env);
  assert.equal(calls.filter(call => call.messages.at(-1)?.text === "queued during snapshot").length, 1);
  assert.ok(calls.every(call => call.messages.every(message => message.text !== withdrawn)));
  assert.deepEqual(requests.filter(item => ["prompt", "steer", "follow_up"].includes(item.type)), []);
  assert.equal(requests.filter(request => request.type === "cancel_run" && !request.retryOnly).length, 1);
  await owner.call({ type: "move_fence", sessionId, moveId: "withdrawal-revocation" });
  const denied = await owner.request({ ...cancel, retryOnly: true });
  assert.equal(denied.success, false);
  assert.match(denied.error ?? "", /fenced/);
  assert.equal(denied.data, undefined);
  assert.ok(!JSON.stringify(denied).includes(withdrawn));
  t.diagnostic(`retained replay from ${oldCursor.sinceSeq}, truncated snapshot at ${first.frame.data.lastSeq}, recovered at ${second.frame.data.lastSeq}, ${duplicated.length} duplicated frames; one dequeue and abort, A receipt recovered during B preflight and B's tool, zero withdrawn deliveries`);
  remote.dispose();
});

function onceClose(client: DaemonClient): Promise<void> {
  return new Promise(resolve => client.onClose(resolve));
}

test("a delayed receipt from a detached socket cannot regress a new attachment", { timeout: 15_000 }, async t => {
  const { env, daemon, owner, wire, sessionId } = await fixture(t);
  const barrier = gate(env, "late");
  t.after(barrier.release);
  await owner.call({ type: "prompt", sessionId, messageId: "starter", message: "tool late" });
  await waitFor("tool holds queued input", barrier.started);
  await owner.call({ type: "follow_up", sessionId, messageId: "target", message: "later" });
  const path = socketPathFor(join(env.root, "late-proxy"));
  let held: { frame: Frame; forward: () => void } | undefined;
  const requests = await proxy(t, path, daemon.socketPath, (frame, forward) => {
    if (frame.command === "get_hosted_input_receipt") held = { frame, forward };
    else forward();
  });
  const old = await wire(path);
  const remote = await RemoteClientSession.connect(old, sessionId);
  const oldEvents: Frame[] = [];
  old.onEvent(event => oldEvents.push(event));
  const pending = remote.getHostedInputReceipt("target");
  const rejected = assert.rejects(pending, /remote transport changed/);
  const late = await waitFor("old receipt held", () => held);
  assert.equal(late.frame.data.modelRequest.status, "unknown");
  remote.dispose();
  // Synchronize with the unsubscribe and lease release, keeping the old socket open.
  await old.call({ type: "get_state", sessionId });
  assert.equal(requests.filter(request => request.type === "unsubscribe").length, 1);
  const before = oldEvents.length;
  const replacement = await RemoteClientSession.connect(await wire(), sessionId);
  barrier.release();
  await replacement.waitForIdle();
  const latest = replacement.getHostedInputStatus("target");
  assert.equal(latest.status, "available");
  assert.equal(latest.receipt.modelRequest.status, "confirmed");
  late.forward();
  await rejected;
  await old.call({ type: "get_state", sessionId });
  assert.equal(oldEvents.length, before);
  assert.deepEqual(replacement.getHostedInputStatus("target"), latest);
  replacement.dispose();
});

test("read loss is unavailable and a fence denies in-flight snapshots, receipts and attachments", { timeout: 15_000 }, async t => {
  const { env, daemon, owner, wire, raw, create, sessionId, logs } = await fixture(t);
  await owner.call({ type: "prompt", sessionId, messageId: "private", message: "private image", images: [image] });
  const hosted = daemon.registry.get(sessionId)!;
  await hosted.session.waitForIdle();
  const other = await create();
  await assert.rejects(owner.getHostedInputReceipt(other, "private"), /No hosted input/);

  ledger(env, db => db.prepare("UPDATE hosted_input_evidence SET evidence = 'broken' WHERE session_id = ? AND message_id = ? AND stage = 'history'")
    .run(sessionId, "private"));
  const client = await wire();
  const remote = await RemoteClientSession.connect(client, sessionId);
  assert.deepEqual(remote.getHostedInputStatus("private"), { status: "unavailable" });
  await assert.rejects(remote.getHostedInputReceipt("private"), /^Error: Hosted input receipt unavailable$/);
  assert.ok(logs.some(line => line.includes("hosted input snapshot unavailable") && line.includes("JSON")));
  remote.dispose();

  const a = await raw();
  const before = await a.request({ type: "client_snapshot", sessionId });
  assert.ok(JSON.stringify(before.data).includes(image.data));
  await a.request({ type: "subscribe", sessionId });
  const count = a.events.length;
  let ready!: () => void;
  let proceed!: () => void;
  const snapshotReady = new Promise<void>(resolve => { ready = resolve; });
  const letReplyProceed = new Promise<void>(resolve => { proceed = resolve; });
  const snapshot = hosted.clientSnapshot.bind(hosted);
  t.mock.method(hosted, "clientSnapshot", async (includeHostedInputs: boolean) => {
    const result = await snapshot(includeHostedInputs);
    assert.ok(JSON.stringify(result).includes(image.data));
    ready();
    await letReplyProceed;
    return result;
  });
  const inFlight = a.request({ type: "client_snapshot", sessionId, includeHostedInputs: true });
  await snapshotReady;
  try { await owner.call({ type: "move_fence", sessionId, moveId: "reconnect-revocation" }); }
  finally { proceed(); }
  for (const response of await Promise.all([
    inFlight, a.request({ type: "get_hosted_input_receipt", sessionId, messageId: "private" }),
    a.request({ type: "client_snapshot", sessionId }), a.request({ type: "subscribe", sessionId, sinceSeq: 0 }),
    a.request({ type: "get_messages", sessionId }),
  ])) {
    assert.equal(response.success, false);
    assert.match(response.error, /revoked|fenced/);
    assert.equal(response.data, undefined);
    assert.ok(!JSON.stringify(response).includes(image.data));
  }
  await owner.call({ type: "move_unfence", sessionId, moveId: "reconnect-revocation" });
  await owner.call({ type: "prompt", sessionId, message: "new attachment only", messageId: "new" });
  await daemon.registry.get(sessionId)!.session.waitForIdle();
  await a.request({ type: "get_state", sessionId });
  assert.equal(a.events.length, count);
  t.diagnostic("corrupted SQLite receipt reported unavailable; move fence denied the in-flight attachment-bearing snapshot and retired the old stream");
});

test("receipt recovery and fan-out visit only the target with one or sixteen unrelated subscriptions", { timeout: 25_000 }, async t => {
  // Idle maintenance scans all sessions independently of reconnect. Keep its
  // interval clock paused while measuring the live socket and receipt paths.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { env, daemon, owner, wire, create, sessionId } = await fixture(t);
  const unrelated: DaemonClient[] = [];
  const unrelatedEvents: Frame[] = [];
  for (const size of [1, 16]) {
    while (unrelated.length < size) {
      const peer = await wire();
      await create(peer);
      peer.onEvent(event => unrelatedEvents.push(event));
      unrelated.push(peer);
    }
    const reader = await wire();
    const observer = await RemoteClientSession.connect(reader, sessionId);
    const watched = daemon.registry.get(sessionId)!;
    const counters = [
      t.mock.method(HostedInputStore.prototype, "sessionReceipts"),
      t.mock.method(HostedInputStore.prototype, "receipt"),
      t.mock.method(HostedInputStore.prototype, "recordEvidence"),
      t.mock.method(daemon.registry.ownership, "blockedReason"),
    ];
    const before = unrelatedEvents.length;
    const updates: Frame[] = [];
    observer.subscribe(event => { if (event.type === "hosted_input_receipt") updates.push(event); });
    const messageId = `scoped-${size}`;
    const barrier = gate(env, messageId);
    t.after(barrier.release);
    try {
      await observer.reconcileAfterTransfer();
      await owner.call({ type: "prompt", sessionId, messageId, message: `tool ${messageId}` });
      await waitFor("target tool held", barrier.started);
      await waitFor("first provider receipt at observer", () => updates.some(event => event.evidence.modelRequest));
      assert.equal((await observer.getHostedInputReceipt(messageId)).modelRequest.status, "confirmed");
      const observed = observer.getHostedInputStatus(messageId);
      assert.equal(observed.status, "available");
      assert.equal(observed.receipt.modelRequest.status, "confirmed");
      assert.deepEqual(counters.map(method => method.mock.calls.map(call => call.arguments[0])),
        [1, 1, 3, 7].map(n => Array(n).fill(sessionId)));
      assert.deepEqual(updates.map(event => event.messageId), Array(4).fill(messageId));
      assert.equal(unrelatedEvents.length, before);
      t.diagnostic(`${size} unrelated subscriptions: 1 indexed snapshot read, 1 receipt lookup, 3 evidence writes, 7 target ownership checks, 4 receipt updates, 0 unrelated callbacks`);
    } finally {
      for (const counter of counters) counter.mock.restore();
      barrier.release();
      await watched.session.waitForIdle();
      observer.dispose();
      await reader.call({ type: "get_state", sessionId });
    }
  }
});
