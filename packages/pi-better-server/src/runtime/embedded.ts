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
import { workScope } from "./queries.ts";
import type { RuntimeResultSupervision } from "./result-supervision.ts";
import { runtimeTemporaryNames } from "./root.ts";
import { isPrivateRuntimePath } from "./windows-native.ts";
import { ensureWindowsDirectory } from "./windows-directory.ts";
import { executionOwnerStatus, openSharedBackground, recoverSharedBackgroundReservations, sharedResultSupervisionPage, type ExecutionOwner, type SharedBackground, type SharedBackgroundStage } from "./shared-background.ts";
import { CatalogAdmission } from "./catalog-admission.ts";
import { SUPERVISOR_RECIPIENT_COMMAND, SupervisorRecipientRuntime, type CurrentSupervisorReview, type SupervisorWake } from "./supervisor-recipient.ts";
import { supervisorEventRuntime } from "./supervisor-events.ts";
import { SERVER_VERSION } from "../version.ts";
import { prepareSharedSubagentLaunch } from "./subagent-launch.ts";
import { resolveSharedSdkMain } from "./domain/subagents/shared-sdk-main.ts";
import { ENTITY_BUDGET } from "./work-budget.ts";
import { BACKGROUND_LIST_PROJECTION_CAPABILITY, sharedBackgroundRead } from "./shared-background-read.ts";
import { prepareDarwinSourceWatch } from "./source-watch.ts";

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
  if (process.platform === "win32" && process.arch === "x64") {
    ensureWindowsDirectory(getAgentDir(), false);
    if (options.generationLease === undefined) throw new Error("Shared Embedded requires a retained Windows runtime generation lease");
    const leasePath = "./domain/subagents/runtime-generation-lease.mjs";
    const { assertRuntimeGenerationLease } = await import(leasePath);
    assertRuntimeGenerationLease(options.generationLease);
  }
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
    prepareDarwinSourceWatch();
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
  let work: WorkQueryExecutor | undefined;
  let subagents: ReturnType<typeof prepareSharedSubagentLaunch> | undefined;
  try {
    if (shared && sharedSubagentSdkMain) {
      try { subagents = prepareSharedSubagentLaunch(shared, lease.store, generationLease, sharedSubagentSdkMain, ordinarySubagents); }
      catch (error) {
        if (!ordinarySubagents) throw error;
        sharedSubagentRefusal = String(error);
      }
    }
  } catch (error) {
    void Promise.resolve(subagents?.close()).finally(lease.release);
    throw error;
  }
  let background: ReturnType<typeof createBackgroundTools> | undefined;
  let openedBackground: Awaited<ReturnType<typeof createBackgroundTools>> | undefined;
  let retiringBackground: Promise<void> | undefined;
  let backgroundUsedAt = 0;
  let cancellation: RuntimeCancellation | undefined;
  let supervision: RuntimeResultSupervision | undefined;
  let openingSupervision: Promise<RuntimeResultSupervision> | undefined;
  let supervisionFailure: { error: unknown; retryAt: number } | undefined;
  let recoveryFailure: string | undefined;
  let backgroundFailure: string | undefined;
  let backgroundRetryAt = 0;
  let stopping: Promise<void> | undefined;
  let retiringReads: Promise<void> | undefined;
  let readFailure: { error: unknown; retryAt: number } | undefined;
  let readsEpoch = 0;
  let readsUsedAt = 0;
  const openReads = async () => {
    if (retiringReads) await retiringReads;
    if (stopping) throw new Error("Embedded runtime is stopping");
    shared?.verify();
    readsUsedAt = Date.now();
    if (work) return work;
    if (readFailure && readsUsedAt < readFailure.retryAt) throw readFailure.error;
    try {
      work = new WorkQueryExecutor(root, readsEpoch ? `${instance}:embedded-reads:${readsEpoch}` : instance, { logWatchdog: log, budgetBuffer: lease.budget.buffer,
        compiledReadModel: Boolean(shared),
        modelOptions: shared && { coordinatorPath: shared.database, processLocalIndexes: true, supervisorDirectory: shared.supervisorDirectory,
          baseDir: join(root, "subagents"), durableDir: join(root, "durable") } });
      readFailure = undefined;
      return work;
    } catch (error) {
      readFailure = { error, retryAt: Date.now() + 1000 };
      throw error;
    }
  };
  const requests = new Set<Promise<unknown>>();
  let catalogAdmission: CatalogAdmission | undefined, recipient: SupervisorRecipientRuntime | undefined;
  let supervisorEvents: ReturnType<typeof supervisorEventRuntime> | undefined;
  const openSupervision = () => {
    if (stopping) return Promise.reject(new Error("Embedded runtime is stopping"));
    if (supervision) return Promise.resolve(supervision);
    if (supervisionFailure && Date.now() < supervisionFailure.retryAt) return Promise.reject(supervisionFailure.error);
    return openingSupervision ??= import("./result-supervision.ts").then(({ RuntimeResultSupervision }) => {
      if (stopping) throw new Error("Embedded runtime is stopping");
      shared?.verify();
      supervision = new RuntimeResultSupervision(root, instance, undefined, shared);
      supervisionFailure = undefined;
      return supervision;
    }).catch(error => {
      supervisionFailure = { error, retryAt: Date.now() + 1000 };
      throw error;
    }).finally(() => { openingSupervision = undefined; });
  };
  const resultPort = { async status() {
    if (stopping) throw new Error("Embedded runtime is stopping");
    shared?.verify();
    const current = supervision;
    const opened = current ?? await openSupervision();
    if (current) current.reconcile();
    return { hostId: opened.hostId, epoch: opened.epoch, reason: opened.reason };
  } };
  let recoveryTimer: NodeJS.Timeout | undefined;
  let resultRecoveryCursor = 0;
  const backgroundRequests = shared && lease.store.backgroundRequests();
  const recover = () => {
    if (!shared || stopping) return;
    let subagentDemand = false;
    try {
      shared.verify();
      if (supervision?.idle) {
        void supervision.close();
        supervision = undefined;
      }
      if (!supervision && !openingSupervision) {
        const page = sharedResultSupervisionPage(shared, lease.store, backgroundRequests, resultRecoveryCursor);
        resultRecoveryCursor = page.next;
        if (page.eligible.length) void openSupervision().catch(() => {});
        else if (openedBackground?.idleForSharedRelease && (!work || work.idleForRelease)
            && Date.now() - backgroundUsedAt >= 5000) {
          const idle = openedBackground;
          openedBackground = background = undefined;
          retiringBackground = idle.close().catch(error => {
            backgroundFailure = String(error);
            backgroundRetryAt = Infinity;
          }).finally(() => { retiringBackground = undefined; });
        }
      }
      recoverSharedBackgroundReservations(backgroundRequests, ENTITY_BUDGET);
      subagentDemand = subagents?.tick() ?? false;
      recoveryFailure = undefined;
    } catch (error) { recoveryFailure = String(error); }
    if (work?.idleForRelease && Date.now() - readsUsedAt >= 5000) {
      const idle = work;
      work = undefined;
      readsEpoch++;
      retiringReads = idle.close(true).catch(error => {
        readFailure = { error, retryAt: Infinity };
      }).finally(() => { retiringReads = undefined; });
    }
    recoveryTimer = setTimeout(recover, subagentDemand ? 500 : 1000);
    recoveryTimer.unref();
  };
  ports.set(root, resultPort);
  const localCapabilities = shared ? capabilities.concat("runtime-shared-background-v1", BACKGROUND_LIST_PROJECTION_CAPABILITY) : capabilities;
  if (subagents) localCapabilities.push("runtime-shared-subagent-v1");
  if (subagents && ordinarySubagents) localCapabilities.push("runtime-shared-subagent-tools-v1");
  const clients = new Set<ReturnType<typeof createLocalWorkClient>>();
  const coordination = shared && lease.store.coordinationStatus();
  const connect = (onSupervisorWake?: (event: SupervisorWake) => void) => {
    if (stopping) throw new Error("Embedded runtime is stopping");
    if (clients.size >= 64) throw new Error("runtime-overloaded: too many read clients; retry later");
    const attachment = {};
    const client = createLocalWorkClient(openReads, root, {
      instanceId: instance,
      capabilities: shared ? localCapabilities.concat("runtime-supervisor-review-recipient-v1") : localCapabilities,
      close() {
        clients.delete(client);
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
    if (!work && type === "runtime_unsubscribe") return Promise.resolve({ unsubscribed: true });
    if (!work && type === "runtime_get_metrics") return Promise.resolve({ executor: { worker: "inactive" }, inboxDiagnosticsFresh: false });
    if (!work && (type === "runtime_get_snapshot" || type === "runtime_subscribe")) workScope(command.scope);
    if (reads.has(type)) return;
    if (type === "runtime_background_tool" && requests.size >= 64) throw new Error("runtime-overloaded: Background request capacity");
    const request = Promise.resolve().then(async () => {
      if (stopping) throw new Error("Embedded runtime is stopping");
      if (subagents && type === "runtime_launch_subagent") {
        const release = lease.budget.enter("control");
        if (!release) throw new Error("runtime-overloaded: control source capacity");
        try { return await subagents.handle(command); } finally { release(); }
      }
      if (type === "runtime_background_tool") {
        const observe = async (scope: Record<string, unknown>) => (await openReads()).snapshot(scope);
        const sharedRead = shared && sharedBackgroundRead(shared, lease.store, command, scope => observe({ ...scope }), () => Boolean(stopping));
        if (sharedRead) return sharedRead;
        if (retiringBackground) await retiringBackground;
        if (stopping) throw new Error("Embedded runtime is stopping");
        if (Date.now() < backgroundRetryAt) throw new Error(backgroundFailure);
        background ??= createBackgroundTools(root, instance, () => Boolean(stopping), observe,
          undefined, undefined, undefined, undefined, () => connect(), shared, generationLease).then(opened => {
          backgroundFailure = undefined;
          return openedBackground = opened;
        }).catch(error => {
          background = undefined;
          backgroundFailure = String(error);
          backgroundRetryAt = Date.now() + 1000;
          throw error;
        });
        try { return await (await background).handle(command); }
        finally { backgroundUsedAt = Date.now(); }
      }
      if (type === "runtime_result_supervision") {
        if (Object.keys(command).some(key => key !== "id" && key !== "type")) throw new Error("Unsupported supervision field");
        return resultPort.status();
      }
      if (shared && (type === "runtime_bind_catalog_host" || type === SUPERVISOR_RECIPIENT_COMMAND)) {
        shared.verify();
        const release = lease.budget.enter("control");
        if (!release) throw new Error("runtime-overloaded: control source capacity");
        try {
          catalogAdmission ??= new CatalogAdmission(root, instance);
          if (type === "runtime_bind_catalog_host") {
            if (catalogAdmission.read(command.authority).pid !== process.pid) throw new Error("catalog-host-identity-refused");
            catalogAdmission.bind(command.authority, attachment);
            return { bound: true };
          }
          if (command.events === true && !onSupervisorWake) throw new Error("Embedded recipient has no native event handler");
          const reviews = lease.store.supervisorReviews();
          if (!recipient) {
            recipient = new SupervisorRecipientRuntime(root, catalogAdmission, () => reviews, currentSupervisorReview ?? (review =>
              review.scenario === "stall-diagnosis" ? supervisorEvents?.current(review) : undefined), undefined, shared.agentDir);
            supervisorEvents = supervisorEventRuntime(shared.agentDir, lease.store.supervisorEvents(), recipient, id => reviews.getById(id), () => !stopping);
          }
          return await recipient.handle(attachment, command, onSupervisorWake ?? (() => {}));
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
  recover();
  return { client, connect, root, instanceId: instance, pid: process.pid, threadId, sharedSubagentRefusal,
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
    capabilityActivity() {
      const state = (active: unknown, reason?: string) => ({ state: reason ? "failed" : active ? "active" : "prepared", ...(reason && { reason }) });
      return {
        reads: state(work, readFailure ? String(readFailure.error) : work?.observation().status === "degraded" ? work.observation().reason : undefined),
        background: state(background ?? retiringBackground, backgroundFailure),
        subagents: subagents?.status() ?? { state: sharedSubagentRefusal ? "refused" : "unavailable", ...(sharedSubagentRefusal && { reason: sharedSubagentRefusal }) },
        resultSupervision: state(supervision, supervision?.reason ?? (supervisionFailure && String(supervisionFailure.error))),
        supervisorRecipient: state(recipient),
        recovery: state(recoveryTimer, recoveryFailure),
      };
    },
    activeExecutionOwners() {
      if (!shared || stopping) return;
      try {
        shared.verify();
        const owners = backgroundRequests.sharedExecutionOwners(ENTITY_BUDGET) as ExecutionOwner[];
        return owners?.filter(owner => /^[\da-f-]{36}$/i.test(owner.instance) && Number.isSafeInteger(owner.pid) && owner.pid > 0)
          .map(owner => ({ instanceId: owner.instance, pid: owner.pid, status: executionOwnerStatus(owner) }));
      } catch { return undefined; }
    },
    mutationMetrics: () => mutationStoreMetrics(root), stop() {
    return stopping ??= Promise.resolve().then(async () => {
      clearTimeout(recoveryTimer);
      for (const current of clients) current.close();
      await Promise.allSettled(requests);
      await openingSupervision?.catch(() => undefined);
      try { await retiringBackground; await (await background?.catch(() => undefined))?.close(); }
      finally {
        try { try { await subagents?.close(); } finally { await cancellation?.close(); } }
        finally {
          try { await supervision?.close(); }
          finally { ports.delete(root); try { await (retiringReads ?? work?.close()); } finally { lease.release(); } }
        }
      }
    });
  } };
}
