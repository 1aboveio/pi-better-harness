import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { EXTENSION_NAME as GOAL_ENTRY } from "pi-better-goal/src/types.ts";
import { reconcileSupervisorDelivery, SUPERVISOR_DELIVERY } from "../extensions/supervisor/delivery.ts";
import { ENTRY as REVIEW_ENTRY, observeSupervisorSubject, scopeEvidence } from "../extensions/supervisor/evidence.ts";
import { OUTCOME_ENTRY } from "../extensions/task-context/outcome-state.ts";
import { EXTENSION_NAME as PLAN_ENTRY } from "../extensions/task-context/types.ts";
import { registerSupervisorRecipient } from "../extensions/supervisor/recipient.ts";
import { openStore } from "../../operation-coordinator/src/store.ts";
import { DaemonClient } from "../../pi-better-server/src/client.ts";
import { startDaemon } from "../../pi-better-server/src/server.ts";
import { waitFor } from "../../pi-better-server/test/helpers.ts";
import { startPromptWeb } from "../lib/prompt-web.mjs";
import { CatalogAdmission } from "../../pi-better-server/src/runtime/catalog-admission.ts";
import { prepareCatalogHostGrant } from "../../pi-better-subagents/catalog-host-admission.ts";
import { socketPathFor } from "../../pi-better-server/src/runtime/socket.ts";
import { SUPERVISOR_RECIPIENT_COMMAND, SupervisorRecipientRuntime } from "../../pi-better-server/src/runtime/supervisor-recipient.ts";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const outcome = (manager, status = "active") => manager.appendCustomEntry(OUTCOME_ENTRY, {
  version: 1, outcome: { objective: "Restore CI", status },
});
const messages = manager => manager.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === SUPERVISOR_DELIVERY);

