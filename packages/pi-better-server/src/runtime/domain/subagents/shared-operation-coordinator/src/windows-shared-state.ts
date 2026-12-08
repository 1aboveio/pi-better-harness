// Generated from packages/operation-coordinator/src/windows-shared-state.ts. Do not edit directly.
import { StoreError } from "./errors.ts";

// The packaged Server substitutes its native verifier at build time. Other
// coordinator copies have no authority to open Embedded Windows state.
export function checkWindowsSharedDirectory(_path: string): void {
    throw new StoreError("coordination-compatibility", "This coordinator build cannot verify private Windows Embedded state.");
}

export const checkWindowsSharedFile = checkWindowsSharedDirectory;
