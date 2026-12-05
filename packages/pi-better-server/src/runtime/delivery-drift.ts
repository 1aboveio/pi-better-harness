import { createHash } from "node:crypto";

export interface DeliveryCandidate {
  readonly repository: string;
  readonly pullRequest: number;
  readonly headSha: string;
}

export interface DeliveryDriftBinding {
  /** Effective start of this exact owner, Outcome, and candidate binding. */
  readonly boundAtMs: number;
  readonly owner: {
    readonly workspace: string;
    readonly sessionId?: string;
    readonly branch?: string;
    readonly assignmentId?: string;
  } & ({ readonly sessionId: string } | { readonly assignmentId: string });
  readonly outcome: { readonly revision: string; readonly acceptanceCriterion: string };
  readonly candidate: DeliveryCandidate;
}

interface QueueInstanceObservation {
  readonly candidate: DeliveryCandidate;
  /** Stable across polls and internal CI retries of the same queue admission. */
  readonly instanceId: string;
  readonly queuedAtMs: number;
  readonly observedAtMs: number;
  readonly url: string;
}

interface FailedDequeue extends QueueInstanceObservation {
  readonly state: "checks-failed";
  readonly dequeuedAtMs: number;
  readonly earlierCandidateUrls?: readonly string[];
  readonly finalAttempt: {
    readonly candidateUrl: string;
    readonly candidateSha?: string;
    /** Only jobs exposed by the source snapshot, which may be truncated. */
    readonly reportedFailedJobs: readonly { readonly name: string; readonly url: string }[];
  };
}

export type DeliveryQueueObservation = FailedDequeue | (QueueInstanceObservation & (
  | { readonly state: "running"; readonly lastProgressAtMs: number }
  /** Supersedes a running snapshot when the instance ends for another reason. */
  | { readonly state: "closed" }
));

export interface DeliveryProgressObservation {
  readonly binding: DeliveryDriftBinding;
  readonly advancedAtMs: number;
  readonly observedAtMs: number;
}

export interface DeliveryDriftInput {
  readonly binding: DeliveryDriftBinding;
  readonly asOfMs: number;
  readonly ciFreshForMs: number;
  /** Caller-bounded history. Copies of the same instance version share observedAtMs and the same facts. */
  readonly queue: readonly DeliveryQueueObservation[];
  /** Caller-verified advances toward the acceptance criterion in each observation's binding. */
  readonly progress: readonly DeliveryProgressObservation[];
  readonly notifiedKeys: ReadonlySet<string>;
}

export interface DeliveryDriftReview {
  readonly notificationKey: string;
  readonly snapshot: {
    readonly binding: DeliveryDriftBinding;
    readonly asOfMs: number;
    readonly dequeues: readonly [FailedDequeue, FailedDequeue];
  };
  readonly comparison: {
    readonly testedCommit: "same" | "changed" | "unknown";
    readonly reportedOnlyEarlier: readonly string[];
    readonly reportedOnlyLatest: readonly string[];
    readonly reportedInBoth: readonly string[];
  };
  readonly timingRationale: string;
  readonly draftSteering: string;
  readonly verification: string;
}

function sameCandidate(a: DeliveryCandidate, b: DeliveryCandidate): boolean {
  return a.repository === b.repository && a.pullRequest === b.pullRequest && a.headSha === b.headSha;
}

function bindingKey(binding: DeliveryDriftBinding): string {
  const { owner, outcome, candidate, boundAtMs } = binding;
  return JSON.stringify([candidate.repository, candidate.pullRequest, candidate.headSha, boundAtMs,
    owner.workspace, owner.sessionId, owner.branch, owner.assignmentId, outcome.revision, outcome.acceptanceCriterion]);
}

function isLaterDequeue(a: FailedDequeue, b: FailedDequeue): boolean {
  return a.dequeuedAtMs > b.dequeuedAtMs || (a.dequeuedAtMs === b.dequeuedAtMs && a.instanceId > b.instanceId);
}

function reportedJobNames(dequeue: FailedDequeue): Set<string> {
  return new Set(dequeue.finalAttempt.reportedFailedJobs.map(job => job.name).sort());
}

