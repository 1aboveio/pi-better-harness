import { basename, join } from "node:path";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { acquireMutationStore } from "./mutation-store.ts";
import { confirmSharedCancellation } from "./cancellation.ts";
import { ENTITY_BUDGET } from "./work-budget.ts";
import { DeliveryDriftAdvice } from "./delivery-drift-advice.ts";
import { consumeDeliveryWatchTerminal } from "./delivery-drift-intake.ts";
import { supervisorFeatureEnabled } from "./supervisor-feature.mjs";
import type { BackgroundRequests } from "../../../operation-coordinator/src/background-requests.ts";
import type { ResultSupervision } from "../../../operation-coordinator/src/result-supervision.ts";
import type { Store } from "../../../operation-coordinator/src/store.ts";
import type { SupervisorInspection } from "../../../pi-better-background-tasks/src/supervisor/types.ts";
import { executionOwnerAbsent, RESULT_OBSERVATION_INTERVAL_MS as verificationIntervalMs, hasRecoveryLaunch, sharedResultSupervisionPage, withSharedRecoveryFence, type ExecutionOwner, type SharedBackground } from "./shared-background.ts";
// @ts-expect-error Generated canonical supervisor.
import { createLocalSupervisor } from "./domain/background/supervisor/supervisor.mjs";
// @ts-expect-error Generated canonical durable task records.
import { readLaunchRecord, readLostRecord, readStopRequest } from "./domain/background/supervisor/store.mjs";
// @ts-expect-error Generated canonical process identity checks.
import { processGroupExitVerified, verifyProcessIdentity, verifyRunnerIdentity } from "./domain/background/supervisor/identity.mjs";
// @ts-expect-error Generated canonical terminal evidence rules.
import { supervisorTerminalPublication } from "./domain/background/terminal-publication.mjs";

const taskStateFile = /^(launch|claim|command|stop|cleanup|result|lost)\.json$/;
type DeliveryWatchCapture = Parameters<typeof consumeDeliveryWatchTerminal>[3];

function inspectSharedSupervisedResult(store: Store, journal: BackgroundRequests, expected: ResultSupervision, owner: ExecutionOwner,
    recordLost: boolean, report: (error: unknown) => void) {
  const operation = store.getOperation(expected.operationId);
  if (operation?.phase !== "running" || operation.launchToken !== expected.launchToken
      || operation.supervision?.hostId !== expected.hostId || operation.authorityRef !== expected.authorityRef
      || !isDeepStrictEqual(operation.owner, expected.owner) || !isDeepStrictEqual(store.resultSupervision(expected.operationId), expected)
      || !isDeepStrictEqual(journal.executionOwner(expected.operationId), owner)) return;
  try {
    if (readLaunchRecord(expected.directory, operation.taskId).value?.token !== expected.launchToken) return;
    const absent = withSharedRecoveryFence(expected.directory, operation.taskId, () => executionOwnerAbsent(owner));
    if (!absent) return;
    const inspection: SupervisorInspection | undefined = createLocalSupervisor({ directory: expected.directory }).inspect(operation.taskId, {
      includeLiveness: false, fenceWaitMs: 1, recordLost,
    });
    if (inspection?.terminal && inspection.token === expected.launchToken) return { operation, inspection };
  } catch (error) { report(error); return; }
}

