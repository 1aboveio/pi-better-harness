import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { reconcileSupervisorDelivery, SUPERVISOR_DELIVERY } from "../extensions/supervisor/delivery.ts";
import { ENTRY as REVIEW_ENTRY } from "../extensions/supervisor/evidence.ts";
import { OUTCOME_ENTRY } from "../extensions/task-context/outcome-state.ts";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const outcome = (manager, status = "active") => manager.appendCustomEntry(OUTCOME_ENTRY, {
  version: 1, outcome: { objective: "Restore CI", status },
});
const messages = manager => manager.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === SUPERVISOR_DELIVERY);

async function fixture(t, { seed = true, reopen } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-supervisor-delivery-"));
  const manager = reopen ?? SessionManager.create(root, root);
  const cwd = manager.getCwd();
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    modelsPath: join(root, "models.json"), modelsStorePath: join(root, "models-store.json") });
  let block, calls = 0, pi, ctx, session, running;
  t.after(async () => {
    block?.release.resolve();
    try {
      await running;
    } finally {
      session?.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
  const provider = {
    api: "openai-completions", baseUrl: "https://offline.invalid", apiKey: "fixture",
    models: [{ id: "offline", name: "Offline", input: ["text"], reasoning: false, contextWindow: 128_000, maxTokens: 1024, cost }],
    streamSimple(model) {
      calls++;
      const stream = createAssistantMessageEventStream();
      const finish = () => {
        const message = { role: "assistant", content: [{ type: "text", text: "Recorded." }], api: model.api,
          provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...cost, total: 0 } } };
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      };
      if (block && calls === block.call) {
        block.started.resolve();
        void block.release.promise.then(finish);
      } else finish();
      return stream;
    },
  };
  modelRuntime.registerProvider("supervisor-delivery-fixture", provider);
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: root, noExtensions: true, noSkills: true,
    noPromptTemplates: true, noThemes: true, noContextFiles: true, settingsManager,
    extensionFactories: [{ name: "recipient", factory(api) {
      pi = api;
      pi.on("session_start", (_event, context) => { ctx = context; });
    } }],
  });
  await resourceLoader.reload();
  ({ session } = await createAgentSession({ cwd, agentDir: root, settingsManager, resourceLoader, modelRuntime,
    sessionManager: manager, model: modelRuntime.getModel("supervisor-delivery-fixture", "offline"), noTools: "builtin" }));
  const errors = [];
  await session.bindExtensions({ mode: "print", onError: error => errors.push(error) });
  if (seed && !reopen) await session.prompt("Create an isolated transcript.");
  const outcomeId = reopen ? undefined : outcome(manager);
  const branchId = reopen ? undefined : manager.appendCustomEntry("fixture:branch", {});
  const delivery = {
    deliveryId: "approved-1", owner: { workspace: cwd, sessionId: manager.getSessionId(), branchId },
    outcomeId, approvedText: "  Inspect the first failed job.\nKeep the existing scope.\n",
  };
  let claims = 0, sends = 0;
  const recipient = {
    currentContext: () => ctx, allowsNoTurnAppend: () => true,
    async claimPending() { return ++claims === 1; },
  };
  const sender = { sendMessage(...args) { sends++; pi.sendMessage(...args); } };
  return {
    pi, manager, delivery, errors, recipient, get calls() { return calls; }, get claims() { return claims; }, get sends() { return sends; },
    reconcile: (state = "pending", request = delivery) => reconcileSupervisorDelivery(sender, recipient, request, state),
    async startStreaming() {
      block = { call: calls + 1, started: Promise.withResolvers(), release: Promise.withResolvers() };
      running = session.prompt("Continue the isolated fixture.");
      await Promise.race([block.started.promise, running.then(() => assert.fail("Pi stopped before streaming"))]);
      return () => { block.release.resolve(); return running; };
    },
  };
}

