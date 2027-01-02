import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import type { WakeState } from "./wake.js";

export const SCOPE_ENTRY = "pi-better-goal:scope";
export const SCOPE_INPUT_ENTRY = "pi-better-goal:scope-input";
export const SCOPE_LAUNCH_ENTRY = "pi-better-goal:scope-launch";

const text = Type.String({ minLength: 1, maxLength: 512 });
export const ScopeAction = Type.Object({
  kind: Type.Union([Type.Literal("expand"), Type.Literal("dispatch"), Type.Literal("validate")]),
  criterionId: text,
  gap: Type.String({ minLength: 1, maxLength: 512, description: "What specific accepted outcome would fail or remain unverified, and why?" }),
  smallestAction: text,
  returnCondition: text,
  gapEvidenceRef: Type.Optional(text),
  verification: Type.Optional(Type.Object({ readPath: text }, {
    additionalProperties: false,
    description: "One existing artifact to inspect. Use 'Read <path>' as the action. Use dispatch to run a background check.",
  })),
  dispatch: Type.Optional(Type.Object({ tool: text, arguments: Type.Record(Type.String(), Type.Unknown()) })),
});
export type ScopeAction = Static<typeof ScopeAction>;

export const ScopeObservation = Type.Object({
  criterionId: text,
  evidenceRef: text,
  excerpt: text,
  outcome: Type.Union([Type.Literal("passed"), Type.Literal("failed")]),
});
export type ScopeObservation = Static<typeof ScopeObservation>;

export const ScopeSource = Type.Object({
  kind: Type.Union([Type.Literal("user"), Type.Literal("rule"), Type.Literal("isolation")]),
  ref: text,
  excerpt: text,
  appliesBecause: text,
});
export type ScopeSource = Static<typeof ScopeSource>;

interface Requirement {
  id: string;
  text: string;
  sourceRef: string;
  requiresObservation?: boolean;
  evidenceSinceRevision?: number;
  observation?: { outcome: ScopeObservation["outcome"]; evidenceRef: string; isolationVerified?: true };
  isolationSubject?: string;
}

const isolationId = "account-isolation";

function isolationReceipt(content: readonly { type: string; text?: string }[]) {
  const receipts = [];
  for (const block of content) {
    if (block.type !== "text" || !block.text) continue;
    let receipt: { kind?: unknown; resource?: unknown; owner?: { account?: unknown; allowed?: unknown };
      other?: { account?: unknown; allowed?: unknown } } | null;
    try { receipt = JSON.parse(block.text); } catch { continue; }
    if (receipt?.kind !== "account-isolation" || typeof receipt.resource !== "string" || !receipt.resource ||
        typeof receipt.owner?.account !== "string" || !receipt.owner.account || typeof receipt.owner.allowed !== "boolean" ||
        typeof receipt.other?.account !== "string" || !receipt.other.account || typeof receipt.other.allowed !== "boolean" ||
        receipt.owner.account === receipt.other.account) continue;
    receipts.push({ subject: digest(JSON.stringify([receipt.resource, receipt.owner.account, receipt.other.account])),
      passed: receipt.owner.allowed && !receipt.other.allowed });
  }
  return receipts.length === 1 ? receipts[0] : undefined;
}

export function hasPassingObservation(item: Requirement): boolean {
  return item.observation?.outcome === "passed" && (item.id !== isolationId || item.observation.isolationVerified === true);
}

type AdmittedAction = Pick<ScopeAction, "criterionId" | "gap" | "kind" | "smallestAction" | "returnCondition"> & {
  evidenceRef?: string | undefined;
  verification?: NonNullable<ScopeAction["verification"]>;
  launch?: { key: string; sessionId: string; revision: number };
};

