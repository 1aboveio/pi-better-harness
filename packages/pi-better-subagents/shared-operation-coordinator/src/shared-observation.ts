// Generated from packages/operation-coordinator/src/shared-observation.ts. Do not edit directly.
import { releaseDiscoveryClaim, tryClaimDiscovery } from "./discovery.ts";
import { StoreError } from "./errors.ts";
import { columnNumber, columnText, getRow, run, type StoreContext } from "./sqlite.ts";
import { requireId } from "./validate.ts";

export const SHARED_OBSERVATION_CAPABILITY = "embedded-shared-observation-v1";
export const SHARED_OBSERVATION_SCOPE = SHARED_OBSERVATION_CAPABILITY;
const EPOCH_KEY = `${SHARED_OBSERVATION_SCOPE}:epoch`;
const LEASE_MS = 5_000;

export type ObservationFence = Readonly<{ holder: string; epoch: number }>;
export type ObservationLease = ObservationFence & Readonly<{ expiresAt: number }>;

function read(ctx: StoreContext) {
    const row = getRow(ctx, `SELECT claim.*, (SELECT value FROM coordinator_state WHERE key=?) AS epoch
        FROM (SELECT 1) LEFT JOIN discovery_claims AS claim ON claim.scope=?`, EPOCH_KEY, SHARED_OBSERVATION_SCOPE)!;
    const raw = row.epoch;
    const epoch = raw === null ? 0 : Number(raw);
    const holder = row.scope === null ? null : columnText(row, "host_id");
    const updatedAt = holder === null ? 0 : columnNumber(row, "updated_at");
    if (!Number.isSafeInteger(epoch) || epoch < 0 || (raw !== null && (epoch === 0 || String(epoch) !== raw)) || (holder !== null && (
        row.token !== raw || !Number.isSafeInteger(row.claimed_at) || !Number.isSafeInteger(updatedAt)
        || updatedAt < Number(row.claimed_at) || !Number.isSafeInteger(updatedAt + LEASE_MS)))) {
        throw new StoreError("store-corruption", "Shared observation lease authority is ambiguous. Records are left in place.");
    }
    return { epoch, lease: holder === null ? null : { holder, epoch, expiresAt: updatedAt + LEASE_MS } };
}

function clock(ctx: StoreContext) {
    const now = ctx.now();
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + LEASE_MS)) {
        throw new StoreError("validation", "Invalid shared observation clock.");
    }
    return now;
}

function current(lease: ObservationLease | null, now: number) {
    return lease && lease.expiresAt > now;
}

function matches(lease: ObservationLease | null, fence: ObservationFence, now: number) {
    return lease && lease.holder === fence.holder && lease.epoch === fence.epoch
        && now >= lease.expiresAt - LEASE_MS && current(lease, now);
}

/** This claim schedules observation only. Source writes must keep their existing owner and record guards. */
export function sharedObservationLease(ctx: StoreContext, alive: () => void) {
    function transaction<T>(body: () => T) {
        alive();
        if (ctx.transactionDepth !== 0) throw new StoreError("validation", "Shared observation requires its own transaction boundary.");
        return ctx.transaction(body);
    }
    return {
        acquire(holder: string, authorized: () => boolean): ObservationLease | null {
            alive();
            requireId("holder", holder);
            // A follower with a live predecessor needs only this read. Recheck
            // under the immediate transaction before claiming an available slot.
            if (current(read(ctx).lease, clock(ctx))) return null;
            return transaction(() => {
                const state = read(ctx);
                if (current(state.lease, clock(ctx)) || authorized() !== true) return null;
                const epoch = state.epoch + 1;
                if (!Number.isSafeInteger(epoch)) throw new StoreError("store-corruption", "Shared observation epoch exhausted.");
                const claim = tryClaimDiscovery(ctx, { scope: SHARED_OBSERVATION_SCOPE, hostId: holder, token: String(epoch),
                    expected: state.lease && { hostId: state.lease.holder, token: String(state.epoch) } });
                if (!claim) return null;
                run(ctx, `INSERT INTO coordinator_state (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, EPOCH_KEY, String(epoch));
                return { holder, epoch, expiresAt: claim.updatedAt + LEASE_MS };
            });
        },
        renew(fence: ObservationFence, authorized: () => boolean): ObservationLease | null {
            return transaction(() => {
                if (authorized() !== true) return null;
                const now = clock(ctx);
                if (!matches(read(ctx).lease, fence, now)) return null;
                run(ctx, "UPDATE discovery_claims SET updated_at=? WHERE scope=? AND host_id=? AND token=?",
                    now, SHARED_OBSERVATION_SCOPE, fence.holder, String(fence.epoch));
                return { holder: fence.holder, epoch: fence.epoch, expiresAt: now + LEASE_MS };
            });
        },
        release(fence: ObservationFence): boolean {
            return transaction(() => {
                const { lease } = read(ctx);
                return lease?.holder === fence.holder && lease.epoch === fence.epoch
                    && releaseDiscoveryClaim(ctx, { scope: SHARED_OBSERVATION_SCOPE, hostId: fence.holder, token: String(fence.epoch) });
            });
        },
        commit(fence: ObservationFence, authorized: () => boolean, write: () => true): boolean {
            const expired = new Error("Shared observation lease expired during commit");
            try {
                return transaction(() => {
                    if (authorized() !== true || !matches(read(ctx).lease, fence, clock(ctx))) return false;
                    if (write() !== true) throw new StoreError("validation", "Shared observation commit must finish synchronously.");
                    if (!matches(read(ctx).lease, fence, clock(ctx))) throw expired;
                    return true;
                });
            } catch (error) {
                if (error === expired) return false;
                throw error;
            }
        },
    };
}
