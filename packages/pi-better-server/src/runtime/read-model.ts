import { discoveryWorkspace } from "./domain/subagents/workspace-scope.domain.mjs";
import { affectedAttempts } from "./attempt-invalidation.ts";
import { processMatchesStart } from "../daemon-owner.ts";
import { createHash, randomUUID } from "node:crypto";
import { opendir, readFile, stat, writeFile, mkdir, rename } from "node:fs/promises";
import { watchSource, type SourceWatch, type SourceWatcher as FSWatcher } from "./source-watch.ts";
import { basename, dirname, relative, join, resolve, sep } from "node:path";
import { realpathSync, readdirSync, statSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { InventoryPhase } from "./read-watchdog-probe.ts";
import { performance } from "node:perf_hooks";
import { createAssignmentProjector } from "./domain/assignment-projection.mjs";
import { createAssignmentReader } from "./domain/assignment-observation.mjs";
import { parseArchivedAttempt, parseArchivedSessionState } from "./domain/session-store.mjs";
import { parseRun, parseRunDisplay, readRunTranscript, encodeParseLogState, decodeParseLogState } from "./domain/parse.mjs";
import { withLogReadBatch, logReadMetrics } from "./domain/log-cursor.mjs";
import { fmtSpend } from "./domain/widget.mjs";
import { effectiveStatus } from "./domain/process-status.mjs";
import { extractChildEventFactsFromLog, healthThresholdsForConfig, encodeHealthLogState, decodeHealthLogState } from "./domain/health-observation.mjs";
import { LogCheckpoints, isSqliteLockContention } from "./log-checkpoints.ts";
import { BackgroundObservation } from "./background.ts";
import { workPage, createWorkBudget } from "./work-budget.ts";
// @ts-expect-error Generated canonical read-only failure projection.
import { readFailureStateReadOnly, pendingFailureAttention } from "./domain/subagents/shared-failure-observations.domain.mjs";
import { readHealthConfig } from "./health-config.ts";

export interface WorkScope { processId?: number; backgroundAll?: boolean; background?: boolean; backgroundHistory?: boolean; cwd?: string; sessionId?: string; id?: string; statuses?: string[]; active?: boolean; pendingRecipient?: boolean; endedAfter?: number; detail?: boolean; limit?: number; cursor?: string }
type WorkDetail = { parsed: ReturnType<typeof parseRun>; transcript: ReturnType<typeof readRunTranscript> };
export interface WorkSnapshot {
  instanceId: string; runtimeEpoch: string; scopeRevision: string; seq: number;
  observedRevisionVector: { inventory: number; coordinator: string; healthConfig: string };
  status: "ready" | "rebuilding" | "degraded"; reason?: string;
  rows: Array<{ meta: any; assignment: any; sourceRevision: string; recipientPending?: boolean; detail?: WorkDetail }>;
  nextCursor?: string; activity: { active: number }; nextDeadline: number | null;
  totalMatching: number;
  backgroundIndex?: any;
  backgroundWaits?: import("./background.ts").ParentBackgroundWait[];
  resyncRequired?: boolean; resyncReason?: string;
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Embedded workers have independent in-memory checkpoints. Share only final
// display and health facts, never process state, delivery or task authority.
// 16K slots of 8 KiB each. A collision or a concurrent replacement is a miss.
function completedSummary(root: string, log: string, signature: string) {
  const directory = join(root, "completed-log-summaries");
  const key = hash([1, log, signature, process.env.PI_SUBAGENT_MAX_LOG_PARSE_BYTES, process.env.PI_SUBAGENT_MAX_HEALTH_READ_BYTES]);
  const path = join(directory, String(parseInt(hash(basename(dirname(log))).slice(0, 4), 16) % 16384));
  const limit = 8192;
  return {
    load() {
      try {
        const info = lstatSync(path, { throwIfNoEntry: false });
        if (!info?.isFile() || info.size > limit) return;
        const entry = JSON.parse(readFileSync(path, "utf8"));
        if (entry.key === key && entry.display?.coverage?.complete && Array.isArray(entry.health?.facts?.activeTools)
            && entry.checksum === hash([key, entry.display, entry.health])) return entry;
      } catch { /* Replay on a missing or damaged entry. */ }
    },
    save(display: any, health: any) {
      if (!display?.coverage?.complete || health?.rawLog?.error || !health?.facts || health.rawLog.windowTruncated) return;
      const temp = `${path}.${randomUUID()}`;
      try {
        const info = statSync(log, { bigint: true });
        if (`${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` !== signature) return;
        const payload = JSON.stringify({ key, display, health, checksum: hash([key, display, health]) });
        if (Buffer.byteLength(payload) > limit) return;
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (!lstatSync(directory).isDirectory()) return;
        writeFileSync(temp, payload, { mode: 0o600, flag: "wx" });
        renameSync(temp, path);
      } catch { try { unlinkSync(temp); } catch { /* Optional derived data. */ } }
    },
  };
}
const safeId = /^[A-Za-z0-9_-]+$/;
const archiveConflict = new Error("Source changed during observation (terminal archive); retrying.");
const DARWIN_ACTIVE_METADATA_WATCH_LIMIT = 32;
const DARWIN_COMPLETED_METADATA_WATCH_LIMIT = 16;
const DARWIN_DISCOVERY_MS = 250;
const DARWIN_PENDING_LIMIT = 16;
const DARWIN_PENDING_MS = 5000;
type MetadataWatch = { identity: string; watcher: FSWatcher; modified: bigint };

function healthWithThresholds(health: any, config: any, meta: any) {
  if (!health) return undefined;
  const value = { ...health, thresholds: healthThresholdsForConfig(config) };
  return { ...value, nextDeadline: nextHealthDeadline(value, meta) };
}

function nextHealthDeadline(health: any, meta: any, now = Date.now()): number | null {
  if (!health) return null;
  const { thresholds } = health;
  const facts = health.facts;
  const tool = facts.activeTools.at(-1);
  const toolStart = tool?.startedAt ?? facts.lastToolAt ?? facts.lastMeaningfulAt;
  const compactionStart = facts.compactionStartedAt ?? facts.lastMeaningfulAt;
  const anchor = facts.lastMeaningfulAt ?? meta.startedAt;
  const deadlines: number[] = [];
  if (["running", "orphaned"].includes(meta.status)) {
    if (tool && Number.isFinite(toolStart)) deadlines.push(toolStart + thresholds.longToolMs);
    if (facts.compacting && Number.isFinite(compactionStart)) deadlines.push(compactionStart + thresholds.longCompactionMs);
    if (!tool && !facts.compacting && !["retrying", "error"].includes(facts.model.state) && Number.isFinite(anchor)) {
      deadlines.push(anchor + thresholds.quietMs, anchor + thresholds.staleMs);
    }
  }
  const future = deadlines.filter(deadline => deadline > now);
  return future.length ? Math.min(...future) : null;
}

const healthDeadlineExpired = (row: { health?: any }, now: number) => typeof row.health?.nextDeadline === "number" && row.health.nextDeadline <= now;

/** Reconstructable query state. It never authorizes execution or writes source records. */
export class WorkReadModel {
  private budget: ReturnType<typeof createWorkBudget>;
  onTerminalLogsChanged?: () => void;
  private background: BackgroundObservation;
  private db: any;
  private reader!: ReturnType<typeof createAssignmentReader>;
  private files = new Map<string, { signature: string; meta: any }>();
  private projected = new Map<string, { meta: any; assignment: any; sourceRevision: string; display?: { spend: string; tool: string; diagnostics?: string[]; coverage?: any }; health?: any; recipientPending?: boolean; failurePending?: boolean }>();
  private logs = new Map<string, string>();
  private parseStates = new Map();
  private healthStates = new Map();
  private checkpoints: LogCheckpoints;
  private checkpointAttemptAllowed = true;
  private checkpointFailure = false;
  private initialization = { attempts: 0, contentions: 0 };
  private get observationInitialized() { return this.checkpoints.ready && Boolean(this.reader) && this.background.ready; }
  private failureJournals = new Map<string, string>();
  private processes = new Map<string, string>();
  private staged?: {
    files: WorkReadModel["files"]; projected: WorkReadModel["projected"];
    logs: Map<string, string>; failureJournals: Map<string, string>; processes: Map<string, string>; healthRevision: string;
    coordinator: string;
    assignmentChanges?: Map<string, string>; assignmentGeneration: string;
  };
  private healthRevision = "";
  private details = new Map<string, { revision: string; value: WorkDetail | null }>();
  private watchers = new Map<string, FSWatcher>();
  private activeMetadataWatches = new Map<string, MetadataWatch>();
  private completedMetadataWatches = new Map<string, MetadataWatch>();
  private pendingMetadata = new Map<string, { expires: number; identity?: string }>();
  private discoveryTimer?: ReturnType<typeof setInterval>;
  private discovery?: Promise<void>;
  private rootVersions = new Map<string, string | undefined>();
  private rootParents = new Map<string, { path: string; identity: string; watcher: FSWatcher }>();
  private rootWatchIdentities = new Map<string, string>();
  private listeners = new Set<() => void>();
  private subagentListeners = new Set<() => void>();
  private detailListeners = new Map<string, Set<() => void>>();
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private dirty = false;
  private sourceConflicts = 0;
  private conflictRetry?: ReturnType<typeof setTimeout>;
  private conflictDelay = 100;
  private hints = new Map<string, number>();
  private repair?: AsyncGenerator<string[]>;
  private repairOwed = false;
  private legacyPollOwed = true;
  private imported = false;
  private repairWrite: Promise<void> = Promise.resolve();
  private repairPersistencePending = false;
  private sourceErrors = new Map<string, string>();
  private sourceRace?: { reason: string; paths: Set<string>; rows: any[] };
  private sourceStats = 0;
  private sourceWork = { entity: { batches: 0, paths: 0, stats: 0, metadataReads: 0, logBytes: 0, logReads: 0 }, repair: { batches: 0, paths: 0, stats: 0, metadataReads: 0, logBytes: 0, logReads: 0 } };
  private scheduling = { entityBatches: 0, repairBatches: 0, repairEntries: 0, overflows: 0, maxQueueAgeMs: 0, maxPublicationMs: 0 };
  private closed = false;
  private inventory = 0;
  private coordinator = "unknown";
  private assignmentBaseline?: { key: string; seq: string };
  private assignmentFault?: { state: WorkSnapshot["status"]; reason?: string };
  private unsupportedAssignmentRevision?: string;
  private revision = 0;
  private scopeSequence = 0;
  private scopes = new Map<string, { scope: WorkScope; token: number; revision: number; used: number; status: string }>();
  private changedRows: Array<{ before?: any; after?: any }> = [];
  private foldQueueSequence = 0;
  private state: WorkSnapshot["status"] = "rebuilding";
  private reason: string | undefined = "Initial source inventory is rebuilding.";
  private counters = { inventories: 0, metadataReads: 0, projections: 0, assignmentProjections: 0, logProjections: 0, healthProjections: 0, failureProjections: 0, healthRecomputations: 0, healthConfigInvalidations: 0 };
  private invalidations = { assignmentInput: 0, process: 0, log: 0, failureAttention: 0, healthConfig: 0, healthDeadline: 0, unverified: 0, initial: 0 };
  private get assignmentMetrics() {
    if (this.observationInitialized) {
      try { return this.reader.changeMetrics; }
      catch (error) { if (!isSqliteLockContention(error)) throw error; }
    }
    return { available: false, received: null, applied: null, pending: null };
  }
  get metrics() { return { ...this.indexCounters, assignments: this.assignmentMetrics }; }
  get indexCounters() {
    return { ...this.counters, initialization: { ...this.initialization }, checkpoints: { ...this.checkpoints.metrics, hotDisplay: this.parseStates.size, hotHealth: this.healthStates.size }, sourceWork: structuredClone(this.sourceWork), scheduling: { ...this.scheduling, queued: this.hints.size }, invalidations: { ...this.invalidations }, logReads: { ...logReadMetrics }, coordinatorConnections: Number(Boolean(this.reader?.connection(false))) + this.background.connectionCount,
      indexConnections: this.closed ? 0 : 1, sourceWatchers: this.watchers.size, activeMetadataWatchers: this.activeMetadataWatches.size,
      completedMetadataWatchers: this.completedMetadataWatches.size, sourceParentWatchers: this.rootParents.size, rootParentWatchers: this.rootParents.size };
  }
  readonly runs: string;
  readonly archives: string;
  readonly markers: string;
  readonly agentDir: string;
  private readonly coordinatorPath: string;
  private readonly processLocalIndexes: boolean;
  private readonly backgroundOnly: boolean;
  readonly instanceId: string;
  private readonly inventoryPhase?: (phase: InventoryPhase) => void;

  private watch: SourceWatch;
  constructor(agentDir: string, instanceId: string, options: { coordinatorPath?: string; processLocalIndexes?: boolean; backgroundOnly?: boolean; supervisorDirectory?: string; baseDir?: string; durableDir?: string; intervalMs?: number; watch?: SourceWatch; budgetBuffer?: SharedArrayBuffer; inventoryPhase?: (phase: InventoryPhase) => void } = {}) {
    this.budget = createWorkBudget(options.budgetBuffer);
    this.watch = options.watch ?? watchSource;
    this.agentDir = agentDir; this.instanceId = instanceId;
    this.coordinatorPath = options.coordinatorPath ?? join(agentDir, "operation-coordinator.sqlite");
    this.processLocalIndexes = options.processLocalIndexes === true;
    this.backgroundOnly = options.backgroundOnly === true;
    this.inventoryPhase = options.inventoryPhase;
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    this.db = new DatabaseSync(":memory:");
    this.checkpoints = new LogCheckpoints(this.processLocalIndexes ? ":memory:" : join(agentDir, "runtime-log-checkpoints.sqlite"), this.db, { defer: true });
    this.background = new BackgroundObservation(agentDir, options.supervisorDirectory, this.db, () => this.publish(true), refresh => this.reader?.connection(refresh), {
      defer: true, coordinatorPath: this.coordinatorPath, inboxPath: this.processLocalIndexes ? ":memory:" : undefined, scoped: this.processLocalIndexes,
    });
    this.db.exec(`CREATE TABLE rows (id TEXT PRIMARY KEY, cwd TEXT, origin_cwd TEXT, origin_session TEXT,
      started REAL, state TEXT, active INTEGER, ended REAL, recipient_pending INTEGER, payload TEXT);
      CREATE INDEX work_folder ON rows(cwd, started DESC, id DESC);
      CREATE INDEX work_origin ON rows(origin_cwd, origin_session, started DESC, id DESC);
      CREATE INDEX work_active ON rows(active, started DESC, id DESC);
      CREATE INDEX work_terminal ON rows(active, ended, started DESC, id DESC);
      CREATE INDEX work_recipient_pending ON rows(origin_cwd, origin_session, recipient_pending, started DESC, id DESC);
      CREATE INDEX work_state ON rows(state, started DESC, id DESC);
      CREATE TABLE assignment_members (scope TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(scope,id));
      CREATE INDEX assignment_member_id ON assignment_members(id);
      CREATE TABLE terminal_log_folds (id TEXT PRIMARY KEY, revision TEXT NOT NULL, pending INTEGER NOT NULL, queue_position INTEGER NOT NULL);
      CREATE INDEX pending_terminal_log_folds ON terminal_log_folds(pending, queue_position, id);`);
    this.runs = join(options.baseDir ?? join(realpathSync(tmpdir()), "pi-better-subagents"), "runs");
    this.archives = join(options.durableDir ?? process.env.PI_SUBAGENT_DURABLE_DIR ?? join(agentDir, "subagents"), "attempts");
    this.markers = join(this.archives, "../session-state");
    // Watch directory entries, not file inodes. Node's Linux recursive watcher
    // can retain a replaced file's old inode after atomic rename and miss later
    // commits. Flat archives need one watcher; raw runs use one per directory.
    if (!this.backgroundOnly) {
      for (const path of [this.runs, this.archives, this.markers]) { this.watchRootParent(path); this.watchDirectory(path); }
    }
    if (!this.backgroundOnly && process.platform === "darwin") {
      this.discoveryTimer = setInterval(() => {
        if (!this.imported || this.discovery) return;
        this.discovery = this.discoverSources().catch(() => {
          // Unavailable sources still use normal repair and retain verified rows.
        }).finally(() => { this.discovery = undefined; });
      }, DARWIN_DISCOVERY_MS);
      this.discoveryTimer.unref();
    }
    this.timer = setInterval(() => {
      this.checkpointAttemptAllowed = true;
      this.repairOwed = true;
      this.legacyPollOwed = true;
      if (!this.pending) void this.reconcile(false);
    }, options.intervalMs ?? 1000);
    this.timer.unref();
  }

  private unwatchDirectory(path: string) {
    this.retireWatch(this.watchers.get(path)); this.watchers.delete(path);
    if (path === this.runs) this.closeRunWatches();
  }

  private closeRunWatches() {
    for (const path of this.activeMetadataWatches.keys()) this.unwatchMetadata(path);
    for (const path of this.completedMetadataWatches.keys()) this.unwatchMetadata(path);
    for (const path of this.pendingMetadata.keys()) if (path.startsWith(this.runs + sep)) this.pendingMetadata.delete(path);
  }

  // Darwin may hold a directory event for seconds. Check at most three root
  // identities per model. Only a change in runs membership needs a name diff.
  private async discoverSources() {
    for (const [root, previous] of this.rootVersions) {
      const info = await stat(root, { bigint: true }).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (this.closed) return;
      const identity = info && `${info.dev}:${info.ino}`;
      const version = info && root === this.runs ? `${identity}:${info.mtimeNs}` : identity;
      if (version === previous) continue;
      if (identity !== this.rootWatchIdentities.get(root)) await this.reconcile();
      else if (root === this.runs && info) await this.discoverRunEntries();
      this.rootVersions.set(root, version);
    }
    for (const [path, probe] of [...this.pendingMetadata]) {
      if (Date.now() >= probe.expires) { this.pendingMetadata.delete(path); continue; }
      const info = await stat(path, { bigint: true }).catch(() => undefined);
      if (this.closed) return;
      if (this.pendingMetadata.get(path) !== probe || !info || `${info.dev}:${info.ino}` === probe.identity) continue;
      this.pendingMetadata.delete(path);
      this.fileHint(dirname(path), basename(path));
    }
  }

  private async discoverRunEntries() {
    const missing = new Set([...this.watchers.keys()].filter(path => dirname(path) === this.runs));
    for await (const entry of await opendir(this.runs)) {
      if (this.closed) return;
      if (!safeId.test(entry.name)) continue;
      const path = join(this.runs, entry.name);
      missing.delete(path);
      if (!this.watchers.has(path)) this.fileHint(this.runs, entry.name);
    }
    for (const path of missing) this.fileHint(this.runs, basename(path));
    // A directory may have been replaced under the same name.
    for (const [path, watch] of [...this.activeMetadataWatches, ...this.completedMetadataWatches]) {
      const current = await stat(path, { bigint: true }).catch(() => undefined);
      if (this.closed) return;
      if (!current || `${current.dev}:${current.ino}` !== watch.identity) this.fileHint(dirname(path), "meta.json");
    }
  }

  private probeMetadata(path: string, identity?: string) {
    if (this.pendingMetadata.size >= DARWIN_PENDING_LIMIT) this.pendingMetadata.delete(this.pendingMetadata.keys().next().value!);
    this.pendingMetadata.set(path, { expires: Date.now() + DARWIN_PENDING_MS, identity });
  }

  private watchRootParent(root: string) {
    if (this.closed) return;
    // A watch follows an inode, not the source pathname. Keep an independent
    // parent entry watch so recreation after an observed ENOENT remains visible.
    for (let parent = dirname(root); ; parent = dirname(parent)) {
      const previous = this.rootParents.get(root);
      try {
        const info = statSync(parent, { bigint: true });
        const identity = `${info.dev}:${info.ino}`;
        if (previous?.path === parent && previous.identity === identity) return;
        const entry = relative(parent, root).split(sep)[0];
        const watcher = this.watch(parent, (_event, filename) => {
          if (this.closed || this.rootParents.get(root)?.watcher !== watcher) return;
          if (!filename || String(filename) === entry || String(filename) === relative(dirname(parent), parent)) void this.reconcile();
        });
        watcher.on("error", () => {
          if (this.rootParents.get(root)?.watcher !== watcher) return;
          this.retireWatch(watcher); this.rootParents.delete(root);
          this.invalidate("Source parent watcher failed; reconciling source inventory.");
        });
        this.retireWatch(previous?.watcher);
        this.trackRegistration(watcher);
        this.rootParents.set(root, { path: parent, identity, watcher });
        return;
      } catch { /* Missing source ancestors are watched from their nearest existing parent. */ }
      if (dirname(parent) === parent) return;
    }
  }
  private watchDirectory(path: string) {
    if (this.closed) return;
    let identity: string | undefined;
    if ([this.runs, this.archives, this.markers].includes(path)) {
      try {
        const info = statSync(path, { bigint: true });
        identity = `${info.dev}:${info.ino}`;
        if (process.platform === "darwin" && !this.rootVersions.has(path)) {
          this.rootVersions.set(path, path === this.runs ? `${identity}:${info.mtimeNs}` : identity);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
        if (process.platform === "darwin" && path === this.runs && !this.rootVersions.has(path)) this.rootVersions.set(path, undefined);
      }
      if (!identity || this.rootWatchIdentities.get(path) !== identity) {
        this.unwatchDirectory(path); this.rootWatchIdentities.delete(path);
        if (path === this.runs) for (const child of this.watchers.keys()) if (child.startsWith(this.runs + sep)) this.unwatchDirectory(child);
      }
      if (!identity) return;
    }
    if (this.watchers.has(path)) return;
    try {
      const watcher = this.watch(path, (_event, filename) => {
        if (this.closed || this.watchers.get(path) !== watcher) return;
        if (path === this.runs) {
          // A raw directory may itself have been removed/replaced. Reattach
          // from the shared inventory, never retain its preceding inode.
          if (filename && safeId.test(String(filename))) this.unwatchDirectory(join(this.runs, String(filename)));
          else for (const watched of this.watchers.keys()) if (watched.startsWith(this.runs + sep)) this.unwatchDirectory(watched);
        }
        this.fileHint(path, filename ? String(filename) : undefined);
      }, dirname(path) === this.runs ? "shared-run" : undefined);
      watcher.on("error", () => {
        if (this.watchers.get(path) !== watcher) return;
        this.unwatchDirectory(path);
        this.invalidate("Watcher overflow or failure; reconciling source inventory.");
      });
      this.trackRegistration(watcher);
      this.watchers.set(path, watcher);
      if (identity) this.rootWatchIdentities.set(path, identity);
    } catch { /* Missing roots are discovered by the existing compatibility inventory. */ }
  }

  private unwatchMetadata(path: string) {
    for (const watches of [this.activeMetadataWatches, this.completedMetadataWatches]) {
      this.retireWatch(watches.get(path)?.watcher);
      watches.delete(path);
    }
  }

  private watchMetadata(path: string, entry?: { signature: string; meta: any }) {
    if (this.closed || process.platform !== "darwin") return;
    this.pendingMetadata.delete(path);
    if (!path.startsWith(this.runs + sep)) {
      // Cover the first rename while a previously missing flat source rearms.
      if (entry && this.sourceErrors.has(path)) this.probeMetadata(path, entry.signature.split(":", 2).join(":"));
      return;
    }
    if (!entry) {
      this.unwatchMetadata(path);
      if (this.watchers.has(dirname(path))) this.probeMetadata(path);
      return;
    }
    // kqueue observes the inode immediately even when FSEvents batches the
    // rename. Reserve separate slots for the most recently edited raw history.
    const active = ["running", "orphaned"].includes(entry.meta.status);
    const watches = active ? this.activeMetadataWatches : this.completedMetadataWatches;
    const parts = entry.signature.split(":");
    const identity = parts.slice(0, 2).join(":"), modified = BigInt(parts[3]!);
    const previous = watches.get(path);
    if (previous?.identity === identity) { previous.modified = modified; return; }
    this.unwatchMetadata(path);
    if (active && watches.size >= DARWIN_ACTIVE_METADATA_WATCH_LIMIT) return;
    if (!active && watches.size >= DARWIN_COMPLETED_METADATA_WATCH_LIMIT) {
      let oldest: string | undefined, cutoff = modified;
      for (const [candidate, watch] of watches) {
        if (watch.modified < cutoff) { oldest = candidate; cutoff = watch.modified; }
      }
      if (!oldest) return;
      this.unwatchMetadata(oldest);
    }
    try {
      const watcher = this.watch(path, () => {
        if (watches.get(path)?.watcher === watcher) this.fileHint(dirname(path), "meta.json");
      }, "file");
      const retire = () => {
        if (watches.get(path)?.watcher === watcher) this.unwatchMetadata(path);
      };
      watches.set(path, { identity, watcher, modified });
      this.trackRegistration(watcher, watcher.ready.catch(retire));
      watcher.on("error", retire);
    } catch { /* The directory watch and bounded repair retain coverage. */ }
  }

  /** File notifications are hints, never authority. Unknown names owe scoped repair. */
  fileHint(directory: string, name?: string) {
    // Some fs.watch backends report the watched directory's own name for a
    // contained write. It identifies a source to verify, not a child entry.
    if (name === basename(directory)) {
      name = directory.startsWith(this.runs + sep) ? "meta.json" : undefined;
    }
    let path: string | undefined;
    if (directory === this.runs && name && safeId.test(name)) path = join(directory, name, "meta.json");
    else if ([this.archives, this.markers].includes(directory) && name && /^[A-Za-z0-9_-]+\.json$/.test(name)) path = join(directory, name);
    else if (directory.startsWith(this.runs + sep) && name && ["meta.json", "output.log", "failures.jsonl", "failures.jsonl.observed"].includes(name)) path = join(directory, "meta.json");
    else if (name) return; // Locks, temporary files and coordinator controls are not task inputs.
    if (!path) { this.repairOwed = true; void this.reconcile(false); return; }
    if (!this.hints.has(path)) {
      if (this.hints.size >= 256) {
        this.scheduling.overflows++; this.repairOwed = true;
        // Persist the bounded source scope before discarding the individual hint.
        if (!this.repairPersistencePending) {
          this.repairPersistencePending = true;
          this.repairWrite = this.persistRepair().finally(() => { this.repairPersistencePending = false; });
          void this.repairWrite.then(() => this.reconcile(false)).catch(error => this.invalidate(String(error)));
        }
        return;
      }
      this.hints.set(path, Date.now());
    }
    void this.reconcile(false);
  }

  private async persistRepair() {
    if (this.processLocalIndexes) return; // This worker rebuilds its derived index on restart.
    const directory = join(this.agentDir, "runtime-read-repair");
    await mkdir(directory, { recursive: true });
    const path = join(directory, "subagents.json");
    await writeFile(path + ".tmp", JSON.stringify({ version: 1, roots: [this.runs, this.archives, this.markers] }));
    await rename(path + ".tmp", path);
  }

  private async *repairPaths(): AsyncGenerator<string[]> {
    // Check known paths too: an incomplete walk never deletes unseen records.
    // Discovery and failed-source repair can overlap these paths. Retry each
    // source once per pass, not once per inventory route.
    const seen = new Set<string>();
    let batch: string[] = [];
    for (const path of this.files.keys()) {
      seen.add(path);
      batch.push(path);
      if (batch.length === 128) { yield batch; batch = []; }
    }
    // Failed first reads have no verified file entry, but still owe repair.
    for (const path of this.sourceErrors.keys()) {
      if (seen.has(path)) continue;
      seen.add(path);
      batch.push(path);
      if (batch.length === 128) { yield batch; batch = []; }
    }
    for (const directory of [this.markers, this.archives, this.runs]) {
      this.watchRootParent(directory);
      let handle;
      try {
        const info = await stat(directory, { bigint: true });
        const identity = `${info.dev}:${info.ino}`;
        if (this.rootWatchIdentities.get(directory) !== identity) {
          this.unwatchDirectory(directory);
          if (directory === this.runs) for (const path of this.watchers.keys()) if (path.startsWith(this.runs + sep)) this.unwatchDirectory(path);
        }
        this.watchDirectory(directory);
        handle = await opendir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.unwatchDirectory(directory);
        this.rootWatchIdentities.delete(directory);
        if (directory === this.runs) for (const path of this.watchers.keys()) if (path.startsWith(this.runs + sep)) this.unwatchDirectory(path);
        continue;
      }
      for await (const entry of handle) {
        if (directory === this.runs ? safeId.test(entry.name) : /^[A-Za-z0-9_-]+\.json$/.test(entry.name)) {
          const path = directory === this.runs ? join(directory, entry.name, "meta.json") : join(directory, entry.name);
          if (seen.has(path)) continue;
          seen.add(path);
          batch.push(path);
          if (batch.length === 128) { yield batch; batch = []; }
        }
      }
    }
    if (batch.length) yield batch;
  }

  onChange(listener: () => void, scope?: WorkScope) {
    if (scope) scope = { ...scope, cursor: undefined };
    const release = scope?.background ? this.background.retain(scope) : undefined;
    let revision = scope ? this.contentRevision(scope, true) : undefined;
    const notify = () => {
      const next = scope ? this.contentRevision(scope, true) : undefined;
      if (scope && next === revision) return;
      revision = next; listener();
    };
    const listeners = scope && !scope.background ? this.subagentListeners : this.listeners;
    listeners.add(notify);
    const id = scope?.detail && !scope.background ? scope.id : undefined;
    if (id) {
      const group = this.detailListeners.get(id) ?? new Set<() => void>();
      group.add(notify);
      this.detailListeners.set(id, group);
    }
    return () => {
      listeners.delete(notify);
      if (id) {
        const group = this.detailListeners.get(id);
        if (group?.delete(notify) && !group.size) this.detailListeners.delete(id);
      }
      release?.();
    };
  }
  get inboxDiagnostics() {
    // The owner can yield while applying a batch. Only sample committed queue state.
    if (this.db.isTransaction) return undefined;
    return { assignments: this.assignmentMetrics, backgroundChanges: this.background.changeMetrics, observedAt: Date.now() };
  }
  get backgroundMetrics() { return { ...this.backgroundCounters, changes: this.background.changeMetrics }; }
  get backgroundCounters() { return { ...this.background.metrics, registry: this.background.registryMetrics, scopes: this.background.scopeCount, history: this.background.historyMetrics }; }
  observation(reasons = this.observationInitialized ? this.livenessReasons({ refresh: false }) : []) {
    return { status: this.state, reason: this.reason, observedAt: Date.now(), reasons };
  }
  livenessReasons(options: { refresh?: boolean } = {}) {
    if (!this.observationInitialized) throw new Error(`Runtime observation ${this.state}: checkpoint coverage is unverified (including assignment and Background inboxes)`);
    return [
      ...[...this.projected.values()].filter(row => row.meta.status === "running"
        && processMatchesStart(row.meta.pid, row.meta.pidStartTime))
        .map(row => ({ kind: "worker", id: row.meta.id, owner: row.meta.callbackOrigin,
          lastProgressAt: row.meta.startedAt, nextDeadline: nextHealthDeadline(row.health, row.meta), recovery: "observe-existing-worker" })),
      ...this.background.livenessReasons(options),
    ];
  }
  coordinatorUpgradeBlockers() {
    if (!this.observationInitialized || this.db.isTransaction || this.reader.snapshotActive) return [];
    return this.reader.upgradeObligations();
  }
  upgradeObligations() {
    const historyOnly = this.state === "degraded" && this.imported && this.reason === String(archiveConflict)
      && this.sourceErrors.size > 0 && [...this.sourceErrors.values()].every(reason => reason === String(archiveConflict));
    if (historyOnly) this.verifyPublishedWriters();
    else if (this.state !== "ready") throw new Error(`Runtime observation ${this.state}: ${this.reason}`);
    const live = this.livenessReasons();
    if (this.background.status !== "ready") throw new Error(`Background writer coverage: ${this.background.reason ?? this.background.status}`);
    return [...live, ...this.reader.upgradeObligations(),
      ...[...this.projected.values()].filter(row => ["running", "orphaned"].includes(row.meta.status)
        && !processMatchesStart(row.meta.pid, row.meta.pidStartTime))
        .map(row => ({ kind: "unresolved-writer", id: row.meta.id }))];
  }
  /** Only the upgrade worker pays for independent coverage of every live run. */
  private verifyPublishedWriters() {
    if (!this.observationInitialized || this.assignmentFault || this.reader.revision() !== this.coordinator)
      throw new Error("Coordinator writer coverage changed during archive repair");
    const signature = (path: string) => {
      const s = statSync(path, { bigint: true });
      return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
    };
    const directory = signature(this.runs);
    const known = new Set([...this.files.keys()].filter(path => path.startsWith(this.runs + sep)));
    for (const id of readdirSync(this.runs).filter(name => safeId.test(name))) {
      const path = join(this.runs, id, "meta.json");
      if (!known.delete(path) || this.files.get(path)?.signature !== signature(path))
        throw new Error(`Unverified run metadata during upgrade: ${id}`);
    }
    if (known.size) throw new Error(`Missing run metadata during upgrade: ${basename(dirname(known.values().next().value!))}`);
    if (signature(this.runs) !== directory) throw new Error("Run directory changed during upgrade");
  }
  async ensureId(id: string): Promise<boolean> {

    if (!safeId.test(id)) throw new Error("Invalid run ID");
    if (this.state === "rebuilding") return false;
    if (this.db.prepare("SELECT id FROM rows WHERE id = ?").get(id)) return true;
    try { await stat(join(this.runs, id, "meta.json")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
    // Repair a newly written ID without letting a global inventory consume its read deadline.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (this.fileHint(this.runs, id), this.pending ?? Promise.resolve()).then(() => !!this.db.prepare("SELECT id FROM rows WHERE id = ?").get(id)),
        new Promise<false>(resolve => { timeout = setTimeout(() => resolve(false), 100); }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
  invalidate(reason: string) {
    const changed = this.state !== "degraded" || this.reason !== reason;
    this.state = "degraded"; this.reason = reason;
    if (changed) this.publish();
    void this.reconcile();
  }
  private scopeKey(scope: WorkScope) { return hash({ ...scope, cursor: undefined }); }
  private scopeEntry(scope: WorkScope) {
    const key = this.scopeKey(scope), now = Date.now();
    let entry = this.scopes.get(key);
    if (entry && now - entry.used >= 300000) {
      this.scopes.delete(key);
      entry = undefined;
    }
    if (!entry) {
      if (scope.cursor) throw new Error("resync_required: cursor retention expired");
      if (this.scopes.size >= 128) {
        for (const [id, cached] of this.scopes) if (now - cached.used >= 300000) this.scopes.delete(id);
      }
      if (this.scopes.size >= 128) this.scopes.delete(this.scopes.keys().next().value!);
      entry = { scope: { ...scope, cursor: undefined }, token: ++this.scopeSequence, revision: 0, used: now, status: hash(this.scopeStatus(scope)) };
      this.scopes.set(key, entry);
    }
    entry.used = now;
    return entry;
  }
  prepareBackgroundQuery() {
    this.background.prepareQuery();
  }
  // The list tracks projected fields. Only a matching detail also exposes the raw transcript.
  private detailRevision(scope: WorkScope) {
    if (!scope.detail || !scope.id || !this.matchesScope(scope, this.projected.get(scope.id))) return "";
    return this.logs.get(scope.id) ?? "missing";
  }
  hasRetainedBackgroundRead(scope: WorkScope) { return this.background.hasRetainedRead(scope); }
  contentRevision(scope: WorkScope = {}, fromRefresh = false) {
    if (scope.background) {
      if (!this.observationInitialized) return hash([this.state, this.reason]);
      return this.background.contentRevision(scope, fromRefresh);
    }
    const entry = this.scopeEntry(scope);
    return `${entry.token}:${entry.revision}:${this.detailRevision(scope)}`;
  }
  private matchesScope(scope: WorkScope, row: any, activity = false) {
    if (!row) return false;
    const m = row.meta;
    if (scope.id && scope.id !== m.id) return false;
    if (scope.sessionId) {
      if (scope.sessionId !== m.callbackOrigin?.sessionId || scope.cwd !== (m.callbackOrigin?.cwd ?? m.cwd)) return false;
    } else if (scope.cwd) {
      const cwd = resolve(scope.cwd), prefix = cwd.endsWith(sep) ? cwd : cwd + sep;
      const folder = discoveryWorkspace(m);
      if (folder !== cwd && !folder.startsWith(prefix)) return false;
    }
    const active = ["running", "waiting"].includes(row.assignment.state);
    if (activity) return active;
    return (scope.active === undefined || scope.active === active)
      && (scope.pendingRecipient === undefined || scope.pendingRecipient === !!row.recipientPending)
      && (scope.endedAfter === undefined || (m.endedAt ?? m.lostAt ?? Infinity) >= scope.endedAfter)
      && (!scope.statuses?.length || scope.statuses.includes(row.assignment.state));
  }
  private publish(backgroundOnly = false) {
    this.revision++;
    if (!backgroundOnly) for (const entry of this.scopes.values()) {
      const status = hash(this.scopeStatus(entry.scope));
      if (entry.status !== status || this.changedRows.some(({ before, after }) =>
        this.matchesScope(entry.scope, before) || this.matchesScope(entry.scope, after)
        || this.matchesScope(entry.scope, before, true) !== this.matchesScope(entry.scope, after, true))) entry.revision++;
      entry.status = status;
    }
    this.changedRows = [];
    for (const listener of this.listeners) listener();
    if (!backgroundOnly) for (const listener of this.subagentListeners) listener();
  }

  /** Ordinary coordinator commits use the reverse scope index, not the source inventory. */
  private refreshAssignments(baselineOnly = false) {
    if ((!this.imported && !baselineOnly) || this.staged || this.reader.snapshotActive) return;
    let release: (() => void) | undefined;
    let revision: string | undefined;
    try {
      if (this.unsupportedAssignmentRevision && this.unsupportedAssignmentRevision === this.reader.revision()) return;
      this.unsupportedAssignmentRevision = undefined;
      const changes = this.reader.changes();
      const snapshot = this.reader.beginSnapshot(); release = snapshot.release;
      revision = snapshot.revision;
      if (changes.has("*")) {
        const key = `${this.reader.changeMetrics.generation}:${changes.get("*")}`;
        if (baselineOnly) {
          this.assignmentBaseline = { key, seq: changes.get("*")! };
          this.coordinator = snapshot.revision;
          return;
        }
        if (this.assignmentBaseline?.key === key) return;
        this.imported = false; this.repairOwed = true;
        if (!this.sourceErrors.size) { this.state = "rebuilding"; this.reason = "Assignment source baseline is rebuilding."; }
        this.publish(); return;
      }
      const selected = new Map<string, any>();
      const select = this.db.prepare("SELECT r.payload FROM assignment_members m JOIN rows r ON r.id=m.id WHERE m.scope=?");
      for (const scope of changes.keys()) for (const record of select.all(scope)) {
        const row = JSON.parse(record.payload); selected.set(row.meta.id, row);
      }
      const project = createAssignmentProjector({ attempts: [...selected.values()].map(row => row.meta), observe: (owner: any) => this.reader.read(owner) });
      const updated: any[] = [];
      for (const row of selected.values()) {
        const meta = row.meta;
        const assignment = project(meta, this.processes.get(meta.id) ?? meta.status);
        if (!assignment.verified) throw new Error(`Assignment observation is unverified: ${meta.id}`);
        const outcome = meta.assignment ? this.reader.read({ ...meta.assignment.owner, assignmentId: meta.assignment.assignmentId }).outcome : undefined;
        const recipientPending = Boolean(row.failurePending || meta.timing?.pendingWakes?.length
          || (meta.status === "orphaned" && meta.orphanedCallbackSentAt === undefined && meta.orphanedCallbackSuppressedAt === undefined)
          || (meta.status === "lost" && meta.lostCallbackSentAt === undefined && meta.lostCallbackSuppressedAt === undefined)
          || (meta.callback !== false && (meta.assignment ? outcome && !outcome.deliveryReceipt && !outcome.disposition
            : meta.completionCallbackPendingAt !== undefined && meta.completionCallbackSentAt === undefined && meta.completionCallbackSuppressedAt === undefined)));
        updated.push({ ...row, assignment, recipientPending, sourceRevision: hash([meta, assignment.revision, row.display, row.health, recipientPending, row.failurePending, this.failureJournals.get(meta.id)]) });
      }
      let changed = false;
      const changedRows: WorkReadModel["changedRows"] = [];
      this.db.exec("SAVEPOINT assignment_refresh");
      try {
        const update = this.db.prepare("UPDATE rows SET state=?, active=?, recipient_pending=?, payload=? WHERE id=?");
        for (const row of updated) {
          if (row.sourceRevision === this.projected.get(row.meta.id)?.sourceRevision) continue;
          update.run(row.assignment.state, ["running", "waiting"].includes(row.assignment.state) ? 1 : 0, row.recipientPending ? 1 : 0, JSON.stringify(row), row.meta.id);
          changedRows.push({ before: this.projected.get(row.meta.id), after: row });
          changed = true;
        }
        this.db.exec("RELEASE assignment_refresh");
      } catch (error) { this.db.exec("ROLLBACK TO assignment_refresh; RELEASE assignment_refresh"); throw error; }
      // A crash after application but before acknowledgement safely repeats this batch.
      this.reader.acknowledgeChanges(changes, false);
      snapshot.commit();
      for (const row of updated) this.projected.set(row.meta.id, row);
      if (this.reader.hasPendingChanges) this.dirty = true;
      this.coordinator = snapshot.revision;
      this.counters.assignmentProjections += updated.length; this.counters.projections += updated.length;
      this.invalidations.assignmentInput += updated.length;
      this.changedRows = changedRows;
      if (this.assignmentFault) {
        this.state = this.assignmentFault.state; this.reason = this.assignmentFault.reason;
        this.assignmentFault = undefined; this.changedRows = []; changed = true;
      }
      if (changed) this.publish();
    } catch (error) {
      release?.(); release = undefined;
      if (!this.projected.size) return;
      // A coordinator has never been required for plain archived/log-only runs.
      // Losing an already observed database still degrades the existing coverage.
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && this.coordinator === "unknown") return;
      if (error instanceof Error && error.message === "Unsupported assignment source schema") this.unsupportedAssignmentRevision = revision;
      this.assignmentFault ??= { state: this.state, reason: this.reason };
      if (/no such table: (?:coordinator_source\.)?assignment_change_source$/.test(String(error))) {
        // Old sources have no feed. Finish one budgeted compatibility pass;
        // continuous legacy writes do not restart a pass already in progress.
        this.imported = false; this.repairOwed = true; this.state = "rebuilding";
      } else this.state = "degraded";
      this.reason = String(error).slice(0, 512); this.publish();
    } finally { release?.(); }
  }

  private scopeStatus(scope: WorkScope): { status: WorkSnapshot["status"]; reason?: string } {
    const race = this.sourceRace;
    // Only a validated, entity-attributed retry can leave another scope ready.
    // Root, coordinator, unattributed and initial-import failures stay global.
    if (this.imported && this.state === "degraded" && race && this.reason === race.reason
        && [...this.sourceErrors.keys()].every(path => race.paths.has(path))
        && !race.rows.some(row => this.matchesScope({ id: scope.id, cwd: scope.cwd, sessionId: scope.sessionId }, row))) {
      return { status: "ready" };
    }
    return { status: this.state, reason: this.reason };
  }

  private rejectUnsupportedAssignmentRevision(): boolean {
    let release: (() => void) | undefined;
    try {
      if (this.unsupportedAssignmentRevision) {
        if (this.unsupportedAssignmentRevision === this.reader.revision()) return true;
        this.unsupportedAssignmentRevision = undefined;
      }
      const connection = this.reader.connection(false);
      const supported = (version: unknown) => version === undefined || (typeof version === "string" && ["1", "2", "3", "4"].includes(version));
      if (!connection || supported(connection.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()?.value)) return false;
      const snapshot = this.reader.beginSnapshot(); release = snapshot.release;
      const version = this.reader.connection(false).prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()?.value;
      if (!supported(version)) {
        this.unsupportedAssignmentRevision = snapshot.revision;
        const reason = "Unsupported assignment source schema";
        const changed = this.state !== "degraded" || this.reason !== reason;
        this.state = "degraded"; this.reason = reason;
        if (changed) this.publish();
        return true;
      }
    } catch {
      // Missing/initializing sources still follow the ordinary verification path.
      this.unsupportedAssignmentRevision = undefined;
    } finally { release?.(); }
    return false;
  }

  reconcile(drain = true): Promise<void> {
    if (this.closed || this.conflictRetry) return Promise.resolve();
    if (this.pending) {
      return drain && this.observationInitialized ? this.pending.then(() => this.reconcile()) : this.pending;
    }
    const release = this.budget.enter("repair");
    if (!release) return Promise.resolve();
    this.pending = (async () => {
      await this.watchRegistrations();
      if (this.closed) return;
      if (!this.observationInitialized) {
        if (!this.checkpointAttemptAllowed || this.checkpointFailure) return;
        this.checkpointAttemptAllowed = false;
        this.initialization.attempts++;
        let initialized: boolean;
        try {
          if (this.db.isTransaction) throw new Error("Derived observation initialization requires an unpinned owner");
          initialized = this.checkpoints.initialize();
          if (initialized) this.reader ??= createAssignmentReader(this.coordinatorPath,
            this.processLocalIndexes ? ":memory:" : join(this.agentDir, "runtime-read-repair", "assignments.sqlite"), this.db, { composed: true });
          if (initialized) this.background.initialize();
        } catch (error) {
          if (isSqliteLockContention(error)) initialized = false;
          else { this.checkpointFailure = true; throw error; }
        }
        if (!initialized) {
          this.initialization.contentions++;
          const reason = "Derived checkpoint, assignment or Background inbox acquisition is contended; source coverage remains unverified.";
          if (this.reason !== reason) { this.state = "rebuilding"; this.reason = reason; this.publish(); }
          return;
        }
      }
      let resetRepair = drain;
      do {
        this.dirty = false;
        // Background progress is independent of whether Subagent repair finds files.
        this.inventoryPhase?.("background");
        const pollLegacy = this.legacyPollOwed;
        this.legacyPollOwed = false;
        const refreshed = this.background.refresh({ pollLegacy, checkRunning: resetRepair });
        if (this.backgroundOnly) {
          const changed = this.state !== this.background.status || this.reason !== this.background.reason;
          this.state = this.background.status;
          this.reason = this.background.reason;
          if (refreshed || changed) this.publish(true);
          break;
        }
        if (refreshed) this.publish(true);
        if (this.rejectUnsupportedAssignmentRevision()) break;
        this.refreshAssignments();
        // Metadata repair cannot verify an incompatible coordinator. Keep its
        // obligations and last verified rows until a different source revision.
        if (this.unsupportedAssignmentRevision) break;
        if (resetRepair && this.repair) { await this.repair.return(undefined); this.repair = undefined; }
        resetRepair = false;
        if (this.hints.size) {
          const entries = workPage(this.hints);
          for (const [path, queued] of entries) { this.hints.delete(path); this.scheduling.maxQueueAgeMs = Math.max(this.scheduling.maxQueueAgeMs, Date.now() - queued); }
          this.scheduling.entityBatches++;
          const started = performance.now();
          await this.measuredScan("entity", entries.map(([path]) => path));
          this.scheduling.maxPublicationMs = Math.max(this.scheduling.maxPublicationMs, performance.now() - started);
          if (this.sourceConflicts > 1) break;
          // An exact notification must not spend another page of a paused
          // history walk. Keep servicing the timer even under continuous writes.
          if (this.imported && !drain && !pollLegacy) {
            if (this.hints.size) { await yieldTurn(); continue; }
            break;
          }
        }
        if (!this.repair && this.imported && !drain && !this.repairOwed) {
          if (this.hints.size) { await yieldTurn(); continue; }
          break;
        }
        this.repair ??= this.repairPaths();
        const next = await this.repair.next();
        if (next.done) {
          await this.watchRegistrations();
          this.repair = undefined; this.repairOwed = false;
          // An empty metadata inventory still needs a journal baseline before
          // later exact hints can be treated as incremental updates.
          if (!this.imported && !this.assignmentBaseline && !this.files.size && !this.sourceErrors.size) this.refreshAssignments(true);
          if (this.assignmentBaseline && !this.sourceErrors.size && ![...this.projected.values()].some(row => !row.assignment.verified)) this.reader.acknowledgeChanges(new Map([["*", this.assignmentBaseline.seq]]), true);
          if (!this.imported) {
            this.imported = true;
            const degraded = this.state === "degraded" || this.sourceErrors.size || [...this.projected.values()].some(row => !row.assignment.verified);
            this.state = degraded ? "degraded" : "ready";
            this.reason = this.state === "ready" ? undefined : this.sourceErrors.values().next().value ?? this.reason ?? "Some assignment sources could not be verified.";
            this.publish();
          }
        }
        else { this.scheduling.repairBatches++; this.scheduling.repairEntries += next.value.length; await this.measuredScan("repair", next.value); }
        await yieldTurn();
        if (this.closed || this.sourceConflicts > 1 || (!drain && !this.hints.size)) break;
      } while (this.repair || this.hints.size);
    })().catch(error => {
      this.repair = undefined; this.state = "degraded"; this.reason = String(error).slice(0, 512); this.publish();
    }).finally(() => {
      this.inventoryPhase?.("idle");
      release();
      this.pending = undefined;
      if (this.observationInitialized && (this.hints.size || this.dirty) && !this.closed && !this.unsupportedAssignmentRevision) {
        this.dirty = false;
        if (this.sourceConflicts > 1) {
          this.conflictRetry = setTimeout(() => {
            this.conflictRetry = undefined;
            void this.reconcile(false);
          }, this.conflictDelay);
          this.conflictRetry.unref();
          this.conflictDelay = Math.min(1000, this.conflictDelay * 2);
        } else void this.reconcile(false);
      }
    });
    return this.pending;
  }

  private async measuredScan(kind: "entity" | "repair", paths: string[]) {
    const before = { stats: this.sourceStats, metadataReads: this.counters.metadataReads, logBytes: logReadMetrics.bytes, logReads: logReadMetrics.reads };
    await this.scan(paths);
    const counter = this.sourceWork[kind]; counter.batches++; counter.paths += paths.length;
    counter.stats += this.sourceStats - before.stats; counter.metadataReads += this.counters.metadataReads - before.metadataReads;
    counter.logBytes += logReadMetrics.bytes - before.logBytes; counter.logReads += logReadMetrics.reads - before.logReads;
  }

  private registrations = new Map<FSWatcher, Promise<void>>();
  private trackRegistration(watcher: FSWatcher, ready = watcher.ready) {
    this.registrations.set(watcher, ready);
    // Failed required watches still block publication until retired.
    void ready.then(() => this.registrations.delete(watcher), () => {});
  }
  private retireWatch(watcher?: FSWatcher) {
    if (!watcher) return;
    this.registrations.delete(watcher);
    watcher.close();
  }
  private async watchRegistrations() {
    if (this.registrations.size) await Promise.all(this.registrations.values());
  }

  private async scan(paths: string[]) {
    let sourceConflict = false;
    this.assignmentFault = undefined;
    const sourceStat: typeof stat = ((...args: any[]) => { this.sourceStats++; return (stat as any)(...args); }) as typeof stat;
    this.counters.inventories++;
    let releaseCoordinator: (() => void) | undefined;
    let commitCoordinator: (() => void) | undefined;
    const checkpointWrites: Array<[string, unknown]> = [];
    const parseBefore = new Map(this.parseStates), healthBefore = new Map(this.healthStates);
    let sourceRace: WorkReadModel["sourceRace"];
    const baseline = this.staged ?? { files: this.files, projected: this.projected, logs: this.logs, failureJournals: this.failureJournals, processes: this.processes,
      healthRevision: this.healthRevision, coordinator: this.coordinator };
    try {
      this.inventoryPhase?.("metadata");
      const next = new Map(baseline.files);
      const failedPaths = new Map<string, string>();
      const malformedPaths = new Set<string>();
      let batch = 0;
      let sliceStarted = performance.now();
      for (const [directory, archived] of [[this.markers, true], [this.archives, true], [this.runs, false]] as const) {
        const names = paths.filter(path => archived ? path.startsWith(directory + sep) && !path.slice(directory.length + 1).includes(sep)
          : path.startsWith(directory + sep)).map(path => archived ? path.slice(directory.length + 1) : path.slice(directory.length + 1).split(sep)[0]!);
        // Bound filesystem concurrency without serializing every archive round trip.
        const candidates = names.filter(name => safeId.test(archived ? name.replace(/\.json$/, "") : name)
          && (!archived || name.endsWith(".json")));
        for (let offset = 0; offset < candidates.length; offset += 32) {
          const group = candidates.slice(offset, offset + 32);
          const observations = await Promise.all(group.map(async name => {
            if (!archived) this.watchDirectory(join(directory, name));
            const path = archived ? join(directory, name) : join(directory, name, "meta.json");
            try { return { info: await sourceStat(path, { bigint: true }) }; }
            catch (error) { return { error }; }
          }));
          for (const [index, name] of group.entries()) {
            const id = archived ? name.replace(/\.json$/, "") : name;
            const path = archived ? join(directory, name) : join(directory, name, "meta.json");
            try {
              const observation = observations[index]!;
              if (!observation.info) throw observation.error;
              const info = observation.info;
              const signature = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
              let entry = next.get(path);
              if (entry?.signature !== signature) {
                if (info.size > 1024n * 1024n) throw new Error(`Run metadata exceeds the 1 MiB observation budget: ${id}`);
                this.counters.metadataReads++;
                const raw = await readFile(path, "utf8");
                if (directory === this.markers) {
                  const marker = parseArchivedSessionState(raw, id);
                  if (!marker) throw new Error(`Unusable session marker: ${id}`);
                  entry = { signature, meta: marker };
                  next.set(path, entry);
                  continue;
                }
                const meta = archived ? parseArchivedAttempt(raw, id, join(this.archives, "../sessions")) : JSON.parse(raw);
                if (meta?.id !== id || typeof meta.cwd !== "string" || !Number.isFinite(meta.startedAt) || typeof meta.status !== "string") throw new Error(`Unusable run record: ${id}`);
                entry = { signature, meta };
              }
              next.set(path, entry!);
            } catch (error) {
              if (!archived && error instanceof SyntaxError && this.files.has(path)) malformedPaths.add(path);
              if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                try {
                  await sourceStat(directory);
                  next.delete(path);
                  if (!archived) {
                    // A mkdir notification can arrive before its metadata commit.
                    // Retire the inode watcher only when the directory is gone.
                    try { await sourceStat(join(directory, name)); }
                    catch (error) {
                      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                      this.unwatchDirectory(join(directory, name));
                    }
                  }
                } catch {
                  failedPaths.set(path, `Source directory unavailable; retaining verified records: ${directory}`);
                }
              } else failedPaths.set(path, String(error).slice(0, 512));
              if (failedPaths.has(path)) {
                const verified = this.files.get(path);
                if (verified) next.set(path, verified);
                else next.delete(path);
              }
            }
            if (++batch % 256 === 0 || performance.now() - sliceStarted >= 8) {
              await yieldTurn(); sliceStarted = performance.now();
            }
            if (this.closed) return;
          }
        }
      }
      this.inventoryPhase?.("coordinator");
      let assignmentChanges: Map<string, string> | undefined;
      try { assignmentChanges = this.reader.changes(); } catch { /* Legacy sources retain bounded repair. */ }
      let coordinator: string;
      try {
        const snapshot = this.reader.beginSnapshot();
        coordinator = snapshot.revision; releaseCoordinator = snapshot.release; commitCoordinator = snapshot.commit;
      } catch { coordinator = "unknown"; }
      if (assignmentChanges?.has("*")) {
        const seq = assignmentChanges.get("*")!;
        const key = `${this.reader.changeMetrics.generation}:${seq}`;
        if (this.assignmentBaseline?.key !== key) {
          this.assignmentBaseline = { key, seq };
          if (this.imported) {
            this.imported = false; this.repairOwed = true;
            await this.repair?.return(undefined); this.repair = undefined;
          }
        }
      }
      this.inventoryPhase?.("log-stats");
      const logs = new Map<string, string>();
      const failureJournals = new Map<string, string>();
      const processes = new Map<string, string>();
      const logFamilies = new Set<string>();
      const terminalLogChanges: string[] = [];
      const scanned = new Set(paths);
      for (const [path, entry] of next) {
        if (!path.startsWith(this.runs + sep)) continue;
        if (failedPaths.has(path)) {
          const id = entry.meta.id;
          if (this.logs.has(id)) logs.set(id, this.logs.get(id)!);
          if (this.failureJournals.has(id)) failureJournals.set(id, this.failureJournals.get(id)!);
          if (this.processes.has(id)) processes.set(id, this.processes.get(id)!);
          continue;
        }
        if (!scanned.has(path)) {
          const id = entry.meta.id;
          if (baseline.logs.has(id)) logs.set(id, baseline.logs.get(id)!);
          if (baseline.failureJournals.has(id)) failureJournals.set(id, baseline.failureJournals.get(id)!);
          if (baseline.processes.has(id)) processes.set(id, baseline.processes.get(id)!);
          continue;
        }
        let signature = baseline.logs.get(entry.meta.id);
        {
          try {
            const info = await sourceStat(join(this.runs, entry.meta.id, "output.log"), { bigint: true });
            signature = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
          } catch (error) { signature = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unverified"; }
        }
        logs.set(entry.meta.id, signature);
        if ((signature !== this.logs.get(entry.meta.id) || this.files.get(path)?.meta.status !== entry.meta.status) && entry.meta.status !== "running"
            && entry.meta.management?.root === this.agentDir) terminalLogChanges.push(entry.meta.id);
        if (signature !== baseline.logs.get(entry.meta.id)) logFamilies.add(entry.meta.id);
        const failureSignature = (await Promise.all(["failures.jsonl", "failures.jsonl.observed"].map(async name => {
          try { const info = await sourceStat(join(this.runs, entry.meta.id, name), { bigint: true }); return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`; }
          catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unverified"; }
        }))).join(":");
        failureJournals.set(entry.meta.id, failureSignature);
        if (failureSignature !== baseline.failureJournals.get(entry.meta.id)) logFamilies.add(entry.meta.id);

        const status = effectiveStatus(entry.meta); processes.set(entry.meta.id, status);
        if (status !== baseline.processes.get(entry.meta.id)) logFamilies.add(entry.meta.id);
        if (performance.now() - sliceStarted >= 8) { await yieldTurn(); sliceStarted = performance.now(); }
      }
      const healthConfig = await readHealthConfig(this.agentDir, next.size > 0);
      if (healthConfig.revision !== baseline.healthRevision) this.counters.healthConfigInvalidations++;
      const changed = next.size !== baseline.files.size || [...next].some(([path, entry]) => baseline.files.get(path)?.signature !== entry.signature);
      const now = Date.now();
      const deadlineExpired = [...baseline.projected.values()].some(row => healthDeadlineExpired(row, now));
      const rawDirectories = [...new Set(paths.filter(path => path.startsWith(this.runs + sep) && next.has(path)).map(path => dirname(path)))];
      const rearmRawDirectories = () => {
        if (!rawDirectories.length) return;
        this.watchDirectory(this.runs);
        for (const directory of rawDirectories) this.watchDirectory(directory);
      };
      // A delayed mkdir notification may retire a watch during the awaited reads.
      rearmRawDirectories();
      if (process.platform === "darwin") for (const path of paths) {
        if (!failedPaths.has(path)) this.watchMetadata(path, next.get(path));
      }
      await this.watchRegistrations();
      if (!this.staged && !changed && !failedPaths.size && !this.sourceErrors.size && !logFamilies.size && !assignmentChanges?.size && !deadlineExpired && coordinator === this.coordinator && healthConfig.revision === this.healthRevision && !healthConfig.reason && this.state === "ready") return;
      const metas = new Map<string, any>();
      const markers = new Map([...next].filter(([path]) => path.startsWith(this.markers + sep)).map(([, entry]) => [entry.meta.sessionId, entry.meta]));
      for (const [path, entry] of next) {
        if (path.startsWith(this.markers + sep)) continue;
        // Compact archives omit volatile delivery markers. A verified live
        // record wins independently of which source was discovered last.
        if (path.startsWith(this.archives + sep) && next.has(join(this.runs, entry.meta.id, "meta.json"))) continue;
        const marker = markers.get(entry.meta.sessionId);
        if (path.startsWith(this.archives + sep) && marker && marker.attemptId !== entry.meta.id && marker.startedAt >= entry.meta.startedAt) continue;
        metas.set(entry.meta.id, entry.meta);
      }
      this.inventoryPhase?.("projection");
      const attempts = [...metas.values()];
      const changedAttempts = new Set<any>();
      for (const [path, entry] of [...baseline.files, ...next]) {
        if (baseline.files.get(path)?.signature !== next.get(path)?.signature) {
          if (path.startsWith(this.markers + sep)) {
            for (const meta of attempts) if (meta.sessionId === entry.meta.sessionId) changedAttempts.add(meta);
          } else changedAttempts.add(entry.meta);
        }
      }
      const assignmentGeneration = this.reader.changeMetrics.generation;
      // An unpublished retry may reuse a verified projection only at the same
      // durable source generation and per-scope position. Receipt stays pending.
      const changedScope = (scope: string) => assignmentChanges?.has(scope)
        && (!this.staged || this.staged.assignmentGeneration !== assignmentGeneration
          || this.staged.assignmentChanges?.get(scope) !== assignmentChanges.get(scope));
      for (const meta of attempts) {
        if (!(meta.assignment || meta.operations || meta.park)) continue;
        const session = meta.assignment?.owner?.sessionId ?? meta.operations?.conversationId ?? meta.sessionId;
        const workspace = meta.assignment?.owner?.workspace ?? meta.operations?.workspace ?? meta.cwd;
        if ((changedScope("*") && paths.some(path => next.get(path)?.meta.id === meta.id))
            || changedScope(JSON.stringify([session, workspace, meta.assignment?.assignmentId ?? null]))
            || changedScope(JSON.stringify([session, workspace, null]))
             || (!assignmentChanges && paths.some(path => next.get(path)?.meta.id === meta.id))) changedAttempts.add(meta);
      }
      const affected = await affectedAttempts(
        [...baseline.projected.values()].map(row => row.meta).concat(attempts), changedAttempts);
      if (this.closed) return;
      const project = createAssignmentProjector({ attempts, observe: (owner: any) => this.reader.read(owner) });
      const touched = new Set(paths.map(path => next.get(path)?.meta.id));
      const rows = [];
      for (const meta of attempts) {
        let row = baseline.projected.get(meta.id);
        const assignmentChanged = !row || (!row.assignment.verified && touched.has(meta.id)) || affected.has(meta.id) || processes.get(meta.id) !== baseline.processes.get(meta.id);
        const logChanged = !row || logs.get(meta.id) !== baseline.logs.get(meta.id);
        const failureChanged = !row || failureJournals.get(meta.id) !== baseline.failureJournals.get(meta.id);
        const deadlineChanged = row && healthDeadlineExpired(row, now);
        if (row && !assignmentChanged && !logChanged && !failureChanged && (healthConfig.revision !== baseline.healthRevision || deadlineChanged)) {
          if (healthConfig.revision !== baseline.healthRevision) this.invalidations.healthConfig++;
          if (deadlineChanged) this.invalidations.healthDeadline++;
          this.counters.healthRecomputations++;
          const health = healthWithThresholds(row.health, healthConfig.config, meta);
          row = { ...row, health, sourceRevision: hash([meta, row.assignment.revision, row.display, health, row.recipientPending, row.failurePending, failureJournals.get(meta.id)]) };
        } else if (assignmentChanged || logChanged || failureChanged) {
          if (!row) this.invalidations.initial++;
          else {
            if (affected.has(meta.id)) this.invalidations.assignmentInput++;
            if (!row.assignment.verified) this.invalidations.unverified++;
            if (processes.get(meta.id) !== baseline.processes.get(meta.id)) this.invalidations.process++;
            if (logChanged) this.invalidations.log++;
            if (failureChanged) this.invalidations.failureAttention++;
            if (healthConfig.revision !== baseline.healthRevision) this.invalidations.healthConfig++;
            if (deadlineChanged) this.invalidations.healthDeadline++;
          }
          this.counters.projections++;
          if (assignmentChanged) this.counters.assignmentProjections++;
          const assignment = assignmentChanged ? project(meta, processes.get(meta.id) ?? meta.status) : row!.assignment;
          let display = row?.display, health = row?.health;
          const logPath = join(this.runs, meta.id, "output.log");
          const signature = logs.get(meta.id);
          const summary = this.processLocalIndexes && meta.status === "completed" && signature && signature !== "missing" && signature !== "unverified"
            ? completedSummary(this.agentDir, logPath, signature) : undefined;
          // The last log append can precede the terminal metadata write.
          if (!logChanged && row?.meta.status !== "completed" && health) {
            summary?.save(display, { facts: health.facts, rawLog: health.rawLog, coverage: health.coverage });
          }
          if (logChanged) withLogReadBatch(() => {
            this.counters.logProjections++; this.counters.healthProjections++;
            const cached = summary?.load();
            if (cached) {
              display = cached.display; health = cached.health;
              this.parseStates.delete(logPath); this.healthStates.delete(logPath);
              return;
            }
            const priorDisplay = parseBefore.get(logPath), priorHealth = healthBefore.get(logPath);
            if (priorDisplay && this.parseStates.get(logPath) === priorDisplay)
              this.parseStates.set(logPath, decodeParseLogState(structuredClone(encodeParseLogState(priorDisplay))));
            if (priorHealth && this.healthStates.get(logPath) === priorHealth)
              this.healthStates.set(logPath, decodeHealthLogState(structuredClone(encodeHealthLogState(priorHealth))));
            if (!this.parseStates.has(logPath) || !this.healthStates.has(logPath)) {
              const saved = this.checkpoints.load(logPath);
              if (saved) {
                try {
                  if (!Number.isSafeInteger(saved.display.cursor.offset) || !Number.isSafeInteger(saved.health.cursor.offset)) throw new Error("Invalid checkpoint offset");
                  this.parseStates.set(logPath, decodeParseLogState(saved.display));
                  this.healthStates.set(logPath, decodeHealthLogState(saved.health));
                } catch { this.parseStates.delete(logPath); this.healthStates.delete(logPath); }
              }
            }
            const parsed = logs.get(meta.id) && logs.get(meta.id) !== "missing" ? parseRunDisplay(meta.id, { logPath, states: this.parseStates, summaryOnly: true }) : undefined;
            display = { spend: parsed ? fmtSpend(parsed.usage) : "", tool: parsed?.tool ?? "" };
            health = logs.has(meta.id) ? extractChildEventFactsFromLog(meta.id, { logPath, states: this.healthStates }) : undefined;
            const displayState = this.parseStates.get(logPath), healthState = this.healthStates.get(logPath);
            display = { ...display!, diagnostics: parsed?.diagnostics, coverage: displayState ? {
              start: displayState.cursor.coverageStart ?? 0, offset: displayState.cursor.offset,
              totalBytes: displayState.totalBytes, missing: displayState.cursor.missing,
              complete: !displayState.catchingUp && !displayState.windowTruncated && displayState.cursor.offset === displayState.totalBytes,
            } : undefined };
            if (health && healthState) health = { ...health, coverage: { start: healthState.cursor.coverageStart ?? 0,
              offset: healthState.cursor.offset, missing: healthState.cursor.missing } };
            if (displayState?.catchingUp) logs.set(meta.id, `${logs.get(meta.id)}:catching-up`);
            summary?.save(display, health);
            if (displayState && healthState) checkpointWrites.push([logPath, {
              display: encodeParseLogState(displayState), health: encodeHealthLogState(healthState),
            }]);
            while (this.parseStates.size > 64) this.parseStates.delete(this.parseStates.keys().next().value);
            while (this.healthStates.size > 64) this.healthStates.delete(this.healthStates.keys().next().value);
          });
          if (logChanged || assignmentChanged || deadlineChanged || healthConfig.revision !== baseline.healthRevision) {
            this.counters.healthRecomputations++;
            health = healthWithThresholds(health, healthConfig.config, meta);
          }
          const outcome = meta.assignment ? this.reader.read({ ...meta.assignment.owner, assignmentId: meta.assignment.assignmentId }).outcome : undefined;
          if (failureChanged || assignmentChanged) this.counters.failureProjections++;
          const failurePending = !failureChanged && !assignmentChanged ? row!.failurePending : meta.callback !== false && failureJournals.has(meta.id) && Boolean(pendingFailureAttention(
            readFailureStateReadOnly(join(this.runs, meta.id, "failures.jsonl")), Date.now(),
            { terminal: !["running", "orphaned"].includes(meta.status), deferObservationGaps: meta.status === "running" }));
          const recipientPending = Boolean(failurePending || meta.timing?.pendingWakes?.length
            || (meta.status === "orphaned" && meta.orphanedCallbackSentAt === undefined && meta.orphanedCallbackSuppressedAt === undefined)
            || (meta.status === "lost" && meta.lostCallbackSentAt === undefined && meta.lostCallbackSuppressedAt === undefined)
            || (meta.callback !== false && (meta.assignment ? outcome && !outcome.deliveryReceipt && !outcome.disposition
              : meta.completionCallbackPendingAt !== undefined && meta.completionCallbackSentAt === undefined && meta.completionCallbackSuppressedAt === undefined)));
          row = { meta, assignment, display, health, recipientPending, failurePending, sourceRevision: hash([meta, assignment.revision, display, health, recipientPending, failurePending, failureJournals.get(meta.id)]) };
        }
        rows.push(row!);
        if (++batch % 256 === 0 || performance.now() - sliceStarted >= 8) {
          await yieldTurn(); sliceStarted = performance.now();
        }
      }
      this.inventoryPhase?.("verify");
      // The pinned source snapshot is a valid baseline even while writers advance.
      // Subsequent commits remain beyond the durable received position.
      const globallyUnverified = !!healthConfig.reason || rows.some(row => !row.assignment.verified);
      let after: string;
      try { after = this.reader.revision(); } catch { after = "unknown"; }
      if (after !== coordinator) {
        sourceConflict = true;
        this.dirty = true;
        throw new Error("Coordinator changed during observation; retrying.");
      }
      // Retry caches are never queryable. Validate all unpublished families again before committing them.
      this.staged = { files: next, projected: new Map(rows.map(row => [row.meta.id, row])), logs, failureJournals, processes,
        healthRevision: healthConfig.revision, coordinator, assignmentChanges: assignmentChanges && new Map(assignmentChanges),
        assignmentGeneration };
      const uncommitted = new Set(affected);
      for (const [path, entry] of [...this.files, ...next]) {
        if (this.files.get(path)?.signature !== next.get(path)?.signature) uncommitted.add(entry.meta.id);
      }
      const verify = [...next].filter(([path, entry]) => !failedPaths.has(path) && uncommitted.has(entry.meta.id));
      for (let offset = 0; offset < verify.length; offset += 32) {
        const group = verify.slice(offset, offset + 32);
        const observations = await Promise.all(group.map(async ([path]) => {
          try { return { info: await sourceStat(path, { bigint: true }) }; }
          catch (error) { return { error }; }
        }));
        for (const [index, [path, entry]] of group.entries()) {
          const observation = observations[index]!;
          const info = observation.info;
          if (!info && (observation.error as NodeJS.ErrnoException).code !== "ENOENT") throw observation.error;
          if (!info || `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` !== entry.signature) {
            sourceConflict = true;
            this.dirty = true;
            // Verification includes related files outside the current watcher batch.
            if (!this.hints.has(path)) this.hints.set(path, Date.now());
            const verifiedArchiveRace = info && path.startsWith(this.archives + sep) && !globallyUnverified && !failedPaths.size
              && (this.state === "ready" || this.reason === String(archiveConflict))
              && [...this.sourceErrors.values()].every(reason => reason === String(archiveConflict));
            if (verifiedArchiveRace) throw archiveConflict;
            const error = new Error("Source changed during observation; retaining the previous snapshot while reconciling.");
            if (info && !globallyUnverified && (this.state === "ready" || this.sourceRace && this.reason === this.sourceRace.reason)
                && path.startsWith(this.runs + sep) && info.size <= 1024n * 1024n && !failedPaths.size && [...this.sourceErrors].every(([path, reason]) =>
              this.sourceRace?.paths.has(path) && reason === this.sourceRace.reason)) {
              // Recheck only for error routing: a concurrent move can affect a
              // new workspace/recipient. Never publish this uncommitted row.
              try {
                this.counters.metadataReads++;
                const current = JSON.parse(await readFile(path, "utf8"));
                const checked = await sourceStat(path, { bigint: true });
                if (current?.id === entry.meta.id && typeof current.cwd === "string" && Number.isFinite(current.startedAt)
                    && typeof current.status === "string" && checked.size <= 1024n * 1024n
                    && `${checked.dev}:${checked.ino}:${checked.size}:${checked.mtimeNs}:${checked.ctimeNs}` === `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`) {
                  sourceRace = { reason: String(error), paths: new Set(paths), rows: [
                    ...[...uncommitted].flatMap(id => [this.projected.get(id), this.staged?.projected.get(id)].filter(Boolean)),
                    { meta: current, assignment: { state: current.status } }] };
                }
              } catch { /* Unreadable/unstable routing evidence keeps degradation global. */ }
            }
            throw error;
          }
          if (++batch % 256 === 0 || performance.now() - sliceStarted >= 8) {
            await yieldTurn(); sliceStarted = performance.now();
          }
        }
      }
      if (this.closed) return;
      rearmRawDirectories();
      await this.watchRegistrations();
      this.inventoryPhase?.("commit");
      if (!commitCoordinator) this.db.exec("BEGIN");
      const insert = this.db.prepare("INSERT OR REPLACE INTO rows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const remove = this.db.prepare("DELETE FROM rows WHERE id = ?");
      let semanticChange = false;
      const transcriptChanges: string[] = [];
      const changedRows: WorkReadModel["changedRows"] = [];
      const publishCheckpoints: Array<() => void> = [];
      try {
        for (const id of this.projected.keys()) if (!metas.has(id)) { changedRows.push({ before: this.projected.get(id) }); remove.run(id); this.db.prepare("DELETE FROM assignment_members WHERE id=?").run(id); this.db.prepare("DELETE FROM terminal_log_folds WHERE id=?").run(id); semanticChange = true; }
        for (const id of terminalLogChanges) this.db.prepare("INSERT INTO terminal_log_folds VALUES (?, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, pending=1, queue_position=CASE WHEN terminal_log_folds.pending=0 THEN excluded.queue_position ELSE terminal_log_folds.queue_position END").run(id, hash([logs.get(id), metas.get(id)?.status]), ++this.foldQueueSequence);
        for (const row of rows) {
          if (this.projected.get(row.meta.id)?.sourceRevision === row.sourceRevision) {
            // Compare against the published state, including changes staged in earlier batches.
            if (this.logs.get(row.meta.id) !== logs.get(row.meta.id)) transcriptChanges.push(row.meta.id);
            continue;
          }
          semanticChange = true;
          changedRows.push({ before: this.projected.get(row.meta.id), after: row });
          const m = row.meta;
          if (m.management?.root !== this.agentDir || m.status === "running") this.db.prepare("DELETE FROM terminal_log_folds WHERE id=?").run(m.id);
          insert.run(m.id, discoveryWorkspace(m), m.callbackOrigin?.cwd ?? m.cwd, m.callbackOrigin?.sessionId ?? null,
            m.startedAt, row.assignment.state, ["running", "waiting"].includes(row.assignment.state) ? 1 : 0, m.endedAt ?? m.lostAt ?? null, row.recipientPending ? 1 : 0, JSON.stringify(row));
          this.db.prepare("DELETE FROM assignment_members WHERE id=?").run(m.id);
          const session = m.assignment?.owner?.sessionId ?? m.operations?.conversationId ?? m.sessionId;
          const workspace = m.assignment?.owner?.workspace ?? m.operations?.workspace ?? m.cwd;
          for (const assignmentId of new Set([m.assignment?.assignmentId ?? null, null])) this.db.prepare("INSERT INTO assignment_members VALUES(?,?)").run(JSON.stringify([session, workspace, assignmentId]), m.id);
        }
        for (const [path, checkpoint] of checkpointWrites) publishCheckpoints.push(this.checkpoints.save(path, checkpoint, true));
        // Application and its exact acknowledgement share the owner commit.
        if (assignmentChanges && rows.every(row => row.assignment.verified)) this.reader.acknowledgeChanges(assignmentChanges, false);
        if (commitCoordinator) commitCoordinator(); else this.db.exec("COMMIT");
      } catch (error) {
        if (releaseCoordinator) releaseCoordinator(); else this.db.exec("ROLLBACK");
        throw error;
      }
      for (const publish of publishCheckpoints) publish();
      this.files = next; this.logs = logs; this.failureJournals = failureJournals; this.processes = processes; this.healthRevision = healthConfig.revision; this.coordinator = coordinator; this.inventory++;
      this.projected = new Map(rows.map(row => [row.meta.id, row]));
      for (const states of [this.parseStates, this.healthStates]) for (const path of states.keys()) {
        if (!metas.has(path.slice(this.runs.length + 1).split(sep)[0])) states.delete(path);
      }
      this.staged = undefined;
      this.sourceConflicts = 0; this.conflictDelay = 100;
      if (terminalLogChanges.length) this.onTerminalLogsChanged?.();
      const previousState = this.state;
      const previousReason = this.reason;
      for (const path of paths) {
        const error = failedPaths.get(path);
        if (error) this.sourceErrors.set(path, error);
        else this.sourceErrors.delete(path);
      }
      // Incomplete raw writes retain their verified namespace, not partial JSON.
      // New/unknown records and mixed failures cannot be narrowed this way.
      if (globallyUnverified) this.sourceRace = undefined;
      if (!globallyUnverified && failedPaths.size && failedPaths.size === malformedPaths.size
          && (previousState === "ready" || this.sourceRace && previousReason === this.sourceRace.reason)
          && [...this.sourceErrors.keys()].every(path => malformedPaths.has(path))) {
        this.sourceRace = { reason: failedPaths.values().next().value!, paths: malformedPaths,
          rows: [...malformedPaths].map(path => this.projected.get(this.files.get(path)!.meta.id)) };
      }
      if (!this.sourceErrors.size) this.sourceRace = undefined;
      this.state = this.sourceErrors.size || healthConfig.reason ? "degraded" : !this.imported ? "rebuilding" : rows.some(row => !row.assignment.verified) ? "degraded" : "ready";
      this.reason = this.sourceErrors.values().next().value ?? healthConfig.reason ?? (this.state === "rebuilding" ? "Initial source inventory is rebuilding." : this.state === "degraded" ? "Some assignment sources could not be verified." : undefined);
      if ((this.imported || paths.length === 128) && (semanticChange || previousState !== this.state || previousReason !== this.reason)) {
        this.changedRows = changedRows;
        this.publish();
      } else if (this.imported && transcriptChanges.length) {
        this.revision++;
        for (const id of transcriptChanges) {
          for (const notify of this.detailListeners.get(id) ?? []) notify();
        }
      }
    } catch (error) {
      releaseCoordinator?.(); releaseCoordinator = undefined;
      this.parseStates = parseBefore; this.healthStates = healthBefore;
      if (this.closed) return;
      if (sourceConflict) this.sourceConflicts++;
      const reason = String(error).slice(0, 512);
      this.sourceRace = sourceRace;
      if (this.dirty) for (const path of paths) if (!this.hints.has(path)) this.hints.set(path, Date.now());
      for (const path of paths) this.sourceErrors.set(path, reason);
      const changed = this.state !== "degraded" || this.reason !== reason;
      this.state = "degraded"; this.reason = reason;
      if (changed) this.publish();
    } finally { releaseCoordinator?.(); }
  }

  /** Derived pending index: no unbounded JavaScript backlog and no dropped IDs. */
  terminalLogChanges(): Array<{id: string; revision: string}> {
    return this.db.prepare("SELECT id, revision FROM terminal_log_folds WHERE pending=1 ORDER BY queue_position, id LIMIT 128").all();
  }
  acknowledgeTerminalLogs(batch: Array<{id: string; revision: string}>) {
    if (this.closed) return;
    if (this.reader?.snapshotActive && this.pending) {
      void this.pending.then(() => this.acknowledgeTerminalLogs(batch));
      return;
    }
    const acknowledge = this.db.prepare("UPDATE terminal_log_folds SET pending=CASE WHEN revision=? THEN 0 ELSE 1 END, queue_position=? WHERE id=?");
    // A newer revision remains owed, but rejoins behind existing obligations.
    // Continuously changing low IDs cannot monopolize every subsequent batch.
    for (const entry of batch) acknowledge.run(entry.revision, ++this.foldQueueSequence, entry.id);
  }

  private indexedDetail(id: string) {
    const expectedLog = this.logs.get(id) ?? "missing";
    const cached = this.details.get(id);
    if (cached?.revision === expectedLog) return cached.value;
    const logPath = join(this.runs, id, "output.log");
    const signature = () => {
      try { const info = statSync(logPath, { bigint: true }); return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unverified"; }
    };
    if (signature() !== expectedLog) return undefined;
    const value = { parsed: parseRun(id, { logPath }), transcript: readRunTranscript(id, { logPath }) };
    if (signature() !== expectedLog) return undefined;
    // Cache oversized logs by revision so a subscription can recover on the next edit.
    const bounded = Buffer.byteLength(JSON.stringify(value)) > 3 * 1024 * 1024 ? null : value;
    this.details.set(id, { revision: expectedLog, value: bounded });
    if (this.details.size > 16) this.details.delete(this.details.keys().next().value!);
    return bounded;
  }

  snapshot(scope: WorkScope = {}, published = false): WorkSnapshot {
    if (!this.observationInitialized && !this.closed) return { instanceId: this.instanceId, runtimeEpoch: this.instanceId, scopeRevision: hash([scope, this.state, this.reason]), seq: this.revision,
      observedRevisionVector: { inventory: this.inventory, coordinator: this.coordinator, healthConfig: this.healthRevision }, status: this.state, reason: this.reason,
      rows: [], totalMatching: 0, activity: { active: 0 }, nextDeadline: null };
    if (scope.background) return this.background.withRead(scope, () => {
      if (!this.observationInitialized) {
        const status = this.state === "ready" ? "degraded" : this.state;
        const reason = this.reason ?? "Derived observation inputs are unavailable.";
        return { instanceId: this.instanceId, runtimeEpoch: this.instanceId, scopeRevision: hash([scope, status, reason]), seq: this.revision,
          observedRevisionVector: { inventory: this.inventory, coordinator: this.coordinator, healthConfig: this.healthRevision },
          status, reason, rows: [], totalMatching: 0, activity: { active: 0 }, nextDeadline: null };
      }
      // A watcher can observe a partial sidecar before the caller finishes writing a dismissal.
      const retryExact = scope.id && this.background.status === "degraded";
      if (!published && (scope.backgroundHistory || retryExact) && this.background.refresh({ pollLegacy: false })) this.publish(true);
      const workspaceIssue = this.background.workspaceIssue(scope, published);
      if (workspaceIssue) return { instanceId: this.instanceId, runtimeEpoch: this.instanceId, scopeRevision: hash([scope, workspaceIssue]), seq: this.revision,
        observedRevisionVector: { inventory: this.inventory, coordinator: this.coordinator, healthConfig: this.healthRevision },
        status: "degraded", reason: workspaceIssue, rows: [], totalMatching: 0, activity: { active: 0 }, nextDeadline: null };
      const index = scope.backgroundHistory ? this.background.historyIndex(scope, published) : undefined;
      const { rows: tasks, nextDeadline, backgroundWaits } = this.background.query(scope, index, published);
      const status = this.background.status === "degraded" ? "degraded" : index ? this.background.historyStatus : this.background.status;
      const active = (index ? this.background.query({ ...scope, backgroundHistory: false, active: true }, undefined, published).rows : tasks).filter(task => task.durable ? task.active : task.status === "running").length;
      return { instanceId: this.instanceId, runtimeEpoch: this.instanceId, scopeRevision: hash([scope, tasks, status, index?.page, active, backgroundWaits]), seq: this.revision,
        observedRevisionVector: { inventory: this.inventory, coordinator: this.coordinator, healthConfig: this.healthRevision },
        status, reason: this.background.reason ?? (index ? this.background.historyReason : undefined),
        rows: tasks.map(meta => ({ meta, assignment: null, sourceRevision: hash(meta) })), totalMatching: index?.page.total ?? tasks.length,
        ...(index?.page.nextCursor ? { nextCursor: index.page.nextCursor } : {}),
        ...(index ? { backgroundIndex: index } : {}),
        ...(backgroundWaits ? { backgroundWaits } : {}),
        activity: { active }, nextDeadline };
    });
    const clauses: string[] = [], args: any[] = [];
    if (scope.id) { clauses.push("id = ?"); args.push(scope.id); }
    if (scope.sessionId) { clauses.push("origin_session = ? AND origin_cwd = ?"); args.push(scope.sessionId, scope.cwd); }
    else if (scope.cwd) { const cwd = resolve(scope.cwd); clauses.push("(cwd = ? OR substr(cwd, 1, ?) = ?)"); args.push(cwd, (cwd.endsWith(sep) ? cwd : cwd + sep).length, cwd.endsWith(sep) ? cwd : cwd + sep); }
    // Activity describes the scope, independently of history filters and pagination.
    const active = Number(this.db.prepare(`SELECT count(*) AS n FROM rows WHERE ${[...clauses, "active = 1"].join(" AND ")}`).get(...args).n);
    if (scope.pendingRecipient !== undefined) {
      if (!scope.sessionId || !scope.cwd) throw new Error("Pending recipient query requires an exact conversation");
      clauses.push("recipient_pending = ?"); args.push(scope.pendingRecipient ? 1 : 0);
    }
    if (scope.active !== undefined) { clauses.push("active = ?"); args.push(scope.active ? 1 : 0); }
    if (scope.endedAfter !== undefined) { clauses.push("(ended IS NULL OR ended >= ?)"); args.push(scope.endedAfter); }
    if (scope.statuses?.length) { clauses.push(`state IN (${scope.statuses.map(() => "?").join(",")})`); args.push(...scope.statuses); }
    const key = this.scopeKey(scope);
    const entry = this.scopeEntry(scope);
    const totalMatching = Number(this.db.prepare(`SELECT count(*) AS n FROM rows ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""}`).get(...args).n);
    if (scope.cursor) {
      let cursor;
      try { cursor = JSON.parse(Buffer.from(scope.cursor, "base64url").toString()); } catch { throw new Error("Invalid runtime cursor"); }
      if (!Array.isArray(cursor) || cursor[0] !== key || cursor[1] !== this.instanceId || cursor[2] !== `${entry.token}:${entry.revision}`) throw new Error("resync_required: cursor snapshot changed");
      clauses.push("(started < ? OR (started = ? AND id < ?))"); args.push(cursor[3], cursor[3], cursor[4]);
    }
    const limit = Math.max(1, Math.min(200, Number.isSafeInteger(scope.limit) ? scope.limit! : 50));
    const records = this.db.prepare(`SELECT payload, started, id FROM rows ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""} ORDER BY started DESC, id DESC LIMIT ?`).all(...args, limit + 1);
    const page = records.slice(0, limit), last = page.at(-1);
    const now = Date.now();
    const rows = page.map((record: any) => {
      const row = JSON.parse(record.payload);
      if (this.unsupportedAssignmentRevision) row.assignment = { ...row.assignment, verified: false, reason: this.reason };
      if (row.health) row.health.nextDeadline = nextHealthDeadline(row.health, row.meta, now);
      return row;
    });
    const deadlines = rows.map((row: any) => row.health?.nextDeadline).filter((deadline: any) => typeof deadline === "number");
    const snapshot: WorkSnapshot = { instanceId: this.instanceId, runtimeEpoch: this.instanceId, scopeRevision: hash([key, entry.token, entry.revision, this.detailRevision(scope)]), seq: this.revision,
      observedRevisionVector: { inventory: this.inventory, coordinator: this.coordinator, healthConfig: this.healthRevision }, ...this.scopeStatus(scope),
      totalMatching,
      rows: page.map((record: any, index: number) => ({ ...rows[index], cursor: Buffer.from(JSON.stringify([key, this.instanceId, `${entry.token}:${entry.revision}`, record.started, record.id])).toString("base64url") })),
      ...(records.length > limit ? { nextCursor: Buffer.from(JSON.stringify([key, this.instanceId, `${entry.token}:${entry.revision}`, last.started, last.id])).toString("base64url") } : {}),
      activity: { active }, nextDeadline: deadlines.length ? Math.min(...deadlines) : null };
    if (scope.detail && scope.id && snapshot.rows.length) {
      const detail = this.indexedDetail(scope.id);
      if (detail === null) {
        return { ...snapshot, status: "degraded", reason: "state-degraded: detail exceeds the bounded snapshot allowance" };
      }
      if (detail === undefined) {
        // The shared log watcher advances this run's revision. Exact-ID reads
        // already retry an empty rebuilding snapshot and subscriptions stay attached.
        return { ...snapshot, rows: [], status: "rebuilding", reason: "The task log changed. Waiting for its transcript to be indexed." };
      }
      snapshot.rows[0]!.detail = detail;
    }
    return snapshot;
  }

  async close() {
    this.closed = true; if (this.timer) clearInterval(this.timer);
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.pendingMetadata.clear();
    if (this.conflictRetry) clearTimeout(this.conflictRetry);
    for (const watcher of this.watchers.values()) this.retireWatch(watcher);
    this.closeRunWatches();
    for (const { watcher } of this.rootParents.values()) this.retireWatch(watcher);
    this.rootParents.clear();
    this.watchers.clear(); this.rootWatchIdentities.clear();
    await this.discovery; await this.pending; await this.repairWrite;
    this.listeners.clear(); this.subagentListeners.clear(); this.detailListeners.clear();
    await this.background.close(); this.reader?.close(); this.checkpoints.close(); this.db.close();
    await this.repair?.return(undefined);
  }
}
