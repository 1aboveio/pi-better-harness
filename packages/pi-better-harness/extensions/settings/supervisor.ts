import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { harnessSettingsPath, readHarnessSettings, updateHarnessSetting, type HarnessSettingsSeams } from "../shared-harness-settings.ts";
import { handoffScenario, outcomeRecoveryScenario } from "pi-better-server/src/runtime/supervisor-scenarios.ts";

const key = "supervisorMode";
type SupervisorScope = "all" | "selected";
export const supervisorScenarios = new Map([
  ["ci-observation", "CI observation recovery"],
  ["stall-diagnosis", "Diagnose stalled Goals"],
  [handoffScenario, "Review unverified blocker handoffs"],
  [outcomeRecoveryScenario, "Review unverified Outcome recovery"],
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

export function gateSettings(raw: unknown) {
  if (typeof raw !== "object" || raw === null) throw Error("Invalid Supervisor trigger settings.");
  const { mode, classifier, cooldownSeconds, conditions } = raw as typeof defaultGate;
  if (mode !== "Auto" && mode !== "Decision" && mode !== "Rule") throw Error("Choose Auto, Decision or Rule.");
  if (typeof classifier !== "string" || classifier.length > 200 || classifier !== "" && !/^[\w.-]+\/[\w.\-/:@]+$/.test(classifier))
    throw Error("Enter a classifier as provider/model.");
  if (!Number.isInteger(cooldownSeconds) || cooldownSeconds < 0 || cooldownSeconds > 3600) throw Error("Enter a cooldown from 0 to 3600 seconds.");
  if (!Array.isArray(conditions) || !conditions.every(condition => triggerConditions.includes(condition))) throw Error("Invalid Supervisor trigger condition.");
  return { mode, classifier, cooldownSeconds, conditions: [...new Set(conditions)] };
}

function scopeSettings(scope: unknown, sessionIds: unknown): { scope: SupervisorScope; sessionIds: string[] } {
  if (scope !== "all" && scope !== "selected") throw new Error("Choose All sessions or Selected sessions.");
  if (!Array.isArray(sessionIds) || !sessionIds.every(id => typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id)) {
    throw new Error("Invalid Supervisor session selection.");
  }
  return { scope, sessionIds: [...new Set<string>(sessionIds)].sort() };
}

function decode(raw: unknown) {
  if (raw === undefined) return { enabled: false, scenarios: [] as string[], revision: undefined, gate: defaultGate, ...scopeSettings("all", []) };
  if (typeof raw !== "object" || raw === null || !("enabled" in raw) ||
      typeof raw.enabled !== "boolean" || !("scenarios" in raw) || !Array.isArray(raw.scenarios) ||
      !raw.scenarios.every((id: unknown) => typeof id === "string")) {
    throw new Error("Invalid Supervisor mode settings.");
  }
  const scope = "scope" in raw ? raw.scope : "all";
  const selection = scopeSettings(scope, "sessionIds" in raw ? raw.sessionIds : scope === "all" ? [] : undefined);
  return { enabled: raw.enabled, scenarios: raw.scenarios as string[], revision: "revision" in raw && typeof raw.revision === "string" ? raw.revision : undefined,
    gate: "gate" in raw ? gateSettings(raw.gate) : defaultGate, ...selection };
}

type SupervisorSettingsSnapshot = { scenarios: string[]; revision: string; gate: typeof defaultGate; selected?: Set<string> };

// Atomic settings writes replace the inode. Share one snapshot across sessions at a watched source.
export function createSupervisorSettingsReader(seams?: HarnessSettingsSeams) {
  let stamp: string | undefined;
  let snapshot: SupervisorSettingsSnapshot | undefined;
  return () => {
    try {
      const path = harnessSettingsPath(seams);
      const file = statSync(path, { throwIfNoEntry: false });
      if (file) {
        const current = [path, file.dev, file.ino, file.ctimeMs, file.size].join("/");
        if (stamp === current) return snapshot;
        const setting = readSupervisorSettings(seams);
        snapshot = { revision: setting.revision ?? "initial", scenarios: setting.enabled ? setting.scenarios : [], gate: setting.gate,
          selected: setting.scope === "selected" ? new Set(setting.sessionIds) : undefined };
        stamp = current;
        return snapshot;
      }
    } catch { /* Unreadable settings do not enable Supervisor. */ }
    stamp = snapshot = undefined;
  };
}

const readSnapshot = createSupervisorSettingsReader();

export function supervisorSettingsForSession(settings: SupervisorSettingsSnapshot | undefined, sessionId: string) {
  if (settings && (!settings.selected || settings.selected.has(sessionId))) return settings;
}

export function enabledScenarios(sessionId: string): string[] {
  return supervisorSettingsForSession(readSnapshot(), sessionId)?.scenarios ?? [];
}

export function scenarioRevision(scenario: string, sessionId: string) {
  return observationSettings(sessionId, scenario)?.revision;
}

export function observationSettings(sessionId: string, scenario = "stall-diagnosis") {
  const settings = supervisorSettingsForSession(readSnapshot(), sessionId);
  if (settings?.scenarios.includes(scenario)) return settings;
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

export function setSupervisorScope(scope: unknown, sessionIds: unknown, seams?: HarnessSettingsSeams) {
  const selection = scopeSettings(scope, sessionIds);
  return updateHarnessSetting(key, raw => {
    const current = decode(raw);
    if (current.scope === selection.scope && current.sessionIds.length === selection.sessionIds.length &&
        current.sessionIds.every((id, index) => id === selection.sessionIds[index])) return current;
    return { ...current, ...selection, revision: randomUUID() };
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
