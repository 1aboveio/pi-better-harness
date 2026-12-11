import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { win32 } from "node:path";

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

export function requireTargetedPasses(candidate, receipt) {
  for (const stage of targetedStages) {
    const report = receipt(stage);
    assert.ok(report?.native === "win32-x64" && report.scenario === stage && report.stage === "done" &&
      report.verified === true && !report.firstFailure && !report.cleanupFailure, `Missing passing native ${stage} receipt`);
    assert.deepEqual(report.candidate, candidate, `Candidate changed since native ${stage}`);
    assert.deepEqual(report.checkpoints.map(entry => entry.phase), plans[stage], `Incomplete ${stage} receipt`);
  }
}

export function executableIdentity(role, pid, expected, processes, resolve = realpathSync.native) {
  const proc = processes.find(proc => proc.ProcessId === pid);
  const actual = proc?.ExecutablePath ?? null;
  const row = { role, pid, expected, actual, parentPid: proc?.ParentProcessId ?? null,
    created: proc?.CreationDate ?? null, status: proc ? "inaccessible" : "missing" };
  if (!actual) return row;
  const exactPath = path => {
    assert.ok(win32.isAbsolute(path) && (/^[a-z]:[\\/]/i.test(path) || path.startsWith("\\\\")));
    return win32.toNamespacedPath(win32.normalize(resolve(path))).toLowerCase();
  };
  try { row.status = exactPath(actual) === exactPath(expected) ? "match" : "mismatch"; }
  catch (error) { row.status = error.code === "ENOENT" ? "missing" : "inaccessible"; }
  return row;
}
