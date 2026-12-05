// Generated fixed launch domain from packages/pi-better-subagents/execution-mode.ts. Do not edit directly.
import { join } from "node:path";
export const EXECUTION_MODES = ["managed", "direct", "auto"];
export const isExecutionMode = (value) => EXECUTION_MODES.some(mode => mode === value);
export const effectiveExecutionMode = (value) => isExecutionMode(value) ? value : "auto";
export const executionModeLegacyPath = (agentDir) => join(agentDir, "extensions", "pi-better-subagents-config.json");
/** Follow the stored settings precedence without taking a lock or migrating data. */
export function observeExecutionMode(agentDir, packageDir, readJson) {
    const object = (value) => {
        if (!value || typeof value !== "object" || Array.isArray(value))
            throw new Error("Invalid settings");
        return value;
    };
    const read = (path) => {
        try {
            return object(readJson(path));
        }
        catch (error) {
            if (error.code === "ENOENT")
                return {};
            throw error;
        }
    };
    const settings = read(join(agentDir, "settings.json"));
    const harness = Object.hasOwn(settings, "piBetterHarness") ? object(settings.piBetterHarness) : {};
    const current = Object.hasOwn(harness, "subagents");
    const user = current ? object(harness.subagents) : read(executionModeLegacyPath(agentDir));
    const hasUserMode = Object.hasOwn(user, "executionMode");
    const value = hasUserMode ? user.executionMode : read(join(packageDir, "config.json")).executionMode;
    const source = hasUserMode ? (current ? "harness-settings" : "legacy-settings") : "package-default";
    return { mode: effectiveExecutionMode(value), source: isExecutionMode(value) ? source : "product-default" };
}
