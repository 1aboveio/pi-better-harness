import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
// @ts-expect-error Fixed generated native client used by the managed runtime.
import { requestBackgroundTool } from "../src/runtime/domain/background-service/managed-client.domain.mjs";
// @ts-expect-error Fixed generated native client observation.
import { closeBackgroundObservation } from "../src/runtime/domain/background-service/work-observation.domain.mjs";
import { createBackgroundTools } from "../src/runtime/background-tools.ts";
import { currentDeliveryDriftRevision, deliveryDriftEvent, deliveryDriftSessionFile, recordDeliveryDriftAdvance } from "../src/runtime/delivery-drift-intake.ts";
import { parseDeliveryWatchTerminal } from "../src/runtime/delivery-watch-terminal.ts";
import { acquireMutationStore } from "../src/runtime/mutation-store.ts";
import { RuntimeResultSupervision } from "../src/runtime/result-supervision.ts";
import { supervisorReviewControl } from "../src/runtime/supervisor-review-control.ts";
import { socketPathFor } from "../src/runtime/work-client.mjs";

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
    if (packet.supervisorEvidence) Object.assign(packet.supervisorEvidence, { dequeuedAtMs: Date.now(), observedAtMs: Date.now() });
    console.log(JSON.stringify(packet));
    process.exitCode = 4;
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
  const reviews = lease.store.supervisorReviews();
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

  try {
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
    supervision.close();
    supervision = new RuntimeResultSupervision(root, "delivery-intake");
    await watch(first);
    assert.deepEqual(deliveryDriftEvent(root, owner.sessionId), firstEvent);
    assert.equal(reviews.countPending(), 0);
    await watch(second);
    assert.equal(reviews.countPending(), 1);
    const [summary] = reviews.list();
    const review = reviews.get(summary);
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
    assert.deepEqual(reviews.list().map((row: { kind: string }) => row.kind), ["review"]);
    const control = supervisorReviewControl(reviews, { current: () => undefined, event: sessionId => deliveryDriftEvent(root, sessionId) });
    await assert.rejects(control.handle({ op: "missed", ...firstEvent.display }), /observed event changed/);
    const proof = { owner: review.owner, outcomeRevision: outcome.id, target, head, state: "open-unqueued" as const,
      latestAdmissionId: "mergify-2", latestBatchHead: batchHead, observedAtMs: Date.now() };
    assert.deepEqual(currentDeliveryDriftRevision(root, review, proof), {
      outcomeRevision: review.outcomeRevision, evidenceRevision: review.evidenceRevision,
    });
    assert.equal(currentDeliveryDriftRevision(root, review, { ...proof, owner: { ...owner, sessionId: "other" } }), undefined);
    assert.equal(currentDeliveryDriftRevision(root, review, { ...proof, state: "queued" }), undefined);
    assert.notEqual(currentDeliveryDriftRevision(root, review, { ...proof, head: "c".repeat(40) })?.evidenceRevision, review.evidenceRevision);
    await watch(verdict(3, began + 3, 0, "smoke"));
    assert.equal(reviews.countPending(), 1, "new admission with equivalent evidence must not create a notification");
    assert.equal(deliveryDriftEvent(root, owner.sessionId)?.source.evidence.links[0], `${url}/pull/42#issuecomment-3`);
    const advancedAt = Date.now();
    recordDeliveryDriftAdvance(root, review.owner, target, outcome.id, head, advancedAt);
    await watch(verdict(4, began + 4, 0, "different"));
    assert.equal(reviews.countPending(), 1, "a verified advance clears earlier failures from the comparison");
    await watch(verdict(5, began + 5, 0, "integration"));
    assert.equal(reviews.countPending(), 2, "two new failures with changed job evidence produce a new review");
    const nativeEvent = control.event(owner.sessionId);
    assert.ok(nativeEvent);
    await watch(first, { owner: { ...owner, sessionId: "other" } });
    assert.equal(control.event("other")?.sessionId, "other");
    assert.deepEqual(control.event(owner.sessionId), nativeEvent);
    settings(false, "mode-2");
    await watch(verdict(6, began + 6, 0, "still different"));
    assert.equal(reviews.countPending(), 2);
    const missed = await control.handle({ op: "missed", ...nativeEvent });
    assert.ok(missed && "kind" in missed && missed.kind === "missed-trigger");
    assert.deepEqual(await control.handle({ op: "missed", ...nativeEvent }), missed);
  } finally {
    closeBackgroundObservation(pi);
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await host?.close();
    supervision.close();
    ports.delete(root);
    lease.release();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});
