/** Live Agent Supervisor is opt-in, independently of saved scenario settings. */
export function supervisorFeatureEnabled() {
  return process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR === "1";
}