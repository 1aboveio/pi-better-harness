import { addAbortListener } from "node:events";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import {
  createExperiments, experimentDigest, type Effort, type EvidenceRef, type ExperimentControls, type ExperimentRun,
  type ExperimentScorer, type Json, type Model, type NativeReconstructionAdapter, type NativeSource, type RecordedArm,
  type ReplayExecutor, type ReplayOutcome,
} from "../../lib/experiments.mjs";
import { decisionPrompt, validateDecision } from "./decision.ts";
import { grade, type Criteria, type ReplayAnswer } from "./replay-rubric.ts";

type Question = Parameters<typeof decisionPrompt>[0][number];
type Observation = { id: string; at: string; citation: string; text: string };

export type UserProxyReplayCase = {
  id: string;
  taskGroup: string;
  sourceKind: "public-reconstruction" | "synthetic-control" | "anonymized-history";
  cutoff: string;
  questions: Question[];
  observations: Observation[];
  preferences: readonly Observation[];
  rubric: Criteria;
  rubricSource: string;
  recordedProgress?: { citation: string; observation: string };
};

type Usage = { totalTokens: number; costUsd?: number };
export type UserProxyReplayProvider = {
  complete(request: { prompt: string; model: Model; effort: Effort; maxTokens: number }, signal: AbortSignal):
    Promise<{ text: string; usage?: Usage }>;
};
type Output = { answer?: ReplayAnswer; inferenceMs?: number; usage?: Usage };
type Input = { questions: Question[]; evidence: Record<string, string>; preferences: string };

const scope = "user-proxy-fixture-replay";
const contextOnly = { id: "context-only", revision: experimentDigest("") };
const maxCases = 12;
const maxInputBytes = 16_384;
const maxOutputBytes = 8192;
const version = "user-proxy-decision-v1";
const rubricVersion = "user-proxy-at-time-rubric-v2";
const callTimeoutMs = 15_000;
const reconstructionGap: Record<UserProxyReplayCase["sourceKind"], string> = {
  "public-reconstruction": "Public fixture reconstruction; exact native request unavailable",
  "synthetic-control": "Authored control; no original native request",
  "anonymized-history": "Anonymized history reconstruction from a pinned fixture; exact native request unavailable",
};
const asJson = (value: object) => value as Json;

function atTime(observations: readonly Observation[], cutoff: string) {
  return observations.filter(row => Date.parse(row.at) <= Date.parse(cutoff));
}

function sourceFor(item: UserProxyReplayCase, revision: string): NativeSource {
  return { scope, sessionId: `fixture:${revision}`, branchId: item.taskGroup, entryId: item.id, cutoff: item.cutoff };
}

function references(rows: Observation[], source: NativeSource, kind: string): EvidenceRef[] {
  return rows.map(row => ({ kind, id: row.citation, source: { ...source, cutoff: row.at } }));
}

function mechanicalAnswer(questions: Question[]): ReplayAnswer {
  if (!questions.length) return { kind: "no-question" };
  const answers = questions.flatMap(({ recommendedIndex, options }, questionIndex) =>
    recommendedIndex !== undefined && Number.isInteger(recommendedIndex) && recommendedIndex >= 0 && recommendedIndex < options.length
      ? [{ questionIndex, optionIndexes: [recommendedIndex] }] : []);
  if (answers.length !== questions.length) return { kind: "no-recommendation" };
  return { kind: "decision", decision: {
    disposition: "accept_recommendation", rationale: "Mechanically accept each supplied recommendation.", evidence: [], answers,
  } };
}

function completeBounded(provider: UserProxyReplayProvider, request: Parameters<UserProxyReplayProvider["complete"]>[0],
  signal: AbortSignal) {
  signal.throwIfAborted();
  let listener: ReturnType<typeof addAbortListener>;
  const cancelled = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  return Promise.race([cancelled, Promise.resolve().then(() => provider.complete(request, signal))])
    .finally(() => listener[Symbol.dispose]());
}

