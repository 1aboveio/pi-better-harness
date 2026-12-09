import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { openStore, SCHEMA_VERSION, type SupervisorReviewDraft, type SupervisorReviewAction } from "../index.ts";
import { PENDING_SUPERVISOR_OWNER_FROM } from "../src/supervisor-reviews.ts";
import type { SupervisorInvestigation, SupervisorObservation } from "../src/supervisor-events.ts";
import { cleanupHarnesses, createHarness, expectStoreError, registerOperation, workerOwner, otherWorkerOwner } from "./support.ts";

const owner = { ...workerOwner, assignmentId: "assignment-1046" };
const current = { outcomeRevision: "outcome-v1", evidenceRevision: "candidate-v1" };
const draft: SupervisorReviewDraft = {
    owner,
    scenario: "delivery-drift",
    subject: "owner/repo#42",
    outcomeRevision: current.outcomeRevision,
    evidence: {
        revision: current.evidenceRevision,
        capturedAt: 800,
        summary: "Two queue attempts failed on the same head.\nCompare the candidate jobs before requeueing.",
        links: ["https://github.com/owner/repo/actions/runs/1"],
    },
    reason: "Repeated dequeue on the same head",
    originalText: "  Compare the failing candidate jobs.\nVerify the suspected cause.\n",
    verification: "A fresh check on the candidate reproduces the failure.",
};
const confirm = {
    action: "confirm",
    expectedReviewRevision: 1,
    expectedEvidenceRevision: draft.evidence.revision,
    current,
} satisfies SupervisorReviewAction;

function setup(t: TestContext) {
    const h = createHarness();
    let time = 1_000;
    const reopen = () => h.reopen({ now: () => time++ }).supervisorReviews();
    const reviews = reopen();
    t.after(() => { h.closeStore(); cleanupHarnesses(); });
    return { h, reviews, reopen };
}

test("owner filters page observations and recover event, diagnosis, confirmation and receipt changes from SQLite", t => {
    const { h } = setup(t);
    let store = h.reopen();
    let events = store.supervisorEvents();
    const scope = { workspace: owner.workspace, sessionId: "event-owner" };
    const row = (id: string, result: SupervisorObservation["gate"]["result"] = "review"): SupervisorObservation => ({
        id, trigger: "repeated-read", at: 800, branch: "branch-1", outcome: "outcome-1", outcomeRevision: "outcome-1/user-1",
        settingsRevision: "settings-1", evidenceRevision: `evidence-${id}`, evidence: "Identical read arguments and output.",
        timing: "Three matching reads crossed the interval.", gate: { source: "Rule", result, reason: "Fixed observation" },
    });
    for (let i = 0; i < 34; i++) events.record(scope, row(`saved-${i}`));
    events.record(scope, row("suppressed", "suppressed"));
    const filter = { ...scope, trigger: "repeated-read", result: "review" };
    const first = events.page(filter, {});
    assert.deepEqual(first.events.map(event => event.id), Array.from({ length: 32 }, (_, i) => `saved-${33 - i}`));
    assert.deepEqual(events.page(filter, { before: first.nextCursor }).events.map(event => event.id), ["saved-1", "saved-0"]);
    const queryDb = new DatabaseSync(h.path, { readOnly: true });
    t.after(() => queryDb.close());
    const replayPlan = queryDb.prepare(`EXPLAIN QUERY PLAN SELECT e.id FROM supervisor_event_changes source
        CROSS JOIN supervisor_events e ON e.seq = source.event_seq
        WHERE source.workspace = ? AND source.session_id = ? AND source.trigger_type = ? AND source.result = ? AND source.seq > ?
        ORDER BY source.seq LIMIT ?`);
    const requestPlan = queryDb.prepare(`EXPLAIN QUERY PLAN SELECT * FROM supervisor_events
        WHERE workspace = ? AND session_id = ? AND requested = 1 AND seq > ? ORDER BY seq LIMIT 16`);
    for (const count of [1, 16]) {
        for (let i = 0; i < count; i++) {
            const foreign = events.record({ ...scope, sessionId: `unrelated-${i}` }, row(`unrelated-${count}-${i}`))!;
            events.request(foreign);
        }
        const before = events.page(filter, {}).cursor;
        const observed = events.record(scope, row(`observation-${count}`))!;
        assert.equal(events.page(filter, { after: before }).events[0]?.id, observed.id);
        assert.equal(events.page(filter, { after: before }).events.length, 1);
        const plan = replayPlan.all(scope.workspace, scope.sessionId, filter.trigger, filter.result, before, 33).map(row => String(row.detail));
        assert.match(plan.join("\n"), /SEARCH source .*workspace=\? AND session_id=\? AND trigger_type=\? AND result=\? AND seq>\?/);
        assert.match(plan.join("\n"), /SEARCH e USING INTEGER PRIMARY KEY/);
        for (const after of [0, observed.sequence]) {
            assert.match(String(requestPlan.get(scope.workspace, scope.sessionId, after)?.detail),
                /SEARCH supervisor_events USING INDEX supervisor_events_requested \(workspace=\? AND session_id=\? AND seq>\?\)/);
        }
    }
    const missed = events.reportMissed(events.get(scope, "saved-0")!);
    assert.equal(events.reportMissed(missed).missedId, missed.missedId);
    assert.equal(events.get({ ...scope, sessionId: "unrelated-0" }, "saved-0"), undefined);
    const event = events.get(scope, "observation-16")!;
    events.diagnose(event, "No advice");
    events.request(event);
    assert.deepEqual(events.requested(scope).map(row => row.id), [event.id]);
    const draft = events.diagnose(event, "Draft ready", { originalText: "Compare the new state.", verification: "A new stage is visible." });
    const reviews = store.supervisorReviews();
    const review = reviews.getById(draft.reviewId!)!;
    const confirmed = reviews.decide(review, { action: "confirm", expectedReviewRevision: 1, expectedEvidenceRevision: event.evidenceRevision, current: review });
    assert.equal(confirmed.delivery?.receipt, null);
    assert.ok(reviews.claimDelivery(confirmed.delivery!, review).started);
    reviews.recordDeliveryReceipt(confirmed.delivery!, { deliveryId: confirmed.delivery!.deliveryId, recipient: review.owner,
        approvedText: review.originalText!, entryId: "recipient-entry", deliveredAt: Date.now() });
    store = h.reopen();
    events = store.supervisorEvents();
    const catchUp = events.page(filter, { after: first.cursor });
    assert.equal(catchUp.hasMore, false);
    assert.deepEqual(catchUp.events.map(row => row.id), ["observation-1", "observation-16", "saved-0"]);
    assert.equal(store.supervisorReviews().getById(draft.reviewId!)?.delivery?.receipt?.entryId, "recipient-entry");
    assert.deepEqual(events.page(filter, { after: catchUp.cursor }).events, []);
});