for (const [mode, boundary] of [["tui", "busy"], ["rpc", "settled"]]) {
  test(`${mode} recipient retries a claim interrupted by a ${boundary} boundary and reconciles a lost receipt`, { timeout: 10_000 }, async t => {
    const root = realpathSync(mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "pbh-sr-")));
    const socketPath = socketPathFor(root);
    const db = join(root, "reviews.sqlite");
    const previousRoot = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    const waiters = new Map();
    const woken = [];
    const sockets = new Set();
    const firstReceipt = Promise.withResolvers();
    const recovered = Promise.withResolvers();
    let heldClaim = { durable: Promise.withResolvers(), reply: Promise.withResolvers() };
    const releases = [];
    let instanceId = "first-daemon";
    let store = openStore({ path: db });
    let admission, runtime, exactGrant;
    const attachedSockets = new Map();
    const listed = new Map();
    let stale = false;
    const evidenceRevision = "queue-evidence-1";
    const claimReplies = new Map();
    let activeOutcome, heldCheck;
    const current = review => {
      if (heldCheck && review?.id === heldCheck.reviewId) {
        heldCheck.started.resolve();
        return heldCheck.reply.promise;
      }
      return { outcomeRevision: activeOutcome, evidenceRevision: stale ? "superseded" : evidenceRevision };
    };
    function replaceRuntime() {
      admission = new CatalogAdmission(root, instanceId);
      runtime = new SupervisorRecipientRuntime(root, admission, () => store.supervisorReviews(), current);
    }
    replaceRuntime();
    const server = createServer(socket => {
      sockets.add(socket);
      const connectionRuntime = runtime;
      const connectionAdmission = admission;
      socket.on("close", () => {
        sockets.delete(socket);
        connectionRuntime.close(socket);
        connectionAdmission.close(socket);
      });
      let buffered = "";
      let sessionId;
      socket.setEncoding("utf8");
      socket.on("data", chunk => {
        buffered += chunk;
        for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
          const command = JSON.parse(buffered.slice(0, newline));
          buffered = buffered.slice(newline + 1);
          void run(command);
        }
      });
      async function run(command) {
        const send = data => socket.write(JSON.stringify(data) + "\n");
        const reply = data => send({ type: "response", id: command.id, success: true, data });
        try {
          if (command.type === "hello") return reply({ instanceId });
          if (command.type === "runtime_bind_catalog_host") {
            connectionAdmission.bind(command.authority, socket);
            exactGrant = command.authority;
            sessionId = command.authority.sessionId;
            return reply({ bound: true });
          }
          assert.equal(command.type, SUPERVISOR_RECIPIENT_COMMAND);
          if (command.action === "receipt" && instanceId === "first-daemon") {
            // Lose the receipt before SQLite sees it. Both process authority and DB handle are replaced.
            firstReceipt.resolve(command.entryId);
            instanceId = "replacement-daemon";
            for (const live of sockets) live.destroy();
            store.close();
            store = openStore({ path: db });
            replaceRuntime();
            return;
          }
          const data = await connectionRuntime.handle(socket, command, event => {
            woken.push(sessionId);
            send({ type: "event", event });
          });
          if (command.action === "claim" && data.status === "claimed") {
            heldClaim.durable.resolve(data);
            await heldClaim.reply.promise;
          }
          if (command.action === "release-unsent") releases.push(data.status);
          reply(data);
          if (command.action === "attach") attachedSockets.set(sessionId, socket);
          if (command.action === "list" && !command.reviewId) waiters.get(sessionId)?.resolve();
          if (command.action === "list") listed.get(command.reviewId)?.resolve();
          if (command.action === "claim") claimReplies.get(command.reviewId)?.resolve(data);
          if (command.action === "receipt") recovered.resolve(data);
        } catch (error) {
          send({ type: "response", id: command.id, success: false, error: String(error) });
        }
      }
    });
    server.listen(socketPath);
    await once(server, "listening");
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      store.close();
      if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousRoot;
      rmSync(root, { recursive: true, force: true });
    });
    async function attachPi() {
      const register = pi => {
        pi.on("session_start", (_event, ctx) => waiters.set(ctx.sessionManager.getSessionId(), Promise.withResolvers()));
        registerSupervisorRecipient(pi);
      };
      return fixture(t, { workspace: root, register, mode });
    }
    const owner = await attachPi();
    const sibling = await attachPi();
    // The Console can start and enable Supervisor while both existing Pi sessions are idle.
    writeFileSync(join(root, "server-registration-v1.json"), JSON.stringify({ version: 1, agentDir: root, serverDir: root }));
    writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: { supervisorMode: { enabled: true, scenarios: ["delivery-drift"] } } }));
    await Promise.all([owner, sibling].map(f => waiters.get(f.delivery.owner.sessionId).promise));
    const foreign = await DaemonClient.connect(socketPath);
    try {
      await assert.rejects(foreign.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action: "attach", authority: exactGrant }), /catalog-host-revoked/);
      await assert.rejects(foreign.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action: "list" }), /authenticated Pi attachment/);
    } finally { foreign.close(); }
    activeOutcome = owner.delivery.outcomeId;
    function confirm(subject) {
      const journal = store.supervisorReviews();
      const draft = journal.recordReview({ owner: { kind: "parent-session", ...owner.delivery.owner }, scenario: "delivery-drift",
        subject, outcomeRevision: activeOutcome, reason: "Two queue failures",
        evidence: { revision: evidenceRevision, capturedAt: Date.now(), summary: "Checks failed", links: [] },
        originalText: "Original draft.", verification: "Observe the next failed job." }).record;
      return journal.decide(draft, { action: "confirm", expectedReviewRevision: 1, expectedEvidenceRevision: evidenceRevision,
        current: current(), approvedText: owner.delivery.approvedText });
    }
    const confirmed = confirm("example/repo#1");
    assert.equal(confirmed.delivery.attempts, 0);
    assert.equal(messages(owner.manager).length, 0);
    runtime.notify(confirmed);
    runtime.notify(confirmed);
    await heldClaim.durable.promise;
    assert.equal(store.supervisorReviews().get(confirmed).delivery.attempts, 1);
    const finish = await owner.startStreaming();
    if (boundary === "settled") await finish();
    heldClaim.reply.resolve();
    if (boundary === "busy") {
      await waitFor("the pre-send claim to be released while Pi is busy",
        () => store.supervisorReviews().get(confirmed).delivery.attempts === 0, 1500);
      assert.deepEqual(messages(SessionManager.open(owner.manager.getSessionFile())), []);
      await finish();
    }
    const entryId = await firstReceipt.promise;
    assert.deepEqual(releases, ["released"]);
    stale = true;
    assert.deepEqual(await recovered.promise, { status: "recorded" });
    const result = store.supervisorReviews().get(confirmed).delivery;
    assert.equal(result.status, "delivered");
    assert.equal(result.attempts, 1);
    assert.equal(result.receipt.entryId, entryId);
    assert.deepEqual(messages(SessionManager.open(owner.manager.getSessionFile())).map(entry => entry.content), [owner.delivery.approvedText]);
    assert.deepEqual(messages(sibling.manager), []);
    assert.deepEqual(woken, [owner.delivery.owner.sessionId, owner.delivery.owner.sessionId]);
    stale = false;
    const obsolete = confirm("example/repo#2");
    stale = true;
    const staleClaim = Promise.withResolvers();
    claimReplies.set(obsolete.id, staleClaim);
    runtime.notify(obsolete);
    assert.deepEqual(await staleClaim.promise, { status: "unavailable" });
    const stopped = store.supervisorReviews().get(obsolete).delivery;
    assert.equal(stopped.status, "stale");
    assert.equal(stopped.attempts, 0);
    assert.equal(messages(owner.manager).length, 1);
    assert.equal(owner.calls, 2);
    assert.deepEqual(owner.errors, []);

    if (mode === "rpc") {
      stale = false;
      const original = attachedSockets.get(owner.delivery.owner.sessionId);
      const claimedReview = confirm("example/repo#3");
      const followup = confirm("example/repo#4");
      const followupListed = Promise.withResolvers();
      listed.set(followup.id, followupListed);
      heldClaim = { durable: Promise.withResolvers(), reply: Promise.withResolvers() };
      runtime.notify(claimedReview);
      const { status, claimId } = await heldClaim.durable.promise;
      assert.equal(status, "claimed");
      assert.ok(claimId);
      const handle = (action, review, fields = {}) => runtime.handle(original, {
        action, reviewId: review.id, deliveryId: review.delivery.deliveryId, ...fields,
      }, () => {});
      heldCheck = { reviewId: followup.id, started: Promise.withResolvers(), reply: Promise.withResolvers() };
      const checking = handle("check", followup);
      await heldCheck.started.promise;
      runtime.notify(followup);
      const replacement = await DaemonClient.connect(socketPath);
      try {
        const { authority } = prepareCatalogHostGrant(root, instanceId, owner.recipient.currentContext());
        const call = (action, fields = {}) => replacement.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action,
          reviewId: claimedReview.id, deliveryId: claimedReview.delivery.deliveryId, ...fields }).then(reply => reply.data);
        await replacement.call({ type: "runtime_bind_catalog_host", authority });
        await assert.rejects(call("attach", { authority }), /requires writer fencing/);
        assert.equal((await call("attach", { authority, writerFence: true })).status, "attached");
        assert.deepEqual(await call("claim"), { status: "unavailable" });
        assert.deepEqual(await call("release-unsent", { claimId }), { status: "unavailable" });
        assert.deepEqual(await handle("release-unsent", claimedReview, { claimId }), { status: "unavailable" });
        heldClaim.reply.resolve();
        await followupListed.promise;
        assert.equal(messages(SessionManager.open(owner.manager.getSessionFile())).length, 1, "superseded Pi must not append after receiving the claim reply");
        assert.equal(store.supervisorReviews().get(claimedReview).delivery.attempts, 1);
        heldCheck.reply.resolve({ outcomeRevision: activeOutcome, evidenceRevision: "superseded" });
        assert.deepEqual(await checking, { status: "unavailable" });
        heldCheck = undefined;
        stale = true;
        assert.deepEqual(await handle("check", followup), { status: "unavailable" });
        assert.equal(store.supervisorReviews().get(followup).delivery.status, "pending");
      } finally {
        heldCheck?.reply.resolve(undefined);
        heldClaim.reply.resolve();
        replacement.close();
      }
    }
  });
}

