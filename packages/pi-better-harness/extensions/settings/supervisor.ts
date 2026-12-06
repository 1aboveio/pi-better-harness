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

function decode(raw: unknown): { enabled: boolean; scenarios: string[]; revision?: string } {
  if (raw === undefined) return { enabled: false, scenarios: [] };
  if (typeof raw !== "object" || raw === null || !("enabled" in raw) ||
      typeof raw.enabled !== "boolean" || !("scenarios" in raw) || !Array.isArray(raw.scenarios) ||
      !raw.scenarios.every((id: unknown) => typeof id === "string")) {
    throw new Error("Invalid Supervisor mode settings.");
  }
  return { enabled: raw.enabled, scenarios: raw.scenarios, revision: "revision" in raw && typeof raw.revision === "string" ? raw.revision : undefined };
}

// Atomic settings writes replace the inode. Avoid locking and parsing on every observed tool.
let cache: { stamp: string; scenarios: string[]; revision: string } | undefined;
export function enabledScenarios(): string[] {
  try {
    const path = harnessSettingsPath();
    const file = statSync(path, { throwIfNoEntry: false });
    if (!file) return [];
    const stamp = [path, file.dev, file.ino, file.ctimeMs, file.size].join("/");
    if (cache?.stamp === stamp) return cache.scenarios;
    const setting = readSupervisorSettings();
    cache = { stamp, revision: setting.revision ?? "initial", scenarios: setting.enabled ? setting.scenarios : [] };
    return cache.scenarios;
  } catch { return []; }
}

export function scenarioRevision(scenario: string) {
  if (enabledScenarios().includes(scenario)) return cache?.revision;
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
