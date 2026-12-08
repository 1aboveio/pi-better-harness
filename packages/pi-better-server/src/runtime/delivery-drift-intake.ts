import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { SupervisorReviewRecord, SupervisorReviews, SupervisorReviewSource } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import type { OperationRecord, OwnerIdentity } from "../../../operation-coordinator/src/types.ts";
import type { ForegroundSandboxPolicy } from "../../../pi-better-background-tasks/src/sandbox.ts";
import type { SupervisorInspection } from "../../../pi-better-background-tasks/src/supervisor/types.ts";
import { classifyDeliveryDrift, type DeliveryDriftBinding, type DeliveryQueueObservation } from "./delivery-drift.ts";
import type { EnrichDeliveryDriftDraft } from "./delivery-drift-advice.ts";
import { deliveryWatchMaxAgeMs, deliveryWatchMaxStdout, deliveryWatchTarget, exactHead, parseDeliveryWatchTerminal, possibleDequeueReplay, sameDequeue, type DeliveryWatchTarget } from "./delivery-watch-terminal.ts";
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
const maxProgressBytes = 4096;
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
  current?: { evidenceRevision: string; admissionId: string; batchHead: string; head: string; observedAtMs: number };
  /** Legacy replays need a fresh provider check after this watch. They cannot add queue evidence. */
  replayEndedAt?: number;
}
interface OperatorProgress {
  version: 1;
  scope: string;
  verifiedAtMs: number;
  evidenceUrl: string;
}
export interface NativeProgressContext {
  workspace: string;
  sessionId: string;
  sessionFile: string | undefined;
  branchIds: readonly string[];
  outcome: { id: string; doneWhen: readonly string[] };
  outcomeTimestamp: string | undefined;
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

function sameOwner(a: ReviewOwner, b: ReviewOwner): boolean {
  return a.kind === b.kind && a.workspace === b.workspace && a.sessionId === b.sessionId && a.branchId === b.branchId
    && (a.goalId ?? null) === (b.goalId ?? null) && (a.assignmentId ?? null) === (b.assignmentId ?? null);
}

function captureForReview(root: string, review: Pick<ReviewSource, "owner" | "scenario" | "subject">): Capture | undefined {
  if (review.scenario !== deliveryDriftScenario || review.owner.kind !== "parent-session") return;
  const [repo, pr] = review.subject.split("#", 2);
  const target = deliveryWatchTarget(repo, Number(pr));
  if (!target || subjectOf(target) !== review.subject) return;
  try {
    const capture = readHistory(scopePath(root, review.owner, target))?.launch;
    if (!capture || subjectOf(capture.target) !== review.subject) return;
    if (!sameOwner(capture.owner, review.owner)) return;
    return capture;
  } catch { /* Unreadable evidence cannot supply authority. */ }
}

/** Resolve only the native file bound to the review's exact owner and subject. */
export function deliveryDriftSessionFile(root: string, review: SupervisorReviewRecord | Pick<ReviewSource, "owner" | "scenario" | "subject">): string | undefined {
  const path = "id" in review ? readReviewAuthority(root, review)?.sessionFile :
    captureForReview(root, review)?.supervisorSessionFile;
  if (path && canonicalSupervisorSessionFile(path) === path) return path;
}

type ReviewAuthority = { binding: string; settings: string; sessionFile?: string; policy?: ForegroundSandboxPolicy | null };

function reviewPolicyPath(root: string, review: SupervisorReviewRecord): string {
  return join(root, "supervisor-delivery-drift-v1", `authority-${digest(review.id)}.json`);
}

function reviewPolicyBinding(review: SupervisorReviewRecord, settings: string): string {
  return digest([review.id, review.owner, review.scenario, review.subject, review.outcomeRevision, review.evidenceRevision, settings]);
}

function readReviewAuthority(root: string, review: SupervisorReviewRecord): ReviewAuthority | undefined {
  if (review.scenario !== deliveryDriftScenario) return;
  try {
    const input = readExactFile(reviewPolicyPath(root, review), maxHistoryBytes, undefined, true);
    if (!input) return;
    const captured = JSON.parse(input) as ReviewAuthority;
    if (captured.binding === reviewPolicyBinding(review, captured.settings)) return captured;
  } catch { /* A review cannot borrow authority from a later watch. */ }
}

export function deliveryDriftBackgroundPolicy(root: string, review: SupervisorReviewRecord,
  settings: string): ForegroundSandboxPolicy | null | undefined {
  const captured = readReviewAuthority(root, review);
  if (captured?.settings === settings) return captured.policy;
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
  const settings = reviewRevision(root, deliveryDriftScenario, input.owner.sessionId);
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
    current: sameBinding ? previous.current : undefined, replayEndedAt: sameBinding ? previous.replayEndedAt : undefined } satisfies History));
  return launch;
}

