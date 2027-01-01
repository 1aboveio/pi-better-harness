// Generated fixed launch domain from packages/pi-better-subagents/capacity.mjs. Do not edit directly.
/**
 * Shared capacity admission for subagent_spawn and subagent_spawn_batch.
 *
 * Running metas alone are not enough: between "admit" and "writeMeta" an
 * async yield can let another spawn oversubscribe maxConcurrent. This gate
 * keeps in-process pending reservations that count against the same cap for
 * every spawn path in the parent process.
 *
 * Contract:
 *   - tryReserve(n) is all-or-nothing for n slots.
 *   - commit(n) after a run becomes "running" (pending → running).
 *   - release(n) after a pre-spawn failure (pending freed for backfill).
 *   - available = max(0, maxConcurrent - running - pending).
 */
/**
 * Free slots after subtracting durable running metas and in-flight reservations.
 */
export function availableSlots({ runningCount, pendingCount = 0, maxConcurrent }) {
    return Math.max(0, maxConcurrent - runningCount - pendingCount);
}
/**
 * Error text for reject-mode whole-batch capacity failure. Kept identical to
 * planBatchLaunches so callers can throw without re-planning.
 */
export function formatCapacityRejectMessage({ jobCount, runningCount, pendingCount = 0, maxConcurrent, }) {
    const available = availableSlots({ runningCount, pendingCount, maxConcurrent });
    return (`Batch of ${jobCount} jobs exceeds available capacity ` +
        `(${available}/${maxConcurrent} subagent slots free). ` +
        'Stop some runs or set onCapacity to "launch-available".');
}
/**
 * Process-local capacity gate. One instance is shared by single-spawn and
 * batch-spawn so reservations cannot race each other inside the parent.
 *
 * @param {() => number} countRunning durable running metas owned by this parent
 */
export function createCapacityGate(countRunning) {
    let pending = 0;
    return {
        get pending() {
            return pending;
        },
        /**
         * Reserve `count` slots atomically against current running+pending.
         * Returns false without mutating state when capacity is insufficient.
         */
        tryReserve(count, maxConcurrent) {
            if (count <= 0)
                return true;
            const available = availableSlots({
                runningCount: countRunning(),
                pendingCount: pending,
                maxConcurrent,
            });
            if (count > available)
                return false;
            pending += count;
            return true;
        },
        /** Convert reserved slots into durable running occupancy. */
        commit(count = 1) {
            if (count <= 0)
                return;
            if (count > pending) {
                throw new Error(`capacity commit(${count}) exceeds pending reservations (${pending})`);
            }
            pending -= count;
        },
        /** Free reserved slots that never became a running run (pre-spawn failure). */
        release(count = 1) {
            if (count <= 0)
                return;
            if (count > pending) {
                throw new Error(`capacity release(${count}) exceeds pending reservations (${pending})`);
            }
            pending -= count;
        },
    };
}
/** Process-local peers do not share the Embedded journal or its retry queue. */
export function createLaunchRate(now = () => performance.now()) {
    const burst = 32;
    const startsPerSecond = 12;
    let sampled = now();
    let balance = burst * 1000;
    const waiting = new Map();
    // Direct has one caller. Managed supplies the verified parent identity.
    return (count, parent = undefined) => {
        if (count <= 0)
            return;
        if (count > burst)
            return `Subagent launch rate capacity is ${burst} starts per batch. Reduce the batch size.`;
        const time = Math.max(sampled, now());
        balance = Math.min(burst * 1000, balance + (time - sampled) * startsPerSecond);
        sampled = time;
        const needed = count * 1000;
        for (const [owner, expires] of waiting) {
            if (expires <= time)
                waiting.delete(owner);
        }
        const first = waiting.keys().next().value;
        if ((first === undefined || first === parent) && balance >= needed) {
            balance -= needed;
            waiting.delete(parent);
            return;
        }
        // Updating an existing Map entry renews its inactivity deadline in place.
        if (parent !== undefined && (waiting.has(parent) || waiting.size < 32))
            waiting.set(parent, time + 5000);
        const backoff = Math.max(250, Math.ceil((needed - balance) / startsPerSecond));
        return `Subagent launch rate capacity reached. Retry after ${backoff} ms.`;
    };
}
export function withLaunchRate(gate, charge) {
    let refusal;
    return {
        get pending() { return gate.pending; },
        get refusal() { return refusal; },
        tryReserve(count, cap) {
            refusal = undefined;
            if (!gate.tryReserve(count, cap))
                return false;
            refusal = charge(count);
            if (!refusal)
                return true;
            gate.release(count);
            return false;
        },
        commit: gate.commit,
        release: gate.release,
    };
}
/** Singleton used by the extension so single and batch tools share one ledger. */
let sharedGate;
/**
 * Return the process-wide gate, creating it with `countRunning` on first use.
 * Tests may call `_resetSharedCapacityGateForTests` between cases.
 */
export function getSharedCapacityGate(countRunning) {
    if (!sharedGate) {
        sharedGate = createCapacityGate(countRunning);
    }
    return sharedGate;
}
/** Server centralization retains each original process/start capacity domain. */
export function createOwnerCapacityGates(countOwner) {
    const gates = new Map();
    return owner => {
        const key = JSON.stringify([owner.pid, owner.start]);
        if (!gates.has(key)) {
            const captured = { pid: owner.pid, start: owner.start };
            gates.set(key, createCapacityGate(() => countOwner(captured)));
        }
        return gates.get(key);
    };
}
/** Test-only: drop the singleton so a suite starts from a clean ledger. */
export function _resetSharedCapacityGateForTests() {
    sharedGate = undefined;
}
