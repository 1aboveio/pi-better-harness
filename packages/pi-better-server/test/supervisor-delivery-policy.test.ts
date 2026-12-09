import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { openStore } from "../../operation-coordinator/index.ts";
import type { ForegroundSandboxPolicy } from "../../pi-better-background-tasks/src/sandbox.ts";
import { defaultSandboxPermissions, type SandboxPermissionProfile } from "../../pi-better-sandbox/permissions.ts";
import { prepareCatalogHostGrant } from "../../pi-better-subagents/catalog-host-admission.ts";
import { currentOwnerIdentity } from "../src/daemon-owner.ts";
import { CatalogAdmission } from "../src/runtime/catalog-admission.ts";
import { captureDeliveryWatch, consumeDeliveryWatchTerminal, deliveryDriftSessionFile } from "../src/runtime/delivery-drift-intake.ts";
import { createDeliveryReviewVerifier } from "../src/runtime/supervisor-delivery-verifier.ts";
import { SupervisorRecipientRuntime } from "../src/runtime/supervisor-recipient.ts";
import { supervisorReviewControl } from "../src/runtime/supervisor-review-control.ts";

const repo = "example/project";
const pr = 42;
const url = `https://github.com/${repo}`;
const head = "a".repeat(40);
const batchHead = "b".repeat(40);
const deniesNetwork = { enabled: true, network: false } as const;
const deniesCredentials = { enabled: true, storedCredentials: "off" } as const;

