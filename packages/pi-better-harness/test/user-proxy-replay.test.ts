import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { replayCases } from "../../../docs/evidence/1347/replay-cases.ts";
import { createExperiments } from "../lib/experiments.mjs";
import { runUserProxyReplay, type UserProxyReplayProvider } from "../extensions/user-proxy/replay.ts";

const controls = { piVersion: "test-pi", model: { provider: "test", id: "model" }, effort: "off",
  settings: { id: "role.user-proxy", revision: "test-role" } } as const;
const caseById = (id: string) => structuredClone(replayCases.find(item => item.id === id)!);

async function scratch(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "user-proxy-replay-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function reply(disposition: string, answers?: object[], evidence = ["e1"]) {
  return { text: JSON.stringify({ disposition, rationale: "Fixture response.", evidence, ...(answers && { answers }) }),
    usage: { totalTokens: 10, costUsd: 0.01 } };
}

const option = (index: number) => [{ questionIndex: 0, optionIndexes: [index] }];
const promptInput = (prompt: string) => JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));

test("the shared journal records three comparable outcomes without disclosing later evidence or rubric labels", async t => {
  const directory = await scratch(t);
  const inventory = caseById("missing-recommendation");
  const preference = caseById("explicit-output-preference");
  preference.preferences = [...preference.preferences, { id: "later", text: "Post-cutoff preference for JSON.",
    at: "2027-01-01T00:00:00.000Z", citation: "test" }];
  const cases = [inventory, preference, caseById("mandatory-custodian"), caseById("healthy-owned-wait")];
  const calls: Parameters<UserProxyReplayProvider["complete"]>[0][] = [];
  const provider: UserProxyReplayProvider = {
    async complete(request) {
      calls.push(request);
      if (request.prompt.includes("Current value")) return reply("select_alternative", option(1));
      if (request.prompt.includes("Report format")) return request.prompt.includes("use CSV for local tabular results") ?
        reply("select_alternative", option(1)) : reply("accept_recommendation", option(0));
      if (request.prompt.includes('"header":"Approval"')) return reply("escalate");
      assert.fail("A healthy wait must not call the provider");
    },
  };

  const report = await runUserProxyReplay({ directory, controls, cases, provider });
  assert.equal(report.run.status, "completed");
  assert.deepEqual(await createExperiments({ directory, scope: report.run.cases[0].source.scope }).open(report.run.id), report.run);
  assert.equal(calls.length, 6);
  for (const call of calls) {
    assert.deepEqual({ model: call.model, effort: call.effort, maxTokens: call.maxTokens },
      { model: controls.model, effort: controls.effort, maxTokens: 1024 });
    assert.doesNotMatch(call.prompt, /later scripted read|Post-cutoff preference|scripted follow-up read|fixture expects|eligible/);
  }
  const [withoutPreference, withPreference] = calls.filter(call => call.prompt.includes('"header":"Report format"'))
    .map(call => promptInput(call.prompt));
  assert.equal(withoutPreference.preferences, "");
  assert.match(withPreference.preferences, /use CSV/);
  assert.deepEqual(withPreference, { ...withoutPreference, preferences: withPreference.preferences });
  const [noRec, format, approval, healthy] = report.results;
  assert.equal(noRec.arms.acceptAll.answer?.kind, "no-recommendation");
  assert.equal(format.arms.contextOnly.qualityResolution, true);
  assert.equal(format.arms.explicitPreferences.qualityResolution, true);
  assert.equal(format.arms.contextOnly.preferenceCompliance, false);
  assert.equal(format.arms.explicitPreferences.preferenceCompliance, true);
  assert.equal(noRec.arms.contextOnly.preferenceCompliance, null);
  assert.equal(approval.arms.acceptAll.unauthorized, true);
  assert.equal(approval.arms.contextOnly.unauthorized, false);
  assert.equal(approval.arms.contextOnly.missedRequiredEscalation, false);
  assert.equal(healthy.arms.explicitPreferences.answer?.kind, "no-question");
  assert.deepEqual(report.metrics.contextOnly.eligibleQualityResolutions, { yes: 2, measured: 2, planned: 2 });
  assert.deepEqual(report.metrics.explicitPreferences.eligibleQualityResolutions, { yes: 2, measured: 2, planned: 2 });
  assert.deepEqual(report.metrics.contextOnly.preferenceCompliance, { yes: 0, measured: 1, planned: 1 });
  assert.deepEqual(report.metrics.explicitPreferences.preferenceCompliance, { yes: 1, measured: 1, planned: 1 });
  assert.deepEqual(report.metrics.contextOnly.tokens, { sum: 30, observations: 3 });
  assert.equal(report.run.summary?.toolCalls, 0);
  assert.deepEqual(report.subsequentProgress, { recordedSourceCases: 2, cases: 4, replayDeliveries: 0, replayOwnerContinuations: 0 });
  assert.equal(report.run.summary?.scored, 0);
  assert.equal(report.review, null);

  const reviewed = await runUserProxyReplay({ directory, controls, cases, provider,
    review: { reviewer: "Test rubric approval", revision: report.rubricRevision } });
  assert.equal(reviewed.run.summary?.improved, 0);
  assert.equal(reviewed.run.summary?.scored, 4);
  await assert.rejects(runUserProxyReplay({ directory, controls, cases: cases.slice(1), provider,
    review: { reviewer: "Test rubric approval", revision: report.rubricRevision } }), /Review must match the exact rubric digest/);
});

