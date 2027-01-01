import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
import { nativeBackgroundCapability } from './managed-background-capability.ts';
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { applySandboxPermissions, currentSandboxPermissions } from "./permission-policy.ts";
import { ownerBindingFromContext, getWorkerOperationService, resolveProductionSchemas, DEFAULT_WORKER_BRIDGE_TOOLS } from "./worker-waits.ts";
import { processStartToken } from "./registry.ts";
import { socketPathFor, connectWorkClient } from "./shared-work-client.mjs";
import { catalogHostAuthority } from "./catalog-host-admission.ts";
import { classifyRuntimeConnectionError, openSharedCatalog, waitForCatalogSetup } from "./shared-catalog.ts";
import { SANDBOX_POLICY_CHANNEL } from "./permission-policy.ts";
import { canonicalJson } from "./operation-bridge-types.ts";
import { activeChildProviders } from "./config.ts";
import { captureLaunchContext } from "./launch-context.ts";
import { CATALOG_MODEL_GRANT_VERSION, LAUNCH_GRANT_MAX_BYTES, type ForegroundModelView } from "./foreground-model-view.ts";
import type { RuntimeFailure } from "./shared-runtime-mode.ts";
import { verifyManagedFallbackState as verifyFallbackState } from "./shared-runtime-fallback-state.ts";
import { verifyRuntimeOwner, type EmbeddedHost, type RuntimeOwner } from "./shared-runtime-profile.ts";

/** The code cache may be unavailable while task state and its authority are still private. */
export function verifyManagedFallbackState() {
    return verifyFallbackState(getAgentDir(), new URL("./runtime-client/src/runtime/", import.meta.url));
}

