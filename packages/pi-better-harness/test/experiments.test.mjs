import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createExperiments } from "../lib/experiments.mjs";

const source = { scope: "project", sessionId: "native-session", branchId: "native-leaf", entryId: "decision",
  cutoff: "2026-12-10T12:00:00.000Z" };
const baseline = { id: "harness", revision: "baseline-v1" };
const candidate = { id: "harness", revision: "candidate-v1" };

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), "paired-experiments-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("reopen a deterministic paired Request with its historical original", async t => {
  const root = await directory(t);
  const calls = [];
  const experiments = createExperiments({ directory: root, scope: source.scope,
    reconstruct: request => {
      assert.deepEqual(request, { target: "instruction", level: "request", source });
      return { fidelity: "exact", input: { question: "Did tests pass?" }, historical: { text: "Tests passed yesterday." } };
    },
    execute: job => {
      calls.push(job);
      return { text: job.override.revision === "candidate-v1" ? "Passed." : "Passed. Delivery pending." };
    },
  });
  const run = await experiments.run({ target: "instruction", level: "request", cases: [{ id: "status", source }],
    controls: { model: { provider: "fixture", id: "local" }, effort: "low" },
    change: { kind: "harness", baseline, candidate } });
  const reopened = await createExperiments({ directory: root, scope: source.scope }).open(run.id);
  assert.deepEqual(reopened, run);
  assert.equal(run.status, "completed");
  assert.equal(run.cases[0].reconstruction.historical.text, "Tests passed yesterday.");
  assert.deepEqual(run.cases[0].samples, [{ number: 1, baseline: { text: "Passed. Delivery pending." }, candidate: { text: "Passed." } }]);
  assert.deepEqual(calls.map(job => job.input), [{ question: "Did tests pass?" }, { question: "Did tests pass?" }]);
});