test("a committed finding survives interruption before review publication and replays once", t => {
    const { h } = setup(t);
    let store = h.reopen();
    const events = store.supervisorEvents();
    const subject = events.record({ workspace: owner.workspace, sessionId: "investigated-session" }, {
        id: "repeated-read-event", trigger: "repeated-read", at: 800, branch: "instruction-branch",
        outcome: "task", outcomeRevision: "task-revision", settingsRevision: "opted-in", evidenceRevision: "repeated-reads",
        evidence: "The owner repeatedly read archived build data.", timing: "Three matching reads crossed the stall interval.",
        gate: { source: "Rule", result: "review", reason: "Repeated reads" },
    })!;
    const steering = { text: "Check the current build.", intervention: "scope-review" as const,
        expectedResult: "A current build ID.", verification: "Compare the ID with the active build map." };
    const result: SupervisorInvestigation = { version: 1, runId: "run", attemptId: "attempt", status: "accepted",
        decision: { disposition: "propose-steering", summary: "The archive is stale.", evidence: ["build-map"], steering },
        evidence: [{ id: "build-map", source: "file", target: "build-map.txt", excerpt: "Current build B179" }] };
    const scope = { workspace: subject.workspace, sessionId: subject.sessionId, subjectId: "build-task", branch: subject.branch };
    events.startInvestigation(subject, { version: 1, runId: result.runId, attemptId: result.attemptId, status: "running" });
    assert.equal(events.acceptInvestigation(subject, { ...result, attemptId: "older" }, scope.subjectId, true).investigation?.status, "running");
    events.acceptInvestigation(subject, result, scope.subjectId, true);
    assert.equal(store.supervisorReviews().countPending(), 0);

    store = h.reopen();
    const restarted = store.supervisorEvents();
    const [finding] = restarted.history(scope).events;
    assert.deepEqual([finding!.outcomeRevision, finding!.evidenceRevision], ["task-revision", "repeated-reads"]);
    assert.deepEqual(finding!.investigation, result);
    assert.deepEqual(restarted.pendingInvestigationReviews().map(row => row.id), [subject.id]);
    // A conflicting retry of the same attempt cannot rewrite the committed decision or its review intent.
    restarted.acceptInvestigation(subject, { ...result, decision: { ...result.decision!, summary: "Conflicting replay" } }, "other-task", false);
    const published = restarted.publishInvestigationReview(scope, subject.id)!;
    assert.ok(published.reviewId);
    assert.deepEqual(published.investigation, result);
    assert.deepEqual(restarted.history(scope).events.map(row => row.id), [subject.id]);
    assert.deepEqual(restarted.pendingInvestigationReviews(), []);
    const reviews = store.supervisorReviews();
    const review = reviews.getById(published.reviewId)!;
    const approvedText = "Read current-build.txt and record the build ID.";
    const approved = reviews.decide(review, { action: "confirm", expectedReviewRevision: review.revision,
        expectedEvidenceRevision: review.evidenceRevision, current: review, approvedText });
    assert.ok(reviews.claimDelivery(approved.delivery!, review).started);
    const receipted = reviews.recordDeliveryReceipt(approved.delivery!, { deliveryId: approved.delivery!.deliveryId, recipient: review.owner,
        approvedText, entryId: "steering-entry", deliveredAt: Date.now() });

    store = h.reopen();
    assert.equal(store.supervisorEvents().publishInvestigationReview(scope, subject.id)?.reviewId, published.reviewId);
    assert.deepEqual(store.supervisorReviews().list().map(review => review.id), [published.reviewId]);
    const restored = store.supervisorReviews().getById(published.reviewId)!;
    assert.deepEqual([restored.originalText, restored.delivery?.approvedText, restored.delivery?.receipt],
        [steering.text, approvedText, receipted.receipt]);
});

