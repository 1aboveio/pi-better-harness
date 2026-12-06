import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStartToken } from "./process-identity.mjs";
import { WorkClient, connectWorkClient } from "./shared-work-client.mjs";
import type { AgentSessionOverrides } from "./agent-session-settings.ts";
import { overlayDigest } from "./catalog-overlay.ts";
export { overlayDigest } from "./catalog-overlay.ts";

type HostContext = { cwd: string; isProjectTrusted(): boolean; sessionManager?: { getSessionId?(): string; getLeafId?(): string | null; getSessionFile?(): string | undefined } };
function hostScope(ctx: HostContext, overlay: AgentSessionOverrides) {
    return { cwd: realpathSync(ctx.cwd), sessionId: ctx.sessionManager?.getSessionId?.() ?? `local-${process.pid}`,
        branchId: ctx.sessionManager?.getLeafId?.() ?? "root", projectTrusted: typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted(),
        overlayDigest: overlayDigest(overlay) };
}

/** Issue the existing private host credential on a caller-owned transport. */
export function prepareCatalogHostGrant(agentDir: string, instanceId: string, ctx: HostContext, overlay: AgentSessionOverrides = {}, sessionFile = false) {
    const scope = hostScope(ctx, overlay);
    const root = join(realpathSync(agentDir), "catalog-host-admission");
    mkdirSync(root, { mode: 0o700, recursive: true });
    const stat = lstatSync(root);
    if (!stat.isDirectory() || !isPrivateRuntimePath(root, stat)) throw new Error("Unsafe catalog host admission directory");
    const id = randomUUID(), secret = randomBytes(32).toString("hex"), generation = randomUUID();
    const path = join(root, `${id}.json`), staging = join(root, `.${id}`);
    const authority = { id, secret, generation, cwd: scope.cwd, sessionId: scope.sessionId, branchId: scope.branchId };
    const pidStartTime = processStartToken(process.pid);
    if (!pidStartTime) throw new Error("catalog-host-identity-unavailable");
    try {
        writeFileSync(staging, JSON.stringify({ version: 1, id, generation, serverInstance: instanceId, pid: process.pid, pidStartTime, secretHash: hash(secret), ...scope,
            supervisorSessionFile: sessionFile ? ctx.sessionManager?.getSessionFile?.() : undefined }), { mode: 0o600, flag: "wx" });
        renameSync(staging, path);
    } finally { rmSync(staging, { force: true }); }
    return { path, authority };
}

export function createCatalogHostAdapter() {
    let current: { ctx: HostContext; overlay: () => AgentSessionOverrides } | undefined;
    let live: { client: WorkClient; path: string; key: string; authority: Record<string, unknown> } | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let epoch = 0;
    let pendingConnection: AbortController | undefined;
    let refreshPending = false;
    let admitting: Promise<Record<string, unknown> | undefined> = Promise.resolve(undefined);

    /** Fixed Pi adapter only. Never exposed as a tool or socket issuance operation. */
    function noteCatalogHostContext(ctx: HostContext, overlay: () => AgentSessionOverrides) {
        current = { ctx, overlay };
    }

    function closeCatalogHost() {
        epoch++;
        pendingConnection?.abort(); pendingConnection = undefined;
        clearInterval(timer); timer = undefined;
        if (live) { live.client.close(); rmSync(live.path, { force: true }); live = undefined; }
        current = undefined;
    }

    function catalogHostAuthority(agentDir: string, cwd: string, socketPath: string) {
        admitting = admitting.catch(() => undefined).then(() => admit(agentDir, cwd, socketPath));
        return admitting;
    }
    async function admit(agentDir: string, cwd: string, socketPath: string) {
        const admittedEpoch = epoch;
        if (!current || realpathSync(current.ctx.cwd) !== realpathSync(cwd)) return undefined;
        const ctx = current.ctx;
        const overlay = current.overlay();
        const scope = hostScope(ctx, overlay);
        const key = JSON.stringify([agentDir, socketPath, scope]);
        if (live?.key === key && !live.client.closed) return live.authority;
        if (live) { live.client.close(); rmSync(live.path, { force: true }); live = undefined; }
        const controller = new AbortController();
        pendingConnection = controller;
        const client = await connectWorkClient(socketPath, agentDir, ["runtime-catalog-v1"], { signal: controller.signal })
            .finally(() => { if (pendingConnection === controller) pendingConnection = undefined; });
        let grant: ReturnType<typeof prepareCatalogHostGrant> | undefined;
        try {
            const hello = await client.ready;
            if (epoch !== admittedEpoch || !current) throw new Error("catalog-host-revoked");
            grant = prepareCatalogHostGrant(agentDir, hello.instanceId, ctx, overlay);
            const { authority, path } = grant;
            await client.request("runtime_bind_catalog_host", { authority });
            if (epoch !== admittedEpoch || !current) throw new Error("catalog-host-revoked");
            live = { client, path, key, authority };
            if (!timer) {
                timer = setInterval(() => {
                    if (refreshPending) return;
                    refreshPending = true;
                    void catalogHostAuthority(agentDir, current?.ctx.cwd ?? cwd, socketPath)
                        .catch(() => { if (epoch === admittedEpoch) closeCatalogHost(); })
                        .finally(() => { refreshPending = false; });
                }, 500);
                timer.unref();
            }
            return authority;
        } catch (error) { client.close(); if (grant) rmSync(grant.path, { force: true }); throw error; }
    }
    return { noteCatalogHostContext, closeCatalogHost, catalogHostAuthority };
}
export const { noteCatalogHostContext, closeCatalogHost, catalogHostAuthority } = createCatalogHostAdapter();

function hash(value: string) { return createHash("sha256").update(value).digest("hex"); }
