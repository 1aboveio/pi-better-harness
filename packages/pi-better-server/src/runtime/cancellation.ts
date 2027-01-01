import { join } from "node:path";
import { existsSync } from "node:fs";
import { createHash } from 'node:crypto';
import { createRequire } from "node:module";
import type { OperationRecord, Store, TaskCancellationIntent } from "../../../operation-coordinator/index.ts";
import type { SupervisorInspection } from "../../../pi-better-background-tasks/src/supervisor/types.ts";
import { acquireMutationStore } from "./mutation-store.ts";
import { executionOwnerAbsent, type SharedBackground } from "./shared-background.ts";
// @ts-expect-error Generated canonical supervisor; only stop is invoked here.
import { createLocalSupervisor } from "./domain/background/supervisor/supervisor.mjs";
// @ts-expect-error Generated canonical durable stop records.
import { readStopRequest, writeStopRequest } from "./domain/background/supervisor/store.mjs";
// @ts-expect-error Generated canonical host publication contract.
import { supervisorTerminalPublication } from "./domain/background/terminal-publication.mjs";

export type CancellationStage = "accepted" | "before-stop-file" | "after-stop-file" | "after-process-action";

/** Only an exact, already committed cancellation can supersede an uncertain receipt. */
export function confirmSharedCancellation(store: Store, directory: string, operation: OperationRecord,
    inspection: SupervisorInspection, requestKey?: string) {
  if (operation.terminalOutcome !== "cancelled" || inspection.taskId !== operation.taskId
      || inspection.token !== operation.launchToken || inspection.result?.token !== operation.launchToken
      || inspection.result.status !== "cancelled" || !inspection.terminal) return;
  try {
    if (readStopRequest(directory, operation.taskId)?.token !== operation.launchToken) return;
    const { eventId } = supervisorTerminalPublication(operation, inspection, []);
    return store.confirmSharedCancellation({ operationId: operation.operationId, taskId: operation.taskId,
      launchToken: operation.launchToken, eventId, requestKey });
  } catch {
    // A receipt fault must not undo the runner's terminal publication. An exact retry can repair it.
    return undefined;
  }
}

/** Startup reads only durable intents, without activating mutation ownership for query clients. */
export function hasPendingCancellation(root: string): boolean {
  const path = join(root, "operation-coordinator.sqlite");
  if (!existsSync(path)) return false;
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const columns = db.prepare("PRAGMA table_info(task_cancellation_requests)").all();
    if (!columns.some((column: any) => column.name === "result_json")) return false;
    return !!db.prepare("SELECT 1 FROM task_cancellation_requests WHERE result_json IS NULL LIMIT 1").get();
  } finally { db.close(); }
}

