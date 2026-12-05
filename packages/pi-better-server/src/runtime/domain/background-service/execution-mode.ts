import { readHarnessSetting } from "./shared-harness-settings.js";

export type BackgroundExecutionMode = "direct" | "managed" | "auto";

/** #1056 can replace the settings and fallback functions without owning tool dispatch. */
export interface BackgroundRoutingPolicy {
  mode(): BackgroundExecutionMode;
  fallback(mode: BackgroundExecutionMode, failure: ManagedStartupFailure): boolean;
}

export class ManagedStartupFailure extends Error {
  readonly reason = "infrastructure-unavailable";
  readonly stage = "startup";
  readonly admission = "not-submitted";
}

export const backgroundRoutingPolicy: BackgroundRoutingPolicy = {
  mode() {
    const selected = readHarnessSetting<{ executionMode?: unknown }>("backgroundTasks")?.executionMode;
    const inherited = readHarnessSetting<{ executionMode?: unknown }>("runtime")?.executionMode;
    const mode = selected === undefined || selected === "inherit" ? inherited : selected;
    return mode === "direct" || mode === "managed" ? mode : "auto";
  },
  fallback: (mode, failure) => mode === "auto" && failure.admission === "not-submitted",
};

/** Called only for the managed installer/startup call, before an admission grant exists. */
export function classifyBackgroundStartupFailure(error: unknown, signal?: AbortSignal): never {
  signal?.throwIfAborted();
  if (error instanceof Error && /^runtime-unavailable: (?:this release does not support|Error: (?:permission: (?:no usable Windows runtime root|Windows refused to start the verified runtime)|Offline cache miss:))/.test(error.message)) {
    throw new ManagedStartupFailure(error.message, { cause: error });
  }
  throw error;
}
