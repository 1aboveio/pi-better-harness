// Generated fixed launch domain from packages/pi-better-subagents/managed-launch-client.ts. Do not edit directly.
import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
import { nativeBackgroundCapability } from "./managed-background-capability.domain.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { currentSandboxPermissions } from "./permission-policy.domain.mjs";
import { ownerBindingFromContext, getWorkerOperationService, resolveProductionSchemas, DEFAULT_WORKER_BRIDGE_TOOLS } from "./worker-waits.domain.mjs";
import { processStartToken } from "./registry.domain.mjs";
import { socketPathFor, connectWorkClient } from "./shared-work-client.mjs";
import { catalogHostAuthority } from "./catalog-host-admission.domain.mjs";
import { classifyRuntimeConnectionError, openSharedCatalog, waitForCatalogSetup } from "./shared-catalog.domain.mjs";
import { SANDBOX_POLICY_CHANNEL } from "./permission-policy.domain.mjs";
import { canonicalJson } from "./operation-bridge-types.domain.mjs";
import { activeChildProviders } from "./config.domain.mjs";
import { captureLaunchContext } from "./launch-context.domain.mjs";
/** The code cache may be unavailable while task state and its authority are still private. */
export async function verifyManagedFallbackState() {
    const root = realpathSync(getAgentDir());
    const privateFromWriters = (stat) => !process.getuid ||
        (stat.uid === process.getuid() && (Number(stat.mode) & 0o022) === 0);
    const registrationPath = join(root, "server-registration-v1.json");
    const registrationStat = lstatSync(registrationPath, { throwIfNoEntry: false });
    const admission = join(root, "subagent-launch-admission");
    const admissionStat = lstatSync(admission, { throwIfNoEntry: false });
    if (admissionStat && (!admissionStat.isDirectory() || !isPrivateRuntimePath(admission, admissionStat))) {
        throw new Error("Unsafe launch admission directory");
    }
    if (registrationStat && (!registrationStat.isFile() || !privateFromWriters(registrationStat))) {
        throw new Error("Unsafe runtime registration");
    }
    if (process.platform !== "win32") {
        if (!privateFromWriters(lstatSync(root)))
            throw new Error("Unsafe runtime agent directory");
        if (registrationStat) {
            const registration = JSON.parse(readFileSync(registrationPath, "utf8"));
            if (registration.version !== 1 || registration.agentDir !== root || typeof registration.serverDir !== "string" ||
                !isAbsolute(registration.serverDir) || realpathSync(registration.serverDir) !== registration.serverDir) {
                throw new Error("Invalid runtime registration");
            }
            const server = lstatSync(registration.serverDir);
            if (!server.isDirectory() || !privateFromWriters(server))
                throw new Error("Unsafe runtime server directory");
        }
        return;
    }
    const directoryChecks = "./runtime-client/src/runtime/windows-directory.mjs";
    const rootChecks = "./runtime-client/src/runtime/root.mjs";
    const { checkWindowsFile, ensureWindowsDirectory } = await import(directoryChecks);
    const { verifyWindowsRuntimeState } = await import(rootChecks);
    ensureWindowsDirectory(root, false);
    let serverDir;
    if (registrationStat) {
        checkWindowsFile(registrationPath);
        const registration = JSON.parse(readFileSync(registrationPath, "utf8"));
        if (registration.version !== 1 || registration.agentDir !== root || typeof registration.serverDir !== "string") {
            throw new Error("Invalid runtime registration");
        }
        serverDir = registration.serverDir;
    }
    else {
        const requested = process.env.PI_SERVER_DIR ?? join(root, "server");
        if (lstatSync(requested, { throwIfNoEntry: false }))
            serverDir = requested;
    }
    if (serverDir !== undefined)
        ensureWindowsDirectory(serverDir, false);
    verifyWindowsRuntimeState({ agentDir: root, serverDir }, false);
}
/** The fixed Pi host issues execution grants. Catalog registration grants no execution. */
export async function submitManagedLaunch(pi, ctx, key, tool, params, signal) {
    signal?.throwIfAborted();
    ctx = captureLaunchContext(ctx);
    mkdirSync(getAgentDir(), { recursive: true });
    const root = realpathSync(getAgentDir());
    const catalog = await openSharedCatalog(ctx.cwd, root, undefined, undefined, signal);
    catalog.close();
    signal?.throwIfAborted();
    const registration = JSON.parse(readFileSync(join(root, "server-registration-v1.json"), "utf8"));
    if (registration.agentDir !== root || registration.version !== 1)
        throw new Error("Invalid runtime registration");
    const directory = join(root, "subagent-launch-admission");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || !isPrivateRuntimePath(directory, stat))
        throw new Error("Unsafe launch admission directory");
    const client = await connectWorkClient(socketPathFor(registration.serverDir), root, ["runtime-subagent-launch-v1"], { signal })
        .catch(error => classifyRuntimeConnectionError(error, "launch-connection"));
    const id = randomUUID(), secret = randomBytes(32).toString("hex"), path = join(directory, `${id}.json`);
    let unsubscribe;
    let dispatched = false;
    let launchFailure;
    const revoke = () => {
        // Retry removal in the launch promise, where an I/O error can reach the caller.
        try {
            rmSync(path, { force: true });
        }
        catch {
            client.close();
        }
    };
    const cancel = () => { revoke(); client.close(); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
        signal?.throwIfAborted();
        const hello = await client.ready;
        const catalogAuthority = await waitForCatalogSetup(catalogHostAuthority(root, ctx.cwd, socketPathFor(registration.serverDir)), signal);
        signal?.throwIfAborted();
        const owner = ownerBindingFromContext(ctx);
        if (!owner.sessionId)
            throw new Error("Launch requires a registered parent session");
        // Only branch-local settings travel to the mechanical host, never the transcript.
        const settings = ctx.sessionManager.getBranch().filter(entry => entry.type === "custom" && entry.customType.startsWith("pi-better-subagents-"));
        const payload = { version: 1, id, secretHash: createHash("sha256").update(secret).digest("hex"), instanceId: hello.instanceId,
            owner, pid: process.pid, start: processStartToken(process.pid), projectTrusted: ctx.isProjectTrusted(),
            background: { available: getWorkerOperationService(pi)?.assignmentContinuation === 1 || nativeBackgroundCapability(pi), tools: [...resolveProductionSchemas(pi, DEFAULT_WORKER_BRIDGE_TOOLS).schemas.keys()] },
            activeProviders: activeChildProviders(pi), permissions: currentSandboxPermissions(pi) ?? {}, settings, model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
            catalogAuthority, key, tool, params };
        const staging = `${path}.tmp`;
        writeFileSync(staging, JSON.stringify(payload), { flag: "wx", mode: 0o600 });
        renameSync(staging, path);
        let checking = false;
        unsubscribe = pi.events.on(SANDBOX_POLICY_CHANNEL, () => {
            if (checking)
                return;
            checking = true;
            try {
                if (canonicalJson(currentSandboxPermissions(pi) ?? {}) !== canonicalJson(payload.permissions))
                    revoke();
            }
            catch {
                revoke();
            }
            finally {
                checking = false;
            }
        });
        signal?.throwIfAborted();
        dispatched = true;
        return await client.request("runtime_launch_subagent", { authority: { id, secret } });
    }
    catch (error) {
        launchFailure = error;
        if (!dispatched)
            signal?.throwIfAborted();
        if (error?.code === "LAUNCH_OUTCOME_UNKNOWN") {
            const failure = { reason: "outcome-unknown", stage: "launch-receipt",
                message: error.message, admission: "unknown" };
            return { isError: true, details: { status: "outcome_unknown", failure }, content: [{ type: "text",
                        text: "Launch receipt unavailable. Check subagent_list in this session before retrying. One or more workers may already be running." }] };
        }
        throw error;
    }
    finally {
        signal?.removeEventListener("abort", cancel);
        if (typeof unsubscribe === "function")
            unsubscribe();
        client.close();
        try {
            rmSync(path, { force: true });
        }
        catch (cleanupError) {
            const message = "Cannot remove the subagent launch grant." +
                (dispatched ? " Check subagent_list in this session before retrying. One or more workers may already be running." : "");
            if (launchFailure)
                throw new AggregateError([launchFailure, cleanupError], message, { cause: launchFailure });
            throw new Error(message, { cause: cleanupError });
        }
    }
}
