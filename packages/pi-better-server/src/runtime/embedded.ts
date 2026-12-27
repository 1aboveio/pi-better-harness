import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { threadId } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { createBackgroundTools } from "./background-tools.ts";
import { RuntimeCancellation } from "./cancellation.ts";
import { backgroundObservationSource } from "./shared-background-observation.ts";
import { createLocalWorkClient } from "./local-client.ts";
import { acquireMutationStore, mutationStoreMetrics } from "./mutation-store.ts";
import { WorkQueryExecutor } from "./query-executor.ts";
import { workScope } from "./queries.ts";
import type { RuntimeResultSupervision } from "./result-supervision.ts";
import { runtimeTemporaryNames } from "./root.ts";
import { isPrivateRuntimePath } from "./windows-native.ts";
import { ensureWindowsDirectory } from "./windows-directory.ts";
import { executionOwnerStatus, openSharedBackground, peerScanningResults, recoverSharedBackgroundReservations, sharedResultSupervisionPage, type ExecutionOwner, type SharedBackground, type SharedBackgroundStage } from "./shared-background.ts";
import { CatalogAdmission } from "./catalog-admission.ts";
import { SUPERVISOR_RECIPIENT_COMMAND, SupervisorRecipientRuntime, type CurrentSupervisorReview, type SupervisorWake } from "./supervisor-recipient.ts";
import { supervisorEventRuntime } from "./supervisor-events.ts";
import { createSupervisorRecovery } from "./supervisor-recovery.ts";
import { SERVER_VERSION } from "../version.ts";
import { prepareSharedSubagentLaunch } from "./subagent-launch.ts";
import { resolveSharedSdkMain } from "./domain/subagents/shared-sdk-main.ts";
import { readSupervisorSettings, SupervisorAdmission } from "./supervisor-admission.ts";
import { acceptSupervisorConsoleGrant } from "./supervisor-console-admission.ts";
import { supervisorReviewControl } from "./supervisor-review-control.ts";
import { supervisorFeatureEnabled } from "./supervisor-feature.mjs";
import { ENTITY_BUDGET } from "./work-budget.ts";
import { BACKGROUND_LIST_PROJECTION_CAPABILITY, sharedBackgroundRead } from "./shared-background-read.ts";
import { prepareDarwinSourceWatch } from "./source-watch.ts";
import { embeddedObservationCoverage, sharedObservationRuntime, type ObservationCoverageProvider } from "./shared-observation.ts";

const capabilities = ["runtime-state-v1", "runtime-subscriptions-v1", "runtime-background-state-v1",
  "runtime-background-execution-v1", "runtime-background-admission-v2", "runtime-cancellation-v1", "runtime-result-supervision-v1"];
const reads = new Set(["runtime_get_snapshot", "runtime_subscribe", "runtime_unsubscribe", "runtime_get_metrics"]);
const cancellationCommands = new Set(["runtime_cancellation_status", "runtime_cancel_task", "runtime_query_cancellation"]);
type Phase = "staged" | "serving" | "retained";
type ResultPort = { instanceId: string; retain(): void; readyToReplace(): boolean; deliveryOwner: ExecutionOwner | undefined };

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
export async function startSharedEmbeddedBackground(agentDirectory: string, options: SharedEmbeddedOptions = {}) {
  return openSharedEmbedded(agentDirectory, options, false);
}

type SharedEmbeddedOptions = {
  log?: (message: string) => void;
  onStage?: (stage: SharedBackgroundStage) => void;
  currentSupervisorReview?: CurrentSupervisorReview;
  generationLease?: number;
  /** Only set by installed startup after verifying and retaining the selected generation. */
  installedObservationBuildId?: string;
  /** Build identity for callers supplying their own private writer coverage. */
  observationBuildId?: string;
  /** Private writer-admission proof, covering both existing and newly admitted writers of the source. */
  observationCoverage?: ObservationCoverageProvider;
  sharedSubagents?: boolean;
  ordinarySubagents?: boolean;
};