function fixture(t: TestContext, captured?: Partial<SandboxPermissionProfile> | "legacy") {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-review-policy-")));
  const root = join(directory, "agent");
  const workspace = join(directory, "project");
  mkdirSync(root);
  mkdirSync(workspace);
  const store = openStore({ path: join(root, "reviews.sqlite") });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const permissions = (changes: Partial<SandboxPermissionProfile>) => {
    const profiles = defaultSandboxPermissions();
    Object.assign(profiles.background, changes);
    return profiles;
  };
  const settings = (changes: Partial<SandboxPermissionProfile> = {}) => writeFileSync(join(root, "settings.json"), JSON.stringify({
    piBetterHarness: { sandboxPermissions: { version: 1, permissions: permissions(changes) },
      supervisorMode: { enabled: true, revision: "settings-1", scenarios: ["delivery-drift"] } },
  }));
  settings();
  const manager = SessionManager.inMemory(workspace);
  const nativeFile = join(root, "native.jsonl");
  const outcome = { objective: "Deliver the patch", doneWhen: ["Pass queue checks"], boundaries: [], status: "active" };
  manager.appendCustomEntry("pi-better-harness:outcome", { version: 1, outcome });
  const outcomeId = manager.getLeafId()!;
  manager.appendCustomEntry("watch-anchor", {});
  const branchId = manager.getLeafId()!;
  const owner = { kind: "parent-session" as const, workspace, sessionId: manager.getSessionId(), branchId };
  const persist = () => writeFileSync(nativeFile, [manager.getHeader(), ...manager.getEntries()].map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
  const foreground = (changes: Partial<SandboxPermissionProfile>) => {
    manager.appendCustomEntry("pi-better-sandbox-permissions", { version: 1, permissions: permissions(changes) });
    persist();
  };
  persist();
  const scripts = join(root, "skills", "mergify", "scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, "watch-pr-delivery.mjs"), "");
  const calls = join(workspace, "provider-calls");
  const forbiddenWrite = join(root, "provider-outside-write");
  const candidate = { head, state: "open-unqueued" as const, latestAdmissionId: "admission-2", latestBatchHead: batchHead };
  writeFileSync(join(scripts, "observe-supervisor-delivery.mjs"), `
    import assert from 'node:assert/strict';
    import { appendFileSync, writeFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify("read\n")});
    assert.deepEqual(process.argv.slice(2), ${JSON.stringify(["--repo", repo, "--pr", `${pr}`, "--json"])});
    try { writeFileSync(${JSON.stringify(forbiddenWrite)}, 'outside'); }
    catch (error) { if (error.code !== 'EPERM' && error.code !== 'EACCES' && error.code !== 'EROFS') throw error; }
    console.log(JSON.stringify({ ...${JSON.stringify(candidate)}, observedAtMs: Date.now() }));
  `);
  const reads = () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0;

  const backgroundPolicy: ForegroundSandboxPolicy | null = captured && captured !== "legacy" ? {
    state: "enabled", writableRoot: workspace, denyWrite: [], reason: "Watch launch policy", permissions: permissions(captured).background,
  } : null;
  const reviews = store.supervisorReviews();
  const start = Date.now() - 2000;
  for (const number of [1, 2]) {
    const operationId = `op-${number}`, token = `launch-${number}`, taskId = `watch-${number}`;
    const { operation } = store.registerOperation({ operationId, launchToken: token, taskId, owner, observer: { kind: "background", version: "1" } });
    const capture = captureDeliveryWatch(root, { operationId, owner, branchIds: [outcomeId, branchId], repo, pr,
      outcome: { id: outcomeId, doneWhen: outcome.doneWhen }, outcomeTimestamp: new Date(start).toISOString(), supervisorSessionFile: nativeFile, backgroundPolicy });
    assert.ok(capture);
    const endedAt = start + 200 * number, batch = 310 + number;
    const logs = { stdout: join(root, `${taskId}.stdout`), stderr: "", events: "" };
    const output = JSON.stringify({ outcome: "DEQUEUED", terminal: true, reason: "checks-failed",
      pr: { readable: true, state: "OPEN", headRefOid: head, url: `${url}/pull/${pr}` },
      queue: { readable: true, queued: false }, batchPr: { readable: true, number: batch, url: `${url}/pull/${batch}` },
      supervisorEvidence: { version: 1, source: "mergify-current-provider-exit", headSha: head, initialHeadSha: head,
        admissionId: `admission-${number}`, queuedAtMs: endedAt - 100, dequeuedAtMs: endedAt, observedAtMs: endedAt,
        commentUrl: `${url}/pull/${pr}#issuecomment-${number}`,
        finalBatch: { number: batch, headSha: batchHead, failedJobs: [{ name: `job-${number}`, url: `${url}/actions/runs/${number}/job/${number}` }] } },
    });
    writeFileSync(logs.stdout, output);
    const common = { taskId, token, kind: "process", status: "failed" } as const;
    consumeDeliveryWatchTerminal(root, reviews, operation, capture, { ...common, terminal: true, logs, taskDir: root, observedAt: endedAt,
      launch: { ...common, operationId, createdAt: start, argv: ["node"], cwd: workspace, requestHash: "fixture" },
      result: { ...common, version: 1, attestedBy: "runner", reason: "checks failed", exitCode: 4, signal: null, timedOut: false,
        startedAt: endedAt - 120, endedAt, stdoutBytes: Buffer.byteLength(output), stderrBytes: 0, stdoutDiscardedBytes: 0, stderrDiscardedBytes: 0, logs },
    });
  }
  if (captured === "legacy") {
    const historyDir = join(root, "supervisor-delivery-drift-v1");
    const historyFile = readdirSync(historyDir).find(name => name.startsWith("authority-"));
    assert.ok(historyFile);
    const path = join(historyDir, historyFile);
    const authority = JSON.parse(readFileSync(path, "utf8"));
    delete authority.policy;
    writeFileSync(path, JSON.stringify(authority));
  }
  const [summary] = reviews.list();
  assert.ok(summary, "the exact two provider exits create a review");
  const getReview = () => {
    const record = reviews.get(summary);
    assert.ok(record);
    return record;
  };
  const review = getReview();
  const sources = { allowed: () => true, liveSession: () => undefined, sessionFile: () => deliveryDriftSessionFile(root, review) };
  const current = createDeliveryReviewVerifier(root, sources);
  const control = supervisorReviewControl(reviews, { current, event: () => undefined });
  const command = { op: "confirm", reviewId: review.id, expectedRevision: review.revision, evidenceRevision: review.evidenceRevision };
  const replaceWatchPolicy = () => captureDeliveryWatch(root, {
    operationId: "permissive-watch", owner, branchIds: [outcomeId, branchId], repo, pr,
    outcome: { id: outcomeId, doneWhen: outcome.doneWhen }, outcomeTimestamp: new Date(start).toISOString(),
    supervisorSessionFile: nativeFile, backgroundPolicy: null,
  });
  const finishOutcome = () => {
    manager.appendCustomEntry("pi-better-harness:outcome", { version: 1, outcome: { ...outcome, status: "complete" } });
    persist();
  };
  return { root, reviews, getReview, settings, foreground, reads, control, command, current, sources, candidate, forbiddenWrite,
    replaceWatchPolicy, finishOutcome };
}

test("confirmation requires current network and stored credentials before starting the provider read", async t => {
  const f = fixture(t);
  for (const revoke of [() => f.settings(deniesNetwork), () => f.settings(deniesCredentials), () => f.foreground(deniesNetwork)]) {
    revoke();
    await assert.rejects(f.control.handle(f.command), /cannot verify the current Outcome and candidate/);
    assert.equal(f.getReview().decision, "pending");
    assert.equal(f.reads(), 0);
    f.settings();
  }
  f.foreground({});
  await f.control.handle(f.command);
  assert.equal(f.getReview().decision, "confirmed");
  assert.equal(f.reads(), 1);
});

test("a later permissive watch cannot replace authority for the original review", async t => {
  const f = fixture(t, deniesNetwork);
  assert.ok(f.replaceWatchPolicy());
  await assert.rejects(f.control.handle(f.command), /cannot verify the current Outcome and candidate/);
  assert.equal(f.getReview().decision, "pending");
  assert.equal(f.reads(), 0);
});

test("a completed Outcome makes the review stale without a provider read", async t => {
  const f = fixture(t, deniesNetwork);
  f.finishOutcome();
  await f.control.handle(f.command);
  assert.equal(f.getReview().decision, "stale");
  assert.equal(f.getReview().delivery, null);
  assert.equal(f.reads(), 0);
});

test("later settings cannot grant the provider access that the watch lacked", async t => {
  for (const [label, policy] of [["network", deniesNetwork], ["stored credentials", deniesCredentials], ["legacy capture", "legacy"]] as const) {
    await t.test(label, async subtest => {
      const f = fixture(subtest, policy);
      await assert.rejects(f.control.handle(f.command), /cannot verify the current Outcome and candidate/);
      assert.equal(f.reads(), 0);
    });
  }
});

test("the fixed provider process runs under the current sandbox on macOS", { skip: process.platform !== "darwin" }, async t => {
  const f = fixture(t);
  f.settings({ enabled: true, network: true, storedCredentials: "read" });
  await f.control.handle(f.command);
  assert.equal(f.getReview().decision, "confirmed");
  assert.equal(f.reads(), 1);
  assert.equal(existsSync(f.forbiddenWrite), false);
});

test("the recipient rechecks permissions after confirmation and preserves the pending delivery on revocation", async t => {
  const f = fixture(t);
  await f.control.handle(f.command);
  const { id: reviewId, owner, delivery } = f.getReview();
  assert.ok(delivery);
  const authority = { id: randomUUID(), secret: "a".repeat(64), generation: randomUUID(), cwd: owner.workspace, sessionId: owner.sessionId, branchId: owner.branchId };
  const directory = join(f.root, "catalog-host-admission");
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, `${authority.id}.json`), JSON.stringify({ ...authority, version: 1, serverInstance: "test",
    secretHash: createHash("sha256").update(authority.secret).digest("hex"), projectTrusted: true,
    overlayDigest: "b".repeat(64), pid: process.pid, pidStartTime: currentOwnerIdentity().start }), { mode: 0o600 });
  const admission = new CatalogAdmission(f.root, "test");
  const recipient = new SupervisorRecipientRuntime(f.root, admission, () => f.reviews, f.current);
  const socket = {}, wake = () => {};
  admission.bind(authority, socket);
  await recipient.handle(socket, { action: "attach", authority, writerFence: true }, wake);
  const claim = { action: "claim", reviewId, deliveryId: delivery.deliveryId };
  for (const deny of [deniesNetwork, deniesCredentials]) {
    f.foreground(deny);
    assert.deepEqual(await recipient.handle(socket, claim, wake), { status: "unavailable" });
  }
  assert.equal(f.reads(), 1, "neither a revoked claim nor attaching starts another provider read");
  assert.equal(f.getReview().delivery?.status, "pending");
  assert.equal(f.getReview().delivery?.attempts, 0);
  f.foreground({});
  const recipientKey = createHash("sha256").update(JSON.stringify([owner.workspace, owner.sessionId])).digest("hex");
  const writer = new DatabaseSync(join(directory, `recipient-${recipientKey}.sqlite`));
  try {
    writer.exec("BEGIN IMMEDIATE");
    assert.deepEqual(await recipient.handle(socket, claim, wake), { status: "unavailable" });
    assert.equal(f.getReview().delivery?.status, "pending");
    assert.equal(f.getReview().delivery?.attempts, 0);
  } finally { writer.close(); }
  const accepted = await recipient.handle(socket, claim, wake);
  assert.equal(accepted.status, "claimed");
  assert.ok("claimId" in accepted && accepted.claimId);
  assert.equal(f.reads(), 3);
  assert.deepEqual(await recipient.handle(socket, claim, wake), { status: "unavailable" });
  assert.equal(f.getReview().delivery?.attempts, 1);
});