/** Runs inside the scheduling commit. The lease alone confers no result authority. */
export function recoverSharedSupervisedResult(shared: SharedBackground, store: Store, journal: BackgroundRequests,
    expected: ResultSupervision, owner: ExecutionOwner, report: (error: unknown) => void) {
  const observed = inspectSharedSupervisedResult(store, journal, expected, owner, false, report);
  if (!observed) return;
  const { operation, inspection } = observed;
  const proposedLoss = !inspection.result && inspection.lost
    && !isDeepStrictEqual(readLostRecord(expected.directory, operation.taskId).value, inspection.lost);
  const epoch = shared.owner.instance;
  shared.onStage?.("before-result-commit");
  if (proposedLoss) {
    // A proposed loss cannot settle the operation. Once this batch is accepted,
    // recheck the runner under its state fence, then let a later batch import the
    // durable verdict. A runner can still claim or finish before that recheck.
    return { recordLoss: () => {
      try { shared.verify(); }
      catch (error) { report(error); return; }
      inspectSharedSupervisedResult(store, journal, expected, owner, true, report);
    } };
  }
  const result = store.publishSupervisedResult({ operationId: operation.operationId, epoch,
    recovery: { ...expected, hostId: `server:${epoch}`, epoch, expectedEpoch: expected.epoch },
    publication: supervisorTerminalPublication(operation, inspection) });
  confirmSharedCancellation(store, expected.directory, result.operation, inspection);
  const deliveryWatch = (expected.capability?.captured as { deliveryWatch?: DeliveryWatchCapture } | undefined)?.deliveryWatch;
  if (result.recorded && deliveryWatch) return { delivery: { operation, deliveryWatch, inspection } };
}

export function hasResultSupervision(root: string): boolean {
  const path = join(root, "operation-coordinator.sqlite");
  if (!existsSync(path)) return false;
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try { return !!db.prepare("SELECT 1 FROM coordinator_state WHERE key LIKE 'result-supervision-v1:%' LIMIT 1").get(); }
  finally { db.close(); }
}

