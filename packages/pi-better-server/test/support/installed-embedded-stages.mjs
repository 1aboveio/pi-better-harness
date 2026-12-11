import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join, win32 } from "node:path";

export const targetedStages = ["worker-readiness", "active-update", "ownership", "cancellation", "result-delivery"];
const update = ["worker-ready", "b-ready", "live-owner"];
const ownership = [...update, "ownership-checked"];
const plans = {
  "worker-readiness": ["worker-ready"],
  "active-update": update,
  ownership,
  cancellation: [...ownership, "cancelled"],
  "result-delivery": [...ownership, "result-delivered"],
  full: [...ownership, "result-delivered", "cancelled", "full-checks"],
};

export function fixtureStage(name) {
  assert.ok(Object.hasOwn(plans, name), `Unknown Embedded stage ${name}. Expected ${[...targetedStages, "full"].join(", ")}`);
  return name;
}

export function embeddedInvocation({ scenario, nextPacks, evidence, approval, approvalSha256 } = {}) {
  if (scenario === undefined) {
    assert.ok([nextPacks, evidence, approval, approvalSha256].every(value => value === undefined), "Embedded inputs require an explicit stage");
    return { stage: "full", hosted: true, driverMs: 240_000, launcherMs: 360_000 };
  }
  const stage = fixtureStage(scenario);
  assert.ok(nextPacks?.length && evidence, "Explicit Embedded stages require exact B packs and a local evidence directory");
  if (stage === "full") {
    assert.ok(approval && /^[a-f0-9]{64}$/.test(approvalSha256 ?? ""), "Full requires the controller-approved manifest and its SHA-256");
  } else assert.ok(approval === undefined && approvalSha256 === undefined, "Admission evidence applies only to full");
  return { stage, hosted: false, driverMs: fixtureDeadlineMs(stage) + 90_000, launcherMs: fixtureDeadlineMs(stage) + 270_000 };
}

// These are fixture watchdogs. Startup latencies are separate evidence.
export const foregroundReadyMs = 180_000;
export const fixtureDeadlineMs = stage => ({ "worker-readiness": 240_000, "active-update": 535_000,
  ownership: 600_000, cancellation: 660_000, "result-delivery": 660_000, full: 1_080_000 })[fixtureStage(stage)];

export function stageRun(name, now = () => performance.now()) {
  const plan = plans[fixtureStage(name)];
  const start = now(), deadline = start + fixtureDeadlineMs(name);
  const checkpoints = [];
  const remaining = (limit = Infinity) => {
    const ms = Math.min(limit, deadline - now());
    assert.ok(ms > 0, `Embedded ${name} watchdog expired`);
    return ms;
  };
  return {
    checkpoints,
    remaining,
    needs: phase => plan.includes(phase),
    mark(phase) {
      remaining();
      assert.equal(phase, plan[checkpoints.length], `Embedded ${name} prerequisite missing for ${phase}`);
      checkpoints.push({ phase, elapsedMs: Math.round(now() - start) });
    },
    assertLiveOwner(gate) {
      remaining();
      assert.ok(checkpoints.some(entry => entry.phase === "ownership-checked"), "Release requires verified B readiness and a live owner");
      assert.equal(gate?.state, "waiting", "The admitted worker must still be held");
    },
    finish() {
      remaining();
      assert.deepEqual(checkpoints.map(entry => entry.phase), plan);
    },
  };
}

const sha256 = /^[a-f0-9]{64}$/;
const revision = /^[a-f0-9]{40}$/;
const attemptId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const receiptDigests = ["archiveSha256", "sourceSha256", "bindingSha256", "evidenceSha256"];
const cleanupFields = ["ordinaryProfileRemoved", "ordinaryAccountRemoved", "jobsAndProcessesGone", "schedulerTasksAbsent",
  "holdsClosed", "generationLeasesClosed", "databaseAndSidecarsRemoved", "attemptSecretsRemoved", "transportQuiescent"];

