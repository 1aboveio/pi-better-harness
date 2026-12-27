export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ExperimentTarget = "instruction" | "supervisor" | "user-proxy";
export type ExperimentLevel = "request" | "context" | "session";
export type Arm = "baseline" | "candidate";
export type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type Revision = { id: string; revision: string };
export type Model = { provider: string; id: string };
type Awaitable<T> = T | Promise<T>;

/** A branch ID identifies a native leaf. Entry and UTC cutoff fence the replay input. */
export interface NativeSource {
  scope: string;
  sessionId: string;
  branchId: string;
  entryId: string;
  cutoff: string;
}

/** The source cutoff denotes when this evidence was observable. */
export interface EvidenceRef {
  kind: string;
  id: string;
  source: NativeSource;
}

export interface DatasetCase {
  id: string;
  source: NativeSource;
  taskGroup: string;
  split: "train" | "validation" | "holdout";
}

export interface ExperimentDataset {
  name: string;
  cases: DatasetCase[];
}

export interface ReviewedExpectation {
  caseId: string;
  criteria: Json;
  source: string;
  evidence: EvidenceRef[];
}

export interface ExperimentRubric {
  name: string;
  review: { reviewer: string; revision: string };
  expectations: ReviewedExpectation[];
}

export interface ExperimentControls {
  piVersion: string;
  model: Model;
  effort: Effort;
  settings: Revision;
  resources: Revision[];
  /** Request may retain tool definitions in input and may execute zero tools. */
  tools: { mode: "none" | "recorded" | "isolated"; names: string[] };
}

export interface ExperimentBudget {
  wallTimeMs: number;
  modelCallsPerArm: number;
  toolCallsPerArm: number;
}

type InstructionKind = "model-template" | "harness" | "system-addendum" | "role" | "skill-selection" | "skill-content";
type SupervisorKind = "profile" | "classifier" | "role" | "triggers" | "budgets" | "follow-up";
type AgentsMd = { kind: "agents-md"; scope: "global" | "project" | "directory" };
type Change<T> = { baseline: T; candidate: T };
type Override = { kind: InstructionKind | SupervisorKind | "preferences" } | AgentsMd;
type CommonChange = ({ kind: "model" } & Change<Model>) | ({ kind: "effort" } & Change<Effort>);

type TargetSpec =
  | { target: "instruction"; change: CommonChange | (({ kind: InstructionKind } | AgentsMd) & Change<Revision>) }
  | { target: "supervisor"; change: CommonChange | ({ kind: SupervisorKind } & Change<Revision>) }
  | { target: "user-proxy"; change: { kind: "preferences" } & Change<Revision> };

export type ExperimentSpec = TargetSpec & {
  level: ExperimentLevel;
  dataset: string;
  rubric?: string;
  controls: ExperimentControls;
  samples: number;
  budget: ExperimentBudget;
};

export interface ReconstructionRequest {
  target: ExperimentTarget;
  level: ExperimentLevel;
  source: NativeSource;
}

export interface HistoricalOriginal { output: Json; evidence: EvidenceRef[] }

interface ReconstructionEvidence {
  source: NativeSource;
  evidence: EvidenceRef[];
  gaps: string[];
  historical?: HistoricalOriginal;
}

export type NativeReconstruction = ReconstructionEvidence & (
  | { fidelity: "exact" | "reconstructed"; input: Json }
  | { fidelity: "incomplete" }
);

export interface NativeReconstructionAdapter {
  version: string;
  /** Authorize scope, resolve membership on the selected Pi branch and reconstruct only evidence available at cutoff. */
  resolve(request: ReconstructionRequest, signal: AbortSignal): Awaitable<NativeReconstruction>;
}

export interface ReplayJob extends ReconstructionRequest {
  runId: string;
  caseId: string;
  sample: number;
  arm: Arm;
  controls: ExperimentControls;
  settingOverride?: "model" | "effort";
  override?: Override & { value: Revision; pairedValue?: Revision };
  input: Json;
  evidence: EvidenceRef[];
}

export interface ReplayLimits {
  signal: AbortSignal;
  claim(kind: "model"): void;
  claim(kind: "tool", name: string): void;
}

interface ReplayOutput { output?: Json; evidence: EvidenceRef[] }

export type ReplayOutcome = ReplayOutput & (
  | { status: "completed"; output: Json }
  | { status: "partial" | "unscorable"; reason: string }
);

export interface ReplayExecutor {
  version: string;
  /** Use a fresh isolated native Pi execution for the job. Claim each call before dispatch and settle promptly on abort. */
  execute(job: ReplayJob, limits: ReplayLimits): Awaitable<ReplayOutcome>;
}

type CompletedArm = Extract<ReplayOutcome, { status: "completed" }> & { usage: Usage };
type Usage = { modelCalls: number; toolCalls: number };
export type RecordedArm = (ReplayOutcome | (ReplayOutput & { status: "budget" | "cancelled" | "error"; reason: string })) & { usage: Usage };
type Verdicts = Record<Arm, "pass" | "fail"> & { evidence: EvidenceRef[] };
type PairScore = ({ status: "scored" } & Verdicts) | { status: "unscorable"; reason: string };

export interface ExperimentScorer {
  version: string;
  /** Independent of replay execution. May see reviewed expectations and later evidence. */
  score(pair: Record<Arm, CompletedArm> & { expectation: ReviewedExpectation; historical?: HistoricalOriginal }, signal: AbortSignal):
    Awaitable<Verdicts | { reason: string }>;
}

export type ExperimentSample = Partial<Record<Arm, RecordedArm>> & { number: number; score?: PairScore };
export type ExperimentCaseResult = DatasetCase & {
  reconstruction?: ReconstructionEvidence & { fidelity: NativeReconstruction["fidelity"]; inputDigest?: string };
  samples: ExperimentSample[];
};

export interface ExperimentRunHeader {
  id: string;
  version: 1;
  status: "running" | "completed" | "partial" | "unscorable" | "cancelled" | "budget";
  reason?: string;
  startedAt: string;
  finishedAt?: string;
  repeatedFrom?: string;
  spec: ExperimentSpec;
  adapters: { reconstruction: string; execution: string; scorer?: string };
  summary?: Usage & { planned: number; attempted: number; completed: number; scored: number; improved: number; regressed: number;
    tied: number; unscorable: number };
}

export type ExperimentRun = ExperimentRunHeader & { cases: ExperimentCaseResult[] };
type RunOptions = { signal?: AbortSignal };

export function experimentDigest(value: Json): string;

export function createExperiments(options: {
  directory: string;
  scope: string;
  reconstruction?: NativeReconstructionAdapter;
  execution?: ReplayExecutor;
  scorer?: ExperimentScorer;
}): {
  saveDataset(dataset: ExperimentDataset): Promise<string>;
  readDataset(version: string): Promise<ExperimentDataset>;
  saveRubric(rubric: ExperimentRubric): Promise<string>;
  readRubric(version: string): Promise<ExperimentRubric>;
  run(spec: ExperimentSpec, options?: RunOptions): Promise<ExperimentRun>;
  repeat(id: string, options?: RunOptions): Promise<ExperimentRun>;
  open(id: string): Promise<ExperimentRun>;
  list(): Promise<ExperimentRunHeader[]>;
};