/** Exact operation/result authority is checked by RuntimeResultSupervision before this call. */
export function consumeDeliveryWatchTerminal(root: string, reviews: Pick<SupervisorReviews, "recordReview">,
  operation: OperationRecord, capture: Capture, inspection: SupervisorInspection, now = Date.now(), enrich?: EnrichDeliveryDriftDraft): void {
  if (capture?.version !== 1 || capture.operationId !== operation.operationId
      || capture.owner.kind !== operation.owner.kind || capture.owner.workspace !== operation.owner.workspace
      || capture.owner.sessionId !== operation.owner.sessionId || inspection.token !== operation.launchToken
      || inspection.launch.operationId !== operation.operationId || !inspection.terminal
      || reviewRevision(root, deliveryDriftScenario, operation.owner.sessionId) !== capture.settings) return;
  const path = scopePath(root, capture.owner, capture.target);
  const history = readHistory(path);
  if (!history || history.settled || history.launch.operationId !== capture.operationId) return;
  history.settled = true;
  const result = inspection.result;
  let event: FailedDequeue | undefined;
  let replayEndedAt: number | undefined;
  if (result?.kind === "process" && result.attestedBy === "runner" && result.status === "failed" && result.exitCode === 4 && !result.timedOut && result.signal === null
      && result.token === operation.launchToken && result.taskId === operation.taskId && result.stdoutDiscardedBytes === 0
      && result.endedAt <= now && now - result.endedAt <= deliveryWatchMaxAgeMs) {
    const stdout = readExactFile(inspection.logs.stdout, deliveryWatchMaxStdout, result.stdoutBytes);
    if (stdout) {
      const latest = history.queue.at(-1);
      event = parseDeliveryWatchTerminal(stdout, capture.target, { boundAt: capture.outcomeAt, startedAt: result.startedAt, endedAt: result.endedAt, latest });
      if (!event && latest && history.current?.admissionId === latest.instanceId && possibleDequeueReplay(stdout, latest)) replayEndedAt = result.endedAt;
    }
  }
  if (event) {
    delete history.replayEndedAt;
    recordObservedDequeue(root, reviews, history, event, now, enrich);
  } else if (replayEndedAt !== undefined) {
    history.replayEndedAt = replayEndedAt;
  } else {
    history.queue = [];
    delete history.current;
    delete history.replayEndedAt;
  }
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

function recordObservedDequeue(root: string, reviews: Pick<SupervisorReviews, "recordReview">, history: History, event: FailedDequeue, now: number, enrich?: EnrichDeliveryDriftDraft) {
  const { owner, outcome, outcomeAt, settings, target } = history.launch;
  const latest = history.queue.at(-1);
  // A valid replay settles the watch without changing the current evidence or its original timestamp.
  if (latest && sameDequeue(latest, event)) return;
  delete history.current;
  if (latest && event.observedAtMs <= latest.observedAtMs) return;
  if (latest?.candidate.headSha !== event.candidate.headSha) history.queue = [];
  const duplicate = history.queue.some(attempt => attempt.instanceId === event.instanceId || attempt.queuedAtMs === event.queuedAtMs);
  if (duplicate) return;
  history.queue = [...history.queue, event].slice(-historyLimit);
  projectDequeue(root, history.launch, event);
  const binding: DeliveryDriftBinding = { owner: { workspace: owner.workspace, sessionId: owner.sessionId, branch: owner.branchId },
    boundAtMs: outcomeAt, outcome, candidate: event.candidate };
  const progress = readProgress(root, history.launch, event.candidate.headSha, now);
  const review = classifyDeliveryDrift({ binding, asOfMs: now, ciFreshForMs: deliveryWatchMaxAgeMs,
    queue: history.queue, progress: progress ? [{ binding, advancedAtMs: progress.verifiedAtMs, observedAtMs: progress.verifiedAtMs }] : [],
    notifiedKeys: new Set() });
  if (!review || !event.finalAttempt.candidateSha) return;
  const evidenceRevision = `delivery-drift-v1:${event.candidate.headSha}:${digest([settings, review.notificationKey])}`;
  const links = [...new Set(review.snapshot.dequeues.flatMap(attempt => [attempt.url, attempt.finalAttempt.candidateUrl,
    ...attempt.finalAttempt.reportedFailedJobs.slice(0, 6).map(job => job.url)]))];
  const summary = review.snapshot.dequeues.map(dequeueSummary).join("\n\n");
  const { created, record } = reviews.recordReview({ owner, scenario: deliveryDriftScenario, subject: subjectOf(target), outcomeRevision: outcome.revision,
    evidence: { revision: evidenceRevision, capturedAt: review.snapshot.asOfMs, summary, links },
    reason: `${review.timingRationale} Deterministic fallback: no validated Supervisor model advice is available.`,
    originalText: review.draftSteering, verification: review.verification });
  history.current = { evidenceRevision, admissionId: event.instanceId, batchHead: event.finalAttempt.candidateSha,
    head: event.candidate.headSha, observedAtMs: event.observedAtMs };
  if (created) {
    writeTextAtomic(reviewPolicyPath(root, record), JSON.stringify({
      binding: reviewPolicyBinding(record, settings), settings,
      sessionFile: history.launch.supervisorSessionFile, policy: history.launch.backgroundPolicy,
    }));
    enrich?.(record, review, history.launch.supervisorSessionFile, () => {
      const latest = readHistory(scopePath(root, owner, target));
      return reviewRevision(root, deliveryDriftScenario, owner.sessionId) === settings && latest?.settled === true &&
        latest.current?.evidenceRevision === evidenceRevision;
    });
  }
}

function progressPath(root: string, capture: Capture): string {
  return scopePath(root, capture.owner, capture.target).replace(/\.json$/, ".progress.json");
}

function progressScope(capture: Capture, head: string): string {
  return digest([capture.owner, capture.outcome, capture.outcomeAt, capture.settings, capture.target, head]);
}

function validEvidenceUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1024 || /[\s\x00-\x1f\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}

function readProgress(root: string, capture: Capture, head: string, now: number): OperatorProgress | undefined {
  try {
    const text = readExactFile(progressPath(root, capture), maxProgressBytes, undefined, true);
    if (!text) return;
    const record = JSON.parse(text) as OperatorProgress;
    if (record.version === 1 && record.scope === progressScope(capture, head) && validEvidenceUrl(record.evidenceUrl)
        && Number.isSafeInteger(record.verifiedAtMs) && record.verifiedAtMs >= capture.outcomeAt && record.verifiedAtMs <= now) return record;
  } catch { /* Unavailable evidence cannot establish progress. */ }
}

function operatorProgressCapture(root: string, context: NativeProgressContext, target: DeliveryWatchTarget, head: string) {
  const owner = { kind: "parent-session" as const, workspace: context.workspace, sessionId: context.sessionId };
  const history = readHistory(scopePath(root, owner, target));
  if (!history || !exactHead(head) || history.queue.at(-1)?.candidate.headSha !== head) return;
  const capture = history.launch;
  if (subjectOf(capture.target) !== subjectOf(target) || !sameOwner(capture.owner, { ...owner, branchId: capture.owner.branchId })
      || !context.branchIds.includes(capture.owner.branchId) || capture.outcome.revision !== context.outcome.id
      || capture.outcome.acceptanceCriterion !== context.outcome.doneWhen.join(" / ")
      || capture.outcomeAt !== Date.parse(context.outcomeTimestamp ?? "") || capture.settings !== reviewRevision(root, deliveryDriftScenario, owner.sessionId)
      || !capture.supervisorSessionFile || capture.supervisorSessionFile !== canonicalSupervisorSessionFile(context.sessionFile)) return;
  return capture;
}

/** Resolve the exact binding shown to the operator before taking an attestation. */
export function deliveryProgressForOperator(root: string, context: NativeProgressContext, target: DeliveryWatchTarget,
  head: string) {
  const capture = operatorProgressCapture(root, context, target, head);
  if (capture) return { scope: progressScope(capture, head), criterion: capture.outcome.acceptanceCriterion,
    branch: capture.owner.branchId, policy: capture.backgroundPolicy,
    verified: readProgress(root, capture, head, Date.now()) };
}

/** Resolve one owner and subject from the existing watch projection without scanning watch histories. */
export function deliveryProgressCandidate(root: string, owner: Pick<OwnerIdentity, "workspace" | "sessionId">) {
  const event = deliveryDriftEvent(root, owner.sessionId);
  if (!event || event.source.owner.workspace !== owner.workspace) return;
  const [repo, pr] = event.source.subject.split("#");
  const target = deliveryWatchTarget(repo, Number(pr));
  if (!target || subjectOf(target) !== event.source.subject) return;
  const history = readHistory(scopePath(root, event.source.owner, target));
  const head = history?.queue.at(-1)?.candidate.headSha;
  const sessionFile = history?.launch.supervisorSessionFile;
  if (!exactHead(head) || !sessionFile || canonicalSupervisorSessionFile(sessionFile) !== sessionFile) return;
  return { target, head, sessionFile };
}

/** Called by the authenticated Web Console after explicit operator confirmation. */
export function recordOperatorDeliveryProgress(root: string, context: NativeProgressContext, target: DeliveryWatchTarget,
  head: string, scope: string, evidenceUrl: string): "recorded" | "duplicate" | undefined {
  const capture = operatorProgressCapture(root, context, target, head);
  if (!capture || scope !== progressScope(capture, head) || !validEvidenceUrl(evidenceUrl)) return;
  const now = Date.now();
  if (readProgress(root, capture, head, now)?.evidenceUrl === evidenceUrl) return "duplicate";
  // Keep verification independent of watch launch/result writes, including while a watch is in flight.
  writeTextAtomic(progressPath(root, capture), JSON.stringify({ version: 1, scope, verifiedAtMs: now, evidenceUrl } satisfies OperatorProgress));
  return "recorded";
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
  if (!history || !sameOwner(history.launch.owner, review.owner) || history.launch.outcome.revision !== review.outcomeRevision
      || reviewRevision(root, deliveryDriftScenario, review.owner.sessionId) !== history.launch.settings) return;
  const progress = readProgress(root, history.launch, check.head, now);
  if (progress && progress.verifiedAtMs >= review.evidence.capturedAt) return stale;
  if (check.state !== "open-unqueued" || !history.settled || !history.current) return;
  const current = history.current;
  if (current.head !== check.head || check.observedAtMs < Math.max(current.observedAtMs, history.replayEndedAt ?? 0)
      || typeof check.latestAdmissionId !== "string" || !exactHead(check.latestBatchHead)) return;
  if (current.admissionId !== check.latestAdmissionId || current.batchHead !== check.latestBatchHead) return stale;
  return { outcomeRevision: history.launch.outcome.revision, evidenceRevision: current.evidenceRevision };
}