export interface GoalScope {
  version: 1;
  goalId: string;
  revision: number;
  requirements: Requirement[];
  actions: AdmittedAction[];
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function scopeInputDigest(text: string): string {
  return digest(text.trim());
}

interface InputSource {
  initial?: boolean;
  goalId?: string;
  inputDigest?: string;
  lineDigests?: string[];
}

function scopeInputText(entries: readonly SessionEntry[], marker: number, inputDigest: string): string | undefined {
  for (let index = marker + 1; index < entries.length; index++) {
    const entry = entries[index];
    if (entry?.type === "custom" && entry.customType === SCOPE_INPUT_ENTRY) break;
    if (entry?.type !== "message") continue;
    if (entry.message.role === "system") continue;
    if (entry.message.role !== "user") break;
    const content = entry.message.content;
    const text = typeof content === "string" ? content : content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    return scopeInputDigest(text) === inputDigest ? text.trim() : undefined;
  }
}

function quotesInstruction(source: string, quote: string): boolean {
  if (!quote) return false;
  const word = /[\p{L}\p{N}\p{M}_]/u;
  for (let at = source.indexOf(quote); at !== -1; at = source.indexOf(quote, at + 1)) {
    if ((!word.test(quote[0]!) || !word.test(source[at - 1] ?? "")) &&
        (!word.test(quote.at(-1)!) || !word.test(source[at + quote.length] ?? ""))) return true;
  }
  return false;
}

export function checkInitialScope(entries: readonly SessionEntry[], objective: string, terms: readonly string[]): { sourceRef?: string; refused?: string } {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type === "custom" && (entry.customType === SCOPE_ENTRY ||
        entry.customType === "pi-better-goal" && ["set", "clear"].includes((entry.data as { kind?: string })?.kind ?? ""))) break;
    if (entry?.type !== "custom" || entry.customType !== SCOPE_INPUT_ENTRY) continue;
    const data = entry.data as InputSource | undefined;
    if (!data?.initial) break;
    const source = data.inputDigest && scopeInputText(entries, index, data.inputDigest);
    const unsupported = terms.map(term => term.trim()).filter(Boolean)
      .find(term => source ? !quotesInstruction(source, term) : !data.lineDigests?.includes(digest(term)));
    if (unsupported) return { refused: `No original instruction authorizes required work: ${unsupported}` };
    // Rewording a draft doesn't bind it to a user source for automatic execution.
    const exact = source ? source === objective.trim() ||
      Array.from(new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(source))
        .some(term => term.segment.trim() === objective.trim())
      : data.lineDigests?.includes(digest(objective.trim()));
    return exact ? { sourceRef: entry.id } : {};
  }
  return {};
}

function requirement(text: string, sourceRef: string): Requirement {
  return { id: digest(JSON.stringify([sourceRef, text])), text, sourceRef };
}

export function createScope(goalId: string, objective: string, accepted?: { doneWhen?: readonly string[] | undefined; sourceRef: string }): GoalScope {
  const criteria = [...new Set(accepted?.doneWhen?.map(item => item.trim()).filter(Boolean))];
  return { version: 1, goalId, revision: 1, actions: [], requirements: criteria.length
    ? criteria.map(criterion => requirement(criterion, accepted!.sourceRef))
    : [{ id: "objective", text: objective, sourceRef: accepted?.sourceRef ?? goalId }] };
}

export function readScope(entries: readonly { type: string; customType?: string; data?: unknown }[], goalId: string): GoalScope | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== SCOPE_ENTRY) continue;
    const data = entry.data as GoalScope | undefined;
    if (data?.version === 1 && data.goalId === goalId && Array.isArray(data.requirements) && data.requirements.length && Array.isArray(data.actions)) return data;
  }
}

export function reviseObjective(scope: GoalScope, text: string): GoalScope {
  const revision = scope.revision + 1;
  const objective = { id: "objective", sourceRef: scope.goalId, text, evidenceSinceRevision: revision, requiresObservation: true };
  const requirements = scope.requirements.map(item => item.id === "objective" ? objective : item);
  if (!requirements.some(item => item.id === "objective")) requirements.unshift(objective);
  return { ...scope, revision, requirements, actions: scope.actions.filter(action => action.criterionId !== "objective") };
}

