import type { DeliveryQueueObservation } from "./delivery-drift.ts";

export const deliveryWatchMaxStdout = 64 * 1024;
export const deliveryWatchMaxAgeMs = 120_000;

export interface DeliveryWatchTarget { repository: string; pullRequest: number }

export function deliveryWatchTarget(repo: unknown, pr: unknown): DeliveryWatchTarget | undefined {
  if (typeof repo !== "string" || !/^[\w-]{1,100}\/[\w.-]{1,100}$/.test(repo) || /\/\.{1,2}$/.test(repo)
      || !positiveInteger(pr)) return;
  return { repository: repo.toLowerCase(), pullRequest: pr };
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function exactHead(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

type FailedDequeue = Extract<DeliveryQueueObservation, { state: "checks-failed" }>;

export function sameDequeue(a: FailedDequeue, b: FailedDequeue): boolean {
  const jobs = (event: FailedDequeue) => event.finalAttempt.reportedFailedJobs.map(job => JSON.stringify([job.name, job.url])).sort();
  return a.candidate.repository === b.candidate.repository && a.candidate.pullRequest === b.candidate.pullRequest
    && a.candidate.headSha === b.candidate.headSha && a.instanceId === b.instanceId
    && a.queuedAtMs === b.queuedAtMs && a.dequeuedAtMs === b.dequeuedAtMs && a.url === b.url
    && a.finalAttempt.candidateSha === b.finalAttempt.candidateSha && a.finalAttempt.candidateUrl === b.finalAttempt.candidateUrl
    && JSON.stringify(jobs(a)) === JSON.stringify(jobs(b));
}

/** Legacy stdout can point to a retained exit. Only the live verifier can corroborate its admission and batch head. */
export function possibleDequeueReplay(stdout: string, latest: FailedDequeue): boolean {
  let packet;
  try { packet = JSON.parse(stdout); } catch { return false; }
  const { repository, pullRequest, headSha } = latest.candidate;
  const finalBatchUrl = latest.finalAttempt.candidateUrl.toLowerCase();
  return packet?.terminal === true && packet.outcome === "DEQUEUED" && packet.reason === "checks-failed"
    && packet.supervisorEvidence === undefined && packet.pr?.readable === true && packet.pr.state === "OPEN"
    && packet.pr.headRefOid === headSha && typeof packet.pr.url === "string"
    && packet.pr.url.toLowerCase() === `https://github.com/${repository}/pull/${pullRequest}`
    && packet.queue?.readable === true && packet.queue.queued === false && packet.batchPr?.readable === true
    && positiveInteger(packet.batchPr.number)
    && finalBatchUrl === `https://github.com/${repository}/pull/${packet.batchPr.number}`
    && typeof packet.batchPr.url === "string" && packet.batchPr.url.toLowerCase() === finalBatchUrl;
}

/** Consumes only the installed watcher's terminal stdout, after the daemon verifies its launch. */
export function parseDeliveryWatchTerminal(stdout: string, target: DeliveryWatchTarget,
  window: { boundAt: number; startedAt: number; endedAt: number; latest?: FailedDequeue }): FailedDequeue | undefined {
  if (Buffer.byteLength(stdout) > deliveryWatchMaxStdout) return;
  let packet;
  try { packet = JSON.parse(stdout); } catch { return; }
  const proof = packet?.supervisorEvidence;
  const { repository, pullRequest } = target;
  const prUrl = `https://github.com/${repository}/pull/${pullRequest}`;
  if (packet?.terminal !== true || packet.outcome !== "DEQUEUED" || packet.reason !== "checks-failed"
      || packet.pr?.readable !== true || packet.pr.state !== "OPEN" || typeof packet.pr.url !== "string" || packet.pr.url.toLowerCase() !== prUrl
      || packet.queue?.readable !== true || packet.queue.queued !== false || proof?.version !== 1
      || proof.source !== "mergify-current-provider-exit" || !exactHead(proof.headSha)
      || proof.initialHeadSha !== proof.headSha || packet.pr.headRefOid !== proof.headSha
      || typeof proof.admissionId !== "string" || !/^[\w:-]{1,160}$/.test(proof.admissionId)) return;

  const { queuedAtMs, dequeuedAtMs, observedAtMs } = proof;
  if (![queuedAtMs, dequeuedAtMs, observedAtMs].every(positiveInteger)
      || queuedAtMs < window.boundAt || dequeuedAtMs < queuedAtMs
      || observedAtMs < Math.max(dequeuedAtMs, window.startedAt) || observedAtMs > window.endedAt
      || window.endedAt - observedAtMs > deliveryWatchMaxAgeMs) return;

  const batch = proof.finalBatch;
  if (!positiveInteger(batch?.number) || batch.number === pullRequest || !exactHead(batch.headSha)
      || packet.batchPr?.readable !== true || packet.batchPr.number !== batch.number
      || typeof packet.batchPr.url !== "string" || packet.batchPr.url.toLowerCase() !== `https://github.com/${repository}/pull/${batch.number}`
      || typeof proof.commentUrl !== "string" || !proof.commentUrl.toLowerCase().startsWith(`${prUrl}#issuecomment-`)
      || !/^[1-9]\d{0,19}$/.test(proof.commentUrl.slice(`${prUrl}#issuecomment-`.length))
      || !Array.isArray(batch.failedJobs) || !batch.failedJobs.length || batch.failedJobs.length > 8) return;

  const jobs: FailedDequeue["finalAttempt"]["reportedFailedJobs"][number][] = [];
  for (const job of batch.failedJobs) {
    if (typeof job?.name !== "string" || !job.name.trim() || job.name.length > 160 || /[\u0000-\u001f\u007f]/.test(job.name)
        || typeof job.url !== "string" || !job.url.toLowerCase().startsWith(`https://github.com/${repository}/actions/runs/`)
        || !/^\d{1,20}\/job\/\d{1,20}$/.test(job.url.slice(`https://github.com/${repository}/actions/runs/`.length))) return;
    jobs.push({ name: job.name, url: job.url });
  }
  const event: FailedDequeue = {
    state: "checks-failed", candidate: { ...target, headSha: proof.headSha }, instanceId: proof.admissionId,
    queuedAtMs, dequeuedAtMs, observedAtMs, url: proof.commentUrl,
    finalAttempt: { candidateUrl: packet.batchPr.url, candidateSha: batch.headSha, reportedFailedJobs: jobs },
  };
  if (dequeuedAtMs >= window.startedAt || window.latest && sameDequeue(window.latest, event)) return event;
}
