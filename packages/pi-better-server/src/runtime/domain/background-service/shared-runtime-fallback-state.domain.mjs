// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-runtime-fallback-state.ts. Do not edit directly.
// Generated from packages/harness-settings/runtime-fallback-state.ts. Do not edit directly.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
/** The executable cache can be unavailable while task state and authority remain safe. */
export async function verifyManagedFallbackState(agentDir, runtimeClient) {
    const root = realpathSync(agentDir);
    const privateFromWriters = (stat) => !process.getuid ||
        (stat.uid === process.getuid() && (stat.mode & 0o022) === 0);
    const registrationPath = join(root, "server-registration-v1.json");
    const registrationStat = lstatSync(registrationPath, { throwIfNoEntry: false });
    for (const name of ["subagent-launch-admission", "background-tool-admission"]) {
        const admission = join(root, name);
        const stat = lstatSync(admission, { throwIfNoEntry: false });
        if (stat && (!stat.isDirectory() || !isPrivateRuntimePath(admission, stat)))
            throw new Error(`Unsafe launch admission directory: ${admission}`);
    }
    if (registrationStat && (!registrationStat.isFile() || !privateFromWriters(registrationStat)))
        throw new Error("Unsafe runtime registration");
    if (!privateFromWriters(lstatSync(root)))
        throw new Error("Unsafe runtime agent directory");
    const windows = process.platform === "win32" ? await import(new URL("windows-directory.mjs", runtimeClient).href) : undefined;
    windows?.ensureWindowsDirectory(root, false);
    let serverDir;
    if (registrationStat) {
        windows?.checkWindowsFile(registrationPath);
        const registration = JSON.parse(readFileSync(registrationPath, "utf8"));
        if (registration.version !== 1 || registration.agentDir !== root || typeof registration.serverDir !== "string" ||
            !isAbsolute(registration.serverDir) || realpathSync(registration.serverDir) !== registration.serverDir) {
            throw new Error("Invalid runtime registration");
        }
        serverDir = registration.serverDir;
    }
    else {
        const requested = process.env.PI_SERVER_DIR ?? join(root, "server");
        if (lstatSync(requested, { throwIfNoEntry: false }))
            serverDir = requested;
    }
    if (serverDir !== undefined) {
        const server = lstatSync(serverDir);
        if (!server.isDirectory() || !privateFromWriters(server))
            throw new Error("Unsafe runtime server directory");
        windows?.ensureWindowsDirectory(serverDir, false);
    }
    if (windows) {
        const { verifyWindowsRuntimeState } = await import(new URL("root.mjs", runtimeClient).href);
        verifyWindowsRuntimeState({ agentDir: root, serverDir }, false);
    }
}