test("the real daemon queues Console confirmations and delivers after restart to the recorded session only", { timeout: 20_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "pbh-review-")));
  const serverDir = join(root, "server");
  const startupIntent = ["PI_SERVER_ACTIVATION_ID", "PI_SERVER_ROLLBACK_OPERATION_ID", "PI_SERVER_ROLLBACK_PERMIT"];
  const previous = new Map(["PI_CODING_AGENT_DIR", "PI_SERVER_DIR", "PI_HARNESS_WEB_UI", "PI_BETTER_HARNESS_ENABLE_SUPERVISOR", ...startupIntent]
    .map(name => [name, process.env[name]]));
  // This private fixture starts an ordinary daemon. An enclosing daemon's
  // activation or rollback intent belongs to its own journal.
  for (const name of startupIntent) delete process.env[name];
  Object.assign(process.env, { PI_CODING_AGENT_DIR: root, PI_SERVER_DIR: serverDir, PI_HARNESS_WEB_UI: "1", PI_BETTER_HARNESS_ENABLE_SUPERVISOR: "1" });
  let daemon, web, db;
  t.after(async () => {
    try {
      web?.close();
      db?.close();
      await daemon?.stop();
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
  const owner = await fixture(t, { workspace: root });
  const sibling = await fixture(t, { workspace: root });
  const instructionOwner = await fixture(t, { workspace: root, instructionOnly: true });
  const ownerFile = owner.manager.getSessionFile();
  const siblingFile = sibling.manager.getSessionFile();
  const recipient = { kind: "parent-session", ...owner.delivery.owner };
  const outcomes = new Map([[recipient.sessionId, owner.delivery.outcomeId]]);
  let superseded = false;
  let handoff;
  const options = { serverDir, supervisorReviewSources: {
    async current(review) {
      if (handoff?.id === review.id && review.decision === "confirmed") {
        handoff.started.resolve();
        await handoff.release.promise;
      }
      const outcomeRevision = outcomes.get(review.owner.sessionId);
      return outcomeRevision && { outcomeRevision, evidenceRevision: superseded ? "superseded" : review.evidenceRevision };
    },
    event: () => undefined,
  } };
  t.after(() => handoff?.release.resolve());
  daemon = await startDaemon(options);
  writeFileSync(join(root, "server-registration-v1.json"), JSON.stringify({ version: 1, agentDir: root, serverDir }));
  const settings = enabled => writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: {
    supervisorMode: { enabled, scenarios: ["delivery-drift", "stall-diagnosis"] },
  } }));
  settings(true);
  web = await startPromptWeb(root);
  const origin = new URL(web.url).origin;
  const api = async (op, fields) => {
    const response = await fetch(new URL("/api", origin), { method: "POST", headers: { origin,
      authorization: `Bearer ${web.token}`, "content-type": "application/json" }, body: JSON.stringify({ action: "supervisor_reviews", op, ...fields }) });
    const body = await response.json();
    assert.ok(response.ok, body.error);
    return body.result;
  };
  db = openStore({ path: join(root, "operation-coordinator.sqlite") });
  const journal = db.supervisorReviews();
  const record = (n, owner = recipient) => journal.recordReview({ owner, scenario: "delivery-drift", subject: `example/repo#${n}`,
    outcomeRevision: outcomes.get(owner.sessionId), reason: "Repeated queue failures", originalText: `Original steering ${n}.`,
    evidence: { revision: `observed-${n}`, capturedAt: Date.now(), summary: "Two failed checks.", links: [] },
    verification: "Compare the failed job." }).record;
  const reviewRequest = row => ({ id: row.id, expectedRevision: row.revision, evidenceRevision: row.evidenceRevision });
  const dismissed = record(1), original = record(2), edited = record(3), stale = record(4);
  const approved = "  Compare the first failed steps.\n";
  await api("open", { id: dismissed.id });
  await api("rate", { id: dismissed.id, advice: "reject" });
  await api("dismiss", reviewRequest(dismissed));
  assert.equal(journal.listPendingDeliveries().length, 0);
  assert.equal((await api("confirm", reviewRequest(original))).delivery, "pending");
  const editRequest = { ...reviewRequest(edited), editedText: approved };
  const [first, replay] = await Promise.all([api("confirm", editRequest), api("confirm", editRequest)]);
  assert.equal(first.approvedText, approved);
  assert.equal(replay.draft, edited.originalText);
  superseded = true;
  assert.equal((await api("confirm", reviewRequest(stale))).decision, "stale");
  superseded = false;
  assert.deepEqual(journal.listPendingDeliveries().map(item => item.id), [original.id, edited.id]);
  assert.deepEqual(messages(owner.manager), []);
  const instructionScope = { workspace: root, sessionId: instructionOwner.manager.getSessionId(), includeSubject: true };
  assert.equal((await api("events", instructionScope)).subjectObservation.coverage, "unknown");
  writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: { supervisorMode: {
    enabled: true, scenarios: ["delivery-drift", "stall-diagnosis"], scope: "selected",
    sessionIds: [recipient.sessionId, instructionScope.sessionId],
  } } }));
  await daemon.stop();
  daemon = await startDaemon(options);
  function registerOwner(pi) {
    const recipient = registerSupervisorRecipient(pi, undefined, {
      verify: () => false,
      async requested(_ctx, events) {
        for (const event of events) await recipient.eventRequest("event-diagnose", { eventId:event.id, diagnosis:"No advice" });
      },
    });
  }
  const holdPersistence = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  let liveDeliveryId, cancelTree = false;
  const attachedOwner = await fixture(t, { reopen: SessionManager.open(ownerFile), mode: "tui", register(pi) {
    registerOwner(pi);
    pi.on("session_before_tree", () => cancelTree ? { cancel: true } : undefined);
    pi.on("message_end", ({ message }) => {
      if (liveDeliveryId && message.role === "custom" && message.details?.deliveryId === liveDeliveryId) {
        holdPersistence.started.resolve();
        return holdPersistence.release.promise;
      }
    });
  } });
  t.after(() => holdPersistence.release.resolve());
  const attachedSibling = await fixture(t, { reopen: SessionManager.open(siblingFile), register: registerSupervisorRecipient, mode: "rpc" });
  const instructionFile = instructionOwner.manager.getSessionFile();
  const instructionReloaded = await fixture(t, { reopen: SessionManager.open(instructionFile), register: registerOwner, mode: "rpc" });
  const observed = await waitFor("the reloaded instruction-only subject is observed", async () => {
    const page = await api("events", instructionScope);
    return page.subjectObservation?.coverage === "observed" && page.subjectObservation;
  }, 5000);
  assert.deepEqual(observed.subject, JSON.parse(JSON.stringify(observeSupervisorSubject(instructionOwner.ctx, root).subject)));
  assert.equal(observed.subject.instruction, "Create an isolated transcript.");
  assert.equal(observed.subject.outcomeId, undefined);
  assert.equal(observed.subject.goalId, undefined);
  assert.equal(instructionReloaded.calls, 0);
  const waitDetails = { waitId: "instruction-owner-wait", generation: 1, phase: "waiting", ownerKind: "parent-session", settled: false };
  const waitEntry = instructionReloaded.manager.appendMessage({ role: "toolResult", toolName: "wait_for_operations",
    toolCallId: "instruction-owner-wait-call", details: waitDetails, isError: false, content: [], timestamp: 1 });
  const waiting = (await api("events", instructionScope)).subjectObservation;
  assert.deepEqual(waiting.subject, observed.subject);
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.coverage, "observed");
  assert.equal(waiting.evidenceCursor, waitEntry);
  await waitFor("both confirmed reviews have receipts", () => [original, edited].every(review => journal.get(review)?.deliveryStatus === "delivered"));
  assert.deepEqual(messages(SessionManager.open(ownerFile)).map(entry => entry.content), [original.originalText, approved]);
  assert.deepEqual(messages(SessionManager.open(siblingFile)), []);
  assert.equal((await api("open", { id: dismissed.id })).advice, "reject");
  assert.equal((await api("open", { id: edited.id })).receipt.entryId, messages(attachedOwner.manager)[1].id);
  assert.equal(attachedOwner.calls + attachedSibling.calls, 0);

  // The idle deliveries give Pi's native summary transcript content. Abort the
  // summary here, before live steering can block tree navigation.
  const beforeSummary = attachedOwner.manager.getLeafId();
  assert.deepEqual(await attachedOwner.interruptBranchSummary(owner.delivery.outcomeId), { cancelled: true, aborted: true });
  assert.equal(attachedOwner.manager.getLeafId(), beforeSummary);

  const queued = db.supervisorEvents().record(recipient, {
    id:"wake-during-handoff", trigger:"healthy-wait", at:Date.now(), branch:recipient.branchId,
    outcome:owner.delivery.outcomeId, outcomeRevision:"prior-outcome", settingsRevision:"initial",
    evidenceRevision:"prior-wait", evidence:"Waiting for a build", timing:"Registered wait",
    gate:{source:"Rule", result:"skip", reason:"Registered wait"},
  });
  const duringHandoff = record(5);
  handoff = {id:duringHandoff.id, started:Promise.withResolvers(), release:Promise.withResolvers()};
  assert.equal((await api("confirm", reviewRequest(duringHandoff))).delivery, "pending");
  const scope = {workspace:recipient.workspace, sessionId:recipient.sessionId, eventId:queued.id};
  try {
    await handoff.started.promise;
    assert.equal((await api("event-review", scope)).requested, true);
  } finally { handoff.release.resolve(); }
  await waitFor("a review queued during delivery to reach a diagnosis", async () => (await api("event-detail", scope)).diagnosis === "No advice", 5000);
  assert.equal((await api("event-detail", scope)).requested, false);

  const paused = record("paused");
  const goal = status => attachedOwner.manager.appendCustomEntry(GOAL_ENTRY, { version: 1, kind: "set", source: "command", at: Date.now(),
    goal: { goalId: "goal-fixture", objective: "Restore CI", status } });
  goal("paused");
  const pausedCalls = attachedOwner.calls;
  const finishPausedTool = await attachedOwner.startTool();
  assert.equal((await api("confirm", reviewRequest(paused))).handoff, "awaiting-boundary");
  await finishPausedTool();
  assert.equal(attachedOwner.calls - pausedCalls, 2, "only the explicit foreground run and its tool continuation used the provider");
  assert.equal(journal.get(paused).delivery.attempts, 0);
  assert.ok(!messages(SessionManager.open(ownerFile)).some(entry => entry.details.deliveryId === `supervisor:${paused.id}`));
  goal("active");
  await attachedOwner.session.extensionRunner.emit({ type: "agent_settled" });
  await waitFor("the original pending review after the user resumed their Goal", () => journal.get(paused).delivery.receipt);
  assert.equal(attachedOwner.calls - pausedCalls, 2, "resuming permits only the idle append under this policy");

  const originalLeaf = attachedOwner.manager.getLeafId();
  cancelTree = true;
  assert.equal((await attachedOwner.session.navigateTree(owner.delivery.outcomeId)).cancelled, true);
  cancelTree = false;
  assert.equal(attachedOwner.manager.getLeafId(), originalLeaf);
  const afterCancellation = record("after-canceled-tree");
  const canceledDeliveryId = `supervisor:${afterCancellation.id}`;
  const canceledText = "Use the original branch after canceled navigation.";
  const finishCanceledTool = await attachedOwner.startTool();
  await api("confirm", { ...reviewRequest(afterCancellation), editedText: canceledText });
  await finishCanceledTool();
  const canceledLog = SessionManager.open(ownerFile);
  const canceledEntries = messages(canceledLog).filter(entry => entry.details.deliveryId === canceledDeliveryId);
  assert.deepEqual(canceledEntries.map(entry => [entry.content, entry.display]), [[canceledText, true]]);
  assert.ok(canceledLog.getBranch(canceledEntries[0].parentId).some(entry => entry.id === recipient.branchId));
  const canceledReceipt = await waitFor("the canceled-tree delivery receipt", () => journal.get(afterCancellation).delivery.receipt);
  assert.equal(canceledReceipt.entryId, canceledEntries[0].id);

  const live = record(6);
  liveDeliveryId = `supervisor:${live.id}`;
  const finish = await attachedOwner.startTool();
  const liveText = "  Read the original failure.\nKeep the approved scope.\n";
  try {
    const confirmation = await api("confirm", { ...reviewRequest(live), editedText: liveText });
    assert.equal(confirmation.approvedText, liveText);
    assert.equal(confirmation.handoff, "awaiting-boundary");
    assert.equal(journal.get(live).delivery.attempts, 0);
    const finished = finish();
    await Promise.race([holdPersistence.started.promise, finished.then(() => assert.fail("Pi settled before native steering"))]);
    const queued = await waitFor("the queued state is visible before persistence", async () => {
      const row = await api("open", { id: live.id });
      return row.handoff === "queued" && row;
    });
    assert.equal(queued.transcript, "unverified");
    assert.equal(queued.modelInclusion, "unknown");
    assert.equal(journal.get(live).delivery.status, "pending");
    assert.ok(!messages(SessionManager.open(ownerFile)).some(entry => entry.details.deliveryId === liveDeliveryId));
    const heldLeaf = attachedOwner.manager.getLeafId();
    await assert.rejects(attachedOwner.session.navigateTree(owner.delivery.outcomeId), {
      message: "Wait for the current response to finish before navigating the session tree.",
    });
    assert.equal(attachedOwner.manager.getLeafId(), heldLeaf);
    settings(false);
    holdPersistence.release.resolve();
    await finished;
    const delivered = await waitFor("the original receipt after opt-out", async () => {
      const row = await api("open", { id: live.id });
      return row.receipt && row;
    });
    const durable = messages(SessionManager.open(ownerFile)).filter(entry => entry.details.deliveryId === liveDeliveryId);
    assert.deepEqual(durable.map(entry => [entry.id, entry.content, entry.display]), [[delivered.receipt.entryId, liveText, true]]);
    assert.ok(SessionManager.open(ownerFile).getBranch(durable[0].parentId).some(entry => entry.id === recipient.branchId));
    assert.equal(delivered.transcript, "verified");
    assert.equal(delivered.modelInclusion, "unknown");
    assert.deepEqual(messages(SessionManager.open(siblingFile)), []);
  } finally { holdPersistence.release.resolve(); }

  settings(true);
  const crash = await fixture(t, { workspace: root });
  const crashFile = crash.manager.getSessionFile();
  const crashOwner = { kind: "parent-session", ...crash.delivery.owner };
  outcomes.set(crashOwner.sessionId, crash.delivery.outcomeId);
  const lost = record("crash", crashOwner);
  const lostId = `supervisor:${lost.id}`;
  const crashScope = { workspace: crashOwner.workspace, sessionId: crashOwner.sessionId };
  const covered = async () => (await api("events", crashScope)).coverage === "Owning Pi connected.";
  async function launchOwner(crashPhase) {
    const phases = new Map(["bound", "tool", crashPhase].map(phase => [phase, Promise.withResolvers()]));
    const child = fork(new URL("./fixtures/supervisor-delivery-owner.mjs", import.meta.url), [crashFile, root, crashPhase], {
      execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const exited = once(child, "exit");
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
    const failed = Promise.withResolvers();
    child.on("message", event => {
      const phase = phases.get(event.phase);
      if (phase) phase.resolve(event);
      else failed.resolve(event);
    });
    const phase = async name => {
      const event = await Promise.race([phases.get(name).promise, exited.then(result => ({ exit: result })), failed.promise]);
      assert.equal(event.phase, name, JSON.stringify(event));
      return event;
    };
    await phase("bound");
    await waitFor("the child owns the recipient attachment", covered);
    child.send("start");
    await phase("tool");
    return {
      finishTool: () => { child.send("release"); return phase(crashPhase); },
      async crash() {
        assert.ok(child.kill("SIGKILL"));
        const [exitCode, signal] = await exited;
        assert.ok(signal === "SIGKILL" || process.platform === "win32" && exitCode !== 0);
        await waitFor("the crashed writer is detached", async () => !await covered());
      },
    };
  }

  const firstWriter = await launchOwner("before-persistence");
  const crashText = "  Inspect the crash fixture.\nKeep this exact text.\n";
  assert.equal((await api("confirm", { ...reviewRequest(lost), editedText: crashText })).handoff, "awaiting-boundary");
  assert.deepEqual(await firstWriter.finishTool(), { phase: "before-persistence", text: crashText, id: lostId });
  await waitFor("the in-memory handoff is observed", async () => (await api("open", { id: lost.id })).handoff === "queued");
  assert.ok(!messages(SessionManager.open(crashFile)).some(entry => entry.details.deliveryId === lostId));
  await firstWriter.crash();
  await waitFor("the crashed writer's queue observation is gone", async () => (await api("open", { id: lost.id })).handoff === "unverified");

  const secondWriter = await launchOwner("before-arm");
  const unsent = record("unsent", crashOwner);
  const unsentId = `supervisor:${unsent.id}`;
  const recoveredText = "  This approval survived the pre-send crash.\n";
  await api("confirm", { ...reviewRequest(unsent), editedText: recoveredText });
  assert.deepEqual(await secondWriter.finishTool(), { phase: "before-arm", id: unsentId });
  assert.equal(journal.get(unsent).delivery.attempts, 1);
  assert.deepEqual(messages(SessionManager.open(crashFile)), []);
  await secondWriter.crash();

  const replacement = await fixture(t, { reopen: SessionManager.open(crashFile), register: registerSupervisorRecipient, mode: "rpc" });
  const receipt = await waitFor("the replacement retries the proven unsent approval", () => journal.get(unsent).delivery.receipt);
  const unknown = await api("open", { id: lost.id });
  assert.equal(unknown.approvedText, crashText);
  assert.equal(unknown.branch, crashOwner.branchId);
  assert.equal(unknown.attempts.count, 1);
  assert.equal(unknown.handoff, "unverified");
  assert.equal(unknown.transcript, "unverified");
  assert.equal(unknown.modelInclusion, "unknown");
  assert.equal(unknown.receipt, null);
  assert.equal(replacement.calls, 0);
  const history = SessionManager.open(crashFile);
  const [steering] = messages(history);
  assert.deepEqual(messages(history).map(entry => [entry.id, entry.details.deliveryId, entry.content, entry.display]),
    [[receipt.entryId, unsentId, recoveredText, true]]);
  assert.ok(history.getBranch(steering.parentId).some(entry => entry.id === crashOwner.branchId));
  assert.deepEqual(messages(SessionManager.open(siblingFile)), []);

  const afterNavigation = record("after-successful-tree");
  assert.equal((await attachedOwner.session.navigateTree(owner.delivery.outcomeId)).cancelled, false);
  assert.equal(attachedOwner.manager.getLeafId(), owner.delivery.outcomeId);
  const finishOtherBranch = await attachedOwner.startTool();
  const navigated = await api("confirm", reviewRequest(afterNavigation));
  assert.equal(navigated.handoff, "awaiting-boundary");
  await finishOtherBranch();
  assert.equal(journal.get(afterNavigation).delivery.attempts, 0);
  assert.ok(!messages(SessionManager.open(ownerFile)).some(entry => entry.details.deliveryId === `supervisor:${afterNavigation.id}`));
});

