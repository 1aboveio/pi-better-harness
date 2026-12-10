import type { SupervisorInvestigation } from "./shared-operation-coordinator/src/supervisor-events.ts";

export function readSupervisionDecision(answer: string):
  | { decision: NonNullable<SupervisorInvestigation["decision"]>; decisionError?: never }
  | { decision?: never; decisionError: "invalid-supervision-decision" };
