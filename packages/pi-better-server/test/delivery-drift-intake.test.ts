import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createModelServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
// @ts-expect-error Fixed generated native client used by the managed runtime.
import { requestBackgroundTool } from "../src/runtime/domain/background-service/managed-client.domain.mjs";
// @ts-expect-error Fixed generated native client observation.
import { closeBackgroundObservation } from "../src/runtime/domain/background-service/work-observation.domain.mjs";
import type { Store } from "../../operation-coordinator/src/store.ts";
import { registerDeliveryProgress } from "../../pi-better-harness/extensions/supervisor/delivery-progress.ts";
import { createBackgroundTools } from "../src/runtime/background-tools.ts";
import { currentDeliveryDriftRevision, deliveryDriftEvent, deliveryDriftSessionFile } from "../src/runtime/delivery-drift-intake.ts";
import { parseDeliveryWatchTerminal } from "../src/runtime/delivery-watch-terminal.ts";
import { acquireMutationStore } from "../src/runtime/mutation-store.ts";
import { RuntimeResultSupervision } from "../src/runtime/result-supervision.ts";
import { createDeliveryReviewVerifier } from "../src/runtime/supervisor-delivery-verifier.ts";
import { supervisorReviewControl } from "../src/runtime/supervisor-review-control.ts";
import { socketPathFor } from "../src/runtime/work-client.mjs";
import { continuationModels } from "./support/subagent-offline-model.ts";

const target = { repository: "example/project", pullRequest: 42 };
const url = `https://github.com/${target.repository}`;
const head = "a".repeat(40);
const batchHead = "b".repeat(40);

function verdict(admission: number, queuedAtMs: number, observedAtMs: number, job: string) {
  const number = 314 + admission;
  return {
    outcome: "DEQUEUED", terminal: true, reason: "checks-failed",
    pr: { readable: true, state: "OPEN", headRefOid: head, url: `${url}/pull/42` },
    queue: { readable: true, queued: false },
    batchPr: { readable: true, number, url: `${url}/pull/${number}` },
    supervisorEvidence: {
      version: 1, source: "mergify-current-provider-exit", headSha: head, initialHeadSha: head,
      admissionId: `mergify-${admission}`, queuedAtMs, dequeuedAtMs: observedAtMs, observedAtMs,
      commentUrl: `${url}/pull/42#issuecomment-${admission}`,
      finalBatch: { number, headSha: batchHead, failedJobs: [{ name: job, url: `${url}/actions/runs/${admission}/job/${admission}` }] },
    },
  };
}

test("only a complete current provider exit for the initial exact head qualifies", () => {
  const packet = verdict(1, 100, 150, "build");
  const window = { boundAt: 90, startedAt: 110, endedAt: 155 };
  const parse = (value: unknown) => parseDeliveryWatchTerminal(JSON.stringify(value), target, window);
  assert.deepEqual(parse(packet)?.finalAttempt, {
    candidateUrl: `${url}/pull/315`, candidateSha: batchHead,
    reportedFailedJobs: [{ name: "build", url: `${url}/actions/runs/1/job/1` }],
  });
  for (const invalid of [
    { ...packet, terminal: false, outcome: "QUEUED" },
    { ...packet, supervisorEvidence: undefined },
    { ...packet, supervisorEvidence: { ...packet.supervisorEvidence, version: 2 } },
    { ...packet, supervisorEvidence: { ...packet.supervisorEvidence, initialHeadSha: batchHead } },
    { ...packet, supervisorEvidence: { ...packet.supervisorEvidence, dequeuedAtMs: 109 } },
    { ...packet, queue: { readable: false, queued: false } },
    { ...packet, batchPr: { ...packet.batchPr, number: 777 } },
    { ...packet, pr: { ...packet.pr, url: `${url}/pull/43` } },
  ]) assert.equal(parse(invalid), undefined);
});