async function fixture(t, { seed = true, reopen, workspace, register, mode = "print", instructionOnly = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-supervisor-delivery-"));
  const manager = reopen ?? SessionManager.create(workspace ?? root, root);
  const cwd = manager.getCwd();
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    modelsPath: join(root, "models.json"), modelsStorePath: join(root, "models-store.json") });
  let block, summaryStarted, tool, calls = 0, pi, ctx, session, running;
  t.after(async () => {
    block?.release.resolve();
    tool?.release.resolve();
    try {
      await running;
    } finally {
      if (register) await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session?.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
  const provider = {
    api: "openai-completions", baseUrl: "https://offline.invalid", apiKey: "fixture",
    models: [{ id: "offline", name: "Offline", input: ["text"], reasoning: false, contextWindow: 128_000, maxTokens: 1024, cost }],
    streamSimple(model, _context, options) {
      calls++;
      const stream = createAssistantMessageEventStream();
      const finish = (aborted = false) => {
        const callTool = tool?.call === calls;
        const content = callTool ? [{ type: "toolCall", name: "fixture_tool", id: "live-tool", arguments: {} }] : [{ type: "text", text: "Recorded." }];
        const message = { role: "assistant", content, api: model.api,
          provider: model.provider, model: model.id, stopReason: aborted ? "aborted" : callTool ? "toolUse" : "stop", timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...cost, total: 0 } } };
        stream.push(aborted ? { type: "error", reason: "aborted", error: message } : { type: "done", reason: message.stopReason, message });
        stream.end(message);
      };
      if (summaryStarted) {
        options.signal.addEventListener("abort", () => finish(true), { once: true });
        summaryStarted.resolve();
      } else if (block && calls === block.call) {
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
      pi.registerTool({ name: "fixture_tool", label: "Fixture tool", description: "Wait for the test", parameters: Type.Object({}),
        async execute() {
          tool.started.resolve();
          await tool.release.promise;
          return { content: [{ type: "text", text: "Tool finished." }], details: {} };
        },
      });
      pi.on("session_start", (_event, context) => { ctx = context; });
      register?.(pi);
    } }],
  });
  await resourceLoader.reload();
  ({ session } = await createAgentSession({ cwd, agentDir: root, settingsManager, resourceLoader, modelRuntime,
    sessionManager: manager, model: modelRuntime.getModel("supervisor-delivery-fixture", "offline"), noTools: "builtin" }));
  const errors = [];
  await session.bindExtensions({ mode, onError: error => errors.push(error) });
  if (seed && !reopen) await session.prompt("Create an isolated transcript.");
  const outcomeId = reopen ? undefined : instructionOnly ? scopeEvidence(ctx, manager.getBranch(), root).revision : outcome(manager);
  const branchId = reopen ? undefined : manager.appendCustomEntry("fixture:branch", {});
  const delivery = {
    deliveryId: "approved-1", owner: { workspace: cwd, sessionId: manager.getSessionId(), branchId },
    outcomeId, approvedText: "  Inspect the first failed job.\nKeep the existing scope.\n",
  };
  let claims = 0, sends = 0;
  const recipient = {
    agentDir: root,
    currentContext: () => ctx, allowsNoTurnAppend: () => true,
    async claimPending() { return ++claims === 1; },
    appendAsCurrentWriter(append) { append(); return true; },
  };
  const sender = { sendMessage(...args) { sends++; pi.sendMessage(...args); } };
  return {
    pi, manager, session, delivery, errors, recipient, ctx, get calls() { return calls; }, get claims() { return claims; }, get sends() { return sends; },
    reconcile: (state = "pending", request = delivery) => reconcileSupervisorDelivery(sender, recipient, request, state),
    async interruptBranchSummary(target) {
      summaryStarted = Promise.withResolvers();
      const navigation = session.navigateTree(target, { summarize: true });
      try {
        await Promise.race([summaryStarted.promise, navigation.then(result => {
          assert.fail(`Pi finished navigation before starting the summary: ${JSON.stringify(result)}`);
        })]);
        session.abortBranchSummary();
        return await navigation;
      } finally { summaryStarted = undefined; }
    },
    async startStreaming() {
      block = { call: calls + 1, started: Promise.withResolvers(), release: Promise.withResolvers() };
      running = session.prompt("Continue the isolated fixture.");
      await Promise.race([block.started.promise, running.then(() => assert.fail("Pi stopped before streaming"))]);
      return () => { block.release.resolve(); return running; };
    },
    async startTool() {
      tool = { call: calls + 1, started: Promise.withResolvers(), release: Promise.withResolvers() };
      running = session.sendCustomMessage({ customType: "fixture", content: "Run the fixture tool.", display: false }, { triggerTurn: true });
      await Promise.race([tool.started.promise, running.then(() => assert.fail("Pi stopped before the fixture tool"))]);
      return () => { tool.release.resolve(); return running; };
    },
  };
}

