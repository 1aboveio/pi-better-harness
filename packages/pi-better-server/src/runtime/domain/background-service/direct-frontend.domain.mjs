// Generated fixed launch domain from packages/pi-better-background-tasks/src/direct-frontend.ts. Do not edit directly.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { directRegistry, listMetasForOrigin, onMetaChanged, onSshMetaChanged } from "./registry.domain.mjs";
import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
import { createBackgroundTaskRuntime } from "./runtime.domain.mjs";
import { isTerminalStatus } from "./types.domain.mjs";
import { currentForegroundSandboxPolicy } from "./sandbox.domain.mjs";
import { getCallbackBatcher } from "./shared-callback-batcher.domain.mjs";
import { formatOwnedProcessCleanup } from "./output.domain.mjs";
import { verifyManagedFallbackState } from "./shared-runtime-fallback-state.domain.mjs";
export const DIRECT_LIMIT = "Direct Background Tasks use live-session callbacks. Durable waits, worker continuation and watch_delivery require Managed execution.";
export const DIRECT_CAPABILITIES = { callbacks: true, durableWaits: false, assignmentContinuation: false };
export class DirectPreflightFailure extends Error {
    failure;
    constructor(reason, stage, message, options) {
        super(message, options);
        this.failure = { reason, stage, message, admission: "not-submitted" };
    }
}
function loadPersistedPolicyReader(load = (url) => import(url)) {
    const server = createRequire(import.meta.url).resolve("pi-better-server/package.json");
    const module = new URL("src/runtime/domain/sandbox-policy/permission-settings.domain.mjs", pathToFileURL(server));
    return load(module.href);
}
export function createDirectBackgroundFrontend(pi, observeTask, load) {
    let directory;
    let sshDirectory;
    let offSsh;
    const sshObservers = new Set();
    let sessionId;
    let workspace;
    let observationWorkspace;
    let liveContext;
    let closed = false;
    let closing;
    let policyReader;
    const records = new Map();
    const decisions = new Map();
    const authorize = new AsyncLocalStorage();
    const offMeta = onMetaChanged(meta => {
        const storage = directRegistry.getStore();
        if (!meta || !storage || (storage !== directory && storage !== sshDirectory))
            return;
        records.set(meta.id, meta);
        if (observeTask && workspace && sessionId && !meta.ssh && !meta.remote) {
            try {
                observeTask({ id: meta.id, workspace: observationWorkspace ??= realpathSync(workspace), sessionId, status: meta.status, exitCode: meta.lastExitCode });
            }
            catch (error) {
                console.error(`Runtime task observation unavailable for ${meta.id}: ${String(error)}`);
            }
        }
    });
    const runtime = createBackgroundTaskRuntime(undefined, (origin, event) => {
        getCallbackBatcher(pi).enqueue({ ...event, getSuppressionReason: () => {
                if (!liveContext || closed)
                    return "The Direct Background session closed";
                if (origin?.branchId && !liveContext.sessionManager.getBranch().some(entry => entry.id === origin.branchId)) {
                    return "The originating branch is no longer active";
                }
                return event.getSuppressionReason?.();
            } });
    }, {
        assert() { if (closed)
            throw new Error("The Direct Background session is closing"); },
        prepared() { authorize.getStore()?.(); },
    }, undefined, true);
    function privateDirectory(path) {
        const stat = lstatSync(path);
        if (!stat.isDirectory() || !isPrivateRuntimePath(path, stat)) {
            throw new DirectPreflightFailure("unsafe-trust-boundary", "direct-storage", `Unsafe Direct Background storage at ${path}`);
        }
    }
    function open(context) {
        if (closed)
            throw new Error("The Direct Background session is closed");
        const owner = context.sessionManager.getSessionId();
        if (!owner || (sessionId && (sessionId !== owner || workspace !== context.cwd))) {
            throw new Error("Direct Background tasks require the owning live session");
        }
        liveContext = context;
        if (!directory) {
            const configuredRoot = getAgentDir();
            if (lstatSync(configuredRoot).isSymbolicLink()) {
                throw new DirectPreflightFailure("unsafe-trust-boundary", "direct-storage", `Unsafe Direct Background agent directory alias at ${configuredRoot}`);
            }
            const root = realpathSync(configuredRoot);
            const stat = lstatSync(root);
            if (!stat.isDirectory() || (process.platform === "win32"
                ? !isPrivateRuntimePath(root, stat)
                : stat.uid !== process.getuid?.() || Boolean(stat.mode & 0o022))) {
                throw new DirectPreflightFailure("unsafe-trust-boundary", "direct-storage", `Unsafe Direct Background agent directory at ${root}`);
            }
            const storage = join(root, "background-direct");
            try {
                mkdirSync(storage, { mode: 0o700 });
            }
            catch (error) {
                if (error.code !== "EEXIST")
                    throw error;
            }
            privateDirectory(storage);
            const created = mkdtempSync(join(storage, "session-"));
            privateDirectory(created);
            directory = created;
            workspace = context.cwd;
            sessionId = owner;
        }
        return directory;
    }
    function sshStorage(context, create) {
        const owner = context.sessionManager.getSessionId();
        if (!owner || closed)
            return;
        const key = createHash("sha256").update(JSON.stringify([context.cwd, owner])).digest("hex");
        const path = join(getAgentDir(), `background-ssh-${key}`);
        if (!create && !existsSync(path))
            return;
        open(context);
        if (!sshDirectory) {
            if (create)
                mkdirSync(path, { recursive: true, mode: 0o700 });
            privateDirectory(path);
            sshDirectory = path;
            offSsh = onSshMetaChanged(path, meta => {
                records.set(meta.id, meta);
                for (const notify of sshObservers) {
                    try {
                        notify(meta);
                    }
                    catch { }
                }
            });
        }
        return sshDirectory;
    }
    function cleanupWarning(meta) {
        if (meta.stopError)
            return meta.stopError;
        const cleanup = meta.ownedProcessCleanup;
        return cleanup && cleanup !== "windows-job-closed" ? formatOwnedProcessCleanup(cleanup) : undefined;
    }
    return {
        runtime,
        onSshChange(notify) {
            sshObservers.add(notify);
            return () => { sshObservers.delete(notify); };
        },
        restoreSsh(context) {
            const storage = sshStorage(context, false);
            if (!storage)
                return;
            const origin = { cwd: context.cwd, sessionId: context.sessionManager.getSessionId() };
            directRegistry.run(storage, () => {
                for (const meta of listMetasForOrigin(origin)) {
                    if (!meta.remote?.managed)
                        continue;
                    records.set(meta.id, meta);
                    if (meta.status === "running" || (meta.callback !== false && !meta.callbackSentAt && !meta.callbackSuppressedAt)) {
                        runtime.resumeRunningTask(pi, meta, () => closed ? undefined : origin);
                    }
                }
            });
        },
        async preflight(context, signal, fallback = false) {
            signal?.throwIfAborted();
            if (fallback) {
                try {
                    await verifyManagedFallbackState(getAgentDir(), new URL("../runtime-client/src/runtime/", import.meta.url));
                }
                catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    throw new DirectPreflightFailure("unsafe-trust-boundary", "shared-runtime-state", message, { cause: error });
                }
            }
            const { readPermissionSettings } = await (policyReader ??= loadPersistedPolicyReader(load));
            const mandatory = readPermissionSettings({ agentDir: getAgentDir }).background;
            const captured = currentForegroundSandboxPolicy(pi);
            if (mandatory.enabled && captured?.state !== "failed" && captured?.state !== "unavailable") {
                const permissions = captured?.permissions;
                const expected = (key) => key === "shell" ? mandatory[key] !== false : mandatory[key] ?? null;
                const actual = (key) => key === "shell" ? permissions?.shell !== false : permissions?.[key] ?? null;
                if (captured?.state !== "enabled" || !permissions?.enabled || Object.keys(mandatory).some(key => expected(key) !== actual(key))) {
                    throw new DirectPreflightFailure("policy-refused", "direct-sandbox-policy", "Direct Background cannot verify the configured sandbox permissions. Load pi-better-sandbox and refresh the Background tasks profile in /harness-settings sandbox.");
                }
            }
            signal?.throwIfAborted();
            open(context);
        },
        noteParentContext(context) { if (!closed)
            liveContext = context; },
        run(context, work, check, managedSsh = false) {
            const storage = managedSsh ? sshStorage(context, true) : open(context);
            if (!storage)
                throw new Error("Managed SSH requires a live Pi session");
            return directRegistry.run(storage, () => authorize.run(check, work));
        },
        read(work, id) {
            const storage = id && records.get(id)?.remote?.managed ? sshDirectory : directory;
            return storage && !closed ? directRegistry.run(storage, work) : undefined;
        },
        ownsSsh(id) { return !closed && !!records.get(id)?.remote?.managed; },
        owns(id) { return !closed && records.has(id); },
        isLocal(id) {
            const meta = records.get(id);
            return !closed && !!meta && !meta.ssh && !meta.remote;
        },
        records: () => records.values(),
        decision: (id) => decisions.get(id),
        noteDecision(ids, decision) {
            for (const id of ids)
                decisions.set(id, decision);
        },
        close(context) {
            return closing ??= (async () => {
                closed = true;
                offSsh?.();
                sshObservers.clear();
                runtime.suspendScheduledWork();
                if (!directory) {
                    offMeta();
                    return;
                }
                const storage = directory;
                const active = [];
                const errors = [];
                for (const meta of records.values()) {
                    if (meta.remote?.managed)
                        continue;
                    if (!isTerminalStatus(meta.status))
                        active.push(meta);
                    else {
                        const warning = cleanupWarning(meta);
                        if (warning)
                            errors.push(`${meta.id}: ${warning}`);
                    }
                }
                const pending = new Set(active.map(meta => meta.id));
                let timer;
                try {
                    await Promise.race([
                        Promise.all(active.map(meta => directRegistry.run(storage, async () => {
                            try {
                                const result = await runtime.stopTask(pi, meta.id);
                                if (!result || !isTerminalStatus(result.status) || meta.remote && meta.remote.session !== "tmux") {
                                    throw new Error(result?.stopError ?? "remote or process cleanup could not be verified");
                                }
                                const warning = cleanupWarning(result);
                                if (warning)
                                    errors.push(`${meta.id}: ${warning}`);
                                pending.delete(meta.id);
                            }
                            catch (error) {
                                errors.push(`${meta.id}: ${String(error)}`);
                            }
                        }))),
                        new Promise(resolve => { timer = setTimeout(resolve, 4_000); }),
                    ]);
                    if (pending.size || errors.length) {
                        const waiting = pending.size ? ` Pending: ${[...pending].join(", ")}.` : "";
                        const message = `Direct Background cleanup unconfirmed. Evidence: ${storage}.${waiting} ${errors.join(" ")}`;
                        if (context.hasUI)
                            context.ui.notify(message, "warning");
                        console.error(message);
                    }
                    else {
                        try {
                            rmSync(storage, { recursive: true, force: true });
                        }
                        catch (error) {
                            console.error(`Direct Background could not remove ${storage}: ${String(error)}`);
                        }
                    }
                }
                finally {
                    offMeta();
                    clearTimeout(timer);
                    records.clear();
                    decisions.clear();
                }
            })();
        },
    };
}
