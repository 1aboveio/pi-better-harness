import { existsSync, readFileSync, realpathSync, rmSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DaemonClient } from "pi-better-server/src/client.ts";
import { socketPathFor } from "pi-better-server/src/runtime/socket.ts";
import { SUPERVISOR_RECIPIENT_COMMAND, SUPERVISOR_RECIPIENT_EVENT, SUPERVISOR_RECIPIENT_PAGE_SIZE, withSupervisorRecipientWriter } from "pi-better-server/src/runtime/supervisor-recipient.ts";
import type { SupervisorReviewDelivery } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import type { SupervisorEvent } from "../../../operation-coordinator/src/supervisor-events.ts";
import { prepareCatalogHostGrant } from "pi-better-subagents/catalog-host-admission.ts";
import { reconstructGoalSnapshot } from "pi-better-goal/src/goal-state.ts";
import { readGoalPreferences } from "pi-better-goal/src/preferences.ts";
import { restoreOutcome } from "../task-context/outcome-state.ts";
import { observationSettings, scenarioRevision } from "../settings/supervisor.ts";
import { reconcileSupervisorDelivery } from "./delivery.ts";
import { scopeEvidence } from "./evidence.ts";
import { verifyRuntimeOwner, type RuntimeOwner } from "../shared-runtime-profile.ts";

type Dispatch = { scenario: string; delivery: SupervisorReviewDelivery };
type Attachment = { client: DaemonClient; agentDir: string; writerId: string };
const scenario = "delivery-drift";
const stall = "stall-diagnosis";

