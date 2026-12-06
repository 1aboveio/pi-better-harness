// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-runtime-fallback-state.ts. Do not edit directly.
// Generated from packages/harness-settings/runtime-fallback-state.ts. Do not edit directly.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
/** The executable cache can be unavailable while task state and authority remain safe. */
export async function verifyManagedFallbackState(agentDir, runtimeClient) {
    await verifySharedState(agentDir, runtimeClient);
}
/** Inspect a registered live owner without staging a runtime or claiming its transport. */
export async function verifyExistingManagedOwner(agentDir, runtimeClient) {
    const { socketPathFor } = await import(new URL("socket.mjs", runtimeClient).href);
    const { inspectDaemonOwner, ownerIdentityVerified } = await import(new URL("../daemon-owner.mjs", runtimeClient).href);
    const { root, registration } = await verifySharedState(agentDir, runtimeClient);
    if (!registration)
        throw new Error("No existing runtime registration");
    const { serverDir } = registration;
    // WorkClient verifies the actual Windows pipe handle before sending its hello.
    if (process.platform !== "win32") {
        const socket = socketPathFor(serverDir);
        const stat = lstatSync(socket);
        if (!stat.isSocket() || !isPrivateRuntimePath(socket, stat))
            throw new Error("Unsafe runtime socket");
    }
    const lock = join(serverDir, "daemon-owner");
    const stat = lstatSync(lock);
    if (!stat.isDirectory() || !isPrivateRuntimePath(lock, stat))
        throw new Error("Unsafe runtime owner directory");
    const entries = readdirSync(lock);
    if (entries.length !== 1)
        throw new Error("Cannot verify the existing runtime owner");
    const record = join(lock, entries[0]);
    const recordStat = lstatSync(record);
    if (!recordStat.isFile() || !isPrivateRuntimePath(record, recordStat))
        throw new Error("Unsafe runtime owner record");
    const observed = inspectDaemonOwner(serverDir);
    if (observed.status !== "live" || !ownerIdentityVerified(observed.owner))
        throw new Error("Cannot verify the existing runtime owner");
    return { agentDir: root, serverDir, instanceId: observed.owner.token };
}
async function verifySharedState(agentDir, runtimeClient) {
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
    let registration;
    if (registrationStat) {
        windows?.checkWindowsFile(registrationPath);
        const saved = JSON.parse(readFileSync(registrationPath, "utf8"));
        if (saved?.version !== 1 || saved.agentDir !== root || typeof saved.serverDir !== "string" ||
            !isAbsolute(saved.serverDir) || realpathSync(saved.serverDir) !== saved.serverDir) {
            throw new Error("Invalid runtime registration");
        }
        serverDir = saved.serverDir;
        registration = { serverDir };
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
    return { root, registration };
}