/** Observes managed task results and stops exact tasks of terminal assignments. */
export class RuntimeResultSupervision {
  private store: any;
  private budget: ReturnType<typeof acquireMutationStore>["budget"];
  private releaseStore: () => void;
  private timer?: NodeJS.Timeout;
  private watcher?: FSWatcher;
  private taskWatchers = new Map<string, FSWatcher>();
  private active = new Map<string, { grant: any; due: number; reason?: any; failure?: string; uncertainSince?: number }>();
  private dirty = new Set<string>();
  private position?: { generation: string; seq: number };
  private scheduled = false;
  private closed = false;
  readonly metrics = { restores: 0, feedPages: 0, inspections: 0, publications: 0, deadlineLatenessMs: 0, passes: 0 };
  readonly hostId: string;
  readonly epoch: string;
  private observationReason?: string;
  private assignmentCleanup?: Promise<void>;
  private closing?: Promise<void>;
  get busy() { return this.assignmentCleanup !== undefined; }
  private assignmentCleanupCursor?: { hostId: string; operationId: string };
  private idleCleanupCursor?: { hostId: string; operationId: string; revision: number };
  private assignmentCleanupReason?: string;
  get reason() { return this.assignmentCleanupReason ?? this.observationReason; }
  get idle() {
    return this.position !== undefined && !this.active.size && !this.scheduled && !this.reason && !this.livenessReasons().length;
  }
  private verificationMs: number;
  private readonly root: string;
  private deliveryDriftAdvice?: DeliveryDriftAdvice;
  private readonly shared?: SharedBackground;
  private readonly sharedJournal?: any;
  private readonly discoverShared: () => boolean;
  private sharedRecoveryCursor: number | string = 0;
  private scanning = false;
  private nextSharedRecovery = 0;
  constructor(root: string, epoch: string, verificationMs = 30_000, shared?: SharedBackground,
      discoverShared = () => true) {
    this.root = root;
    this.shared = shared;
    this.discoverShared = discoverShared;
    this.verificationMs = verificationMs;
    this.epoch = epoch;
    this.hostId = `server:${epoch}`;
    const lease = acquireMutationStore(root, shared && true);
    this.store = lease.store;
    this.sharedJournal = shared && this.store.backgroundRequests();
    this.budget = lease.budget;
    this.releaseStore = lease.release;
    const database = basename(this.store.path);
    try {
      this.watcher = watch(root, { persistent: !shared }, (_event, file) => {
        if (!file || String(file).startsWith(database)) this.schedule();
      });
      this.watcher.on("error", () => { this.watcher?.close(); this.watcher = undefined; });
      this.reconcile();
    } catch (error) {
      void this.close();
      throw error;
    }
  }
  private schedule() {
    if (this.closed || this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => { this.scheduled = false; if (!this.closed) this.reconcile(); });
  }
  private retain(grant: any) {
    const previous = this.active.get(grant.operationId);
    if (previous && JSON.stringify(previous.grant) === JSON.stringify(grant)) return;
    const now = Date.now();
    this.active.set(grant.operationId, { grant, due: now, reason: { kind: "verification", id: grant.operationId,
      operationId: grant.operationId, owner: grant.owner, lastProgressAt: now, nextDeadline: now + this.verificationMs,
      recovery: "restore-captured-result-authority" } });
    this.dirty.add(grant.operationId);
    this.taskWatchers.get(grant.operationId)?.close();
    this.taskWatchers.delete(grant.operationId);
    if (this.shared && grant.epoch !== this.epoch) return;
    try {
      const watcher = watch(join(grant.directory, "tasks", this.store.getOperation(grant.operationId).taskId), { persistent: !this.shared }, (_event, file) => {
        if (this.shared && file && !taskStateFile.test(String(file))) return;
        if (this.active.has(grant.operationId)) { this.dirty.add(grant.operationId); this.schedule(); }
      });
      watcher.on("error", () => { watcher.close(); this.taskWatchers.delete(grant.operationId); });
      this.taskWatchers.set(grant.operationId, watcher);
    } catch { /* Missing task evidence is checked at its bounded deadline. */ }
  }
  private forget(id: string) {
    this.active.delete(id); this.dirty.delete(id);
    this.taskWatchers.get(id)?.close(); this.taskWatchers.delete(id);
  }
  livenessReasons() {
    const operations = [...this.active.values()].flatMap(entry => entry.reason ? [entry.reason] : []);
    return operations.concat(this.deliveryDriftAdvice?.livenessReasons() ?? []);
  }
  manages(operationId: string) { return this.active.has(operationId); }
  canHandoffRunner(operationId: string, taskId: string) {
    const entry = this.active.get(operationId);
    if (!entry || entry.reason?.kind !== "runner" || entry.reason.id !== taskId
      || entry.grant.epoch !== this.epoch || entry.grant.hostId !== this.hostId) return false;
    const operation = this.store.getOperation(operationId);
    const grant = this.store.resultSupervision(operationId);
    const hasExactAuthority = operation?.phase === "running" && operation.taskId === taskId && operation.launchToken === entry.grant.launchToken
      && operation.supervision?.hostId === this.hostId && operation.authorityRef === entry.grant.authorityRef
      && isDeepStrictEqual(operation.owner, entry.grant.owner) && isDeepStrictEqual(grant, entry.grant);
    if (!hasExactAuthority) return false;
    const inspection = createLocalSupervisor({ directory: entry.grant.directory }).snapshot(taskId);
    return inspection?.token === entry.grant.launchToken && !inspection.terminal
      && !!inspection.claim && verifyRunnerIdentity(inspection.claim) === "verified";
  }
  reconcile(exactOperationId?: string) {
    if (this.closed) return;
    const release = this.budget.enter("control");
    if (!release) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => this.reconcile(), 1000); this.timer.unref(); return;
    }
    this.metrics.passes++;
    try {
      this.shared?.verify();
      this.observationReason = undefined;
      try {
      const page = this.store.resultSupervisionChanges(this.position);
      this.metrics.feedPages++;
      if (page.reset) {
        this.metrics.restores++;
        const grants = this.store.resultSupervisions(true, this.shared ? this.hostId : undefined);
        const ids = new Set(grants.map((grant: any) => grant.operationId));
        for (const id of this.active.keys()) if (!ids.has(id)) this.forget(id);
        for (const grant of grants) this.retain(grant);
        this.sharedRecoveryCursor = this.nextSharedRecovery = 0;
      } else for (const id of page.operationIds) {
        const grant = this.store.resultSupervision(id);
        const operation = this.store.getOperation(id);
        if (grant && operation?.phase === "running" && !operation.terminalRevision) {
          if (!this.shared || grant.epoch === this.epoch) { this.retain(grant); this.dirty.add(id); }
          else if (this.active.has(id)) this.retain(grant);
        }
        else this.forget(id);
      }
      // Restart always restores authority; this in-memory position never authorizes work.
      this.position = { generation: page.generation, seq: page.seq };
      if (page.more) this.schedule();
      } catch (error) {
        // Feed recovery must not suppress deadlines for already captured work.
        this.observationReason = String(error);
      }
      const now = Date.now();
      const discoverShared = this.shared && this.discoverShared();
      if (discoverShared && now >= this.nextSharedRecovery) {
        this.nextSharedRecovery = now + verificationIntervalMs;
        try {
          const page = sharedResultSupervisionPage(this.shared!, this.store, this.sharedJournal, this.sharedRecoveryCursor, id => this.active.has(id));
          this.sharedRecoveryCursor = page.next;
          this.scanning = page.scanning;
          for (const grant of page.eligible) this.retain(grant);
        } catch (error) { this.observationReason ??= String(error); }
      }
      for (const [id, entry] of this.active) if (entry.due <= now) this.dirty.add(id);
      if (this.shared && exactOperationId) {
        // A scoped status read has already found terminal runner evidence. It
        // can request an exact recheck ahead of the background recovery cursor.
        const exact = this.store.getOperation(exactOperationId);
        const grant = exact?.phase === "running" && this.store.resultSupervision(exactOperationId);
        if (grant) {
          this.retain(grant);
          this.dirty.add(exactOperationId);
        }
      }
      const pending = exactOperationId && this.dirty.has(exactOperationId)
        ? [exactOperationId, ...Array.from(this.dirty).filter(id => id !== exactOperationId)] : [...this.dirty];
      for (const id of pending.slice(0, ENTITY_BUDGET)) {
        this.dirty.delete(id);
        const entry = this.active.get(id)!;
        let grant = entry.grant;
        if (this.shared && grant.epoch !== this.epoch && (!discoverShared || (!this.scanning && id !== exactOperationId))) {
          this.forget(id); continue;
        }
        this.metrics.deadlineLatenessMs = Math.max(this.metrics.deadlineLatenessMs, Math.max(0, now - entry.due));
        entry.due = now + verificationIntervalMs;
        const operation = this.store.getOperation(grant.operationId);
        if (!operation || operation.terminalRevision > 0) { this.forget(id); continue; }
        const sharedRecovery = this.shared && grant.epoch !== this.epoch;
        entry.reason = undefined;
        const uncertain = (reason: string) => {
          this.observationReason = reason;
          entry.failure = reason;
          entry.uncertainSince ??= now;
          if (now < entry.uncertainSince + this.verificationMs) entry.reason = {
            kind: "verification", id: operation.taskId, operationId: operation.operationId,
            owner: operation.owner, lastProgressAt: entry.uncertainSince,
            nextDeadline: entry.uncertainSince + this.verificationMs, recovery: reason,
          };
          // A peer has no task watcher. Keep its fenced retry eligible so late
          // exact terminal evidence can be imported after the diagnostic expires.
          else if (!sharedRecovery) entry.due = Infinity;
          if (entry.reason) entry.due = Math.min(entry.due, entry.uncertainSince + this.verificationMs);
        };
        try {
        if (grant.capability?.adapter !== "background-results-v1" || !grant.capability.captured || !grant.capability.current) {
          uncertain("permission-unavailable: captured Background adapter or permission source unavailable");
          continue;
        }
        if (!this.shared && grant.epoch !== this.epoch) {
          // Daemon startup has already proved the preceding root owner exited.
          grant = { ...grant, hostId: this.hostId, epoch: this.epoch };
          this.store.recoverResultSupervision(grant);
          entry.grant = grant;
        }
        if (this.shared && grant.directory !== this.shared.supervisorDirectory) {
          uncertain("coordination-compatibility: runner directory is outside shared Background");
          continue;
        }
        if (sharedRecovery) {
          const owner = this.sharedJournal.executionOwner(operation.operationId);
          // The admitting host remains the execution owner. A peer only needs
          // publication authority once the exact runner has finished.
          if (!owner || grant.epoch !== owner.instance || grant.hostId !== `server:${owner.instance}`) continue;
          if (id !== exactOperationId && !hasRecoveryLaunch(this.shared!, operation.taskId)) { this.forget(id); continue; }
          if (!withSharedRecoveryFence(grant.directory, operation.taskId, () => executionOwnerAbsent(owner))) continue;
        }
        this.metrics.inspections++;
        // Publication uses the fenced verdict, never the diagnostic alive flags.
        const inspection = createLocalSupervisor({ directory: grant.directory }).inspect(operation.taskId, {
          includeLiveness: !this.shared,
        });
        if (!inspection || inspection.token !== grant.launchToken) {
          uncertain("reconciling: exact runner evidence unavailable; no replacement command is permitted");
          continue;
        }
        if (!inspection.terminal && (inspection.fenceBusy || !(inspection.claim?.linuxStartToken || inspection.claim?.pidStartTime))) {
          uncertain("reconciling: runner start identity or state fence is unverified; no takeover is permitted");
          continue;
        }
        if (inspection.terminal) {
          const recovery = sharedRecovery
            ? { ...grant, hostId: this.hostId, epoch: this.epoch, expectedEpoch: grant.epoch } : undefined;
          this.intakeDeliveryWatch(operation, grant.capability.captured.deliveryWatch, inspection);
          this.shared?.onStage?.('before-result-commit');
          const result = this.store.publishSupervisedResult({ operationId: operation.operationId,
            epoch: this.epoch, recovery, publication: supervisorTerminalPublication(operation, inspection) });
          if (this.shared) confirmSharedCancellation(this.store, grant.directory, result.operation, inspection);
          this.metrics.publications++; this.forget(id);
        } else {
          entry.failure = undefined;
          entry.uncertainSince = undefined;
          entry.reason = { kind: "runner", id: operation.taskId, operationId: operation.operationId,
            launchToken: grant.launchToken, owner: operation.owner, directory: grant.directory,
            lastProgressAt: inspection.command?.startedAt ?? inspection.claim?.claimedAt ?? inspection.launch.createdAt,
            nextDeadline: entry.due, recovery: "observe-existing-runner" };
        }
        } catch (error) { uncertain(String(error)); }
      }
      this.observationReason ??= [...this.active.values()].find(entry => entry.failure)?.failure;
      try { if (!this.shared) this.reconcileAssignmentCleanup(); }
      catch (error) { this.assignmentCleanupReason = `Assignment cleanup: ${String(error)}`; }
    } catch (error) { this.observationReason = String(error); }
    finally {
      release();
      if (this.timer) clearTimeout(this.timer);
      if (this.dirty.size) this.schedule();
      // A cheap journal page repairs missed database hints; task inspections are
      // charged only to exact dirty identities or their liveness deadline.
      const next = [...this.active.values()].reduce((deadline, entry) => Math.min(deadline, entry.due), Date.now() + verificationIntervalMs);
      this.timer = setTimeout(() => this.reconcile(), Math.max(1, next - Date.now()));
      this.timer.unref();
    }
  }
  intakeDeliveryWatch(operation: Parameters<typeof consumeDeliveryWatchTerminal>[2], deliveryWatch: DeliveryWatchCapture | undefined, inspection: SupervisorInspection) {
    if (!deliveryWatch || this.closed || !supervisorFeatureEnabled()) return;
    try {
      const reviews = this.store.supervisorReviews();
      consumeDeliveryWatchTerminal(this.root, reviews, operation, deliveryWatch, inspection, undefined,
        (record, review, sessionFile, current) => {
          this.deliveryDriftAdvice ??= new DeliveryDriftAdvice(this.root, reviews);
          this.deliveryDriftAdvice.enrich(record, review, sessionFile, current);
        });
    } catch (error) { this.observationReason = `Delivery drift evidence unavailable: ${String(error)}`; }
  }
  private reconcileAssignmentCleanup() {
    if (this.assignmentCleanup) return;
    const cursor = this.assignmentCleanupCursor;
    const [candidate] = this.store.serverAssignmentCleanup(1, cursor);
    this.assignmentCleanupCursor = candidate && { hostId: candidate.operation.supervision.hostId, operationId: candidate.operation.operationId };
    if (candidate) this.advanceAssignmentCleanup(candidate);
    else if (!cursor) this.assignmentCleanupReason = undefined;
  }

  /** At idle, inspect the durable queue even when the last stop promise has settled. */
  hasCleanupAtIdle(revision: number): boolean {
    if (this.assignmentCleanup) return true;
    const release = this.budget.enter("control");
    if (!release) return true;
    try {
      const after = this.idleCleanupCursor?.revision === revision ? this.idleCleanupCursor : undefined;
      const page = this.store.serverAssignmentCleanup(ENTITY_BUDGET, after);
      this.idleCleanupCursor = undefined;
      for (const candidate of page) {
        try { this.advanceAssignmentCleanup(candidate); }
        catch (error) { this.assignmentCleanupReason = `Assignment cleanup for ${candidate.operation.taskId}: ${String(error)}`; }
        if (this.assignmentCleanup) return true;
      }
      if (page.length < ENTITY_BUDGET) return false;
      const last = page.at(-1).operation;
      this.idleCleanupCursor = { hostId: last.supervision.hostId, operationId: last.operationId, revision };
      return true;
    } finally { release(); }
  }

  private advanceAssignmentCleanup({ operation, grant }: { operation: any; grant: any }) {
    if (!grant || (operation.terminalRevision === 0 && grant.epoch !== this.epoch) || grant.launchToken !== operation.launchToken || grant.hostId !== operation.supervision?.hostId ||
        grant.capability?.adapter !== "background-results-v1" || !grant.capability.captured || !grant.capability.current) {
      this.assignmentCleanupReason = `Assignment cleanup for ${operation.taskId}: exact supervision authority unavailable`;
      return;
    }
    const supervisor = createLocalSupervisor({ directory: grant.directory });
    const inspection = supervisor.snapshot(operation.taskId);
    const stop = readStopRequest(grant.directory, operation.taskId);
    if (inspection?.token !== operation.launchToken || (stop && stop.token !== operation.launchToken)) {
      this.assignmentCleanupReason = `Assignment cleanup for ${operation.taskId}: exact launch evidence unavailable`;
      return;
    }
    this.assignmentCleanupReason = `Assignment cleanup for ${operation.taskId}: waiting for supervisor evidence`;
    if (inspection.terminal) {
      if (inspection.status !== "lost" && inspection.result?.groupCleanup !== "unproven") return;
      const pgid = inspection.command?.pgid ?? inspection.command?.pid;
      if (inspection.neverClaimed || processGroupExitVerified(pgid, inspection.cleanup?.groupEmpty)) {
        this.store.verifyAssignmentCleanup(operation.operationId, operation.launchToken, operation.terminalRevision);
        return;
      }
      this.assignmentCleanupReason = `Assignment cleanup for ${operation.taskId}: process group exit unverified`;
      // A group with an unprovable leader stays on the durable queue for recovery.
      if (!pgid || verifyProcessIdentity(inspection.command.pid, inspection.command.pidStartTime) !== "verified") return;
    }
    this.assignmentCleanup = supervisor.stop(operation.taskId, { token: operation.launchToken, reason: "owning assignment ended" })
      .catch((error: unknown) => { this.assignmentCleanupReason = `Assignment cleanup for ${operation.taskId}: ${String(error)}`; })
      .finally(() => { this.assignmentCleanup = undefined; });
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true; if (this.timer) clearTimeout(this.timer); this.watcher?.close();
    for (const watcher of this.taskWatchers.values()) watcher.close();
    this.taskWatchers.clear();
    if (this.assignmentCleanup || this.deliveryDriftAdvice) {
      this.closing = Promise.allSettled([this.assignmentCleanup, this.deliveryDriftAdvice?.close()]).then(() => this.releaseStore());
    } else {
      this.releaseStore();
      this.closing = Promise.resolve();
    }
    return this.closing;
  }
}