/** Cancellation only: no arbitrary method, module, launch or wait dispatch. */
export class RuntimeCancellation {
  private store: any;
  private releaseStore: () => void;
  private budget: ReturnType<typeof acquireMutationStore>['budget'];
  private pending = new Map<string, Promise<unknown>>();
  private reasons = new Map<string, any>();
  lifecycleReasons() { return [...this.reasons.values()].map(reason => ({ ...reason })); }
  readonly epoch: number;
  private fault?: (stage: CancellationStage) => void;
  private readonly shared?: SharedBackground;
  get busy() { return this.pending.size > 0; }
  constructor(root: string, instanceId: string, fault?: (stage: CancellationStage) => void, shared?: SharedBackground) {
    this.fault = fault;
    this.shared = shared;
    const lease = acquireMutationStore(root, shared && true);
    this.store = lease.store;
    this.budget = lease.budget;
    this.releaseStore = lease.release;
    try {
      this.epoch = this.store.cancellationRuntimeEpoch(shared ? "shared-background-v1" : instanceId);
      if (!shared) for (const admission of this.store.pendingTaskCancellations()) void this.execute(admission);
    } catch (error) { this.releaseStore(); throw error; }
  }
  async handle(command: Record<string, unknown>, onAccepted?: (id: string) => void, releaseControl?: () => void) {
    this.shared?.verify();
    if (Object.keys(command).some(key => !["id", "type", "credential"].includes(key))) throw new Error("not_accepted: unsupported cancellation field");
    if (command.type === "runtime_cancellation_status") return { runtimeEpoch: this.epoch };
    if (typeof command.credential !== "string") throw new Error("not_accepted: permission-unavailable: cancellation credential required");
    let admission;
    try { admission = this.store.authorizedTaskCancellation(command.credential); }
    catch (error) { throw new Error(`not_accepted: ${String(error)}`); }
    let previous = this.store.getTaskCancellation(admission.request);
    if (this.shared) {
      if (admission.directory !== this.shared.supervisorDirectory) throw new Error("not_accepted: invalid shared Supervisor directory");
      if (previous?.result && !previous.result.terminal) previous = this.reconcile(previous);
      if (previous && !previous.result) {
        const writer = this.store.sharedCancellationOwner(previous.operationId);
        if (executionOwnerAbsent(writer)) {
          const stop = readStopRequest(admission.directory, previous.taskId);
          const inspection = createLocalSupervisor({ directory: admission.directory }).snapshot(previous.taskId);
          const operation = this.store.getOperation(previous.operationId);
          if (stop?.token === previous.expectedLaunchToken && inspection?.token === stop.token && inspection.terminal
              && (inspection.result ?? inspection.lost)?.token === stop.token
              && operation?.launchToken === stop.token && operation.taskId === previous.taskId) {
            // Result supervision publishes the terminal revision with its own
            // fence. A replacement cancellation host only receipts this stop.
            return this.store.finishTaskCancellationIntent({ request: admission.request, status: inspection.status, terminal: true });
          }
        }
        return { ...previous, state: "outcome_unknown" };
      }
    }
    if (command.type === "runtime_query_cancellation") return previous?.result?.status === "outcome_unknown" ? { ...previous, state: "outcome_unknown" } : previous ?? { state: "not_accepted" };
    if (command.type !== "runtime_cancel_task") throw new Error("not_accepted: unsupported cancellation operation");
    if (previous?.result) return previous.result.status === "outcome_unknown" ? { ...previous, state: "outcome_unknown" } : previous;
    let accepted;
    try { accepted = this.store.acceptAuthorizedTaskCancellation({ credential: command.credential, runtimeEpoch: this.epoch, sharedOwner: this.shared?.owner }); }
    catch (error) { throw new Error(`not_accepted: ${String(error)}`); }
    if (this.shared && accepted.sharedClaimed !== true) return { ...accepted, state: "outcome_unknown" };
    this.fault?.("accepted");
    onAccepted?.(`cancellation:${createHash('sha256').update(JSON.stringify([admission.request.owner, admission.request.idempotencyKey])).digest('hex')}`);
    return this.execute(admission, releaseControl);
  }
  private reconcile(intent: TaskCancellationIntent) {
    if (!this.shared || intent.result?.terminal) return intent;
    const operation = this.store.getOperation(intent.operationId);
    if (operation?.terminalOutcome !== "cancelled" || operation.launchToken !== intent.expectedLaunchToken
        || operation.taskId !== intent.taskId) return intent;
    const directory = this.shared.supervisorDirectory;
    const inspection = createLocalSupervisor({ directory }).snapshot(intent.taskId);
    if (!inspection) return intent;
    return confirmSharedCancellation(this.store, directory, operation, inspection, intent.idempotencyKey) ?? intent;
  }
  private execute(admission: any, releaseControl?: () => void): Promise<any> {
    const key = JSON.stringify([admission.request.owner, admission.request.idempotencyKey]);
    const running = this.pending.get(key);
    if (running) { releaseControl?.(); return running; }
    const intent = this.store.getTaskCancellation(admission.request);
    const progress = (phase: string) => this.reasons.set(key, { kind: 'task',
      id: `cancellation:${createHash('sha256').update(key).digest('hex')}`, operationId: intent.operationId, taskId: intent.taskId,
      owner: admission.request.owner, management: { epoch: this.epoch }, acceptedAt: intent.acceptedAt,
      phase, lastProgressAt: Date.now(), executionDeadline: null, nextDeadline: null,
      recovery: 'recover-exact-durable-stop-intent-without-repeating-ambiguous-process-action' });
    progress(releaseControl ? 'accepted' : 'waiting-for-control-capacity');
    const run = async () => {
      progress('accepted');
      try {
        const supervisor = createLocalSupervisor({ directory: admission.directory });
        const stop = readStopRequest(admission.directory, intent.taskId);
        if (stop && stop.token !== intent.expectedLaunchToken) throw new Error("Exact stop token mismatch; refusing recovery");
        let result;
        if (stop) {
          // A durable stop may already have caused a signal before the crash.
          // Observe that exact execution; never repeat an ambiguous process action.
          result = supervisor.inspect(intent.taskId);
          if (result?.token !== intent.expectedLaunchToken) throw new Error("Exact launch token mismatch; refusing recovery");
        } else {
          const inspection = supervisor.snapshot(intent.taskId);
          if (inspection?.token !== intent.expectedLaunchToken) throw new Error("Exact launch token mismatch; refusing action");
          this.fault?.("before-stop-file");
          progress('writing-stop-intent');
          writeStopRequest(admission.directory, { version: 1, taskId: intent.taskId, token: intent.expectedLaunchToken, requestedAt: Date.now(), reason: intent.reason });
          this.fault?.("after-stop-file");
          progress('awaiting-exact-supervisor-stop');
          result = await supervisor.stop(intent.taskId, { token: intent.expectedLaunchToken, reason: intent.reason });
          this.fault?.("after-process-action");
        }
        if (!result) throw new Error("Exact launch record unavailable; no replacement execution is permitted");
        const inspection = result.inspection ?? result;
        const operation = this.store.getOperation(intent.operationId);
        if (result.terminal && (inspection.result ?? inspection.lost)?.token !== intent.expectedLaunchToken)
          throw new Error("Exact terminal token mismatch; refusing recovery");
        const receipt = this.store.finishTaskCancellationIntent({ request: admission.request, status: result.status, terminal: result.terminal,
          ...(result.terminal ? { publication: supervisorTerminalPublication(operation, inspection) } : {}) });
        return this.reconcile(receipt);
      } catch {
        // The result owner may have published before this transaction rolled back.
        const receipt = this.reconcile(this.store.unknownTaskCancellation(admission.request));
        return receipt.result?.terminal ? receipt : { ...receipt, state: "outcome_unknown" };
      }
    };
    // Recovery reserves here; socket execution transfers its existing lease.
    // Both retain capacity until the physical operation has settled.
    const dispatched = releaseControl
      ? Promise.resolve().then(run).finally(releaseControl)
      : this.budget.scheduleSource('cancellation', key, () => Promise.resolve().then(run));
    const execution = dispatched.finally(() => { this.pending.delete(key); this.reasons.delete(key); });
    this.pending.set(key, execution);
    return execution;
  }
  async close() { await Promise.all(this.pending.values()); this.releaseStore(); }
}