test("persists read, independent feedback, dismissal and missed triggers in history", (t) => {
    const { reviews, reopen } = setup(t);
    const { record } = reviews.recordReview(draft);
    assert.equal(record.openedAt, null);
    assert.equal(record.timing, null);
    assert.equal(record.advice, null);
    assert.equal(reviews.listPendingDeliveries().length, 0);
    const opened = reviews.open(record);
    assert.equal(opened.openedAt, 1_001);
    assert.deepEqual(reviews.open(record), opened);
    const timing = reviews.rate(record, { timing: "too-late" });
    assert.equal(timing.advice, null);
    const advice = reviews.rate(record, { advice: "reject" });
    assert.equal(advice.timing, "too-late");
    assert.equal(advice.timingRatedAt, timing.timingRatedAt);
    const cleared = reviews.rate(record, { timing: null });
    assert.equal(cleared.timing, null);
    assert.equal(cleared.advice, "reject");
    assert.equal(cleared.revision, record.revision);
    assert.equal(reviews.listPendingDeliveries().length, 0);

    const dismiss = { action: "dismiss", expectedReviewRevision: 1, expectedEvidenceRevision: current.evidenceRevision } as const;
    const dismissed = reviews.decide(record, dismiss);
    assert.equal(dismissed.decision, "dismissed");
    assert.equal(dismissed.deliveryStatus, null);
    assert.deepEqual(reviews.decide(record, dismiss), dismissed);
    const missed = reviews.recordMissedTrigger(draft).record;
    assert.equal(missed.kind, "missed-trigger");
    assert.equal(missed.evidence.capturedAt, 800);
    assert.equal(missed.originalText, null);
    assert.equal(missed.decision, null);
    expectStoreError(() => reviews.decide(missed, confirm), "review-state");

    const restarted = reopen();
    assert.deepEqual(restarted.get(record), dismissed);
    assert.deepEqual(restarted.get(missed), missed);
    assert.equal(restarted.recordMissedTrigger(draft).created, false);
    assert.deepEqual(restarted.list({ owner }).map(({ id }) => id), [missed.id, record.id]);
    assert.deepEqual(restarted.list({ owner, before: missed.sequence, limit: 1 }).map(({ id }) => id), [record.id]);
    assert.equal(restarted.countPending(), 0);
    assert.deepEqual(restarted.listPendingDeliveries(), []);
});