/** The fixed Pi host issues execution grants. Catalog registration grants no execution. */
export async function submitManagedLaunch(pi: ExtensionAPI, ctx: ExtensionContext, key: string, tool: string, params: unknown, signal?: AbortSignal, expected?: RuntimeOwner, embedded?: Pick<EmbeddedHost, "root" | "connect">, ordinary = false, foregroundModelView?: ForegroundModelView) {
    signal?.throwIfAborted();
    ctx = captureLaunchContext(ctx);
    mkdirSync(getAgentDir(), { recursive: true });
    const root = embedded?.root ?? realpathSync(getAgentDir());
    let serverDir: string | undefined;
    if (!embedded) {
        const catalog = await openSharedCatalog(ctx.cwd, root, undefined, undefined, signal);
        catalog.close();
        signal?.throwIfAborted();
        const registration = JSON.parse(readFileSync(join(root, "server-registration-v1.json"), "utf8"));
        if (registration.agentDir !== root || registration.version !== 1) throw new Error("Invalid runtime registration");
        serverDir = registration.serverDir;
    }
    const directory = join(root, "subagent-launch-admission");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || !isPrivateRuntimePath(directory, stat)) throw new Error("Unsafe launch admission directory");
    const client = embedded?.connect() ?? await connectWorkClient(socketPathFor(serverDir!), root, ["runtime-subagent-launch-v1"], { signal, timeoutMs: 2500 })
        .catch(error => classifyRuntimeConnectionError(error, "launch-connection"));
    const id = randomUUID(), secret = randomBytes(32).toString("hex"), path = join(directory, `${id}.json`);
    let unsubscribe: unknown;
    let dispatched = false;
    let launchFailure: unknown;
    const revoke = () => {
        // Retry removal in the launch promise, where an I/O error can reach the caller.
        try { rmSync(path, { force: true }); } catch { client.close(); }
    };
    const cancel = () => { revoke(); client.close(); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
        signal?.throwIfAborted();
        const hello = await client.ready;
        if (embedded && !hello.capabilities?.includes(ordinary ? "runtime-shared-subagent-tools-v1" : "runtime-shared-subagent-v1")) throw new Error("Shared Subagent authority is unavailable");
        if (!embedded) verifyRuntimeOwner(expected, serverDir!, hello.instanceId, hello.build?.contentId);
        if (foregroundModelView && !hello.capabilities?.includes("runtime-subagent-foreground-model-view-v1")) {
            throw new Error("The runtime cannot use the foreground model view for catalog launches. Update or restart the foreground Pi and runtime together. No child was started.");
        }
        const catalogAuthority = embedded ? undefined : await waitForCatalogSetup(catalogHostAuthority(root, ctx.cwd, socketPathFor(serverDir!)), signal);
        signal?.throwIfAborted();
        const owner = ownerBindingFromContext(ctx);
        if (!owner.sessionId) throw new Error("Launch requires a registered parent session");
        // Only branch-local settings travel to the mechanical host, never the transcript.
        const branch = ctx.sessionManager.getBranch();
        const settings = branch.filter(entry => entry.type === "custom" && entry.customType.startsWith("pi-better-subagents-"));
        const payload = { version: foregroundModelView ? CATALOG_MODEL_GRANT_VERSION : 1, id, secretHash: createHash("sha256").update(secret).digest("hex"), instanceId: hello.instanceId,
            owner, pid: process.pid, start: processStartToken(process.pid), projectTrusted: ctx.isProjectTrusted(),
            background: { available: !embedded && (getWorkerOperationService(pi)?.assignmentContinuation === 1 || nativeBackgroundCapability(pi)), tools: [...resolveProductionSchemas(pi, DEFAULT_WORKER_BRIDGE_TOOLS).schemas.keys()] },
            activeProviders: activeChildProviders(pi), permissions: currentSandboxPermissions(pi) ?? {}, settings, model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
            catalogAuthority, key, tool, params, foregroundModelView,
            ...(embedded && { branchIds: branch.map(entry => entry.id), ...(ordinary && { ordinary }) }) };
        const serialized = JSON.stringify(payload);
        if (Buffer.byteLength(serialized) > LAUNCH_GRANT_MAX_BYTES) {
            throw new Error("The subagent launch grant exceeds the 1 MiB limit. Reduce the launch input or foreground model catalog and try again. No child was started.");
        }
        const staging = `${path}.tmp`;
        writeFileSync(staging, serialized, { flag: "wx", mode: 0o600 });
        renameSync(staging, path);
        let checking = false;
        // React to the publication in hand. Reading `currentSandboxPermissions`
        // here would re-request a publication, whose answer re-enters this handler
        // (the bus wraps every handler in an async reporter, so `checking` is
        // already reset by then): an unbounded emit loop that never yields.
        unsubscribe = pi.events.on(SANDBOX_POLICY_CHANNEL, (data) => {
            if (checking) return;
            checking = true;
            try {
                const published = applySandboxPermissions(data);
                // Same comparison as before, minus the re-request: an unusable
                // publication digests as {} exactly as a missing policy did.
                if (canonicalJson(published ?? {}) !== canonicalJson(payload.permissions)) revoke();
            } catch { revoke(); }
            finally { checking = false; }
        });
        signal?.throwIfAborted();
        dispatched = true;
        return await client.request("runtime_launch_subagent", { authority: { id, secret } });
    } catch (error) {
        launchFailure = error;
        if (!dispatched) signal?.throwIfAborted();
        if ((error as NodeJS.ErrnoException)?.code === "LAUNCH_OUTCOME_UNKNOWN") {
            const failure: RuntimeFailure = { reason: "outcome-unknown", stage: "launch-receipt",
                message: (error as Error).message, admission: "unknown" };
            return { isError: true, details: { status: "outcome_unknown", failure }, content: [{ type: "text",
                text: "Launch receipt unavailable. Check subagent_list in this session before retrying. One or more workers may already be running." }] };
        }
        throw error;
    } finally {
        signal?.removeEventListener("abort", cancel);
        if (typeof unsubscribe === "function") unsubscribe();
        client.close();
        try { rmSync(path, { force: true }); }
        catch (cleanupError) {
            const message = "Cannot remove the subagent launch grant." +
                (dispatched ? " Check subagent_list in this session before retrying. One or more workers may already be running." : "");
            if (launchFailure) throw new AggregateError([launchFailure, cleanupError], message, { cause: launchFailure });
            throw new Error(message, { cause: cleanupError });
        }
    }
}
