// Generated fixed launch domain from packages/pi-better-subagents/pi-sdk-floor.mjs. Do not edit directly.
export const MIN_PI_SDK_VERSION = "1.0.0";
export function supportsPiSdkVersion(version) {
    if (typeof version !== "string")
        return false;
    const release = /^[1-9]\d*\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
    return release.test(version.trim());
}
