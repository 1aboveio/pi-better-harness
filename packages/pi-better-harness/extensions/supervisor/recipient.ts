import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { quitWatchCleanup, type DeferWatchCleanup } from "../quit-cleanup.ts";
import { AgentSession, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DaemonClient } from "pi-better-server/src/client.ts";
import { socketPathFor } from "pi-better-server/src/runtime/socket.ts";
import { SUPERVISOR_RECIPIENT_COMMAND, SUPERVISOR_RECIPIENT_EVENT, SUPERVISOR_RECIPIENT_PAGE_SIZE, supervisorRecipientHintPath, withSupervisorRecipientWriter, type SupervisorWake } from "pi-better-server/src/runtime/supervisor-recipient.ts";
import type { SupervisorReviewDelivery } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import type { SupervisorEvent } from "../../../operation-coordinator/src/supervisor-events.ts";
import { prepareCatalogHostGrant } from "pi-better-subagents/catalog-host-admission.ts";
import { reconstructGoalSnapshot } from "pi-better-goal/src/goal-state.ts";
import { readGoalPreferences } from "pi-better-goal/src/preferences.ts";
import { createCallbackRunBoundary } from "pi-better-background-tasks/src/shared-callback-batcher.ts";
import { restoreOutcome } from "../task-context/outcome-state.ts";
import { createSupervisorSettingsReader, scenarioRevision, supervisorSettingsForSession } from "../settings/supervisor.ts";
import { handoffScenario, isEventScenario, outcomeRecoveryScenario } from "pi-better-server/src/runtime/supervisor-scenarios.ts";
import { isSupervisorScopeRevision, matchesSupervisorScope, supervisorSubjectOwner } from "pi-better-server/src/runtime/supervisor-scope.ts";
import { supervisorAssignment } from "pi-better-subagents/supervisor-client.mjs";
import { reconcileSupervisorDelivery, SUPERVISOR_DELIVERY } from "./delivery.ts";
import { observeSupervisorSubject } from "./evidence.ts";
import { verifyRuntimeOwner, type EmbeddedHost, type RuntimeOwner } from "../shared-runtime-profile.ts";

type Dispatch = { scenario: string; delivery: SupervisorReviewDelivery; eventId?: string; scopeOnly?: boolean };
type RecipientClient = Pick<DaemonClient, "call" | "close">;
type Attachment = {
  client: RecipientClient; agentDir: string; writerId: string; steeringReservations?: boolean;
  revision?: number; probe?: boolean; optedOut?: boolean; stopWake?(): void;
};
const scenario = "delivery-drift";
const RECIPIENT_REPAIR_MS = 4500;
const RECIPIENT_WATCHED_REPAIR_TICKS = 8;
const treeOperationsKey = Symbol.for("pi-better-harness:supervisor-tree-operations");
type SupervisorSettings = ReturnType<ReturnType<typeof createSupervisorSettingsReader>>;

function trackTreeOperations() {
  type TreeOperations = WeakMap<ExtensionContext["sessionManager"], number>;
  const prototype = AgentSession.prototype;
  const navigate = prototype.navigateTree as AgentSession["navigateTree"] & { [treeOperationsKey]?: TreeOperations };
  if (navigate?.[treeOperationsKey]) return navigate[treeOperationsKey];
  if (typeof navigate !== "function" || !Object.getOwnPropertyDescriptor(prototype, "navigateTree")?.writable) return;
  const active: TreeOperations = new WeakMap();
  // Pi 0.82.1 emits session_tree only on success. The SDK call settles on every exit.
  prototype.navigateTree = Object.assign(async function (this: AgentSession, ...args: Parameters<AgentSession["navigateTree"]>) {
    const manager = this.sessionManager;
    active.set(manager, (active.get(manager) ?? 0) + 1);
    try { return await navigate.apply(this, args); }
    finally {
      const remaining = active.get(manager)! - 1;
      if (remaining) active.set(manager, remaining);
      else active.delete(manager);
    }
  }, { [treeOperationsKey]: active });
  return active;
}