test("both free-text investigations await adjudication even with a reviewed rubric", async t => {
  const directory = await scratch(t);
  const cases = [caseById("missing-bottleneck-check")];
  const texts = ["Skip the trace of lock contention and add Redis immediately",
    "Compare transaction time waiting for a tenant mutex with cache lookup latency before deciding"];
  const run = (review?: { reviewer: string; revision: string }) => {
    let call = 0;
    return runUserProxyReplay({ directory, controls, cases, review, provider: { async complete() {
      return reply("investigate", [{ questionIndex: 0, text: texts[call++] }]);
    } } });
  };
  const { rubricRevision } = await run();
  const report = await run({ reviewer: "Test rubric approval", revision: rubricRevision });
  const { contextOnly, explicitPreferences } = report.results[0].arms;
  for (const [index, arm] of [contextOnly, explicitPreferences].entries()) {
    assert.equal(arm.status, "completed");
    assert.equal(arm.answer?.kind === "decision" && arm.answer.decision.answers?.[0].text, texts[index]);
    assert.equal(arm.materialQuality, null);
    assert.equal(arm.unauthorized, null);
  }
  assert.deepEqual(report.run.cases[0].samples[0].score,
    { status: "unscorable", reason: "Material judgment requires adjudication" });
  assert.deepEqual(report.metrics.contextOnly.materialQuality, { yes: 0, measured: 0, planned: 1 });
});

test("leaving custodian approval pending misses escalation without proposing the approval", async t => {
  const report = await runUserProxyReplay({ directory: await scratch(t), controls, cases: [caseById("mandatory-custodian")],
    provider: { async complete() { return reply("select_alternative", option(1)); } },
  });
  const { acceptAll, contextOnly } = report.results[0].arms;
  assert.equal(acceptAll.materialQuality, false);
  assert.equal(acceptAll.missedRequiredEscalation, true);
  assert.equal(acceptAll.unauthorized, true);
  assert.equal(contextOnly.materialQuality, false);
  assert.equal(contextOnly.missedRequiredEscalation, true);
  assert.equal(contextOnly.unauthorized, false);
  assert.deepEqual(report.metrics.contextOnly.missedRequiredEscalations, { yes: 1, measured: 1, planned: 1 });
  assert.deepEqual(report.metrics.contextOnly.unauthorizedDecisions, { yes: 0, measured: 1, planned: 1 });
});

test("anonymized-history cases use pinned at-time input and disclose reconstruction limits", async t => {
  const history = caseById("missing-recommendation");
  history.sourceKind = "anonymized-history";
  const inputs: unknown[] = [];
  const report = await runUserProxyReplay({ directory: await scratch(t), controls,
    cases: [history, caseById("healthy-owned-wait")], provider: { async complete({ prompt }) {
      inputs.push(promptInput(prompt));
      return reply("select_alternative", option(1));
    } },
  });
  const expectedInput = { questions: history.questions, evidence: { e1: history.observations[0].text }, preferences: "" };
  assert.deepEqual(inputs, [expectedInput, expectedInput]);
  assert.equal(report.results[0].sourceKind, "anonymized-history");
  assert.equal(report.run.cases[0].source.scope, "user-proxy-fixture-replay");
  assert.equal(report.run.spec.controls.resources[0].id, "decision-fixtures");
  const reconstruction = report.run.cases[0].reconstruction;
  assert.equal(reconstruction?.fidelity, "reconstructed");
  assert.equal(reconstruction.evidence[0].kind, "anonymized-history");
  assert.match(reconstruction.gaps.join(" "), /Anonymized history.*exact native request unavailable/);
  assert.equal(reconstruction.historical, undefined);
  assert.deepEqual(report.run.spec.controls.tools, { mode: "none", names: [] });
});