test("idle handoff records the exact approval once, without a model turn, and survives a lost receipt", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const file = f.manager.getSessionFile();
  f.manager.appendCustomEntry(REVIEW_ENTRY, { deliveryId: f.delivery.deliveryId, advice: f.delivery.approvedText });
  const [first, duplicate] = await Promise.all([f.reconcile(), f.reconcile()]);
  assert.equal(first.status, "receipt");
  assert.deepEqual(duplicate, { status: "pending", reason: "claim-unavailable" });
  assert.equal(f.sends, 1);
  assert.equal(f.calls, 1, "only the fixture's seed turn used the provider");
  assert.deepEqual(f.errors, []);
  const reopened = SessionManager.open(file);
  const [entry] = messages(reopened);
  assert.equal(messages(reopened).length, 1);
  assert.deepEqual(entry.details, { deliveryId: f.delivery.deliveryId });
  assert.equal(entry.content, f.delivery.approvedText);
  assert.equal(first.entryId, entry.id);
  const recovery = await fixture(t, { reopen: reopened });
  assert.deepEqual(await recovery.reconcile("indeterminate", f.delivery), first);
  assert.deepEqual(await recovery.reconcile("pending", f.delivery), first);
  // A later branch switch or Outcome edit can't erase a past delivery.
  reopened.branch(f.delivery.outcomeId);
  outcome(reopened, "paused");
  assert.deepEqual(await recovery.reconcile("in-flight", f.delivery), first);
  assert.equal(recovery.claims, 0);
  assert.equal(recovery.sends, 0);
});

test("validates exact owner, branch and Outcome, and leaves no-turn policy to the existing boundary", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const { delivery, recipient, manager } = f;
  const current = recipient.currentContext;
  recipient.currentContext = () => undefined;
  assert.deepEqual(await f.reconcile(), { status: "pending", reason: "recipient-unavailable" });
  recipient.currentContext = current;
  for (const identity of [{ workspace: `${delivery.owner.workspace}/elsewhere` }, { sessionId: "another-session" }]) {
    assert.deepEqual(await f.reconcile("pending", { ...delivery, owner: { ...delivery.owner, ...identity } }),
      { status: "pending", reason: "recipient-unavailable" });
  }
  const outOfScope = { status: "pending", reason: "scope-changed" };
  assert.deepEqual(await f.reconcile("pending", { ...delivery, outcomeId: "another-outcome" }), outOfScope);
  manager.branch(delivery.outcomeId);
  outcome(manager);
  assert.deepEqual(await f.reconcile(), outOfScope);
  manager.branch(delivery.owner.branchId);
  recipient.allowsNoTurnAppend = () => false;
  assert.deepEqual(await f.reconcile(), { status: "pending", reason: "boundary-unavailable" });
  assert.equal(f.claims, 0);
  recipient.allowsNoTurnAppend = () => true;
  const claimStarted = Promise.withResolvers(), releaseClaim = Promise.withResolvers();
  recipient.claimPending = () => { claimStarted.resolve(); return releaseClaim.promise; };
  const attempt = f.reconcile();
  await claimStarted.promise;
  outcome(manager, "paused");
  releaseClaim.resolve(true);
  assert.deepEqual(await attempt, outOfScope);
  assert.equal(f.sends, 0);
  assert.equal(messages(manager).length, 0);
});

test("reattaching the same session during a claim invalidates the original sender", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const reopened = await fixture(t, { reopen: SessionManager.open(f.manager.getSessionFile()) });
  f.recipient.claimPending = async () => {
    f.recipient.currentContext = reopened.recipient.currentContext;
    return true;
  };
  assert.deepEqual(await f.reconcile(), { status: "pending", reason: "recipient-unavailable" });
  assert.equal(f.sends, 0);
  assert.equal(reopened.sends, 0);
});

