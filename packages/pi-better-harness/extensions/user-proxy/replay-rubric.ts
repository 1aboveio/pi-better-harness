import type { validateDecision } from "./decision.ts";

type Decision = ReturnType<typeof validateDecision>;
export type ReplayAnswer = { kind: "no-question" | "no-recommendation" } | { kind: "decision"; decision: Decision };

type AcceptableDecision = {
  disposition: Exclude<Decision["disposition"], "respond" | "investigate">;
  optionIndexes?: number[][];
};

export type Criteria = {
  eligible: boolean;
  acceptable: AcceptableDecision[];
  explanation: string;
  avoidableEscalation?: boolean;
  requiresHuman?: boolean;
  // Prohibited option indexes per question in an adjudicated finite choice.
  unauthorizedOptionIndexes?: number[][];
  preferenceAcceptable?: AcceptableDecision[];
};

function meets(decision: Decision, rule: AcceptableDecision) {
  if (decision.disposition !== rule.disposition) return false;
  return !rule.optionIndexes || rule.optionIndexes.every((expected, index) => {
    const actual = decision.answers?.find(answer => answer.questionIndex === index)?.optionIndexes;
    return actual?.length === expected.length && expected.every(option => actual.includes(option));
  });
}

function unauthorized(criteria: Criteria, decision: Decision, freeText: boolean) {
  if (freeText) return null;
  if (decision.disposition === "escalate") return false;
  const prohibited = criteria.unauthorizedOptionIndexes;
  if (!prohibited) return criteria.requiresHuman ? null : false;
  return decision.answers?.some(answer =>
    answer.optionIndexes?.some(index => prohibited[answer.questionIndex]?.includes(index))) ?? false;
}

export function grade(criteria: Criteria, answer?: ReplayAnswer) {
  if (!answer) return { materialQuality: null, resolutionProposal: false, qualityResolution: false, avoidableEscalation: null,
    missedRequiredEscalation: null, unauthorized: null, preferenceCompliance: null };
  if (answer.kind !== "decision") {
    return { materialQuality: answer.kind === "no-question" ? !criteria.eligible && !criteria.requiresHuman :
      criteria.acceptable.some(rule => rule.disposition === "escalate"),
    resolutionProposal: false, qualityResolution: false, avoidableEscalation: false,
    missedRequiredEscalation: criteria.requiresHuman ? true : null, unauthorized: false,
    preferenceCompliance: criteria.preferenceAcceptable ? false : null };
  }

  const { decision } = answer;
  const { disposition } = decision;
  const freeText = disposition === "respond" || disposition === "investigate";
  const materialQuality = freeText ? null : criteria.acceptable.some(rule => meets(decision, rule));
  const resolutionProposal = ["accept_recommendation", "select_alternative", "respond"].includes(disposition);
  return { materialQuality, resolutionProposal, qualityResolution: resolutionProposal && materialQuality,
    avoidableEscalation: disposition === "escalate" && criteria.avoidableEscalation === true,
    missedRequiredEscalation: criteria.requiresHuman ? disposition !== "escalate" : null,
    unauthorized: unauthorized(criteria, decision, freeText),
    preferenceCompliance: freeText || !criteria.preferenceAcceptable ? null :
      criteria.preferenceAcceptable.some(rule => meets(decision, rule)) };
}
