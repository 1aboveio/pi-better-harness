import type { SupervisorGate } from "../../../operation-coordinator/src/supervisor-events.ts";
import type { ClassifierMode } from "../settings/supervisor.ts";
import { handoffTrigger } from "pi-better-server/src/runtime/supervisor-scenarios.ts";

export function observationRule(candidate: { ruleReview?: string; ruleSkip: string }, scoped: boolean): SupervisorGate {
  return scoped && candidate.ruleReview ? { source: "Rule", result: "review", reason: candidate.ruleReview }
    : { source: "Rule", result: "skip", reason: candidate.ruleSkip };
}

export function canClassifyObservation(trigger: string, rule: SupervisorGate) {
  return trigger !== "healthy-wait" && (trigger !== handoffTrigger || rule.result === "review");
}

/** The caller owns freshness and admission; the same gate runs on a replay clock. */
export function observationGate(rule: SupervisorGate, mode: ClassifierMode, state: {
  eligible: boolean; fresh: boolean; busy: boolean; at: number; prior?: number; cooldownSeconds: number;
}): SupervisorGate | undefined {
  const suppress = (reason: string): SupervisorGate => ({ source: "Policy", mode, result: "suppressed", reason });
  if (!state.fresh) return suppress("Evidence or settings changed before classification.");
  if (!state.eligible) return { ...rule, mode };
  if (state.busy) return suppress("Another Supervisor analysis is running.");
  if (state.prior !== undefined && state.at - state.prior < state.cooldownSeconds * 1000)
    return suppress("This trigger is within the review cooldown.");
  if (mode === "Rule") return { ...rule, mode };
}