export function registerSupervisorRecipient(pi: ExtensionAPI, expected?: RuntimeOwner, events?: {
  verify(ctx: ExtensionContext, id: string): boolean;
  settingsChanged?(ctx: ExtensionContext): void;
  requested(ctx: ExtensionContext, events: SupervisorEvent[]): Promise<void>;
}) {
  let ctx: ExtensionContext | undefined;
  let connection: Attachment | undefined;
  let opening: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopSettingsWatch: (() => void) | undefined;
  let stopRuntimeWatch: (() => void) | undefined;
  let reconnects = 0;
  let scheduled = false;
  let draining = false;
  let full = false;
  let deferred = false;
  let boundaryGeneration = 0;
  const wakes = new Set<string>();
  const waiting = new Set<(value?: Attachment) => void>();
  let eventWake = false;
  let readingEvents = false;
  const reviewsAvailable = (sessionId: string) => scenarioRevision(scenario, sessionId) ||
    scenarioRevision("commitment-followup", sessionId) || events && scenarioRevision(stall, sessionId);
  const available = () => {
    const sessionId = ctx?.sessionManager.getSessionId();
    return !!sessionId && !!(events && observationSettings(sessionId) || reviewsAvailable(sessionId));
  };

  async function eventRequest(action: string, fields: Record<string, unknown>, observationRevision?: string) {
    const active = ctx;
    if (!events || !active) throw new Error("Supervisor observation coverage unavailable");
    const sessionId = active.sessionManager.getSessionId();
    const current = () => ctx === active && active.sessionManager.getSessionId() === sessionId &&
      (observationRevision === undefined ? !!scenarioRevision(stall, sessionId) : observationSettings(sessionId)?.revision === observationRevision);
    let attached = connection;
    if (!attached) {
      if (!current()) throw new Error("Supervisor observation coverage unavailable");
      attached = await new Promise<Attachment | undefined>(resolve => {
        if (waiting.size >= 16) return resolve(undefined);
        const finish = (value?: Attachment) => { clearTimeout(timer); waiting.delete(finish); resolve(value); };
        const timer = setTimeout(finish, 5000);
        waiting.add(finish);
        schedule();
      });
    }
    if (!attached || attached !== connection) throw new Error("Supervisor owner disconnected");
    if (!current()) throw new Error("Supervisor settings changed before event request");
    const timer = setTimeout(() => attached.client.close(), 5000);
    try { return (await attached.client.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action, ...fields })).data; }
    finally { clearTimeout(timer); }
  }

  async function readRequests(active: ExtensionContext, attachment: Attachment) {
    const sessionId = active.sessionManager.getSessionId();
    const revision = scenarioRevision(stall, sessionId);
    if (!events || !revision) return;
    readingEvents = true;
    eventWake = false;
    const current = () => ctx === active && connection === attachment && scenarioRevision(stall, sessionId) === revision;
    try {
      let after = 0;
      while (current()) {
        if (!active.isIdle()) { eventWake = true; break; }
        const page = await eventRequest("event-requests", { after }) as { events: SupervisorEvent[] };
        if (!current()) { eventWake = true; break; }
        if (!page.events.length) break;
        if (!active.isIdle()) { eventWake = true; break; }
        await events.requested(active, page.events);
        after = page.events.at(-1)!.sequence;
      }
    } catch { /* Requests remain in SQLite for reattachment. */ }
    finally { readingEvents = false; if (eventWake) schedule(); }
  }

  function runtimeChanged() {
    clearTimeout(retry);
    retry = undefined;
    reconnects = 0;
    boundary();
  }

  function schedule() {
    if (scheduled || draining || !ctx) return;
    scheduled = true;
    // Let Pi finish all lifecycle handlers before asking the recipient to append.
    setImmediate(() => {
      scheduled = false;
      const active = ctx;
      if (!active) return;
      const sessionId = active.sessionManager.getSessionId();
      const collecting = events && observationSettings(sessionId);
      const reviewing = reviewsAvailable(sessionId);
      if (!collecting && !reviewing) { opening?.abort(); connection?.client.close(); return; }
      if (!connection && (collecting || active.isIdle())) void attach(active);
      else if (connection && reviewing && active.isIdle()) {
        if (eventWake && !readingEvents && scenarioRevision(stall, sessionId)) void readRequests(active, connection);
        if (full || wakes.size) void drain(active, connection);
      }
    });
  }

  function reconnect(active: ExtensionContext) {
    if (ctx !== active || retry || reconnects >= 7 || !available()) return;
    const delay = 250 * 2 ** reconnects++;
    retry = setTimeout(() => { retry = undefined; schedule(); }, delay);
    retry.unref();
  }

  async function attach(active: ExtensionContext) {
    const file = active.sessionManager.getSessionFile();
    if (opening || retry || !file || !existsSync(file)) return;
    const registrationPath = join(getAgentDir(), "server-registration-v1.json");
    // The registration watcher schedules the first attempt when Managed becomes available.
    if (!existsSync(registrationPath)) return;
    const controller = new AbortController();
    opening = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
    let client: DaemonClient | undefined;
    let grant: ReturnType<typeof prepareCatalogHostGrant> | undefined;
    let serverDir: string | undefined;
    const observeRestart = () => {
      if (serverDir && ctx === active && available()) {
        stopRuntimeWatch ??= observeNames(serverDir, ["pi-server.sock", "daemon-owner"], runtimeChanged);
      }
    };
    const cleanup = () => {
      if (grant) {
        try { rmSync(grant.path, { force: true }); } catch { /* The daemon also owns grant revocation. */ }
      }
      if (connection?.client === client) connection = undefined;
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
      attached.onClose(() => { cleanup(); observeRestart(); reconnect(active); });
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
          const wake = event as { type?: string; reviewId?: string; eventId?: string; nonce?: string; branch?: string; outcome?: string } | undefined;
          if (wake?.type === "runtime_supervisor_event_ready") { eventWake = true; schedule(); return; }
          if (wake?.type === "runtime_supervisor_event_verify" && wake.eventId && wake.nonce && events && ctx === active) {
            let fresh = false;
            try { fresh = events.verify(active, wake.eventId); } catch { /* The original scope is unavailable. */ }
            void attached.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action: "verify-event", nonce: wake.nonce, fresh }).catch(() => {});
            return;
          }
          if (wake?.type === "runtime_supervisor_scope_verify" && wake.nonce && ctx === active) {
            const branch = active.sessionManager.getBranch();
            const fresh = branch.some(entry => entry.id === wake.branch) && scopeEvidence(branch)?.outcomeId === wake.outcome;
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
        connection = { client: attached, agentDir, writerId: data.writerId };
        for (const finish of waiting) finish(connection);
        eventWake = !!events;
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

  async function drain(active: ExtensionContext, attachment: Attachment) {
    const { client, agentDir, writerId } = attachment;
    draining = true;
    const current = () => ctx === active && connection === attachment ? active : undefined;
    const idle = () => current() && active.isIdle();
    const request = async (action: string, fields: Record<string, unknown>) => {
      const timeout = setTimeout(() => client.close(), action === "check" || action === "claim" ? 16_000 : 5000);
      timeout.unref();
      try { return (await client.call({ type: SUPERVISOR_RECIPIENT_COMMAND, action, ...fields })).data; }
      finally { clearTimeout(timeout); }
    };
    const process = async ({ scenario, delivery, eventId }: Dispatch & { eventId?: string }) => {
      const { id: reviewId, deliveryId, owner, outcomeRevision, approvedText, attempts } = delivery;
      if (!owner.branchId || !current()) return;
      const revision = scenarioRevision(scenario, owner.sessionId);
      const generation = boundaryGeneration;
      const binding = { reviewId, deliveryId };
      const stallFresh = () => scenario !== stall || !!eventId && events?.verify(active, eventId) === true;
      let claimId: string | undefined;
      const result = await reconcileSupervisorDelivery(pi, {
        currentContext: current,
        allowsNoTurnAppend: () => generation === boundaryGeneration && !!revision && scenarioRevision(scenario, owner.sessionId) === revision &&
          stallFresh() && !active.hasPendingMessages() && goalAllowsAppend(active, owner.goalId),
        async claimPending() {
          if (!idle()) return false;
          const reply = await request("claim", binding);
          if (reply.status !== "claimed") return false;
          if (typeof reply.claimId !== "string") throw new Error("Missing Supervisor recipient claim ID");
          claimId = reply.claimId;
          return true;
        },
        appendAsCurrentWriter(append) {
          return withSupervisorRecipientWriter(agentDir, owner, writerId, () => {
            append();
            return true;
          }) === true;
        },
        async releaseUnsentClaim() {
          if (!claimId || !current()) return;
          const { status } = await request("release-unsent", { ...binding, claimId });
          if (status !== "released" || !current()) return;
          wakes.delete(reviewId);
          defer(generation);
        },
      }, { deliveryId, owner: { workspace: owner.workspace, sessionId: owner.sessionId, branchId: owner.branchId }, outcomeId: outcomeRevision, approvedText },
      attempts ? "indeterminate" : "pending");
      if (result.status === "receipt" && current() && (claimId || attempts > 0)) {
        await request("receipt", { ...binding, entryId: result.entryId, deliveredAt: result.deliveredAt });
      }
      if (result.status === "pending" && current()) {
        const status = !claimId && (result.reason === "scope-changed" || !stallFresh() || !revision && scenario === stall)
          ? (await request("check", binding)).status : undefined;
        if (!claimId && status !== "stale" && current()) defer(generation);
      }
    };
    try {
      if (full) {
        full = false;
        deferred = false;
        wakes.clear();
        let after = 0;
        while (idle()) {
          const { reviews } = await request("list", { after }) as { reviews: Dispatch[] };
          for (const item of reviews) {
            if (!idle()) { deferred = true; break; }
            await process(item);
          }
          if (reviews.length < SUPERVISOR_RECIPIENT_PAGE_SIZE) break;
          after = reviews.at(-1)!.delivery.sequence;
        }
      }
      for (const reviewId of [...wakes]) {
        if (!idle()) break;
        wakes.delete(reviewId);
        const { reviews } = await request("list", { reviewId }) as { reviews: Dispatch[] };
        for (const item of reviews) await process(item);
      }
      reconnects = 0;
    } catch { client.close(); }
    finally { draining = false; if (full || wakes.size || eventWake) schedule(); }
  }

  function defer(generation: number) {
    deferred = true;
    // Pi may have reached its next idle boundary while the drain was awaiting the reply.
    if (generation !== boundaryGeneration) full = true;
  }

  function boundary() {
    boundaryGeneration++;
    if (reconnects >= 7) reconnects = 0;
    if (deferred) full = true;
    schedule();
  }
  const start = (active: ExtensionContext) => {
    ctx = active;
    stopSettingsWatch?.();
    const stopSettings = observeNames(getAgentDir(), ["settings.json"], () => {
      if (ctx === active) events?.settingsChanged?.(active);
      runtimeChanged();
    });
    const stopRegistration = observeNames(getAgentDir(), ["server-registration-v1.json"], runtimeChanged);
    stopSettingsWatch = () => { stopSettings?.(); stopRegistration?.(); };
    boundary();
  };
  pi.on("session_start", (_event, active) => start(active));
  pi.on("agent_settled", boundary);
  pi.on("session_tree", boundary);
  pi.on("session_compact", boundary);
  pi.on("session_shutdown", () => {
    ctx = undefined;
    clearTimeout(retry);
    retry = undefined;
    opening?.abort();
    connection?.client.close();
    connection = undefined;
    stopSettingsWatch?.();
    stopSettingsWatch = undefined;
    stopRuntimeWatch?.();
    stopRuntimeWatch = undefined;
    full = deferred = false;
    wakes.clear();
    for (const finish of waiting) finish();
  });
  return Object.assign(start, { eventRequest });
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
  return () => {
    for (const name of names) {
      const listeners = observed.byName.get(name);
      listeners?.delete(changed);
      if (!listeners?.size) observed.byName.delete(name);
    }
    if (observed.byName.size) return;
    observed.handle.close();
    if (directoryWatches.get(directory) === observed) directoryWatches.delete(directory);
  };
}

function goalAllowsAppend(ctx: ExtensionContext, goalId: string | null | undefined) {
  if (process.env.PI_BETTER_GOAL_DISABLE_WAKE === "1" || process.env.PI_BETTER_EXTENSION_DISABLE_WAKE === "1") return false;
  try {
    if (!readGoalPreferences().autoContinue) return false;
    const branch = ctx.sessionManager.getBranch();
    const goal = reconstructGoalSnapshot(branch);
    const outcome = restoreOutcome(branch, goal);
    const boundGoal = goalId ?? outcome?.goalId;
    return outcome?.status === "active" && goal?.status !== "paused" && goal?.status !== "budgetLimited" &&
      (!boundGoal || goal?.goalId === boundGoal && goal.status === "active");
  } catch { return false; }
}
