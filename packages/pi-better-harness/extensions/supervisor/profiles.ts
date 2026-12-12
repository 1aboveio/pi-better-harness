import { createHash } from "node:crypto";
import type { Revision } from "../../lib/experiments.mjs";
import { defaultGate, gateSettings, supervisorScenarios, type readSupervisorSettings } from "../settings/supervisor.ts";
import { outcomeRecoveryScenario } from "pi-better-server/src/runtime/supervisor-scenarios.ts";

export type SupervisorPolicy = {
  scenarios: readonly string[];
  gate: Readonly<Omit<typeof defaultGate, "conditions"> & { conditions: readonly typeof defaultGate.conditions[number][] }>;
  thresholds: Readonly<{ repeatedReadMs: number; noProgressMs: number }>;
  role: Readonly<Revision & { instructions: string }>;
  budget: Readonly<{ investigationMs: number; modelRounds: number; toolCalls: number; investigationsPerHour: number }>;
  followUp: Readonly<{ perQuestion: number; duplicateMs: number }>;
};

export type SupervisorProfile = Readonly<Revision & {
  name: "Conservative" | "Balanced" | "Intensive" | "Custom";
  version: string;
  status: "unvalidated" | "captured-settings";
  policy: SupervisorPolicy;
}>;

function profile(name: SupervisorProfile["name"], version: string, status: SupervisorProfile["status"], input: SupervisorPolicy): SupervisorProfile {
  const gate = gateSettings(input.gate);
  const scenarios = [...new Set(input.scenarios)].sort();
  const { repeatedReadMs, noProgressMs } = input.thresholds;
  const { id, revision, instructions } = input.role;
  const { investigationMs, modelRounds, toolCalls, investigationsPerHour } = input.budget;
  const { perQuestion, duplicateMs } = input.followUp;
  if (scenarios.some(scenario => !supervisorScenarios.has(scenario)) || !id || !revision || !instructions.trim() ||
      ![repeatedReadMs, noProgressMs, investigationMs, modelRounds, toolCalls, investigationsPerHour, perQuestion, duplicateMs]
        .every(value => Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647) || investigationMs === 0) {
    throw Error("Invalid Supervisor replay policy");
  }
  const policy: SupervisorPolicy = Object.freeze({ scenarios: Object.freeze(scenarios),
    gate: Object.freeze({ ...gate, conditions: Object.freeze(gate.conditions) }),
    thresholds: Object.freeze({ repeatedReadMs, noProgressMs }), role: Object.freeze({ id, revision, instructions }),
    budget: Object.freeze({ investigationMs, modelRounds, toolCalls, investigationsPerHour }),
    followUp: Object.freeze({ perQuestion, duplicateMs }) });
  const digest = createHash("sha256").update(JSON.stringify({ name, version, status, policy })).digest("hex");
  return Object.freeze({ id: name.toLowerCase(), revision: digest, version, name, status, policy });
}

/** Resolve role bytes and classifier selection before creating an experiment catalog. */
export function supervisorProfileCatalog(role: SupervisorPolicy["role"], classifier: string) {
  const scenarios = [...supervisorScenarios.keys()].filter(scenario => scenario !== "shared-decisions" && scenario !== outcomeRecoveryScenario);
  const balanced: SupervisorPolicy = {
    scenarios, role, gate: { mode: "Auto", classifier, cooldownSeconds: 120, conditions: ["repeated-read", "commit-change", "tool-error", "no-progress"] },
    thresholds: { repeatedReadMs: 180_000, noProgressMs: 600_000 },
    budget: { investigationMs: 60_000, modelRounds: 6, toolCalls: 12, investigationsPerHour: 4 },
    followUp: { perQuestion: 2, duplicateMs: 900_000 },
  };
  return Object.freeze([
    profile("Conservative", "0.1", "unvalidated", { ...balanced, gate: { ...balanced.gate, mode: "Rule", cooldownSeconds: 240 },
      budget: { ...balanced.budget, investigationsPerHour: 2 }, followUp: { ...balanced.followUp, perQuestion: 1 } }),
    profile("Balanced", "0.1", "unvalidated", balanced),
    profile("Intensive", "0.1", "unvalidated", { ...balanced, gate: { ...balanced.gate, cooldownSeconds: 45 },
      thresholds: { repeatedReadMs: 90_000, noProgressMs: 300_000 }, budget: { ...balanced.budget, investigationsPerHour: 8 } }),
  ]);
}

export function customSupervisorProfile(policy: SupervisorPolicy): SupervisorProfile {
  return profile("Custom", "1", "unvalidated", policy);
}

/** The live master switch and session selection are independent of the captured shadow policy. */
export function captureCurrentSupervisorProfile(settings: ReturnType<typeof readSupervisorSettings>,
  pins: Omit<SupervisorPolicy, "scenarios" | "gate">): SupervisorProfile {
  return profile("Custom", "1", "captured-settings", { ...pins, scenarios: settings.scenarios, gate: settings.gate });
}

export function verifiedSupervisorProfile(value: SupervisorProfile) {
  const verified = profile(value.name, value.version, value.status, value.policy);
  if (verified.id !== value.id || verified.revision !== value.revision) throw Error("Supervisor profile revision changed");
  return verified;
}
