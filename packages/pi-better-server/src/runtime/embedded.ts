import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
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
import { openSharedBackground, type SharedBackground, type SharedBackgroundStage } from "./shared-background.ts";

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

/** Opt-in shared local Background execution for cooperating process-local hosts. */
export async function startSharedEmbeddedBackground(agentDirectory: string, log = (_message: string) => {}, onStage?: (stage: SharedBackgroundStage) => void) {
  const agentDir = realpathSync(getAgentDir());
  if (agentDirectory !== agentDir) throw new Error("Shared Embedded Background requires the actual Pi agent directory");
  const instance = randomUUID();
  const shared = openSharedBackground(agentDir, instance, onStage);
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
    return startEmbedded(shared.root, instance, log, shared, lease);
  }
}

function startEmbedded(root: string, instance: string, log: (message: string) => void, shared?: SharedBackground,
  lease = acquireMutationStore(root)) {
  const ports: Map<string, unknown> = (globalThis as any)[Symbol.for("pi-better-server:result-supervision-ports-v1")] ??= new Map();
  if (ports.has(root)) {
    lease.release();
    throw new Error("An Embedded host already owns this namespace in this Pi process");
  }
  let work: WorkQueryExecutor;
  try { work = new WorkQueryExecutor(root, instance, { logWatchdog: log, budgetBuffer: lease.budget.buffer,
    modelOptions: shared && { supervisorDirectory: shared.supervisorDirectory, baseDir: join(root, "subagents"), durableDir: join(root, "durable") } }); }
  catch (error) { lease.release(); throw error; }
  let background: ReturnType<typeof createBackgroundTools> | undefined;
  let cancellation: RuntimeCancellation | undefined;
  let supervision: RuntimeResultSupervision | undefined;
  let stopping: Promise<void> | undefined;
  const requests = new Set<Promise<unknown>>();
  const resultPort = { status() {
    supervision ??= new RuntimeResultSupervision(root, instance, undefined, shared);
    supervision.reconcile();
    return { hostId: supervision.hostId, epoch: supervision.epoch, reason: supervision.reason };
  } };
  if (shared) {
    try { supervision = new RuntimeResultSupervision(root, instance, undefined, shared); }
    catch (error) { void work.close().finally(lease.release); throw error; }
  }
  ports.set(root, resultPort);
  const client = createLocalWorkClient(work, root, { capabilities: shared ? capabilities.concat("runtime-shared-background-v1") : capabilities, dispatch(command) {
    const type = String(command.type);
    if (reads.has(type)) return;
    const request = Promise.resolve().then(async () => {
      if (stopping) throw new Error("Embedded probe is stopping");
      if (type === "runtime_background_tool") {
        background ??= createBackgroundTools(root, instance, () => Boolean(stopping), scope => work.snapshot(scope),
          undefined, undefined, undefined, undefined,
          () => ({ ready: client.ready, request: client.request.bind(client), close() {} }), shared);
        return (await background).handle(command);
      }
      if (type === "runtime_result_supervision") {
        if (Object.keys(command).some(key => key !== "id" && key !== "type")) throw new Error("Unsupported supervision field");
        return resultPort.status();
      }
      if (cancellationCommands.has(type)) {
        const release = lease.budget.enter("control");
        if (!release) throw new Error("runtime-overloaded: control source capacity");
        try {
          cancellation ??= new RuntimeCancellation(root, instance, stage => { if (stage === "after-stop-file") shared?.onStage?.(stage); }, shared);
          return await cancellation.handle(command, undefined, release);
        } finally { release(); }
      }
      throw new Error("Unsupported Embedded probe command");
    });
    requests.add(request);
    const settled = () => { requests.delete(request); };
    void request.then(settled, settled);
    return request;
  } });
  return { client, root, pid: process.pid, threadId, mutationMetrics: () => mutationStoreMetrics(root), stop() {
    return stopping ??= Promise.resolve().then(async () => {
      client.close();
      await Promise.allSettled(requests);
      try { await (await background?.catch(() => undefined))?.close(); }
      finally {
        try { await cancellation?.close(); }
        finally {
          try { await supervision?.close(); }
          finally { ports.delete(root); try { await work.close(); } finally { lease.release(); } }
        }
      }
    });
  } };
}
