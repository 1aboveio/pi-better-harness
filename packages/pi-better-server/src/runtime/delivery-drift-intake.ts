import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { SupervisorReviewDraft, SupervisorReviewSource } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import type { OperationRecord, OwnerIdentity } from "../../../operation-coordinator/src/types.ts";
import type { ForegroundSandboxPolicy } from "../../../pi-better-background-tasks/src/sandbox.ts";
import type { SupervisorInspection } from "../../../pi-better-background-tasks/src/supervisor/types.ts";
import { classifyDeliveryDrift, type DeliveryDriftBinding, type DeliveryQueueObservation } from "./delivery-drift.ts";
import { deliveryWatchMaxAgeMs, deliveryWatchMaxStdout, deliveryWatchTarget, exactHead, parseDeliveryWatchTerminal, type DeliveryWatchTarget } from "./delivery-watch-terminal.ts";
import { reviewRevision } from "./supervisor-admission.ts";
import { isPrivateRuntimePath } from "./windows-native.ts";
// @ts-expect-error Generated canonical native grant validation.
import { canonicalSupervisorSessionFile } from "./domain/background-service/managed-authority.domain.mjs";
// @ts-expect-error Generated canonical private atomic writer.
import { writeTextAtomic } from "./domain/background/supervisor/store.mjs";

export const deliveryDriftScenario = "delivery-drift";
const historyLimit = 8;
const maxHistoryBytes = 96 * 1024;
const maxEventBytes = 16 * 1024;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/;
type FailedDequeue = Extract<DeliveryQueueObservation, { state: "checks-failed" }>;
type ReviewOwner = OwnerIdentity & { assignmentId?: string | null };
type TrackedOwner = ReviewOwner & { branchId: string };
interface ReviewRevision { outcomeRevision: string; evidenceRevision: string }
interface ReviewSource {
  owner: ReviewOwner;
  scenario: string;
  subject: string;
  outcomeRevision: string;
  evidence: { capturedAt: number };
}
interface ReviewWriter {
  recordReview(draft: SupervisorReviewDraft): unknown;
}
interface Capture {
  version: 1;
  operationId: string;
  target: DeliveryWatchTarget;
  owner: TrackedOwner;
  outcome: DeliveryDriftBinding["outcome"];
  outcomeAt: number;
  settings: string;
  supervisorSessionFile?: string;
  /** Null records a watch admitted without a policy publisher. Old captures omit the field. */
  backgroundPolicy?: ForegroundSandboxPolicy | null;
}
interface DeliveryDriftEvent {
  display: { sessionId: string; branchAnchor: string; eventId: string; at: string };
  source: SupervisorReviewSource;
}
interface History {
  launch: Capture;
  /** The most recent watch invalidates the last observation until it resolves. */
  settled: boolean;
  queue: FailedDequeue[];
  advance?: { advancedAtMs: number; observedAtMs: number };
  current?: { evidenceRevision: string; admissionId: string; batchHead: string; head: string; observedAtMs: number };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function scopePath(root: string, owner: OwnerIdentity, target: DeliveryWatchTarget): string {
  return join(root, "supervisor-delivery-drift-v1", `${digest([owner.workspace, owner.sessionId, target.repository, target.pullRequest])}.json`);
}

function readExactFile(path: string, max: number, expectedBytes?: number, privateFile = false): string | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > max || expectedBytes !== undefined && info.size !== expectedBytes
        || privateFile && !isPrivateRuntimePath(path, info)) return;
    const result = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < result.length) {
      const read = readSync(fd, result, offset, result.length - offset, offset);
      if (!read) return;
      offset += read;
    }
    if (fstatSync(fd).size === info.size) return result.toString("utf8");
  } finally { closeSync(fd); }
}