/** Load a verified generation with no admissions, delivery, or recovery. */
export function stageSharedEmbeddedBackground(agentDirectory: string, options: SharedEmbeddedOptions = {}) {
  return openSharedEmbedded(agentDirectory, options, true);
}

async function openSharedEmbedded(agentDirectory: string, options: SharedEmbeddedOptions, staged: boolean) {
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
    if (options.generationLease === undefined) {
      // Published releases are immutable and never subject to foreground reclamation.
      const { ownPackageDir, readStagedRuntime } = await import("../startup/artifact.ts");
      readStagedRuntime(join(ownPackageDir, "runtime.json"));
    } else {
      const leasePath = "./domain/subagents/runtime-generation-lease.mjs";
      const { assertRuntimeGenerationLease } = await import(leasePath);
      assertRuntimeGenerationLease(options.generationLease);
    }
  }
  const instance = randomUUID();
  const shared = openSharedBackground(agentDir, instance, options.onStage, options.log);
  const deadline = performance.now() + 1000;
  const startupBusy = (error: unknown) => (error as NodeJS.ErrnoException).code === "store-busy" || /database is locked/.test(String(error));
  for (;;) {
    shared.verify();
    let lease: ReturnType<typeof acquireMutationStore>;
    try { lease = acquireMutationStore(shared.root, true, !staged && options.installedObservationBuildId ? true : undefined); }
    catch (error) {
      if (!startupBusy(error) || performance.now() >= deadline) throw error;
      await delay(20);
      continue;
    }
    try { shared.activate(); }
    catch (error) { lease.release(); throw error; }
    let subagents: ReturnType<typeof prepareSharedSubagentLaunch> | undefined;
    try {
      if (sharedSubagentSdkMain)
        subagents = prepareSharedSubagentLaunch(shared, lease.store, options.generationLease, sharedSubagentSdkMain, options.ordinarySubagents === true);
    } catch (error) {
      if (startupBusy(error)) {
        lease.release();
        if (performance.now() >= deadline) throw error;
        await delay(20);
        continue;
      }
      if (!options.ordinarySubagents) { lease.release(); throw error; }
      sharedSubagentRefusal = String(error);
    }
    prepareDarwinSourceWatch();
    const buildId = options.installedObservationBuildId ?? options.observationBuildId;
    const admission = embeddedObservationCoverage(lease.store, instance, buildId, subagents !== undefined);
    const coverage = admission.required || options.installedObservationBuildId ? admission.coverage : options.observationCoverage;
    return startEmbedded(shared.root, instance, options.log ?? (() => {}), shared, lease, options.currentSupervisorReview, options.generationLease,
      subagents, options.ordinarySubagents, sharedSubagentRefusal, staged, buildId, coverage, admission.required);
  }
}

