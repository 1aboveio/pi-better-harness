import { createBackgroundTools } from "./runtime/background-tools.ts";
import { createLocalWorkClient } from "./runtime/local-client.ts";
import { listenPrivateWindowsPipe } from "./runtime/windows-native.ts";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, realpathSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { connect, createServer, type Server, type Socket } from "node:net";
import { getAgentDir, type RpcCommand } from "@earendil-works/pi-coding-agent";
import { CompanionManager, type CompanionManagerOptions } from "./companion.ts";
import { readGitBranch } from "./git.ts";
import { ConnectionControl } from "./control.ts";
import { checkHello, SERVER_VERSION } from "./handshake.ts";
import { defaultServerDir, ensureServerDir, socketPathFor } from "./paths.ts";
import { MoveService } from "./move/service.ts";
import { CONTROL_COMMANDS, DAEMON_COMMANDS, encodeLine, failure, isHostedInputType, LineDecoder, MOVE_COMMANDS, type CancelRunCommand, type HostedInputCommand, type MoveCommand, type RetiredPresentationSnapshot, type ServerMessage } from "./protocol.ts";
import { SessionRegistry, type SessionRegistryOptions } from "./registry.ts";
import { NativeClientHost, NATIVE_HOST_COMMANDS } from "./remote-client/host.ts";
import { claimDaemonOwner, inspectDaemonOwner, ownerIdentityVerified, sameOwner, validateDaemonOwnerIdentity } from "./daemon-owner.ts";
import { readOwnBuild, readStagedRuntime } from "./startup/artifact.ts";
import { canonicalStateDir, commitActivationStop, compatibleUpgrade, hasActivationReservations, readActivationJournal } from "./startup/activation.ts";
import { admitDaemonStartup, checkStartupAdmission, startupIntentFromEnv } from "./startup/admission.ts";
import type { IdleSessionsLease, UpgradeRequest } from "./startup/managed-types.ts";
import { HostedSession, RetiredSnapshotError } from "./hosted-session.ts";
import { readLifecycleConfig, type LifecycleConfig } from "./lifecycle-config.ts";
import { runtimeRoot, verifyWindowsRuntimeState } from "./runtime/root.ts";
import { startTaskExpiry } from "./runtime/task-expiry.ts";
import { backgroundRetention } from "./runtime/background-retention.ts";
// @ts-expect-error Generated canonical supervisor directory.
import { defaultSupervisorDirectory } from "./runtime/domain/background/supervisor/supervisor.mjs";
import { RuntimeCancellation } from "./runtime/cancellation.ts";
import { RuntimeResultSupervision } from "./runtime/result-supervision.ts";
import { SharedCatalog } from "./runtime/catalog.ts";
import { acquireMutationStore, mutationStoreMetrics } from "./runtime/mutation-store.ts";
import { WorkQueryExecutor, type ReadRequestTrace } from "./runtime/query-executor.ts";
import { createSubagentLaunch } from "./runtime/subagent-launch.ts";
import { supervisorInvestigationRuntime } from "./runtime/supervisor-investigation.ts";
import { supervisorWorkRuntime } from "./runtime/supervisor-work.ts";
import { supervisorReviewControl } from "./runtime/supervisor-review-control.ts";
import { acceptSupervisorConsoleGrant } from "./runtime/supervisor-console-admission.ts";
import { createDeliveryProgressControl, createDeliveryReviewVerifier, readOwnerBranch } from "./runtime/supervisor-delivery-verifier.ts";
import { deliveryDriftEvent, deliveryDriftSessionFile } from "./runtime/delivery-drift-intake.ts";
import { SUPERVISOR_RECIPIENT_COMMAND, SupervisorRecipientRuntime, type CurrentSupervisorReview } from "./runtime/supervisor-recipient.ts";
import { supervisorEventRuntime } from "./runtime/supervisor-events.ts";
import { isEventScenario } from "./runtime/supervisor-scenarios.ts";
import { answerSupervisorDecision, pendingSupervisorDecisions } from "./runtime/supervisor-decisions.ts";
import { createSupervisorRecovery } from "./runtime/supervisor-recovery.ts";
import { supervisorFeatureEnabled } from "./runtime/supervisor-feature.mjs";

export interface DaemonOptions extends Partial<LifecycleConfig> {
  /** Defaults to `~/.pi/agent/server` (or `$PI_SERVER_DIR`). */
  serverDir?: string;
  sessionOptions?: SessionRegistryOptions["sessionOptions"];
  log?: (message: string) => void;
  /** Bounds for each session's replay ring and on-disk event log. */
  eventLog?: SessionRegistryOptions["eventLog"];
  /** Where `start_companion` runs the attach terminal; defaults to `$PI_SERVER_TMUX_SOCKET` or the user's own tmux server. */
  companion?: Pick<CompanionManagerOptions, "tmuxSocket" | "command" | "readyTimeoutMs">;
  /** Clock injection for deterministic lifetime tests. */
  now?: () => number;
  /** Brief protection between hello/readiness and creation of a session. */
  startupGraceMs?: number;
  /** CLI-owned process shutdown budget; never used to reclaim a different owner. */
  onDraining?: () => void;
  /** Only the CLI runs a guardian that can replace a cleanly stopped child. */
  guarded?: boolean;
  /** Trusted fault-injection seam; never exposed through the socket protocol. */
  cancellationFault?: (stage: import("./runtime/cancellation.ts").CancellationStage) => void;
  /** Private fixture hook; no protocol command, parameters or authority are passed. */
  rpcEvidence?: { bind(read: () => unknown): void; event(plane: string, slot: number, phase: string): void };
  /** Advertise the test protocol identity for a source fixture without a staged installation. */
  fixtureRuntimeBuild?: import("./startup/managed-types.ts").ServerBuild;
  /** Internal producer port. Browser requests only carry review and event references. */
  supervisorReviewSources?: Parameters<typeof supervisorReviewControl>[1];
}

export interface Daemon {
  readonly serverDir: string;
  readonly socketPath: string;
  readonly registry: SessionRegistry;
  readonly closed: Promise<void>;
  /** Run the same maintenance pass used by the background scheduler. */
  sweepIdle(): Promise<void>;
  /** Close the socket and release sessions. Sessions stay marked running so the next start resumes them. */
  stop(): Promise<void>;
}

/** True when something is already accepting connections on the socket. */
function socketIsLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