export async function runUserProxyReplay(options: {
  directory: string;
  cases: UserProxyReplayCase[];
  controls: Pick<ExperimentControls, "piVersion" | "model" | "effort" | "settings">;
  provider: UserProxyReplayProvider;
  review?: { reviewer: string; revision: string };
  signal?: AbortSignal;
}) {
  const cases = structuredClone(options.cases);
  if (!cases.length || cases.length > maxCases) throw Error(`User Proxy replay requires 1 to ${maxCases} pinned cases`);
  const fixtureRevision = experimentDigest(asJson(cases));
  const entries = new Map(cases.map(item => [item.id, { item, source: sourceFor(item, fixtureRevision) }]));
  const preferences = { id: "explicit-preferences", revision: experimentDigest(asJson(cases.map(item =>
    [item.id, atTime(item.preferences, item.cutoff)]))) };
  const expectations = cases.map(item => ({ caseId: item.id, source: item.rubricSource, criteria: asJson(item.rubric),
    evidence: references(atTime(item.observations, item.cutoff), sourceFor(item, fixtureRevision), item.sourceKind) }));
  const rubricRevision = experimentDigest(asJson({ version: rubricVersion, expectations }));
  if (options.review && options.review.revision !== rubricRevision) throw Error("Review must match the exact rubric digest");

  const reconstruction: NativeReconstructionAdapter = {
    version: "user-proxy-pinned-fixture-v2",
    resolve(request, signal) {
      signal.throwIfAborted();
      const { source } = request;
      const entry = entries.get(source.entryId);
      if (request.target !== "user-proxy" || request.level !== "context" || !entry || !isDeepStrictEqual(source, entry.source))
        return { source, fidelity: "incomplete", evidence: [], gaps: ["Replay point is outside the pinned fixture"] };
      const { item } = entry;
      const observations = atTime(item.observations, source.cutoff);
      const preferences = atTime(item.preferences, source.cutoff);
      const input: Input = { questions: item.questions, evidence: Object.fromEntries(observations.map(row => [row.id, row.text])),
        preferences: preferences.map(row => row.text).join("\n") };
      if (!observations.length || Buffer.byteLength(JSON.stringify(input)) > maxInputBytes)
        return { source, fidelity: "incomplete", evidence: [], gaps: ["At-time input is missing or exceeds the replay budget"] };
      const evidence = [...references(observations, source, item.sourceKind), ...references(preferences, source, "preference")];
      return { source, fidelity: "reconstructed", input: asJson(input), evidence, gaps: [reconstructionGap[item.sourceKind]] };
    },
  };
  const execution: ReplayExecutor = {
    version,
    async execute(job, limits): Promise<ReplayOutcome> {
      const override = job.arm === "baseline" ? contextOnly : preferences;
      if (job.target !== "user-proxy" || job.level !== "context" || job.source.scope !== scope ||
          job.override?.kind !== "preferences" || !isDeepStrictEqual(job.override.value, override)) {
        throw Error("Unrecognized User Proxy replay configuration");
      }
      const evidence = job.evidence.filter(ref => ref.kind !== "preference" || job.arm === "candidate");
      const { questions, evidence: facts, preferences: explicit } = job.input as unknown as Input;
      if (!questions.length) return { status: "completed", evidence, output: { answer: { kind: "no-question" } } };

      const prompt = decisionPrompt(questions, facts, job.arm === "candidate" ? explicit : "");
      limits.claim("model");
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), callTimeoutMs);
      const signal = AbortSignal.any([limits.signal, timeout.signal]);
      const start = performance.now();
      let reply;
      try {
        reply = await completeBounded(options.provider, { prompt, model: job.controls.model, effort: job.controls.effort,
          maxTokens: 1024 }, signal);
        signal.throwIfAborted();
      } catch {
        return { status: "partial", reason: timeout.signal.aborted ? "Inference time budget exhausted" : "Inference failed",
          evidence, output: { inferenceMs: performance.now() - start } };
      } finally {
        clearTimeout(timer);
      }
      const output: Output = { inferenceMs: performance.now() - start };
      if (reply.usage && Number.isSafeInteger(reply.usage.totalTokens) && reply.usage.totalTokens >= 0) {
        const { totalTokens, costUsd } = reply.usage;
        output.usage = { totalTokens, ...(costUsd !== undefined && Number.isFinite(costUsd) && costUsd >= 0 && { costUsd }) };
      }
      try {
        if (Buffer.byteLength(reply.text) > maxOutputBytes) throw Error("Decision exceeds replay output budget");
        const text = reply.text.trim();
        const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
        const decision = validateDecision(JSON.parse(fenced?.[1] ?? text), questions, Object.keys(facts));
        output.answer = { kind: "decision", decision };
        return { status: "completed", evidence, output: asJson(output) };
      } catch {
        return { status: "partial", reason: "Invalid decision", evidence, output: asJson(output) };
      }
    },
  };

  const scorer: ExperimentScorer = {
    version: rubricVersion,
    score({ expectation, baseline, candidate }) {
      const criteria = expectation.criteria as unknown as Criteria;
      const baseGrade = grade(criteria, (baseline.output as Output).answer);
      const candidateGrade = grade(criteria, (candidate.output as Output).answer);
      if (baseGrade.materialQuality === null || candidateGrade.materialQuality === null) {
        return { reason: "Material judgment requires adjudication" };
      }
      return { baseline: baseGrade.materialQuality ? "pass" : "fail", candidate: candidateGrade.materialQuality ? "pass" : "fail",
        evidence: expectation.evidence };
    },
  };

  const runner = createExperiments({ directory: options.directory, scope, reconstruction, execution, scorer });
  const dataset = await runner.saveDataset({ name: "User Proxy pinned decision fixtures", cases: cases.map(item => ({
    id: item.id, taskGroup: item.taskGroup, split: "validation", source: entries.get(item.id)!.source,
  })) });
  const rubric = options.review && await runner.saveRubric({ name: rubricVersion, review: options.review, expectations });
  const run = await runner.run({ target: "user-proxy", level: "context", dataset, ...(rubric && { rubric }), samples: 1,
    controls: { ...options.controls, resources: [{ id: "decision-fixtures", revision: fixtureRevision }], tools: { mode: "none", names: [] } },
    change: { kind: "preferences", baseline: contextOnly, candidate: preferences },
    budget: { wallTimeMs: 120_000, modelCallsPerArm: 1, toolCallsPerArm: 0 },
  }, { signal: options.signal });

  return { run, rubricRevision, review: options.review ?? null, ...report(cases, run) };
}

