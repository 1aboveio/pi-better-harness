import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { experimentDigest, experimentStore, snapshotExperimentData } from "./experiment-store.mjs";
import { assertEvidence, assertScope, fields, pinSpec, requireExperiment, text,
  validateDataset, validateRubric, verifyReconstruction } from "./experiment-spec.mjs";

export { experimentDigest } from "./experiment-store.mjs";

const armNames = ["baseline", "candidate"];
const errorMessage = error => error instanceof Error ? error.message : String(error);

function executionControls(spec, arm) {
  const controls = { ...spec.controls };
  const { kind, scope } = spec.change;
  const value = spec.change[arm];
  if (kind === "model" || kind === "effort") {
    controls[kind] = value;
    return { controls, ...(spec.target === "instruction" && { settingOverride: kind }) };
  }
  return { controls, override: { kind, ...(scope && { scope }), value,
    ...(spec.target === "instruction" && { pairedValue: spec.change[arm === "baseline" ? "candidate" : "baseline"] }) } };
}

function armBudget(spec, signal) {
  const usage = { modelCalls: 0, toolCalls: 0 };
  const limits = { modelCalls: spec.budget.modelCallsPerArm, toolCalls: spec.budget.toolCallsPerArm };
  let denied;
  const claim = (kind, tool) => {
    signal.throwIfAborted();
    const counter = kind === "model" ? "modelCalls" : "toolCalls";
    if (kind !== "model" && kind !== "tool") denied ??= "Unknown replay operation";
    else if (kind === "tool" && (spec.controls.tools.mode === "none" || !spec.controls.tools.names.includes(tool)))
      denied ??= "Tool is outside the replay scope";
    else if (usage[counter] >= limits[counter]) denied ??= `${kind} call budget exhausted`;
    if (denied) throw Error(denied);
    usage[counter]++;
  };
  return { usage, claim, denial: () => denied };
}

async function runArm(execution, job, spec, scope, signal, stop) {
  const budget = armBudget(spec, signal);
  let result;
  try {
    result = snapshotExperimentData(await execution.execute(job, { signal, claim: budget.claim }));
    fields(result, ["status", "output", "reason", "evidence"], "replay arm outcome");
    requireExperiment(["completed", "partial", "unscorable"].includes(result.status), "Unknown replay arm status");
    requireExperiment(result.status === "completed" ? result.output !== undefined : text(result.reason),
      "Expected replay output or a reason for its incomplete result");
    assertEvidence(result.evidence, scope);
    if (result.status === "completed" && spec.level === "request" && budget.usage.modelCalls !== 1)
      throw Error("A completed Request must record one model call");
  } catch (error) {
    result = { status: "error", reason: errorMessage(error), evidence: [] };
  }
  const stopped = stop();
  const denial = budget.denial();
  if (stopped) result = { ...result, ...stopped };
  else if (denial) result = { ...result, status: "budget", reason: denial };
  return { ...result, usage: budget.usage };
}

async function scorePair(scorer, expectation, sample, historical, scope, signal) {
  if (!expectation) return { status: "unscorable", reason: "No reviewed expectation for this case" };
  if (armNames.some(arm => sample[arm]?.status !== "completed"))
    return { status: "unscorable", reason: "Both replay arms must complete for paired scoring" };
  try {
    const { baseline, candidate } = sample;
    const score = snapshotExperimentData(await scorer.score(structuredClone({ expectation, baseline, candidate, historical }), signal));
    fields(score, ["baseline", "candidate", "evidence", "reason"], "paired score");
    if (text(score.reason)) return { status: "unscorable", reason: score.reason };
    requireExperiment(armNames.every(arm => ["pass", "fail"].includes(score[arm])), "Scorer did not return two verdicts");
    assertEvidence(score.evidence, scope);
    return { ...score, status: "scored" };
  } catch (error) {
    return { status: "unscorable", reason: errorMessage(error) };
  }
}