export function registerSupervisorRecipient(pi: ExtensionAPI, expected?: RuntimeOwner, events?: {
  verify(ctx: ExtensionContext, id: string, branch?: string, scenario?: string): boolean;
  settingsChanged?(ctx: ExtensionContext, stallSettings: SupervisorSettings): void;
  requested?(ctx: ExtensionContext, events: SupervisorEvent[]): Promise<void>;
}, embedded?: EmbeddedHost) {
  let ctx: ExtensionContext | undefined;
  let connection: Attachment | undefined;
  let opening: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let settingsWatch: ReturnType<typeof observeRecipientSettings> | undefined;
  let stopRegistrationWatch: ((defer?: DeferWatchCleanup) => void) | undefined;
  let stopRuntimeWatch: ((defer?: DeferWatchCleanup) => void) | undefined;
  let reconnects = 0;
  let scheduled = false;
  let draining = false;
  let full = false;
  let deferred = false;
  let boundaryGeneration = 0;
  let checkAvailability = false;
  let observedAvailability: boolean | undefined;
  const wakes = new Set<string>();
  const waiting = new Set<(value?: Attachment) => void>();
  let eventWake = false;
  let deferredRequests = false;
  let readingEvents = false;
  const run = createCallbackRunBoundary();
  const treeOperations = trackTreeOperations();
  let live: Dispatch | undefined;
  let receiptReady = false;
  let untrackedTree = false;
  const canConfineSteering = (active: ExtensionContext) => !!treeOperations && !untrackedTree && !treeOperations.has(active.sessionManager);

  let lastObservation: { active: ExtensionContext; leaf: string | null; idle: boolean; snapshot: ReturnType<typeof observeSupervisorSubject> } | undefined;
  function subjectObservation(active: ExtensionContext, agentDir?: string) {
    const file = active.sessionManager.getSessionFile();
    const leaf = active.sessionManager.getLeafId();
    const idle = active.isIdle();
    if (file && existsSync(file) && lastObservation?.active === active && lastObservation.leaf === leaf && lastObservation.idle === idle)
      return lastObservation.snapshot;
    const snapshot = observeSupervisorSubject(active, agentDir);
    lastObservation = snapshot.coverage === "observed" ? { active, leaf, idle, snapshot } : undefined;
    return snapshot;
  }
  const available = () => {
    const sessionId = ctx?.sessionManager.getSessionId();
    const selected = sessionId && supervisorSettingsForSession(settingsWatch?.source.read(), sessionId);
    return !!selected && allowsAttachment(selected.scenarios);
  };
  function allowsAttachment(scenarios: readonly string[]) {
    const has = (name: string) => scenarios.includes(name);
    if (embedded) return !!events && (has("stall-diagnosis") || has(outcomeRecoveryScenario));
    return has(scenario) || has("commitment-followup") || !!events &&
      (has("stall-diagnosis") || has("scope-review") || has(handoffScenario) || has(outcomeRecoveryScenario));
  }

  async function eventRequest(action: string, fields: Record<string, unknown>) {
    if (!ctx || !available()) throw new Error("Supervisor observation coverage unavailable");
    const attached = connection ?? await new Promise<Attachment | undefined>(resolve => {
      if (waiting.size >= 16) return resolve(undefined);
      const finish = (value?: Attachment) => { clearTimeout(timer); waiting.delete(finish); resolve(value); };
      const timer = setTimeout(finish, 5000);
      waiting.add(finish);
      schedule();
    });
    if (!attached || attached !== connection) throw new Error("Supervisor owner disconnected");
    const timer = setTimeout(() => attached.client.close(), action === "event-investigate" ? 45_000 : 5000);
    try { return (await attached.client.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action, ...fields })).data; }
    finally { clearTimeout(timer); }
  }

  async function readRequests(active: ExtensionContext, attachment: Attachment) {
    const sessionId = active.sessionManager.getSessionId();
    eventWake = false;
    if (!events?.requested) return;
    deferredRequests = !scenarioRevision("stall-diagnosis", sessionId);
    if (deferredRequests) return;
    readingEvents = true;
    const current = () => ctx === active && connection === attachment;
    try {
      let after = 0;
      while (current() && scenarioRevision("stall-diagnosis", sessionId)) {
        if (!active.isIdle()) { eventWake = true; break; }
        const page = await eventRequest("event-requests", { after }) as { events: SupervisorEvent[] };
        if (!current() || !page.events.length) break;
        if (!active.isIdle()) { eventWake = true; break; }
        await events.requested(active, page.events);
        after = page.events.at(-1)!.sequence;
      }
    } catch { /* Requests remain in SQLite for reattachment. */ }
    finally { readingEvents = false; if (eventWake) schedule(); }
  }

  function runtimeChanged(checkSettings = true) {
    clearTimeout(retry);
    retry = undefined;
    reconnects = 0;
    boundary(checkSettings);
  }

  function schedule() {
    if (scheduled || draining || !ctx) return;
    scheduled = true;
    // Let Pi finish all lifecycle handlers before asking the recipient to append.
    setImmediate(() => {
      scheduled = false;
      const active = ctx;
      if (!active) return;
      // A repair-only probe shares the source check. Real work and lifecycle boundaries
      // can still check settings directly, and claims always revalidate their own scenario.
      const permitted = checkAvailability ? available() : observedAvailability ??
        (connection && !full && !wakes.size && !eventWake ? true : available());
      checkAvailability = false;
      observedAvailability = undefined;
      if (!permitted && !live) {
        opening?.abort();
        if (connection) {
          const { client } = connection;
          connection.optedOut = true;
          detach(client);
          client.close();
        }
        return;
      }
      if (!connection) void attach(active);
      else {
        if (active.isIdle() && eventWake && !readingEvents) void readRequests(active, connection);
        if (receiptReady || active.isIdle() && (full || wakes.size || connection.probe)) void drain(active, connection);
      }
    });
  }

  function reconnect(active: ExtensionContext) {
    if (ctx !== active || retry || reconnects >= 7 || !(available() || live)) return;
    const delay = 250 * 2 ** reconnects++;
    retry = setTimeout(() => { retry = undefined; schedule(); }, delay);
    retry.unref();
  }

  function attachWake(attachment: Attachment, scope: { cwd: string; sessionId: string }, revision: unknown) {
    // Older daemons continue to use their scoped RPC events and the attach drain.
    if (!settingsWatch || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return;
    attachment.revision = revision;
    const probe = () => {
      if (connection !== attachment || attachment.probe) return;
      attachment.probe = true;
      schedule();
    };
    const path = supervisorRecipientHintPath(attachment.agentDir, { workspace: scope.cwd, sessionId: scope.sessionId });
    const readMarker = () => {
      try {
        const marker = lstatSync(path, { bigint: true });
        if (marker.isFile() && marker.uid === BigInt(process.getuid!()) && (marker.mode & 0o077n) === 0n && marker.nlink === 1n) return marker;
      } catch { /* The durable revision also covers missing or inaccessible markers. */ }
    };
    let watcher: FSWatcher | undefined;
    let marker = process.platform === "win32" ? undefined : readMarker();
    // Metadata recovers a dropped watch event. Sweep the durable revision less often
    // while the marker works, since the writer's best-effort touch can also be lost.
    let quietTicks = 0;
    const stopMarker = () => { watcher?.close(); watcher = undefined; };
    const markerChanged = (force: boolean) => {
      if (watcher && marker) {
        const current = readMarker();
        if (!current || marker.dev !== current.dev || marker.ino !== current.ino) stopMarker();
        else {
          const touched = marker.mtimeNs !== current.mtimeNs || marker.ctimeNs !== current.ctimeNs;
          marker = current;
          if (!force && !touched && ++quietTicks < RECIPIENT_WATCHED_REPAIR_TICKS) return;
        }
      }
      quietTicks = 0;
      probe();
    };
    if (marker) {
      try {
        watcher = watch(path, { persistent: false }, () => markerChanged(true));
        watcher.on("error", () => { stopMarker(); probe(); });
      } catch { /* The repair check covers missing markers and unsupported watches. */ }
    }
    const stopRepair = addRecipientRepair(settingsWatch.source, () => markerChanged(false));
    attachment.stopWake = () => { stopRepair(); stopMarker(); };
  }

  function detach(client?: RecipientClient) {
    if (!connection || connection.client !== client) return;
    connection.stopWake?.();
    connection = undefined;
  }

  async function attach(active: ExtensionContext) {
    const file = active.sessionManager.getSessionFile();
    if (opening || retry || !file || !existsSync(file)) return;
    if (embedded) return attachEmbedded(active, embedded);
    const registrationPath = join(getAgentDir(), "server-registration-v1.json");
    // The registration watcher schedules the first attempt when Managed becomes available.
    if (!existsSync(registrationPath)) return;
    const controller = new AbortController();
    opening = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
    let client: DaemonClient | undefined;
    let attachment: Attachment | undefined;
    let grant: ReturnType<typeof prepareCatalogHostGrant> | undefined;
    let serverDir: string | undefined;
    const observeRestart = () => {
      if (serverDir && ctx === active && (available() || live)) {
        stopRuntimeWatch ??= observeNames(serverDir, ["pi-server.sock", "daemon-owner"], runtimeChanged);
      }
    };
    const cleanup = () => {
      if (grant) {
        try { rmSync(grant.path, { force: true }); } catch { /* The daemon also owns grant revocation. */ }
      }
      detach(client);
    };
    try {
      const agentDir = realpathSync(getAgentDir());
      const registration = JSON.parse(readFileSync(registrationPath, "utf8"));
      if (registration.version !== 1 || registration.agentDir !== agentDir || typeof registration.serverDir !== "string" ||
        realpathSync(registration.serverDir) !== registration.serverDir) throw new Error("Invalid canonical runtime registration");
      serverDir = registration.serverDir as string;
      observeRestart();
      client = await DaemonClient.connect(socketPathFor(serverDir), { signal });
      const attached = client;
      attached.onClose(() => {
        cleanup();
        if (!attachment?.optedOut) { observeRestart(); reconnect(active); }
      });
      const abort = () => attached.close();
      signal.addEventListener("abort", abort, { once: true });
      try {
        signal.throwIfAborted();
        const instanceId = attached.server?.instanceId;
        if (!instanceId) throw new Error("Missing daemon instance for recipient attachment");
        verifyRuntimeOwner(expected, serverDir, instanceId, attached.server?.build?.contentId);
        grant = prepareCatalogHostGrant(agentDir, instanceId, active, {}, true);
        await attached.call({ type: "runtime_bind_catalog_host", authority: grant.authority });
        attached.onEvent(({ event }) => {
          if (ctx !== active || attachment && attachment !== connection) return;
          const wake = event as { type?: string; reviewId?: string; eventId?: string; nonce?: string; branch?: string; outcome?: string; scenario?: string } | undefined;
          if (wake?.type === "runtime_supervisor_event_ready") { eventWake = true; schedule(); return; }
          if (wake?.type === "runtime_supervisor_subject_observe" && wake.nonce && ctx === active && events) {
            const snapshot = subjectObservation(active, agentDir);
            void attached.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action: "observe-subject", nonce: wake.nonce, snapshot }).catch(() => {});
            return;
          }
          if (wake?.type === "runtime_supervisor_event_verify" && wake.eventId && wake.nonce && events && ctx === active) {
            let fresh = false;
            try { fresh = events.verify(active, wake.eventId, wake.branch, wake.scenario); } catch { /* The original scope is unavailable. */ }
            void attached.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action: "verify-event", nonce: wake.nonce, fresh }).catch(() => {});
            return;
          }
          if (wake?.type === "runtime_supervisor_scope_verify" && wake.nonce && ctx === active) {
            const branch = active.sessionManager.getBranch();
            const owner = supervisorSubjectOwner(agentDir, active.cwd, active.sessionManager.getSessionId());
            const fresh = !!owner && typeof wake.branch === "string" && typeof wake.outcome === "string" && matchesSupervisorScope(
              owner, branch, { branchId: wake.branch, outcomeId: wake.outcome }, supervisorAssignment(owner));
            void attached.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action: "verify-scope", nonce: wake.nonce, fresh }).catch(() => {});
            return;
          }
          if (wake?.type !== SUPERVISOR_RECIPIENT_EVENT || typeof wake.reviewId !== "string") return;
          if (wakes.size < 64) wakes.add(wake.reviewId);
          else full = true;
          schedule();
        });
        const { data } = await attached.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action: "attach", authority: grant.authority, writerFence: true, events: !!events });
        if (data?.status !== "attached" || typeof data.writerId !== "string") throw new Error("Missing Supervisor recipient writer fence");
        signal.throwIfAborted();
        if (ctx !== active) throw new Error("Pi recipient session changed");
        connection = attachment = { client: attached, agentDir, writerId: data.writerId, steeringReservations: data.steeringReservations === true };
        attachWake(attachment, grant.authority, data.recipientRevision);
        for (const finish of waiting) finish(connection);
        eventWake = !!events?.requested && !!scenarioRevision("stall-diagnosis", active.sessionManager.getSessionId());
        stopRuntimeWatch?.();
        stopRuntimeWatch = undefined;
        full = true;
        schedule();
      } finally { signal.removeEventListener("abort", abort); }
    } catch {
      client?.close();
      cleanup();
      reconnect(active);
    } finally { if (opening === controller) opening = undefined; }
  }

  async function attachEmbedded(active: ExtensionContext, host: EmbeddedHost) {
    const controller = new AbortController();
    opening = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
    let grant: ReturnType<typeof prepareCatalogHostGrant> | undefined;
    let client: Attachment["client"] | undefined;
    let local: ReturnType<EmbeddedHost["connect"]> | undefined;
    const close = () => {
      local?.close();
      detach(client);
      try { if (grant) rmSync(grant.path, { force: true }); } catch { /* Catalog admission also revokes the grant. */ }
    };
    signal.addEventListener("abort", close, { once: true });
    try {
      const connected = local = host.connect(event => {
        const wake = event as SupervisorWake;
        if (!client || ctx !== active || connection?.client !== client) return;
        if (wake.type === "runtime_supervisor_event_ready") { eventWake = true; schedule(); return; }
        if (wake.type === SUPERVISOR_RECIPIENT_EVENT) {
          if (wakes.size < 64) wakes.add(wake.reviewId);
          else full = true;
          schedule();
          return;
        }
        if (wake.type === "runtime_supervisor_scope_verify") {
          const owner = supervisorSubjectOwner(getAgentDir(), active.cwd, active.sessionManager.getSessionId());
          const fresh = !!owner && matchesSupervisorScope(owner, active.sessionManager.getBranch(),
            { branchId: wake.branch, outcomeId: wake.outcome }, supervisorAssignment(owner));
          void connected.request(SUPERVISOR_RECIPIENT_COMMAND, { action: "verify-scope", nonce: wake.nonce, fresh }).catch(() => {});
          return;
        }
        if (wake.type === "runtime_supervisor_event_verify" && events) {
          let fresh = false;
          try { fresh = events.verify(active, wake.eventId, wake.branch, wake.scenario); } catch { /* The scope is unavailable. */ }
          void connected.request(SUPERVISOR_RECIPIENT_COMMAND, { action: "verify-event", nonce: wake.nonce, fresh }).catch(() => {});
        }
        if (wake.type === "runtime_supervisor_subject_observe" && events) {
          const snapshot = subjectObservation(active);
          void connected.request(SUPERVISOR_RECIPIENT_COMMAND, { action: "observe-subject", nonce: wake.nonce, snapshot }).catch(() => {});
        }
      });
      const { instanceId, capabilities } = await connected.ready;
      if (instanceId !== host.instanceId || !capabilities?.includes("runtime-supervisor-review-recipient-v1")) throw new Error("Unverified Embedded recipient");
      signal.throwIfAborted();
      grant = prepareCatalogHostGrant(host.root, instanceId, active, {}, true);
      await local.request("runtime_bind_catalog_host", { authority: grant.authority });
      const data = await local.request(SUPERVISOR_RECIPIENT_COMMAND, { action: "attach", authority: grant.authority, writerFence: true, events: !!events });
      if (data?.status !== "attached" || typeof data.writerId !== "string") throw new Error("Missing Supervisor recipient writer fence");
      signal.throwIfAborted();
      if (ctx !== active) throw new Error("Pi recipient session changed");
      client = {
        async call({ type, ...fields }) {
          if (typeof type !== "string") throw new Error("Missing Embedded recipient command type");
          return { data: await connected.request(type, fields) } as Awaited<ReturnType<DaemonClient["call"]>>;
        },
        close() { close(); if (!attachment.optedOut) reconnect(active); },
      };
      const attachment: Attachment = { client, agentDir: host.root, writerId: data.writerId, steeringReservations: data.steeringReservations === true };
      connection = attachment;
      attachWake(attachment, grant.authority, data.recipientRevision);
      for (const finish of waiting) finish(connection);
      eventWake = !!host.supervisorAvailable && !!events?.requested;
      full = true;
      schedule();
    } catch {
      close();
      reconnect(active);
    } finally {
      signal.removeEventListener("abort", close);
      if (opening === controller) opening = undefined;
    }
  }

  async function drain(active: ExtensionContext, attachment: Attachment, signal?: AbortSignal) {
    const { client, agentDir, writerId } = attachment;
    draining = true;
    const current = () => ctx === active && connection === attachment ? active : undefined;
    const idle = () => current() && active.isIdle();
    const steering = () => current() && signal && !signal.aborted && !active.isIdle() && run.canSteer() && canConfineSteering(active) && !live;
    const eligibleBoundary = signal ? steering : idle;
    const request = async (action: string, fields: Record<string, unknown>) => {
      const timeout = setTimeout(() => client.close(), action === "check" || action === "claim" || action === "reserve" ? 16_000 : 5000);
      timeout.unref();
      try { return (await client.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action, ...fields })).data; }
      finally { clearTimeout(timeout); }
    };
    const process = async (item: Dispatch, receiptOnly = false) => {
      const { scenario, delivery, eventId, scopeOnly } = item;
      const { id: reviewId, deliveryId, owner, outcomeRevision, approvedText, attempts } = delivery;
      const branch = owner.branchId;
      if (!branch || !current()) return;
      const revision = scenarioRevision(scenario, owner.sessionId);
      const generation = boundaryGeneration;
      const binding = { reviewId, deliveryId };
      const eventFresh = () => scopeOnly || !isEventScenario(scenario) || !!eventId && events?.verify(active, eventId, branch, scenario) === true;
      const eligible = () => generation === boundaryGeneration && !!revision && scenarioRevision(scenario, owner.sessionId) === revision &&
        eventFresh() && !active.hasPendingMessages() && goalAllowsAppend(active, owner.goalId, outcomeRevision);
      let claimId: string | undefined;
      let refusedBeforeSend = false;
      async function releaseUnsentClaim() {
        if (!claimId || !current()) return;
        const { status } = await request("release-unsent", { ...binding, claimId });
        if (status !== "released" || !current()) return;
        wakes.delete(reviewId);
        defer(generation);
      }
      const result = await reconcileSupervisorDelivery(pi, {
        agentDir: getAgentDir(),
        currentContext: current,
        allowsNoTurnAppend: () => !signal && eligible(),
        allowsSteer: () => !!steering() && eligible(),
        async claimPending() {
          if (!eligibleBoundary()) return false;
          const reply = await request(signal ? "reserve" : "claim", binding);
          if (reply.status !== "claimed") return false;
          if (typeof reply.claimId !== "string") throw new Error("Missing Supervisor recipient claim ID");
          claimId = reply.claimId;
          return true;
        },
        async armSteering() {
          if (!claimId || !steering()) return false;
          const reply = await request("arm", { ...binding, claimId });
          if (reply.status !== "armed" || typeof reply.claimId !== "string") return false;
          claimId = reply.claimId;
          return true;
        },
        appendAsCurrentWriter(append) {
          return withSupervisorRecipientWriter(agentDir, owner, writerId, () => {
            if (signal && (!steering() || !eligible())) {
              refusedBeforeSend = true;
              return false;
            }
            append();
            return true;
          }) === true;
        },
        steeringInvoked() { live = item; },
        releaseUnsentClaim,
      }, { deliveryId, owner: { workspace: owner.workspace, sessionId: owner.sessionId, branchId: branch }, outcomeId: outcomeRevision, approvedText,
        eventId: scenario === handoffScenario ? eventId : undefined },
      receiptOnly ? "in-flight" : attempts ? "indeterminate" : "pending");
      if (refusedBeforeSend) await releaseUnsentClaim();
      if (!receiptOnly && result.status === "in-flight" && claimId && current()) {
        // A lost observation report leaves the armed claim available for reconciliation.
        void request("queued", { ...binding, claimId }).catch(() => {});
      }
      if (result.status === "receipt" && current() && (receiptOnly || claimId || attempts > 0)) {
        await request("receipt", { ...binding, entryId: result.entryId, deliveredAt: result.deliveredAt });
        if (live?.delivery.deliveryId === deliveryId) live = undefined;
      }
      if (receiptOnly) return;
      if (result.status === "pending" && current()) {
        const status = !claimId && (result.reason === "scope-changed" || !eventFresh() || !revision && isEventScenario(scenario))
          ? (await request("check", binding)).status : undefined;
        if (!claimId && status !== "stale" && current()) defer(generation);
      }
    };
    try {
      if (receiptReady && live) {
        receiptReady = false;
        await process(live, true);
      }
      if (!signal && attachment.probe && idle()) {
        attachment.probe = false;
        const { revision } = await request("revision", {});
        if (revision !== attachment.revision && current()) {
          attachment.revision = revision;
          full = true;
        }
      }
      if (!signal && full && idle()) {
        full = false;
        wakes.clear();
        deferred = false;
        let after = 0;
        while (eligibleBoundary()) {
          const { reviews } = await request("list", { after }) as { reviews: Dispatch[] };
          for (const item of reviews) {
            if (!eligibleBoundary()) { deferred = true; break; }
            await process(item);
          }
          if (reviews.length < SUPERVISOR_RECIPIENT_PAGE_SIZE) break;
          after = reviews.at(-1)!.delivery.sequence;
          if (!idle() && current()) deferred = true;
        }
      }
      for (const reviewId of [...wakes]) {
        if (!eligibleBoundary()) break;
        wakes.delete(reviewId);
        const { reviews } = await request("list", { reviewId }) as { reviews: Dispatch[] };
        for (const item of reviews) await process(item);
        if (signal) break;
      }
      reconnects = 0;
    } catch { client.close(); }
    finally {
      draining = false;
      if (observedAvailability !== undefined || checkAvailability || receiptReady || full || wakes.size || eventWake || connection?.probe) schedule();
    }
  }

  function defer(generation: number) {
    deferred = true;
    // Pi may have reached its next idle boundary while the drain was awaiting the reply.
    if (generation !== boundaryGeneration) full = true;
  }

  function boundary(checkSettings = true) {
    boundaryGeneration++;
    if (reconnects >= 7) reconnects = 0;
    if (deferred) full = true;
    checkAvailability ||= checkSettings;
    schedule();
  }
  const start = (active: ExtensionContext) => {
    ctx = active;
    settingsWatch?.stop();
    stopRegistrationWatch?.();
    const directory = getAgentDir();
    settingsWatch = observeRecipientSettings(directory, settings => {
      if (ctx !== active) return;
      const selected = supervisorSettingsForSession(settings, active.sessionManager.getSessionId());
      const stallSettings = selected?.scenarios.includes("stall-diagnosis") ? selected : undefined;
      events?.settingsChanged?.(active, stallSettings);
      if (deferredRequests && stallSettings) eventWake = true;
      observedAvailability = allowsAttachment(selected?.scenarios ?? []);
      runtimeChanged(false);
    });
    stopRegistrationWatch = embedded ? undefined : observeNames(directory, ["server-registration-v1.json"], runtimeChanged);
    boundary();
  };
  pi.on("session_start", (_event, active) => start(active));
  pi.on("agent_start", () => run.setForegroundRunning(true));
  pi.on("agent_end", () => run.reset());
  pi.on("tool_execution_start", event => run.toolStarted(event.toolCallId));
  pi.on("tool_execution_end", event => { run.toolEnded(event.toolCallId); });
  // Pi polls native steering after turn_end. Waiting here covers the whole tool
  // batch, including tools that run sequentially with no overlapping lifetimes.
  pi.on("turn_end", (event, active) => {
    if (!draining && ctx && connection?.steeringReservations && wakes.size && !live && run.canSteer() && canConfineSteering(ctx) && available() &&
        event.message.role === "assistant" && event.message.stopReason !== "aborted" && event.message.stopReason !== "error" && active.signal) {
      return drain(ctx, connection, active.signal);
    }
  });
  pi.on("message_end", ({ message }) => {
    if (live && message.role === "custom" && message.customType === SUPERVISOR_DELIVERY &&
        (message.details as { deliveryId?: string } | undefined)?.deliveryId === live.delivery.deliveryId) {
      receiptReady = true;
      schedule();
    }
  });
  pi.on("agent_settled", () => {
    if (live) receiptReady = true;
    boundary();
  });
  pi.on("session_before_tree", () => {
    if (!ctx) return;
    // Pi 0.82.1 permits this operation during an active run. Keep its queue
    // bound to the original branch until Pi finishes writing the message.
    if (live && !ctx.isIdle()) return { cancel: true };
    untrackedTree = !treeOperations?.has(ctx.sessionManager);
    boundaryGeneration++;
  });
  pi.on("session_tree", () => { untrackedTree = false; boundary(); });
  pi.on("session_compact", () => boundary());
  pi.on("session_shutdown", (event, active) => {
    const defer = quitWatchCleanup(event.reason, active.hasUI);
    ctx = undefined;
    run.reset();
    live = undefined;
    receiptReady = untrackedTree = false;
    lastObservation = undefined;
    clearTimeout(retry);
    retry = undefined;
    opening?.abort();
    connection?.client.close();
    detach(connection?.client);
    settingsWatch?.stop(defer);
    settingsWatch = undefined;
    stopRegistrationWatch?.(defer);
    stopRegistrationWatch = undefined;
    stopRuntimeWatch?.(defer);
    stopRuntimeWatch = undefined;
    full = deferred = checkAvailability = eventWake = deferredRequests = false;
    observedAvailability = undefined;
    wakes.clear();
    for (const finish of waiting) finish();
  });
  return Object.assign(start, { eventRequest });
}

