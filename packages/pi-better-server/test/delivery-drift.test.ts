import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  classifyDeliveryDrift,
  type DeliveryDriftBinding,
  type DeliveryDriftInput,
  type DeliveryQueueObservation,
} from "../src/runtime/delivery-drift.ts";

const binding: DeliveryDriftBinding = {
  boundAtMs: 100,
  owner: { workspace: "/workspace", sessionId: "owner", branch: "feature", assignmentId: "delivery" },
  outcome: { revision: "2", acceptanceCriterion: "Pass the required queue checks" },
  candidate: { repository: "example/project", pullRequest: 42, headSha: "head-a" },
};

function failed(instanceId: string, dequeuedAtMs: number, jobs: string[], candidateSha?: string) {
  const url = `https://example.test/queue/${instanceId}`;
  return {
    state: "checks-failed",
    candidate: binding.candidate,
    instanceId,
    queuedAtMs: dequeuedAtMs - 10,
    dequeuedAtMs,
    observedAtMs: dequeuedAtMs + 1,
    url,
    finalAttempt: {
      candidateUrl: `${url}/draft`,
      candidateSha,
      reportedFailedJobs: jobs.map(name => ({ name, url: `${url}/jobs/${name}` })),
    },
  } as const satisfies DeliveryQueueObservation;
}

const first = failed("a", 120, ["lint", "integration"], "tested-a");
const second = failed("b", 150, ["lint", "integration"], "tested-a");

function evaluate(overrides: Partial<DeliveryDriftInput> = {}) {
  return classifyDeliveryDrift({
    binding,
    asOfMs: 200,
    ciFreshForMs: 10,
    queue: [first, second],
    progress: [],
    notifiedKeys: new Set(),
    ...overrides,
  });
}

test("counts distinct terminal admissions for the exact PR head within the binding", () => {
  const newDraftInSameAdmission = {
    ...first,
    observedAtMs: 125,
    finalAttempt: second.finalAttempt,
  };
  assert.equal(evaluate({ queue: [first, newDraftInSameAdmission, first] }), undefined);
  for (const candidate of [
    { ...binding.candidate, headSha: "head-b" },
    { ...binding.candidate, pullRequest: 43 },
    { ...binding.candidate, repository: "example/other" },
  ]) {
    assert.equal(evaluate({ queue: [first, { ...second, candidate }] }), undefined);
  }
  assert.equal(evaluate({ binding: { ...binding, boundAtMs: 130 } }), undefined);
  assert.equal(evaluate({ asOfMs: second.dequeuedAtMs }), undefined);
  const review = evaluate({ queue: [second, first, first] });
  assert.ok(review);
  assert.deepEqual(review.snapshot.dequeues.map(event => event.instanceId), ["a", "b"]);
});

test("fresh running CI holds the review until progress expires or the admission closes", () => {
  const running = {
    state: "running",
    candidate: binding.candidate,
    instanceId: "c",
    queuedAtMs: 170,
    lastProgressAtMs: 195,
    observedAtMs: 196,
    url: "https://example.test/runs/c",
  } as const satisfies DeliveryQueueObservation;
  assert.equal(evaluate({ queue: [first, second, running] }), undefined);
  assert.ok(evaluate({ queue: [first, second, running], asOfMs: 206 }));
  const unrelated = { ...running, candidate: { ...binding.candidate, headSha: "head-b" } };
  assert.ok(evaluate({ queue: [first, second, unrelated] }));
  const closed = { ...running, state: "closed", observedAtMs: 198 } as const;
  assert.ok(evaluate({ queue: [closed, first, running, second] }));
});

test("only known progress for the bound owner and Outcome breaks the pattern", () => {
  const advance = { binding, advancedAtMs: 135, observedAtMs: 138 };
  assert.equal(evaluate({ progress: [advance] }), undefined);
  assert.ok(evaluate({ progress: [advance], queue: [first, second, failed("c", 180, ["lint"])] }));
  const future = { ...advance, observedAtMs: 201 };
  const otherOwner = { ...binding, owner: { ...binding.owner, sessionId: "other" } };
  const oldOutcome = { ...binding, outcome: { ...binding.outcome, revision: "1" } };
  const otherCriterion = { ...binding, outcome: { ...binding.outcome, acceptanceCriterion: "Update the docs" } };
  assert.ok(evaluate({ progress: [future, ...[otherOwner, oldOutcome, otherCriterion].map(binding => ({ ...advance, binding }))] }));
});

test("coalesces equivalent failures and can surface changed job or tested commit evidence", () => {
  const review = evaluate();
  assert.ok(review);
  const notifiedKeys = new Set([review.notificationKey]);
  const equivalent = failed("c", 175, ["integration", "lint", "lint"], "tested-a");
  assert.equal(evaluate({ queue: [equivalent, first, second], notifiedKeys }), undefined);

  const newJob = failed("c", 175, ["lint", "build"], "tested-a");
  const jobReview = evaluate({ queue: [first, second, newJob], notifiedKeys });
  assert.ok(jobReview);
  assert.deepEqual(jobReview.comparison, {
    testedCommit: "same",
    reportedOnlyEarlier: ["integration"],
    reportedOnlyLatest: ["build"],
    reportedInBoth: ["lint"],
  });
  notifiedKeys.add(jobReview.notificationKey);
  assert.equal(evaluate({ queue: [newJob, second, first], notifiedKeys }), undefined);

  const newTestedCommit = failed("d", 190, ["lint", "build"], "tested-b");
  const commitReview = evaluate({ queue: [first, second, newJob, newTestedCommit], notifiedKeys });
  assert.ok(commitReview);
  assert.equal(commitReview.comparison.testedCommit, "changed");
  assert.match(commitReview.draftSteering, /what changed between the tested merge commits/);
});

