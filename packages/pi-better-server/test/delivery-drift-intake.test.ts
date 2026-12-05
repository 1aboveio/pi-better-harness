import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createBackgroundTools } from "../src/runtime/background-tools.ts";
import { currentDeliveryDriftRevision, recordDeliveryDriftAdvance } from "../src/runtime/delivery-drift-intake.ts";
import { parseDeliveryWatchTerminal } from "../src/runtime/delivery-watch-terminal.ts";
import { acquireMutationStore } from "../src/runtime/mutation-store.ts";
import { RuntimeResultSupervision } from "../src/runtime/result-supervision.ts";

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
  const root = realpathSync(mkdtempSync(join(tmpdir(), "delivery-drift-intake-")));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const toolDir = join(root, "skills", "mergify", "scripts");
  const admissionDir = join(root, "background-tool-admission");
  mkdirSync(toolDir, { recursive: true });
  mkdirSync(admissionDir, { mode: 0o700 });
  const fixture = join(root, "fixture.json");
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
  const [{ registerTools }, { backgroundParametersDigest }, { readAdmissionStartToken }] = await Promise.all([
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

  async function watch(packet: ReturnType<typeof verdict>, edit = {}) {
    writeFileSync(fixture, JSON.stringify(packet));
    const id = randomUUID(), secret = randomBytes(32).toString("hex"), tool = "watch_delivery";
    const record = { version: 2, id, secretHash: createHash("sha256").update(secret).digest("hex"), instanceId: "delivery-intake",
      key: randomUUID(), tool, params: { repo: target.repository, pr: target.pullRequest }, owner,
      parametersDigest: backgroundParametersDigest(definitions.get(tool).parameters), pid: process.pid, start: readAdmissionStartToken(process.pid),
      branchIds: [outcome.id, "watch-315", ...(packet.batchPr.number === 315 ? [] : [`watch-${packet.batchPr.number}`])], supervisorOutcome: outcome,
      supervisorOutcomeAt: new Date(began).toISOString(), projectTrusted: true, ...edit };
    const path = join(admissionDir, `${id}.json`);
    writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
    try {
      const launched = await host!.handle({ type: "runtime_background_tool", authority: { id, secret } });
      const taskId = launched.details.taskId;
      assert.ok(taskId);
      for (let attempt = 0; attempt < 120; attempt++) {
        supervision.reconcile();
        const op = lease.store.listOperations({ ownerScope: owner }).find((row: { taskId: string }) => row.taskId === taskId);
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
    const first = verdict(1, began + 1, 0, "build");
    const second = verdict(2, began + 2, 0, "smoke");
    await watch(first, { supervisorOutcome: undefined });
    // Ignoring a legacy verdict leaves the usual terminal wait intact.
    const legacy = { ...first };
    Reflect.deleteProperty(legacy, "supervisorEvidence");
    await watch(legacy);
    await watch(first);
    assert.equal(reviews.countPending(), 0);
    supervision.close();
    supervision = new RuntimeResultSupervision(root, "delivery-intake");
    await watch(first);
    assert.equal(reviews.countPending(), 0);
    await watch(second);
    assert.equal(reviews.countPending(), 1);
    const [summary] = reviews.list();
    const review = reviews.get(summary);
    assert.equal(review.owner.sessionId, "native");
    assert.equal(review.owner.branchId, "watch-315");
    assert.deepEqual(review.evidence.links, [
      `${url}/pull/42#issuecomment-1`, `${url}/pull/315`, `${url}/actions/runs/1/job/1`,
      `${url}/pull/42#issuecomment-2`, `${url}/pull/316`, `${url}/actions/runs/2/job/2`,
    ]);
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
    const advancedAt = Date.now();
    recordDeliveryDriftAdvance(root, review.owner, target, outcome.id, head, advancedAt);
    await watch(verdict(4, began + 4, 0, "different"));
    assert.equal(reviews.countPending(), 1, "a verified advance clears earlier failures from the comparison");
    await watch(verdict(5, began + 5, 0, "integration"));
    assert.equal(reviews.countPending(), 2, "two new failures with changed job evidence produce a new review");
    settings(false, "mode-2");
    await watch(verdict(6, began + 6, 0, "still different"));
    assert.equal(reviews.countPending(), 2);
  } finally {
    await host?.close();
    supervision.close();
    ports.delete(root);
    lease.release();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});
