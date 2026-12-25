import type { acquireMutationStore } from "./mutation-store.ts";
import type { Store } from "../../../operation-coordinator/src/store.ts";
import type { OperationRecord, RecordTerminalOutcomeInput } from "../../../operation-coordinator/src/types.ts";
// @ts-expect-error Generated canonical supervisor.
import { createLocalSupervisor, defaultSupervisorDirectory } from "./domain/background/supervisor/supervisor.mjs";
// @ts-expect-error Generated durable stop request.
import { readStopRequest, writeStopRequest } from "./domain/background/supervisor/store.mjs";
// @ts-expect-error Generated supervisor identity and format.
import { SUPERVISOR_RECORD_VERSION, SUPERVISOR_TASK_ID_PATTERN } from "./domain/background/supervisor/types.mjs";
// @ts-expect-error Generated canonical terminal evidence rules.
import { supervisorTerminalPublication } from "./domain/background/terminal-publication.mjs";

const reason = "24-hour task lifetime exceeded";

// Embedded shares only the private supervisor directory. A missing launch
// cannot authorize a stop, but it must not leave a running row forever.
function prepareExpiry(store: Store, op: OperationRecord, sharedDirectory?: string) {
  let publication: RecordTerminalOutcomeInput = { operationId: op.operationId, owner: op.owner,
    eventId: "task-lifetime-expired", outcome: "failed", reason };
  let stop: (() => void) | undefined;
  if (op.observer.kind === "local-supervisor" && SUPERVISOR_TASK_ID_PATTERN.test(op.taskId)) {
    const grant = store.resultSupervision(op.operationId);
    const directory = sharedDirectory ?? grant?.directory ?? defaultSupervisorDirectory();
    if (!grant || (grant.directory === directory && grant.launchToken === op.launchToken)) {
      const inspection = createLocalSupervisor({ directory }).snapshot(op.taskId);
      if (inspection?.token === op.launchToken) {
        if (inspection.terminal) publication = supervisorTerminalPublication(op, inspection);
        else if (readStopRequest(directory, op.taskId)?.token !== op.launchToken) stop = () => writeStopRequest(directory, { version: SUPERVISOR_RECORD_VERSION, taskId: op.taskId,
          token: op.launchToken, requestedAt: Date.now(), reason });
      }
    }
  }
  return { publication, stop };
}

// Only scheduling state is local. A failed stop leaves the durable operation
// running, so another host can resume even if this one exits before sending it.
export class ExpirySweep {
  private after: ReturnType<Store["overdueOperationPage"]>["next"];
  private retries = new Map<string, { due: number; delay: number }>();

  due(store: Store, localOnly: boolean, log: (message: string) => void) {
    const page = store.overdueOperationPage({ localOnly, after: this.after });
    this.after = page.next;
    const now = Date.now();
    const due: OperationRecord[] = [];
    const deferred = (id: string) => {
      const retry = this.retries.get(id);
      return retry && now < retry.due && now >= retry.due - retry.delay;
    };
    for (const row of page.invalidRows) {
      const id = `#row:${row}`;
      if (!deferred(id)) this.defer({ operationId: id }, "invalid operation ID", log);
    }
    for (const id of page.operationIds) {
      if (deferred(id)) continue;
      try {
        const op = store.getOperation(id);
        if (op?.phase === "running") due.push(op);
      } catch (error) { this.defer({ operationId: id }, error, log); }
    }
    return due;
  }

  get more() { return this.after !== undefined; }

  private defer(op: Pick<OperationRecord, "operationId">, error: unknown, log: (message: string) => void) {
    const id = op.operationId;
    const delay = Math.min(60_000, (this.retries.get(id)?.delay ?? 1_000) * 2);
    this.retries.delete(id);
    if (this.retries.size >= 256) this.retries.delete(this.retries.keys().next().value!);
    this.retries.set(id, { due: Date.now() + delay, delay });
    log(`Task expiry for ${id} deferred ${delay}ms: ${String(error)}`);
  }

  prepare(store: Store, op: OperationRecord, log: (message: string) => void, directory?: string) {
    try { return prepareExpiry(store, op, directory); }
    catch (error) { this.defer(op, error, log); }
  }

  publishFenced(store: Store, op: OperationRecord, publication: RecordTerminalOutcomeInput, log: (message: string) => void) {
    const failure = store.tryPublishExpiry(publication);
    if (failure) this.defer(op, failure.error, log);
    else this.retries.delete(op.operationId);
  }

  run(store: Store, op: OperationRecord, log: (message: string) => void, directory?: string) {
    const action = this.prepare(store, op, log, directory);
    if (!action) return;
    try {
      action.stop?.();
      store.recordTerminalOutcome(action.publication);
      this.retries.delete(op.operationId);
    } catch (error) {
      this.defer(op, error, log);
    }
  }

  // A fenced batch may only issue stops after commit. Keep each request
  // independent. The next sweep checks its durable token before publication.
  sendStop(op: OperationRecord, stop: () => void, log: (message: string) => void) {
    try { stop(); this.retries.delete(op.operationId); }
    catch (error) { this.defer(op, error, log); }
  }
}

/** Repair records left behind by offline or older task owners. */
export function startTaskExpiry(control: ReturnType<typeof acquireMutationStore>, log: (message: string) => void) {
  const { store, budget } = control;
  const expiry = new ExpirySweep();
  let timer: NodeJS.Timeout;
  const sweep = () => {
    const release = budget.enter("repair");
    let delay = 30_000;
    try {
      if (!release) { delay = 1000; return; }
      const overdue = expiry.due(store, false, log);
      if (store.expireWaits() || overdue.length || expiry.more) delay = 1000;
      for (const op of overdue) expiry.run(store, op, log);
    } catch (error) { log(`Task expiry: ${String(error)}`); }
    finally {
      release?.();
      timer = setTimeout(sweep, delay);
      timer.unref();
    }
  };
  sweep();
  return () => clearTimeout(timer);
}
