import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { directRegistry, listMetasForOrigin, onMetaChanged, onSshMetaChanged } from "./registry.js";
import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
import { createBackgroundTaskRuntime } from "./runtime.js";
import { isTerminalStatus, type BackgroundTaskMeta } from "./types.js";
import { currentForegroundSandboxPolicy } from "./sandbox.js";
import { getCallbackBatcher } from "./shared-callback-batcher.js";
import { formatOwnedProcessCleanup } from "./output.js";
import type { ResolvedRuntimeMode, RuntimeFailure } from "./shared-runtime-mode.ts";
import { verifyManagedFallbackState } from "./shared-runtime-fallback-state.ts";

export const DIRECT_LIMIT = "Direct Background Tasks use live-session callbacks. Durable waits, worker continuation and watch_delivery require Managed execution.";
export const DIRECT_CAPABILITIES = { callbacks: true, durableWaits: false, assignmentContinuation: false };

export class DirectPreflightFailure extends Error {
  readonly failure: RuntimeFailure;
  constructor(reason: "unsafe-trust-boundary" | "policy-refused", stage: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.failure = { reason, stage, message, admission: "not-submitted" };
  }
}

function loadPersistedPolicyReader(load = (url: string) => import(url)) {
  const server = createRequire(import.meta.url).resolve("pi-better-server/package.json");
  const module = new URL("src/runtime/domain/sandbox-policy/permission-settings.domain.mjs", pathToFileURL(server));
  return load(module.href);
}