function pinnedJson(path, digest) {
  assert.match(digest, sha256, "Expected a reviewed SHA-256");
  assert.ok(lstatSync(path).isFile(), "Expected a regular admission file");
  const fd = openSync(path, "r");
  try {
    assert.ok(fstatSync(fd).isFile(), "Expected a regular admission file");
    const buffer = Buffer.alloc(65_537);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (!count) break;
      bytes += count;
    }
    assert.ok(bytes > 0 && bytes < buffer.length, "Invalid admission file size");
    const body = buffer.subarray(0, bytes);
    assert.equal(createHash("sha256").update(body).digest("hex"), digest, "Admission file checksum mismatch");
    return JSON.parse(body.toString("utf8"));
  } finally { closeSync(fd); }
}

export function requireTargetedPasses(candidate, approvalPath, digest) {
  // The controller supplies the approved digest independently after checking the original evidence exports.
  const approval = pinnedJson(approvalPath, digest);
  assert.equal(approval.schema, 1);
  assert.equal(approval.scenario, "full");
  assert.match(approval.fixture, revision);
  assert.match(approval.candidate, revision);
  assert.deepEqual(approval.inputs, candidate, "Candidate or fixture bytes changed since approval");
  assert.ok(Array.isArray(approval.entries) && approval.entries.length === targetedStages.length, "Expected five approved stages");
  const attempts = new Set();
  for (const stage of targetedStages) {
    const entries = approval.entries.filter(entry => entry.stage === stage);
    assert.equal(entries.length, 1, `Expected one approved ${stage} receipt`);
    const [entry] = entries;
    assert.match(entry.attempt, attemptId);
    assert.ok(!attempts.has(entry.attempt), "A controller attempt can qualify only one stage");
    attempts.add(entry.attempt);
    const receipt = pinnedJson(join(dirname(approvalPath), `${entry.attempt}.terminal.json`), entry.terminalSha256);
    assert.equal(receipt.attempt, entry.attempt, "Controller attempt mismatch");
    assert.equal(receipt.stage, stage, "Controller stage mismatch");
    assert.equal(receipt.fixture, approval.fixture, "Controller fixture revision mismatch");
    assert.equal(receipt.candidate, approval.candidate, "Controller candidate revision mismatch");
    for (const key of receiptDigests) {
      assert.match(entry[key], sha256);
      assert.equal(receipt[key], entry[key], `Controller ${key} mismatch for ${stage}`);
    }
    assert.match(receipt.session, attemptId);
    assert.match(receipt.instance, /^ins-[a-z0-9]{4,30}$/);
    assert.equal(receipt.evidenceName, `dev-${receipt.session}-${receipt.attempt}.tar.gz`);
    assert.ok(Number.isSafeInteger(receipt.startedAt) && receipt.startedAt > 0 && Number.isSafeInteger(receipt.endedAt) &&
      receipt.endedAt >= receipt.startedAt, `Invalid controller times for ${stage}`);
    assert.ok(receipt.status === "exited" && receipt.exitCode === 0 && receipt.reusable === true &&
      receipt.ordinaryBatchVerified === true && receipt.protectedCaptureVerified === true &&
      /^S-1-5-21-(?:[0-9]+-){3}[0-9]+$/.test(receipt.ordinarySid) && !receipt.firstError && !receipt.firstFailure && !receipt.cleanupFailure &&
      cleanupFields.every(key => receipt.cleanup?.[key] === true), `Controller did not verify a clean ${stage} pass`);
  }
  return digest;
}

export function executableIdentity(role, pid, expected, processes, resolve = realpathSync.native) {
  const proc = Number.isSafeInteger(pid) && pid > 0 ? processes?.find(proc => proc.ProcessId === pid) : undefined;
  const actual = proc?.ExecutablePath ?? null;
  const row = { role, pid: pid ?? null, expected, actual, parentPid: proc?.ParentProcessId ?? null,
    created: proc?.CreationDate ?? null, status: proc || !processes || !pid ? "inaccessible" : "missing" };
  if (!actual) return row;
  const exactPath = path => {
    assert.ok(win32.isAbsolute(path) && (/^[a-z]:[\\/]/i.test(path) || path.startsWith("\\\\")));
    return win32.toNamespacedPath(win32.normalize(resolve(path))).toLowerCase();
  };
  try { row.status = exactPath(actual) === exactPath(expected) ? "match" : "mismatch"; }
  catch (error) { row.status = error.code === "ENOENT" ? "missing" : "inaccessible"; }
  return row;
}