function startEmbedded(root: string, instance: string, log: (message: string) => void, shared?: SharedBackground,
  lease = acquireMutationStore(root), currentSupervisorReview?: CurrentSupervisorReview, generationLease?: number,
  subagents?: ReturnType<typeof prepareSharedSubagentLaunch>, ordinarySubagents = false, sharedSubagentRefusal?: string,
  staged = false, observationBuildId?: string, observationCoverage?: ObservationCoverageProvider, observationRequired = false) {
  const ports: Map<string, ResultPort> = (globalThis as any)[Symbol.for("pi-better-server:result-supervision-ports-v1")] ??= new Map();
  if (!staged && ports.has(root)) {
    if (subagents) void subagents.close().finally(lease.release);
    else lease.release();
    throw new Error("An Embedded host already owns this namespace in this Pi process");
  }
  let phase: Phase = staged ? "staged" : "serving";
  let paused = false;
  let deliveryOwner = shared?.owner;
  let detachRecipient: (() => void) | undefined;
  let work: WorkQueryExecutor | undefined;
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
        publishRevisionLiveness: shared ? false : undefined,
        // Shared Subagent reads use the native branch grant path, never this executor.
        modelOptions: shared && { coordinatorPath: shared.database, processLocalIndexes: true, backgroundOnly: true, supervisorDirectory: shared.supervisorDirectory,
          baseDir: join(root, "subagents"), durableDir: join(root, "durable") } });
      readFailure = undefined;
      return work;
    } catch (error) {
      readFailure = { error, retryAt: Date.now() + 1000 };
      throw error;
    }
  };
  const requests = new Set<Promise<unknown>>();
  const callbackCursors = new Map<string, { after?: string }>();
  const admitting = () => phase === "serving" && !paused && !stopping;
  let retirable: (() => void) | undefined;
  let catalogAdmission: CatalogAdmission | undefined, recipient: SupervisorRecipientRuntime | undefined;
  let supervisorEvents: ReturnType<typeof supervisorEventRuntime> | undefined;
  const supervisorScopes = new Map<object, { workspace: string; sessionId: string }>();
  const investigations = new Set<Promise<unknown>>();
  let supervisor: Promise<{
    work: ReturnType<typeof import("./supervisor-work.ts").supervisorWorkRuntime>;
    investigate: ReturnType<typeof import("./supervisor-investigation.ts").supervisorInvestigationRuntime>;
  }> | undefined;
  const supervisorEnabled = supervisorFeatureEnabled();
  const supervisorAvailable = supervisorEnabled && !!subagents;
  function openSupervisor() {
    const launch = subagents?.supervision;
    if (!supervisorEnabled || !shared || !launch || !recipient || stopping) throw new Error("Embedded Supervisor is unavailable");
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
  const openSupervision = () => {
    if (stopping) return Promise.reject(new Error("Embedded runtime is stopping"));
    if (supervision) return Promise.resolve(supervision);
    if (supervisionFailure && Date.now() < supervisionFailure.retryAt) return Promise.reject(supervisionFailure.error);
    return openingSupervision ??= import("./result-supervision.ts").then(({ RuntimeResultSupervision }) => {
      if (stopping) throw new Error("Embedded runtime is stopping");
      shared?.verify();
      supervision = new RuntimeResultSupervision(root, instance, undefined, shared, discoverSharedBackground);
      supervisionFailure = undefined;
      return supervision;
    }).catch(error => {
      supervisionFailure = { error, retryAt: Date.now() + 1000 };
      throw error;
    }).finally(() => { openingSupervision = undefined; });
  };
  const observation = shared && sharedObservationRuntime(shared, lease.store, lease.budget, observationBuildId, log,
    () => phase === "serving" && !stopping);
  const resultPort = { instanceId: instance, get deliveryOwner() { return deliveryOwner; },
    readyToReplace: () => paused && !stopping && requests.size === 0, retain() {
    phase = "retained";
    // The phase fences commits immediately. Release SQLite authority after routing switches.
    if (observation) queueMicrotask(observation.close);
    try { detachRecipient?.(); } catch (error) {
      try { log(`Embedded recipient cleanup failed: ${String(error)}`); } catch { /* Logging cannot change the fence. */ }
    }
    detachRecipient = undefined;
  }, async status(exactOperationId?: string) {
    if (stopping) throw new Error("Embedded runtime is stopping");
    shared?.verify();
    const current = supervision;
    const opened = current ?? await openSupervision();
    if (current || exactOperationId) opened.reconcile(exactOperationId);
    return { hostId: opened.hostId, epoch: opened.epoch, reason: opened.reason };
  } };
  let recoveryTimer: NodeJS.Timeout | undefined;
  let resultRecoveryCursor: number | string = 0;
  const backgroundRequests = shared && lease.store.backgroundRequests();
  function discoverSharedBackground() {
    return phase === "serving" && !stopping && !observationRequired && (!observationCoverage || !observation?.participates("background"));
  }
  const recover = () => {
    if (!shared || stopping || phase === "staged") return;
    const batch = observation?.run();
    try {
      const discover = discoverSharedBackground();
      if (supervision || openingSupervision || openedBackground || recoveryFailure) {
        shared.verify();
        if (phase === "serving" || supervision || openingSupervision) recoverBackground(shared, discover);
      } else if (discover && (resultRecoveryCursor || backgroundRequests.hasSharedRecoveryWork())) {
        recoverIdleBackground(shared);
      }
      if (phase === "retained" && retirable && canRetire()) {
        retirable();
        return;
      }
      if (phase === "serving") {
        try { if (subagents && !observationRequired && !observation?.participates("subagents")) subagents.inspectShared(); }
        finally { subagents?.pollRecipient(); }
      }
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
    const schedule = () => {
      if (stopping) return;
      // Sources set their next due times inside the batch. A timer armed
      // before then can renew the lease a millisecond before work is due.
      recoveryTimer = setTimeout(recover, 1000).unref();
    };
    if (batch) void batch.then(schedule, schedule);
    else schedule();
  };
  function recoverIdleBackground(namespace: SharedBackground) {
    // Mirror the legacy result-discovery hint. The page still checks it before
    // scanning, and pending reservations have their own recovery path.
    if (peerScanningResults(namespace, lease.store)) {
      resultRecoveryCursor = 0;
      if (backgroundRequests.hasPending()) {
        namespace.verify();
        recoverSharedBackgroundReservations(backgroundRequests, ENTITY_BUDGET);
      }
      return;
    }
    namespace.verify();
    recoverBackground(namespace, true);
  }
  function recoverBackground(namespace: SharedBackground, discover: boolean) {
    if (supervision?.idle) {
      void supervision.close();
      supervision = undefined;
    }
    if (!supervision && !openingSupervision) {
      if (discover) {
        const page = sharedResultSupervisionPage(namespace, lease.store, backgroundRequests, resultRecoveryCursor);
        resultRecoveryCursor = page.next;
        if (page.eligible.length) void openSupervision().catch(() => {});
      }
      if (!openingSupervision && openedBackground?.idleForSharedRelease && (!work || work.idleForRelease)
          && Date.now() - backgroundUsedAt >= 5000) {
        const idle = openedBackground;
        openedBackground = background = undefined;
        retiringBackground = idle.close().catch(error => {
          backgroundFailure = String(error);
          backgroundRetryAt = Infinity;
        }).finally(() => { retiringBackground = undefined; });
      }
    }
    if (discover) recoverSharedBackgroundReservations(backgroundRequests, ENTITY_BUDGET);
  }
  if (!staged) ports.set(root, resultPort);
  if (subagents && observationBuildId && observationCoverage) {
    observation?.register(subagents.inspectionSource(() => observationCoverage("subagents", instance)));
  }
  const localCapabilities = shared ? capabilities.concat("runtime-shared-background-v1", BACKGROUND_LIST_PROJECTION_CAPABILITY) : capabilities;
  if (subagents) localCapabilities.push("runtime-shared-subagent-v1", "runtime-subagent-foreground-model-view-v1");
  if (subagents && ordinarySubagents) localCapabilities.push("runtime-shared-subagent-tools-v1");
  const clients = new Set<ReturnType<typeof createLocalWorkClient>>();
  const coordination = shared && lease.store.coordinationStatus();
  const connect = (onSupervisorWake?: (event: SupervisorWake) => void) => {
    if (stopping) throw new Error("Embedded runtime is stopping");
    if (clients.size >= 64) throw new Error("runtime-overloaded: too many read clients; retry later");
    const attachment = {};
    const client = createLocalWorkClient(openReads, root, {
      instanceId: instance,
      capabilities: shared && supervisorEnabled ? localCapabilities.concat("runtime-supervisor-review-recipient-v1") : localCapabilities,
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
    if (!work && type === "runtime_unsubscribe") return Promise.resolve({ unsubscribed: true });
    if (!work && type === "runtime_get_metrics") return Promise.resolve({ executor: { worker: "inactive" }, inboxDiagnosticsFresh: false });
    if (!work && (type === "runtime_get_snapshot" || type === "runtime_subscribe")) workScope(command.scope);
    if (reads.has(type)) return;
    if (phase === "staged") throw new Error("not_accepted: Embedded candidate is staged");
    const servingAtDispatch = phase === "serving";
    if (type === "runtime_background_tool" && requests.size >= 64) throw new Error("runtime-overloaded: Background request capacity");
    const request = Promise.resolve().then(async () => {
      if (stopping) throw new Error("Embedded runtime is stopping");
      if (subagents && type === "runtime_launch_subagent") {
        const release = lease.budget.enter("control");
        if (!release) throw new Error("runtime-overloaded: control source capacity");
        try { return await subagents.handle(command, admitting); } finally { release(); }
      }
      if (type === "runtime_background_tool") {
        const observe = async (scope: Record<string, unknown>) => (await openReads()).snapshot(scope);
        const sharedRead = shared && sharedBackgroundRead(shared, lease.store, command, scope => observe({ ...scope }),
          () => Boolean(stopping), () => servingAtDispatch && phase === "serving", deliveryOwner, callbackCursors);
        if (sharedRead) return sharedRead;
        if (retiringBackground) await retiringBackground;
        if (stopping) throw new Error("Embedded runtime is stopping");
        if (Date.now() < backgroundRetryAt) throw new Error(backgroundFailure);
        background ??= createBackgroundTools(root, instance, () => Boolean(stopping), observe,
          undefined, undefined, undefined, undefined, { openCancellationClient: () => connect(), shared, generationLease,
            admitting, discoverSharedBackground }).then(opened => {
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
      if (shared && (type === "runtime_bind_catalog_host" || type === SUPERVISOR_RECIPIENT_COMMAND || type === "console_supervisor_reviews")) {
        if (type !== "runtime_bind_catalog_host" && !supervisorEnabled) throw new Error("Supervisor is disabled.");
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
            const allowed = () => !stopping;
            const recovery = createSupervisorRecovery(root, {
              allowed,
              branch: async (owner, file) => (await import("./supervisor-delivery-verifier.ts")).readOwnerBranch(file, owner),
              current: (owner, branch, outcome) => recipient?.verifyScope(owner, branch, outcome),
            }, shared.agentDir);
            recipient = new SupervisorRecipientRuntime(root, catalogAdmission, () => reviews, currentSupervisorReview ?? (review =>
              supervisorEvents?.current(review)), recovery.attach, shared.agentDir, review => journal.get(review.owner, review.subject)?.trigger === "follow-up", true);
            supervisorEvents = supervisorEventRuntime(shared.agentDir, journal, recipient, id => reviews.getById(id), allowed, row => recovery.list(row, row));
          }
          if (payload) {
            if (["events", "event-history", "event-detail", "event-evidence", "event-review", "event-missed", "event-recovery", "event-effect", "pilot-metrics"].includes(String(payload.op)))
              return await supervisorEvents!.console(payload);
            return await supervisorReviewControl(reviews, { current: review => supervisorEvents!.current(review), event: () => undefined,
              queueObserved: (owner, deliveryId) => recipient!.queueObserved(owner, deliveryId) },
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
            if (settings?.scenarios.some(scenario => scenario === "stall-diagnosis" || scenario === "outcome-recovery") &&
                (settings.sessionIds?.has(scope.sessionId) ?? true)) {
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
    // A staged host can close a connection before an observer awaits its hello.
    void client.ready.catch(() => {});
    clients.add(client);
    return client;
  };
  const client = connect();
  if (shared && observation && observationBuildId && observationCoverage) {
    observation.register(backgroundObservationSource(shared, lease.store, backgroundRequests,
      () => observationCoverage("background", instance), delivery => {
        if (!supervisorEnabled) return;
        void openSupervision().then(service => service.intakeDeliveryWatch(delivery.operation, delivery.deliveryWatch, delivery.inspection))
          .catch(error => log(`Embedded Background delivery drift evidence unavailable: ${String(error)}`));
      }, log));
  }
  recover();
  function canRetire() {
    shared?.verify();
    return phase === "retained" && requests.size === 0 && clients.size === 1 && !supervision && !openingSupervision
      && !backgroundRequests.sharedExecutionOwners(ENTITY_BUDGET).some((owner: ExecutionOwner) => owner.instance === instance)
      && !subagents?.hasOwnedWork();
  }
  function attachRecipient(recipient: Parameters<NonNullable<typeof subagents>["attachRecipient"]>[0], stage: boolean) {
    if (!subagents || phase !== (stage ? "staged" : "serving") || stopping) throw new Error("Embedded recipient generation is fenced");
    const detach = detachRecipient = subagents.attachRecipient(recipient, () => phase === "serving" && !stopping, stage);
    return () => { detach(); if (detachRecipient === detach) detachRecipient = undefined; };
  }
  return { client, connect, root, instanceId: instance, pid: process.pid, threadId, sharedSubagentRefusal, supervisorAvailable,
    observation,
    attachSubagentRecipient: ordinarySubagents && subagents ? (recipient: Parameters<typeof attachRecipient>[0]) => attachRecipient(recipient, false) : undefined,
    handoff: shared && {
      version: 1 as const,
      get phase() { return phase; },
      busy: () => requests.size !== 0,
      async whenIdle() { while (requests.size && !stopping) await Promise.allSettled(requests); },
      pauseAdmissions() {
        if (phase !== "serving" || paused || stopping) throw new Error("Embedded serving admissions are unavailable");
        paused = true;
        return () => { paused = false; };
      },
      stageRecipient: (recipient: Parameters<typeof attachRecipient>[0]) => attachRecipient(recipient, true),
      onRetirable(retire: () => void) { retirable = retire; },
      activate(previousInstanceId: string) {
        if (phase !== "staged" || stopping) throw new Error("Embedded candidate is unavailable");
        shared.verify();
        lease.store.coordinationStatus();
        const previous = ports.get(root);
        if (!previous?.deliveryOwner || previous.instanceId !== previousInstanceId) throw new Error("Embedded serving owner changed");
        if (typeof previous.readyToReplace !== "function") throw new Error("Embedded serving owner requires restart");
        if (!previous.readyToReplace()) throw new Error("Embedded serving owner is busy");
        previous.retain();
        deliveryOwner = previous.deliveryOwner;
        phase = "serving";
        ports.set(root, resultPort);
        // Schedule recovery after the foreground publishes the new route.
        recoveryTimer = setTimeout(recover, 0).unref();
      },
      taskOwner(kind: "background" | "subagent", id: string) {
        shared.verify();
        lease.store.coordinationStatus();
        if (kind === "subagent") {
          const row = subagents?.lookup(id);
          return row && { instanceId: row.writer.instance, terminal: row.outcome !== null };
        }
        const operation = lease.store.listOperations({ taskId: id })[0];
        if (!operation) return;
        const owner = backgroundRequests.executionOwner(operation.operationId);
        if (!owner) throw new Error("outcome_unknown: Embedded Background execution owner is unavailable");
        return { instanceId: owner.instance, terminal: operation.phase !== "running" };
      },
    },
    serverVersion: SERVER_VERSION,
    serverIdentity: shared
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
        ...observation?.activity(),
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
    mutationMetrics: () => mutationStoreMetrics(root), stop(deferWatchCleanup?: (cleanup: () => void) => void) {
    return stopping ??= Promise.resolve().then(async () => {
      clearTimeout(recoveryTimer);
      observation?.close();
      for (const current of clients) current.close();
      await (await supervisor?.catch(() => undefined))?.work.stop();
      await Promise.allSettled(requests);
      await openingSupervision?.catch(() => undefined);
      try { await retiringBackground; await (await background?.catch(() => undefined))?.close(); }
      finally {
        try { try { await subagents?.close(); } finally { await cancellation?.close(); } }
        finally {
          try { await supervision?.close(); }
          finally { if (ports.get(root) === resultPort) ports.delete(root); try { await (retiringReads ?? work?.close(false, deferWatchCleanup)); } finally { lease.release(); } }
        }
      }
    });
  } };
}
