// Generated from packages/harness-settings/runtime-mode-settings.ts. Do not edit directly.
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { harnessSettingsPath, readHarnessSetting, updateHarnessSetting, type HarnessSettingsSeams } from "./shared-harness-settings.ts";
import { isExecutionMode, isExecutionOverride, legacySubagentsModePath, readRuntimeModeSnapshot, type RuntimeComponent } from "./shared-runtime-mode.ts";

function settingsObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Runtime mode settings must be a JSON object.");
  return value as Record<string, unknown>;
}

export function readRuntimeModes(seams: HarnessSettingsSeams = {}) {
  const { global, subagents, backgroundTasks } = readRuntimeModeSnapshot(dirname(harnessSettingsPath(seams)), path => JSON.parse(readFileSync(path, "utf8")));
  return { global, subagents, backgroundTasks };
}

/** For operator-facing commands and settings controls only. */
export function writeRuntimeMode(target: RuntimeComponent | "runtime", mode: unknown, seams: HarnessSettingsSeams = {}): void {
  if (!(target === "runtime" ? isExecutionMode(mode) : isExecutionOverride(mode))) throw new Error("Invalid runtime execution mode.");
  if (target === "subagents") {
    // Preserve every legacy Subagents setting when persisting the override.
    readHarnessSetting("subagents", seams, { path: legacySubagentsModePath(dirname(harnessSettingsPath(seams))), parse: settingsObject });
  }
  updateHarnessSetting(target, previous => ({ ...(previous === undefined ? {} : settingsObject(previous)), executionMode: mode }), seams);
}
