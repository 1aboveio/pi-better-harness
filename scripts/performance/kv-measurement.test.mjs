import assert from "node:assert/strict";
import test from "node:test";
import { validateTrial } from "./kv-measurement.mjs";

// Synthetic input for testing the validator in isolation. The measured workload
// constructs its evidence only from engine responses and never reads these rows.
const expected = { trial: "verifier-test", slot: 0, minCold: 18_500, maxCold: 21_500, turns: [
  { id: "start", eligibility: "cold" }, { id: "first-warm", eligibility: "warm" }, { id: "second-warm", eligibility: "warm" },
] };
const identity = { engine: "llama-server-cpu", engineSha256: "a".repeat(64), modelSha256: "b".repeat(64), slot: 0, seed: 42, context: 24576 };
const request = "1".repeat(64);
const rows = () => expected.turns.map(({ id, eligibility }, i) => ({ ...identity, trial: expected.trial, turn: id, eligibility,
  digests: { request }, request, truncated: false, generated: 1, total: 20_000, evaluated: 20_000,
  cache_n: i ? 19_980 : 0, prompt_n: i ? 20 : 20_000, ratio: i ? 0.999 : 0, prefillMs: 1 }));

test("the complete ordered trial passes, and a missing, duplicated or relabeled turn fails", () => {
  validateTrial(expected, identity, rows());
  assert.throws(() => validateTrial(expected, identity, rows().slice(0, 2)), /missing or extra turns/);
  const [start, warm] = rows();
  assert.throws(() => validateTrial(expected, identity, [start, warm, warm]), /second-warm: trial, turn, eligibility or slot mismatch/);
  const relabeled = rows();
  relabeled[1].eligibility = "explicit-change";
  assert.throws(() => validateTrial(expected, identity, relabeled), /first-warm: trial, turn, eligibility or slot mismatch/);
});

test("a warm turn at exactly 95% fails even though the warm average is above 95%", () => {
  const bad = rows();
  Object.assign(bad[1], { cache_n: 19_000, prompt_n: 1_000, ratio: 0.95 });
  assert.throws(() => validateTrial(expected, identity, bad), /first-warm: reuse 0.95 must exceed 0.95/);
});

for (const [name, change, error] of [
  ["scripted usage", { engine: "scripted" }, /engine identity mismatch/],
  ["wrong slot", { slot: 1 }, /trial, turn, eligibility or slot mismatch/],
  ["unrelated request", { request: "2".repeat(64) }, /engine observation belongs to a different serialized request/],
  ["partial input", { evaluated: 19_900 }, /incomplete, empty or truncated/],
  ["truncation", { truncated: true }, /incomplete, empty or truncated/],
  ["missing prefill", { prefillMs: null }, /incomplete, empty or truncated/],
  ["empty input", { total: 0, evaluated: 0, cache_n: 0, prompt_n: 0 }, /incomplete, empty or truncated/],
  ["fractional counts", { cache_n: 19_979.5, prompt_n: 20.5 }, /incomplete, empty or truncated/],
  ["incorrect ratio", { ratio: 1 }, /incorrect reported ratio/],
]) test(`rejects ${name} evidence`, () => {
  const bad = rows();
  Object.assign(bad[1], change);
  assert.throws(() => validateTrial(expected, identity, bad), error);
});
