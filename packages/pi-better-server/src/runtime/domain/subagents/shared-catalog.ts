import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { socketPathFor, WorkClient, connectWorkClient } from "./shared-work-client.mjs";
import { catalogSnapshotFromWire, defaultUserRoot, type CatalogSnapshot } from "./catalog-store.ts";
import type { AgentSessionOverrides } from "./agent-session-settings.ts";
import { catalogHostAuthority } from "./catalog-host-admission.ts";
import { managedUnavailable, observedProfile, verifyRuntimeOwner, waitForProfile } from "./shared-runtime-profile.ts";

/** Raised only during runtime startup or connection, before application requests. */
export class ManagedRuntimeUnavailable extends Error {
    readonly phase: string;
    constructor(phase: string, cause: Error) {
        super(cause.message, { cause });
        this.phase = phase;
    }
}
export function classifyRuntimeConnectionError(error: unknown, phase: "catalog-connection" | "launch-connection"): never {
    if (error instanceof Error && (
        ["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"].includes((error as NodeJS.ErrnoException).code ?? "")
        || error.message === "runtime-unavailable: disconnected; resync required"
        || error.message === "runtime-unavailable: reconnect deadline exceeded; task state is unknown, retry after recovery"
        || error.message === "capability-mismatch: required runtime capability is unavailable"
        || error.message === "runtime-unhealthy: hello timed out"
    )) throw new ManagedRuntimeUnavailable(phase, error);
    throw error;
}

/** Short-lived catalog connection. No transcript or permission authority travels here. */
export async function openSharedCatalog(cwd: string, userRoot = defaultUserRoot(), sessionId = "catalog", projectAccess?: boolean, signal?: AbortSignal, hostAuthority = catalogHostAuthority, observeOnly = false) {
    signal?.throwIfAborted();
    const agentDir = realpathSync(userRoot);
    const profile = observeOnly ? undefined : observedProfile(agentDir);
    if (profile?.restartRequired("subagents")) throw profile.componentUnavailable("subagents");
    const managed = profile && (await waitForProfile(profile, signal)).managed;
    if (managed && managed.status !== "available") throw managedUnavailable(managed);
    let registration;
    try { registration = JSON.parse(readFileSync(join(agentDir, "server-registration-v1.json"), "utf8")); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw new Error("Shared catalog unavailable. Use Runtime Doctor to inspect this host.");
    }
    if (registration.version !== 1 || registration.agentDir !== agentDir) throw new Error("Invalid canonical runtime registration");
    const client = await connectCatalogClient(agentDir, registration.serverDir, undefined, signal)
        .catch(error => classifyRuntimeConnectionError(error, "catalog-connection"));
    const register = async (setupSignal?: AbortSignal) => {
        const authority = await hostAuthority(agentDir, cwd, socketPathFor(registration.serverDir));
        setupSignal?.throwIfAborted();
        await client.request("runtime_register_catalog", { cwd, sessionId: authority?.sessionId ?? sessionId, authority, projectAccess: projectAccess === false ? "deny" : undefined });
    };
    try {
        const hello = await client.ready;
        verifyRuntimeOwner(managed?.owner, registration.serverDir, hello.instanceId, hello.build?.contentId);
        await waitForCatalogSetup(register(signal), signal);
    } catch (error) { client.close(); throw error; }
    return {
        async get(overlay?: AgentSessionOverrides): Promise<CatalogSnapshot> {
            await register();
            const wire = await client.request("runtime_get_catalog", { overlay });
            return catalogSnapshotFromWire(wire);
        },
        async decision(action: string, scope: Record<string, string>, token?: string, answer?: string) {
            await register();
            return client.request("runtime_supervisor_review", { action, scope, token, answer });
        },
        async sharedReadDiagnosis(verifiedIncident?: string): Promise<{ status: string; incident?: { id: string; recommendation: string } }> {
            await register();
            return client.request("runtime_supervisor_review", { action: "read-health", verifiedIncident });
        },
        async review(scenario: string, action: "begin" | "finish" | "release", token?: string, scopeRevision?: string): Promise<{ status: string; token?: string }> {
            await register();
            return client.request("runtime_supervisor_review", { scenario, action, token, scopeRevision });
        },
        async edit(edit: Record<string, unknown>) { await register(); return client.request("runtime_edit_catalog", edit); },
        async scopedAgents(scope: "user" | "project") { await register(); return client.request("runtime_get_catalog_scope", { scope }); },
        async subscribe(changed: (snapshot: CatalogSnapshot | undefined) => void) {
            await register();
            client.onCatalog(wire => {
                if (wire.status !== "revoked") { changed(catalogSnapshotFromWire(wire)); return; }
                changed(undefined);
                if (!client.closed) void register().then(() => client.request("runtime_subscribe_catalog"))
                    .then(next => changed(catalogSnapshotFromWire(next)), () => changed(undefined));
            });
            return catalogSnapshotFromWire(await client.request("runtime_subscribe_catalog"));
        },
        close: () => client.close(),
    };
}

/** Retry connection establishment only; never replay a Catalog edit or authorization failure. */
export async function connectCatalogClient(agentDir: string, serverDir: string, recover?: (agentDir: string, serverDir: string, timeoutMs?: number, signal?: AbortSignal) => Promise<void>, signal?: AbortSignal): Promise<WorkClient> {
    return connectWorkClient(socketPathFor(serverDir), agentDir, ["runtime-catalog-v1"], {
        signal, timeoutMs: 2500,
        ...(recover && { recover: ({ timeoutMs, signal }: { timeoutMs: number; signal: AbortSignal }) => recover(agentDir, serverDir, timeoutMs, signal) }),
    });
}

/** Cancel an individual wait without revoking a Catalog authority shared with other callers. */
export function waitForCatalogSetup<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return pending;
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
        if (signal.aborted) {
            signal.removeEventListener("abort", abort);
            abort();
        }
    });
}