test("a refresh started with permission cannot authorize confirmation after an in-flight revocation", async t => {
  const f = fixture(t);
  let refreshed = false;
  const current = createDeliveryReviewVerifier(f.root, { ...f.sources, async candidate() {
    refreshed = true;
    f.settings(deniesNetwork);
    return { ...f.candidate, observedAtMs: Date.now() };
  } });
  const control = supervisorReviewControl(f.reviews, { current, event: () => undefined });
  await assert.rejects(control.handle(f.command), /cannot verify the current Outcome and candidate/);
  assert.equal(refreshed, true);
  assert.equal(f.getReview().decision, "pending");
});

test("recipient repair checks the bound grant and leaves process verification to delivery", async t => {
  const f = fixture(t);
  const review = f.getReview();
  const { workspace, sessionId, branchId } = review.owner;
  const { path, authority } = prepareCatalogHostGrant(f.root, "test", { cwd: workspace, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => sessionId, getLeafId: () => branchId ?? null } });
  const admission = new CatalogAdmission(f.root, "test");
  const runtime = new SupervisorRecipientRuntime(f.root, admission, () => f.reviews, f.current);
  const socket = {}, wake = () => {};
  admission.bind(authority, socket);
  await runtime.handle(socket, { action: "attach", authority, writerFence: true }, wake);
  const revision = () => runtime.handle(socket, { action: "revision", sessionId: "foreign" }, wake);

  const grant = JSON.parse(readFileSync(path, "utf8"));
  // Keep the bound private grant intact while simulating a stale native owner identity.
  writeFileSync(path, JSON.stringify({ ...grant, pidStartTime: "0" }));
  assert.deepEqual(await revision(), { revision: 0 });
  await assert.rejects(runtime.handle({}, { action: "revision", authority }, wake), /requires an authenticated Pi attachment/);

  await f.control.handle(f.command);
  const delivery = f.getReview().delivery!;
  assert.deepEqual(await revision(), { revision: 1 });
  for (const action of ["list", "claim", "receipt"]) {
    await assert.rejects(runtime.handle(socket, { action, reviewId: review.id, deliveryId: delivery.deliveryId }, wake),
      /catalog-host-identity-refused/);
  }
  assert.deepEqual(f.getReview().delivery, delivery);

  admission.close(socket);
  await assert.rejects(revision(), { code: "ENOENT" });
  writeFileSync(path, JSON.stringify(grant), { mode: 0o600 });
  await assert.rejects(revision(), /catalog-host-revoked/);
});