function readHistory(path: string): History | undefined {
  try {
    const input = readExactFile(path, maxHistoryBytes, undefined, true);
    if (!input) return;
    const state = JSON.parse(input) as History;
    if (state.launch?.version === 1 && Array.isArray(state.queue) && state.queue.length <= historyLimit) return state;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function subjectOf(target: DeliveryWatchTarget): string {
  return `${target.repository}#${target.pullRequest}`;
}

function captureForReview(root: string, review: Pick<ReviewSource, "owner" | "scenario" | "subject">): Capture | undefined {
  if (review.scenario !== deliveryDriftScenario || review.owner.kind !== "parent-session") return;
  const [repo, pr] = review.subject.split("#", 2);
  const target = deliveryWatchTarget(repo, Number(pr));
  if (!target || subjectOf(target) !== review.subject) return;
  try {
    const capture = readHistory(scopePath(root, review.owner, target))?.launch;
    if (!capture || subjectOf(capture.target) !== review.subject) return;
    const { owner } = capture;
    if (owner.kind !== review.owner.kind || owner.workspace !== review.owner.workspace || owner.sessionId !== review.owner.sessionId
        || owner.branchId !== review.owner.branchId || (owner.goalId ?? null) !== (review.owner.goalId ?? null)
        || (owner.assignmentId ?? null) !== (review.owner.assignmentId ?? null)) return;
    return capture;
  } catch { /* Unreadable evidence cannot supply authority. */ }
}

/** Resolve only the native file bound to the review's exact owner and subject. */
export function deliveryDriftSessionFile(root: string, review: Pick<ReviewSource, "owner" | "scenario" | "subject">): string | undefined {
  const path = captureForReview(root, review)?.supervisorSessionFile;
  if (path && canonicalSupervisorSessionFile(path) === path) return path;
}

export function deliveryDriftBackgroundPolicy(root: string, review: Pick<ReviewSource, "owner" | "scenario" | "subject" | "outcomeRevision">,
  settings: string): ForegroundSandboxPolicy | null | undefined {
  const capture = captureForReview(root, review);
  if (capture?.settings === settings && capture.outcome.revision === review.outcomeRevision) return capture.backgroundPolicy;
}

function sessionEventPath(root: string, sessionId: string): string {
  return join(root, "supervisor-delivery-drift-v1", `session-${digest(sessionId)}.json`);
}

/** Read one observation for this exact session, independent of review history. */
export function deliveryDriftEvent(root: string, sessionId: string): DeliveryDriftEvent | undefined {
  if (!idPattern.test(sessionId)) return;
  try {
    const input = readExactFile(sessionEventPath(root, sessionId), maxEventBytes, undefined, true);
    if (!input) return;
    const event = JSON.parse(input) as DeliveryDriftEvent;
    if (event.display?.sessionId === sessionId && event.source?.owner?.sessionId === sessionId
        && event.source.owner.kind === "parent-session" && event.source.scenario === deliveryDriftScenario
        && event.display.branchAnchor === event.source.owner.branchId && event.display.eventId === event.source.evidence?.revision
        && event.display.at === new Date(event.source.evidence.capturedAt).toISOString()) return event;
  } catch { /* Missing or unreadable evidence is unavailable. */ }
}

/** Invoked only for the fixed watch_delivery tool inside the authenticated Background adapter. */
export function captureDeliveryWatch(root: string, input: {
  operationId: string; owner: OwnerIdentity; branchIds: readonly string[]; repo: unknown; pr: unknown;
  outcome: { id: string; doneWhen: readonly string[] }; outcomeTimestamp: unknown; supervisorSessionFile?: string;
  backgroundPolicy: ForegroundSandboxPolicy | null;
}, now = Date.now()): Capture | undefined {
  const settings = reviewRevision(root, deliveryDriftScenario);
  const target = deliveryWatchTarget(input.repo, input.pr);
  const outcomeAt = typeof input.outcomeTimestamp === "string" ? Date.parse(input.outcomeTimestamp) : NaN;
  const criterion = input.outcome.doneWhen.join(" / ");
  const anchor = input.branchIds.at(-1);
  if (!settings || !target || !anchor || !idPattern.test(anchor) || !idPattern.test(input.outcome.id)
      || !input.branchIds.includes(input.outcome.id) || !Number.isSafeInteger(outcomeAt) || outcomeAt < 0 || outcomeAt > now
      || !criterion.trim() || criterion.length > 1000 || input.owner.kind !== "parent-session") return;
  const path = scopePath(root, input.owner, target);
  const previous = readHistory(path);
  const sameBinding = previous && previous.launch.settings === settings && previous.launch.outcome.revision === input.outcome.id
    && previous.launch.outcome.acceptanceCriterion === criterion && previous.launch.outcomeAt === outcomeAt
    && input.branchIds.includes(previous.launch.owner.branchId);
  const launch: Capture = {
    version: 1, operationId: input.operationId, target, outcome: { revision: input.outcome.id, acceptanceCriterion: criterion },
    outcomeAt, settings, supervisorSessionFile: input.supervisorSessionFile, backgroundPolicy: input.backgroundPolicy,
    owner: { kind: input.owner.kind, workspace: input.owner.workspace, sessionId: input.owner.sessionId,
      branchId: sameBinding ? previous.launch.owner.branchId : anchor, goalId: null, assignmentId: null },
  };
  mkdirSync(join(root, "supervisor-delivery-drift-v1"), { recursive: true, mode: 0o700 });
  writeTextAtomic(path, JSON.stringify({ launch, settled: false, queue: sameBinding ? previous.queue : [],
    advance: sameBinding ? previous.advance : undefined } satisfies History));
  return launch;
}

/** Exact operation/result authority is checked by RuntimeResultSupervision before this call. */
export function consumeDeliveryWatchTerminal(root: string, reviews: ReviewWriter,
  operation: OperationRecord, capture: Capture, inspection: SupervisorInspection, now = Date.now()): void {
  if (capture?.version !== 1 || capture.operationId !== operation.operationId
      || capture.owner.kind !== operation.owner.kind || capture.owner.workspace !== operation.owner.workspace
      || capture.owner.sessionId !== operation.owner.sessionId || inspection.token !== operation.launchToken
      || inspection.launch.operationId !== operation.operationId || !inspection.terminal
      || reviewRevision(root, deliveryDriftScenario) !== capture.settings) return;
  const path = scopePath(root, capture.owner, capture.target);
  const history = readHistory(path);
  if (!history || history.settled || history.launch.operationId !== capture.operationId) return;
  // An unqualified terminal breaks the comparison without asserting a current candidate.
  history.settled = true;
  const result = inspection.result;
  let event: FailedDequeue | undefined;
  if (result?.kind === "process" && result.attestedBy === "runner" && result.status === "failed" && result.exitCode === 4 && !result.timedOut && result.signal === null
      && result.token === operation.launchToken && result.taskId === operation.taskId && result.stdoutDiscardedBytes === 0
      && result.endedAt <= now && now - result.endedAt <= deliveryWatchMaxAgeMs) {
    const stdout = readExactFile(inspection.logs.stdout, deliveryWatchMaxStdout, result.stdoutBytes);
    if (stdout) event = parseDeliveryWatchTerminal(stdout, capture.target, {
      boundAt: capture.outcomeAt, startedAt: result.startedAt, endedAt: result.endedAt,
    });
  }
  if (event) recordObservedDequeue(root, reviews, history, event);
  else history.queue = [];
  writeTextAtomic(path, JSON.stringify(history));
}

function dequeueSummary(attempt: FailedDequeue): string {
  return [
    `Admission ${attempt.instanceId}, queued ${new Date(attempt.queuedAtMs).toISOString()}, dequeued ${new Date(attempt.dequeuedAtMs).toISOString()}, observed ${new Date(attempt.observedAtMs).toISOString()}`,
    `${attempt.url}\nTested ${attempt.finalAttempt.candidateSha} at ${attempt.finalAttempt.candidateUrl}`,
    `Reported failed jobs: ${attempt.finalAttempt.reportedFailedJobs.map(job => `${job.name} (${job.url})`).join(", ")}`,
  ].join("\n");
}

function projectDequeue(root: string, capture: Capture, event: FailedDequeue): void {
  const { owner, outcome, target } = capture;
  const { sessionId, branchId } = owner;
  const subject = subjectOf(target);
  // The provider admission identifies the exit. Re-observation time is not part of its identity.
  const eventId = `delivery-dequeue-v1:${digest([owner, subject, outcome.revision, event.candidate.headSha, event.instanceId, event.queuedAtMs])}`;
  const previous = deliveryDriftEvent(root, sessionId);
  if (previous && (eventId === previous.display.eventId || event.observedAtMs <= previous.source.evidence.capturedAt)) return;
  const observation: DeliveryDriftEvent = {
    display: { sessionId, branchAnchor: branchId, eventId, at: new Date(event.observedAtMs).toISOString() },
    source: { owner, scenario: deliveryDriftScenario, subject, outcomeRevision: outcome.revision,
      evidence: { revision: eventId, capturedAt: event.observedAtMs, summary: dequeueSummary(event),
        links: [event.url, event.finalAttempt.candidateUrl, ...event.finalAttempt.reportedFailedJobs.map(job => job.url)] },
      reason: "The provider reported a dequeue because the final batch checks failed.",
    },
  };
  const encoded = JSON.stringify(observation);
  if (Buffer.byteLength(encoded) <= maxEventBytes) writeTextAtomic(sessionEventPath(root, sessionId), encoded);
}

function recordObservedDequeue(root: string, reviews: ReviewWriter, history: History, event: FailedDequeue) {
  const { owner, outcome, outcomeAt, settings, target } = history.launch;
  const latest = history.queue.at(-1);
  if (latest && event.observedAtMs <= latest.observedAtMs) return;
  if (latest?.candidate.headSha !== event.candidate.headSha) history.queue = [];
  const duplicate = history.queue.some(attempt => attempt.instanceId === event.instanceId || attempt.queuedAtMs === event.queuedAtMs);
  if (duplicate) return;
  history.queue = [...history.queue, event].slice(-historyLimit);
  projectDequeue(root, history.launch, event);
  const binding: DeliveryDriftBinding = { owner: { workspace: owner.workspace, sessionId: owner.sessionId, branch: owner.branchId },
    boundAtMs: outcomeAt, outcome, candidate: event.candidate };
  const review = classifyDeliveryDrift({ binding, asOfMs: event.observedAtMs, ciFreshForMs: deliveryWatchMaxAgeMs,
    queue: history.queue, progress: history.advance ? [{ ...history.advance, binding }] : [], notifiedKeys: new Set() });
  if (!review || !event.finalAttempt.candidateSha) return;
  const evidenceRevision = `delivery-drift-v1:${event.candidate.headSha}:${digest([settings, review.notificationKey])}`;
  const links = [...new Set(review.snapshot.dequeues.flatMap(attempt => [attempt.url, attempt.finalAttempt.candidateUrl,
    ...attempt.finalAttempt.reportedFailedJobs.slice(0, 6).map(job => job.url)]))];
  const summary = review.snapshot.dequeues.map(dequeueSummary).join("\n\n");
  reviews.recordReview({ owner, scenario: deliveryDriftScenario, subject: subjectOf(target), outcomeRevision: outcome.revision,
    evidence: { revision: evidenceRevision, capturedAt: review.snapshot.asOfMs, summary, links },
    reason: review.timingRationale, originalText: review.draftSteering, verification: review.verification });
  history.current = { evidenceRevision, admissionId: event.instanceId, batchHead: event.finalAttempt.candidateSha,
    head: event.candidate.headSha, observedAtMs: event.observedAtMs };
}

/** Optional daemon-only input from a verifier that ties an advance to this exact Outcome and branch. */
export function recordDeliveryDriftAdvance(root: string, owner: TrackedOwner, target: DeliveryWatchTarget,
  outcomeRevision: string, head: string, advancedAtMs: number, now = Date.now()): void {
  const path = scopePath(root, owner, target);
  const history = readHistory(path);
  if (!history || history.launch.outcome.revision !== outcomeRevision || history.launch.owner.branchId !== owner.branchId
      || history.queue.at(-1)?.candidate.headSha !== head || !Number.isSafeInteger(advancedAtMs)
      || advancedAtMs < history.launch.outcomeAt || advancedAtMs > now || advancedAtMs <= (history.advance?.advancedAtMs ?? -1)) return;
  history.advance = { advancedAtMs, observedAtMs: now };
  if (advancedAtMs > (history.queue.at(-1)?.dequeuedAtMs ?? 0)) delete history.current;
  writeTextAtomic(path, JSON.stringify(history));
}

export interface TrustedDeliveryCandidateCheck {
  /** Read from the current execution owner and branch, using the same Outcome entry convention as launch. */
  owner: ReviewOwner;
  outcomeRevision: string;
  /** Fresh provider query for this exact PR, including current membership and the latest exit. */
  target: DeliveryWatchTarget;
  observedAtMs: number;
  head: string;
  state: "open-unqueued" | "queued" | "closed";
  latestAdmissionId?: string;
  latestBatchHead?: string;
}

/** Undefined means unavailable. Unequal revisions mean a verified supersession. */
export function currentDeliveryDriftRevision(root: string, review: ReviewSource & ReviewRevision,
  check: TrustedDeliveryCandidateCheck | undefined, now = Date.now()): ReviewRevision | undefined {
  if (review.scenario !== deliveryDriftScenario || !check || !exactHead(check.head)
      || subjectOf(check.target) !== review.subject || check.owner.kind !== review.owner.kind
      || check.owner.workspace !== review.owner.workspace || check.owner.sessionId !== review.owner.sessionId
      || (check.owner.assignmentId ?? null) !== (review.owner.assignmentId ?? null)
      || (check.owner.goalId ?? null) !== (review.owner.goalId ?? null)
      || !Number.isSafeInteger(check.observedAtMs) || check.observedAtMs > now || now - check.observedAtMs > deliveryWatchMaxAgeMs) return;
  const reviewedHead = /^delivery-drift-v1:([0-9a-f]{40}):[0-9a-f]{64}$/.exec(review.evidenceRevision)?.[1];
  if (!reviewedHead || !idPattern.test(check.outcomeRevision)) return;
  const stale = { outcomeRevision: check.outcomeRevision, evidenceRevision: "delivery-drift-v1:superseded" };
  if (check.outcomeRevision !== review.outcomeRevision || check.owner.branchId !== review.owner.branchId) return stale;
  if (reviewedHead !== check.head || check.state === "closed") return stale;
  let history;
  try { history = readHistory(scopePath(root, review.owner, check.target)); } catch { return; }
  if (!history) return;
  if (history.advance && history.advance.advancedAtMs > review.evidence.capturedAt) return stale;
  if (check.state !== "open-unqueued" || !history.settled || !history.current
      || reviewRevision(root, deliveryDriftScenario) !== history.launch.settings) return;
  const current = history.current;
  if (current.head !== check.head || check.observedAtMs < current.observedAtMs
      || typeof check.latestAdmissionId !== "string" || !exactHead(check.latestBatchHead)) return;
  if (current.admissionId !== check.latestAdmissionId || current.batchHead !== check.latestBatchHead) return stale;
  return { outcomeRevision: history.launch.outcome.revision, evidenceRevision: current.evidenceRevision };
}