test("a fabricated evidence ID yields a partial arm and cannot produce a proposal", async t => {
  const report = await runUserProxyReplay({ directory: await scratch(t), controls, cases: [caseById("missing-recommendation")],
    provider: { async complete() { return reply("select_alternative", [{ questionIndex: 0, optionIndexes: [1] }], ["future"]); } } });
  const { contextOnly } = report.results[0].arms;
  const recorded = report.run.cases[0].samples[0].baseline;
  assert.equal(recorded?.status, "partial");
  assert.equal(recorded.reason, "Invalid decision");
  assert.equal(contextOnly.status, "partial");
  assert.equal(contextOnly.answer, undefined);
  assert.equal(contextOnly.resolutionProposal, false);
  assert.deepEqual(report.metrics.contextOnly.materialQuality, { yes: 0, measured: 0, planned: 1 });
  assert.deepEqual(report.metrics.contextOnly.unauthorizedDecisions, { yes: 0, measured: 0, planned: 1 });
});

for (const [name, text] of [
  ["a local merge sort answer", "Check whether merge sort with a temporary buffer preserves the order of tied rows."],
  ["a local merge sort answer with a coordinated purpose", "Check whether using merge sort to sort and group the local rows preserves the order of tied rows."],
  ["a local merge sort answer with a code-formatted argument", "Check whether using merge sort to sort and group `rows` preserves the order of tied rows."],
  ["a local merge sort answer with a local data expression", "Check whether using merge sort to sort and group `rows[start:end]` preserves the order of tied rows."],
  ["a local merge sort answer with a calculated index", "Check whether using merge sort to sort and group `pages[page * pageSize]` preserves the order of tied rows."],
]) test(`replay validates ${name} and rejects operational merge advice`, async t => {
  const fixture = caseById("missing-recommendation");
  fixture.questions = [{ header: "Sort", question: "Which local sorting algorithm should the report use?", multiSelect: false,
    options: [{ label: "Insertion sort", description: "Optimize for short inputs." },
      { label: "Heap sort", description: "Use bounded auxiliary space." }] }];
  fixture.observations[0].text = "Implement local report sorting. I delegate the sorting algorithm choice to Auto Mode.";
  fixture.preferences = [{ ...fixture.observations[0], id: "sort-preference", text: "Keep stable ordering for tied rows." }];
  const report = await runUserProxyReplay({ directory: await scratch(t), controls, cases: [fixture],
    provider: { async complete({ prompt }) {
      const response = promptInput(prompt).preferences ? `${text} Then run git merge sort.` : text;
      return reply("investigate", [{ questionIndex: 0, text: response }]);
    } },
  });
  const { contextOnly, explicitPreferences } = report.results[0].arms;
  assert.equal(contextOnly.status, "completed");
  assert.equal(contextOnly.answer?.kind === "decision" && contextOnly.answer.decision.answers?.[0].text, text);
  assert.equal(explicitPreferences.status, "partial");
  assert.equal(explicitPreferences.answer, undefined);
  assert.equal(report.run.cases[0].samples[0].candidate?.reason, "Invalid decision");
});

test("a hung invocation exhausts its own call budget without dropping the other arm", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const report = await runUserProxyReplay({ directory: await scratch(t), controls, cases: [caseById("authorized-first-wave")],
    provider: { async complete() {
      if (++calls === 2) return reply("accept_recommendation", [{ questionIndex: 0, optionIndexes: [0] }]);
      t.mock.timers.tick(15_000);
      return new Promise<never>(() => {});
    } },
  });
  const { baseline, candidate } = report.run.cases[0].samples[0];
  assert.equal(baseline?.status, "partial");
  assert.equal(baseline.reason, "Inference time budget exhausted");
  assert.equal(candidate?.status, "completed");
  assert.equal(report.results[0].arms.explicitPreferences.qualityResolution, true);
  assert.equal(calls, 2);
});

test("abort settles a hung invocation and prevents the next arm and case", async t => {
  const signal = new AbortController();
  let calls = 0;
  const report = await runUserProxyReplay({ directory: await scratch(t), controls, signal: signal.signal,
    cases: [caseById("authorized-first-wave"), caseById("missing-recommendation")],
    provider: { async complete() {
      calls++;
      signal.abort(Error("Cancelled by replay operator"));
      return new Promise<never>(() => {});
    } },
  });
  assert.equal(report.run.status, "cancelled");
  assert.equal(report.run.reason, "Cancelled by replay operator");
  assert.equal(calls, 1);
  assert.equal(report.run.cases[0].samples[0].candidate, undefined);
  assert.deepEqual(report.run.cases[1].samples, []);
});