type RecipientSettingsSource = {
  read: ReturnType<typeof createSupervisorSettingsReader>;
  refresh(): void;
  listeners: Set<(settings: SupervisorSettings) => void>;
  repairs: Set<() => void>;
  stopWatch?: ReturnType<typeof observeNames>;
};
const recipientSettings = new Map<string, RecipientSettingsSource>();
const repairSources = new Set<RecipientSettingsSource>();
let repairTimer: ReturnType<typeof setInterval> | undefined;

function observeRecipientSettings(directory: string, listener: (settings: SupervisorSettings) => void) {
  let source = recipientSettings.get(directory);
  if (!source) {
    const read = createSupervisorSettingsReader({ agentDir: () => directory });
    const listeners = new Set<(settings: SupervisorSettings) => void>();
    let previous = read();
    const refresh = () => {
      const settings = read();
      if (previous === settings) return;
      previous = settings;
      for (const changed of listeners) changed(settings);
    };
    source = { read, refresh, listeners, repairs: new Set(), stopWatch: observeNames(directory, ["settings.json"], refresh) };
    recipientSettings.set(directory, source);
  }
  source.listeners.add(listener);
  const observed = source;
  return { source, stop(defer?: DeferWatchCleanup) {
    observed.listeners.delete(listener);
    if (observed.listeners.size) return;
    observed.stopWatch?.(defer);
    recipientSettings.delete(directory);
  } };
}

