// Generated fixed launch domain from packages/pi-better-background-tasks/src/execution-mode.ts. Do not edit directly.
import { managedStartupFailure } from "./shared-runtime-mode.domain.mjs";
export class ManagedStartupFailure extends Error {
    failure;
    constructor(failure, cause) {
        super(failure.message, { cause });
        this.failure = failure;
    }
}
export function classifyBackgroundStartupFailure(error, signal) {
    signal?.throwIfAborted();
    const failure = managedStartupFailure(error);
    if (failure)
        throw new ManagedStartupFailure(failure, error);
    throw error;
}