test("an instruction-only approval survives reload and is confined to its task, directory and branch", { timeout: 8000 }, async t => {
  const f = await fixture(t, { instructionOnly: true });
  const agentDir = f.recipient.agentDir;
  const before = observeSupervisorSubject(f.ctx, agentDir);
  assert.equal(before.subject.instruction, "Create an isolated transcript.");
  assert.equal(before.subject.outcomeId, undefined);
  assert.equal(before.subject.goalId, undefined);

  const reopened = await fixture(t, { reopen: SessionManager.open(f.manager.getSessionFile()) });
  assert.deepEqual(observeSupervisorSubject(reopened.ctx, agentDir).subject, before.subject);
  assert.deepEqual(await reopened.reconcile("pending", f.delivery), { status: "pending", reason: "scope-changed" });
  reopened.recipient.agentDir = agentDir;

  const forkFile = f.manager.createBranchedSession(f.delivery.owner.branchId);
  const forked = await fixture(t, { reopen: SessionManager.open(forkFile) });
  forked.recipient.agentDir = agentDir;
  assert.notEqual(observeSupervisorSubject(forked.ctx, agentDir).subject.id, before.subject.id);
  assert.deepEqual(await forked.reconcile("pending", f.delivery), { status: "pending", reason: "recipient-unavailable" });

  const branch = reopened.manager.getBranch();
  reopened.manager.branch(before.subject.branchAnchor);
  reopened.manager.appendCustomEntry("fixture:fork", {});
  assert.deepEqual(await reopened.reconcile("pending", f.delivery), { status: "pending", reason: "scope-changed" });
  reopened.manager.branch(branch.at(-1).id);
  reopened.manager.appendMessage({ role: "user", content: "Start a different task", timestamp: 1 });
  assert.deepEqual(await reopened.reconcile("pending", f.delivery), { status: "pending", reason: "scope-changed" });
  reopened.manager.branch(branch.at(-1).id);
  assert.equal(reopened.claims, 0);
  const receipt = await reopened.reconcile("pending", f.delivery);
  assert.equal(receipt.status, "receipt");
  assert.deepEqual(messages(reopened.manager).map(entry => entry.content), [f.delivery.approvedText]);
  assert.equal(reopened.calls, 0);
});

