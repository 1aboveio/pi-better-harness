import { processMatchesStart } from "../daemon-owner.ts";
// @ts-expect-error Generated canonical runner identity checks.
import { verifyRunnerIdentity } from "./domain/background/supervisor/identity.mjs";
import { createRequire } from "node:module";
import { realpath } from "node:fs/promises";
import { readFileSync, realpathSync, statSync, mkdirSync, watch, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
// @ts-expect-error Generated canonical passive runner observation.
import { snapshot } from "./domain/background/snapshot.mjs";
// @ts-expect-error Generated canonical registry queries.
import { observeOriginActivity, beginOriginIndexScan, observationRevisionForOrigin, belongsToOrigin, metaPathFor, getRegistryIoMetrics } from "./domain/background/registry.mjs";
// @ts-expect-error Generated canonical progress policy.
import { supervisedProgress } from "./domain/background-service/supervised-progress.domain.mjs";
import { BackgroundHistory } from "./background-history.ts";
import type { WorkScope } from "./read-model.ts";
import { ENTITY_BUDGET } from "./work-budget.ts";
import { isSqliteLockContention } from "./log-checkpoints.ts";
// @ts-expect-error Shared durable observation inbox, not execution authority.
import { AssignmentInbox } from "./domain/assignment-inbox.mjs";

type LegacyActivity = { rows: any[]; deadline: number | null; signature: string; index: string };
type BackgroundOrigin = { cwd: string; sessionId?: string };
type WorkspaceTarget = { path: string; issue?: string };
function unresolvedWorkspace(cwd: string, error: unknown): WorkspaceTarget {
  return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
    ? { path: cwd } : { path: cwd, issue: String(error) };
}
type BackgroundScope = { origin: BackgroundOrigin; durableWorkspace: string; durableKey: string; workspaceIssue?: string; bindingDirty?: boolean; rows: any[]; references: number;
  version: number; signature: string; local?: LegacyActivity; workspace?: LegacyActivity; legacyDeadline: number | null; recentDeadline?: number; recentDirty?: boolean; legacyDirty?: boolean;
  pending: any[]; pendingRevision?: number; recent: any[]; recentRevision?: number;
  waits: ParentBackgroundWait[]; waitRevision?: number };
export interface ParentBackgroundWait {
  waitId: string;
  generation: number;
  phase: "waiting" | "ready";
  goalAnchor: string | null;
  owner: { sessionId: string; workspace: string; branchId: string | null; goalId: string | null };
  dependencies: Array<{ id: string; terminalRevision: number; terminalOutcome: string | null }>;
}
type ScopedOwners = { keys: Set<string>; sql: string; args: string[] };
const DISCOVERY_PAGE_SIZE = 256;
const malformedHistoryContext = Symbol("malformed terminal history context");

function runnerReasons(op: any, inspection: any) {
  const claim = inspection?.claim;
  if (!claim || inspection.terminal || inspection.token !== op.launch_token) return [];
  if (claim.linuxStartToken ? verifyRunnerIdentity(claim) !== "verified" : !processMatchesStart(claim.pid, claim.pidStartTime)) return [];
  return [{ kind: "runner", id: op.task_id, owner: { kind: op.owner_kind, sessionId: op.owner_session_id, workspace: op.owner_workspace }, operationId: op.operation_id,
    lastProgressAt: inspection.command?.startedAt ?? claim.claimedAt,
    nextDeadline: inspection.launch.timeoutSeconds ? inspection.launch.createdAt + inspection.launch.timeoutSeconds * 1000 : null,
    recovery: "observe-existing-runner" }];
}

/** Root-owned query connection; never opens a supervisor or mutates source facts. */
export class BackgroundObservation {
  private ownDb: any;
  private readConnection?: (refresh?: boolean) => any;
  private get db(): any { return this.readConnection ? this.readConnection(false) : this.ownDb; }
  private get observationActive() { return Boolean(this.db?.observationActive); }
  private identity?: string;
  private knownCoordinator = false;
  private rows: any[] = [];
  private runnerObservations = new WeakMap<object, { operation: any; inspection: any; reasons?: ReturnType<typeof runnerReasons> }>();
  private terminalProjections = new Map<string, { version: string; authority: string; directory: string; operation: any; inspection: any; row: any; dependencyVersion?: number }>();
  private hasInputVersions = false;
  private inbox: any;
  private indexDb: any;
  private initialized = false;
  get ready() { return this.initialized && !this.closed; }
  private dirtyOperations = new Set<string>();
  private scopeVersions = new Map<string, number>();
  private watchers = new Map<string, FSWatcher>();
  private repairAfter = "";
  private recentRepairAfter: [number, string] = [0, ""];
  private nextHistoryRepair = 0;
  private repairIds = new Set<string>();
  private changedOperations = new Map<string, any>();
  private scheduled = false;
  private expiry?: ReturnType<typeof setTimeout>;
  private closed = false;
  private repairComplete = false;
  private changed: () => void;
  private rowSignatures = new Map<string, string>();
  private nextScopeVersion = 0;
  private directory: string;
  private enabled = false;
  private unscopedAllRequested = false;
  private allSubscriptions = 0;
  private reading?: WorkScope;
  private get allRequested() { return this.unscopedAllRequested || this.allSubscriptions > 0 || this.reading?.backgroundAll === true; }
  private get broadDemand() { return this.allRequested || this.historySubscriptions > 0; }
  private history?: BackgroundHistory;
  private historySubscriptions = 0;
  private legacy = new Map<string, BackgroundScope>();
  private pollingWorkspaces = false;
  private resolvedWorkspaces = new WeakMap<BackgroundScope, WorkspaceTarget>();
  private retainedParentKeys?: Set<string>;
  private legacyIndexState?: { roots: string; missing: Set<string> };
  private recentRevision?: number;
  private recent: any[] = [];
  private readonly scoped: boolean;
  private demandKey?: string;
  private scopeDirty = false;
  private taskOperations = new Map<string, string>();
  status: "ready" | "rebuilding" | "degraded" = "rebuilding";
  reason?: string;
  get connectionCount() { return this.readConnection ? 0 : this.ownDb ? 1 : 0; }
  get scopeCount() { return this.legacy.size; }
  prepareQuery(): void {
    if (!this.ready) return;
    if (this.observationActive) return;
    if (!this.enabled || !this.db || !this.hasInputVersions) return;
    // Native mutations can commit between the last scheduled observation and
    // the next list. Reuse the durable bounded inbox before cache validation.
    const batch = this.inbox.receive(this.db, this.identity);
    if (batch.size && this.refresh({ pollLegacy: false })) this.changed();
    if (this.inbox.hasPendingChanges) this.schedule();
  }
  private sourceRevision(scope: WorkScope, revision = observationRevisionForOrigin): string[] {
    if (!this.ready || !scope.cwd) return [];
    const workspace = revision({ cwd: scope.cwd });
    return scope.sessionId ? [revision({ cwd: scope.cwd, sessionId: scope.sessionId }), workspace] : [workspace];
  }
  contentRevision(scope: WorkScope, fromRefresh: boolean): string {
    if (!this.ready || !scope.cwd) return JSON.stringify([this.status, this.reason]);
    const entry = this.legacyScope(scope, !fromRefresh);
    if (scope.backgroundHistory) return JSON.stringify([entry.version, this.history?.revisionFor(scope, entry.durableWorkspace),
      this.historyStatus, this.historyReason, this.status, this.reason]);
    const legacy = fromRefresh || entry.workspaceIssue ? undefined : this.sourceRevision(scope);
    return JSON.stringify([entry.version, this.status, this.reason, legacy]);
  }
  get registryMetrics() { return getRegistryIoMetrics(); }
  private get inboxMetrics() {
    if (this.ready) {
      try { return this.inbox.metrics; }
      catch (error) { if (!isSqliteLockContention(error)) throw error; }
    }
    return { available: false, received: null, applied: null, pending: null };
  }
  get changeMetrics() { const metrics = this.inboxMetrics, available = this.ready && metrics.available !== false;
    return { ...metrics, coverage: this.hasInputVersions ? "cooperative-journal-and-exact-files" : "legacy-bounded-repair",
    operationRepairComplete: available && this.repairComplete, repairAfter: available ? this.repairAfter : null, queuedHints: this.dirtyOperations.size,
    fileCoverage: "active-and-retained; historical-files-only-when-history-requested" }; }
  livenessReasons(options: { refresh?: boolean } = {}) {
    if (!this.ready) throw new Error("Background inbox coverage is unverified");
    if (options.refresh === false && this.enabled && this.status === "ready") {
      return this.rows.flatMap(row => {
        const seen = this.runnerObservations.get(row);
        if (!seen) return [];
        return seen.reasons ??= runnerReasons(seen.operation, seen.inspection);
      });
    }
    if (options.refresh !== false) {
      this.enabled = true;
      this.refresh({ pollLegacy: false, checkRunning: true });
    }
    if (!this.db) return [];
    let operations: any[] = [];
    try {
      // The file may be visible before its writer commits the initial schema.
      // Keep publication alive and report unverified background state until refresh.
      const version = this.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()?.value;
      if (!["1", "2", "3", "4"].includes(version)) return [];
      operations = this.db.prepare("SELECT * FROM operations WHERE phase = 'running' AND observer_kind = 'local-supervisor' AND terminal_revision = 0").all();
    }
    catch (error) { this.status = "degraded"; this.reason = String(error); return []; }
    return operations.flatMap((op: any) => {
      try {
        const directory = this.directoryFor(op);
        const cached = this.terminalProjections.get(op.operation_id);
        const inspection = cached?.authority === JSON.stringify([op, directory]) ? cached.inspection : snapshot(directory, op.task_id);
        if (!cached || cached.authority !== JSON.stringify([op, directory])) this.metrics.runnerSnapshots++;
        return runnerReasons(op, inspection);
      } catch (error) { this.status = "degraded"; this.reason = String(error); return []; }
    });
  }
  readonly metrics = { runnerSnapshots: 0, activeQueries: 0, historyQueries: 0, inputStats: 0, dependencyQueries: 0, projectionHits: 0, workspaceResolutions: 0,
    repairEntries: 0, exactHints: 0, journalEntities: 0, overflows: 0, activeRows: 0, exactOperationQueries: 0,
    sourceWork: { active: { stats: 0, waits: 0, snapshots: 0 }, repair: { stats: 0, waits: 0, snapshots: 0 }, history: { stats: 0, waits: 0, snapshots: 0 } } };
  private schedule() {
    if (!this.ready || this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => { this.scheduled = false; if (!this.closed && this.refresh({ pollLegacy: false })) this.changed(); });
  }
  private oweRepair() {
    this.inbox.db.prepare(`INSERT OR REPLACE INTO ${this.inbox.prefix}background_file_repair VALUES(1,?,'',0)`).run(this.identity ?? "");
    this.repairAfter = ""; this.repairComplete = false;
  }
  private observeDirectory(directory: string) {
    if (this.watchers.has(directory)) return;
    try {
      const watcher = watch(directory, { recursive: true }, (_event, file) => {
        if (this.closed) return;
        const match = file && /^(?:observed[/\\]([^/\\]+)\.json|tasks[/\\]([^/\\]+)[/\\](?:launch|claim|command|result|lost|stop|cleanup|progress)\.json)$/.exec(String(file));
        if (match) {
          const id = (match[1] ?? match[2])!;
          // Foreign file events cannot initiate a task read in a scoped worker.
          // New tasks enter through the journal or the scoped repair inventory.
          const operationId = this.scoped && !this.broadDemand
            ? this.scopeDirty ? undefined : this.taskOperations.get(id)
            : this.db?.prepare("SELECT operation_id FROM operations WHERE task_id=? AND observer_kind='local-supervisor'").get(id)?.operation_id;
          if (operationId) {
            if (this.dirtyOperations.size < 256) this.dirtyOperations.add(operationId);
            else { this.oweRepair(); this.metrics.overflows++; }
            if (!String(file).endsWith("progress.json")) this.history?.invalidateOperation(operationId);
            this.metrics.exactHints++;
          } else return;
        } else if (!file) { this.oweRepair(); this.metrics.overflows++; }
        else return;
        this.schedule();
      });
      watcher.on("error", () => { watcher.close(); this.watchers.delete(directory); this.status = "degraded"; this.reason = "Background watcher failed; bounded repair required"; this.oweRepair(); this.schedule(); });
      this.watchers.set(directory, watcher);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  private directoryFor(op: any): string {
    if (!op.supervision_host_id?.startsWith("server:")) return this.directory;
    const row = this.db.prepare("SELECT value FROM coordinator_state WHERE key = ?").get(`result-supervision-v1:${op.operation_id}`);
    if (!row) throw new Error("Captured result-supervision directory unavailable");
    const grant = JSON.parse(row.value);
    if (grant.launchToken !== op.launch_token || typeof grant.directory !== "string") throw new Error("Captured runner execution identity differs");
    return grant.directory;
  }
  private readonly coordinatorPath: string;
  private readonly inboxPath: string;
  constructor(root: string, directory = join(tmpdir(), process.env.VITEST_POOL_ID ? `pi-better-background-tasks-vitest-${process.env.VITEST_POOL_ID}` : "pi-better-background-tasks", "supervisor"), indexDb?: any, changed = () => {}, readConnection?: (refresh?: boolean) => any, options: { defer?: boolean; coordinatorPath?: string; inboxPath?: string; scoped?: boolean } = {}) {
    this.readConnection = readConnection;
    this.changed = changed;
    this.directory = directory;
    this.coordinatorPath = options.coordinatorPath ?? join(root, "operation-coordinator.sqlite");
    this.inboxPath = options.inboxPath ?? join(root, "runtime-read-repair", "background.sqlite");
    this.scoped = options.scoped === true;
    this.indexDb = indexDb;
    if (this.inboxPath !== ":memory:") mkdirSync(dirname(this.inboxPath), { recursive: true });
    // Create the owner's in-memory history tables once, never per acquisition attempt.
    if (indexDb) this.history = new BackgroundHistory(indexDb, directory, () => {
      if (!this.ready) throw new Error("Background inbox coverage is unverified");
      if (this.status === "degraded") throw new Error(this.reason);
      return this.db;
    }, operations => this.project(operations, false), changed, op => this.directoryFor(op), () => !this.scoped || this.historySubscriptions > 0);
    if (!options.defer) this.initialize();
  }
  private scopedOwners(): ScopedOwners | undefined {
    if (!this.scoped || this.broadDemand) return;
    const parents = new Set<string>();
    for (const entry of this.legacy.values()) if (this.demands(entry) && !entry.workspaceIssue && entry.origin.sessionId) {
      parents.add(JSON.stringify([entry.origin.cwd, entry.origin.sessionId]));
      parents.add(entry.durableKey);
    }
    const keys = new Set(parents);
    const owners = [...parents].map(key => ["parent-session", ...JSON.parse(key)]);
    // Bindings are candidate visibility only. project() still validates the
    // captured assignment and exact branch/goal authority for each worker.
    if (parents.size && this.db?.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_bindings'").get()) {
      const workers = this.db.prepare(`SELECT DISTINCT json_extract(owner_json,'$.workspace') AS workspace,
        json_extract(owner_json,'$.sessionId') AS session FROM assignment_bindings
        WHERE (json_extract(recipient_json,'$.workspace'),json_extract(recipient_json,'$.sessionId')) IN
          (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))
        AND json_extract(recipient_json,'$.kind')='parent-session'`).all(JSON.stringify([...parents].map(key => JSON.parse(key))));
      for (const worker of workers) {
        keys.add(JSON.stringify([worker.workspace, worker.session]));
        owners.push(["worker-conversation", worker.workspace, worker.session]);
      }
    }
    return { keys, sql: ` AND (owner_kind,owner_workspace,owner_session_id) IN
      (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?))`,
      args: [JSON.stringify(owners.sort())] };
  }
  private demands(entry: BackgroundScope) {
    return !this.scoped || entry.references > 0 ||
      (entry.origin.cwd === this.reading?.cwd && entry.origin.sessionId === this.reading?.sessionId);
  }
  initialize(): void {
    if (this.closed) throw new Error("Background observation is closed");
    if (this.ready) return;
    if (this.indexDb?.isTransaction) throw new Error("Background initialization requires an unpinned owner");
    if (this.inbox) throw new Error("Background inbox cleanup is incomplete");
    const inbox = this.indexDb
      ? new AssignmentInbox(this.inboxPath, this.indexDb, { entityPrefix: "background:" })
      : new AssignmentInbox(this.inboxPath, { entityPrefix: "background:" });
    try {
      inbox.db.exec(`CREATE TABLE IF NOT EXISTS ${inbox.prefix}background_file_repair(singleton INTEGER PRIMARY KEY CHECK(singleton=1), identity TEXT, after_id TEXT, complete INTEGER)`);
      const repair = inbox.db.prepare(`SELECT * FROM ${inbox.prefix}background_file_repair WHERE singleton=1`).get();
      if (repair) { this.identity = repair.identity || undefined; this.knownCoordinator = Boolean(this.identity); this.repairAfter = repair.after_id; this.repairComplete = Boolean(repair.complete); }
      this.inbox = inbox;
      this.initialized = true;
    } catch (error) {
      try { inbox.close(); }
      catch (cleanup) {
        this.inbox = inbox;
        throw new AggregateError([error, cleanup], "Background initialization and owned cleanup failed");
      }
      throw error;
    }
  }
  refresh({ pollLegacy = true, checkRunning = false } = {}): boolean {
    if (!this.ready) return false;
    if (this.observationActive) return false;
    if (!this.enabled) return false;
    let observation: { commit(): void; release(): void } | undefined;
    const previousIdentity = this.identity;
    const historyStatus = this.historyStatus;
    const previousScopes = new Map<string, BackgroundScope>();
    const saveScope = (key: string, entry: BackgroundScope) => {
      if (!previousScopes.has(key)) previousScopes.set(key, { ...entry });
    };
    const previous = { rows: this.rows, rowSignatures: this.rowSignatures,
      terminalProjections: new Map(this.terminalProjections), scopeVersions: new Map(this.scopeVersions), recent: this.recent,
      recentRevision: this.recentRevision, recentRepairAfter: this.recentRepairAfter, nextHistoryRepair: this.nextHistoryRepair, repairAfter: this.repairAfter, repairComplete: this.repairComplete,
      dirtyOperations: new Set(this.dirtyOperations), changedOperations: new Map(this.changedOperations),
      taskOperations: new Map(this.taskOperations), demandKey: this.demandKey, scopeDirty: this.scopeDirty };
    try {
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
      const path = this.coordinatorPath;
      let identity;
      try { const info = statSync(path, { bigint: true }); identity = `${info.dev}:${info.ino}`; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (identity !== this.identity) { this.repairAfter = ""; this.repairComplete = false; this.scopeVersions.clear(); this.terminalProjections.clear(); this.taskOperations.clear(); this.recentRevision = undefined; this.recent = []; for (const [key, entry] of this.legacy) { saveScope(key, entry); entry.pendingRevision = undefined; entry.recentRevision = undefined; entry.recent = []; entry.recentDeadline = undefined; } this.history?.invalidate(); this.ownDb?.close(); this.ownDb = undefined; this.identity = identity; }
      if (!identity && this.knownCoordinator) throw new Error("Coordinator source disappeared; retaining the previous observation");
      if (identity) {
        if (this.readConnection) {
          const source = this.readConnection();
          observation = source?.beginSnapshot?.();
        }
        else this.ownDb ??= new DatabaseSync(path, { readOnly: true });
        this.knownCoordinator = true;
        const version = this.db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()?.value;
        if (!["1", "2", "3", "4"].includes(version)) throw new Error("Unsupported coordinator schema");
        this.hasInputVersions = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='background_input_versions'").get());
      }
      this.metrics.activeQueries++;
      const owners = this.scopedOwners();
      const demandKey = owners?.args[0] ?? "all";
      const demandChanged = this.scoped && (this.scopeDirty || this.demandKey !== demandKey);
      if (demandChanged) {
        this.demandKey = demandKey;
        this.scopeDirty = false;
        this.repairAfter = "";
        this.recentRepairAfter = [0, ""];
        this.repairComplete = false;
        this.terminalProjections.clear();
        this.taskOperations.clear();
        // Hints accepted under the previous demand cannot select exact reads
        // after it ends. The inventory and bounded repair rebase on current demand.
        this.dirtyOperations.clear();
      }
      let batch: any;
      if (this.db && this.hasInputVersions) {
        batch = this.inbox.receive(this.db, this.identity);
        if (batch.size) this.history?.sourceChangedWhileIdle();
        for (const [scope, seq] of batch) if (scope !== "*") {
          const [session, workspace, operationId] = JSON.parse(scope);
          const key = JSON.stringify([workspace, session]);
          const previousTask = this.terminalProjections.get(operationId)?.operation.task_id;
          if (!owners || owners.keys.has(key) || (previousTask && this.taskOperations.get(previousTask) === operationId)) {
            this.dirtyOperations.add(operationId);
            this.scopeVersions.set(key, Number(seq));
          }
          this.metrics.journalEntities++;
        }
        if (batch.has("*")) { this.repairComplete = false; this.repairAfter = ""; this.terminalProjections.clear(); this.recentRevision = undefined; for (const [key, entry] of this.legacy) { saveScope(key, entry); entry.recentRevision = undefined; entry.pendingRevision = undefined; } this.history?.invalidate(); }
      }
      const revision = this.hasInputVersions ? Math.max(0, ...this.scopeVersions.values())
        : Number(this.db?.prepare("SELECT value FROM coordinator_state WHERE key = 'change_revision'").get()?.value ?? 0);
      this.changedOperations.clear();
      this.repairIds.clear();
      if (this.db) this.repairOperations(pollLegacy, owners);
      for (const row of demandChanged ? [] : this.rows) {
        if ((row.progress?.nextDeadline ?? Infinity) <= Date.now()) this.dirtyOperations.add(row.operationId);
      }
      const hasPendingIndex = Boolean(this.db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='background_parent_callbacks'").get());
      if (this.db) for (const id of this.dirtyOperations) {
        if (this.changedOperations.has(id)) continue;
        this.metrics.exactOperationQueries++;
        const op = this.db.prepare("SELECT * FROM operations WHERE operation_id=?" + (owners?.sql ?? "")).get(id, ...(owners?.args ?? []));
        this.changedOperations.set(id, op);
        if (owners && !op) {
          const previous = this.terminalProjections.get(id);
          if (previous) this.taskOperations.delete(previous.operation.task_id);
          this.terminalProjections.delete(id);
        }
      }
      const inventory = demandChanged || checkRunning || pollLegacy || !this.hasInputVersions || this.status !== "ready" || batch?.has("*") || identity !== previousIdentity;
      const operations = inventory && this.db
        ? this.db.prepare(`SELECT * FROM operations${owners ? " INDEXED BY operations_owner" : ""} WHERE phase = 'running' AND observer_kind = 'local-supervisor'` + (owners?.sql ?? "")).all(...(owners?.args ?? []))
        : [...this.changedOperations.values()].filter(op => op?.phase === "running" && op.observer_kind === "local-supervisor");
      this.metrics.activeRows += operations.length;
      // Active snapshots retain a bounded recent window. Complete history is
      // available through the separately paginated history index.
      if (this.allRequested && this.db && (this.recentRevision === undefined || !this.hasInputVersions && this.recentRevision !== revision)) {
        this.recent = this.db.prepare(`SELECT * FROM operations WHERE observer_kind='local-supervisor'
          AND terminal_at >= ? AND terminal_revision > 0
          ORDER BY terminal_at DESC, operation_id DESC LIMIT ?`).all(Date.now() - 30000, DISCOVERY_PAGE_SIZE);
        this.recentRevision = revision;
      } else if (this.allRequested) {
        const recent = new Map(this.recent.map(op => [op.operation_id, op]));
        for (const [id, op] of this.changedOperations) {
          if (op?.observer_kind === "local-supervisor" && op.terminal_revision > 0 && Date.now() - op.terminal_at < 30000) recent.set(id, op);
          else recent.delete(id);
        }
        this.recent = [...recent.values()].sort((a, b) => b.terminal_at - a.terminal_at || b.operation_id.localeCompare(a.operation_id)).slice(0, DISCOVERY_PAGE_SIZE);
        this.recentRevision = revision;
      } else {
        this.recent = [];
        this.recentRevision = undefined;
      }
      this.recent = this.recent.filter(op => Date.now() - op.terminal_at < 30000);
      const changedIds = new Set(this.changedOperations.keys());
      const previousRecent = new Set(previous.recent.map(op => op.operation_id));
      // A running-task inventory does not invalidate the global terminal window.
      // File hints and coordinator revisions select changed rows between repair passes.
      const retained = inventory && !pollLegacy && this.hasInputVersions && this.status === "ready"
        && !batch?.has("*") && identity === previousIdentity && this.recent.length
        ? new Map(this.rows.filter(row => row.terminal).map(row => [row.operationId, row])) : undefined;
      const runningCount = operations.length;
      for (const op of this.recent) {
        if (changedIds.has(op.operation_id) || !previousRecent.has(op.operation_id) ||
            (inventory && !retained?.has(op.operation_id))) operations.push(op);
        previousRecent.delete(op.operation_id);
      }
      const updated = this.project(operations);
      if (retained) {
        for (const row of updated.splice(runningCount)) retained.set(row.operationId, row);
        for (const op of this.recent) updated.push(retained.get(op.operation_id));
      }
      const rows = inventory ? updated : [...this.rows.filter(row => !changedIds.has(row.operationId)
        && !previousRecent.has(row.operationId)), ...updated];
      // A passive runner may finish before its manager publishes the outcome.
      // Invalidate history on that exact state transition, not on scope/projection
      // churn (which would continually restart a yielding history build).
      const previousRows = new Map(this.rows.map(row => [row.id, row]));
      const changedParents = new Set<string>();
      const recentParents = new Set<string>();
      const unknownPreviousParents = new Set<string>();
      const parentKey = (row: any) => {
        const owner = row?.owner?.kind === "parent-session" ? row.owner : row?.parentRecipient;
        return owner && JSON.stringify([owner.workspace, owner.sessionId]);
      };
      const signatures = new Map<string, string>();
      for (const row of rows) {
        const signature = previousRows.get(row.id) === row ? this.rowSignatures.get(row.id)! : JSON.stringify(row);
        signatures.set(row.id, signature);
        if (signature === this.rowSignatures.get(row.id)) continue;
        const before = previousRows.get(row.id);
        changedParents.add(parentKey(row));
        if (before) {
          changedParents.add(parentKey(before));
          if (before.status !== row.status || before.active !== row.active) this.history?.invalidateOperation(row.operationId);
        }
      }
      for (const row of this.rows) if (!signatures.has(row.id)) changedParents.add(parentKey(row));
      // One worker can be visible to one of many subscribed parents. Resolve its
      // files, waits and captured recipient once in this source refresh.
      const projected = new Map(rows.map(row => [row.operationId, row]));
      const now = Date.now();
      for (const [id, op] of this.changedOperations) {
        const prior = previous.terminalProjections.get(id)?.row;
        if (!prior && (this.dirtyOperations.has(id) || !op)) unknownPreviousParents.add(id);
        if (!op || !op.terminal_revision || op.terminal_at + 30000 <= now) {
          if (prior?.terminal && (!op || !op.terminal_revision)) recentParents.add(parentKey(prior));
          continue;
        }
        if (op.observer_kind !== "local-supervisor" || !this.legacy.size) continue;
        const direct = op.owner_kind === "parent-session" && JSON.stringify([op.owner_workspace, op.owner_session_id]);
        const entry = direct && this.legacy.get(direct);
        if (direct && !(entry && this.demands(entry)) && !prior) {
          this.retainedParentKeys ??= new Set([...this.legacy.values()].filter(entry => entry.references || !this.scoped).map(entry => entry.durableKey));
          if (!this.retainedParentKeys.has(direct)) continue;
        }
        if (!projected.has(id)) projected.set(id, this.project([op])[0]);
        const row = projected.get(id);
        if (prior !== row || this.dirtyOperations.has(id)) {
          recentParents.add(parentKey(prior));
          recentParents.add(parentKey(row));
        }
      }
      // Journal entries and runner hints say nothing about unrelated legacy files.
      // The periodic inventory verifies old writers even when no journal event arrives.
      const scan = (pollLegacy || this.status !== "ready") && [...this.legacy.values()].some(entry => this.demands(entry))
        ? beginOriginIndexScan(this.legacyIndexState) : undefined;
      const origins = new Map<string, LegacyActivity>();
      let changed = changedParents.size > 0 || this.status !== "ready";
      if (pollLegacy) void this.pollWorkspaces();
      for (const [key, retained] of this.legacy) {
        if (!this.demands(retained)) continue;
        let entry = retained;
        const target = entry.references && this.resolvedWorkspaces.get(entry);
        if (target) {
          saveScope(key, entry);
          entry = this.replaceWorkspace(key, entry.origin, target, entry.references);
        }
        if (entry.bindingDirty) {
          saveScope(key, entry);
          entry.bindingDirty = false;
          changed = true;
        }
        if (entry.workspaceIssue) continue;
        const scopedRevision = this.hasInputVersions ? Math.max(this.scopeVersions.get(key) ?? 0, this.scopeVersions.get(entry.durableKey) ?? 0) : revision;
        const expired = entry.legacyDeadline !== null && entry.legacyDeadline <= now;
        let local = entry.local, workspace = entry.workspace;
        if (scan || expired || !local) {
          local = this.observeOrigin(entry.origin, local, origins, scan?.revision);
          if (entry.origin.sessionId) workspace = this.observeOrigin({ cwd: entry.origin.cwd }, workspace, origins, scan?.revision);
        }
        const legacyChanged = entry.legacyDirty || local !== entry.local || workspace !== entry.workspace;
        const recentChanged = this.db && (entry.recentDirty || entry.recentRevision !== scopedRevision || recentParents.has(key) || recentParents.has(entry.durableKey)
          || (entry.recentDeadline ?? Infinity) <= now
          || (unknownPreviousParents.size > 0 && entry.recent.some(row => unknownPreviousParents.has(row.operationId))));
        const pendingChanged = hasPendingIndex && entry.origin.sessionId && entry.pendingRevision !== scopedRevision;
        const waitsChanged = this.db && entry.origin.sessionId && entry.waitRevision !== scopedRevision;
        let scopeChanged = changedParents.has(key) || changedParents.has(entry.durableKey);
        if (!pendingChanged && !waitsChanged && !recentChanged && !legacyChanged && !scopeChanged) continue;
        saveScope(key, entry);
        if (pendingChanged) this.refreshPending(entry, scopedRevision);
        if (waitsChanged) this.refreshWaits(entry, scopedRevision);
        if (recentChanged) {
          this.refreshRecent(entry, scopedRevision, projected, false);
          entry.recentDirty = false;
        }
        if (legacyChanged) {
          this.setLegacy(entry, local!, workspace);
          entry.legacyDirty = false;
        }
        if (recentChanged || pendingChanged || waitsChanged || legacyChanged) {
          const signature = this.scopeSignature(entry);
          scopeChanged ||= signature !== entry.signature;
          entry.signature = signature;
        }
        if (scopeChanged) { entry.version = ++this.nextScopeVersion; changed = true; }
      }
      this.rows = rows; this.rowSignatures = signatures; this.status = "ready"; this.reason = undefined;
      // History's source fence must see this newly verified observation, not
      // reject recovery because the previous pass found a partial legacy write.
      for (const [id, op] of this.changedOperations) this.history?.repairOperation(op, id);
      this.history?.reconcile(pollLegacy && this.historySubscriptions > 0);
      if (batch) this.inbox.acknowledge(batch, true);
      this.dirtyOperations.clear();
      if (this.inbox.hasPendingChanges) this.schedule();
      if (this.expiry) clearTimeout(this.expiry);
      const deadlines = [...rows.flatMap(row => row.progress?.nextDeadline ?? []), ...this.recent.map(op => op.terminal_at + 30000), ...[...this.legacy.values()].filter(entry => this.demands(entry)).flatMap(entry => [
        entry.recentDeadline ?? NaN, entry.legacyDeadline ?? NaN])].filter(Number.isFinite);
      if (deadlines.length) {
        const delay = Math.max(1, Math.min(2_147_483_647, Math.min(...deadlines) - Date.now()));
        this.expiry = setTimeout(() => this.schedule(), delay);
        this.expiry.unref();
      }
      observation?.commit();
      if (scan) this.legacyIndexState = scan.state;
      return changed || this.historyStatus !== historyStatus;
    } catch (error) {
      observation?.release();
      for (const [key, entry] of previousScopes) this.legacy.set(key, entry);
      Object.assign(this, previous);
      const reason = String(error);
      const changed = this.status !== "degraded" || this.reason !== reason;
      this.status = "degraded"; this.reason = reason;
      return changed;
    } finally { observation?.release(); }
  }
  private repairOperations(maintenance: boolean, owners?: ScopedOwners) {
    let page: any[];
    if (!this.repairComplete || maintenance && (!this.hasInputVersions || this.history?.observing && Date.now() >= this.nextHistoryRepair)) {
      page = this.db.prepare("SELECT * FROM operations WHERE observer_kind='local-supervisor' AND operation_id>?" + (owners?.sql ?? "") + " ORDER BY operation_id LIMIT ?")
        .all(this.repairAfter, ...(owners?.args ?? []), ENTITY_BUDGET);
      this.repairAfter = page.length === ENTITY_BUDGET ? page.at(-1).operation_id : "";
      if (!this.repairAfter) {
        this.repairComplete = true;
        this.nextHistoryRepair = Date.now() + 30000;
      }
      const saved = this.inbox.db.prepare(`SELECT * FROM ${this.inbox.prefix}background_file_repair WHERE singleton=1`).get();
      if (!saved || saved.identity !== (this.identity ?? "") || saved.after_id !== this.repairAfter || saved.complete !== Number(this.repairComplete))
        this.inbox.db.prepare(`INSERT OR REPLACE INTO ${this.inbox.prefix}background_file_repair VALUES(1,?,?,?)`).run(this.identity ?? "", this.repairAfter, Number(this.repairComplete));
    } else if (maintenance) {
      // The recent index covers retained sidecars if a watcher misses an in-place edit.
      page = this.db.prepare(`SELECT * FROM operations WHERE observer_kind='local-supervisor' AND terminal_revision>0
        AND terminal_at>=? AND (terminal_at,operation_id)>(?,?)${owners?.sql ?? ""} ORDER BY terminal_at,operation_id LIMIT ?`)
        .all(Date.now() - 30000, ...this.recentRepairAfter, ...(owners?.args ?? []), ENTITY_BUDGET);
      this.recentRepairAfter = page.length === ENTITY_BUDGET ? [page.at(-1).terminal_at, page.at(-1).operation_id] : [0, ""];
    } else return;
    for (const op of page) {
      this.changedOperations.set(op.operation_id, op);
      this.repairIds.add(op.operation_id);
      this.metrics.repairEntries++;
    }
  }
  /** Captured assignment, never the newest assignment in a reused conversation. */
  private workerParent(op: any, context: any): any {
    if (op.owner_kind !== "worker-conversation") return undefined;
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_bindings'").get()) return undefined;
    let bindings: any[];
    if (typeof context.workerAttemptId === "string") {
      bindings = this.db.prepare(`SELECT b.* FROM assignment_bindings b JOIN assignment_attempts a
        ON a.assignment_id=b.assignment_id WHERE a.attempt_id=?`).all(context.workerAttemptId);
    } else {
      // Older launches are visible only when a durable wait proves the assignment.
      bindings = this.db.prepare(`SELECT DISTINCT b.* FROM assignment_bindings b JOIN waits w
        ON json_extract(w.origin_json,'$.assignmentRef')=b.assignment_id
        JOIN wait_dependencies d ON d.wait_id=w.wait_id AND d.generation=w.generation
        WHERE d.operation_id=?`).all(op.operation_id);
    }
    if (bindings.length !== 1) return undefined;
    const owner = JSON.parse(bindings[0].owner_json), recipient = JSON.parse(bindings[0].recipient_json);
    if (owner.kind !== op.owner_kind || owner.sessionId !== op.owner_session_id || owner.workspace !== op.owner_workspace
      || (owner.branchId ?? null) !== (op.owner_branch_id ?? null) || (owner.goalId ?? null) !== (op.owner_goal_id ?? null) || recipient.kind !== "parent-session") return undefined;
    return {parentAgentId: owner.sessionId, parentRecipient: recipient, readOnly: true};
  }
  private project(operations: any[], useCache = true, trackHints = useCache) {
      return operations.map((op: any) => {
        try {
        const saved = this.terminalProjections.get(op.operation_id);
        const cached = saved && { ...saved };
        const work = !useCache ? this.metrics.sourceWork.history : this.repairIds.has(op.operation_id) && !this.dirtyOperations.has(op.operation_id)
          ? this.metrics.sourceWork.repair : this.metrics.sourceWork.active;
        const dependencyVersion = this.hasInputVersions
          ? Number(this.db.prepare("SELECT revision FROM background_input_versions WHERE operation_id=?").get(op.operation_id)?.revision ?? 0)
          : undefined;
        // The coordinator versions supervision grants alongside waits and bindings.
        const directory = cached && dependencyVersion !== undefined && cached.dependencyVersion === dependencyVersion
          && cached.operation.launch_token === op.launch_token && cached.operation.supervision_host_id === op.supervision_host_id
          ? cached.directory : this.directoryFor(op);
        this.observeDirectory(directory);
        const authority = JSON.stringify([op, directory]);
        const observedPath = join(directory, "observed", `${op.task_id}.json`);
        const paths = [observedPath,
          ...["launch.json", "claim.json", "command.json", "result.json", "lost.json", "stop.json", "cleanup.json"]
            .map(name => join(directory, "tasks", op.task_id, name))];
        const identities = paths.map(path => {
          this.metrics.inputStats++;
          work.stats++;
          try { const info = statSync(path, { bigint: true }); return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          return "missing";
        });
        let waits = cached?.row.waits;
        // Non-grouped rows omit the field, while the dependency query yields a boolean.
        let grouped = cached?.row.grouped === true;
        if (dependencyVersion === undefined || !cached || cached.authority !== authority || cached.dependencyVersion !== dependencyVersion) {
          this.metrics.dependencyQueries++;
          work.waits++;
          const links = this.db.prepare(`SELECT w.wait_id, w.generation, w.phase,
            (SELECT count(*) FROM wait_dependencies WHERE wait_id=w.wait_id AND generation=w.generation) AS size
            FROM waits w JOIN wait_dependencies d
            ON w.wait_id = d.wait_id AND w.generation = d.generation WHERE d.operation_id = ?
            AND w.owner_kind = ? AND w.owner_session_id = ? AND w.owner_workspace = ?
            AND w.phase != 'cancelled' AND w.dispatch_disarmed = 0
            ORDER BY w.wait_id, w.generation`).all(op.operation_id, op.owner_kind, op.owner_session_id, op.owner_workspace)
          waits = links.filter((w: any) => w.phase !== 'consumed')
            .map((w: any) => ({ waitId: w.wait_id, generation: w.generation, phase: w.phase }));
          grouped = links.some((w: any) => w.size > 1);
        }
        const readContext = () => {
          try { return JSON.parse(readFileSync(observedPath, "utf8")); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
            if (!useCache && op.terminal_revision > 0 && error instanceof SyntaxError) return malformedHistoryContext;
            throw error;
          }
        };
        const workerContext = op.owner_kind === "worker-conversation" ? readContext() : undefined;
        const parent = workerContext && this.workerParent(op, workerContext);
        const version = JSON.stringify([op, directory, identities, waits, parent, grouped]);
        // Both paths validate authority, file identities and dependencies above.
        // History mode changes accounting/invalidation, not projection identity.
        if (cached?.version === version) {
          cached.dependencyVersion = dependencyVersion;
          this.terminalProjections.set(op.operation_id, cached);
          if (this.scoped && trackHints) this.taskOperations.set(op.task_id, op.operation_id);
          this.metrics.projectionHits++;
          return cached.row;
        }
        if (useCache) this.history?.invalidateOperation(op.operation_id);
        this.metrics.runnerSnapshots++;
        work.snapshots++;
        const inspection = snapshot(directory, op.task_id);
        const context = workerContext ?? readContext();
        if (context === malformedHistoryContext) return { id: op.task_id, unreadable: true };
        const terminal = inspection?.terminal === true || op.terminal_revision > 0;
        const status = inspection?.terminal ? inspection.status : op.terminal_revision > 0 ? op.terminal_outcome : inspection?.status ?? "running";
        const row = { ...parent, durable: true, id: op.task_id, operationId: op.operation_id, kind: context.kind ?? inspection?.kind ?? "process",
          callback: Boolean(context.kind && context.callback !== false), status, active: !terminal, terminal, attention: terminal && status !== "succeeded", waits,
          ...(grouped ? { grouped: true } : {}),
          ...(context.kind && context.callback === false ? { callbackDisabled: true } : {}),
          ...(typeof context.goalLaunchBranchId === "string" ? { goalLaunchBranchId: context.goalLaunchBranchId } : {}),
          terminalRevision: op.terminal_revision, terminalOutcome: op.terminal_outcome,
          owner: { kind: op.owner_kind, sessionId: op.owner_session_id, workspace: op.owner_workspace, branchId: op.owner_branch_id ?? null, goalId: op.owner_goal_id ?? null },
          startedAt: inspection?.result?.startedAt ?? inspection?.launch.createdAt ?? op.created_at,
          endedAt: inspection?.result?.endedAt ?? op.terminal_at ?? undefined,
          cwd: inspection?.launch.cwd ?? op.owner_workspace, name: context.name, command: context.command, argv: context.argv,
          dismissedAt: context.dismissedAt, exitCode: inspection?.result?.exitCode ?? null,
          signal: inspection?.result?.signal ?? null, logPaths: inspection?.logs ?? {} };
        this.terminalProjections.delete(op.operation_id);
        this.terminalProjections.set(op.operation_id, { version, authority, directory, operation: op, inspection, row, dependencyVersion });
        if (this.scoped && trackHints) this.taskOperations.set(op.task_id, op.operation_id);
        if (this.terminalProjections.size > 4096) {
          const oldest = this.terminalProjections.keys().next().value!;
          this.taskOperations.delete(this.terminalProjections.get(oldest)!.operation.task_id);
          this.terminalProjections.delete(oldest);
        }
        return row;
        } catch (error) { if (trackHints || !this.scoped) this.dirtyOperations.add(op.operation_id); throw error; }
      }).filter(Boolean).map(row => {
        if (!row.active) return row;
        const projection = this.terminalProjections.get(row.operationId);
        const active = { ...row, progress: supervisedProgress(projection?.inspection) };
        if (projection?.inspection?.claim) this.runnerObservations.set(active, { operation: projection.operation, inspection: projection.inspection });
        return active;
      });
  }
  private pendingRows(entry: BackgroundScope): any[] { return entry.pending; }
  private refreshPending(entry: BackgroundScope, revision: number): void {
    if (!entry.origin.sessionId || entry.pendingRevision === revision) return;
    // These compact pointers only notify the frontend that obligations exist.
    // The canonical manager independently pages and resolves every obligation.
    entry.pending = this.db.prepare(`SELECT o.operation_id,o.task_id,o.owner_kind,o.owner_workspace,o.owner_session_id,o.owner_branch_id,
        o.terminal_outcome,o.terminal_at,o.created_at FROM background_parent_callbacks c
      JOIN operations o ON o.operation_id=c.operation_id
      WHERE c.owner_kind='parent-session' AND c.owner_workspace IN (?, ?) AND c.owner_session_id=? AND o.terminal_revision>0
      ORDER BY c.operation_id LIMIT ?`).all(entry.origin.cwd, entry.durableWorkspace, entry.origin.sessionId, DISCOVERY_PAGE_SIZE)
      .map((op: any) => ({ durable: true, id: op.task_id, operationId: op.operation_id, callbackPending: true,
        owner: { kind: op.owner_kind, workspace: op.owner_workspace, sessionId: op.owner_session_id, branchId: op.owner_branch_id ?? null },
        status: op.terminal_outcome, terminal: true, active: false, startedAt: op.created_at, endedAt: op.terminal_at }));
    entry.pendingRevision = revision;
  }
  private refreshWaits(entry: BackgroundScope, revision: number): void {
    if (!entry.origin.sessionId || entry.waitRevision === revision) return;
    // Pending generations outlive the recent task window and task dismissals.
    const rows = this.db.prepare(`SELECT w.wait_id, w.generation, w.phase, w.owner_workspace, w.owner_branch_id, w.owner_goal_id,
        json_extract(w.origin_json,'$.goalAnchor') AS goal_anchor,
        o.task_id, d.terminal_revision, d.terminal_outcome FROM waits w JOIN wait_dependencies d
        ON d.wait_id=w.wait_id AND d.generation=w.generation JOIN operations o ON o.operation_id=d.operation_id
        WHERE w.owner_kind='parent-session' AND w.owner_session_id=? AND w.owner_workspace IN (?, ?)
        AND w.phase IN ('waiting', 'ready') AND w.dispatch_disarmed=0
        ORDER BY w.wait_id, w.generation, d.ordinal`).all(entry.origin.sessionId, entry.origin.cwd, entry.durableWorkspace);
    const waits = new Map<string, ParentBackgroundWait>();
    for (const row of rows) {
      const key = JSON.stringify([row.wait_id, row.generation]);
      let wait = waits.get(key);
      if (!wait) {
        wait = { waitId: row.wait_id, generation: row.generation, phase: row.phase, goalAnchor: row.goal_anchor ?? row.owner_branch_id,
          owner: { sessionId: entry.origin.sessionId, workspace: row.owner_workspace, branchId: row.owner_branch_id, goalId: row.owner_goal_id },
          dependencies: [] };
        waits.set(key, wait);
      }
      wait.dependencies.push({ id: row.task_id, terminalRevision: row.terminal_revision, terminalOutcome: row.terminal_outcome });
    }
    entry.waits = [...waits.values()].filter(wait => wait.dependencies.length > 1);
    entry.waitRevision = revision;
  }
  private belongsToDurableOrigin(row: any, origin: { cwd?: string; sessionId?: string }, workspace: string): boolean {
    const parent = row.owner.kind === "parent-session" ? row.owner : row.parentRecipient;
    return !!parent && parent.sessionId === origin.sessionId && (parent.workspace === origin.cwd || parent.workspace === workspace);
  }
  private refreshRecent(entry: BackgroundScope, revision: number, projected = new Map<string, any>(), verifyRetained = true): void {
    if (!this.db) return;
    if (entry.recentRevision === undefined || !this.hasInputVersions && entry.recentRevision !== revision) {
      const operations = this.db.prepare(`SELECT * FROM operations o WHERE observer_kind='local-supervisor' AND (
          (owner_kind='parent-session' AND owner_workspace IN ($cwd, $workspace) AND owner_session_id=$session) OR
          ${this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_bindings'").get() ? `(owner_kind='worker-conversation' AND EXISTS (SELECT 1 FROM assignment_bindings b
            WHERE json_extract(b.owner_json,'$.sessionId')=o.owner_session_id
              AND json_extract(b.owner_json,'$.workspace')=o.owner_workspace
              AND json_extract(b.recipient_json,'$.workspace') IN ($cwd, $workspace) AND json_extract(b.recipient_json,'$.sessionId')=$session))` : '0'})
        AND terminal_revision>0 AND terminal_at >= $after ORDER BY terminal_at DESC,operation_id DESC LIMIT $limit`)
        .all({ $cwd: entry.origin.cwd, $workspace: entry.durableWorkspace, $session: entry.origin.sessionId ?? "",
          $after: Date.now() - 30000, $limit: DISCOVERY_PAGE_SIZE });
      entry.recent = this.project(operations, true, this.demands(entry)).filter(row => this.belongsToDurableOrigin(row, entry.origin, entry.durableWorkspace));
      entry.recentRevision = revision;
    } else {
      const rows = new Map(entry.recent.filter(row => Date.now() - row.endedAt < 30000).map(row => [row.operationId, row]));
      // Retained visible terminals must observe atomic file replacement even
      // before a watcher hint arrives or the historical repair cursor reaches them.
      for (const id of rows.keys()) if (verifyRetained && !this.changedOperations.has(id)) {
        let op = this.terminalProjections.get(id)?.operation;
        if (!op) { this.metrics.exactOperationQueries++; op = this.db.prepare("SELECT * FROM operations WHERE operation_id=?").get(id); }
        const row = op && this.project([op])[0];
        if (row && this.belongsToDurableOrigin(row, entry.origin, entry.durableWorkspace)) rows.set(id, row);
        else rows.delete(id);
      }
      for (const [id, op] of this.changedOperations) {
        const direct = op?.owner_kind === "parent-session" && (op.owner_workspace === entry.origin.cwd || op.owner_workspace === entry.durableWorkspace) && op.owner_session_id === (entry.origin.sessionId ?? "");
        const recent = (direct || op?.owner_kind === "worker-conversation") && op.observer_kind === "local-supervisor"
          && op.terminal_revision > 0 && Date.now() - op.terminal_at < 30000;
        if (recent && !projected.has(id)) projected.set(id, this.project([op])[0]);
        const row = recent && projected.get(id);
        if (row && this.belongsToDurableOrigin(row, entry.origin, entry.durableWorkspace)) rows.set(id, row);
        else rows.delete(id);
      }
      entry.recent = [...rows.values()].sort((a, b) => b.endedAt - a.endedAt || b.operationId.localeCompare(a.operationId)).slice(0, DISCOVERY_PAGE_SIZE);
      entry.recentRevision = revision;
    }
    entry.recentDeadline = entry.recent.length ? Math.min(...entry.recent.map(row => row.endedAt + 30000)) : undefined;
  }
  private scopeSignature(entry: BackgroundScope): string {
    return JSON.stringify([entry.rows, entry.recent, entry.pending, entry.waits]);
  }
  private observeOrigin(origin: { cwd: string; sessionId?: string }, prior?: LegacyActivity,
    pass = new Map<string, LegacyActivity>(), revision = observationRevisionForOrigin): LegacyActivity {
    const key = JSON.stringify([origin.cwd, origin.sessionId]);
    const shared = pass.get(key);
    if (shared) return shared;
    const index = revision(origin);
    const fileSignature = (rows: any[]) => rows.map(row => {
      const stat = statSync(metaPathFor(row.id), { bigint: true, throwIfNoEntry: false });
      return stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/") : "missing";
    }).join("|");
    // Fence before reading metadata. A concurrent edit or new member is
    // verified on the next poll, even when an older writer leaves the index intact.
    const signature = fileSignature(prior?.rows ?? []);
    const current: LegacyActivity = prior && index === prior.index && (prior.deadline ?? Infinity) > Date.now() && signature === prior.signature
      ? prior : { ...observeOriginActivity(origin, prior?.rows.map(row => row.id)), signature, index };
    pass.set(key, current);
    return current;
  }
  private setLegacy(entry: BackgroundScope, local: LegacyActivity, workspace?: LegacyActivity) {
    entry.local = local;
    entry.workspace = workspace;
    entry.rows = [...local.rows, ...(workspace?.rows.filter(row => !row.callbackOrigin) ?? [])];
    const deadline = Math.min(local.deadline ?? Infinity, workspace?.deadline ?? Infinity);
    entry.legacyDeadline = Number.isFinite(deadline) ? deadline : null;
  }
  // Legacy registry keys retain the session's spelling. Managed owners use the physical workspace.
  private async pollWorkspaces() {
    if (this.pollingWorkspaces) return;
    this.pollingWorkspaces = true;
    try {
      const retained = new Map<string, BackgroundScope[]>();
      for (const entry of this.legacy.values()) {
        if (!entry.references) continue;
        const group = retained.get(entry.origin.cwd);
        if (group) group.push(entry);
        else retained.set(entry.origin.cwd, [entry]);
      }
      const remaining = retained.entries();
      const poll = async () => {
        for (const [cwd, entries] of remaining) {
          if (this.closed) return;
          this.metrics.workspaceResolutions++;
          let target: WorkspaceTarget;
          try { target = { path: await realpath(cwd) }; }
          catch (error) { target = unresolvedWorkspace(cwd, error); }
          if (this.closed) return;
          for (const entry of entries) {
            if (!entry.references || (target.path === entry.durableWorkspace && target.issue === entry.workspaceIssue)) continue;
            if (this.legacy.get(JSON.stringify([cwd, entry.origin.sessionId])) !== entry) continue;
            this.resolvedWorkspaces.set(entry, target);
            this.schedule();
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(2, retained.size) }, poll));
    } finally { this.pollingWorkspaces = false; }
  }
  private resolveWorkspace(cwd: string): WorkspaceTarget {
    this.metrics.workspaceResolutions++;
    try { return {path: realpathSync(cwd)}; }
    catch (error) { return unresolvedWorkspace(cwd, error); }
  }
  private replaceWorkspace(key: string, origin: BackgroundOrigin, target: {path: string; issue?: string}, references: number) {
    this.retainedParentKeys = undefined;
    if (this.scoped && (references || this.reading?.cwd === origin.cwd && this.reading?.sessionId === origin.sessionId)) this.scopeDirty = true;
    const entry: BackgroundScope = {origin, durableWorkspace: target.path, durableKey: JSON.stringify([target.path, origin.sessionId]),
      workspaceIssue: target.issue, references, rows: [], recent: [], pending: [], waits: [], signature: "", legacyDeadline: null,
      version: ++this.nextScopeVersion, bindingDirty: this.legacy.has(key)};
    this.legacy.set(key, entry);
    return entry;
  }
  private legacyScope(scope: { cwd?: string; sessionId?: string }, verify = false) {
    if (!scope.cwd) throw new Error("Background activity requires an exact workspace");
    const key = JSON.stringify([scope.cwd, scope.sessionId]);
    let entry = this.legacy.get(key);
    if (!entry || verify) {
      if (entry) this.resolvedWorkspaces.delete(entry);
      const target = this.resolveWorkspace(scope.cwd);
      if (!entry || target.path !== entry.durableWorkspace || target.issue !== entry.workspaceIssue) {
        if (!entry && this.legacy.size >= 128) {
          const oldest = [...this.legacy].find(([, value]) => value.references === 0);
          if (!oldest) throw new Error("runtime-overloaded: Background scope capacity reached; retry later");
          this.legacy.delete(oldest[0]);
        }
        const origin = {cwd: scope.cwd, sessionId: scope.sessionId};
        entry = this.replaceWorkspace(key, origin, target, entry?.references ?? 0);
        if (entry.bindingDirty) this.schedule();
        if (this.ready && !entry.workspaceIssue) {
          this.setLegacy(entry, this.observeOrigin(origin), origin.sessionId ? this.observeOrigin({cwd: origin.cwd}) : undefined);
          const revision = this.status === "degraded" ? 0 : this.hasInputVersions ? Math.max(this.scopeVersions.get(key) ?? 0, this.scopeVersions.get(entry.durableKey) ?? 0)
            : Number(this.db?.prepare("SELECT value FROM coordinator_state WHERE key='change_revision'").get()?.value ?? 0);
          if (this.status !== "degraded" && this.db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='background_parent_callbacks'").get())
            this.refreshPending(entry, revision);
          if (this.status !== "degraded" && this.db) this.refreshRecent(entry, revision);
          if (this.status !== "degraded" && this.db) this.refreshWaits(entry, revision);
          entry.signature = this.scopeSignature(entry);
        }
      }
    }
    this.legacy.delete(key); this.legacy.set(key, entry);
    return entry;
  }
  workspaceIssue(scope: WorkScope, published: boolean) {
    return this.ready && scope.cwd ? this.legacyScope(scope, !published).workspaceIssue : undefined;
  }
  private invalidateDormantScope(entry: BackgroundScope | undefined) {
    if (!entry || entry.references) return;
    // Journal entries may have been consumed while this owner had no demand.
    // Refill its bounded lists in the first refresh, even at the same revision.
    entry.pendingRevision = undefined;
    entry.waitRevision = undefined;
    entry.recentRevision = undefined;
  }
  retain(scope: WorkScope) {
    if (!this.ready) this.enabled = true;
    const entry = this.legacyScope(scope);
    const demandChanged = this.scoped && (!entry.references || scope.backgroundAll && !this.allSubscriptions || scope.backgroundHistory && !this.historySubscriptions);
    if (this.scoped) this.invalidateDormantScope(entry);
    entry.references++;
    if (scope.backgroundAll) this.allSubscriptions++;
    if (scope.backgroundHistory) this.historySubscriptions++;
    if (demandChanged) {
      this.retainedParentKeys = undefined;
      this.scopeDirty = true;
      this.schedule();
    }
    const key = JSON.stringify([scope.cwd, scope.sessionId]);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const entry = this.legacy.get(key)!;
      entry.references--;
      const lastAll = scope.backgroundAll && --this.allSubscriptions === 0;
      const lastHistory = scope.backgroundHistory && --this.historySubscriptions === 0;
      if (this.scoped && lastHistory) this.history?.suspend();
      if (this.scoped && (!entry.references || lastAll || lastHistory)) {
        if (!entry.references) this.legacy.delete(key);
        this.retainedParentKeys = undefined;
        this.scopeDirty = true;
        this.schedule();
      }
    };
  }
  hasRetainedRead(scope: WorkScope) {
    return !this.scoped || Boolean((!scope.backgroundAll || this.allSubscriptions) && this.legacy.get(JSON.stringify([scope.cwd, scope.sessionId]))?.references);
  }
  withRead<T>(scope: WorkScope, read: () => T): T {
    if (this.reading || (scope.id && !scope.backgroundHistory) || this.hasRetainedRead(scope)) return read();
    this.invalidateDormantScope(this.legacy.get(JSON.stringify([scope.cwd, scope.sessionId])));
    this.reading = scope;
    this.scopeDirty = true;
    try { return read(); }
    finally {
      this.reading = undefined;
      this.scopeDirty = true;
      this.schedule();
    }
  }
  private enable(scope: WorkScope) {
    if (!scope.cwd) throw new Error("Background activity requires an exact workspace");
    const newlyGlobal = !this.scoped && scope.backgroundAll && !this.unscopedAllRequested;
    if (newlyGlobal) this.unscopedAllRequested = true;
    if (this.scoped) this.legacyScope(scope);
    if (!this.enabled || newlyGlobal || this.scopeDirty || this.allRequested && this.recentRevision === undefined) { this.enabled = true; this.refresh({ pollLegacy: false }); }
  }
  read(scope: WorkScope, index?: any): any[] {
    return this.withRead(scope, () => this.query(scope, index).rows);
  }
  query(scope: WorkScope, index?: any, published = false): { rows: any[]; nextDeadline: number | null; backgroundWaits?: ParentBackgroundWait[] } {
    if (!this.ready) { this.enabled = true; return { rows: [], nextDeadline: null }; }
    this.enable(scope);
    if (scope.backgroundHistory) {
      this.metrics.historyQueries++;
      return { rows: index.records.map((record: any) => record.meta), nextDeadline: null };
    }
    if (scope.id && this.status !== "degraded") {
      if (!/^[A-Za-z0-9_-]+$/.test(scope.id)) throw new Error("Invalid Background task ID");
      const operations = this.db?.prepare("SELECT * FROM operations WHERE task_id=? AND observer_kind='local-supervisor'").all(scope.id) ?? [];
      const workspacePath = this.legacyScope(scope).durableWorkspace;
      const durable = this.project(operations, true, false).filter(row => this.belongsToDurableOrigin(row, scope, workspacePath) && row.dismissedAt === undefined && (!scope.active || row.active));
      const local = observeOriginActivity(scope, [], scope.id);
      const workspace = scope.sessionId ? observeOriginActivity({ cwd: scope.cwd }, [], scope.id) : undefined;
      const visible = [...local.rows.filter((row: any) => !row.callbackOrigin || scope.sessionId || row.spawnPid === scope.processId),
        ...(workspace?.rows.filter((row: any) => !row.callbackOrigin) ?? [])];
      const deadline = Math.min(local.deadline ?? Infinity, workspace?.deadline ?? Infinity);
      return { rows: [...durable, ...visible.filter(row => !scope.active || row.status === "running")],
        nextDeadline: Number.isFinite(deadline) ? deadline : null };
    }
    const legacy = this.legacyScope(scope);
    // Retained terminals stay visible by default, but a sidecar dismissal must
    // be observed even before its watcher notification is delivered.
    if (!published && !this.observationActive && this.status !== "degraded" && this.db) {
      const previous = legacy.recent;
      this.refreshRecent(legacy, legacy.recentRevision ?? 0);
      // A synchronous read can beat the expiry timer or file watcher. Subscribers still need publication.
      if (previous.length !== legacy.recent.length || previous.some((row, index) => row !== legacy.recent[index])) legacy.recentDirty = true;
    }
    if (!published && !this.observationActive && this.status !== "degraded") {
      const local = this.observeOrigin(legacy.origin, legacy.local);
      const workspace = scope.sessionId ? this.observeOrigin({ cwd: legacy.origin.cwd }, legacy.workspace) : undefined;
      if (local !== legacy.local || workspace !== legacy.workspace) {
        this.setLegacy(legacy, local, workspace);
        legacy.legacyDirty = true;
      }
    }
    const rows = [...new Map([...this.pendingRows(legacy), ...this.rows, ...(scope.backgroundAll ? [] : legacy.recent)].map(row => [row.id, row])).values()];
    const visible = [...rows.filter(row => (!scope.id || row.id === scope.id) && row.dismissedAt === undefined
      && (scope.backgroundAll ? row.owner.kind === "parent-session" : this.belongsToDurableOrigin(row, legacy.origin, legacy.durableWorkspace)) && (!scope.active || row.active)),
      ...legacy.rows.filter((row: any) => (!scope.id || row.id === scope.id) && (scope.backgroundAll || !row.callbackOrigin || belongsToOrigin(row, legacy.origin)
        && (scope.sessionId || row.spawnPid === scope.processId)) && (!scope.active || row.status === "running"))];
    return { rows: visible, nextDeadline: legacy.legacyDeadline,
      ...(scope.sessionId && !scope.backgroundAll && legacy.waits.length ? { backgroundWaits: legacy.waits } : {}) };
  }
  close(): Promise<void> {
    this.closed = true;
    if (this.expiry) clearTimeout(this.expiry);
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear(); this.inbox?.close(); this.inbox = undefined;
    if (this.history) return this.history.close().then(() => { this.ownDb?.close(); this.ownDb = undefined; });
    this.ownDb?.close(); this.ownDb = undefined; return Promise.resolve();
  }
  get historyStatus() { return this.history?.queryStatus ?? "degraded"; }
  get historyReason() { return this.history?.reason; }
  get historyMetrics() { return this.history?.metrics; }
  historyIndex(scope: WorkScope, published = false) {
    if (!this.ready) throw new Error("Background inbox coverage is unverified");
    this.enable(scope);
    if (!this.history) throw new Error("Background history requires the shared root index");
    const workspace = this.legacyScope(scope).durableWorkspace;
    return this.history.read(scope, published, workspace);
  }
}
