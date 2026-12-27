import { isDeepStrictEqual } from "node:util";

const levels = ["request", "context", "session"];
const overrides = {
  instruction: ["model-template", "harness", "agents-md", "system-addendum", "role", "skill-selection", "skill-content"],
  supervisor: ["profile", "classifier", "role", "triggers", "budgets", "follow-up"],
  "user-proxy": ["preferences"],
};
// Pi effort levels, including off. Availability for the pinned model belongs to the executor.
const efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function requireExperiment(condition, message) {
  if (!condition) throw Error(message);
}

export function fields(value, allowed, label) {
  requireExperiment(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)), `Invalid ${label}`);
}

export const text = value => typeof value === "string" && value.trim().length > 0;
export const count = value => Number.isSafeInteger(value) && value >= 0;
const time = value => text(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

export function assertScope(scope) {
  requireExperiment(text(scope), "Expected an authorized experiment scope");
}

export function assertSource(source, scope) {
  fields(source, ["scope", "sessionId", "branchId", "entryId", "cutoff"], "native replay source");
  requireExperiment(source.scope === scope, "Native replay source is outside the experiment scope");
  requireExperiment([source.sessionId, source.branchId, source.entryId].every(text) && time(source.cutoff),
    "Expected a native session, branch, entry and UTC cutoff");
}

export function assertEvidence(evidence, scope, cutoff) {
  requireExperiment(Array.isArray(evidence), "Expected evidence references");
  for (const item of evidence) {
    fields(item, ["kind", "id", "source"], "evidence reference");
    requireExperiment(text(item.kind) && text(item.id), "Expected an evidence kind and identity");
    assertSource(item.source, scope);
    requireExperiment(!cutoff || Date.parse(item.source.cutoff) <= Date.parse(cutoff),
      "Native reconstruction returned evidence after the historical cutoff");
  }
}

function revision(value) {
  fields(value, ["id", "revision"], "revision reference");
  requireExperiment(text(value.id) && text(value.revision), "Expected an immutable revision reference");
}

function model(value) {
  fields(value, ["provider", "id"], "model control");
  requireExperiment(text(value.provider) && text(value.id), "Expected a pinned provider and model ID");
}

function effort(value) {
  requireExperiment(efforts.includes(value), "Expected a Pi reasoning effort");
}

export function pinSpec(spec) {
  fields(spec, ["target", "level", "dataset", "rubric", "controls", "change", "samples", "budget"], "experiment specification");
  const { target, level, controls, change, samples, budget } = spec;
  requireExperiment(Object.hasOwn(overrides, target), "Expected the Instruction or Supervisor target, or the User Proxy replay target");
  requireExperiment(levels.includes(level), "Expected the Request, Context or Session level");
  fields(controls, ["piVersion", "model", "effort", "settings", "resources", "tools"], "experiment controls");
  requireExperiment(text(controls.piVersion), "Expected a pinned native Pi version");
  model(controls.model);
  effort(controls.effort);
  revision(controls.settings);
  requireExperiment(Array.isArray(controls.resources), "Expected pinned resource revisions");
  controls.resources.forEach(revision);
  fields(controls.tools, ["mode", "names"], "tool scope");
  const { mode, names } = controls.tools;
  requireExperiment(["none", "recorded", "isolated"].includes(mode) && Array.isArray(names) && names.every(text) &&
    new Set(names).size === names.length, "Expected a bounded tool scope");
  requireExperiment(level !== "request" || mode === "none", "Request experiments cannot execute tools");

  fields(change, ["kind", "baseline", "candidate", ...(change?.kind === "agents-md" ? ["scope"] : [])], "controlled override");
  requireExperiment(["model", "effort", ...overrides[target]].includes(change.kind), "Override is unsupported for the selected target");
  if (change.kind === "agents-md") requireExperiment(["global", "project", "directory"].includes(change.scope), "Expected an AGENTS.md scope");
  const validate = change.kind === "model" ? model : change.kind === "effort" ? effort : revision;
  validate(change.baseline);
  validate(change.candidate);
  requireExperiment(count(samples) && samples > 0, "Expected a positive sample count");
  fields(budget, ["wallTimeMs", "modelCallsPerArm", "toolCallsPerArm"], "experiment budget");
  requireExperiment(count(budget.wallTimeMs) && budget.wallTimeMs > 0 && budget.wallTimeMs <= 2_147_483_647 &&
    count(budget.modelCallsPerArm) && count(budget.toolCallsPerArm), "Expected bounded time, model and tool budgets");
  requireExperiment(level !== "request" || (budget.modelCallsPerArm === 1 && budget.toolCallsPerArm === 0),
    "Request experiments allow one model call and zero tool calls per arm");
  requireExperiment(mode !== "none" || budget.toolCallsPerArm === 0, "Tool calls require an executable tool scope");
  requireExperiment(target !== "user-proxy" || (level === "context" && change.kind === "preferences" && samples === 1 &&
    mode === "none" && names.length === 0 && budget.modelCallsPerArm === 1),
    "User Proxy replay requires a single Context sample, a preferences comparison, one model call per arm and no tools");
  return spec;
}

export function validateDataset(dataset, scope) {
  fields(dataset, ["name", "cases"], "dataset");
  requireExperiment(text(dataset.name) && Array.isArray(dataset.cases) && dataset.cases.length > 0, "Expected a named dataset with cases");
  const ids = new Set();
  const splits = new Map();
  for (const item of dataset.cases) {
    fields(item, ["id", "source", "taskGroup", "split"], "dataset case");
    requireExperiment(text(item.id) && !ids.has(item.id), "Expected unique dataset case IDs");
    assertSource(item.source, scope);
    requireExperiment(text(item.taskGroup) && ["train", "validation", "holdout"].includes(item.split),
      "Expected a task group and dataset split");
    requireExperiment(!splits.has(item.taskGroup) || splits.get(item.taskGroup) === item.split,
      "Related tasks must remain in the same dataset split");
    ids.add(item.id);
    splits.set(item.taskGroup, item.split);
  }
}

export function validateRubric(rubric, scope) {
  fields(rubric, ["name", "review", "expectations"], "rubric");
  fields(rubric.review, ["reviewer", "revision"], "rubric review");
  requireExperiment(text(rubric.name) && text(rubric.review.reviewer) && text(rubric.review.revision) &&
    Array.isArray(rubric.expectations) && rubric.expectations.length > 0, "Expected a reviewed rubric with expectations");
  const ids = new Set();
  for (const item of rubric.expectations) {
    fields(item, ["caseId", "criteria", "source", "evidence"], "rubric expectation");
    requireExperiment(text(item.caseId) && !ids.has(item.caseId) && item.criteria !== undefined && text(item.source),
      "Expected unique rubric cases, criteria and an expectation source");
    assertEvidence(item.evidence, scope);
    ids.add(item.caseId);
  }
}

export function verifyReconstruction(reconstruction, source) {
  fields(reconstruction, ["source", "fidelity", "input", "gaps", "evidence", "historical"], "native reconstruction");
  requireExperiment(isDeepStrictEqual(reconstruction.source, source), "Native reconstruction returned a different replay point");
  const { fidelity, input, gaps, evidence, historical } = reconstruction;
  requireExperiment(["exact", "reconstructed", "incomplete"].includes(fidelity) && Array.isArray(gaps) && gaps.every(text),
    "Expected native reconstruction fidelity and evidence gaps");
  requireExperiment(fidelity === "incomplete" ? gaps.length > 0 : input !== undefined && evidence?.length > 0,
    "Native reconstruction must supply usable input and evidence or explain what is missing");
  assertEvidence(evidence, source.scope, source.cutoff);
  if (historical !== undefined) {
    fields(historical, ["output", "evidence"], "historical original");
    requireExperiment(historical.output !== undefined && historical.evidence?.length > 0, "Expected a historical output and its evidence");
    assertEvidence(historical.evidence, source.scope);
  }
}
