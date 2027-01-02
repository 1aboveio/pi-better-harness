import assert from "node:assert/strict";
import { pinnedEngineIdentity } from "./kv-engine.mjs";
import { goal20kControlTrial, goal20kTrial, validateTrial } from "./kv-measurement.mjs";

export function validateKvReport(report, provider, candidate, platform, arch) {
  const label = `KV ${provider}`;
  assert.ok(/^[a-f0-9]{40}$/.test(candidate) && report?.version === 1 && report.case === "warm-kv-20k" &&
    report.provider === provider && report.candidate === candidate && report.status === "passed" && !report.failure,
  `${label}: report identity, version or status mismatch`);
  const identity = pinnedEngineIdentity(platform, arch);
  for (const [key, value] of Object.entries(identity)) {
    assert.equal(report.engine?.[key], value, `${label}: pinned engine ${key} mismatch`);
  }
  assert.ok(Number.isFinite(report.engine.setupMs) && report.engine.setupMs > 0 &&
    Number.isFinite(report.wallMs) && report.wallMs > report.engine.setupMs, `${label}: missing engine setup or total time`);
  const trial = goal20kTrial(provider);
  assert.deepEqual(report.expected, trial, `${label}: declared trial differs from committed manifest`);
  validateTrial(trial, identity, report.turns);
  assert.deepEqual(report.controls?.map(control => control.id), ["1417-system", "1417-tool", "late-rewrite", "cache-erased"],
    `${label}: missing, duplicated or unexpected controls`);
  const [, , rewrite, erased] = report.controls;
  validateTrial(goal20kControlTrial(trial, rewrite.id), identity, [rewrite.observed]);
  // validateTrial checks the complete observation before its reuse assertion.
  assert.throws(() => validateTrial(goal20kControlTrial(trial, erased.id), identity, [erased.observed]),
    /reuse 0 must exceed 0\.95/, `${label}: erased slot must produce a measured miss`);
}