test("handoff progress requires the read in the delivered approval", t => {
    const { h } = setup(t);
    const store = h.reopen();
    const events = store.supervisorEvents();
    const reviews = store.supervisorReviews();
    const cases = [
        { edit: undefined, expected: "docs/capability.md" },
        { edit: "Read docs/replacement.md only.", expected: "docs/replacement.md" },
        { edit: "Read `docs/replacement.md`.", expected: "docs/replacement.md" },
        { edit: "Check whether docs/capability.md should be read.", expected: undefined },
        { edit: "Read docs/capability.md and export the data.", expected: undefined },
        { edit: "Read docs/../private.md only.", expected: undefined },
    ];
    for (const [index, { edit, expected }] of cases.entries()) {
        const scope = { workspace: owner.workspace, sessionId: `event-owner-${index}` };
        const row = events.record(scope, { id: `handoff-${index}`, trigger: "blocker-handoff", at: 800, branch: "branch-1",
            outcome: current.outcomeRevision, outcomeRevision: current.outcomeRevision, settingsRevision: "settings-1",
            evidenceRevision: current.evidenceRevision, evidence: "The grant is unknown.", timing: "Terminal report",
            gate: { source: "Rule", result: "review", reason: "Unverified handoff" }, verificationPath: "docs/capability.md" })!;
        const diagnosed = events.diagnose(row, "Draft ready", { originalText: "Read docs/capability.md to check the grant.", verification: "Read the documentation." });
        const review = reviews.getById(diagnosed.reviewId!)!;
        const delivery = reviews.decide(review, { ...confirm, approvedText: edit }).delivery!;
        const receipt = "recipient-entry";
        assert.equal(events.progressTarget(diagnosed, delivery.deliveryId, receipt), undefined, "confirmation alone cannot verify progress");
        assert.equal(reviews.claimDelivery(delivery, current).started, true);
        const deliveredAt = Date.now();
        reviews.recordDeliveryReceipt(delivery, { deliveryId: delivery.deliveryId, recipient: review.owner,
            approvedText: delivery.approvedText, entryId: receipt, deliveredAt });
        const progress = { entryId: "read-entry", at: deliveredAt + 1 };
        assert.equal(events.progressTarget(diagnosed, delivery.deliveryId, receipt), expected, edit);
        const wrongPath = expected === "docs/capability.md" ? "docs/replacement.md" : "docs/capability.md";
        assert.equal(events.recordProgress(diagnosed, delivery.deliveryId, receipt, wrongPath, progress)?.progress, undefined, edit);
        if (!expected) continue;
        assert.equal(events.recordProgress(diagnosed, delivery.deliveryId, "wrong-receipt", expected, progress)?.progress, undefined);
        assert.equal(events.recordProgress(diagnosed, delivery.deliveryId, receipt, expected, { ...progress, at: deliveredAt - 1 })?.progress, undefined);
        assert.deepEqual(events.recordProgress(diagnosed, delivery.deliveryId, receipt, expected, progress)?.progress, progress);
    }
});

