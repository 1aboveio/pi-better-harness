import { effectiveBackgroundPolicy } from './background-policy.ts';
import { existsSync, mkdirSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { acquireMutationStore } from "./mutation-store.ts";
import { type SharedBackground } from "./shared-background.ts";
import { isPrivateRuntimePath } from "./windows-native.ts";
// @ts-expect-error Generated canonical Subagent process identity implementation.
import { sharedProcessStartToken } from "./domain/subagents/process-identity.mjs";
// @ts-expect-error Generated canonical Subagent storage paths.
import { sharedTaskWorkspaceRoot } from "./domain/session-store.mjs";

/** One bounded control pass per cooperating host, independent of query clients. */
export function openSharedSubagentLaunch(shared: SharedBackground, store: any, generationLease: number | undefined, sdkMain: string) {
  const owner = { ...shared.owner, start: sharedProcessStartToken(process.pid) };
  if (!owner.start) throw new Error("coordination-compatibility: shared Subagent host identity unavailable");
  const executionOwnerAbsent = (writer: typeof shared.owner) => {
    try { process.kill(writer.pid, 0); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    const start = sharedProcessStartToken(writer.pid);
    return Boolean(writer.start && start && start !== writer.start);
  };
  // Check the fixed write roots as well as the namespace itself. A private
  // parent alone does not make an existing alias into legacy state private.
  const paths = ["subagents", "durable", "subagent-launch-admission",
    ...["runs", "task-runtime", "by-parent", "by-parent-active", "by-origin", "labels", "retained"].map(name => join("subagents", name)),
    ...["sessions", "attempts", "session-state", "results", "conversation-leases", "workspaces"].map(name => join("durable", name)),
  ].map(name => join(shared.root, name));
  paths.push(sharedTaskWorkspaceRoot(shared.root));
  const identity = (path: string) => {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || realpathSync(path) !== path || !isPrivateRuntimePath(path, stat))
      throw new Error("coordination-compatibility: shared Subagents require private state directories");
    return `${stat.dev}:${stat.ino}`;
  };
  const identities = paths.map(path => {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    return identity(path);
  });
  const verify = () => {
    shared.verify();
    if (paths.some((path, index) => identity(path) !== identities[index])) throw new Error("Shared Subagent state changed");
  };
  const journal = store.sharedSubagentLaunchJournal();
  let adapter: Promise<{ host: any; inScope<T>(fn: () => T): T }> | undefined;
  let maintenancePasses = 0;
  let activeReads = 0;
  const tick = () => {
    try {
      verify();
      maintenancePasses++;
      const active = journal.active();
      activeReads++;
      const gone = new Map<string, boolean>();
      const absent = (owner: typeof shared.owner) => {
        const key = JSON.stringify(owner);
        if (!gone.has(key)) gone.set(key, executionOwnerAbsent(owner));
        return gone.get(key)!;
      };
      for (const { owner, key, writer, id } of active) {
        if (writer.instance === shared.owner.instance && id && adapter) {
          void adapter.then(({ host, inScope }) => inScope(() => host.maintainShared(id))).catch(() => {});
        } else if (absent(writer)) journal.recover(owner, key, id, executionOwnerAbsent);
      }
    } catch { /* The next pass retries read contention without repeating a claimed stop. */ }
  };
  const timer = setInterval(tick, 500);
  timer.unref();
  return {
    async handle(command: Record<string, unknown>) {
      verify();
      adapter ??= (async () => {
        const versionPath = "./domain/subagents/managed-node-version.mjs";
        const { assertManagedSubagentNode } = await import(versionPath);
        assertManagedSubagentNode();
        const modulePath = "./domain/subagents/managed-launch-host.domain.mjs";
        const scopePath = "./domain/subagents/session-store.domain.mjs";
        const { ManagedSubagentHost } = await import(modulePath);
        const { sharedSubagentStorage } = await import(scopePath);
        const inScope = <T>(fn: () => T): T => sharedSubagentStorage.run(shared.root, fn);
        const host = inScope(() => new ManagedSubagentHost(shared.root, shared.owner.instance, undefined, store,
          undefined, undefined, undefined, undefined, { journal, owner, path: shared.database, verify, generationLease, sdkMain }));
        return { host, inScope };
      })();
      const { host, inScope } = await adapter;
      return inScope(() => host.handle(command));
    },
    metrics: () => ({ maintenancePasses, activeReads }),
    async close() {
      clearInterval(timer);
      const opened = await adapter?.catch(() => undefined);
      if (opened) await opened.inScope(() => opened.host.close());
    },
  };
}

export function hasSubagentManagement(root: string): boolean {
  const path = join(root, "operation-coordinator.sqlite");
  if (!existsSync(path)) return false;
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='subagent_management'").get()
      && !!db.prepare("SELECT 1 FROM subagent_management WHERE singleton=1").get();
  }
  finally { db.close(); }
}