const fmm = "https://github.com/1aboveio/fmm-express";
const fmmBinding: DeliveryDriftBinding = {
  // The linked queue snapshots establish the PR and head. The owner and Outcome binding is synthetic.
  boundAtMs: Date.parse("2026-12-05T04:43:00Z"),
  owner: { workspace: "/replay/fmm-express", sessionId: "fmm-replay" },
  outcome: { revision: "fixture-1", acceptanceCriterion: "Pass the Android queue gates for FMM #3074" },
  candidate: { repository: "1aboveio/fmm-express", pullRequest: 3074, headSha: "a8eb5d9" },
};

function fmmJob(run: string, job: string, name: string) {
  return { name, url: `${fmm}/actions/runs/${run}/job/${job}` };
}

// Replay the terminal facts in the two #1046 sources. Keep a representative subset
// of linked jobs from each final attempt. Omit later edits and follow-up requeue links.
const fmmDequeues = [
  {
    state: "checks-failed",
    candidate: fmmBinding.candidate,
    instanceId: "7433450218",
    queuedAtMs: Date.parse("2026-12-05T04:43:01.902Z"),
    dequeuedAtMs: Date.parse("2026-12-05T06:34:20.263Z"),
    observedAtMs: Date.parse("2026-12-05T06:34:21Z"),
    url: `${fmm}/pull/3074#issuecomment-7433450218`,
    earlierCandidateUrls: [`${fmm}/pull/3159`],
    finalAttempt: {
      candidateUrl: `${fmm}/pull/3160`,
      reportedFailedJobs: [
        fmmJob("47484500682", "145579030490", "Android gate (charge)"),
        fmmJob("47484500682", "145566864475", "Android workers / Android direct Maestro case (login-notice, direct-maestro, business/login, business/recovery-proc... / android-foundation-lanes"),
        fmmJob("47484500682", "145566864500", "Android workers / Android direct Maestro case (void, direct-maestro, business/void) / android-foundation-lanes"),
      ],
    },
  },
  {
    state: "checks-failed",
    candidate: fmmBinding.candidate,
    instanceId: "7435295698",
    queuedAtMs: Date.parse("2026-12-05T07:05:17.035Z"),
    dequeuedAtMs: Date.parse("2026-12-05T08:58:30.729Z"),
    observedAtMs: Date.parse("2026-12-05T08:58:32Z"),
    url: `${fmm}/pull/3074#issuecomment-7435295698`,
    earlierCandidateUrls: [`${fmm}/pull/3161`],
    finalAttempt: {
      candidateUrl: `${fmm}/pull/3162`,
      reportedFailedJobs: [
        fmmJob("47497330799", "145617198115", "Android gate (charge)"),
        fmmJob("47497330799", "145607891558", "Android workers / Android direct Maestro case (profile, direct-maestro, business/profile-expiry, business/profile-r... / android-foundation-lanes"),
        fmmJob("47497330799", "145612713875", "Android workers / Android direct Maestro case (remaining, direct-maestro, business/refund, calculator/accessibility... / android-foundation-lanes"),
      ],
    },
  },
] as const satisfies readonly DeliveryQueueObservation[];

test("replays FMM #3074 in observation time and produces one actionable review", () => {
  const notifiedKeys = new Set<string>();
  const replay = (asOfMs: number, queue: readonly DeliveryQueueObservation[] = fmmDequeues) =>
    evaluate({ binding: fmmBinding, asOfMs, queue, notifiedKeys });
  assert.equal(replay(fmmDequeues[0].observedAtMs), undefined);
  assert.equal(replay(fmmDequeues[1].dequeuedAtMs), undefined);
  const review = replay(fmmDequeues[1].observedAtMs);
  assert.ok(review);
  assert.equal(review.snapshot.binding.owner.sessionId, "fmm-replay");
  assert.deepEqual(review.snapshot.dequeues.map(event => event.url), [
    `${fmm}/pull/3074#issuecomment-7433450218`,
    `${fmm}/pull/3074#issuecomment-7435295698`,
  ]);
  assert.equal(review.comparison.testedCommit, "unknown");
  assert.deepEqual(review.comparison.reportedInBoth, ["Android gate (charge)"]);
  assert.match(review.comparison.reportedOnlyEarlier.join("\n"), /login-notice.*\n.*\(void,/);
  assert.match(review.comparison.reportedOnlyLatest.join("\n"), /\(profile,.*\n.*\(remaining,/);
  assert.match(review.timingRationale, /a8eb5d9.*dequeued twice.*different failed job sets/);
  assert.match(review.draftSteering, /Before requeueing .*\/pull\/3160.*\/pull\/3162.*first failing steps/);
  assert.match(review.verification, /job links.*targeted check result.*Pass the Android queue gates/);

  notifiedKeys.add(review.notificationKey);
  assert.equal(replay(fmmDequeues[1].observedAtMs + 1000, [...fmmDequeues, ...fmmDequeues]), undefined);
});
