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
import { ensureWindowsDirectory } from "./windows-directory.ts";
import { executionOwnerStatus, openSharedBackground, type ExecutionOwner, type SharedBackground, type SharedBackgroundStage } from "./shared-background.ts";
import { CatalogAdmission } from "./catalog-admission.ts";
import { SUPERVISOR_RECIPIENT_COMMAND, SupervisorRecipientRuntime, type CurrentSupervisorReview, type SupervisorWake } from "./supervisor-recipient.ts";
import { supervisorEventRuntime } from "./supervisor-events.ts";
import { SERVER_VERSION } from "../version.ts";
import { openSharedSubagentLaunch } from "./subagent-launch.ts";
import { resolveSharedSdkMain } from "./domain/subagents/shared-sdk-main.ts";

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
