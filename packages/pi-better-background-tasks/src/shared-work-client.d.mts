export function socketPathFor(serverDir: string): string;
export function shouldRestoreWorkObservation(event: { reason: string; piBetterObserveWork?: boolean } | undefined, session: { getSessionFile?(): string | undefined; getLeafId?(): string | null }): boolean;