test("a healthy wait and later progress refresh the observation of the same subject", { timeout: 5000 }, async t => {
  const f = await fixture(t, { instructionOnly: true });
  const observe = () => observeSupervisorSubject(f.ctx, f.recipient.agentDir);
  const start = observe();
  const evidence = () => scopeEvidence(f.ctx, f.manager.getBranch(), f.recipient.agentDir);
  const original = evidence();
  const planRevision = f.manager.appendCustomEntry(PLAN_ENTRY, { kind: "set", plan: { planId: "test-plan",
    steps: [{ id: "check", step: "Inspect the failing test", status: "pending" }] } });
  assert.equal(evidence().revision, original.revision);
  assert.equal(evidence().planRevision, planRevision);
  assert.notEqual(evidence().evidenceCursor, original.evidenceCursor);
  const planned = observe();
  const waitId = "fixture-owned-worker";
  const result = (toolName, details) => f.manager.appendMessage({
    role: "toolResult", toolCallId: toolName, toolName, content: [], details, isError: false, timestamp: 1,
  });
  const waitEntry = result("wait_for_operations", { waitId, generation: 1, phase: "waiting", ownerKind: "parent-session", settled: false });
  const waiting = observe();
  assert.equal(waiting.state, "waiting");
  assert.deepEqual(waiting.dependency, { waitId, generation: 1 });
  assert.equal(waiting.lastProgress, planned.lastProgress);
  assert.equal(waiting.evidenceCursor, waitEntry);
  result("acknowledge_operation_result", { waitId, generation: 2 });
  assert.deepEqual(observe().dependency, waiting.dependency);
  result("acknowledge_operation_result", { waitId, generation: 1 });
  const progress = result("edit", {});
  const updated = observe();
  assert.equal(updated.subject.id, start.subject.id);
  assert.equal(updated.subject.revision, start.subject.revision);
  assert.equal(updated.evidenceCursor, progress);
  assert.equal(updated.state, "idle");
  assert.equal(updated.dependency, null);
  assert.equal(updated.lastActivity, updated.lastProgress);
  assert.ok(Number.isFinite(updated.lastProgress));
  const unknown = observeSupervisorSubject({ ...f.ctx, sessionManager: SessionManager.inMemory() }, f.recipient.agentDir);
  assert.equal(unknown.coverage, "unknown");
  assert.equal(unknown.state, "unknown");
});