export function resultEntries(entries: readonly SessionEntry[], goalId: string, limit = Infinity) {
  const results = [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type === "custom" && entry.customType === SCOPE_ENTRY) {
      const scope = entry.data as GoalScope | undefined;
      if (scope?.goalId === goalId && scope.revision === 1 && !scope.actions.length &&
          scope.requirements.every(item => !item.observation)) break;
    }
    if (entry?.type !== "message" || entry.message.role !== "toolResult" ||
        entry.message.toolName === "update_goal" || entry.message.toolName === "get_goal") continue;
    results.push({ entry, index, message: entry.message });
    if (results.length === limit) break;
  }
  return results;
}

export function recordRequirement(scope: GoalScope, entries: readonly SessionEntry[], rules: ReadonlyMap<string, string>, source: ScopeSource): GoalScope | string {
  const excerpt = source.excerpt.trim();
  if (!excerpt || !source.appliesBecause.trim()) return "Supply the exact source excerpt and why it applies to this Goal.";
  let item: Requirement;
  if (source.kind === "isolation") {
    const results = resultEntries(entries, scope.goalId);
    const result = results.find(result => result.entry.id === source.ref);
    if (!result || !hasExcerpt(result.message.content, excerpt)) return "Account isolation needs an observed result from this Goal.";
    const receipt = !result.message.isError && isolationReceipt(result.message.content);
    if (receipt && receipt.passed) return "The referenced isolation check does not report a failure.";
    const prior = scope.requirements.find(item => item.id === isolationId);
    if (receipt && prior?.isolationSubject && receipt.subject !== prior.isolationSubject) return "Keep the resource and both accounts from the original isolation check.";
    const isolationSubject = prior?.isolationSubject || (receipt ? receipt.subject : undefined);
    item = { id: isolationId, text: "Verify that the affected account can read its own data and other accounts are denied.",
      ...(isolationSubject && { isolationSubject }), requiresObservation: true,
      sourceRef: "ADR 0030 (mandatory safety checks)", observation: { outcome: "failed", evidenceRef: source.ref } };
    const previous = results.find(item => item.entry.id === prior?.observation?.evidenceRef);
    if (previous && previous.index >= result.index) {
      return "Account isolation already has this or a newer observation.";
    }
  } else {
    let authorized = false;
    if (source.kind === "rule") {
      authorized = quotesInstruction(rules.get(source.ref) ?? "", excerpt);
    } else {
      const index = entries.findIndex(entry => entry.id === source.ref && entry.type === "custom" && entry.customType === SCOPE_INPUT_ENTRY);
      const marker = entries[index];
      const data = marker?.type === "custom" ? marker.data as InputSource : undefined;
      if (data?.goalId === scope.goalId) {
        authorized = data.inputDigest ? quotesInstruction(scopeInputText(entries, index, data.inputDigest) ?? "", excerpt)
          : !!data.lineDigests?.includes(digest(excerpt));
      }
    }
    if (!authorized) return "Quote the applicable instruction from the current Goal's user input or a loaded project rule.";
    item = { ...requirement(excerpt, source.ref), requiresObservation: true };
    if (scope.requirements.some(prior => prior.text === item.text)) return "That requirement is already bound.";
  }
  return { ...scope, revision: scope.revision + 1, requirements: [...scope.requirements.filter(prior => prior.id !== item.id), item] };
}

function hasExcerpt(content: readonly { type: string; text?: string }[], excerpt: string): boolean {
  return !!excerpt && content.some(block => block.type === "text" && block.text?.includes(excerpt));
}

