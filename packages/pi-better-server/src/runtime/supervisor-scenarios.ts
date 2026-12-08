export const handoffScenario = "unverified-handoff";
export const handoffTrigger = "blocker-handoff";
export const eventScenario = (trigger: string) => trigger === handoffTrigger ? handoffScenario : "stall-diagnosis";
export const isEventScenario = (scenario: string) => scenario === "stall-diagnosis" || scenario === handoffScenario;