test("explicit same-task clarification fences prior approval and a summarized branch rolls over its evidence", { timeout: 5000 }, async t => {
  const f = await fixture(t, { instructionOnly: true });
  const agentDir = f.recipient.agentDir;
  const scope = () => scopeEvidence(f.ctx, f.manager.getBranch(), agentDir);
  const user = content => f.manager.appendMessage({ role: "user", content, timestamp: 1 });
  const task = "Review the deployment checklist.";
  user(task);
  const original = scope();
  const plan = f.manager.appendCustomEntry(PLAN_ENTRY, { kind: "set", plan: { planId: "old", steps: [
    { id: "old-step", step: "Read the deployment checklist", status: "pending" },
  ] } });
  const approval = { ...f.delivery, owner: { ...f.delivery.owner, branchId: plan }, outcomeId: original.revision };
  let lastRevision = original.revision;
  for (const punctuation of [",", "", ":"]) {
    const clarification = `For that same review${punctuation} only inspect the staging checklist.`;
    user(clarification);
    const clarified = scope();
    assert.equal(clarified.id, original.id, clarification);
    assert.notEqual(clarified.revision, lastRevision);
    assert.equal(clarified.objective, task);
    assert.equal(clarified.lastInstruction, clarification);
    assert.equal(clarified.planId, "old");
    assert.deepEqual(await f.reconcile("pending", approval), { status: "pending", reason: "scope-changed" });
    assert.equal(f.claims, 0);
    const observed = observeSupervisorSubject(f.ctx, agentDir);
    assert.equal(observed.subject.id, original.id);
    assert.equal(observed.subject.revision, clarified.revision);
    lastRevision = clarified.revision;
  }

  f.manager.branchWithSummary(f.manager.getLeafId(), "Prior investigation");
  f.manager.appendCustomEntry(PLAN_ENTRY, { kind: "set", plan: { planId: "summarized-branch-plan", steps: [] } });
  f.manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "old-read", content: [], isError: false, timestamp: 1 });
  assert.equal(scope().planId, "summarized-branch-plan");
  const replacement = user("Start an unrelated task: review the release notes.");
  const next = scope();
  assert.notEqual(next.id, original.id);
  assert.equal(next.branchAnchor, replacement);
  assert.equal(next.planId, undefined);
  assert.deepEqual(next.steps, []);
  const observed = observeSupervisorSubject(f.ctx, agentDir);
  assert.equal(observed.evidenceCursor, replacement);
  assert.equal(observed.lastProgress, null);
});

