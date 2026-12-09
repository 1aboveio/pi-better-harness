import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { threadId } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { createBackgroundTools } from "./background-tools.ts";
import { RuntimeCancellation } from "./cancellation.ts";
import { createLocalWorkClient } from "./local-client.ts";
import { acquireMutationStore, mutationStoreMetrics } from "./mutation-store.ts";
import { WorkQueryExecutor } from "./query-executor.ts";
import { RuntimeResultSupervision } from "./result-supervision.ts";
import { runtimeTemporaryNames } from "./root.ts";
import { isPrivateRuntimePath } from "./windows-native.ts";
import { executionOwnerStatus, openSharedBackground, type ExecutionOwner, type SharedBackground, type SharedBackgroundStage } from "./shared-background.ts";
import { CatalogAdmission } from "./catalog-admission.ts";
import { SUPERVISOR_RECIPIENT_COMMAND, SupervisorRecipientRuntime, type CurrentSupervisorReview, type SupervisorWake } from "./supervisor-recipient.ts";
import { supervisorEventRuntime } from "./supervisor-events.ts";
import { SERVER_VERSION } from "../version.ts";
import { openSharedSubagentLaunch } from "./subagent-launch.ts";
import { resolveSharedSdkMain } from "./domain/subagents/shared-sdk-main.ts";
import { readSupervisorSettings, SupervisorAdmission } from "./supervisor-admission.ts";
import { acceptSupervisorConsoleGrant } from "./supervisor-console-admission.ts";
import { supervisorReviewControl } from "./supervisor-review-control.ts";

const capabilities = ["runtime-state-v1", "runtime-subscriptions-v1", "runtime-background-state-v1",
  "runtime-background-execution-v1", "runtime-background-admission-v2", "runtime-cancellation-v1", "runtime-result-supervision-v1"];
const reads = new Set(["runtime_get_snapshot", "runtime_subscribe", "runtime_unsubscribe", "runtime_get_metrics"]);
const cancellationCommands = new Set(["runtime_cancellation_status", "runtime_cancel_task", "runtime_query_cancellation"]);

/** Bounded foreground host. Only fresh, isolated POSIX state is supported by this probe. */
export function startEmbeddedProbe(agentDirectory: string, log = (_message: string) => {}) {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Embedded probe requires macOS or Linux");
  const agentDir = realpathSync(getAgentDir());
  const temporary = realpathSync(tmpdir());
  if (agentDirectory !== agentDir || dirname(agentDir) !== temporary || process.env.PI_SUBAGENT_DURABLE_DIR) {
    throw new Error("Embedded probe requires its own agent directory inside a private temporary directory");
  }
  for (const directory of [agentDir, temporary]) {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || !isPrivateRuntimePath(directory, stat)) throw new Error("Embedded probe requires private state directories");
  }
  if (["server-registration-v1.json", "operation-coordinator.sqlite", "subagents", "background-tool-admission"].some(name => existsSync(join(agentDir, name)))
      || runtimeTemporaryNames.some(name => existsSync(join(temporary, name)))) throw new Error("Embedded probe requires fresh task state");
  mkdirSync(join(agentDir, "embedded-wave-0"), { mode: 0o700 });
  return startEmbedded(agentDir, randomUUID(), log);
}

/** Shared local Background execution for cooperating process-local hosts. */
export async function startSharedEmbeddedBackground(agentDirectory: string, options: {
  log?: (message: string) => void;
  onStage?: (stage: SharedBackgroundStage) => void;
  currentSupervisorReview?: CurrentSupervisorReview;
  generationLease?: number;
  sharedSubagents?: boolean;
  ordinarySubagents?: boolean;
} = {}) {
  // Capture the foreground SDK before startup or a later launch crosses an await.
  let sharedSubagentSdkMain: string | undefined;
  let sharedSubagentRefusal: string | undefined;
  try { if (options.sharedSubagents) sharedSubagentSdkMain = resolveSharedSdkMain(); }
  catch (error) {
    if (!options.ordinarySubagents) throw error;
    sharedSubagentRefusal = String(error);
  }
  const agentDir = realpathSync(getAgentDir());
  if (agentDirectory !== agentDir || lstatSync(getAgentDir()).isSymbolicLink()) throw new Error("Shared Embedded Background requires the actual Pi agent directory");
  const instance = randomUUID();
  const shared = openSharedBackground(agentDir, instance, options.onStage);
  const deadline = performance.now() + 1000;
  for (;;) {
    shared.verify();
    let lease: ReturnType<typeof acquireMutationStore>;
    try { lease = acquireMutationStore(shared.root, true); }
    catch (error) {
      const busy = (error as NodeJS.ErrnoException).code === "store-busy" || /database is locked/.test(String(error));
      if (!busy || performance.now() >= deadline) throw error;
      await delay(20);
      continue;
    }
    try { shared.activate(); }
    catch (error) { lease.release(); throw error; }
    return startEmbedded(shared.root, instance, options.log ?? (() => {}), shared, lease, options.currentSupervisorReview, options.generationLease,
      sharedSubagentSdkMain, options.ordinarySubagents, sharedSubagentRefusal);
  }
}

