import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openStore, type SupervisorReviewDraft } from "../../operation-coordinator/index.ts";
import { supervisorReviewControl } from "../src/runtime/supervisor-review-control.ts";
import { acceptSupervisorConsoleGrant, prepareSupervisorConsoleGrant } from "../src/runtime/supervisor-console-admission.ts";

const owner = { kind: "parent-session", workspace: "/work", sessionId: "owner-session", branchId: "bound-branch" } as const;
const evidence = {
  revision: "queue-evidence-a", capturedAt: 1_000, summary: "Compare the two queue candidates.", links: [],
};
const draft: SupervisorReviewDraft = {
  owner, evidence, outcomeRevision: "outcome-a", scenario: "delivery-drift", subject: "owner/repo#42",
  reason: "Repeated dequeue", originalText: "Check both jobs.", verification: "Find the first failed step in each job.",
};

test("Console grants are single-use and bound to the request and daemon incarnation", t => {
  const root = mkdtempSync(join(tmpdir(), "pi-console-grant-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const payload = { op: "confirm", reviewId: "review-a", editedText: "Exact approved text.\n" };
  const grant = prepareSupervisorConsoleGrant(root, "daemon-a", payload);
  t.after(grant.close);
  const accept = (instance: string, request: unknown) => acceptSupervisorConsoleGrant(root, instance, grant.authority, request);
  assert.throws(() => accept("daemon-b", payload), /authenticated local Web Console/);
  assert.throws(() => accept("daemon-a", { ...payload, editedText: "Substituted text." }), /authenticated local Web Console/);
  assert.deepEqual(accept("daemon-a", payload), payload);
  assert.throws(() => accept("daemon-a", payload), /authenticated local Web Console/);
});

test("Console operations use trusted review ownership and independently persist ratings, decisions and missed events", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-supervisor-console-"));
  const store = openStore({ path: join(root, "state.sqlite") });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const reviews = store.supervisorReviews();
  let current: { evidenceRevision: string; outcomeRevision: string } | undefined;
  const event = { sessionId: owner.sessionId, branchAnchor: owner.branchId, eventId: "watch-a", at: new Date(evidence.capturedAt).toISOString() };
  const control = supervisorReviewControl(reviews, {
    current: () => current,
    event: sessionId => sessionId === owner.sessionId ? { display: event, source: { ...draft, reason: "Missed delivery drift" } } : undefined,
  });
  const { record } = reviews.recordReview(draft);
  const read = { reviewId: record.id };
  const decision = { ...read, expectedRevision: record.revision, evidenceRevision: record.evidenceRevision };
  const listed = await control.handle({ op: "list" });
  assert.ok(listed && "pendingCount" in listed);
  assert.equal(listed.pendingCount, 1);
  const opened = await control.handle({ op: "open", ...read });
  assert.ok(opened && "readAt" in opened && opened.readAt !== null);
  const rated = await control.handle({ op: "rate", ...read, timing: "too_late" });
  assert.ok(rated && "timing" in rated);
  assert.equal(rated.timing, "too_late");
  assert.equal(rated.advice, null);
  assert.deepEqual(reviews.listPendingDeliveries(), []);
  await assert.rejects(control.handle({ op: "confirm", ...decision }), /cannot verify/);
  assert.equal(reviews.get(record)?.decision, "pending");
  current = record;
  const edited = { op: "confirm", ...decision, editedText: "  Compare the first failing steps.\n", owner: { ...owner, sessionId: "wrong-session" } };
  const confirmed = await control.handle(edited);
  assert.ok(confirmed && "approvedText" in confirmed);
  assert.equal(confirmed.approvedText, edited.editedText);
  assert.equal(confirmed.draft, draft.originalText);
  assert.equal(confirmed.delivery, "pending");
  assert.equal(reviews.listPendingDeliveries()[0]?.owner.sessionId, owner.sessionId);
  assert.deepEqual(await control.handle(edited), confirmed);
  assert.equal(reviews.listPendingDeliveries().length, 1);

  const dismiss = reviews.recordReview({ ...draft, evidence: { ...evidence, revision: "queue-evidence-b" } }).record;
  await control.handle({ op: "dismiss", reviewId: dismiss.id, expectedRevision: dismiss.revision });
  assert.equal(reviews.get(dismiss)?.decision, "dismissed");
  assert.equal(reviews.listPendingDeliveries().length, 1);

  const stale = reviews.recordReview({ ...draft, evidence: { ...evidence, revision: "queue-evidence-c" } }).record;
  assert.ok(current);
  const refreshed = await control.handle({ op: "confirm", reviewId: stale.id, expectedRevision: stale.revision, evidenceRevision: stale.evidenceRevision });
  assert.ok(refreshed && "decision" in refreshed);
  assert.equal(refreshed.decision, "stale");
  assert.equal(reviews.listPendingDeliveries().length, 1);

  await assert.rejects(control.handle({ ...event, eventId: "forged-event", op: "missed" }), /observed event changed/);
  const missed = await control.handle({ ...event, op: "missed" });
  assert.ok(missed && "kind" in missed);
  assert.equal(missed.kind, "missed-trigger");
  assert.deepEqual(await control.handle({ ...event, op: "missed" }), missed);
});