export function createExperiments({ directory, scope, reconstruction: native, execution, scorer }) {
  assertScope(scope);
  const store = experimentStore(directory, scope);

  async function run(spec, options = {}, previous) {
    const pinned = pinSpec(snapshotExperimentData(spec));
    requireExperiment(typeof native?.resolve === "function" && text(native.version) && typeof execution?.execute === "function" && text(execution.version),
      "Expected native reconstruction and a versioned replay executor");
    const dataset = await store.readVersion("datasets", pinned.dataset);
    const rubric = pinned.rubric === undefined ? undefined : await store.readVersion("rubrics", pinned.rubric);
    requireExperiment(!rubric || (typeof scorer?.score === "function" && text(scorer.version)), "Expected a versioned independent scorer");
    const adapters = { reconstruction: native.version, execution: execution.version, ...(rubric && { scorer: scorer.version }) };
    requireExperiment(!previous || experimentDigest(previous.adapters) === experimentDigest(adapters), "Recorded adapter versions are unavailable");
    const planned = dataset.cases.length * pinned.samples;
    requireExperiment(Number.isSafeInteger(planned), "Expected a bounded total sample count");
    const expectations = new Map(rubric?.expectations.map(item => [item.caseId, item]));
    const summary = { planned, attempted: 0, completed: 0, scored: 0, improved: 0, regressed: 0, tied: 0,
      unscorable: 0, modelCalls: 0, toolCalls: 0 };
    const header = { id: randomUUID(), version: 1, status: "running", startedAt: new Date().toISOString(),
      spec: pinned, adapters, cases: dataset.cases, ...(previous && { repeatedFrom: previous.id }) };
    const journal = await store.start(header);
    const deadline = AbortSignal.timeout(pinned.budget.wallTimeMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const stop = () => signal.aborted ? signal.reason === deadline.reason && deadline.aborted
      ? { status: "budget", reason: "Experiment time budget exhausted" }
      : { status: "cancelled", reason: errorMessage(signal.reason) } : undefined;
    let stopped;
    for (const [index, item] of dataset.cases.entries()) {
      if ((stopped = stop())) break;
      let input, reconstruction;
      try {
        const request = { target: pinned.target, level: pinned.level, source: item.source };
        const resolved = snapshotExperimentData(await native.resolve(structuredClone(request), signal));
        verifyReconstruction(resolved, item.source);
        ({ input, ...reconstruction } = resolved);
        if (reconstruction.fidelity !== "incomplete") {
          reconstruction.inputDigest = experimentDigest(input);
          const prior = previous?.cases[index].reconstruction;
          if (prior?.inputDigest && (prior.inputDigest !== reconstruction.inputDigest ||
              experimentDigest(prior.evidence) !== experimentDigest(reconstruction.evidence)))
            throw Error("Native input or evidence changed since the recorded run");
          if (prior?.inputDigest && !isDeepStrictEqual(prior.historical, reconstruction.historical))
            throw Error("Historical original or its evidence changed since the recorded run");
        }
      } catch (error) {
        reconstruction = { source: item.source, fidelity: "incomplete", gaps: [errorMessage(error)], evidence: [] };
      }
      await journal.source(index, reconstruction);
      if ((stopped = stop())) break;
      if (reconstruction.fidelity === "incomplete") {
        summary.unscorable += pinned.samples;
        continue;
      }

      for (let number = 1; number <= pinned.samples; number++) {
        if ((stopped = stop())) break;
        const sample = { number };
        summary.attempted++;
        for (const arm of armNames) {
          if ((stopped = stop())) break;
          const job = { runId: header.id, caseId: item.id, sample: number, arm, target: pinned.target, level: pinned.level,
            ...executionControls(pinned, arm), source: item.source, input, evidence: reconstruction.evidence };
          const result = await runArm(execution, structuredClone(job), pinned, scope, signal, stop);
          summary.modelCalls += result.usage.modelCalls;
          summary.toolCalls += result.usage.toolCalls;
          sample[arm] = result;
          await journal.sample(index, number, sample);
        }
        if (armNames.every(arm => sample[arm]?.status === "completed")) summary.completed++;
        if (!stop()) sample.score = await scorePair(scorer, expectations.get(item.id), sample, reconstruction.historical, scope, signal);
        stopped = stop();
        if (stopped) sample.score = { status: "unscorable", reason: stopped.reason };
        if (sample.score.status === "scored") {
          summary.scored++;
          summary[sample.score.baseline === sample.score.candidate ? "tied" : sample.score.candidate === "pass" ? "improved" : "regressed"]++;
        } else summary.unscorable++;
        await journal.sample(index, number, sample);
        if (stopped) break;
      }
      if (stopped) break;
    }
    const status = summary.completed === planned ? "completed" : summary.attempted ? "partial" : "unscorable";
    await journal.header({ ...header, finishedAt: new Date().toISOString(), summary, ...(stopped ?? { status }) });
    return store.open(header.id);
  }

  return {
    open: id => store.open(id),
    list: () => store.list(),
    run: (spec, options) => run(spec, options),
    async repeat(id, options) {
      const previous = await store.open(id);
      return run(previous.spec, options, previous);
    },
    async saveDataset(dataset) {
      const value = snapshotExperimentData(dataset);
      validateDataset(value, scope);
      return store.saveVersion("datasets", value);
    },
    async saveRubric(rubric) {
      const value = snapshotExperimentData(rubric);
      validateRubric(value, scope);
      return store.saveVersion("rubrics", value);
    },
    readDataset: version => store.readVersion("datasets", version),
    readRubric: version => store.readVersion("rubrics", version),
  };
}
