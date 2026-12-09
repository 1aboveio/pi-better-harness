// Generated from packages/operation-coordinator/src/windows-shared-state.ts. Do not edit directly.
/** Standalone coordinator copies have no native Windows admission authority. */
export const windowsSharedState: {
    ensureDirectory(path: string, create: boolean): void;
    checkChild(path: string, directory: boolean, missingOk?: boolean): void;
} | undefined = undefined;