/** Fixed bundled domain adapter. No client module paths reach this boundary. */
export async function createSubagentLaunch(root: string, instance: string, catalog: unknown, verificationMs = 30000) {
  const versionPath = "./domain/subagents/managed-node-version.mjs";
  const { assertManagedSubagentNode } = await import(versionPath);
  assertManagedSubagentNode();
  const path = "./domain/subagents/managed-launch-host.domain.mjs";
  const { ManagedSubagentHost } = await import(path);
  const lease = acquireMutationStore(root);
  let host: any;
  try {
    const servicePath = "./domain/background-service/observed-waits.domain.mjs";
    const { createObservedWaitHost } = await import(servicePath);
    const permissionPath = "./domain/sandbox-policy/permission-settings.domain.mjs";
    const { readPermissionSettings } = await import(permissionPath);
    const toolsPath = "./domain/background-service/tools.domain.mjs";
    const runtimePath = "./domain/background-service/runtime.domain.mjs";
    const { registerTools } = await import(toolsPath);
    const { createBackgroundTaskRuntime } = await import(runtimePath);
    const registryPath = './domain/background-service/registry.domain.mjs';
    const { readMeta } = await import(registryPath);
    const sandboxPath="./domain/background-service/sandbox.domain.mjs";
    const sandbox=await import(sandboxPath);
    host = new ManagedSubagentHost(root, instance, catalog, lease.store, (pi: any) => {
      const service = createObservedWaitHost(pi, { sharedStore: lease.store, storePath: join(root, "operation-coordinator.sqlite"), serverOwnedResults: true, pollMs: 0,
        enterControl: () => lease.budget.enter("control"), verificationMs,
        prepareWorkerPolicy(run:any){
          const resolve=()=>{
            const attempt=lease.store.subagentLaunchJournal().attempt(run.runId);
            if(!attempt?.launchAuthority)throw new Error('permission-unavailable: captured worker launch authority missing');
            const saved=attempt.launchAuthority.permissions;
            const captured=saved?.backgroundPolicy ?? (saved?.subagentPermissions?{state:saved.subagentPermissions.enabled?'enabled':'inactive',permissions:saved.subagentPermissions}:undefined);
            return effectiveBackgroundPolicy(captured,readPermissionSettings({agentDir:()=>root}).background,run.workspace) ?? {state:'inactive'};
          };
          const workerPolicy=resolve();sandbox.clearForegroundSandboxPolicy(pi);
          pi.events.emit('pi-better-sandbox:policy',{...workerPolicy,background:workerPolicy});
          const expected=JSON.stringify(workerPolicy);
          return ()=>{if(JSON.stringify(resolve())!==expected)throw new Error('permission-unavailable: Background policy changed before worker dispatch');};
        }
      });
      const runtime = createBackgroundTaskRuntime(undefined, undefined, undefined,
        (kind: string, id: string, work: () => unknown, dueAt?: number) => {
          const origin = readMeta(id)?.callbackOrigin;
          return lease.budget.scheduleSource(`legacy-${kind}`, id, work, JSON.stringify([origin?.cwd ?? root, origin?.sessionId ?? null]), dueAt);
        });
      registerTools(pi, runtime, () => undefined);
      const close = service.close.bind(service);
      service.close = () => { try { close(); } finally { runtime.suspendScheduledWork(); } };
      return service;
    }, () => readPermissionSettings({ agentDir: () => root }), verificationMs, () => lease.budget.enter("control"));
    await host.recover();
    const close = host.close.bind(host);
    host.close = async () => {
      try { await close(); } finally { lease.release(); }
    };
    return host;
  } catch (error) {
    try { await host?.close(); } finally { lease.release(); }
    throw error;
  }
}