export async function startDaemon(options: DaemonOptions = {}): Promise<Daemon> {
  const requested = options.serverDir ?? defaultServerDir();
  const root = runtimeRoot(getAgentDir(), process.platform === "win32" ? requested : canonicalStateDir(requested));
  const { serverDir } = root;
  if (process.platform === "win32") verifyWindowsRuntimeState(root);
  const socketPath = socketPathFor(serverDir);
  const log = options.log ?? (() => undefined);
  ensureServerDir(serverDir);
  const config = readLifecycleConfig(serverDir, options);
  const now = options.now ?? Date.now;
  const startupGraceMs = options.startupGraceMs ?? 30_000;
  if (!Number.isSafeInteger(startupGraceMs) || startupGraceMs < 0) throw new Error("startupGraceMs must be a non-negative integer");
  // A directory rename can replace an empty lock directory. Preserve ambiguous state
  // before claiming; admission still rereads disk after the claim and socket probe.
  if (inspectDaemonOwner(serverDir).status === "ambiguous") throw new Error("Startup admission: ownership is ambiguous");
  const releaseOwner = claimDaemonOwner(serverDir);
  let cleanupStartup = async (): Promise<void> => undefined;
  try {
    if (process.platform !== "win32" && existsSync(socketPath)) {
      if (await socketIsLive(socketPath)) throw new Error(`A pi-better-server is already listening on ${socketPath}`);
      unlinkSync(socketPath); // left behind by a daemon that died without cleaning up
    }

    const build = readOwnBuild();
    const advertisedBuild = build ?? options.fixtureRuntimeBuild;
    const nodeVersion = build ? process.versions.node : options.fixtureRuntimeBuild?.nodeVersion ?? process.versions.node;
    const owner = inspectDaemonOwner(serverDir);
    const instanceId = owner.status === "live" ? owner.owner.token : undefined;
    const agentDir = root.agentDir;
    admitDaemonStartup({ canonicalServerDir: serverDir, agentDir, build, intent: startupIntentFromEnv(process.env) });
    const restartBuildId = options.guarded && instanceId ? build?.contentId ?? `unmanaged-${SERVER_VERSION}` : undefined;
    let launches: Awaited<ReturnType<typeof createSubagentLaunch>> | undefined;
    let launchInitialization: ReturnType<typeof createSubagentLaunch> | undefined;
    let backgroundInitialization: ReturnType<typeof createBackgroundTools> | undefined;
    let backgroundTools: Awaited<ReturnType<typeof createBackgroundTools>> | undefined;
    const initializeBackground = () => backgroundInitialization ??= (() => {
      options.rpcEvidence?.event('background', 0, 'init-pending');
      return createBackgroundTools(realpathSync(getAgentDir()), instanceId!, () => upgradeFenced, scope => work().snapshot(scope), config.runtimeIdleMs,
        options.rpcEvidence ? (slot, phase) => options.rpcEvidence!.event('adapter', slot, phase) : undefined, catalog.sources, undefined,
        { openObservationClient: () => createLocalWorkClient(work(), agentDir) })
        .then(host => { options.rpcEvidence?.event('background', 0, 'init-returned'); return backgroundTools = host; })
        .catch(error => { options.rpcEvidence?.event('background', 0, 'init-failed'); backgroundInitialization = undefined; throw error; });
    })();
    let cancellations: RuntimeCancellation | undefined;
    const controlStore = acquireMutationStore(realpathSync(getAgentDir()));
    let resultSupervision: RuntimeResultSupervision | undefined;
    const resultPortKey = Symbol.for("pi-better-server:result-supervision-ports-v1");
    const resultPorts: Map<string, any> = (globalThis as any)[resultPortKey] ??= new Map();
    const resultRoot = realpathSync(getAgentDir());
    const hasQueuedCleanup = () => controlStore.store.serverAssignmentCleanup(1).length > 0;
    const cleanupReason = () => resultSupervision?.busy || hasQueuedCleanup()
      ? { kind: "assignment-cleanup", id: resultSupervision?.hostId ?? "server:" + instanceId } : undefined;
    const cleanupBlocksShutdown = () => {
      const revision = controlStore.store.serverAssignmentCleanupRevision();
      if (!resultSupervision && hasQueuedCleanup()) {
        resultSupervision = new RuntimeResultSupervision(resultRoot, instanceId!, config.runtimeIdleMs);
      }
      return resultSupervision?.hasCleanupAtIdle(revision) || controlStore.store.serverAssignmentCleanupRevision() !== revision;
    };
    const resultPort = { status() {
      resultSupervision ??= new RuntimeResultSupervision(resultRoot, instanceId!, config.runtimeIdleMs);
      resultSupervision.reconcile();
      return { hostId: resultSupervision.hostId, epoch: resultSupervision.epoch, reason: resultSupervision.reason,
        obligations: resultSupervision.livenessReasons(), metrics: resultSupervision.metrics };
    } };
    let workModel: WorkQueryExecutor | undefined;
    let registry!: SessionRegistry;
    cleanupStartup = async () => {
      try { await registry?.shutdown(); }
      finally {
        try { await cancellations?.close(); }
        finally {
          await resultSupervision?.close();
          controlStore.release();
          if (resultPorts.get(resultRoot) === resultPort) resultPorts.delete(resultRoot);
          try { await (await launchInitialization?.catch(() => undefined))?.close();
          await (await backgroundInitialization?.catch(() => undefined))?.close(); }
          finally { await workModel?.close(); }
        }
      }
    };
    if (controlStore.store.resultSupervisions(true).length || hasQueuedCleanup()) {
      resultSupervision = new RuntimeResultSupervision(resultRoot, instanceId!, config.runtimeIdleMs);
    }
    resultPorts.set(resultRoot, resultPort);
    if (controlStore.store.pendingTaskCancellations().length) cancellations = new RuntimeCancellation(realpathSync(getAgentDir()), instanceId!, options.cancellationFault);
    const catalog = new SharedCatalog(realpathSync(getAgentDir()), instanceId!, () => workModel?.sharedReadHealth());
    const initializeLaunch = () => {
      if (!launchInitialization) {
        const pending = createSubagentLaunch(realpathSync(getAgentDir()), instanceId!, catalog, config.runtimeIdleMs);
        launchInitialization = pending;
        void pending.then(host => { launches = host; }, () => {
          // The factory releases partial resources before rejection. A later
          // request may retry after the underlying recovery fault is repaired.
          if (launchInitialization === pending) launchInitialization = undefined;
        });
      }
      return launchInitialization;
    };
    if (controlStore.store.hasSubagentManagement()) {
      void initializeLaunch().catch(error => log(`Subagent supervision unavailable: ${String(error)}`));
    }
    const work = () => {
      if (!workModel) {
        workModel = new WorkQueryExecutor(realpathSync(getAgentDir()), instanceId!, {
          logWatchdog: log,
          budgetBuffer: controlStore.budget.buffer,
          onTerminalLogsChanged: async ids => {
            if (!launchInitialization && !controlStore.store.hasSubagentManagement()) return;
            const host = await initializeLaunch();
            await host.foldTerminalFailures(ids);
          },
        });
      }
      return workModel;
    };
    let draining = false;
    registry = new SessionRegistry({ serverDir, sessionOptions: options.sessionOptions, eventLog: options.eventLog, log, sessionIdleMs: config.sessionIdleMs, now, canDispatchInput: () => !draining, workClient: () => createLocalWorkClient(work(), realpathSync(getAgentDir())) });
    await registry.resumeAll();
    const nativeHost = new NativeClientHost(registry);
    // Structural port permits independent integration with the shared maintenance owner.
    const sessionMaintenance = (registry as SessionRegistry & { maintenance?: {
      readonly busy: boolean;
      lifecycleReasons(): unknown[];
      enterSessionOperation(): () => void;
      withIdleSessions<T>(purpose: "upgrade", run: (live: HostedSession[], lease: IdleSessionsLease) => Promise<T>,
        backgroundHandoff?: () => ReadonlyMap<string, string>): Promise<T>;
    } }).maintenance;
    const safeUpgrade = !!(build && instanceId && sessionMaintenance
      && typeof sessionMaintenance.withIdleSessions === "function" && "publishRuntimeEvent" in HostedSession.prototype);
    let pendingUpgrade: UpgradeRequest | undefined;
    if(controlStore.store.backgroundRequests().hasPending()) void initializeBackground().catch(error => log(`Background request recovery unavailable: ${String(error)}`));
    const reconnectControllers = new Map<ConnectionControl, boolean>();
    const legacyControllerAttached = (live: HostedSession[]) => live.some(hosted => hosted.controllerIs(controller =>
      !(controller instanceof ConnectionControl) || reconnectControllers.get(controller) !== true));
    let upgradeFenced = false;
    const supervisor = supervisorFeatureEnabled() ? (() => {
      const deliveryReview = options.supervisorReviewSources?.current ?? createDeliveryReviewVerifier(resultRoot, {
        sessionFile: review => deliveryDriftSessionFile(resultRoot, review),
        liveSession: review => registry.get(review.owner.sessionId)?.session.sessionManager,
        allowed: review => !upgradeFenced && !registry.ownership.blockedReason(review.owner.sessionId),
      });
      const currentReview: CurrentSupervisorReview = review =>
        isEventScenario(review.scenario) ? events.current(review) : deliveryReview(review);
      const reviews = controlStore.store.supervisorReviews();
      const allowed = (id: string) => !upgradeFenced && !registry.ownership.blockedReason(id);
      const readSupervisorBranch = async (owner: { workspace: string; sessionId: string }, path: string) => {
        const live = registry.get(owner.sessionId)?.session.sessionManager;
        if (live) {
          if (live.getSessionId() === owner.sessionId && realpathSync(live.getCwd()) === owner.workspace) return live.getBranch();
          return;
        }
        return readOwnerBranch(path, owner);
      };
      const currentScope = (owner: { workspace: string; sessionId: string }, branch: string, outcome: string) => recipients.verifyScope(owner, branch, outcome);
      const recovery = createSupervisorRecovery(resultRoot, { allowed, branch: readSupervisorBranch, current: currentScope });
      const eventJournal = controlStore.store.supervisorEvents();
      const recipients: SupervisorRecipientRuntime = new SupervisorRecipientRuntime(resultRoot, catalog.admission, () => reviews, currentReview, recovery.attach,
        resultRoot, review => eventJournal.get(review.owner, review.subject)?.trigger === "follow-up");
      const progress = createDeliveryProgressControl(resultRoot, { allowed, branch: readSupervisorBranch, current: currentScope });
      const events = supervisorEventRuntime(resultRoot, eventJournal, recipients,
        id => reviews.getById(id), allowed, row => recovery.list(row, row));
      const investigationSources = { launch: initializeLaunch, branch: readSupervisorBranch, allowed, log };
      const work = supervisorWorkRuntime(resultRoot, controlStore.store.supervisorWork(), eventJournal, recipients, catalog.supervisor,
        { ...investigationSources, available: () => !upgradeFenced && !draining });
      const investigations = supervisorInvestigationRuntime(resultRoot, eventJournal, recipients, catalog.supervisor,
        investigationSources, work);
      const reviewControl = supervisorReviewControl(reviews, {
        current: currentReview, event: options.supervisorReviewSources?.event ?? (sessionId => deliveryDriftEvent(resultRoot, sessionId)),
        queueObserved: (owner, deliveryId) => recipients.queueObserved(owner, deliveryId),
      }, record => recipients.notify(record));
      return { eventJournal, events, recovery, progress, reviewControl, recipients, work, investigations };
    })() : undefined;
    const setUpgradeFence = (epoch: string | null) => {
      const lease = acquireMutationStore(realpathSync(getAgentDir()));
      try { lease.store.setUpgradeFence(epoch); } finally { lease.release(); }
      upgradeFenced = epoch !== null;
    };
    // Startup ownership has proved the preceding manager exited.
    setUpgradeFence(null);
    // A crash can land between accepting the decision and publishing its review.
    // Only the persisted intent can publish. Approval still requires live scope validation.
    await supervisor?.eventJournal.recoverInvestigationReviews((id: string, error: unknown) => log(`Supervisor review recovery failed for ${id}: ${String(error)}`));
    let upgradeCommitted = false;
    let restartOperationId: string | undefined;
    let upgradeBlockers: unknown[] = [];
    async function observeUpgradeBlockers(request: UpgradeRequest, transferable: Map<string, string>) {
      const verifyBackgroundRunners = request.runtime.build.backgroundResultRecovery === 1 && resultSupervision !== undefined;
      const reasons = await work().upgradeObligations(verifyBackgroundRunners);
      transferable.clear();
      if (!verifyBackgroundRunners) return reasons;
      // The reader locates unsettled work. The supervisor verifies its runner
      // and the durable authority the successor restores after this owner exits.
      for (const reason of reasons) {
        if ((reason.kind === "unsettled-operation" && reason.observer === "local-supervisor")
          && resultSupervision?.canHandoffRunner(reason.operationId, reason.id)) {
          transferable.set(reason.operationId, reason.id);
        }
      }
      return reasons.filter(reason => !(reason.id && transferable.get(reason.operationId) === reason.id
        && (reason.kind === "runner" || (reason.kind === "unsettled-operation" && reason.observer === "local-supervisor"))));
    }
    const companions = new CompanionManager({
      socketPath,
      ...options.companion,
      tmuxSocket: options.companion?.tmuxSocket ?? process.env.PI_SERVER_TMUX_SOCKET,
      isReady: (id) => registry.get(id)?.controllerIs((owner) => owner instanceof ConnectionControl && owner.companion) ?? false,
    });

    // A running attach companion holds the controller lease: the move ends it at the fence, after any wait for a turn, so one started during that wait is stopped too.
    const moves = new MoveService(registry, serverDir, (sessionId) => companions.stop(sessionId));

    const sockets = new Set<Socket>();
    const dispatches = new Set<Promise<void>>();
    let inFlight = 0;
    let requestCounter = 0, connectionCounter = 0;
    const requests = new Map<number, { kind: string; id: number; connection: number; operation?: { kind: string; id: string }; lastProgressAt: number; nextDeadline: null; executionDeadline: null; recovery: string }>();
    const subscriptionTraces: ReadRequestTrace[] = [];
    const snapshotTraces: ReadRequestTrace[] = [];
    const traceEvidence = (history: ReadRequestTrace[]) => history.map(({ workerStart, ...trace }) => ({
      ...trace, workerStartedAt: workerStart?.at,
    }));
    options.rpcEvidence?.bind(() => ({ lanes: controlStore.budget.metrics().lanes,
      read: workModel?.metrics().executor, observation: workModel?.observation().status }));
    let idleStopping = false;
    let idleEvidence: unknown;
    const runtimeClients = new Map<Socket, string>();
    let guardianBinding: { socket: Socket; identity: import("./daemon-owner.ts").DaemonOwnerIdentity } | undefined;
    let observationUnavailable = false;
    let runtimeZeroSince: number | undefined = now();
    let hostedUsed = registry.activeCount > 0;
    let zeroSince: number | undefined = registry.activeCount === 0 ? now() : undefined;
    let startupUntil = 0;
    let launchRefreshActive = false;
    let launchRefreshPending = false;
    const refreshLaunchSnapshot = () => {
      if (draining) return;
      launchRefreshPending = true;
      if (launchRefreshActive) return;
      launchRefreshActive = true;
      void (async () => {
        try {
          while (launchRefreshPending && !draining) {
            // A receipt during this read may describe a later mutation.
            launchRefreshPending = false;
            try {
              await work().livenessReasons();
            } catch (error) {
              log(`Launch snapshot refresh unavailable: ${String(error)}`);
            }
          }
        } finally {
          launchRefreshActive = false;
        }
      })();
    };
    const server: Server = createServer((socket) => {
      const connection = ++connectionCounter;
      sockets.add(socket);
      const send = (message: ServerMessage, written?: (error?: Error | null) => void): void => {
        if (!socket.destroyed) socket.write(encodeLine(message), written);
      };
      const control = new ConnectionControl(send);
      let greeted = false;
      let greetedForAgentDirectory = false;
      const catalogCommand = catalog.connection();
      let catalogSubscription: { close(): void } | undefined;
      let workQueries: ReturnType<WorkQueryExecutor["connect"]> | undefined;
      let runtimeInFlight = 0;

      const dispatch = async (line: string): Promise<void> => {
        let command: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
          command = parsed as Record<string, unknown>;
        } catch {
          send(failure(undefined, "parse", "Invalid JSON line"));
          return;
        }
        const id = typeof command.id === "string" ? command.id : undefined;
        const type = typeof command.type === "string" ? command.type : "";
        let trace: ReadRequestTrace | undefined;
        if (greeted && id) {
          const history = type === "runtime_get_snapshot" && /^snap-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
            ? snapshotTraces : type === "runtime_subscribe" && /^sub-[a-f0-9-]{36}$/.test(id) ? subscriptionTraces : undefined;
          if (history) {
            trace = { id, serverReceivedAt: Date.now() };
            history.push(trace);
            if (history.length > 32) history.shift();
          }
        }
        const markReplySent = trace && ((error?: Error | null) => { if (!error) trace.replySentAt = Date.now(); });
        const markSnapshotErrorSent = type === "runtime_get_snapshot" ? markReplySent : undefined;
        const reply = (message: Record<string, unknown>): void => send({ ...(id !== undefined ? { id } : {}), type: "response", command: type, success: true, ...message } as ServerMessage);
        let releaseSessionOperation: (() => void) | undefined;
        let addressedHostedSessionId: string | undefined;
        let observingHostedSession = false;
        if (draining) {
          send(failure(id, type || "unknown", "Daemon is shutting down; reconnect to start it again"), markSnapshotErrorSent);
          return;
        }
        if (upgradeFenced && type === "runtime_launch_subagent") {
          send(failure(id, type, "runtime-draining: new execution is deferred while a fixed-build upgrade is pending"));
          return;
        }
        inFlight++;
        const request = ++requestCounter;
        const evidencePlane = type === 'runtime_background_tool' ? 'background'
          : ['runtime_cancel_task', 'runtime_query_cancellation', 'runtime_cancellation_status'].includes(type) ? 'cancel'
          : ['runtime_get_snapshot', 'runtime_subscribe', 'runtime_get_metrics'].includes(type) ? 'read' : undefined;
        if (evidencePlane) options.rpcEvidence?.event(evidencePlane, request, 'request-pending');
        requests.set(request, { kind: 'transport-request', id: request, connection, lastProgressAt: now(),
          nextDeadline: null, executionDeadline: null,
          recovery: 'dispatch-drains-to-settlement-read-waiters-use-existing-caller-cancellation-accepted-effects-use-durable-owner' });
        const accepted = (kind: string) => (operationId: string) => {
          const record = requests.get(request);
          if (record) { record.operation = { kind, id: operationId }; record.lastProgressAt = now(); }
        };
        let evidenceFailed = false;
        try {
          if (!type) {
            send(failure(id, "unknown", "Missing command type"));
            return;
          }
          if (type === "hello") {
            const verdict = checkHello(command, { build: advertisedBuild, nodeVersion, instanceId, safeUpgrade, restartBuildId, runtimeLifecycle: true, agentDir, durableHostedInputs: true });
            if (verdict.ok) {
              reconnectControllers.set(control, Array.isArray(command.capabilities) && command.capabilities.includes("runtime-reconnect-v1"));
              if (!greeted && command.runtimeRoot === undefined) startupUntil = Math.max(startupUntil, now() + startupGraceMs);
              greeted = true;
              greetedForAgentDirectory = command.runtimeRoot === verdict.data.agentDir;
              return reply({ data: verdict.data });
            }
            send(failure(id, type, verdict.error));
            socket.end(); // an incompatible client gets the reason, then the door
            return;
          }
          if (type === "console_supervisor_reviews") {
            if (!supervisor) throw new Error("Supervisor is disabled.");
            const { events, recovery, progress, reviewControl } = supervisor;
            if (!greetedForAgentDirectory || !instanceId) throw new Error("Supervisor review requires the current agent directory.");
            if (runtimeInFlight >= 32 || socket.writableLength > 4 * 1024 * 1024) throw new Error("runtime-overloaded");
            const releaseControl = controlStore.budget.enter("control");
            if (!releaseControl) throw new Error("runtime-overloaded: control source capacity");
            runtimeInFlight++;
            try {
              const request = acceptSupervisorConsoleGrant(resultRoot, instanceId, command.authority, command.payload);
              if (["events", "event-history", "event-detail", "event-evidence", "event-recovery", "event-review", "event-missed", "event-effect", "pilot-metrics"].includes(String(request.op))) {
                return reply({ data: await events.console(request) });
              }
              if (["recovery-list", "recovery-remind", "progress-open", "progress-record"].includes(String(request.op))) {
                if (typeof request.workspace !== "string" || !request.workspace || request.workspace.length > 4096 ||
                    typeof request.sessionId !== "string" || !request.sessionId || request.sessionId.length > 256) throw new Error("Select an owner in Events.");
                const owner = { workspace: request.workspace, sessionId: request.sessionId };
                if (request.op === "recovery-list") return reply({ data: await recovery.list(owner) });
                if (request.op === "recovery-remind") return reply({ data: await recovery.schedule(owner, request) });
                if (request.op === "progress-open") return reply({ data: await progress.open(owner) });
                return reply({ data: await progress.record(owner, request) });
              }
              if (request.op === "authorization-answer") {
                if (upgradeFenced) throw new Error("Supervisor decisions are unavailable during runtime upgrade.");
                return reply({ data: answerSupervisorDecision(resultRoot, request) });
              }
              if (request.op === "pending" || request.op === "pending-list" || request.op === "list") {
                const data = await reviewControl.handle(request) as { pendingCount: number };
                const listAuthorizations = request.op === "pending-list";
                const { count, authorizations } = pendingSupervisorDecisions(resultRoot, listAuthorizations);
                return reply({ data: { ...data, pendingCount: data.pendingCount + count, ...(listAuthorizations && { authorizations }) } });
              }
              return reply({ data: await reviewControl.handle(request) });
            }
            finally { releaseControl(); runtimeInFlight--; }
          }
          if (type === "runtime_get_status") {
            if (!greeted) throw new Error("runtime_get_status requires hello");
            // Status observes the last inventory; only idle shutdown requests a fresh liveness check.
            const observation = workModel?.observation();
            const cleanup = cleanupReason();
            return reply({ data: { agentDir: realpathSync(getAgentDir()), serverDir, instanceId, build: advertisedBuild, nodeVersion,
              capabilities: ["runtime-status-v1"], hostedSessions: registry.activeCount, lifecycle: config,
              subagentManagement: launches?.status() ?? null,
              backgroundManagement: backgroundTools?.metrics() ?? null,
              resultSupervision: resultSupervision ? { reason: resultSupervision.reason, metrics: resultSupervision.metrics } : null,
              workBudget: controlStore.budget.metrics(),
              guardianBinding: guardianBinding?.identity ?? null,
              workObservation: observation ? { status: observation.status, reason: observation.reason, observedAt: observation.observedAt } : null,
              livenessReasons: [...[...runtimeClients.values()].map(id => ({ kind: "connection", id })),
                ...requests.values(),
                ...registry.lifecycleReasons(),
                ...(cleanup ? [cleanup] : []),
                ...(resultSupervision?.livenessReasons() ?? []),
                ...(launches?.lifecycleReasons() ?? []),
                ...(backgroundTools?.lifecycleReasons() ?? []),
                ...(cancellations?.lifecycleReasons() ?? []),
                ...(sessionMaintenance?.lifecycleReasons() ?? []),
                ...(observation?.reasons ?? []).filter((reason: any) => !resultSupervision?.manages(reason.operationId))],
              livenessObservation: observation ?? { status: "unobserved", reasons: [], observedAt: null },
              readRequests: workModel?.requestReasons() ?? [],
              transportRequests: [...requests.values()].map(reason => ({ ...reason })),
              nextIdleDeadline: runtimeClients.size > 0 || registry.activeCount > 0 ? null
                : hostedUsed ? config.daemonIdleMs === 0 || zeroSince === undefined ? null : zeroSince + config.daemonIdleMs
                : runtimeZeroSince === undefined ? null : runtimeZeroSince + config.runtimeIdleMs } });
          }
          if (type === "runtime_result_supervision") {
            if (!greeted) throw new Error("not_accepted: supervision requires hello");
            if (Object.keys(command).some(key => !["id", "type"].includes(key))) throw new Error("not_accepted: unsupported supervision field");
            return reply({ data: resultPort.status() });
          }
          if (type === "runtime_cancel_task" || type === "runtime_query_cancellation" || type === "runtime_cancellation_status") {
            if (!greeted) throw new Error("not_accepted: cancellation requires hello");
            if (runtimeInFlight >= 32) throw new Error("not_accepted: too many in-flight runtime requests");
            if (socket.writableLength > 4 * 1024 * 1024) { socket.destroy(); return; }
            runtimeInFlight++;
            const releaseControl = controlStore.budget.enter("control");
            try {
              if (!releaseControl) throw new Error("runtime-overloaded: control source capacity");
              cancellations ??= new RuntimeCancellation(realpathSync(getAgentDir()), instanceId!, options.cancellationFault);
              return reply({ data: await cancellations.handle(command, accepted('cancellation'), releaseControl) });
            } finally { releaseControl?.(); runtimeInFlight--; }
          }
          if (type === "runtime_bind_catalog_host") {
            if (!greeted) throw new Error(`${type} requires hello`);
            catalog.admission.bind(command.authority, socket);
            return reply({ data: { bound: true } });
          }
          if (type === "runtime_background_tool") {
            if (!greeted) throw new Error("Background tools require hello");
            if (socket.writableLength > 4 * 1024 * 1024) { socket.destroy(); return; }
            if (runtimeInFlight >= 32) throw new Error("runtime-overloaded");
            runtimeInFlight++;
            try { return reply({data: await (await initializeBackground()).handle(command, accepted('background-request'))}); } finally { runtimeInFlight--; }
          }
          if (type === "runtime_background_retention") {
            if (!greetedForAgentDirectory) throw new Error("Background history retention requires the current agent directory");
            if (upgradeFenced && command.action !== "preview") throw new Error("Background history retention is unavailable during runtime upgrade");
            if (command.action === "opt-in" && (inFlight !== 1 || backgroundTools?.busy || launches?.busy || cancellations?.busy
                || resultSupervision?.busy || registry.activeCount || registry.hasPendingOperations)) {
              throw new Error("background-history-retention: protected-work prevents opt-in");
            }
            if (socket.writableLength > 4 * 1024 * 1024) { socket.destroy(); return; }
            const release = controlStore.budget.enter("repair");
            if (!release) throw new Error("runtime-overloaded: repair source capacity");
            try { return reply({ data: backgroundRetention(controlStore.store, defaultSupervisorDirectory(), command) }); }
            finally { release(); }
          }
          if (type === "runtime_launch_subagent") {
            if (!greeted) throw new Error("not_accepted: launch requires hello");
            if (runtimeInFlight >= 32) throw new Error("not_accepted: too many in-flight runtime requests");
            if (socket.writableLength > 4 * 1024 * 1024) { socket.destroy(); return; }
            runtimeInFlight++;
            try {
              launches = await initializeLaunch();
              const data = await launches.handle(command, accepted('managed-launch'));
              // The durable launch receipt must not fail because derived reads
              // are rebuilding or overloaded. Refresh independently.
              refreshLaunchSnapshot();
              return reply({ data });
            } finally { runtimeInFlight--; }
          }
          if (type === "runtime_subscribe_catalog") {
            if (!greeted) throw new Error(`${type} requires hello`);
            catalogSubscription?.close();
            const subscription = catalog.observe(() => catalogCommand({ type: "runtime_get_catalog", overlay: command.overlay }), snapshot => {
              if (socket.writableLength > 4 * 1024 * 1024) { socket.destroy(); return; }
              send({ type: "event", event: { type: "runtime_catalog_snapshot", snapshot } } as unknown as ServerMessage);
            });
            catalogSubscription = subscription;
            return reply({ data: subscription.snapshot });
          }
          if (type === SUPERVISOR_RECIPIENT_COMMAND) {
            if (!supervisor) throw new Error("Supervisor is disabled.");
            const { events, recipients, investigations } = supervisor;
            if (!greeted) throw new Error("Supervisor recipient requires hello.");
            if (runtimeInFlight >= 32 || socket.writableLength > 4 * 1024 * 1024) throw new Error("runtime-overloaded");
            if (command.action === "event-investigate" || command.action === "event-cancel-investigation") {
              runtimeInFlight++;
              try { return reply({ data: await investigations.handle(socket, command) }); }
              finally { runtimeInFlight--; }
            }
            const releaseControl = controlStore.budget.enter("control");
            if (!releaseControl) throw new Error("runtime-overloaded: control source capacity");
            runtimeInFlight++;
            try {
              if (typeof command.action === "string" && command.action.startsWith("event-")) return reply({ data: await events.owner(socket, command) });
              return reply({ data: await recipients.handle(socket, command, event => {
                if (socket.writableLength > 4 * 1024 * 1024) socket.destroy();
                else send({ type: "event", event } as unknown as ServerMessage);
              }) });
            } finally { runtimeInFlight--; releaseControl(); }
          }
          if (["runtime_register_catalog", "runtime_get_catalog", "runtime_get_catalog_scope", "runtime_edit_catalog", "runtime_supervisor_review"].includes(type)) {
            if (!greeted) throw new Error(`${type} requires hello`);
            if (type === "runtime_supervisor_review" && !supervisor) return reply({ data: { status: "disabled" } });
            return reply({ data: catalogCommand(command) });
          }
          if (type === "runtime_register_client") {
            if (!greeted) throw new Error("runtime_register_client requires hello");
            if (typeof command.clientId !== "string" || !command.clientId || command.clientId.length > 256) throw new Error("Invalid runtime client identity");
            runtimeClients.set(socket, command.clientId);
            runtimeZeroSince = undefined;
            return reply({ data: { clientId: command.clientId } });
          }
          if (type === "runtime_guardian_bind") {
            if (!greeted) throw new Error("runtime_guardian_bind requires hello");
            validateDaemonOwnerIdentity(command.server);
            validateDaemonOwnerIdentity(command.guardian);
            const current = inspectDaemonOwner(serverDir);
            const guardian = inspectDaemonOwner(serverDir, "guardian-owner");
            if (current.status !== "live" || guardian.status !== "live"
              || !ownerIdentityVerified(current.owner) || !ownerIdentityVerified(guardian.owner)
              || !sameOwner(current.owner, command.server) || !sameOwner(guardian.owner, command.guardian)
              || current.owner.token !== instanceId) throw new Error("runtime-unhealthy: exact guardian/server identity could not be verified");
            guardianBinding = { socket, identity: guardian.owner };
            return reply({ data: { server: current.owner, guardian: guardian.owner } });
          }
          if (type === "runtime_upgrade_status") {
            const journal = readActivationJournal(serverDir);
            return reply({ data: journal ? { ...journal, blockers: upgradeBlockers } : null });
          }
          if (type === "runtime_restart") {
            if (!greeted || !restartBuildId || !sessionMaintenance || owner.status !== "live" || command.instanceId !== instanceId) {
              throw new Error("The restart request does not match this daemon instance");
            }
            await sessionMaintenance.withIdleSessions("upgrade", async (live, lease) => {
              if (legacyControllerAttached(live)) throw new Error("Waiting for legacy controllers to detach");
              const current = inspectDaemonOwner(serverDir);
              const guardian = inspectDaemonOwner(serverDir, "guardian-owner");
              if (current.status !== "live" || !sameOwner(current.owner, owner.owner) || !ownerIdentityVerified(current.owner)
                || guardian.status !== "live" || !ownerIdentityVerified(guardian.owner)
                || (guardian.owner.pid !== process.ppid && !(guardianBinding && sameOwner(guardianBinding.identity, guardian.owner)))) {
                throw new Error("Could not verify the server and its guardian. Restart was refused.");
              }
              const activation = inspectDaemonOwner(serverDir, "activation-owner");
              if (pendingUpgrade || activation.status === "live" || activation.status === "ambiguous") {
                throw new Error("A server upgrade is in progress. Retry after it finishes.");
              }
              if (draining || inFlight !== 1 || launches?.busy || backgroundTools?.busy || cancellations?.busy
                || resultSupervision?.busy || cleanupBlocksShutdown()) {
                throw new Error("The server is finishing work. Retry when it is idle.");
              }
              checkStartupAdmission({ canonicalServerDir: serverDir, agentDir, build, intent: { kind: "ordinary" } });
              const operationId = randomUUID();
              lease.commitStop();
              restartOperationId = operationId;
              draining = true;
              setImmediate(() => { void daemon.stop().catch(error => log(`restart shutdown failed: ${String(error)}`)); });
              reply({ data: { operationId } });
              for (const hosted of live) hosted.publishRuntimeEvent({
                type: "runtime_upgrade", phase: "restarting", kind: "restart", operationId, buildId: restartBuildId,
              });
            });
            return;
          }
          if (["runtime_get_snapshot", "runtime_subscribe", "runtime_unsubscribe", "runtime_get_metrics"].includes(type)) {
            if (!greeted) throw new Error(`${type} requires hello`);
            if (id && id.length > 128) throw new Error("Runtime request ID exceeds 128 characters");
            if (runtimeInFlight >= 32) throw new Error("runtime-unhealthy: too many in-flight queries; resync and retry");
            if (socket.writableLength > 4 * 1024 * 1024) { socket.destroy(); return; }
            runtimeInFlight++;
            try {
              workQueries ??= work().connect(socket);
              const data = await workQueries.handle(command, trace);
              if (type === "runtime_get_metrics") {
                return reply({ data: { ...JSON.parse(data.json), subscriptionTraces: traceEvidence(subscriptionTraces),
                  snapshotTraces: traceEvidence(snapshotTraces), mutationSqlite: mutationStoreMetrics(getAgentDir()),
                  workBudget: controlStore.budget.metrics(), resultSupervision: resultSupervision?.metrics,
                  subagentLifecycle: launches?.status().lifecycle } });
              }
              if (socket.writableLength > 4 * 1024 * 1024) { socket.destroy(); return; }
              // Snapshot JSON is encoded in the worker; only the small envelope runs here.
              const envelope = JSON.stringify({ id, type: "response", command: type, success: true });
              if (!socket.destroyed) socket.write(envelope.slice(0, -1) + ',"data":' + data.json + "}\n", markReplySent);
              return;
            } finally {
              runtimeInFlight--;
            }
          }
          if (type === "runtime_upgrade") {
            if (!safeUpgrade || !build) throw new Error("This daemon cannot safely activate managed runtimes");
            if (typeof command.operationId !== "string" || typeof command.runtime !== "object" || !command.runtime) throw new Error("Invalid upgrade request");
            const runtime = readStagedRuntime((command.runtime as { manifestPath: string }).manifestPath);
            const journal = readActivationJournal(serverDir);
            if (command.serverDir !== serverDir || command.agentDir !== realpathSync(getAgentDir())
              || !journal || journal.operationId !== command.operationId || journal.desiredBuild.contentId !== runtime.build.contentId
              || journal.previousOwner?.token !== instanceId || journal.phase !== "prepared") throw new Error("Upgrade request does not match this daemon's activation journal");
            if (!compatibleUpgrade(build, runtime.build)) throw new Error("Unsafe SDK downgrade or incompatible protocol");
            if (pendingUpgrade && pendingUpgrade.operationId !== command.operationId) throw new Error("activation-conflict: another upgrade is pending");
            if (typeof command.installReservation === "string") {
              setUpgradeFence(instanceId!);
              try {
                commitActivationStop(journal, command.installReservation, () => { draining = true; upgradeCommitted = true; });
              } finally { if (!upgradeCommitted) setUpgradeFence(null); }
              setImmediate(() => { void daemon.stop().catch(error => log(`installed replacement shutdown failed: ${String(error)}`)); });
              for (const item of registry.list()) {
                const hosted = item.live && registry.get(item.sessionId);
                if (hosted) hosted.publishRuntimeEvent({ type: "runtime_upgrade", phase: "restarting", operationId: command.operationId, buildId: runtime.build.contentId });
              }
              return reply({ data: { status: "restarting", operationId: command.operationId } });
            }
            pendingUpgrade = { runtime, operationId: command.operationId, serverDir, agentDir: command.agentDir as string };
            setImmediate(() => { void daemon.sweepIdle().catch(error => log(`upgrade maintenance failed: ${String(error)}`)); });
            return reply({ data: { status: "deferred", operationId: command.operationId, reason: "Waiting for accepted runtime work and idle sessions" } });
          }
          if (NATIVE_HOST_COMMANDS.has(type)) return reply({ data: await nativeHost.handle(command) });
          if ((sessionMaintenance?.busy || nativeHost.busy) && !["list_sessions", "client_snapshot", "subscribe", "unsubscribe", "acquire_control", "release_control", "extension_ui_response"].includes(type)) {
            send(failure(id, type, "Remote extensions are being updated; retry after installation finishes"));
            return;
          }
          if (MOVE_COMMANDS.has(type) || (DAEMON_COMMANDS.has(type) && type !== "list_sessions")) releaseSessionOperation = sessionMaintenance ? sessionMaintenance.enterSessionOperation() : nativeHost.enterSessionOperation();
          if (MOVE_COMMANDS.has(type)) {
            if (type === "move_retire" && typeof command.sessionId === "string" && registry.entry(command.sessionId)?.executor === "pi-durable") {
              throw new Error("This hosted executor cannot be transferred in a Pi session bundle");
            }
            return reply(await moves.handle(command as MoveCommand));
          }
          if (DAEMON_COMMANDS.has(type)) {
            const sessionId = typeof command.sessionId === "string" ? command.sessionId : "";
            if (type === "list_sessions") return reply({ data: { sessions: registry.list() } });
            if (type === "create_session") {
              zeroSince = undefined;
              const summary = await registry.create(command as never);
              // A brand-new session has no history to catch up on: stream it live to its creator.
              const created = registry.get(summary.sessionId);
              if (created) control.subscribe(summary.sessionId, created, undefined);
              return reply({ sessionId: summary.sessionId, data: summary });
            }
            if (!sessionId) {
              send(failure(id, type, "sessionId is required"));
              return;
            }
            if (type === "open_session") {
              zeroSince = undefined;
              const summary = await registry.open(sessionId);
              return reply({ sessionId, data: summary });
            }
            if (type === "rename_session") {
              const summary = await registry.rename(sessionId, command.name as string);
              return reply({ sessionId, data: summary });
            }
            if (type === "start_companion") {
              if (registry.entry(sessionId)?.executor === "pi-durable") throw new Error("Attach companion requires a supported Pi Durable bridge");
              const summary = await registry.open(sessionId);
              const info = await companions.start(sessionId, summary.cwd);
              return reply({ sessionId, data: info });
            }
            if (type === "stop_companion") return reply({ sessionId, data: { stopped: await companions.stop(sessionId) } });
            if (type === "close_session") {
              const blocked = registry.ownership.blockedReason(sessionId);
              if (blocked) throw new Error(blocked);
              control.unsubscribe(sessionId);
              await companions.stop(sessionId);
              await registry.close(sessionId);
              return reply({ sessionId });
            }
            throw new Error(`Unknown daemon command: ${type}`);
          }
          const sessionId = typeof command.sessionId === "string" ? command.sessionId : "";
          if (!sessionId) {
            send(failure(id, type, "sessionId is required"));
            return;
          }
          if (type === "get_hosted_input_receipt") {
            return reply({ sessionId, data: registry.getHostedInputReceipt(sessionId, command.messageId) });
          }
          if (type === "unsubscribe") {
            control.unsubscribe(sessionId);
            return reply({ sessionId });
          }
          const blocked = registry.ownership.blockedReason(sessionId);
          if (blocked) {
            send(failure(id, type, blocked, sessionId));
            return;
          }
          const hosted = registry.get(sessionId);
          const presentationRefresh = type === "client_snapshot" && command.presentationRefresh === true && command.includeHostedInputs !== true;
          observingHostedSession = hosted !== undefined && !hosted.isDisposed &&
            ["client_snapshot", "subscribe", "acquire_control", "get_available_thinking_levels", "get_available_models"].includes(type);
          if (hosted && !hosted.isDisposed && CONTROL_COMMANDS.has(type)) {
            return control.handle(command, hosted);
          }
          if (!hosted) {
            const reason = registry.resumeError(sessionId);
            if (presentationRefresh && !reason && registry.entry(sessionId)) {
              return reply({ sessionId, data: { snapshotStatus: "retired", replacementReady: false } satisfies RetiredPresentationSnapshot });
            }
            send(failure(id, type, reason ? `Session ${sessionId} failed to resume: ${reason}` : `Session not open: ${sessionId}`, sessionId));
            return;
          }
          if (type === "console_frame" || type === "console_inventory") {
            if (!greeted) throw new Error("Console observation requires hello");
            const session = hosted.session;
            if (type === "console_inventory") {
              if (command.inventory === "mcp") return reply({sessionId,data:hosted.observedMcpServers()});
              if (command.inventory === "tools") {
                const active = new Set(session.getActiveToolNames());
                return reply({sessionId,data:session.getAllTools().map(tool => ({
                name:tool.name,description:tool.description,source:tool.sourceInfo?.source,scope:tool.sourceInfo?.scope,
                path:tool.sourceInfo?.path,status:active.has(tool.name) ? "Active" : "Registered",
                }))});
              }
              if (command.inventory === "skills") return reply({sessionId,data:session.resourceLoader.getSkills().skills.map(skill => ({
                name:skill.name,description:skill.description,path:skill.filePath,source:skill.sourceInfo.source,scope:skill.sourceInfo.scope,
              }))});
              throw new Error("Unknown session inventory.");
            }
            const manager = session.sessionManager;
            const detail = {sessionId,cwd:manager.getCwd(),branch:readGitBranch(manager.getCwd()),leaf:manager.getLeafId(),name:session.sessionName,questions:hosted.needsInput};
            const companion = await companions.frame(sessionId);
            if (companion) return reply({sessionId,data:{...detail,...companion}});
            return reply({sessionId,data:{...detail,...hosted.consoleProjection()}});
          }
          if (type === "client_reload") {
            if (!hosted.isController(control)) throw new Error("Acquire the session controller lease before reloading");
            await nativeHost.reload(sessionId);
            return reply({ sessionId });
          }
          if (type === "client_snapshot") {
            if (socket.destroyed) return;
            const ownership = registry.ownership.peek(sessionId);
            let data: Record<string, unknown> | undefined;
            try {
              data = await new Promise<Record<string, unknown>>((resolve, reject) => {
                const closed = () => reject(new Error('Read caller disconnected'));
                socket.once('close', closed);
                void hosted.clientSnapshot(command.includeHostedInputs === true).then(resolve, reject).finally(() => socket.off('close', closed));
              });
            } catch (error) {
              if (!(error instanceof RetiredSnapshotError)) throw error;
            }
            if (!registry.entry(sessionId) || registry.ownership.peek(sessionId) !== ownership) {
              throw new Error("Session snapshot access was revoked");
            }
            const current = registry.get(sessionId);
            if (!data || current !== hosted || hosted.isDisposed) {
              if (!presentationRefresh) throw new RetiredSnapshotError();
              return reply({ sessionId, data: { snapshotStatus: "retired", replacementReady: Boolean(current && !current.isDisposed) } satisfies RetiredPresentationSnapshot });
            }
            return reply({ sessionId, data });
          }
          const { sessionId: _addressed, ...rpc } = command;
          if (isHostedInputType(type) || type === "cancel_run") addressedHostedSessionId = sessionId;
          const response = await hosted.handle(rpc as RpcCommand | CancelRunCommand | HostedInputCommand);
          send({ ...response, sessionId } as ServerMessage);
        } catch (error) {
          evidenceFailed = true;
          send(failure(id, type || "unknown", error instanceof Error ? error.message : String(error)), markSnapshotErrorSent);
        } finally {
          if (evidencePlane) {
            options.rpcEvidence?.event(evidencePlane, request, evidenceFailed ? 'request-failed' : 'request-returned');
            options.rpcEvidence?.event(evidencePlane, request, 'settled');
          }
          releaseSessionOperation?.();
          inFlight--;
          requests.delete(request);
          // A passive console poll (including its handshake) cannot change session ownership.
          if (observingHostedSession) {
            zeroSince = undefined;
            hostedUsed = true;
          } else if (type !== "console_frame" && type !== "console_inventory" && type !== "console_supervisor_reviews" && type !== "hello" && type !== "get_hosted_input_receipt" && type !== "client_snapshot" && type !== "subscribe" && type !== "unsubscribe") {
            const activeTarget = addressedHostedSessionId && registry.get(addressedHostedSessionId) && !registry.ownership.blockedReason(addressedHostedSessionId);
            if (activeTarget || registry.activeCount > 0) { zeroSince = undefined; hostedUsed = true; }
            else zeroSince ??= now();
          }
        }
      };

      socket.setEncoding("utf8");
      const decoder = new LineDecoder(
        (line) => {
          const request = dispatch(line);
          dispatches.add(request);
          void request.then(() => dispatches.delete(request), error => {
            dispatches.delete(request);
            log(`request dispatch failed: ${String(error)}`);
          });
        },
        () => {
          send(failure(undefined, "parse", "Line too long"));
          socket.destroy();
        },
      );
      socket.on("data", (chunk: string) => decoder.push(chunk));
      socket.on("error", () => undefined);
      socket.on("close", () => {
        catalogSubscription?.close();
        supervisor?.investigations.close(socket);
        supervisor?.recipients.close(socket);
        catalog.admission.close(socket);
        workQueries?.close();
        sockets.delete(socket);
        runtimeClients.delete(socket);
        if (guardianBinding?.socket === socket) guardianBinding = undefined;
        if (runtimeClients.size === 0) runtimeZeroSince ??= now();
        reconnectControllers.delete(control);
        control.dispose();
      });
    });

    let closePipe: (() => Promise<void>) | undefined;
    cleanupStartup = async () => {
      await supervisor?.work.stop();
      await cancellations?.close();
      await (await launchInitialization?.catch(() => undefined))?.close();
          await (await backgroundInitialization?.catch(() => undefined))?.close();
      await resultSupervision?.close();
      controlStore.release();
      if (resultPorts.get(resultRoot) === resultPort) resultPorts.delete(resultRoot);
      await workModel?.close();
      for (const socket of sockets) socket.destroy();
      if (closePipe) await closePipe();
      else server.close();
      await registry.shutdown();
    };
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const ready = () => { server.off("error", reject); resolve(); };
      if (process.platform === "win32") {
        closePipe = listenPrivateWindowsPipe(socketPath, socket => server.emit("connection", socket), error => server.emit("error", error));
        ready();
      } else server.listen(socketPath, ready);
    });
    if (process.platform !== "win32") chmodSync(socketPath, 0o600);
    log(`listening on ${socketPath}`);
    supervisor?.work.start();

    let stopped: Promise<void> | undefined;
    let maintenance: Promise<void> | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let finishClosed!: () => void;
    const closed = new Promise<void>(resolve => { finishClosed = resolve; });
    const stopTaskExpiry = startTaskExpiry(controlStore, log);
    const daemon: Daemon = {
      serverDir,
      socketPath,
      registry,
      closed,
      sweepIdle() {
        if (draining) return stopped ?? Promise.resolve();
        if (sessionMaintenance?.busy || nativeHost.busy) return Promise.resolve();
        maintenance ??= (async () => {
          if (pendingUpgrade && sessionMaintenance) {
            const request = pendingUpgrade;
            const journal = readActivationJournal(serverDir);
            if (!journal || journal.operationId !== request.operationId || !hasActivationReservations(journal)) { setUpgradeFence(null); pendingUpgrade = undefined; upgradeBlockers = []; }
            else {
              try {
                upgradeBlockers = [];
                // Observe background completion before taking the idle fence. A slow or
                // failed provider must leave admitted work and dialog answers usable.
                const live = registry.list().filter(item => item.live).map(item => registry.get(item.sessionId)!);
                if (live.some(hosted => hosted.activityChecking)) throw new Error("Wait for remote activity observation to finish before upgrading");
                await Promise.all(live.map(hosted => hosted.refreshActivity()));
                if (draining) return;
                const transferable = new Map<string, string>();
                const initialBlockers = request.runtime.build.backgroundResultRecovery === 1 && resultSupervision
                  ? await observeUpgradeBlockers(request, transferable) : undefined;
                upgradeBlockers = initialBlockers ?? [];
                if (draining) return;
                await sessionMaintenance.withIdleSessions("upgrade", async (live, lease) => {
                  // Older attached views have no replacement-transport contract. Let them detach first.
                  const legacyController = () => legacyControllerAttached(live);
                  if (legacyController()) throw new Error("Waiting for legacy controllers to detach");
                  // HostedSession idleness does not cover detached accepted work.
                  // Unknown observation fails closed for an irreversible activation.
                  upgradeBlockers = initialBlockers ?? await observeUpgradeBlockers(request, transferable);
                  if (cleanupBlocksShutdown()) upgradeBlockers.push({ kind: "assignment-cleanup", id: resultSupervision?.hostId });
                  if (upgradeBlockers.length) throw new Error(`Waiting for runtime work: ${JSON.stringify(upgradeBlockers)}`);
                  if (launches?.cleaningRegistry) throw new Error("Waiting for subagent registry cleanup");
                  if (inFlight > 0 || resultSupervision?.busy || cancellations?.busy) throw new Error("Waiting for in-flight runtime admission");
                  // A separate process can admit work during the first read. Fence writers
                  // for the final authoritative check, releasing them on every busy pass.
                  const cleanupRevision = controlStore.store.serverAssignmentCleanupRevision();
                  setUpgradeFence(instanceId!);
                  try {
                    upgradeBlockers = await observeUpgradeBlockers(request, transferable);
                    if (upgradeBlockers.length || inFlight > 0 || launches?.busy || backgroundTools?.busy
                      || resultSupervision?.busy || cancellations?.busy || controlStore.store.serverAssignmentCleanupRevision() !== cleanupRevision || legacyController()) {
                      throw new Error("Waiting for work admitted during the upgrade check");
                    }
                    commitActivationStop(request, lease, () => { draining = true; upgradeCommitted = true; });
                  } finally { if (!upgradeCommitted) setUpgradeFence(null); }
                  for (const hosted of live) {
                    (hosted as HostedSession & { publishRuntimeEvent(event: unknown): void }).publishRuntimeEvent({
                      type: "runtime_upgrade", phase: "restarting", operationId: request.operationId, buildId: request.runtime.build.contentId,
                    });
                  }
                }, () => transferable);
              } catch (error) {
                if (!upgradeBlockers.length) upgradeBlockers = [{ kind: "upgrade-unavailable", reason: String(error) }];
                log(`upgrade waiting: ${String(error)}`);
              }
              // Pending upgrades take priority over expiry and release their idle fence on busy passes.
              return;
            }
          }
          const expired = await registry.expireIdle(now());
          if (draining) return;
          for (const sessionId of expired) await companions.stop(sessionId);
          if (registry.activeCount > 0) {
            zeroSince = undefined;
            return;
          }
          zeroSince ??= now();
          if (runtimeClients.size > 0) return;
          runtimeZeroSince ??= now();
          if (hostedUsed ? (config.daemonIdleMs === 0 || now() - zeroSince < config.daemonIdleMs || now() < startupUntil)
            : (now() - runtimeZeroSince < config.runtimeIdleMs || now() < startupUntil)) return;
          // Recheck durable activity before fencing admission; observation never adopts a writer.
          if (draining) return;
          resultSupervision?.reconcile();
          if (resultSupervision?.livenessReasons().length) {
            runtimeZeroSince = undefined;
            return;
          }
          if (launches?.lifecycleReasons().length) { runtimeZeroSince = undefined; return; }
          if (backgroundTools?.lifecycleReasons().length) { runtimeZeroSince = undefined; return; }
          try {
            // Control never waits for a queued/rebuilding/wedged read worker.
            // Legacy passive evidence is usable only within its existing idle
            // verification window; it cannot renew itself through a probe RPC.
            const observation = workModel?.observation();
            const fresh = observation?.observedAt !== null && observation?.observedAt !== undefined
              && now() < observation.observedAt + config.runtimeIdleMs;
            if (fresh && observation.reasons.some((reason: any) => !resultSupervision?.manages(reason.operationId))) {
              runtimeZeroSince = undefined;
              return;
            }
            if (observation && (!fresh || observation.status !== "ready")) observationUnavailable = true;
          } catch (error) {
            // The executor already bounds query deadlines and terminates failed workers.
            // Unknown obligations cannot keep an otherwise detached runtime alive forever.
            // Stop only the management layer; leave runner evidence and writer leases intact.
            observationUnavailable = true;
            log(`runtime observation unavailable at idle shutdown: ${String(error)}`);
          }
          // No create/open can slip between this check and the synchronous admission fence.
          if (runtimeClients.size > 0 || registry.activeCount > 0 || inFlight > 0 || launches?.busy || backgroundTools?.busy || resultSupervision?.busy || cancellations?.busy || sessionMaintenance?.busy || nativeHost.busy || supervisor?.work.busy || registry.hasPendingOperations) return;
          // An assignment can end after startup or between two asynchronous stops.
          if (cleanupBlocksShutdown() || resultSupervision?.livenessReasons().length) return;
          draining = true;
          idleStopping = true;
          idleEvidence = { at: now(), deadline: hostedUsed ? zeroSince! + config.daemonIdleMs : runtimeZeroSince! + config.runtimeIdleMs,
            lifecycle: config, obligations: [], budget: controlStore.budget.metrics() };
          log("idle timeout with no active sessions; shutting down");
        })().finally(() => { maintenance = undefined; });
        return maintenance.then(() => draining ? daemon.stop() : undefined);
      },
      stop() {
        const pendingMaintenance = maintenance;
        stopped ??= (async () => {
          draining = true;
          options.onDraining?.();
          if (idleStopping) {
            const temporary = join(serverDir, `idle-stop-${instanceId}.tmp`);
            writeFileSync(temporary, JSON.stringify({ token: instanceId, pid: process.pid }), { mode: 0o600 });
            renameSync(temporary, join(serverDir, "idle-stop-intent.json"));
          }
          stopTaskExpiry();
          if (timer) clearInterval(timer);
          await supervisor?.work.stop();
          await pendingMaintenance?.catch(error => log(`maintenance interrupted during shutdown: ${String(error)}`));
          if (upgradeCommitted || restartOperationId) {
            // Let queued restarting events reach both attached views before closing their transports.
            await Promise.all([...sockets].map(socket => new Promise<void>(resolve => {
              const timeout = setTimeout(resolve, 1_000);
              socket.write("", () => { clearTimeout(timeout); resolve(); });
            })));
          }
          const closed = closePipe ? closePipe() : new Promise<void>((resolve) => server.close(() => resolve()));
          for (const socket of sockets) socket.destroy();
          await closed;
          await cancellations?.close();
          await (await launchInitialization?.catch(() => undefined))?.close();
          await (await backgroundInitialization?.catch(() => undefined))?.close();
          await resultSupervision?.close();
          controlStore.release();
          if (resultPorts.get(resultRoot) === resultPort) resultPorts.delete(resultRoot);
          await workModel?.close();
          await registry.shutdown();
          await Promise.allSettled([...dispatches]);
          if (process.platform !== "win32" && existsSync(socketPath)) unlinkSync(socketPath);
          const checkpoint = join(serverDir, `clean-stop-${instanceId}.tmp`);
          writeFileSync(checkpoint, JSON.stringify({ pid: process.pid, token: instanceId, reason: "clean-stop", restartOperationId,
            observation: observationUnavailable ? "unavailable" : "verified", idleEvidence }), { mode: 0o600 });
          renameSync(checkpoint, join(serverDir, "clean-stop.json"));
          releaseOwner();
          finishClosed();
        })();
        return stopped;
      },
    };
    const durations = [config.sessionIdleMs, config.daemonIdleMs, config.runtimeIdleMs].filter(value => value > 0);
    if (safeUpgrade) durations.push(1_000);
    if (durations.length) {
      timer = setInterval(() => { void daemon.sweepIdle().catch(error => log(`lifecycle maintenance failed: ${String(error)}`)); }, Math.max(5, Math.min(1_000, ...durations)));
      timer.unref();
    }
    return daemon;
  } catch (error) {
    try { await cleanupStartup(); } finally { releaseOwner(); }
    throw error;
  }
}
