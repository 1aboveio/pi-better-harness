// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-runtime-mode-settings.ts. Do not edit directly.
// Generated from packages/harness-settings/runtime-mode-settings.ts. Do not edit directly.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { harnessSettingsPath, readHarnessSetting, readHarnessSettings, updateHarnessSetting } from "./shared-harness-settings.domain.mjs";
import { isExecutionMode, isExecutionOverride, resolveRuntimeMode } from "./shared-runtime-mode.domain.mjs";
function modeOf(section) {
    return section?.executionMode;
}
function settingsObject(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Runtime mode settings must be a JSON object.");
    return value;
}
export function readRuntimeModes(seams = {}) {
    const settings = readHarnessSettings(seams);
    let subagents = settings.subagents;
    if (!Object.hasOwn(settings, "subagents")) {
        try {
            subagents = settingsObject(JSON.parse(readFileSync(legacySubagentsPath(seams), "utf8")));
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw error;
        }
    }
    const global = modeOf(settings.runtime);
    return {
        global: isExecutionMode(global) ? global : "auto",
        subagents: resolveRuntimeMode(global, modeOf(subagents)),
        backgroundTasks: resolveRuntimeMode(global, modeOf(settings.backgroundTasks)),
    };
}
function legacySubagentsPath(seams) {
    return join(dirname(harnessSettingsPath(seams)), "extensions", "pi-better-subagents-config.json");
}
/** For operator-facing commands and settings controls only. */
export function writeRuntimeMode(target, mode, seams = {}) {
    if (!(target === "runtime" ? isExecutionMode(mode) : isExecutionOverride(mode)))
        throw new Error("Invalid runtime execution mode.");
    if (target === "subagents") {
        // Preserve every legacy Subagents setting when persisting the override.
        readHarnessSetting("subagents", seams, { path: legacySubagentsPath(seams), parse: settingsObject });
    }
    updateHarnessSetting(target, previous => ({ ...(previous === undefined ? {} : settingsObject(previous)), executionMode: mode }), seams);
}
