// @covers subagent-spawn-batch.capacity-admission
// @level unit
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    availableSlots,
    createCapacityGate,
    createLaunchRate,
    withLaunchRate,
    formatCapacityRejectMessage,
} from "../capacity.mjs";
import { planBatchLaunches } from "../batch.mjs";

describe("capacity gate — shared admission accounting", () => {
    it("a Managed parent that consumes every refill yields to a waiting peer", () => {
        let time = 0;
        const reserve = createLaunchRate(() => time);
        for (let i = 0; i < 32; i++) assert.equal(reserve(1, "A"), undefined);
        let a = 0, b = 0;
        for (let i = 0; i < 240; i++) {
            time += 250;
            if (!reserve(3, "A")) a += 3;
            if (!reserve(1, "B")) b++;
        }
        assert.ok(a > 0 && b > 0, JSON.stringify({ a, b }));
        assert.ok(a + b <= 720, "fairness must retain the 12 starts/s aggregate rate");
    });

    for (const parents of [12, 32]) {
        it(`serves all ${parents} continuously retrying Managed parents with six-start batches`, () => {
            let time = 0;
            const reserve = createLaunchRate(() => time);
            assert.equal(reserve(32, "warm"), undefined);
            const starts = Array(parents).fill(0);
            const next = Array(parents).fill(0);
            for (; time < 60_000; time += 250) {
                for (let i = 0; i < parents; i++) {
                    if (time < next[i]) continue;
                    const refusal = reserve(6, `parent-${i}`);
                    if (!refusal) starts[i] += 6;
                    const backoff = refusal ? Number(/Retry after (\d+) ms/.exec(refusal)?.[1]) : 250;
                    assert.ok(backoff >= 250, refusal);
                    next[i] = time + backoff;
                }
            }
            assert.ok(starts.every(count => count > 0), `Managed starts per parent: ${JSON.stringify(starts)}`);
            assert.ok(starts.reduce((sum, count) => sum + count, 0) <= 720, "aggregate refill is at most 12 starts/s");
        });
    }

    it("clears inactive Managed tickets behind an active head without losing its turn", () => {
        let time = 0;
        const reserve = createLaunchRate(() => time);
        assert.equal(reserve(32, "warm"), undefined);
        assert.ok(reserve(6, "head"));
        for (let i = 0; i < 31; i++) assert.ok(reserve(6, `inactive-${i}`));
        time = 250;
        assert.ok(reserve(6, "head"));
        time = 5000;
        assert.ok(reserve(1, "new"), "the active head still has the next turn");
        assert.equal(reserve(6, "head"), undefined);
        assert.ok(reserve(1, "late"), "expired tickets left room for the new parent to queue");
        assert.equal(reserve(1, "new"), undefined);
    });

    it("process-local launch budgets charge failed starts without changing pending slots", () => {
        let now = 0;
        const owner = createCapacityGate(() => 0);
        const charge = createLaunchRate(() => now);
        const gate = withLaunchRate(owner, charge);
        assert.equal(gate.tryReserve(33, 40), false);
        assert.equal(gate.pending, 0);
        assert.equal(gate.tryReserve(33, 6), false, "a capacity refusal cannot spend rate allowance");
        for (let i = 0; i < 32; i++) {
            assert.equal(withLaunchRate(owner, charge).tryReserve(1, 6), true);
            gate.release(1);
        }
        assert.equal(gate.tryReserve(1, 6), false);
        assert.match(gate.refusal, /Retry after 250 ms/);
        assert.equal(gate.pending, 0);
        now = 250;
        assert.equal(gate.tryReserve(4, 6), false, "reject mode cannot take an initial subset");
        assert.equal(gate.tryReserve(3, 6), true);
        gate.release(3);
        assert.equal(gate.tryReserve(1, 6), false, "releasing unspawned capacity must not refund the attempt budget");
    });
    it("availableSlots subtracts both running and pending reservations", () => {
        assert.equal(availableSlots({ runningCount: 1, pendingCount: 1, maxConcurrent: 4 }), 2);
        assert.equal(availableSlots({ runningCount: 4, pendingCount: 0, maxConcurrent: 4 }), 0);
        assert.equal(availableSlots({ runningCount: 0, pendingCount: 2, maxConcurrent: 2 }), 0);
    });

    it("tryReserve is all-or-nothing for the requested count", () => {
        let running = 0;
        const gate = createCapacityGate(() => running);
        assert.equal(gate.tryReserve(2, 2), true);
        assert.equal(gate.pending, 2);
        // Cannot oversubscribe with another reservation while slots are held.
        assert.equal(gate.tryReserve(1, 2), false);
        assert.equal(gate.pending, 2);
    });

    it("commit converts a reservation into a running slot without freeing capacity", () => {
        let running = 0;
        const gate = createCapacityGate(() => running);
        assert.equal(gate.tryReserve(2, 2), true);
        running += 1;
        gate.commit(1);
        assert.equal(gate.pending, 1);
        assert.equal(gate.tryReserve(1, 2), false);
        running += 1;
        gate.commit(1);
        assert.equal(gate.pending, 0);
        assert.equal(running, 2);
        assert.equal(gate.tryReserve(1, 2), false);
    });

    it("release frees capacity for backfill after a pre-spawn failure", () => {
        let running = 1;
        const gate = createCapacityGate(() => running);
        // One free slot.
        assert.equal(gate.tryReserve(1, 2), true);
        // Simulated pre-spawn failure: release without creating a running meta.
        gate.release(1);
        assert.equal(gate.pending, 0);
        // Later job can take the same slot (launch-available backfill).
        assert.equal(gate.tryReserve(1, 2), true);
        running += 1;
        gate.commit(1);
        assert.equal(running, 2);
    });

    it("models reject-mode batch vs interleaved single-spawn without oversubscribe", () => {
        // Counterexample from review: maxConcurrent=2, batch of 2, concurrent single.
        let running = 0;
        const gate = createCapacityGate(() => running);
        const max = 2;

        // Batch admits first and reserves the whole batch.
        assert.equal(gate.tryReserve(2, max), true);

        // Single-spawn interleaves before any batch job commits — must be refused.
        assert.equal(gate.tryReserve(1, max), false);

        // Batch launches job 1 (yield point would be here in async code).
        running += 1;
        gate.commit(1);

        // Single-spawn still must not sneak into the second reserved slot.
        assert.equal(gate.tryReserve(1, max), false);

        // Batch launches job 2.
        running += 1;
        gate.commit(1);

        assert.equal(running, 2);
        assert.equal(gate.pending, 0);
        assert.ok(running <= max, "must never exceed maxConcurrent");
    });

    it("models single-spawn first: reject batch stays all-or-nothing", () => {
        let running = 0;
        const gate = createCapacityGate(() => running);
        const max = 2;

        assert.equal(gate.tryReserve(1, max), true); // single
        // Batch of 2 cannot partially admit into the remaining 1 slot.
        assert.equal(gate.tryReserve(2, max), false);
        running += 1;
        gate.commit(1);
        assert.equal(running, 1);
        assert.equal(gate.pending, 0);
    });

    it("planBatchLaunches reject accounts for pending reservations", () => {
        assert.throws(
            () =>
                planBatchLaunches({
                    jobs: [{ name: "a" }, { name: "b" }],
                    runningCount: 0,
                    pendingCount: 1,
                    maxConcurrent: 2,
                    onCapacity: "reject",
                }),
            /Batch of 2 jobs exceeds available capacity \(1\/2 subagent slots free\)/,
        );
    });

    it("formatCapacityRejectMessage matches planBatchLaunches wording", () => {
        const msg = formatCapacityRejectMessage({
            jobCount: 3,
            runningCount: 2,
            pendingCount: 0,
            maxConcurrent: 4,
        });
        assert.match(msg, /Batch of 3 jobs exceeds available capacity \(2\/4 subagent slots free\)/);
    });
});