function addRecipientRepair(source: RecipientSettingsSource, repair: () => void) {
  source.repairs.add(repair);
  repairSources.add(source);
  if (!repairTimer) {
    repairTimer = setInterval(() => {
      for (const current of repairSources) {
        current.refresh();
        for (const probe of current.repairs) probe();
      }
    }, RECIPIENT_REPAIR_MS);
    repairTimer.unref();
  }
  return () => {
    source.repairs.delete(repair);
    if (!source.repairs.size) repairSources.delete(source);
    if (!repairSources.size) {
      clearInterval(repairTimer);
      repairTimer = undefined;
    }
  };
}

const directoryWatches = new Map<string, { handle: FSWatcher; byName: Map<string, Set<() => void>> }>();

/** Route ordinary filesystem events to the name's listeners, even when many sessions share the directory. */
function observeNames(directory: string, names: readonly string[], changed: () => void) {
  let source = directoryWatches.get(directory);
  if (!source) {
    try {
      const byName = new Map<string, Set<() => void>>();
      const handle = watch(directory, { persistent: false }, (_event, filename) => {
        const listeners = filename === null ? new Set([...byName.values()].flatMap(group => [...group])) : byName.get(filename);
        for (const listener of listeners ?? []) listener();
      });
      source = { handle, byName };
      const subscribed = source;
      handle.on("error", () => {
        handle.close();
        if (directoryWatches.get(directory) === subscribed) directoryWatches.delete(directory);
      });
      directoryWatches.set(directory, source);
    } catch { return; }
  }
  const observed = source;
  for (const name of names) {
    const listeners = observed.byName.get(name) ?? new Set();
    listeners.add(changed);
    observed.byName.set(name, listeners);
  }
  return (defer?: DeferWatchCleanup) => {
    for (const name of names) {
      const listeners = observed.byName.get(name);
      listeners?.delete(changed);
      if (!listeners?.size) observed.byName.delete(name);
    }
    if (observed.byName.size) return;
    if (defer) defer(() => observed.handle.close());
    else observed.handle.close();
    if (directoryWatches.get(directory) === observed) directoryWatches.delete(directory);
  };
}

function goalAllowsAppend(ctx: ExtensionContext, goalId: string | null | undefined, scopeRevision: string) {
  if (process.env.PI_BETTER_GOAL_DISABLE_WAKE === "1" || process.env.PI_BETTER_EXTENSION_DISABLE_WAKE === "1") return false;
  try {
    if (!readGoalPreferences().autoContinue) return false;
    const branch = ctx.sessionManager.getBranch();
    const goal = reconstructGoalSnapshot(branch);
    const outcome = restoreOutcome(branch, goal);
    const boundGoal = goalId ?? outcome?.goalId;
    return (outcome?.status === "active" || isSupervisorScopeRevision(scopeRevision) && outcome?.status !== "paused") &&
      goal?.status !== "paused" && goal?.status !== "budgetLimited" &&
      (!boundGoal || goal?.goalId === boundGoal && goal.status === "active");
  } catch { return false; }
}