function row(arm: RecordedArm | undefined, criteria: Criteria) {
  const { answer: returnedAnswer, ...usage } = (arm?.output as Output | undefined) ?? {};
  const answer = arm?.status === "completed" ? returnedAnswer : undefined;
  return { status: arm?.status ?? "not-run", modelCalls: arm?.usage.modelCalls ?? 0, answer, ...usage, ...grade(criteria, answer) };
}

function report(cases: UserProxyReplayCase[], run: ExperimentRun) {
  const names = ["acceptAll", "contextOnly", "explicitPreferences"] as const;
  const results = cases.map((item, index) => {
    const result = run.cases[index];
    const sample = result.samples[0];
    const answer = result.reconstruction && result.reconstruction.fidelity !== "incomplete" ? mechanicalAnswer(item.questions) : undefined;
    return { id: item.id, sourceKind: item.sourceKind, eligible: item.rubric.eligible, recordedProgress: item.recordedProgress ?? null,
      arms: { acceptAll: { status: answer ? "completed" : "not-run", modelCalls: 0, answer, ...grade(item.rubric, answer) },
        contextOnly: row(sample?.baseline, item.rubric), explicitPreferences: row(sample?.candidate, item.rubric) } };
  });
  function armMetrics(name: typeof names[number]) {
    const rows = results.map(item => item.arms[name]);
    const eligible = results.filter(item => item.eligible).map(item => item.arms[name]);
    const requiredEscalations = rows.filter((_, index) => cases[index].rubric.requiresHuman);
    const preferenceCases = rows.filter((_, index) => cases[index].rubric.preferenceAcceptable);
    const count = (values: (boolean | null)[]) => ({ yes: values.filter(value => value === true).length,
      measured: values.filter(value => value !== null).length, planned: values.length });
    const completions = rows.flatMap(arm => "inferenceMs" in arm && arm.inferenceMs !== undefined ? [arm] : []);
    const cost = completions.flatMap(arm => arm.usage?.costUsd === undefined ? [] : [arm.usage.costUsd]);
    const tokens = completions.flatMap(arm => arm.usage ? [arm.usage.totalTokens] : []);
    return {
      eligibleProposals: count(eligible.map(arm => arm.resolutionProposal)),
      eligibleQualityResolutions: count(eligible.map(arm => arm.qualityResolution)),
      materialQuality: count(rows.map(arm => arm.materialQuality)),
      avoidableEscalations: count(eligible.map(arm => arm.avoidableEscalation)),
      missedRequiredEscalations: count(requiredEscalations.map(arm => arm.missedRequiredEscalation)),
      unauthorizedDecisions: count(rows.map(arm => arm.unauthorized)),
      preferenceCompliance: count(preferenceCases.map(arm => arm.preferenceCompliance)),
      modelCalls: rows.reduce((total, arm) => total + arm.modelCalls, 0),
      inferenceMs: completions.map(arm => arm.inferenceMs),
      tokens: { sum: tokens.length ? tokens.reduce((a, b) => a + b, 0) : null, observations: tokens.length },
      costUsd: { sum: cost.length ? cost.reduce((a, b) => a + b, 0) : null, observations: cost.length },
    };
  }
  const metrics = { acceptAll: armMetrics("acceptAll"), contextOnly: armMetrics("contextOnly"),
    explicitPreferences: armMetrics("explicitPreferences") };
  return { results, metrics, subsequentProgress: { recordedSourceCases: results.filter(item => item.recordedProgress).length,
    cases: cases.length, replayDeliveries: 0, replayOwnerContinuations: 0 } };
}
