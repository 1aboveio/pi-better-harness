import { effectiveBackgroundPolicy } from './background-policy.ts';
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { acquireMutationStore } from "./mutation-store.ts";
import { sharedDirectoryIdentity, type SharedBackground } from "./shared-background.ts";
import { windowsExecutionOwnerStatus } from "./windows-native.ts";
import type { EmbeddedSubagentRecipient } from "../../../harness-settings/runtime-profile.ts";
import type { SharedSubagentLaunchJournal, SharedSubagentOwner } from "../../../operation-coordinator/src/shared-subagent-launch.ts";
// @ts-expect-error Generated canonical coordinator implementation.
import { sameSharedSubagentWriter, sharedSubagentOwnerKey } from "./domain/coordinator/src/shared-subagent-launch.mjs";
// @ts-expect-error Generated canonical Subagent process identity implementation.
import { sharedProcessStartToken } from "./domain/subagents/process-identity.mjs";
// @ts-expect-error Generated canonical Subagent storage paths.
import { sharedTaskWorkspaceRoot } from "./domain/session-store.mjs";

/** Check admission up front. The host drives recovery and opens the launch adapter on demand. */
export function prepareSharedSubagentLaunch(shared: SharedBackground, store: any, generationLease: number | undefined, sdkMain: string, ordinary: boolean) {
  const owner = { ...shared.owner, start: sharedProcessStartToken(process.pid) };
  if (!owner.start) throw new Error("coordination-compatibility: shared Subagent host identity unavailable");
  const executionOwnerAbsent = (writer: SharedSubagentOwner) => {
    if (!Number.isSafeInteger(writer.pid) || writer.pid <= 0) return false;
    if (process.platform === "win32") return windowsExecutionOwnerStatus(writer.pid, writer.start) === "absent";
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
  const identity = (path: string) => sharedDirectoryIdentity(path, "shared Subagents require private state directories", true);
  const identities = paths.map(identity);
  const verify = (create = false) => {
    shared.verify();
    for (const [index, path] of paths.entries()) {
      let current = identity(path);
      if (identities[index] !== undefined && current !== identities[index]) throw new Error("Shared Subagent state changed");
      if (!current && create) {
        try { mkdirSync(path, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        current = identity(path);
        if (!current) throw new Error("Shared Subagent state changed");
      }
      identities[index] = current;
    }
  };
  const journal: SharedSubagentLaunchJournal = store.sharedSubagentLaunchJournal();
  let recipient: EmbeddedSubagentRecipient | undefined;
  let cachedScope: ReturnType<EmbeddedSubagentRecipient["scope"]>;
  let cachedOwners: string[] = [];
  let branches = new Map<string, string>();
  let published: Map<string, string> | undefined;
  const recipientOwners = (current: EmbeddedSubagentRecipient) => {
    const scope = recipient === current && current.scope();
    if (!scope) {
      cachedScope = undefined;
      cachedOwners = [];
      branches.clear();
      return cachedOwners;
    }
    if (cachedScope !== scope) {
      cachedScope = scope;
      cachedOwners = scope.branchIds.map(branchId => sharedSubagentOwnerKey({ ...scope, branchId }));
      branches = new Map(cachedOwners.map((key, index) => [key, scope.branchIds[index]!]));
    }
    return cachedOwners;
  };
  // Only the native recipient can see this branch. Never open general-purpose
  // snapshot access to the shared namespace for an Embedded client.
  function publishActivity(current: EmbeddedSubagentRecipient, active: ReturnType<SharedSubagentLaunchJournal["activeForOwners"]>) {
    if (!current.activity) return;
    const visible = new Map<string, string>();
    for (const { owner, id } of active) {
      const branchId = branches.get(owner);
      if (id && branchId) visible.set(id, branchId);
    }
    const previous = published;
    if (previous?.size === visible.size && [...visible].every(([id, branch]) => previous.get(id) === branch)) return;
    if (visible.size) verify();
    const accepted = current.activity(Array.from(visible, ([id, branchId]) => ({ id, branchId })));
    published = accepted ? visible : undefined;
  }
  function refreshActivity() {
    const current = recipient;
    if (!current?.activity) return;
    const owners = recipientOwners(current);
    publishActivity(current, owners.length ? journal.activeForOwners(owners) : []);
  }
  let adapter: Promise<{ host: any; inScope<T>(fn: () => T): T }> | undefined;
  let closing: Promise<void> | undefined;
  let commands = 0;
  let retryAt = 0;
  let failure: unknown;
  let localTimer: NodeJS.Timeout | undefined;
  let closed = false;
  const counters = { inspectionPolls: 0, claimAttempts: 0, claimWaitMs: 0, inspectionClaims: 0,
    activeReads: 0, writerChecks: 0, safetyRechecks: 0, maintenancePasses: 0 };
  const inspectShared = () => {
    counters.inspectionPolls++;
    if (!journal.inspectionDue()) return;
    counters.claimAttempts++;
    const started = performance.now();
    let token;
    try { token = journal.claimInspection(verify); }
    finally { counters.claimWaitMs += performance.now() - started; }
    if (!token) return;
    counters.inspectionClaims++;
    const active = journal.inspectionSlots(token);
    if (!active) return;
    counters.activeReads++;
    const gone = new Map<string, boolean>();
    for (const slot of active) {
      const writer = slot.writer;
      if (sameSharedSubagentWriter(writer, owner)) continue;
      const key = JSON.stringify([writer.instance, writer.pid, writer.start]);
      if (!gone.has(key)) {
        counters.writerChecks++;
        gone.set(key, executionOwnerAbsent(writer));
      }
      if (gone.get(key)) journal.recoverInspectionSlot(token, slot, verify, candidate => {
        counters.safetyRechecks++;
        return executionOwnerAbsent(candidate);
      });
    }
  };
  function scheduleLocal() {
    if (!closed && !localTimer && (adapter || commands)) localTimer = setTimeout(maintainLocal, 500).unref();
  }
  function maintainLocal() {
    localTimer = undefined;
    counters.maintenancePasses++;
    try {
      const previous = adapter;
      if (!previous) return;
      verify();
      const owned = journal.ownedSlots(owner);
      if (!commands && !owned.length) {
        adapter = undefined;
        closing = previous.then(({ host, inScope }) => inScope(() => host.close())).catch(error => { failure = error; })
          .finally(() => { closing = undefined; });
        return;
      }
      for (const id of owned) if (id) {
        void previous.then(({ host, inScope }) => inScope(() => host.maintainShared(id))).catch(() => {});
      }
    } catch { /* failed ownership reads leave the adapter available for retry */ }
    finally { scheduleLocal(); }
  }
  function pollRecipient() {
    const current = recipient;
    if (!current) return;
    const owners = recipientOwners(current);
    if (current.activity) publishActivity(current, owners.length ? journal.activeForOwners(owners) : []);
    if (owners.length) {
      current.reconcile((id, entry) => { verify(); journal.receiptNotification(id, owners, entry); });
      for (const { id, label, outcome } of journal.pendingNotifications(owners)) {
        current.enqueue({ id, label, status: outcome, claim() {
          verify();
          return journal.claimNotification(id, recipientOwners(current));
        } });
      }
    }
  }
  async function openAdapter() {
    scheduleLocal();
    if (closing) await closing;
    if (Date.now() < retryAt) throw failure;
    return adapter ??= (async () => {
      verify(true);
      const { assertManagedSubagentNode } = await import("./domain/subagents/managed-node-version.mjs" as string);
      assertManagedSubagentNode();
      const { ManagedSubagentHost } = await import("./domain/subagents/managed-launch-host.domain.mjs" as string);
      const { sharedSubagentStorage } = await import("./domain/subagents/session-store.domain.mjs" as string);
      const { readPermissionSettings } = await import("./domain/sandbox-policy/permission-settings.domain.mjs" as string);
      const inScope = <T>(fn: () => T): T => sharedSubagentStorage.run(shared.root, fn);
      const host = inScope(() => new ManagedSubagentHost(shared.root, shared.owner.instance, undefined, store,
        undefined, () => readPermissionSettings({ agentDir: () => shared.agentDir }), undefined, undefined,
        { journal, owner, path: shared.database, agentDir: shared.agentDir, verify: () => verify(), generationLease, sdkMain, ordinary }));
      failure = undefined;
      return { host, inScope };
    })().catch(error => {
      adapter = undefined;
      failure = error;
      retryAt = Date.now() + 1000;
      throw error;
    });
  }
  return {
    inspectShared,
    pollRecipient,
    async supervision(): ReturnType<import("./supervisor-investigation.ts").InvestigationSources["launch"]> {
      commands++;
      const { host, inScope } = await openAdapter().catch(error => { commands--; throw error; });
      let released = false;
      return {
        launchSupervision: input => inScope(() => host.launchSupervision(input)),
        reconcileSupervision: scope => inScope(() => host.reconcileSupervision(scope)),
        readSupervisionStatus: (scope, id) => inScope(() => host.readSupervisionStatus(scope, id)),
        readSupervisionResult: (scope, id) => inScope(() => host.readSupervisionResult(scope, id)),
        stopSupervision: (scope, id) => inScope(() => host.stopSupervision(scope, id)),
        release() { if (!released) { released = true; commands--; } },
      };
    },
    attachRecipient(current: EmbeddedSubagentRecipient) {
      recipient = current;
      published = undefined;
      try { refreshActivity(); } catch { /* retain the recipient for retry on the next tick */ }
      return () => {
        if (recipient !== current) return;
        recipient = cachedScope = undefined;
        cachedOwners = [];
        branches.clear();
        published = undefined;
      };
    },
    async handle(command: Record<string, unknown>) {
      commands++;
      try {
        const { host, inScope } = await openAdapter();
        const result = await inScope(() => host.handle(command));
        // A Goal can check for work before the next maintenance pass.
        // Observation failure must never turn an accepted launch into a retry.
        try { refreshActivity(); } catch { /* retry on the next tick */ }
        return result;
      } finally { commands--; }
    },
    status: () => failure === undefined ? { state: adapter ? "active" : "prepared" } : { state: "failed", reason: String(failure) },
    metrics: () => ({ ...counters }),
    async close() {
      closed = true;
      clearTimeout(localTimer);
      recipient = undefined;
      await closing;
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
