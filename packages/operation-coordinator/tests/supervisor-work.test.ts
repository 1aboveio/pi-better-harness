import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { openStore } from "../index.ts";
import { cleanupHarnesses, createHarness } from "./support.ts";

test("durable Supervisor work fences a replaced claimant and accounts for the entire chain", t => {
    t.after(cleanupHarnesses);
    const h = createHarness();
    let now = 50_000;
    const first = h.reopen({ now: () => now });
    const scope = { workspace: "/work", sessionId: "one" };
    const event = first.supervisorEvents().record(scope, {
        id: "stall", at: now, branch: "branch", evidenceEntryId: "observation-entry", subjectId: "subject", trigger: "repeated-read", outcome: "revision",
        outcomeRevision: "revision", evidenceRevision: "observation", settingsRevision: "selected", evidence: "Repeated reads",
        timing: "Idle", gate: { source: "Rule", result: "review", reason: "Investigate repeated reads" },
    })!;
    const q = first.supervisorWork();
    assert.deepEqual(q.enqueue(event, "/session.jsonl", "subject"), q.enqueue(event, "/session.jsonl", "subject"));
    const host = openStore({ path: h.path, now: () => now });
    const other = host.supervisorWork();
    const old = q.claim("old")!;
    assert.equal(other.claim("new"), undefined);
    const rootAttempt = q.reserve(old, "branch")!;
    const launch = { runId: "run-1", attemptId: "attempt-1", launchEpoch: 4 };
    const links = { targetLog: { ...scope, branchId: "branch", entryId: "branch" },
        investigationLog: { workspace: scope.workspace, sessionId: "native-worker-session" } };
    assert.ok(q.recordLaunch(old, rootAttempt.slot, launch, links));
    now += 7_000;
    assert.ok(q.renew(old));
    now += 4_000;
    assert.equal(other.claim("new"), undefined, "renewal extends a live lease");
    now += 6_000;
    const replacement = other.claim("new")!;
    assert.equal(replacement.id, old.id);
    assert.deepEqual(other.attempt(replacement)?.launch, launch);
    const observed = host.supervisorEvents().get(scope, event.id)!;
    assert.deepEqual(observed.targetLog, { ...scope, branchId: "observation-entry", entryId: "observation-entry" });
    assert.deepEqual(observed.investigation?.targetLog, links.targetLog);
    assert.deepEqual(observed.investigation?.investigationLog, links.investigationLog);
    assert.equal(host.supervisorEvents().get({ ...scope, sessionId: "unrelated" }, event.id), undefined);
    const result: Parameters<typeof q.accept>[1] = { version: 1, status: "accepted", ...launch, ...links, decision: {
        disposition: "no-action", summary: "Check for progress later", evidence: [],
        followUp: { earliestAt: now + 1_000, reason: "Build is still pending", question: "Did the build finish?", evidence: [] },
    } };
    assert.equal(q.accept(old, result, false), undefined);
    const accepted = other.accept(replacement, result, false)!;
    assert.equal(accepted.work?.status, "ran");
    assert.deepEqual(accepted.investigation?.investigationLog, links.investigationLog);
    assert.equal(other.accept(replacement, result, false), undefined);
    const child = accepted.nextCheck!;
    assert.equal(child.due, now + 1_000);
    host.close();

    const reopened = h.reopen({ now: () => now });
    const recovered = reopened.supervisorWork();
    assert.equal(recovered.claim("offline-before-due"), undefined);
    now = child.due;
    const due = recovered.claim("offline-after-due")!;
    assert.equal(due.id, child.id);
    assert.equal(due.question, "Did the build finish?");
    const retry = recovered.reserve(due, "new-leaf")!;
    assert.ok(recovered.recordLaunch(due, retry.slot, { runId: "interrupted", attemptId: "interrupted" }));
    const last = recovered.reserve(due, "new-leaf", retry.slot)!;
    assert.ok(recovered.recordLaunch(due, last.slot, { runId: "run-3", attemptId: "attempt-3" }));
    const final = recovered.accept(due, { ...result, runId: "run-3", attemptId: "attempt-3" }, false)!;
    assert.equal(final.work?.status, "ran");
    assert.equal(final.nextCheck?.status, "cancelled");
    assert.match(final.nextCheck!.detail!, /budget exhausted/);
    assert.equal(recovered.nextAt(), undefined);
    assert.equal(reopened.supervisorEvents().get(scope, event.id)?.nextCheck?.status, "ran");
});