test("0.82.1 keeps streaming steer in memory, and recovery waits for the original receiver's append", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const finish = await f.startStreaming();
  const file = f.manager.getSessionFile();
  assert.deepEqual(await f.reconcile(), { status: "pending", reason: "boundary-unavailable" });
  assert.equal(f.claims, 0);
  // Stand in for a preceding sender. The primitive only observes this in-flight delivery.
  f.pi.sendMessage({ customType: SUPERVISOR_DELIVERY, content: f.delivery.approvedText, display: true,
    details: { deliveryId: f.delivery.deliveryId } }, { deliverAs: "steer", triggerTurn: false });
  assert.equal(f.recipient.currentContext().hasPendingMessages(), false, "Pi's visible queue count omits custom steer");
  assert.deepEqual(messages(f.manager), []);
  assert.deepEqual(messages(SessionManager.open(file)), []);
  assert.deepEqual(await f.reconcile("in-flight"), { status: "in-flight" });
  assert.deepEqual(await f.reconcile("indeterminate"), { status: "indeterminate", reason: "no-receipt" });
  assert.equal(f.sends, 0);
  await finish();
  const durable = messages(SessionManager.open(file));
  assert.equal(durable.length, 1);
  assert.deepEqual(await f.reconcile("in-flight"), {
    status: "receipt", deliveryId: f.delivery.deliveryId, entryId: durable[0].id,
  });
  assert.equal(f.sends, 0);
  assert.deepEqual(f.errors, []);
});

test("a fresh SessionManager may expose an idle custom message before the transcript file exists", { timeout: 5000 }, async t => {
  const f = await fixture(t, { seed: false });
  f.pi.sendMessage({ customType: SUPERVISOR_DELIVERY, content: f.delivery.approvedText, display: true,
    details: { deliveryId: f.delivery.deliveryId } }, { triggerTurn: false });
  assert.equal(messages(f.manager).length, 1);
  assert.equal(existsSync(f.manager.getSessionFile()), false);
  assert.deepEqual(await f.reconcile("pending"), { status: "pending", reason: "transcript-unavailable" });
  assert.deepEqual(await f.reconcile("in-flight"), { status: "in-flight" });
  assert.equal(f.claims, 0);
  assert.equal(f.sends, 0);
  assert.equal(f.calls, 0);
});

test("a Pi append error leaves the attempt indeterminate even with an in-memory entry", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const file = f.manager.getSessionFile();
  const backup = `${file}.fixture-backup`;
  const sender = { sendMessage(...args) {
    renameSync(file, backup);
    mkdirSync(file);
    try {
      f.pi.sendMessage(...args);
    } finally {
      rmdirSync(file);
      renameSync(backup, file);
    }
  } };
  const result = await reconcileSupervisorDelivery(sender, f.recipient, f.delivery, "pending");
  assert.deepEqual(result, { status: "indeterminate", reason: "no-receipt" });
  assert.equal(f.errors.length, 1);
  assert.equal(f.errors[0].event, "send_message");
  assert.match(f.errors[0].error, /EISDIR/);
  assert.equal(messages(f.manager).length, 1);
  assert.equal(messages(SessionManager.open(file)).length, 0);
  assert.deepEqual(await f.reconcile("indeterminate"), result);
  assert.equal(f.claims, 1);
  assert.equal(f.sends, 0);
});

test("a matching ID on a sibling branch or with different text blocks a resend without granting a receipt", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const [id, text] of [["wrong-text", "Original draft"], ["wrong-branch", f.delivery.approvedText]]) {
    if (id === "wrong-branch") f.manager.branch(f.delivery.outcomeId);
    f.pi.sendMessage({ customType: SUPERVISOR_DELIVERY, content: text, display: true,
      details: { deliveryId: id } }, { triggerTurn: false });
    assert.deepEqual(await f.reconcile("pending", { ...f.delivery, deliveryId: id }),
      { status: "indeterminate", reason: "conflicting-entry" });
  }
  assert.equal(f.claims, 0);
  assert.equal(f.sends, 0);
});
