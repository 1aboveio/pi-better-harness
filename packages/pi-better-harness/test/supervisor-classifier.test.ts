import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SupervisorClassifier } from "../extensions/supervisor/classifier.ts";
import type { SupervisorGate } from "../../operation-coordinator/src/supervisor-events.ts";

const rule: SupervisorGate = { source: "Rule", result: "review", reason: "The owner crossed its deadline." };
const evidence = { trigger: "no-progress", evidence: "No observed progress", timing: "Owner deadline reached" };
const selected = "fixture/gate";
const model = { provider: "fixture", id: "gate" };
type Registry = ExtensionContext["modelRegistry"];
const asRegistry = (registry: object) => registry as Registry;

test("the timeout aborts the Pi request, Auto falls back, Decision shares the circuit and Rule never resolves a model", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  const classifier = new SupervisorClassifier();
  let calls = 0, leases = 0, releases = 0;
  const started = Promise.withResolvers<AbortSignal>();
  const registry = asRegistry({
    findOfType: () => model,
    classify: (_model: unknown, _context: unknown, options: { signal: AbortSignal }) => {
      calls++;
      if (calls === 1) {
        started.resolve(options.signal);
        return new Promise(() => {}); // Exercise the deadline even when the provider ignores cancellation.
      }
      return { stopReason: "stop", provider: "fixture", model: "resolved-gate", answers: { gate: { type: "choice", choice: "skip" } } };
    },
  });
  const admit = async () => { leases++; return async () => { releases++; }; };
  const signal = new AbortController().signal;
  const auto = classifier.gate(registry, "Auto", selected, evidence, rule, signal, admit);
  const requestSignal = await started.promise;
  t.mock.timers.tick(2999);
  assert.equal(requestSignal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(requestSignal.aborted, true);
  assert.deepEqual(await auto, { ...rule, mode:"Auto", failure:"Classifier timed out", circuit:{state:"open", until:133_000} });
  const open = await classifier.gate(registry, "Decision", selected, evidence, rule, signal, admit);
  assert.equal(open.result, "failure");
  assert.equal(open.failure, "Classifier circuit open");
  assert.equal(open.source, selected);
  assert.equal(calls, 1);
  t.mock.timers.tick(30_000);
  const bypass = asRegistry({ get findOfType() { assert.fail("Rule must not resolve a classifier model"); } });
  assert.deepEqual(await classifier.gate(bypass, "Rule", selected, evidence, rule, signal, admit), { ...rule, mode:"Rule" });
  assert.equal(calls, 1);
  const recovered = await classifier.gate(registry, "Auto", selected, evidence, rule, signal, admit);
  assert.equal(recovered.source, "fixture/resolved-gate");
  assert.equal(recovered.result, "skip");
  assert.deepEqual(recovered.circuit, { state:"closed" });
  assert.equal(calls, 2);
  assert.equal(leases, releases);
});

test("Auto and Decision record distinct outcomes for unavailable capability, models and provider failures", async () => {
  const cases = [
    [{}, "", "Pi classifier capability unavailable"],
    [{findOfType: () => model, classify: () => assert.fail()}, "", "No classifier model configured"],
    [{findOfType: () => undefined, classify: () => assert.fail()}, selected, "Configured classifier model unavailable"],
    ...[["No credentials available", "Classifier authentication unavailable"], ["Unsupported API", "Classifier API unsupported"],
      ["HTTP 429", "Classifier rate limited"], ["HTTP 503", "Classifier service error"]].map(([errorMessage, reason]) => [
      {findOfType: () => model, classify: async () => ({stopReason:"error", errorMessage})}, selected, reason,
    ] as const),
    [{findOfType: () => model, classify: async () => ({stopReason:"stop", answers:{gate:{type:"choice", choice:"maybe"}}})}, selected, "Invalid classifier output"],
  ] as const;
  for (const [registry, modelId, reason] of cases) {
    for (const mode of ["Auto", "Decision"] as const) {
      const gate = await new SupervisorClassifier().gate(asRegistry(registry), mode, modelId, evidence, rule,
        new AbortController().signal, async () => async () => {});
      assert.equal(gate.failure, reason, mode);
      assert.equal(gate.result, mode === "Auto" ? "review" : "failure", reason);
      assert.equal(gate.source, mode === "Auto" ? "Rule" : modelId || "Pi classifier", reason);
    }
  }
});
