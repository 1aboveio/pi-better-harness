import { managedStartupFailure, type RuntimeFailure } from "./shared-runtime-mode.ts";

export class ManagedStartupFailure extends Error {
  readonly failure: RuntimeFailure;
  constructor(failure: RuntimeFailure, cause: unknown) {
    super(failure.message, { cause });
    this.failure = failure;
  }
}

export function classifyBackgroundStartupFailure(error: unknown, signal?: AbortSignal): never {
  signal?.throwIfAborted();
  const failure = managedStartupFailure(error);
  if (failure) throw new ManagedStartupFailure(failure, error);
  throw error;
}
