// Generated from packages/harness-settings/runtime-mode-settings.ts. Do not edit directly.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { harnessSettingsPath, readHarnessSetting, readHarnessSettings, updateHarnessSetting, type HarnessSettingsSeams } from "./shared-harness-settings.ts";
import { isExecutionMode, isExecutionOverride, resolveRuntimeMode, type RuntimeComponent } from "./shared-runtime-mode.ts";

function modeOf(section: unknown): unknown {
  return (section as { executionMode?: unknown } | undefined)?.executionMode;
}

function settingsObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Runtime mode settings must be a JSON object.");
  return value as Record<string, unknown>;
}

export function readRuntimeModes(seams: HarnessSettingsSeams = {}) {
  const settings = readHarnessSettings(seams);
  let subagents = settings.subagents;
  if (!Object.hasOwn(settings, "subagents")) {
    try { subagents = settingsObject(JSON.parse(readFileSync(legacySubagentsPath(seams), "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const global = modeOf(settings.runtime);
  return {
    global: isExecutionMode(global) ? global : "auto" as const,
    subagents: resolveRuntimeMode(global, modeOf(subagents)),
    backgroundTasks: resolveRuntimeMode(global, modeOf(settings.backgroundTasks)),
  };
}

function legacySubagentsPath(seams: HarnessSettingsSeams): string {
  return join(dirname(harnessSettingsPath(seams)), "extensions", "pi-better-subagents-config.json");
}

/** For operator-facing commands and settings controls only. */
export function writeRuntimeMode(target: RuntimeComponent | "runtime", mode: unknown, seams: HarnessSettingsSeams = {}): void {
  if (!(target === "runtime" ? isExecutionMode(mode) : isExecutionOverride(mode))) throw new Error("Invalid runtime execution mode.");
  if (target === "subagents") {
    // Preserve every legacy Subagents setting when persisting the override.
    readHarnessSetting("subagents", seams, { path: legacySubagentsPath(seams), parse: settingsObject });
  }
  updateHarnessSetting(target, previous => ({ ...(previous === undefined ? {} : settingsObject(previous)), executionMode: mode }), seams);
}
