import type { BackgroundRequest, BackgroundRequests } from "../../../operation-coordinator/src/background-requests.ts";
import type { ResultSupervision } from "../../../operation-coordinator/src/result-supervision.ts";
import type { Store } from "../../../operation-coordinator/src/store.ts";
import type { OperationRecord } from "../../../operation-coordinator/src/types.ts";
import type { ExpirySweep } from "./task-expiry.ts";
// @ts-expect-error Generated canonical request key.
import { backgroundRequestStorageKey } from "./domain/coordinator/src/background-requests.mjs";
import { executionOwnerAbsent, missingBackgroundReceipt, RESULT_OBSERVATION_INTERVAL_MS, type ExecutionOwner, type SharedBackground } from "./shared-background.ts";
import type { ObservationCoverage, SharedObservationSource } from "./shared-observation.ts";

type ResultModule = typeof import("./result-supervision.ts");
type Recovery = ReturnType<ResultModule["recoverSharedSupervisedResult"]>;
type RecoveredDelivery = NonNullable<NonNullable<Recovery>["delivery"]>;
type Item = { id: string } & ({ expired: OperationRecord } | ({ owner: ExecutionOwner } & ({ grant: ResultSupervision } | { request: BackgroundRequest })));
type Observation = { absent: boolean; recoverResult?: ResultModule["recoverSharedSupervisedResult"]; recovery?: Recovery;
  expiry?: ReturnType<ExpirySweep["prepare"]> };

function usableOwner(owner: ExecutionOwner | undefined): owner is ExecutionOwner {
  return !!owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && typeof owner.start === "string" && owner.start.length > 0;
}

export function backgroundObservationSource(shared: SharedBackground, store: Store, journal: BackgroundRequests,
    coverage: () => ObservationCoverage, deliver: (delivery: RecoveredDelivery) => void, log: (message: string) => void): SharedObservationSource<Item, Observation> {
  let grantCursor: number | string | null = 0;
  let reservationCursor: string | null = "";
  let nextDue = 0, seenRevision = -1, seenWork = false;
  let advance: () => void;
  const revision = () => journal.sharedRecoveryRevision();
  return {
    id: "background",
    coverage,
    revision,
    due(now, limit) {
      const current = revision();
      // Crossing the lifetime limit does not change the journal revision.
      // Include owner-local tasks and admissions that never wrote launch.json.
      const expired = shared.expiry.due(store, true, log);
      if (expired.length) {
        advance = () => { nextDue = 0; };
        return { revision: current, items: expired.slice(0, limit).map(op => ({ id: op.operationId, expired: op })) };
      }
      if (current === seenRevision && now < nextDue) return { revision: current, items: [] };

      // Share the batch budget between grants and reservations, independently
      // advancing each keyset even when rows have no actionable authority.
      const grantLimit = Math.floor(limit / 2);
      const reservationLimit = limit - grantLimit;
      const grants = grantCursor === null ? undefined : store.activeResultSupervisionPage(grantLimit, grantCursor);
      const reservations = reservationCursor === null ? [] : journal.sharedUnfinishedReservations(reservationLimit, reservationCursor);
      const items: Item[] = [];
      for (const { grant } of grants?.grants ?? []) {
        if (grant.epoch === shared.owner.instance || grant.directory !== shared.supervisorDirectory
            || grant.capability?.adapter !== "background-results-v1" || !grant.capability.captured || !grant.capability.current) continue;
        const owner = journal.executionOwner(grant.operationId);
        if (usableOwner(owner) && grant.epoch === owner.instance && grant.hostId === `server:${owner.instance}`) {
          items.push({ id: grant.operationId, grant, owner });
        }
      }
      for (const request of reservations) {
        if (request.sharedExecution && request.state !== "returned" && usableOwner(request.writerFence)) {
          items.push({ id: backgroundRequestStorageKey(request.owner, request.key), request, owner: request.writerFence });
        }
      }
      const last = reservations.at(-1);
      const nextReservation = reservations.length === reservationLimit && last ? backgroundRequestStorageKey(last.owner, last.key) : null;
      const nextGrant = grants?.next || null;
      const more = nextGrant !== null || nextReservation !== null;
      const rescan = current !== seenRevision && (grantCursor !== 0 || reservationCursor !== "");
      advance = () => {
        grantCursor = more ? nextGrant : 0;
        reservationCursor = more ? nextReservation : "";
        // A key inserted behind a cursor is revisited on the next sweep.
        seenWork ||= items.length > 0 || rescan;
        seenRevision = current;
        nextDue = more ? now : seenWork ? now + RESULT_OBSERVATION_INTERVAL_MS : Infinity;
        if (!more) seenWork = false;
      };
      if (!items.length) advance();
      return { revision: current, items };
    },
    async observe(item, batch) {
      if ("expired" in item) return { absent: false, expiry: shared.expiry.prepare(store, item.expired, log, shared.supervisorDirectory) };
      const absent = batch.observeProcess(item.owner, RESULT_OBSERVATION_INTERVAL_MS).status === "absent";
      if (!absent || "request" in item) return { absent };
      const { recoverSharedSupervisedResult: recoverResult } = await import("./result-supervision.ts");
      return { absent, recoverResult };
    },
    commit(results) {
      for (const { item, observation } of results) {
        if ("expired" in item) {
          const plan = observation.expiry;
          if (plan && !plan.stop) shared.expiry.publishFenced(store, item.expired, plan.publication, log);
          continue;
        }
        if (!observation.absent) continue;
        if ("request" in item) {
          journal.recoverShared(item.request, missingBackgroundReceipt(item.request, true), executionOwnerAbsent);
        } else {
          observation.recovery = observation.recoverResult!(shared, store, journal, item.grant, item.owner,
            error => log(`Embedded Background result ${item.id} deferred: ${String(error)}`));
        }
      }
      return true;
    },
    committed(results) {
      advance();
      // The coordinator's terminal write feeds the existing scoped Background
      // change journal and callback queue atomically. Other effects follow commit.
      for (const { item, observation } of results) {
        if ("expired" in item && observation.expiry?.stop) shared.expiry.sendStop(item.expired, observation.expiry.stop, log);
        observation.recovery?.recordLoss?.();
        if (observation.recovery?.delivery) deliver(observation.recovery.delivery);
      }
    },
  };
}