test("coalesces stable evidence and uses an indexed pending list for the exact owner", (t) => {
    const { h, reviews } = setup(t);
    const first = reviews.recordReview(draft).record;
    const duplicate = reviews.recordReview({ ...draft, originalText: "Another model response for the same evidence" });
    assert.deepEqual(duplicate, { created: false, record: first });
    const other = reviews.recordReview({ ...draft, owner: otherWorkerOwner }).record;
    const next = reviews.recordReview({ ...draft, evidence: { ...draft.evidence, revision: "candidate-v2" } }).record;
    reviews.invalidate(first, { ...current, evidenceRevision: "candidate-v2" });
    assert.equal(reviews.recordReview(draft).record.decision, "stale");
    assert.equal(reviews.countPending(), 2);
    assert.equal(reviews.countPending(owner), 1);
    assert.deepEqual(reviews.list({ owner, pendingOnly: true }).map(({ id }) => id), [next.id]);
    assert.deepEqual(reviews.list({ owner: otherWorkerOwner, pendingOnly: true }).map(({ id }) => id), [other.id]);
    const db = new DatabaseSync(h.path, { readOnly: true });
    try {
        const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT r.seq, r.reason ${PENDING_SUPERVISOR_OWNER_FROM}
            AND r.seq < ? ORDER BY r.seq DESC LIMIT ?`)
            .all(JSON.stringify(first.owner), next.sequence + 1, 64);
        assert.ok(plan.some((step) => String(step.detail).includes("USING INDEX supervisor_pending_owner")), JSON.stringify(plan));
    } finally {
        db.close();
    }
});

test("confirmation persists the exact original or edited text once across restart", (t) => {
    const { reviews, reopen } = setup(t);
    const record = reviews.recordReview(draft).record;
    const edited = "  Inspect worker A.\r\n\tVerify the merge candidate.\n";
    const action = { ...confirm, approvedText: edited };
    const decided = reviews.decide(record, action);
    assert.equal(decided.decision, "confirmed");
    assert.equal(decided.deliveryStatus, "pending");
    assert.equal(decided.delivery?.approvedText, edited);
    assert.equal(decided.originalText, draft.originalText);
    assert.deepEqual(decided.evidence, draft.evidence);

    const afterRestart = reopen();
    assert.deepEqual(afterRestart.get(record), decided);
    assert.deepEqual(afterRestart.decide(record, action), decided);
    assert.deepEqual(afterRestart.listPendingDeliveries(), [decided.delivery]);
    assert.equal(afterRestart.countPending(), 0);
    expectStoreError(() => afterRestart.decide(record, { ...action, approvedText: "Different edit" }), "stale-review");
    const second = afterRestart.recordReview({ ...draft, subject: "owner/repo#43" }).record;
    const asWritten = afterRestart.decide(second, confirm).delivery!;
    assert.equal(asWritten.approvedText, draft.originalText);
    assert.notEqual(asWritten.deliveryId, decided.delivery?.deliveryId);
    assert.deepEqual(afterRestart.listPendingDeliveries({ after: decided.sequence, limit: 1 }), [asWritten]);
});

test("a model draft fences old confirmations and preserves the fallback after it was opened", (t) => {
    const { reviews } = setup(t);
    const generated = { reason: "Compare the tested commits", originalText: "Isolate the changed job.", verification: "Record the first failing step." };
    const unopened = reviews.recordReview(draft).record;
    const finalized = reviews.finalizeUnopenedDraft(unopened, unopened.revision, generated);
    expectStoreError(() => reviews.decide(unopened, confirm), "stale-review");
    assert.equal(reviews.decide(finalized, { ...confirm, expectedReviewRevision: finalized.revision }).delivery!.approvedText, generated.originalText);

    const opened = reviews.open(reviews.recordReview({ ...draft, subject: "owner/repo#93" }).record);
    assert.deepEqual(reviews.finalizeUnopenedDraft(opened, opened.revision, generated), opened);
    assert.equal(reviews.decide(opened, confirm).delivery!.approvedText, draft.originalText);
});

test("expected revisions fence stale tabs and fresh scope checks persist supersession", (t) => {
    const { reviews, reopen } = setup(t);
    const record = reviews.recordReview(draft).record;
    expectStoreError(() => reviews.decide(record, { ...confirm, expectedReviewRevision: 2 }), "stale-review");
    expectStoreError(() => reviews.decide(record, { ...confirm, expectedEvidenceRevision: "older-evidence" }), "stale-evidence");
    assert.deepEqual(reviews.get(record), record);

    const obsolete = reviews.decide(record, { ...confirm, current: { ...current, outcomeRevision: "outcome-v2" } });
    assert.equal(obsolete.decision, "stale");
    assert.equal(obsolete.delivery, null);
    const next = reviews.recordReview({ ...draft, subject: "owner/repo#43" }).record;
    const pending = reviews.decide(next, confirm).delivery!;
    const attempt = reviews.startDeliveryAttempt(pending, { attemptId: "attempt-1", current: { ...current, evidenceRevision: "candidate-v2" } });
    assert.equal(attempt.started, false);
    assert.equal(attempt.delivery.attempts, 0);
    assert.equal(attempt.delivery.status, "stale");

    const restarted = reopen();
    assert.equal(restarted.get(next)?.decision, "confirmed");
    assert.equal(restarted.get(next)?.deliveryStatus, "stale");
    assert.deepEqual(restarted.get(record), obsolete);
    assert.deepEqual(restarted.listPendingDeliveries(), []);
});

test("enqueue failure rolls back confirmation and the original request can retry", (t) => {
    const { h, reviews } = setup(t);
    const record = reviews.recordReview(draft).record;
    const db = new DatabaseSync(h.path);
    try {
        db.exec(`CREATE TRIGGER reject_test_enqueue BEFORE INSERT ON supervisor_review_deliveries
            BEGIN SELECT RAISE(ABORT, 'injected dispatch enqueue failure'); END`);
        assert.throws(() => reviews.decide(record, confirm), /injected dispatch enqueue failure/);
        assert.deepEqual(reviews.get(record), record);
        assert.deepEqual(reviews.listPendingDeliveries(), []);
        db.exec("DROP TRIGGER reject_test_enqueue");
        assert.equal(reviews.decide(record, confirm).deliveryStatus, "pending");
    } finally {
        db.close();
    }
});

test("concurrent confirmations through separate SQLite writers commit one dispatch", { timeout: 10_000 }, async (t) => {
    const { h, reviews } = setup(t);
    const ref = reviews.recordReview(draft).record;
    const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const workers = ["Edit from tab one", "Edit from tab two"].map((approvedText) =>
        new Worker(new URL("./fixtures/supervisor-confirm.ts", import.meta.url), {
            workerData: { path: h.path, gate, ref, action: { ...confirm, approvedText } },
        }));
    try {
        const ready = await Promise.all(workers.map((worker) => once(worker, "message")));
        assert.deepEqual(ready, [["ready"], ["ready"]]);
        const completed = Promise.all(workers.map((worker) => once(worker, "message")));
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        const results = (await completed).map(([result]) => result);
        assert.equal(results.filter(({ code }) => code === "stale-review").length, 1);
        const winner = results.find(({ delivery }) => delivery);
        assert.ok(winner);
        assert.deepEqual(reviews.listPendingDeliveries(), [winner.delivery]);
        assert.equal(reviews.get(ref)?.revision, 2);
        assert.equal(reviews.get(ref)?.originalText, draft.originalText);
    } finally {
        await Promise.all(workers.map((worker) => worker.terminate()));
    }
});

test("a lost acknowledgement is recovered by a verified matching recipient receipt", (t) => {
    const { reviews, reopen } = setup(t);
    const record = reviews.recordReview(draft).record;
    const dispatch = reviews.decide(record, confirm).delivery!;
    const evidence = { recipient: owner, entryId: "durable-message-entry", deliveryId: dispatch.deliveryId,
        approvedText: dispatch.approvedText, deliveredAt: 1_002 };
    expectStoreError(() => reviews.recordDeliveryReceipt(dispatch, evidence), "review-state");
    const attempted = reviews.startDeliveryAttempt(dispatch, { attemptId: "attempt-1", current });
    assert.equal(attempted.started, true);
    assert.equal(attempted.delivery.status, "pending");
    assert.equal(attempted.delivery.receipt, null);

    const restarted = reopen();
    assert.deepEqual(restarted.listPendingDeliveries(), [attempted.delivery]);
    assert.deepEqual(restarted.startDeliveryAttempt(dispatch, { attemptId: "attempt-1", current }), { started: false, delivery: attempted.delivery });
    const recorded = restarted.recordDeliveryReceipt(dispatch, evidence);
    assert.equal(recorded.status, "delivered");
    assert.equal(recorded.receipt?.entryId, evidence.entryId);
    assert.equal(recorded.receipt?.deliveredAt, evidence.deliveredAt);
    assert.equal(recorded.attempts, 1);
    assert.deepEqual(restarted.listPendingDeliveries(), []);

    const again = reopen();
    assert.deepEqual(again.recordDeliveryReceipt(dispatch, evidence), recorded);
    expectStoreError(() => again.recordDeliveryReceipt(dispatch, { ...evidence, entryId: "another-message" }), "request-conflict");
    assert.equal(again.startDeliveryAttempt(dispatch, { attemptId: "attempt-2", current }).started, false);
    assert.equal(again.get(record)?.deliveryStatus, "delivered");
});

test("wrong owner or mismatched recipient evidence cannot mutate a review or mark it delivered", (t) => {
    const { reviews } = setup(t);
    const record = reviews.recordReview(draft).record;
    const foreign = { id: record.id, owner: otherWorkerOwner };
    expectStoreError(() => reviews.get(foreign), "foreign-owner");
    expectStoreError(() => reviews.open(foreign), "foreign-owner");
    expectStoreError(() => reviews.rate(foreign, { timing: "right-time" }), "foreign-owner");
    expectStoreError(() => reviews.decide(foreign, confirm), "foreign-owner");
    expectStoreError(() => reviews.decide({ id: record.id, owner: { ...owner, assignmentId: "other-assignment" } }, confirm), "foreign-owner");
    assert.deepEqual(reviews.get(record), record);
    const dispatch = reviews.decide(record, confirm).delivery!;
    expectStoreError(() => reviews.startDeliveryAttempt({ ...dispatch, ...foreign }, { attemptId: "attempt-1", current }), "foreign-owner");
    reviews.startDeliveryAttempt(dispatch, { attemptId: "attempt-1", current });
    const evidence = { recipient: owner, entryId: "durable-message-entry", deliveryId: dispatch.deliveryId,
        approvedText: dispatch.approvedText, deliveredAt: 1_005 };
    expectStoreError(() => reviews.recordDeliveryReceipt(dispatch, { ...evidence, recipient: otherWorkerOwner }), "foreign-owner");
    expectStoreError(() => reviews.recordDeliveryReceipt(dispatch, { ...evidence, deliveryId: "different-delivery" }), "request-conflict");
    expectStoreError(() => reviews.recordDeliveryReceipt(dispatch, { ...evidence, approvedText: "A diagnostic receipt" }), "request-conflict");
    assert.equal(reviews.get(record)?.delivery?.receipt, null);
    assert.equal(reviews.get(record)?.deliveryStatus, "pending");
});

test("the production claim is never granted again after an unproven send", (t) => {
    const { h, reviews, reopen } = setup(t);
    const dispatch = reviews.decide(reviews.recordReview(draft).record, confirm).delivery!;
    const peer = openStore({ path: h.path });
    try {
        assert.equal(reviews.claimDelivery(dispatch, current, "original-writer").started, true);
        assert.equal(peer.supervisorReviews().claimDelivery(dispatch, current, "live-peer").started, false);
    } finally { peer.close(); }

    const restarted = reopen();
    assert.equal(restarted.claimDelivery(dispatch, current, "replacement-writer").started, false);
    assert.equal(restarted.startDeliveryAttempt(dispatch, { attemptId: "another-attempt", current }).started, false);
    const pending = restarted.get(dispatch)?.delivery;
    assert.equal(pending?.attempts, 1);
    assert.equal(pending?.status, "pending");
    assert.equal(pending?.receipt, null);
});

test("only the exact unreceipted claim can be released by the claiming writer", (t) => {
    const { h, reviews, reopen } = setup(t);
    const dispatch = reviews.decide(reviews.recordReview(draft).record, confirm).delivery!;
    const writerId = "original-writer";
    const first = reviews.claimDelivery(dispatch, current, writerId);
    assert.ok(first.claimId);
    const fence = { claimId: first.claimId, writerId };
    assert.equal(reviews.releaseUnsentDeliveryClaim(dispatch, { ...fence, writerId: "replacement-writer" }), false);
    assert.equal(reviews.releaseUnsentDeliveryClaim(dispatch, fence), true);

    const restarted = reopen();
    assert.deepEqual(restarted.get(dispatch)?.delivery, dispatch);
    const second = restarted.claimDelivery(dispatch, current, writerId);
    assert.ok(second.claimId);
    assert.equal(restarted.releaseUnsentDeliveryClaim(dispatch, fence), false);
    assert.equal(restarted.get(dispatch)?.delivery?.attempts, 1);
    restarted.recordDeliveryReceipt(dispatch, { recipient: owner, entryId: "native-entry", deliveryId: dispatch.deliveryId,
        approvedText: dispatch.approvedText, deliveredAt: 1_010 });
    assert.equal(restarted.releaseUnsentDeliveryClaim(dispatch, { claimId: second.claimId, writerId }), false);
    assert.equal(h.store.supervisorReviews().get(dispatch)?.delivery?.receipt?.entryId, "native-entry");
});

test("a replacement writer recovers only an unarmed steering reservation", t => {
    const { reviews, reopen } = setup(t);
    const dispatch = reviews.decide(reviews.recordReview(draft).record, confirm).delivery!;
    const original = reviews.claimDelivery(dispatch, current, "first-writer", true);
    assert.ok(original.claimId);
    assert.equal(reviews.recoverSteeringReservation(dispatch, "first-writer").delivery?.attempts, 1);

    const replacement = reopen();
    assert.deepEqual(replacement.recoverSteeringReservation(dispatch, "replacement-writer").delivery, dispatch);
    assert.equal(replacement.armSteeringClaim(dispatch, { claimId: original.claimId, writerId: "first-writer" }), undefined);
    const reserved = replacement.claimDelivery(dispatch, current, "replacement-writer", true);
    assert.ok(reserved.claimId);
    assert.ok(replacement.armSteeringClaim(dispatch, { claimId: reserved.claimId, writerId: "replacement-writer" }));

    const afterHandoff = reopen();
    const unresolved = afterHandoff.recoverSteeringReservation(dispatch, "third-writer").delivery;
    assert.equal(unresolved?.deliveryId, dispatch.deliveryId);
    assert.equal(unresolved?.attempts, 1);
    assert.equal(unresolved?.receipt, null);
    assert.equal(afterHandoff.claimDelivery(dispatch, current, "third-writer").started, false);
});

test("superseding evidence stops retries and preserves a verified prior handoff", (t) => {
    const { reviews } = setup(t);
    const dispatch = reviews.decide(reviews.recordReview(draft).record, confirm).delivery!;
    reviews.startDeliveryAttempt(dispatch, { attemptId: "attempt-1", current });
    assert.equal(reviews.startDeliveryAttempt(dispatch, { attemptId: "attempt-2", current }).delivery.attempts, 2);
    const stale = reviews.invalidate(dispatch, { ...current, evidenceRevision: "candidate-v2" });
    assert.equal(stale.deliveryStatus, "stale");
    assert.equal(reviews.startDeliveryAttempt(dispatch, { attemptId: "attempt-3", current }).started, false);
    const receipt = reviews.recordDeliveryReceipt(dispatch, { recipient: owner, entryId: "older-message",
        deliveryId: dispatch.deliveryId, approvedText: dispatch.approvedText, deliveredAt: 1_003 });
    assert.equal(receipt.status, "delivered");
    assert.equal(receipt.staleAt, stale.delivery?.staleAt);
    assert.deepEqual(reviews.listPendingDeliveries(), []);
});

test("installs the additive schema on an existing coordinator database", (t) => {
    const { h, reopen } = setup(t);
    const existing = registerOperation(h.store).operation;
    h.closeStore();
    const db = new DatabaseSync(h.path);
    try {
        db.exec("DROP TABLE supervisor_delivery_claims; DROP TABLE supervisor_review_attempts; DROP TABLE supervisor_review_deliveries; DROP TABLE supervisor_reviews");
    } finally {
        db.close();
    }
    const migrated = reopen();
    assert.equal(h.store.schemaVersion, SCHEMA_VERSION);
    assert.deepEqual(h.store.getOperation(existing.operationId), existing);
    assert.equal(migrated.recordReview(draft).created, true);
    expectStoreError(() => migrated.recordReview({ ...draft, evidence: { ...draft.evidence, links: Array(17).fill("ref") } }), "validation");
    expectStoreError(() => migrated.recordReview({ ...draft, originalText: " ".repeat(8193) }), "validation");
    assert.equal(migrated.countPending(), 1);
});

test("the recipient revision follows committed enqueues from compatible writers", t => {
    const { h, reviews, reopen } = setup(t);
    const recipient = { workspace: join(owner.workspace, 'quoted"path'), sessionId: "recipient" };
    const parent = { ...recipient, kind: "parent-session" as const };
    const first = reviews.recordReview({ ...draft, owner: parent }).record;
    const second = reviews.recordReview({ ...draft, owner: parent, subject: "owner/repo#43" }).record;
    const legacy = new DatabaseSync(h.path);
    t.after(() => legacy.close());
    legacy.exec("DROP TRIGGER supervisor_recipient_enqueue");
    const enqueue = (review: typeof first) => {
        legacy.prepare("UPDATE supervisor_reviews SET decision = 'confirmed' WHERE seq = ?").run(review.sequence);
        legacy.prepare(`INSERT INTO supervisor_review_deliveries (review_seq, delivery_id, approved_text, status, queued_at)
            VALUES (?, ?, 'Approved advice', 'pending', 1000)`).run(review.sequence, review.id);
    };
    enqueue(second);
    const reader = reopen();
    assert.deepEqual(reader.recipientDeliveries(recipient).map(review => review.id), [second.id]);
    assert.equal(reader.recipientRevision(recipient), 0);

    legacy.exec("BEGIN IMMEDIATE");
    enqueue(first);
    assert.equal(reader.recipientRevision(recipient), 0);
    legacy.exec("ROLLBACK");
    assert.equal(reader.recipientRevision(recipient), 0);
    legacy.exec("BEGIN IMMEDIATE");
    enqueue(first);
    legacy.exec("COMMIT");
    assert.equal(reader.recipientRevision(recipient), 1, "confirming an older review advances the recipient revision");
    assert.equal(reader.recipientRevision({ ...recipient, workspace: owner.workspace }), 0);
    assert.equal(reader.recipientRevision({ ...recipient, sessionId: "other" }), 0);
    const assignment = reader.recordReview({ ...draft, owner: { ...parent, assignmentId: "assignment" } }).record;
    reader.decide(assignment, confirm);
    registerOperation(h.store);
    assert.equal(reader.recipientRevision(recipient), 1);
    assert.deepEqual(reader.recipientDeliveries(recipient).map(review => review.id), [first.id, second.id]);
});

test("opening an earlier review journal keeps its outstanding claim fenced", (t) => {
    const { h, reviews, reopen } = setup(t);
    const dispatch = reviews.decide(reviews.recordReview(draft).record, confirm).delivery!;
    assert.equal(reviews.claimDelivery(dispatch, current).started, true);
    h.closeStore();
    const db = new DatabaseSync(h.path);
    try { db.exec("DROP TABLE supervisor_delivery_claims"); } finally { db.close(); }

    const restarted = reopen();
    assert.equal(restarted.releaseUnsentDeliveryClaim(dispatch, { claimId: dispatch.deliveryId, writerId: "new-writer" }), false);
    assert.equal(restarted.claimDelivery(dispatch, current, "new-writer").started, false);
    assert.equal(restarted.get(dispatch)?.delivery?.attempts, 1);
});
