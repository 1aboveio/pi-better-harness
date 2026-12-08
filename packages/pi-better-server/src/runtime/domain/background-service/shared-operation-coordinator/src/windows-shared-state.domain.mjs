// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/windows-shared-state.ts. Do not edit directly.
// Generated from packages/operation-coordinator/src/windows-shared-state.ts. Do not edit directly.
import { StoreError } from "./errors.domain.mjs";
// The packaged Server substitutes its native verifier at build time. Other
// coordinator copies have no authority to open Embedded Windows state.
export function checkWindowsSharedDirectory(_path) {
    throw new StoreError("coordination-compatibility", "This coordinator build cannot verify private Windows Embedded state.");
}
export const checkWindowsSharedFile = checkWindowsSharedDirectory;
