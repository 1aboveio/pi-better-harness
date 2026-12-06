import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { harnessSettingsPath, readHarnessSettings, updateHarnessSetting, type HarnessSettingsSeams } from "../shared-harness-settings.ts";

const key = "supervisorMode";
export const supervisorScenarios = new Map([
  ["ci-observation", "CI observation recovery"],
  ["stall-diagnosis", "Diagnose stalled Goals"],
  ["scope-review", "Review Goal scope"],
  ["shared-fault", "Shared daemon fault diagnosis"],
  ["shared-decisions", "Consolidate authorization requests"],
  ["commitment-followup", "Follow up on recovery commitments"],
  ["delivery-drift", "Review repeated merge-queue failures"],
]);

export type ClassifierMode = "Auto" | "Decision" | "Rule";
export const triggerConditions = ["repeated-read", "commit-change", "tool-error", "tool-success", "no-progress"] as const;
type TriggerCondition = typeof triggerConditions[number];
const defaultConditions: TriggerCondition[] = ["repeated-read", "commit-change", "tool-error", "no-progress"];
export const defaultGate = { mode: "Auto" as ClassifierMode, classifier: "", cooldownSeconds: 45, conditions: defaultConditions };

function gateSettings(raw: unknown) {
  if (typeof raw !== "object" || raw === null) throw Error("Invalid Supervisor trigger settings.");
  const { mode, classifier, cooldownSeconds, conditions } = raw as typeof defaultGate;
  if (mode !== "Auto" && mode !== "Decision" && mode !== "Rule") throw Error("Choose Auto, Decision or Rule.");
  if (typeof classifier !== "string" || classifier.length > 200 || classifier !== "" && !/^[\w.-]+\/[\w.\-/:@]+$/.test(classifier))
    throw Error("Enter a classifier as provider/model.");
  if (!Number.isInteger(cooldownSeconds) || cooldownSeconds < 0 || cooldownSeconds > 3600) throw Error("Enter a cooldown from 0 to 3600 seconds.");
  if (!Array.isArray(conditions) || !conditions.every(condition => triggerConditions.includes(condition))) throw Error("Invalid Supervisor trigger condition.");
  return { mode, classifier, cooldownSeconds, conditions: [...new Set(conditions)] };
}

function decode(raw: unknown) {
  if (raw === undefined) return { enabled: false, scenarios: [] as string[], revision: undefined, gate: defaultGate };
  if (typeof raw !== "object" || raw === null || !("enabled" in raw) ||
      typeof raw.enabled !== "boolean" || !("scenarios" in raw) || !Array.isArray(raw.scenarios) ||
      !raw.scenarios.every((id: unknown) => typeof id === "string")) {
    throw new Error("Invalid Supervisor mode settings.");
  }
  return { enabled: raw.enabled, scenarios: raw.scenarios as string[], revision: "revision" in raw && typeof raw.revision === "string" ? raw.revision : undefined,
    gate: "gate" in raw ? gateSettings(raw.gate) : defaultGate };
}

// Atomic settings writes replace the inode. Avoid locking and parsing on every observed tool.
let cache: { stamp: string; scenarios: string[]; revision: string; gate: typeof defaultGate } | undefined;
export function enabledScenarios(): string[] {
  try {
    const path = harnessSettingsPath();
    const file = statSync(path, { throwIfNoEntry: false });
    if (!file) return [];
    const stamp = [path, file.dev, file.ino, file.ctimeMs, file.size].join("/");
    if (cache?.stamp === stamp) return cache.scenarios;
    const setting = readSupervisorSettings();
    cache = { stamp, revision: setting.revision ?? "initial", scenarios: setting.enabled ? setting.scenarios : [], gate: setting.gate };
    return cache.scenarios;
  } catch { return []; }
}

export function scenarioRevision(scenario: string) {
  if (enabledScenarios().includes(scenario)) return cache?.revision;
}

export function observationSettings() {
  return enabledScenarios().includes("stall-diagnosis") ? cache : undefined;
}

export function setSupervisorGate(raw: unknown, seams?: HarnessSettingsSeams) {
  const gate = gateSettings(raw);
  return updateHarnessSetting(key, raw => {
    const current = decode(raw);
    return JSON.stringify(current.gate) === JSON.stringify(gate) ? current : { ...current, gate, revision: randomUUID() };
  }, seams);
}

export function readSupervisorSettings(seams?: HarnessSettingsSeams) {
  return decode(readHarnessSettings(seams)[key]);
}

export function setSupervisorEnabled(enabled: boolean, seams?: HarnessSettingsSeams) {
  return updateHarnessSetting(key, raw => {
    const current = decode(raw);
    return current.enabled === enabled ? current : { ...current, enabled, revision: randomUUID() };
  }, seams);
}

export function setSupervisorScenario(id: string, selected: boolean, seams?: HarnessSettingsSeams) {
  if (!supervisorScenarios.has(id)) throw Error("Unknown Supervisor scenario.");
  return updateHarnessSetting(key, raw => {
    const current = decode(raw);
    if (current.scenarios.includes(id) === selected) return current;
    const scenarios = selected ? [...current.scenarios, id] : current.scenarios.filter(item => item !== id);
    return { ...current, scenarios, revision: randomUUID() };
  }, seams);
}