test("a newer finding retires an outstanding check without launching unrelated work", t => {
    t.after(cleanupHarnesses);
    for (const peers of [1, 16]) {
        const h = createHarness();
        let now = 20_000;
        const store = h.reopen({ now: () => now });
        const queue = store.supervisorWork(), events = store.supervisorEvents();
        const scope = { workspace: "/work", sessionId: "task" };
        const observation = {
            at: now, branch: "branch", subjectId: "subject", trigger: "repeated-read", outcome: "scope", outcomeRevision: "scope",
            evidenceRevision: "observation", settingsRevision: "selected", evidence: "Waiting for the build", timing: "Idle",
            gate: { source: "Rule", result: "review" as const, reason: "Investigate build progress" },
        };
        const first = events.record(scope, { ...observation, id: "first" })!;
        queue.enqueue(first, "/task.jsonl", "subject");
        const root = queue.claim("host")!;
        const attempt = queue.reserve(root, "branch")!;
        const launch = { runId: "original", attemptId: "original" };
        queue.recordLaunch(root, attempt.slot, launch);
        const result = { version: 1 as const, ...launch, status: "accepted" as const, decision: {
            disposition: "no-action" as const, summary: "Wait for the build", evidence: [],
        } };
        const due = now + 60_000;
        const next = queue.accept(root, { ...result, decision: { ...result.decision,
            followUp: { earliestAt: due, reason: "Build is pending", question: "Did it finish?", evidence: [] } } }, false)!.nextCheck!;
        for (let index = 0; index < peers; index++) {
            events.record({ ...scope, sessionId: `unrelated-${index}` }, { ...observation, id: `peer-${index}` });
        }
        const newer = events.record(scope, { ...observation, id: "newer", evidenceRevision: "build-completed" })!;
        events.startInvestigation(newer, { ...result, status: "running" });
        events.acceptInvestigation(newer, { ...result, decision: { ...result.decision, summary: "The build finished" } }, "subject", false);
        now = due;
        const started = performance.now();
        const stale = queue.claim("host")!;
        assert.equal(stale.id, next.id);
        assert.equal(queue.check(stale), "superseded");
        assert.equal(queue.reserve(stale, "branch"), undefined);
        assert.equal(queue.finish(stale, "cancelled", "A newer finding superseded this question")?.work?.status, "cancelled");
        assert.equal(queue.nextAt(), undefined);
        t.diagnostic(`${peers} unrelated owners: 1 due claim, 0 reservations, 0 launches, ${(performance.now() - started).toFixed(2)} ms locally`);
    }
});

test("a newer scoped finding fences queued and launched immediate work across reopen", t => {
    t.after(cleanupHarnesses);
    const h = createHarness();
    let now = 20_000;
    const store = h.reopen({ now: () => now });
    const events = store.supervisorEvents(), queue = store.supervisorWork();
    const scope = { workspace: "/work", sessionId: "session" };
    const event = (id: string, revision = "scope") => events.record(scope, {
        id, at: now, branch: "leaf", subjectId: "subject", trigger: "repeated-read", outcome: revision,
        outcomeRevision: revision, evidenceRevision: id, settingsRevision: "selected", evidence: id,
        timing: "Idle", gate: { source: "Rule", result: "review", reason: "Check evidence" },
    })!;
    const result = (id: string) => ({ version: 1 as const, status: "accepted" as const, runId: id, attemptId: id,
        decision: { disposition: "no-action" as const, summary: "Build finished", evidence: [] } });
    const saveFinding = (row: ReturnType<typeof event>) => {
        const decision = result(row.id);
        events.startInvestigation(row, { ...decision, status: "running" });
        assert.equal(events.acceptInvestigation(row, decision, row.subjectId, false).investigation?.status, "accepted");
    };

    const earlier = event("earlier");
    const queued = event("queued"), launched = event("launched");
    queue.enqueue(queued, "/owner.jsonl", queued.subjectId);
    queue.enqueue(launched, "/owner.jsonl", launched.subjectId);
    saveFinding(event("other-scope", "different-revision"));
    const inflight = queue.claim("original", launched.id)!;
    assert.equal(queue.check(inflight), "current");
    const attempt = queue.reserve(inflight, "leaf")!;
    assert.ok(queue.recordLaunch(inflight, attempt.slot, result("worker")));

    saveFinding(event("newer"));
    saveFinding(earlier);
    assert.equal(queue.check(inflight), "superseded");
    assert.equal(queue.accept(inflight, result("worker"), false), undefined);

    const reopened = h.reopen({ now: () => now });
    const recovered = reopened.supervisorWork();
    now += 10_000;
    const beforeLaunch = recovered.claim("replacement", queued.id)!;
    assert.equal(recovered.check(beforeLaunch), "superseded");
    assert.equal(recovered.reserve(beforeLaunch, "leaf"), undefined);
    assert.deepEqual(recovered.attempts(queued.id), []);
    const afterLaunch = recovered.claim("replacement", launched.id)!;
    assert.equal(recovered.attempt(afterLaunch)?.launch?.runId, "worker");
    assert.equal(recovered.accept(afterLaunch, result("worker"), false), undefined);
    const saved = reopened.supervisorEvents().get(scope, launched.id)!;
    assert.equal(saved.investigation?.status, "running");
    assert.equal(saved.reviewId, null);
    assert.equal(saved.nextCheck, undefined);
});
