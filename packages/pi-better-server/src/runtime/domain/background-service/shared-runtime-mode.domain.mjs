// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-runtime-mode.ts. Do not edit directly.
// Generated from packages/harness-settings/runtime-mode.ts. Do not edit directly.
import { join } from "node:path";
export const EXECUTION_MODES = ["auto", "managed", "direct"];
export const EXECUTION_OVERRIDES = ["inherit", ...EXECUTION_MODES];
export function isExecutionMode(value) {
    return EXECUTION_MODES.some(mode => mode === value);
}
export function isExecutionOverride(value) {
    return value === "inherit" || isExecutionMode(value);
}
export function resolveRuntimeMode(global, override) {
    if (isExecutionMode(override))
        return { requestedMode: override, effectiveMode: override, source: "component" };
    if (isExecutionMode(global))
        return { requestedMode: "inherit", effectiveMode: global, source: "global" };
    return { requestedMode: "inherit", effectiveMode: "auto", source: "default" };
}
export const legacySubagentsModePath = (agentDir) => join(agentDir, "extensions", "pi-better-subagents-config.json");
/** Resolve saved modes without locking, migrating, or writing settings. */
export function readRuntimeModeSnapshot(agentDir, readJson) {
    function object(value) {
        if (!value || typeof value !== "object" || Array.isArray(value))
            throw new Error("Runtime mode settings must be a JSON object.");
        return value;
    }
    let settings;
    try {
        settings = object(readJson(join(agentDir, "settings.json")));
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
        settings = {};
    }
    const harness = Object.hasOwn(settings, "piBetterHarness") ? object(settings.piBetterHarness) : {};
    const subagentsLegacy = !Object.hasOwn(harness, "subagents");
    let subagents = harness.subagents;
    if (subagentsLegacy) {
        try {
            subagents = object(readJson(legacySubagentsModePath(agentDir)));
        }
        catch { /* An unreadable legacy override leaves the modern settings in force. */ }
    }
    const modeOf = (section) => section?.executionMode;
    const global = modeOf(harness.runtime);
    return {
        global: isExecutionMode(global) ? global : "auto",
        subagents: resolveRuntimeMode(global, modeOf(subagents)),
        backgroundTasks: resolveRuntimeMode(global, modeOf(harness.backgroundTasks)),
        subagentsLegacy,
    };
}
/** Use only at the canonical installer call, before the caller creates an admission grant. */
export function managedStartupFailure(error) {
    if (!(error instanceof Error))
        return;
    const startup = error;
    if (startup.code === "MANAGED_STARTUP_UNAVAILABLE" && typeof startup.phase === "string" && startup.phase) {
        return { reason: "infrastructure-unavailable", stage: startup.phase, message: error.message, admission: "not-submitted" };
    }
}
export const RUNTIME_MODE_STATUS_REQUEST = "harness-runtime-mode:request-v1";
export function canFallbackToDirect(input) {
    const { mode, managedFailure, supportsDirect, directPreflight, cancelled } = input;
    return mode === "auto" && !cancelled && supportsDirect && directPreflight === "passed"
        && managedFailure.reason === "infrastructure-unavailable"
        && (managedFailure.admission === "not-submitted" || managedFailure.admission === "confirmed-not-admitted");
}
