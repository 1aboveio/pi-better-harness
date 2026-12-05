// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-runtime-mode-settings.ts. Do not edit directly.
// Generated from packages/harness-settings/runtime-mode-settings.ts. Do not edit directly.
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { harnessSettingsPath, readHarnessSetting, updateHarnessSetting } from "./shared-harness-settings.domain.mjs";
import { isExecutionMode, isExecutionOverride, legacySubagentsModePath, readRuntimeModeSnapshot } from "./shared-runtime-mode.domain.mjs";
function settingsObject(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Runtime mode settings must be a JSON object.");
    return value;
}
export function readRuntimeModes(seams = {}) {
    const { global, subagents, backgroundTasks } = readRuntimeModeSnapshot(dirname(harnessSettingsPath(seams)), path => JSON.parse(readFileSync(path, "utf8")));
    return { global, subagents, backgroundTasks };
}
/** For operator-facing commands and settings controls only. */
export function writeRuntimeMode(target, mode, seams = {}) {
    if (!(target === "runtime" ? isExecutionMode(mode) : isExecutionOverride(mode)))
        throw new Error("Invalid runtime execution mode.");
    if (target === "subagents") {
        // Preserve every legacy Subagents setting when persisting the override.
        readHarnessSetting("subagents", seams, { path: legacySubagentsModePath(dirname(harnessSettingsPath(seams))), parse: settingsObject });
    }
    updateHarnessSetting(target, previous => ({ ...(previous === undefined ? {} : settingsObject(previous)), executionMode: mode }), seams);
}
