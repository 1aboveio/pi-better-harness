// Generated fixed launch domain from packages/pi-better-background-tasks/src/execution-mode.ts. Do not edit directly.
import { readHarnessSetting } from "./shared-harness-settings.domain.mjs";
export class ManagedStartupFailure extends Error {
    reason = "infrastructure-unavailable";
    stage = "startup";
    admission = "not-submitted";
}
export const backgroundRoutingPolicy = {
    mode() {
        const selected = readHarnessSetting("backgroundTasks")?.executionMode;
        const inherited = readHarnessSetting("runtime")?.executionMode;
        const mode = selected === undefined || selected === "inherit" ? inherited : selected;
        return mode === "direct" || mode === "managed" ? mode : "auto";
    },
    fallback: (mode, failure) => mode === "auto" && failure.admission === "not-submitted",
};
/** Called only for the managed installer/startup call, before an admission grant exists. */
export function classifyBackgroundStartupFailure(error, signal) {
    signal?.throwIfAborted();
    if (error instanceof Error && /^runtime-unavailable: (?:this release does not support|Error: (?:permission: (?:no usable Windows runtime root|Windows refused to start the verified runtime)|Offline cache miss:))/.test(error.message)) {
        throw new ManagedStartupFailure(error.message, { cause: error });
    }
    throw error;
}