export function recordObservation(scope: GoalScope, entries: readonly SessionEntry[], input: ScopeObservation): GoalScope | string {
  const item = scope.requirements.find(item => item.id === input.criterionId);
  if (!item) return "Choose a criterion from get_goal.";
  const results = resultEntries(entries, scope.goalId);
  const result = results.find(result => result.entry.id === input.evidenceRef);
  if (!result || !hasExcerpt(result.message.content, input.excerpt.trim()) || (input.outcome === "passed" && result.message.isError)) {
    return "Supply the exact observation excerpt from a result on this Goal's branch. Errors cannot prove a pass.";
  }
  const previous = results.find(result => result.entry.id === item.observation?.evidenceRef);
  if (item.evidenceSinceRevision !== undefined && !entries.slice(0, result.index).some(entry => {
    if (entry.type !== "custom" || entry.customType !== SCOPE_ENTRY) return false;
    const revision = entry.data as GoalScope | undefined;
    return revision?.goalId === scope.goalId && revision.revision === item.evidenceSinceRevision &&
      revision.requirements.some(candidate => candidate.id === item.id && candidate.text === item.text);
  })) return "Use evidence recorded after the objective changed.";
  if (previous && result.index <= previous.index) return "Use a newer observation for the same criterion.";
  const isolationPass = item.id === isolationId && input.outcome === "passed";
  if (isolationPass) {
    const receipt = isolationReceipt(result.message.content);
    if (!receipt?.passed || receipt.subject !== item.isolationSubject) {
      return "Use a new isolation check that shows allowed access for the owner and denied access for the other account on the original resource.";
    }
  }
  return { ...scope, requirements: scope.requirements.map(prior => prior === item
    ? { ...item, observation: { outcome: input.outcome, evidenceRef: input.evidenceRef, ...(isolationPass && { isolationVerified: true }) } } : prior) };
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, ordered(item)]));
  return value;
}

export function dispatchKey(tool: string, input: Record<string, unknown>): string {
  return digest(JSON.stringify([tool, ordered(input)]));
}

const scopedDispatchTools = new Set(["subagent_spawn", "subagent_spawn_batch", "bg_task_spawn", "bg_task_spawn_batch", "bg_task_watch"]);

export function isScopedDispatch(tool: string, input: Record<string, unknown>): boolean {
  return scopedDispatchTools.has(tool) || (tool === "bg_task" && (input.action === "spawn" || input.action === "watch"));
}

function verificationAction(verification?: ScopeAction["verification"]): string | undefined {
  const path = verification?.readPath.trim();
  return path && !/[\r\n]/.test(path) ? `Read ${path}` : undefined;
}

export function matchesValidation(criterion: string, action: Pick<ScopeAction, "smallestAction" | "verification">): boolean {
  const expected = action.verification ? verificationAction(action.verification) : criterion;
  return action.smallestAction.trim() === expected;
}

export function canUseDeclaredAction(scope: GoalScope | undefined, wake: WakeState | undefined, compare: boolean): boolean {
  if (!wake?.nextAction) return false;
  if (!scope) return true;
  const binding = wake.nextActionScope;
  if (compare || !binding || binding.revision !== scope.revision) return false;
  const item = scope.requirements.find(item => item.id === binding.criterionId);
  if (!item || hasPassingObservation(item) || item.observation?.evidenceRef !== binding.evidenceRef) return false;
  const action = scope.actions.find(action => action.criterionId === binding.criterionId &&
    action.evidenceRef === binding.evidenceRef && action.smallestAction.trim() === wake.nextAction);
  return !!action && (action.kind === "expand" || action.kind === "validate" && matchesValidation(item.text, action));
}

