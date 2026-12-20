import { realpathSync } from "node:fs";
import { join } from "node:path";
import { createWorkBudget } from "./work-budget.ts";
// @ts-expect-error Generated canonical coordinator.
import { COORDINATION_PROTOCOL, OPERATION_RECORD_VERSION, OPERATION_REVISIONS, SHARED_BACKGROUND_DATABASE, openStore } from "./domain/coordinator/index.mjs";

// Query workers own their read connection. All main-thread mutation services
// share this connection, keeping mutations within the root's two-connection budget.
const stores = new Map<string, { store: any; leases: number; budget: ReturnType<typeof createWorkBudget>; sharedBackground?: true }>();

export function acquireMutationStore(root: string, sharedBackground?: true, initializeSharedObservation?: true): { store: any; budget: ReturnType<typeof createWorkBudget>; release(): void } {
  const key = realpathSync(root);
  let entry = stores.get(key);
  if (entry && entry.sharedBackground !== sharedBackground) throw new Error("coordination-compatibility: mutation store layout mismatch");
  if (!entry) {
    const database = sharedBackground ? SHARED_BACKGROUND_DATABASE : "operation-coordinator.sqlite";
    entry = { store: openStore({ path: join(key, database), sharedBackground, initializeSharedObservation, busyTimeoutMs: sharedBackground ? 250 : undefined, coordination: { requires: {
      protocol: COORDINATION_PROTOCOL, operationRecordVersion: OPERATION_RECORD_VERSION, capabilities: [OPERATION_REVISIONS],
    } } }), leases: 0, budget: createWorkBudget(), sharedBackground };
    stores.set(key, entry);
  }
  entry.leases++;
  const owned = entry;
  let released = false;
  return { store: owned.store, budget: owned.budget, release() {
    if (released) return;
    released = true;
    if (--owned.leases === 0) {
      stores.delete(key);
      owned.store.close();
    }
  } };
}

/** Main-thread connections only; read-worker connections are reported separately. */
export function mutationStoreMetrics(root: string): { active: number; leases: number } {
  const entry = stores.get(realpathSync(root));
  return { active: entry ? 1 : 0, leases: entry?.leases ?? 0 };
}
