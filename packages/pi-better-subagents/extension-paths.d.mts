type PlatformPath = typeof import('node:path').win32;

export function isLocalExtensionPath(value: string, paths?: PlatformPath): boolean;
export function insideExtensionRoot(root: string, file: string, paths?: PlatformPath): boolean;
export function extensionDependencyPath(spec: string, declaringRoot?: string, paths?: PlatformPath): string;