export function createDirectBackgroundFrontend(pi: ExtensionAPI, observeTask?: (task: {
  id: string; sessionId: string; workspace: string; status: string; exitCode?: number | null;
}) => void, load?: Parameters<typeof loadPersistedPolicyReader>[0]) {
  let directory: string | undefined;
  let sshDirectory: string | undefined;
  let offSsh: (() => void) | undefined;
  const sshObservers = new Set<(meta: BackgroundTaskMeta) => void>();
  let sessionId: string | undefined;
  let workspace: string | undefined;
  let observationWorkspace: string | undefined;
  let liveContext: ExtensionContext | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  let policyReader: ReturnType<typeof loadPersistedPolicyReader> | undefined;
  const records = new Map<string, BackgroundTaskMeta>();
  const decisions = new Map<string, { runtimeMode: ResolvedRuntimeMode; fallback?: RuntimeFailure }>();
  const authorize = new AsyncLocalStorage<(() => void) | undefined>();
  const offMeta = onMetaChanged(meta => {
    const storage = directRegistry.getStore();
    if (!meta || !storage || (storage !== directory && storage !== sshDirectory)) return;
    records.set(meta.id, meta);
    if (observeTask && workspace && sessionId && !meta.ssh && !meta.remote) {
      try { observeTask({ id: meta.id, workspace: observationWorkspace ??= realpathSync(workspace), sessionId, status: meta.status, exitCode: meta.lastExitCode }); }
      catch (error) { console.error(`Runtime task observation unavailable for ${meta.id}: ${String(error)}`); }
    }
  });
  const runtime = createBackgroundTaskRuntime(undefined, (origin, event) => {
    getCallbackBatcher(pi).enqueue({ ...event, getSuppressionReason: () => {
      if (!liveContext || closed) return "The Direct Background session closed";
      if (origin?.branchId && !liveContext.sessionManager.getBranch().some(entry => entry.id === origin.branchId)) {
        return "The originating branch is no longer active";
      }
      return event.getSuppressionReason?.();
    } });
  }, {
    assert() { if (closed) throw new Error("The Direct Background session is closing"); },
    prepared() { authorize.getStore()?.(); },
  }, undefined, true);

  function privateDirectory(path: string): void {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || !isPrivateRuntimePath(path, stat)) {
      throw new DirectPreflightFailure("unsafe-trust-boundary", "direct-storage", `Unsafe Direct Background storage at ${path}`);
    }
  }
  function open(context: ExtensionContext): string {
    if (closed) throw new Error("The Direct Background session is closed");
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
      // Pi may create its config root with mode 0755. The root must reject
      // other writers, and the directory holding task data must be private.
      const stat = lstatSync(root);
      if (!stat.isDirectory() || (process.platform === "win32"
        ? !isPrivateRuntimePath(root, stat)
        : stat.uid !== process.getuid?.() || Boolean(stat.mode & 0o022))) {
        throw new DirectPreflightFailure("unsafe-trust-boundary", "direct-storage", `Unsafe Direct Background agent directory at ${root}`);
      }
      const storage = join(root, "background-direct");
      try { mkdirSync(storage, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      privateDirectory(storage);
      const created = mkdtempSync(join(storage, "session-"));
      privateDirectory(created);
      directory = created;
      workspace = context.cwd;
      sessionId = owner;
    }
    return directory;
  }

  function sshStorage(context: ExtensionContext, create: boolean) {
    const owner = context.sessionManager.getSessionId();
    if (!owner || closed) return;
    const key = createHash("sha256").update(JSON.stringify([context.cwd, owner])).digest("hex");
    const path = join(getAgentDir(), `background-ssh-${key}`);
    if (!create && !existsSync(path)) return;
    open(context);
    if (!sshDirectory) {
      if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
      privateDirectory(path);
      sshDirectory = path;
      offSsh = onSshMetaChanged(path, meta => {
        records.set(meta.id, meta);
        for (const notify of sshObservers) {
          try { notify(meta); } catch { /* An observer must not interrupt a task write. */ }
        }
      });
    }
    return sshDirectory;
  }

  function cleanupWarning(meta: BackgroundTaskMeta): string | undefined {
    if (meta.stopError) return meta.stopError;
    const cleanup = meta.ownedProcessCleanup;
    return cleanup && cleanup !== "windows-job-closed" ? formatOwnedProcessCleanup(cleanup) : undefined;
  }

  return {
    runtime,
    onSshChange(notify: (meta: BackgroundTaskMeta) => void) {
      sshObservers.add(notify);
      return () => { sshObservers.delete(notify); };
    },
    restoreSsh(context: ExtensionContext) {
      const storage = sshStorage(context, false);
      if (!storage) return;
      const origin = { cwd: context.cwd, sessionId: context.sessionManager.getSessionId() };
      directRegistry.run(storage, () => {
        for (const meta of listMetasForOrigin(origin)) {
          if (!meta.remote?.managed) continue;
          records.set(meta.id, meta);
          if (meta.status === "running" || (meta.callback !== false && !meta.callbackSentAt && !meta.callbackSuppressedAt)) {
            runtime.resumeRunningTask(pi, meta, () => closed ? undefined : origin);
          }
        }
      });
    },
    async preflight(context: ExtensionContext, signal?: AbortSignal, fallback = false) {
      signal?.throwIfAborted();
      if (fallback) {
        try { await verifyManagedFallbackState(getAgentDir(), new URL("../runtime-client/src/runtime/", import.meta.url)); }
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
        const expected = (key: string) => key === "shell" ? mandatory[key] !== false : mandatory[key] ?? null;
        const actual = (key: string) => key === "shell" ? permissions?.shell !== false : permissions?.[key as keyof typeof permissions] ?? null;
        if (captured?.state !== "enabled" || !permissions?.enabled || Object.keys(mandatory).some(key => expected(key) !== actual(key))) {
          throw new DirectPreflightFailure("policy-refused", "direct-sandbox-policy",
            "Direct Background cannot verify the configured sandbox permissions. Load pi-better-sandbox and refresh the Background tasks profile in /harness-settings sandbox.");
        }
      }
      signal?.throwIfAborted();
      open(context);
    },
    noteParentContext(context: ExtensionContext) { if (!closed) liveContext = context; },
    run<T>(context: ExtensionContext, work: () => T, check?: () => void, managedSsh = false): T {
      const storage = managedSsh ? sshStorage(context, true) : open(context);
      if (!storage) throw new Error("Managed SSH requires a live Pi session");
      return directRegistry.run(storage, () => authorize.run(check, work));
    },
    read<T>(work: () => T, id?: string): T | undefined {
      const storage = id && records.get(id)?.remote?.managed ? sshDirectory : directory;
      return storage && !closed ? directRegistry.run(storage, work) : undefined;
    },
    ownsSsh(id: string) { return !closed && !!records.get(id)?.remote?.managed; },
    owns(id: string) { return !closed && records.has(id); },
    isLocal(id: string) {
      const meta = records.get(id);
      return !closed && !!meta && !meta.ssh && !meta.remote;
    },
    records: () => records.values(),
    decision: (id: string) => decisions.get(id),
    noteDecision(ids: string[], decision: { runtimeMode: ResolvedRuntimeMode; fallback?: RuntimeFailure }) {
      for (const id of ids) decisions.set(id, decision);
    },
    close(context: ExtensionContext) {
      return closing ??= (async () => {
        closed = true;
        offSsh?.();
        sshObservers.clear();
        runtime.suspendScheduledWork();
        if (!directory) { offMeta(); return; }
        const storage = directory;
        const active: BackgroundTaskMeta[] = [];
        const errors: string[] = [];
        for (const meta of records.values()) {
          if (meta.remote?.managed) continue;
          if (!isTerminalStatus(meta.status)) active.push(meta);
          else {
            const warning = cleanupWarning(meta);
            if (warning) errors.push(`${meta.id}: ${warning}`);
          }
        }
        const pending = new Set(active.map(meta => meta.id));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.all(active.map(meta => directRegistry.run(storage, async () => {
              try {
                const result = await runtime.stopTask(pi, meta.id);
                if (!result || !isTerminalStatus(result.status) || meta.remote && meta.remote.session !== "tmux") {
                  throw new Error(result?.stopError ?? "remote or process cleanup could not be verified");
                }
                const warning = cleanupWarning(result);
                if (warning) errors.push(`${meta.id}: ${warning}`);
                pending.delete(meta.id);
              } catch (error) { errors.push(`${meta.id}: ${String(error)}`); }
            }))),
            new Promise<void>(resolve => { timer = setTimeout(resolve, 4_000); }),
          ]);
          if (pending.size || errors.length) {
            const waiting = pending.size ? ` Pending: ${[...pending].join(", ")}.` : "";
            const message = `Direct Background cleanup unconfirmed. Evidence: ${storage}.${waiting} ${errors.join(" ")}`;
            if (context.hasUI) context.ui.notify(message, "warning");
            console.error(message);
          } else {
            try { rmSync(storage, { recursive: true, force: true }); }
            catch (error) { console.error(`Direct Background could not remove ${storage}: ${String(error)}`); }
          }
        } finally {
          // The stop path publishes terminal metadata while shutdown is draining.
          offMeta();
          clearTimeout(timer);
          records.clear();
          decisions.clear();
        }
      })();
    },
  };
}

export type DirectBackgroundFrontend = ReturnType<typeof createDirectBackgroundFrontend>;
