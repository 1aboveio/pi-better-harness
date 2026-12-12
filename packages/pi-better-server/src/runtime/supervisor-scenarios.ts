export const handoffScenario = "unverified-handoff";
export const handoffTrigger = "blocker-handoff";
export const outcomeRecoveryScenario = "outcome-recovery";
export const isOwnerReviewScenario = (scenario: string) => scenario === "scope-review" || scenario === "commitment-followup";
export const eventScenario = (trigger: string) => trigger === handoffTrigger ? handoffScenario :
  trigger === outcomeRecoveryScenario || isOwnerReviewScenario(trigger) ? trigger : "stall-diagnosis";
export const isEventScenario = (scenario: string) => scenario === "stall-diagnosis" || scenario === handoffScenario ||
  scenario === outcomeRecoveryScenario || isOwnerReviewScenario(scenario);
