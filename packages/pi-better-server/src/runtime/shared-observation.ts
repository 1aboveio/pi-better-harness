import type { CoordinationStatus } from "../../../operation-coordinator/src/compatibility.ts";
import type { ObservationFence, ObservationSourceId } from "../../../operation-coordinator/src/shared-observation.ts";
import type { Store } from "../../../operation-coordinator/src/store.ts";
// @ts-expect-error Generated canonical coordinator.
import { SHARED_OBSERVATION_ADMISSION } from "./domain/coordinator/src/compatibility.mjs";
// @ts-expect-error Generated canonical coordinator.
import { SHARED_OBSERVATION_CAPABILITY } from "./domain/coordinator/src/shared-observation.mjs";
import { executionOwnerStatus, type ExecutionOwner, type SharedBackground } from "./shared-background.ts";
import { ENTITY_BUDGET, type createWorkBudget } from "./work-budget.ts";

export { SHARED_OBSERVATION_CAPABILITY };
export type { ObservationSourceId };
export type ObservationWriter = {
  instanceId: string;
  buildId: string;
  coordination: CoordinationStatus;
  role: "serving" | "staged" | "retained";
  observationCapabilities: readonly string[];
  sources: Readonly<Partial<Record<ObservationSourceId, "fenced" | "stopped" | "legacy">>>;
  /** Sources currently registered for scheduling by this host. */
  schedules: readonly ObservationSourceId[];
};

/**
 * The source supplies positive evidence from its writer admission boundary.
 * A verified inventory covers existing writers and prevents an unlisted or
 * stopped writer from starting an unfenced write, including during commit.
 * A process list, a matching schema or an empty task page cannot prove this.
 */
export type ObservationCoverage = { status: "unknown"; reason?: string } | {
  status: "verified";
  writers: readonly ObservationWriter[];
  verifiedTargetBuildId?: string;
};
export type ObservationCoverageProvider = (source: ObservationSourceId, instanceId: string) => ObservationCoverage;

export function embeddedObservationCoverage(store: Store, instanceId: string, buildId: string | undefined, subagents: boolean) {
  const required = store.coordinationStatus().capabilities.includes(SHARED_OBSERVATION_ADMISSION);
  const schedules: readonly ObservationSourceId[] = subagents ? ["background", "subagents"] : ["background"];
  const coverage: ObservationCoverageProvider = (source, instance) => {
    if (!required) return { status: "unknown", reason: "This existing Embedded layout can admit unfenced writers. Shared scheduling is deferred." };
    const coordination = store.coordinationStatus();
    if (instance !== instanceId || !buildId || !schedules.includes(source) || !coordination.capabilities.includes(SHARED_OBSERVATION_ADMISSION)) {
      return { status: "unknown", reason: "Embedded observation writer admission could not be verified." };
    }
    // The layout excludes older hosts before either source can start. Current
    // hosts can only schedule shared discovery through the lease, so no peer
    // census is needed. SQLite also arbitrates disjoint source turns.
    return { status: "verified", writers: [{ instanceId, buildId, coordination, role: "serving",
      observationCapabilities: [SHARED_OBSERVATION_CAPABILITY], schedules,
      sources: { background: "fenced", subagents: subagents ? "fenced" : "stopped" } }] };
  };
  return { required, coverage };
}

// The batch accepts shared admission tokens only. Local display tokens can be
// timezone-dependent and use a different Linux representation.
type ProcessIdentity = Pick<ExecutionOwner, "pid" | "start">;
type ProcessSample = Readonly<{ status: ReturnType<typeof executionOwnerStatus>; sampledAt: number }>;
type BatchContext = {
  /** Reuse exact PID/start observations within this batch only. Zero forces a fresh sample. */
  observeProcess(identity: ProcessIdentity, maxAgeMs: number): ProcessSample;
};
type DueItem = { id: string };
type Processed<Item, T> = { item: Item; observation: T };

export interface SharedObservationSource<Item extends DueItem, T> {
  id: ObservationSourceId;
  coverage(): ObservationCoverage;
  /** Read bounded due work and its revision from durable source records. */
  due(now: number, limit: number): { revision: number; items: readonly Item[] };
  observe(item: Item, batch: BatchContext): T | Promise<T>;
  revision(): number;
  /** Same Store, synchronous SQLite writes only. Keep exact record and owner checks here. */
  commit(items: readonly Processed<Item, T>[]): true;
  /** Scoped hints may be sent after commit. Durable work remains the source of truth. */
  committed?(items: readonly Processed<Item, T>[]): void;
}