/** Evaluate only evidence known by asOfMs. The caller retains keys for reviews it actually surfaces. */
export function classifyDeliveryDrift(input: DeliveryDriftInput): DeliveryDriftReview | undefined {
  const { binding, asOfMs } = input;
  if (binding.boundAtMs > asOfMs) return;
  const scope = bindingKey(binding);
  let lastAdvance = -Infinity;
  for (const progress of input.progress) {
    if (progress.observedAtMs <= asOfMs && progress.advancedAtMs <= progress.observedAtMs &&
        progress.advancedAtMs >= binding.boundAtMs && bindingKey(progress.binding) === scope) {
      lastAdvance = Math.max(lastAdvance, progress.advancedAtMs);
    }
  }

  const instances = new Map<string, DeliveryQueueObservation>();
  for (const observation of input.queue) {
    if (observation.observedAtMs > asOfMs || observation.queuedAtMs < binding.boundAtMs ||
        !sameCandidate(observation.candidate, binding.candidate)) continue;
    const previous = instances.get(observation.instanceId);
    if (!previous || observation.observedAtMs > previous.observedAtMs) {
      instances.set(observation.instanceId, observation);
    }
  }

  let earlier: FailedDequeue | undefined;
  let latest: FailedDequeue | undefined;
  let lastCiProgress = -Infinity;
  for (const observation of instances.values()) {
    if (observation.state === "running" && observation.lastProgressAtMs >= observation.queuedAtMs &&
        observation.lastProgressAtMs <= observation.observedAtMs) {
      lastCiProgress = Math.max(lastCiProgress, observation.lastProgressAtMs);
    }
    if (observation.state !== "checks-failed" || observation.dequeuedAtMs <= lastAdvance ||
        observation.dequeuedAtMs < observation.queuedAtMs || observation.dequeuedAtMs > observation.observedAtMs) continue;
    if (!latest || isLaterDequeue(observation, latest)) {
      earlier = latest;
      latest = observation;
    } else if (!earlier || isLaterDequeue(observation, earlier)) {
      earlier = observation;
    }
  }
  if (!earlier || !latest) return;
  if (asOfMs - lastCiProgress <= input.ciFreshForMs) return;

  const earlierJobs = reportedJobNames(earlier);
  const latestJobs = reportedJobNames(latest);
  const earlierSha = earlier.finalAttempt.candidateSha;
  const latestSha = latest.finalAttempt.candidateSha;
  // A new admission, draft PR, or job URL alone does not change the advice. Key on the
  // latest failure evidence so rolling the comparison window cannot resend that evidence.
  const notificationKey = createHash("sha256")
    .update(JSON.stringify([scope, latestSha, [...latestJobs]]))
    .digest("hex");
  if (input.notifiedKeys.has(notificationKey)) return;

  const comparison: DeliveryDriftReview["comparison"] = {
    testedCommit: earlierSha && latestSha ? (earlierSha === latestSha ? "same" : "changed") : "unknown",
    reportedOnlyEarlier: [...earlierJobs].filter(job => !latestJobs.has(job)),
    reportedOnlyLatest: [...latestJobs].filter(job => !earlierJobs.has(job)),
    reportedInBoth: [...latestJobs].filter(job => earlierJobs.has(job)),
  };
  const { repository, pullRequest, headSha } = binding.candidate;
  const target = `${repository}#${pullRequest} at ${headSha}`;
  const jobContext = comparison.reportedOnlyEarlier.length || comparison.reportedOnlyLatest.length
    ? "The final attempts reported different failed job sets."
    : "The final attempts reported the same failed job names.";
  const commitContext = comparison.testedCommit === "changed" ? " Check what changed between the tested merge commits." : "";
  const verification = `Record the tested candidate and first failing step from each dequeue with job links, then attach a targeted check result for the Outcome criterion (${binding.outcome.acceptanceCriterion}).`;

  return {
    notificationKey,
    snapshot: { binding, asOfMs, dequeues: [earlier, latest] },
    comparison,
    timingRationale: `${target} was dequeued twice for failed checks without a verified advance toward the Outcome. ${jobContext}`,
    draftSteering: `Before requeueing ${target}, compare the final tested candidates (${earlier.finalAttempt.candidateUrl}, ${latest.finalAttempt.candidateUrl}) and the first failing steps in their linked jobs. ${jobContext}${commitContext} ${verification}`,
    verification,
  };
}
