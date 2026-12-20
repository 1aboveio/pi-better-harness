// Generated canonical coordinator. Do not edit directly.
import { releaseDiscoveryClaim, tryClaimDiscovery } from "./discovery.mjs";
import { StoreError } from "./errors.mjs";
import { columnJson, columnNumber, columnText, getRow, run } from "./sqlite.mjs";
import { requireId } from "./validate.mjs";
export const SHARED_OBSERVATION_CAPABILITY = "embedded-shared-observation-v1";
export const SHARED_OBSERVATION_SCOPE = SHARED_OBSERVATION_CAPABILITY;
const EPOCH_KEY = `${SHARED_OBSERVATION_SCOPE}:epoch`;
const SCHEDULING_KEY = `${SHARED_OBSERVATION_SCOPE}:scheduling`;
const LEASE_MS = 5_000;
const isSource = (source) => source === "background" || source === "subagents";
const validSources = (sources) => sources.length <= 2 && sources.every(isSource)
    && new Set(sources).size === sources.length;
function readScheduling(epoch, row) {
    const scheduling = columnJson(row, "scheduling") ?? { epoch, sources: [], requests: [] };
    if (!Number.isSafeInteger(scheduling.epoch) || scheduling.epoch < 0 || scheduling.epoch > epoch
        || !Array.isArray(scheduling.sources) || !validSources(scheduling.sources)
        || !Array.isArray(scheduling.requests) || scheduling.requests.length > 2 || !scheduling.requests.every(request => request && isSource(request.source)
        && Number.isSafeInteger(request.expiresAt) && request.expiresAt > 0)
        || new Set(scheduling.requests.map(request => request.source)).size !== scheduling.requests.length) {
        throw new StoreError("store-corruption", "Invalid shared observation scheduling state. Records are left in place.");
    }
    return scheduling;
}
function writeScheduling(ctx, scheduling) {
    run(ctx, `INSERT INTO coordinator_state (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, SCHEDULING_KEY, JSON.stringify(scheduling));
}
function read(ctx) {
    const row = getRow(ctx, `SELECT claim.*, (SELECT value FROM coordinator_state WHERE key=?) AS epoch,
        (SELECT value FROM coordinator_state WHERE key=?) AS scheduling
        FROM (SELECT 1) LEFT JOIN discovery_claims AS claim ON claim.scope=?`, EPOCH_KEY, SCHEDULING_KEY, SHARED_OBSERVATION_SCOPE);
    const raw = row.epoch;
    const epoch = raw === null ? 0 : Number(raw);
    const holder = row.scope === null ? null : columnText(row, "host_id");
    const updatedAt = holder === null ? 0 : columnNumber(row, "updated_at");
    if (!Number.isSafeInteger(epoch) || epoch < 0 || (raw !== null && (epoch === 0 || String(epoch) !== raw)) || (holder !== null && (row.token !== raw || !Number.isSafeInteger(row.claimed_at) || !Number.isSafeInteger(updatedAt)
        || updatedAt < Number(row.claimed_at) || !Number.isSafeInteger(updatedAt + LEASE_MS)))) {
        throw new StoreError("store-corruption", "Shared observation lease authority is ambiguous. Records are left in place.");
    }
    return { epoch, scheduling: readScheduling(epoch, row), lease: holder === null ? null : { holder, epoch, expiresAt: updatedAt + LEASE_MS } };
}
function clock(ctx) {
    const now = ctx.now();
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + 2 * LEASE_MS)) {
        throw new StoreError("validation", "Invalid shared observation clock.");
    }
    return now;
}
function current(lease, now) {
    return lease !== null && lease.expiresAt > now;
}
function matches(lease, fence, now) {
    return lease && lease.holder === fence.holder && lease.epoch === fence.epoch
        && now >= lease.expiresAt - LEASE_MS && current(lease, now);
}
function turn(state, now, sources) {
    const { epoch, scheduling, lease } = state;
    const requests = scheduling.requests.filter(request => request.expiresAt > now);
    const live = current(lease, now);
    const covered = live && scheduling.epoch === epoch ? scheduling.sources : [];
    const first = requests[0];
    const blocked = live || (first !== undefined && !sources.includes(first.source));
    const toRequest = blocked ? sources.filter(source => !covered.includes(source)
        && !requests.some(request => request.source === source && request.expiresAt > now + LEASE_MS)) : [];
    return { requests, blocked, toRequest };
}
/** This claim schedules observation only. Source writes must keep their existing owner and record guards. */
export function sharedObservationLease(ctx, alive) {
    function transaction(body) {
        alive();
        if (ctx.transactionDepth !== 0)
            throw new StoreError("validation", "Shared observation requires its own transaction boundary.");
        return ctx.transaction(body);
    }
    return {
        acquire(holder, authorized, sources = []) {
            alive();
            requireId("holder", holder);
            if (!validSources(sources))
                throw new StoreError("validation", "Invalid shared observation sources.");
            const observed = turn(read(ctx), clock(ctx), sources);
            // Covered followers and a source with a fresh request stay read-only.
            if (observed.blocked && !observed.toRequest.length)
                return null;
            return transaction(() => {
                const state = read(ctx);
                const now = clock(ctx);
                const { blocked, requests, toRequest } = turn(state, now, sources);
                if (blocked && !toRequest.length)
                    return null;
                if (authorized() !== true)
                    return null;
                if (blocked) {
                    // Refresh in place so repeated requests from a busy source
                    // cannot jump ahead of the other source's turn.
                    for (const source of toRequest) {
                        const existing = requests.find(request => request.source === source);
                        if (existing)
                            existing.expiresAt = now + 2 * LEASE_MS;
                        else
                            requests.push({ source, expiresAt: now + 2 * LEASE_MS });
                    }
                    writeScheduling(ctx, { ...state.scheduling, requests });
                    return null;
                }
                const epoch = state.epoch + 1;
                if (!Number.isSafeInteger(epoch))
                    throw new StoreError("store-corruption", "Shared observation epoch exhausted.");
                const claim = tryClaimDiscovery(ctx, { scope: SHARED_OBSERVATION_SCOPE, hostId: holder, token: String(epoch),
                    expected: state.lease && { hostId: state.lease.holder, token: String(state.epoch) } });
                if (!claim)
                    return null;
                run(ctx, `INSERT INTO coordinator_state (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, EPOCH_KEY, String(epoch));
                writeScheduling(ctx, { epoch, sources, requests: requests.filter(request => !sources.includes(request.source)) });
                return { holder, epoch, expiresAt: claim.updatedAt + LEASE_MS };
            });
        },
        renew(fence, authorized, sources = []) {
            if (!validSources(sources))
                throw new StoreError("validation", "Invalid shared observation sources.");
            return transaction(() => {
                if (authorized() !== true)
                    return null;
                const now = clock(ctx);
                const { lease, scheduling } = read(ctx);
                if (!matches(lease, fence, now))
                    return null;
                // A source advertised by another verified scheduler must get
                // a chance to acquire even with a disjoint writer inventory.
                if (scheduling.requests.some(request => request.expiresAt > now && !sources.includes(request.source)))
                    return null;
                run(ctx, "UPDATE discovery_claims SET updated_at=? WHERE scope=? AND host_id=? AND token=?", now, SHARED_OBSERVATION_SCOPE, fence.holder, String(fence.epoch));
                if (scheduling.epoch !== fence.epoch || scheduling.requests.length
                    || sources.length !== scheduling.sources.length || sources.some(source => !scheduling.sources.includes(source))) {
                    writeScheduling(ctx, { epoch: fence.epoch, sources, requests: [] });
                }
                return { holder: fence.holder, epoch: fence.epoch, expiresAt: now + LEASE_MS };
            });
        },
        release(fence) {
            return transaction(() => {
                const { lease } = read(ctx);
                return lease?.holder === fence.holder && lease.epoch === fence.epoch
                    && releaseDiscoveryClaim(ctx, { scope: SHARED_OBSERVATION_SCOPE, hostId: fence.holder, token: String(fence.epoch) });
            });
        },
        commit(fence, authorized, write) {
            const expired = new Error("Shared observation lease expired during commit");
            try {
                return transaction(() => {
                    if (authorized() !== true || !matches(read(ctx).lease, fence, clock(ctx)))
                        return false;
                    if (write() !== true)
                        throw new StoreError("validation", "Shared observation commit must finish synchronously.");
                    if (!matches(read(ctx).lease, fence, clock(ctx)))
                        throw expired;
                    return true;
                });
            }
            catch (error) {
                if (error === expired)
                    return false;
                throw error;
            }
        },
    };
}