test("authenticated watch_delivery results survive restart, coalesce replays and revalidate the exact owner and candidate", { timeout: 30_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "delivery-drift-intake-")));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const toolDir = join(root, "skills", "mergify", "scripts");
  const admissionDir = join(root, "background-tool-admission");
  mkdirSync(toolDir, { recursive: true });
  mkdirSync(admissionDir, { mode: 0o700 });
  const fixture = join(root, "fixture.json");
  const candidateFixture = join(root, "candidate.json");
  const sessionFile = join(root, "native.jsonl");
  const callerFile = join(root, "caller.jsonl");
  writeFileSync(sessionFile, "", { mode: 0o600 });
  writeFileSync(callerFile, "", { mode: 0o600 });
  writeFileSync(join(root, "server-registration-v1.json"), JSON.stringify({ version: 1, agentDir: root, serverDir: root }));
  const settings = (enabled: boolean, revision: string) => writeFileSync(join(root, "settings.json"), JSON.stringify({
    piBetterHarness: { supervisorMode: { enabled, revision, scenarios: ["delivery-drift"] } },
  }));
  settings(true, "mode-1");
  // Fake the external watcher only. The adapter launches it with the same literal argv and supervised stdout channel.
  writeFileSync(join(toolDir, "watch-pr-delivery.mjs"), `
    import { readFileSync } from 'node:fs';
    if (JSON.stringify(process.argv.slice(2)) !== '["--repo","example/project","--pr","42"]') process.exit(90);
    const packet = JSON.parse(readFileSync(${JSON.stringify(fixture)}, 'utf8'));
    if (packet.supervisorEvidence) {
      const now = Date.now();
      packet.supervisorEvidence.dequeuedAtMs ||= now;
      packet.supervisorEvidence.observedAtMs = now;
    }
    console.log(JSON.stringify(packet));
    process.exitCode = 4;
  `);
  writeFileSync(join(toolDir, "observe-supervisor-delivery.mjs"), `
    import { readFileSync } from 'node:fs';
    if (JSON.stringify(process.argv.slice(2)) !== '["--repo","example/project","--pr","42","--json"]') process.exit(90);
    const candidate = JSON.parse(readFileSync(${JSON.stringify(candidateFixture)}, 'utf8'));
    console.log(JSON.stringify({ ...candidate, observedAtMs: Date.now() }));
  `);
  const modules = (name: string) => import(`../src/runtime/domain/background-service/${name}.domain.mjs`);
  const [{ registerTools }, { backgroundParametersDigest, readBackgroundAuthority }, { readAdmissionStartToken }] = await Promise.all([
    modules("tools"), modules("managed-authority"), modules("process-identity"),
  ]);
  const definitions = new Map<string, any>();
  registerTools({ events: new EventEmitter(), on() {}, registerTool(def: any) { definitions.set(def.name, def); } });
  const lease = acquireMutationStore(root);
  const ports = ((globalThis as any)[Symbol.for("pi-better-server:result-supervision-ports-v1")] ??= new Map());
  let supervision = new RuntimeResultSupervision(root, "delivery-intake");
  ports.set(root, { status() { supervision.reconcile(); return { hostId: supervision.hostId, epoch: supervision.epoch }; } });
  let host: Awaited<ReturnType<typeof createBackgroundTools>> | undefined;
  const owner = { kind: "parent-session" as const, workspace: root, sessionId: "native" };
  const began = Date.now() - 10_000;
  const outcome = { id: "outcome-1", objective: "Deliver this patch", doneWhen: ["Pass the queue checks"], boundaries: [] };
  const reviews: ReturnType<Store["supervisorReviews"]> = lease.store.supervisorReviews();
  const current = createDeliveryReviewVerifier(root, {
    sessionFile: review => deliveryDriftSessionFile(root, review), liveSession: () => undefined, allowed: () => true,
  });
  const control = supervisorReviewControl(reviews, { current, event: sessionId => deliveryDriftEvent(root, sessionId) });
  let progressCommand!: Parameters<ExtensionAPI["registerCommand"]>[1];
  registerDeliveryProgress({ registerCommand(name, command) {
    assert.equal(name, "supervisor-verify-delivery");
    progressCommand = command;
  } });
  const nativeBranch = (activeOutcome = outcome, anchor = "watch-315") => [{
    id: activeOutcome.id, parentId: null, type: "custom", customType: "pi-better-harness:outcome", timestamp: new Date(began).toISOString(),
    data: { version: 1, outcome: { ...activeOutcome, status: "active" } },
  }, {
    id: anchor, parentId: activeOutcome.id, type: "custom", customType: "fixture", timestamp: new Date(began + 1).toISOString(),
  }];
  const showCandidate = (admission?: number) => writeFileSync(candidateFixture, JSON.stringify({
    head, state: "open-unqueued", latestAdmissionId: admission === undefined ? undefined : `mergify-${admission}`, latestBatchHead: batchHead,
  }));

  async function verifyProgress(attempt: number, options: {
    candidate?: string; sessionId?: string; activeOutcome?: typeof outcome; anchor?: string; accepted?: boolean;
  } = {}) {
    const { candidate = head, sessionId = owner.sessionId, activeOutcome = outcome, anchor, accepted = true } = options;
    const link = `${url}/actions/runs/${attempt}/job/${attempt}`;
    const notifications: string[] = [];
    let prompt: string | undefined;
    const ctx = { hasUI: true, cwd: root, isProjectTrusted: () => true, sessionManager: {
      getSessionId: () => sessionId, getSessionFile: () => sessionFile, getBranch: () => nativeBranch(activeOutcome, anchor),
    }, ui: { async confirm(_title: string, message: string) { prompt = message; return accepted; },
      notify(message: string) { notifications.push(message); } } } as unknown as ExtensionCommandContext;
    await progressCommand.handler(`${target.repository}#${target.pullRequest} ${candidate} ${link}`, ctx);
    return { prompt, notifications };
  }
  const modelRequests: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  const modelServer = createModelServer(async (request, response) => {
    let payload = "";
    for await (const chunk of request) payload += chunk;
    const body = JSON.parse(payload);
    modelRequests.push(body);
    const output = { focus: "failing-steps", earlierJob: "earlier:1", latestJob: modelRequests.length === 1 ? "latest:1" : "invented:1" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [[{ role: "assistant", content: JSON.stringify(output) }, null], [{}, "stop"]]) {
      response.write(`data: ${JSON.stringify({ id: "review-fixture", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  const pi = { events: {
    on() {}, emit(name: string, port: any) {
      if (name === "pi-better-runtime:connect") port.accept({ onChange() {}, subscribe() {}, get: () => ({ status: "ready" }), close() {} });
    },
  } } as unknown as ExtensionAPI;
  // Exercise the native client's grant over its wire protocol without starting the server or using provider access.
  const server = createServer(socket => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n");
        const command = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        const reply = (result: object) => socket.write(`${JSON.stringify({ id: command.id, ...result })}\n`);
        if (command.type === "hello") {
          reply({ success: true, data: { instanceId: "delivery-intake", capabilities: ["runtime-background-admission-v2"] } });
        } else {
          void Promise.resolve().then(() => {
            const grant = readBackgroundAuthority(root, "delivery-intake", command.authority);
            assert.equal(grant.params.supervisorSessionFile, callerFile);
            assert.equal(grant.supervisorSessionFile, sessionFile);
            return host!.handle(command);
          }).then(data => reply({ success: true, data }), error => reply({ success: false, error: String(error) }));
        }
      }
    });
  });

  async function watch(packet: ReturnType<typeof verdict>, edit: { supervisorOutcome?: typeof outcome; owner?: typeof owner } = {}, native = false) {
    writeFileSync(fixture, JSON.stringify(packet));
    const id = randomUUID(), secret = randomBytes(32).toString("hex"), tool = "watch_delivery";
    const record = { version: 2, id, secretHash: createHash("sha256").update(secret).digest("hex"), instanceId: "delivery-intake",
      key: randomUUID(), tool, params: { repo: target.repository, pr: target.pullRequest }, owner,
      parametersDigest: backgroundParametersDigest(definitions.get(tool).parameters), pid: process.pid, start: readAdmissionStartToken(process.pid),
      branchIds: [outcome.id, "watch-315", ...(packet.batchPr.number === 315 ? [] : [`watch-${packet.batchPr.number}`])], supervisorOutcome: outcome,
      supervisorOutcomeAt: new Date(began).toISOString(), projectTrusted: true, supervisorSessionFile: sessionFile, ...edit };
    const path = join(admissionDir, `${id}.json`);
    if (!native) writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
    try {
      const branch = record.branchIds.map(id => id === outcome.id ? {
        id, type: "custom", customType: "pi-better-harness:outcome", timestamp: record.supervisorOutcomeAt,
        data: { version: 1, outcome: { ...outcome, status: "active" } },
      } : { id, type: "message" });
      const ctx = { cwd: root, isProjectTrusted: () => true, sessionManager: {
        getSessionFile: () => `${admissionDir}/../native.jsonl`, getSessionId: () => owner.sessionId, getBranch: () => branch,
      } } as unknown as ExtensionContext;
      const launched = native
        ? await requestBackgroundTool(pi, ctx, record.key, tool, { ...record.params, supervisorSessionFile: callerFile }, definitions.get(tool).parameters)
        : await host!.handle({ type: "runtime_background_tool", authority: { id, secret } });
      const taskId = launched.details.taskId;
      assert.ok(taskId);
      for (let attempt = 0; attempt < 120; attempt++) {
        supervision.reconcile();
        const op = lease.store.listOperations({ ownerScope: record.owner }).find((row: { taskId: string }) => row.taskId === taskId);
        if (op?.terminalRevision) {
          assert.equal(op.terminalOutcome, "failed");
          const wait = lease.store.getWait({ waitId: launched.details.wait.waitId });
          lease.store.cancelWait({ waitId: wait.waitId, generation: wait.generation, expectedCancelEpoch: wait.cancelEpoch,
            owner: wait.owner, reason: "Fixture finished interpreting this verdict" });
          return;
        }
        await delay(20);
      }
      assert.fail(`Terminal result was not published for ${taskId}: ${supervision.reason}`);
    } finally { rmSync(path, { force: true }); }
  }

  async function settleAdvice() {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (!supervision.livenessReasons().some(reason => reason.recovery === "draft-delivery-drift-review")) return;
      await delay(20);
    }
    assert.fail("Delivery drift advice did not settle");
  }

  try {
    await new Promise<void>(resolve => modelServer.listen(0, "127.0.0.1", resolve));
    const modelsFile = join(root, "models.json");
    writeFileSync(modelsFile, JSON.stringify(continuationModels(`http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`)));
    mkdirSync(join(root, "agents", "roles"), { recursive: true });
    writeFileSync(join(root, "agents", "roles", "role.supervisor.md"), `---
schema: pi-agent/v1
kind: role
id: role.supervisor
name: Supervisor
defaults:
  model: test/model
  effort: off
---
Use the configured Supervisor instructions to select a targeted check.
`);
    const timestamp = new Date(began).toISOString();
    const transcript = [
      { type: "session", version: 3, id: owner.sessionId, timestamp, cwd: root },
      ...nativeBranch(),
      { type: "custom", id: "settings-1", parentId: "watch-315", timestamp, customType: "pi-better-subagents-agent-settings",
        data: { version: 1, id: "role.supervisor", key: "model", value: "test/escalated" } },
    ].map(entry => JSON.stringify(entry)).join("\n") + "\n";
    writeFileSync(sessionFile, transcript);
    host = await createBackgroundTools(root, "delivery-intake");
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPathFor(root), resolve);
    });
    const first = verdict(1, began + 1, 0, "build");
    const second = verdict(2, began + 2, 0, "smoke");
    await watch(first, { supervisorOutcome: undefined });
    // Ignoring a legacy verdict leaves the usual terminal wait intact.
    const legacy = { ...first };
    Reflect.deleteProperty(legacy, "supervisorEvidence");
    await watch(legacy);
    assert.equal(deliveryDriftEvent(root, owner.sessionId), undefined);
    await watch(first, {}, true);
    const firstEvent = deliveryDriftEvent(root, owner.sessionId);
    assert.ok(firstEvent);
    assert.deepEqual(firstEvent.display, {
      sessionId: owner.sessionId, branchAnchor: "watch-315", eventId: firstEvent.source.evidence.revision,
      at: new Date(firstEvent.source.evidence.capturedAt).toISOString(),
    });
    assert.equal(firstEvent.source.subject, "example/project#42");
    assert.equal(firstEvent.source.outcomeRevision, outcome.id);
    assert.deepEqual(firstEvent.source.evidence.links, [
      `${url}/pull/42#issuecomment-1`, `${url}/pull/315`, `${url}/actions/runs/1/job/1`,
    ]);
    assert.equal(deliveryDriftEvent(root, "other"), undefined);
    assert.equal(reviews.list().length, 0, "intake never records a missed-trigger review automatically");
    assert.equal(deliveryDriftSessionFile(root, firstEvent.source), sessionFile);
    await supervision.close();
    supervision = new RuntimeResultSupervision(root, "delivery-intake");
    await watch({ ...first, supervisorEvidence: { ...first.supervisorEvidence, dequeuedAtMs: firstEvent.source.evidence.capturedAt } });
    assert.deepEqual(deliveryDriftEvent(root, owner.sessionId), firstEvent);
    assert.equal(reviews.countPending(), 0);
    const untrustedProgress = { source: "operator", outcomeRevision: outcome.id, head, verifiedAtMs: Date.now() };
    const untrusted = { ...second, supervisorEvidence: { ...second.supervisorEvidence, progress: untrustedProgress } };
    assert.equal(modelRequests.length, 0);
    await watch(untrusted);
    await settleAdvice();
    assert.equal(reviews.countPending(), 1);
    const [summary] = reviews.list();
    const review = reviews.get(summary!)!;
    assert.ok(review);
    assert.equal(modelRequests.length, 1);
    const [request] = modelRequests;
    assert.equal(request!.model, "escalated");
    assert.match(request!.messages.find(message => message.role === "system")!.content, /configured Supervisor instructions/);
    const modelInput = JSON.parse(request!.messages.find(message => message.role === "user")!.content);
    assert.equal(modelInput.candidate.headSha, head);
    assert.equal(modelInput.outcome.acceptanceCriterion, "Pass the queue checks");
    assert.deepEqual(modelInput.attempts.map((attempt: { jobs: Array<{ name: string }> }) => attempt.jobs[0]!.name), ["build", "smoke"]);
    assert.match(review.reason, /Supervisor model selected/);
    assert.match(review.originalText ?? "", /Compare the first failing steps in the selected jobs/);
    assert.match(review.originalText ?? "", /\/actions\/runs\/2\/job\/2/);
    assert.match(review.verification ?? "", /Pass the queue checks/);
    assert.equal(review.delivery, null);
    assert.equal(readFileSync(sessionFile, "utf8"), transcript);
    assert.equal(review.owner.sessionId, "native");
    assert.equal(review.owner.branchId, "watch-315");
    assert.equal(deliveryDriftSessionFile(root, review), sessionFile);
    assert.equal(deliveryDriftSessionFile(root, { ...review, subject: "example/project#43" }), undefined);
    for (const change of [{ sessionId: "other" }, { workspace: toolDir }, { branchId: "other" }, { goalId: "other" }, { assignmentId: "other" }]) {
      assert.equal(deliveryDriftSessionFile(root, { ...review, owner: { ...review.owner, ...change } }), undefined);
    }
    if (process.platform !== "win32") {
      chmodSync(sessionFile, 0o664);
      assert.equal(deliveryDriftSessionFile(root, review), undefined);
      chmodSync(sessionFile, 0o600);
    }
    assert.deepEqual(review.evidence.links, [
      `${url}/pull/42#issuecomment-1`, `${url}/pull/315`, `${url}/actions/runs/1/job/1`,
      `${url}/pull/42#issuecomment-2`, `${url}/pull/316`, `${url}/actions/runs/2/job/2`,
    ]);
    const latest = deliveryDriftEvent(root, owner.sessionId);
    assert.ok(latest);
    assert.notEqual(latest.display.eventId, firstEvent.display.eventId);
    assert.deepEqual(latest.source.owner, review.owner);
    assert.equal(latest.source.evidence.links[0], `${url}/pull/42#issuecomment-2`);
    assert.deepEqual(reviews.list().map(row => row.kind), ["review"]);
    await assert.rejects(control.handle({ op: "missed", ...firstEvent.display }), /observed event changed/);
    const proof = { owner: review.owner, outcomeRevision: outcome.id, target, head, state: "open-unqueued" as const,
      latestAdmissionId: "mergify-2", latestBatchHead: batchHead, observedAtMs: Date.now() };
    assert.deepEqual(currentDeliveryDriftRevision(root, review, proof), {
      outcomeRevision: review.outcomeRevision, evidenceRevision: review.evidenceRevision,
    });
    assert.equal(currentDeliveryDriftRevision(root, review, { ...proof, owner: { ...owner, sessionId: "other" } }), undefined);
    assert.equal(currentDeliveryDriftRevision(root, review, { ...proof, state: "queued" }), undefined);
    assert.notEqual(currentDeliveryDriftRevision(root, review, { ...proof, head: "c".repeat(40) })?.evidenceRevision, review.evidenceRevision);
    await supervision.close();
    supervision = new RuntimeResultSupervision(root, "delivery-intake");
    await watch({ ...second, supervisorEvidence: { ...second.supervisorEvidence, dequeuedAtMs: latest.source.evidence.capturedAt } });
    assert.deepEqual(deliveryDriftEvent(root, owner.sessionId), latest);
    assert.equal(reviews.countPending(), 1, "replaying the current dequeue must not register another review");
    showCandidate(2);
    assert.deepEqual(await current(review), { outcomeRevision: review.outcomeRevision, evidenceRevision: review.evidenceRevision },
      "the replay leaves the existing review verifiable through the provider and owner checks");
    const legacyReplay = { ...second };
    Reflect.deleteProperty(legacyReplay, "supervisorEvidence");
    await watch(legacyReplay);
    assert.deepEqual(deliveryDriftEvent(root, owner.sessionId), latest);
    assert.equal(currentDeliveryDriftRevision(root, review, proof), undefined, "legacy replay needs a new provider observation");
    showCandidate();
    assert.equal(await current(review), undefined, "legacy stdout cannot establish admission identity");
    showCandidate(2);
    assert.deepEqual(await current(review), { outcomeRevision: review.outcomeRevision, evidenceRevision: review.evidenceRevision });
    await watch(verdict(3, began + 3, 0, "smoke"));
    await settleAdvice();
    assert.equal(reviews.countPending(), 1, "new admission with equivalent evidence must not create a notification");
    assert.equal(modelRequests.length, 1, "replay and equivalent admission must not call the provider again");
    assert.equal(deliveryDriftEvent(root, owner.sessionId)?.source.evidence.links[0], `${url}/pull/42#issuecomment-3`);
    for (const options of [{ candidate: batchHead }, { sessionId: "other" }, { anchor: "unrelated-branch" },
      { activeOutcome: { ...outcome, id: "outcome-2" } }, { activeOutcome: { ...outcome, doneWhen: ["Update docs"] } }]) {
      assert.equal((await verifyProgress(21, options)).prompt, undefined, "out-of-scope verification cannot be accepted");
    }
    assert.deepEqual((await verifyProgress(21, { accepted: false })).notifications, []);
    const verified = await verifyProgress(21);
    assert.ok(verified.prompt?.includes(`${target.repository}#${target.pullRequest} at ${head}`));
    assert.ok(verified.prompt?.includes(outcome.doneWhen[0]!));
    assert.deepEqual(verified.notifications, ["Verified delivery progress recorded."]);
    await watch(verdict(4, began + 4, 0, "different"));
    assert.equal(reviews.countPending(), 1, "a verified advance clears earlier failures from the comparison");
    await watch(verdict(5, began + 5, 0, "integration"));
    await settleAdvice();
    assert.equal(reviews.countPending(), 2, "two new failures with changed job evidence produce a new review");
    const [invalid] = reviews.list();
    assert.equal(modelRequests.length, 2);
    assert.match(invalid!.reason, /Deterministic fallback/);
    assert.doesNotMatch(reviews.get(invalid!)!.originalText ?? "", /invented:1/);
    const recentReview = reviews.get(reviews.list()[0]!);
    assert.ok(recentReview);
    showCandidate(5);
    assert.deepEqual(await current(recentReview), { outcomeRevision: recentReview.outcomeRevision, evidenceRevision: recentReview.evidenceRevision });
    assert.deepEqual((await verifyProgress(21)).notifications, ["This verification was already recorded."]);
    assert.deepEqual(await current(recentReview), { outcomeRevision: recentReview.outcomeRevision, evidenceRevision: recentReview.evidenceRevision });
    assert.deepEqual((await verifyProgress(22)).notifications, ["Verified delivery progress recorded."]);
    const obsolete = await control.handle({ op: "confirm", reviewId: recentReview.id, expectedRevision: recentReview.revision,
      evidenceRevision: recentReview.evidenceRevision });
    assert.ok(obsolete && "decision" in obsolete);
    assert.equal(obsolete.decision, "stale");
    assert.equal(reviews.get(recentReview)?.delivery, null);
    const nativeEvent = control.event(owner.sessionId);
    assert.ok(nativeEvent);
    await watch(first, { owner: { ...owner, sessionId: "other" } });
    assert.equal(control.event("other")?.sessionId, "other");
    assert.deepEqual(control.event(owner.sessionId), nativeEvent);
    settings(false, "mode-2");
    await watch(verdict(6, began + 6, 0, "still different"));
    assert.equal(reviews.countPending(), 1);
    const missed = await control.handle({ op: "missed", ...nativeEvent });
    assert.ok(missed && "kind" in missed && missed.kind === "missed-trigger");
    assert.deepEqual(await control.handle({ op: "missed", ...nativeEvent }), missed);
  } finally {
    closeBackgroundObservation(pi);
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await host?.close();
    await supervision.close();
    if (modelServer.listening) await new Promise<void>(resolve => modelServer.close(() => resolve()));
    ports.delete(root);
    lease.release();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});