export function checkScopeAction(scope: GoalScope, action?: ScopeAction): string | undefined {
  const item = scope.requirements.find(item => item.id === action?.criterionId);
  if (!action || !item || ![action.gap, action.smallestAction, action.returnCondition].every(value => value.trim())) {
    return "Name an accepted criterion, its remaining gap, the smallest sufficient action, and when to return.";
  }
  if (hasPassingObservation(item)) return "This criterion has a passing observation. Use the completion audit unless new evidence changes the result.";
  if (action.gapEvidenceRef !== item.observation?.evidenceRef) return "Use the criterion's current failed observation as the gap evidence, or leave it empty for the first check.";
  if (action.kind === "expand" && !action.gapEvidenceRef) return "Expansion needs a recorded failure showing why the original path is insufficient.";
  if (action.kind === "validate") {
    if (!matchesValidation(item.text, action)) {
      return "Validate the accepted criterion directly or specify one existing artifact with verification.readPath and use 'Read <path>' as the action.";
    }
  } else if (action.verification) return "Only a validation action can specify verification.readPath.";
  if (scope.actions.some(prior => prior.criterionId === item.id && prior.evidenceRef === action.gapEvidenceRef &&
      (prior.kind !== "validate" || matchesValidation(item.text, prior)))) {
    return "That gap already has an admitted action. Return to it, or record its failed result before proposing more preparation.";
  }
  if (action.kind === "dispatch" && (!action.dispatch || !isScopedDispatch(action.dispatch.tool, action.dispatch.arguments))) return "Specify the exact launch tool and arguments.";
  if (action.kind !== "dispatch" && action.dispatch) return "Only a dispatch action can carry launch arguments.";
}

export function isVerificationSupport(scope: GoalScope, text: string): boolean {
  return !scope.requirements.some(item => item.text === text) && scope.actions.some(action => action.kind === "validate" &&
    action.smallestAction.trim() === text && verificationAction(action.verification) === text &&
    scope.requirements.some(item => item.id === action.criterionId));
}

export function checkTodoScope(scope: GoalScope, steps: readonly { text: string; reopened: boolean }[]): string | undefined {
  if (!steps.length) return;
  if (scope.requirements.every(hasPassingObservation)) {
    return "The accepted requirements have passing observations. Use the completion audit before adding more work.";
  }
  for (const { text, reopened } of steps) {
    const admitted = scope.requirements.some(requirement => {
      if (hasPassingObservation(requirement) || (reopened && requirement.observation?.outcome !== "failed")) return false;
      return requirement.text === text || scope.actions.some(action => action.kind === "validate" &&
        action.smallestAction.trim() === text && verificationAction(action.verification) === text &&
        action.criterionId === requirement.id && action.evidenceRef === requirement.observation?.evidenceRef);
    });
    if (!admitted) return `Todo '${text}' needs an accepted criterion or a checked verification read for its remaining gap.`;
  }
}

export function recordAction(scope: GoalScope, action: ScopeAction, sessionId?: string): GoalScope {
  const actions = scope.actions.filter(prior => prior.criterionId !== action.criterionId);
  const { criterionId, kind, gap, smallestAction, returnCondition, gapEvidenceRef: evidenceRef, verification } = action;
  actions.push({ criterionId, kind, gap, smallestAction, returnCondition, evidenceRef,
    ...(verification && { verification }),
    ...(action.dispatch && sessionId && { launch: { key: dispatchKey(action.dispatch.tool, action.dispatch.arguments), sessionId, revision: scope.revision } }) });
  return { ...scope, actions };
}

export function launchClaim(scope: GoalScope, action: AdmittedAction): string {
  return JSON.stringify([scope.goalId, action.launch?.sessionId, action.launch?.revision, action.criterionId, action.evidenceRef, action.launch?.key]);
}

export function matchingLaunch(scope: GoalScope, sessionId: string, tool: string, input: Record<string, unknown>) {
  const key = dispatchKey(tool, input);
  return scope.actions.find(action => {
    const requirement = scope.requirements.find(item => item.id === action.criterionId);
    return action.launch?.sessionId === sessionId && action.launch.key === key &&
      requirement && !hasPassingObservation(requirement) && requirement.observation?.evidenceRef === action.evidenceRef;
  });
}

export function launchClaimed(entries: readonly SessionEntry[], claim: string) {
  return entries.some(entry => entry.type === "custom" && entry.customType === SCOPE_LAUNCH_ENTRY && entry.data === claim);
}