function startEmbedded(root: string, instance: string, log: (message: string) => void, shared?: SharedBackground,
  lease = acquireMutationStore(root), currentSupervisorReview?: CurrentSupervisorReview, generationLease?: number,
  sharedSubagentSdkMain?: string, ordinarySubagents = false, sharedSubagentRefusal?: string) {
  const ports: Map<string, unknown> = (globalThis as any)[Symbol.for("pi-better-server:result-supervision-ports-v1")] ??= new Map();
  if (ports.has(root)) {
    lease.release();
    throw new Error("An Embedded host already owns this namespace in this Pi process");
  }
  let work: WorkQueryExecutor;
  let subagents: ReturnType<typeof openSharedSubagentLaunch> | undefined;
  try {
    if (shared && sharedSubagentSdkMain) {
      try { subagents = openSharedSubagentLaunch(shared, lease.store, generationLease, sharedSubagentSdkMain, ordinarySubagents); }
      catch (error) {
        if (!ordinarySubagents) throw error;
        sharedSubagentRefusal = String(error);
      }
    }
    work = new WorkQueryExecutor(root, instance, { logWatchdog: log, budgetBuffer: lease.budget.buffer,
      modelOptions: shared && { coordinatorPath: shared.database, processLocalIndexes: true, supervisorDirectory: shared.supervisorDirectory,
        baseDir: join(root, "subagents"), durableDir: join(root, "durable") } });
  } catch (error) {
    void Promise.resolve(subagents?.close()).finally(lease.release);
    throw error;
  }
  let background: ReturnType<typeof createBackgroundTools> | undefined;
  let cancellation: RuntimeCancellation | undefined;
  let supervision: RuntimeResultSupervision | undefined;
  let stopping: Promise<void> | undefined;
  const requests = new Set<Promise<unknown>>();
  let catalogAdmission: CatalogAdmission | undefined, recipient: SupervisorRecipientRuntime | undefined;
  let supervisorEvents: ReturnType<typeof supervisorEventRuntime> | undefined;
  const supervisorScopes = new Map<object, { workspace: string; sessionId: string }>();
  const investigations = new Set<Promise<unknown>>();
  let supervisor: Promise<{
    work: ReturnType<typeof import("./supervisor-work.ts").supervisorWorkRuntime>;
    investigate: ReturnType<typeof import("./supervisor-investigation.ts").supervisorInvestigationRuntime>;
  }> | undefined;
  const supervisorAvailable = !!subagents;
  function openSupervisor() {
    const launch = subagents?.supervision;
    if (!shared || !launch || !recipient || stopping) throw new Error("Embedded Supervisor is unavailable");
    const recipients = recipient;
    return supervisor ??= (async () => {
      const { supervisorWorkRuntime } = await import("./supervisor-work.ts");
      const { supervisorInvestigationRuntime } = await import("./supervisor-investigation.ts");
      const { readOwnerBranch } = await import("./supervisor-delivery-verifier.ts");
      const journal = lease.store.supervisorEvents();
      const admission = new SupervisorAdmission(() => readSupervisorSettings(shared.agentDir));
      const scopes = () => [...supervisorScopes.values()].filter(scope => recipients.observing(scope));
      const sources = { launch, branch: (owner: Parameters<typeof readOwnerBranch>[1], path: string) => readOwnerBranch(path, owner),
        allowed: (id: string) => !stopping && scopes().some(scope => scope.sessionId === id), log };
      const queue = supervisorWorkRuntime(shared.agentDir, lease.store.supervisorWork(), journal, recipients, admission, {
        ...sources, scopes, available: () => {
          if (stopping || !supervisorScopes.size) return false;
          shared.verify();
          return true;
        },
      });
      return { work: queue, investigate: supervisorInvestigationRuntime(shared.agentDir, journal, recipients, admission, sources, queue) };
    })();
  }
  const resultPort = { status() {
    supervision ??= new RuntimeResultSupervision(root, instance, undefined, shared);
    supervision.reconcile();
    return { hostId: supervision.hostId, epoch: supervision.epoch, reason: supervision.reason };
  } };
  if (shared) {
    try {
      supervision = new RuntimeResultSupervision(root, instance, undefined, shared);
    }
    catch (error) { void Promise.resolve(subagents?.close()).finally(() => work.close()).finally(lease.release); throw error; }
  }
  ports.set(root, resultPort);
  const localCapabilities = shared ? capabilities.concat("runtime-shared-background-v1") : capabilities;
  if (subagents) localCapabilities.push("runtime-shared-subagent-v1");
  if (subagents && ordinarySubagents) localCapabilities.push("runtime-shared-subagent-tools-v1");
  const clients = new Set<ReturnType<typeof createLocalWorkClient>>();
  const coordination = shared && lease.store.coordinationStatus();
  const connect = (onSupervisorWake?: (event: SupervisorWake) => void) => {
    if (stopping) throw new Error("Embedded runtime is stopping");
    const attachment = {};
    const client = createLocalWorkClient(work, root, {
      capabilities: shared ? localCapabilities.concat("runtime-supervisor-review-recipient-v1") : localCapabilities,
      close() {
        clients.delete(client);
        supervisorScopes.delete(attachment);
        void supervisor?.then(runtime => runtime.investigate.close(attachment), () => {});
        recipient?.close(attachment);
        catalogAdmission?.close(attachment);
      },
      dispatch(command) {
    const type = String(command.type);
    if (subagents && type === "runtime_subagent_metrics" && Object.keys(command).every(key => key === "id" || key === "type"))
      return Promise.resolve(subagents.metrics());
    if (shared && (type === "runtime_get_snapshot" || type === "runtime_subscribe")
        && (command.scope as { background?: unknown } | undefined)?.background !== true)
      return Promise.reject(new Error("permission-unavailable: shared Subagent inspection requires a native branch grant"));
    if (reads.has(type)) return;
    const request = Promise.resolve().then(async () => {
      if (stopping) throw new Error("Embedded runtime is stopping");
      if (subagents && type === "runtime_launch_subagent") {
        const release = lease.budget.enter("control");
        if (!release) throw new Error("runtime-overloaded: control source capacity");
        try { return await subagents.handle(command); } finally { release(); }
      }
      if (type === "runtime_background_tool") {
        background ??= createBackgroundTools(root, instance, () => Boolean(stopping), scope => work.snapshot(scope),
          undefined, undefined, undefined, undefined,
          () => connect(), shared, generationLease);
        return (await background).handle(command);
      }
      if (type === "runtime_result_supervision") {
        if (Object.keys(command).some(key => key !== "id" && key !== "type")) throw new Error("Unsupported supervision field");
        return resultPort.status();
      }
      if (shared && (type === "runtime_bind_catalog_host" || type === SUPERVISOR_RECIPIENT_COMMAND || type === "console_supervisor_reviews")) {
        shared.verify();
        const action = command.action;
        if (type === SUPERVISOR_RECIPIENT_COMMAND && (action === "event-investigate" || action === "event-cancel-investigation")) {
          if (investigations.size >= 32) throw new Error("runtime-overloaded: Supervisor investigation capacity");
          const runtime = await openSupervisor();
          const pending = runtime.investigate.handle(attachment, command);
          investigations.add(pending);
          try { return await pending; } finally { investigations.delete(pending); }
        }
        const release = lease.budget.enter("control");
        if (!release) throw new Error("runtime-overloaded: control source capacity");
        try {
          catalogAdmission ??= new CatalogAdmission(root, instance);
          if (type === "runtime_bind_catalog_host") {
            if (catalogAdmission.read(command.authority).pid !== process.pid) throw new Error("catalog-host-identity-refused");
            catalogAdmission.bind(command.authority, attachment);
            return { bound: true };
          }
          const payload = type === "console_supervisor_reviews" ? acceptSupervisorConsoleGrant(root, instance, command.authority, command.payload) : undefined;
          if (payload && !supervisorAvailable) throw new Error("Embedded Supervisor is unavailable");
          if (command.events === true && !onSupervisorWake) throw new Error("Embedded recipient has no native event handler");
          const reviews = lease.store.supervisorReviews();
          if (!recipient) {
            const journal = lease.store.supervisorEvents();
            recipient = new SupervisorRecipientRuntime(root, catalogAdmission, () => reviews, currentSupervisorReview ?? (review =>
              supervisorEvents?.current(review)), undefined, shared.agentDir, review => journal.get(review.owner, review.subject)?.trigger === "follow-up", true);
            supervisorEvents = supervisorEventRuntime(shared.agentDir, journal, recipient, id => reviews.getById(id), () => !stopping);
          }
          if (payload) {
            if (["events", "event-history", "event-detail", "event-evidence", "event-review", "event-missed", "event-recovery"].includes(String(payload.op)))
              return await supervisorEvents!.console(payload);
            return await supervisorReviewControl(reviews, { current: review => supervisorEvents!.current(review), event: () => undefined },
              record => recipient!.notify(record)).handle(payload);
          }
          if (typeof action === "string" && action.startsWith("event-")) {
            if (!supervisorAvailable) throw new Error("Embedded Supervisor is unavailable");
            return supervisorEvents!.owner(attachment, command);
          }
          const result = await recipient.handle(attachment, command, onSupervisorWake ?? (() => {}));
          if (action === "attach" && supervisorAvailable && command.events === true && result?.status === "attached") {
            const scope = recipient.eventScope(attachment);
            const settings = readSupervisorSettings(shared.agentDir);
            if (settings?.scenarios.includes("stall-diagnosis") && (settings.sessionIds?.has(scope.sessionId) ?? true)) {
              supervisorScopes.set(attachment, scope);
              void openSupervisor().then(runtime => runtime.work.start(), error => log(`Embedded Supervisor unavailable: ${String(error)}`));
            }
          }
          return result;
        } finally { release(); }
      }
      if (cancellationCommands.has(type)) {
        const release = lease.budget.enter("control");
        if (!release) throw new Error("runtime-overloaded: control source capacity");
        try {
          cancellation ??= new RuntimeCancellation(root, instance, stage => { if (stage === "after-stop-file") shared?.onStage?.(stage); }, shared);
          return await cancellation.handle(command, undefined, release);
        } finally { release(); }
      }
      throw new Error("Unsupported Embedded runtime command");
    });
    requests.add(request);
    const settled = () => { requests.delete(request); };
    void request.then(settled, settled);
    return request;
    } });
    clients.add(client);
    return client;
  };
  const client = connect();
  return { client, connect, root, instanceId: instance, pid: process.pid, threadId, sharedSubagentRefusal, supervisorAvailable,
    attachSubagentRecipient: ordinarySubagents ? subagents?.attachRecipient : undefined,
    serverVersion: SERVER_VERSION,
    serverIdentity: shared && generationLease !== undefined
      ? createHash("sha256").update(readFileSync(new URL("../version.ts", import.meta.url))).digest("hex") : undefined,
    hasBackgroundTask(taskId: string) {
      if (!shared || stopping) throw new Error("Embedded Background namespace is unavailable");
      shared.verify();
      lease.store.coordinationStatus();
      return lease.store.listOperations({ taskId }).length !== 0;
    },
    coordinationStatus: () => coordination,
    activeExecutionOwners() {
      if (!shared || stopping) return;
      try {
        shared.verify();
        const owners = supervision?.sharedExecutionOwners() as ExecutionOwner[] | undefined;
        return owners?.filter(owner => /^[\da-f-]{36}$/i.test(owner.instance) && Number.isSafeInteger(owner.pid) && owner.pid > 0)
          .map(owner => ({ instanceId: owner.instance, pid: owner.pid, status: executionOwnerStatus(owner) }));
      } catch { return undefined; }
    },
    mutationMetrics: () => mutationStoreMetrics(root), stop() {
    return stopping ??= Promise.resolve().then(async () => {
      for (const current of clients) current.close();
      await (await supervisor?.catch(() => undefined))?.work.stop();
      await Promise.allSettled(requests);
      try { await (await background?.catch(() => undefined))?.close(); }
      finally {
        try { try { await subagents?.close(); } finally { await cancellation?.close(); } }
        finally {
          try { await supervision?.close(); }
          finally { ports.delete(root); try { await work.close(); } finally { lease.release(); } }
        }
      }
    });
  } };
}