test("idle handoff records the exact approval once, without a model turn, and survives a lost receipt", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const file = f.manager.getSessionFile();
  f.manager.appendCustomEntry(REVIEW_ENTRY, { deliveryId: f.delivery.deliveryId, advice: f.delivery.approvedText });
  const reads = countTranscriptReads(t, file);
  const [first, duplicate] = await Promise.all([f.reconcile(), f.reconcile()]);
  assert.equal(reads(), 3, "one initial read per attempt and one fresh receipt read after the send");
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

function countTranscriptReads(t, file) {
  let reads = 0;
  const original = readFileSync;
  const spy = t.mock.method(fs, "readFileSync", (path, ...args) => {
    if (path === file) reads++;
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  return () => reads;
}

test("revalidates a same-length transcript replacement while the durable claim is outstanding", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const file = f.manager.getSessionFile();
  const original = readFileSync(file, "utf8");
  const paused = original.replace('"status":"active"', '"status":"paused"');
  assert.notEqual(paused, original);
  assert.equal(Buffer.byteLength(paused), Buffer.byteLength(original));
  const reads = countTranscriptReads(t, file);
  let releases = 0;
  f.recipient.claimPending = async () => {
    assert.equal(reads(), 1);
    writeFileSync(`${file}.replacement`, paused);
    renameSync(`${file}.replacement`, file);
    return true;
  };
  f.recipient.releaseUnsentClaim = async () => { releases++; };
  assert.deepEqual(await f.reconcile(), { status: "pending", reason: "scope-changed" });
  assert.equal(reads(), 2);
  assert.equal(releases, 1);
  assert.equal(f.sends, 0);
});

test("steering reservation and arm share only the unchanged transcript read", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const finish = await f.startStreaming();
  const reads = countTranscriptReads(t, f.manager.getSessionFile());
  f.recipient.allowsSteer = () => true;
  let arms = 0;
  f.recipient.armSteering = async () => { arms++; return true; };
  try {
    assert.deepEqual(await f.reconcile(), { status: "in-flight" });
    assert.equal(f.claims, 1);
    assert.equal(arms, 1);
    assert.equal(f.sends, 1);
    assert.equal(reads(), 1);
    assert.deepEqual(messages(f.manager), []);
  } finally { await finish(); }
  const receipt = await f.reconcile("in-flight");
  assert.equal(receipt.status, "receipt");
  assert.equal(receipt.entryId, messages(f.manager)[0].id);
  assert.equal(reads(), 2);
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
  let released = false;
  recipient.releaseUnsentClaim = async () => { released = true; };
  const attempt = f.reconcile();
  await claimStarted.promise;
  outcome(manager, "paused");
  releaseClaim.resolve(true);
  assert.deepEqual(await attempt, outOfScope);
  assert.equal(released, true);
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
  f.recipient.releaseUnsentClaim = async () => assert.fail("the replacement cannot release the original claim");
  assert.deepEqual(await f.reconcile(), { status: "pending", reason: "recipient-unavailable" });
  assert.equal(f.sends, 0);
  assert.equal(reopened.sends, 0);
});

test("a lost claim acknowledgement cannot authorize an append or release", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const error = new Error("Connection closed after the claim was committed");
  f.recipient.claimPending = async () => { throw error; };
  f.recipient.releaseUnsentClaim = async () => assert.fail("the writer has no acknowledged claim");
  assert.deepEqual(await f.reconcile(), { status: "indeterminate", reason: "claim-failed", error });
  assert.equal(f.sends, 0);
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
    status: "receipt", deliveryId: f.delivery.deliveryId, entryId: durable[0].id, deliveredAt: Date.parse(durable[0].timestamp),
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
  f.recipient.releaseUnsentClaim = async () => assert.fail("the send was already invoked");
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