function batchContext(probe: (owner: ProcessIdentity) => ProcessSample["status"]): BatchContext {
  const samples = new Map<string, ProcessSample>();
  let remaining = ENTITY_BUDGET;
  return { observeProcess(identity, maxAgeMs) {
    if (!Number.isSafeInteger(identity.pid) || identity.pid < 1 || !identity.start
        || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new Error("Invalid shared observation identity or freshness");
    const now = Date.now();
    const key = JSON.stringify([identity.pid, normalizeStart(identity.start)]);
    const existing = samples.get(key);
    if (existing && maxAgeMs > 0 && now >= existing.sampledAt && now - existing.sampledAt <= maxAgeMs) return existing;
    if (remaining === 0) throw new Error("runtime-overloaded: shared observation process budget exhausted");
    remaining--;
    const sample = Object.freeze({ status: probe(identity), sampledAt: now });
    samples.set(key, sample);
    return sample;
  } };
}

// Both admission readers use UTC with the C locale on macOS. Subagent's
// stored form collapses the spaces that Background preserves.
function normalizeStart(token: string) {
  return process.platform === "darwin" ? token.replace(/\s+/g, " ") : token;
}

type Registered = {
  coverage: () => ObservationCoverage;
  run(now: number, limit: number, batch: BatchContext, commit: (write: () => true) => boolean): Promise<void>;
};
type Activity = { state: string; reason?: string };

/** A private host port. Client requests and the generation manager do not use this lease. */
export function sharedObservationRuntime(shared: SharedBackground, store: Store, budget: ReturnType<typeof createWorkBudget>,
    buildId: string | undefined, log: (message: string) => void, isServing = () => true) {
  const sources = new Map<ObservationSourceId, Registered>();
  const activity = new Map<ObservationSourceId, Activity>();
  let lease: ReturnType<Store["sharedObservationLease"]> | undefined;
  let fence: ObservationFence | null = null;
  let running: Promise<void> | undefined;
  let closed = false;

  function check(id: ObservationSourceId, source: Registered, contract: CoordinationStatus) {
    const coverage = source.coverage();
    if (coverage.status !== "verified" || !buildId) {
      const reason = coverage.status === "unknown" && coverage.reason || "Shared observation writer coverage is unverified.";
      activity.set(id, { state: "compatible", reason: `${reason} Compatible supervision continues.` });
      return;
    }
    const compatible = (writer: ObservationWriter) => writer.role === "serving"
      && writer.observationCapabilities.includes(SHARED_OBSERVATION_CAPABILITY)
      && writer.coordination.protocol === contract.protocol && writer.coordination.storageSchema === contract.storageSchema
      && writer.coordination.minimumProtocol === contract.minimumProtocol
      && writer.coordination.operationRecordVersion === contract.operationRecordVersion
      && contract.capabilities.every(capability => writer.coordination.capabilities.includes(capability));
    let self = false;
    const preferred = new Set<string>();
    const peerSources = new Set<ObservationSourceId>();
    const seen = new Set<string>();
    for (const writer of coverage.writers) {
      if (seen.has(writer.instanceId)) {
        activity.set(id, { state: "suspended", reason: "Shared observation writer identity is ambiguous." });
        return;
      }
      seen.add(writer.instanceId);
      const supported = compatible(writer);
      if (supported && writer.instanceId !== shared.owner.instance) {
        for (const scheduled of writer.schedules) {
          if (writer.sources[scheduled] === "fenced") peerSources.add(scheduled);
        }
      }
      if (writer.sources[id] === "stopped") continue;
      if (writer.sources[id] !== "fenced" || !supported) {
        activity.set(id, { state: "restart-required", reason: `Restart the incompatible Embedded writer for ${id} before enabling shared observation. Compatible supervision continues.` });
        return;
      }
      if (writer.schedules.includes(id)) {
        self ||= writer.instanceId === shared.owner.instance && writer.buildId === buildId;
        if (writer.buildId === coverage.verifiedTargetBuildId) preferred.add(writer.instanceId);
      }
    }
    if (!self) {
      activity.set(id, { state: "standby" });
      return;
    }
    return { preferred, peerSources };
  }

  function eligibleSources() {
    if (closed || !isServing()) return;
    const contract = store.coordinationStatus();
    let preferred: Set<string> | undefined;
    const peerSources = new Set<ObservationSourceId>();
    const eligible = [...sources].filter(([id, source]) => {
      const result = check(id, source, contract);
      if (!result) return false;
      activity.set(id, { state: "standby" });
      preferred = preferred ? new Set([...preferred].filter(writer => result.preferred.has(writer))) : result.preferred;
      for (const offered of result.peerSources) peerSources.add(offered);
      return true;
    });
    if (!eligible.length) return;
    const partial = [...peerSources].some(id => !eligible.some(([local]) => local === id));
    // Prefer a verified target when it can cover all known eligible sources.
    // Scope-local inventories may omit other schedulers. SQLite arbitrates turns.
    if (!partial && preferred?.size && !preferred.has(shared.owner.instance)) return;
    return eligible;
  }

  async function runBatch() {
    const releaseBudget = budget.enter("repair");
    if (!releaseBudget) return;
    try {
      // An ineligible host never contends for the SQLite writer lock.
      const selection = eligibleSources();
      if (!selection) {
        if (fence) release();
        return;
      }
      lease ??= store.sharedObservationLease();
      const scheduled = selection.map(([id]) => id);
      const authorize = () => {
        // Covered followers return from acquire's read-only probe before this
        // boundary. A holder or a source requesting a turn needs fresh proof.
        shared.verify();
        const current = eligibleSources();
        return current?.length === scheduled.length && current.every(([id]) => scheduled.includes(id));
      };
      if (fence) {
        const renewed = lease.renew(fence, authorize, scheduled);
        if (!renewed) {
          release();
          return;
        }
        fence = renewed;
      } else fence = lease.acquire(shared.owner.instance, authorize, scheduled);
      if (!fence) return;
      const active = fence;
      const batch = batchContext(identity => executionOwnerStatus({ ...identity, instance: "" }, normalizeStart));
      const limit = Math.floor(ENTITY_BUDGET / selection.length);
      for (const [id, source] of selection) {
        if (fence !== active) break;
        if (sources.get(id) !== source) continue;
        activity.set(id, { state: "holder" });
        const commit = (write: () => true) => lease!.commit(active, () => {
          if (fence !== active || !isServing() || sources.get(id) !== source) return false;
          shared.verify();
          return !!check(id, source, store.coordinationStatus());
        }, write);
        try { await budget.source(`shared-observation:${id}`, () => source.run(Date.now(), limit, batch, commit)); }
        catch (error) {
          activity.set(id, { state: "suspended", reason: String(error) });
          log(`Embedded ${id} observation suspended: ${String(error)}`);
        }
      }
    } catch (error) {
      for (const id of sources.keys()) activity.set(id, { state: "suspended", reason: String(error) });
      log(`Embedded shared observation suspended: ${String(error)}`);
    } finally { releaseBudget(); }
  }

  function release() {
    const held = fence;
    fence = null;
    if (held) lease!.release(held);
  }

  return {
    register<Item extends DueItem, T>(source: SharedObservationSource<Item, T>) {
      if (closed || sources.has(source.id) || (source.id !== "background" && source.id !== "subagents")) {
        throw new Error("Invalid or duplicate shared observation source");
      }
      const registered: Registered = { coverage: () => source.coverage(), async run(now, limit, batch, commit) {
        const page = source.due(now, limit);
        if (page.items.length > limit) throw new Error("Shared observation due page exceeds its work budget");
        if (page.items.length === 0) return;
        const results: Processed<Item, T>[] = [];
        for (const item of page.items) results.push({ item, observation: await source.observe(item, batch) });
        let applied = false;
        const accepted = commit(() => {
          if (source.revision() !== page.revision) return true;
          if (source.commit(results) !== true) throw new Error("Shared observation source commit must finish synchronously");
          applied = true;
          return true;
        });
        if (accepted && applied) source.committed?.(results);
      } };
      sources.set(source.id, registered);
      return () => {
        if (sources.get(source.id) !== registered) return;
        sources.delete(source.id);
        activity.delete(source.id);
        relinquish();
      };
    },
    run() {
      if (!closed && isServing() && sources.size) running ??= Promise.resolve().then(runBatch).finally(() => { running = undefined; });
      return running;
    },
    /** Followers with verified source coverage leave discovery to the lease holder. */
    participates(id: ObservationSourceId) {
      const source = sources.get(id);
      return !closed && !!source && !!check(id, source, store.coordinationStatus());
    },
    activity: () => Object.fromEntries([...activity].map(([id, state]) => [`observation-${id}`, state])),
    release: relinquish,
    close() {
      closed = true;
      relinquish();
    },
  };

  function relinquish() {
    try { release(); }
    catch (error) {
      try { log(`Embedded shared observation release deferred until expiry: ${String(error)}`); }
      catch { /* Diagnostics cannot affect handoff or expiry. */ }
    }
  }
}
