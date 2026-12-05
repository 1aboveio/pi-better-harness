import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { parseSessionEntries, type SessionEntry, type SessionManager } from "@earendil-works/pi-coding-agent";
import type { SupervisorReviewRecord } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import { currentDeliveryDriftRevision, deliveryDriftScenario, type TrustedDeliveryCandidateCheck } from "./delivery-drift-intake.ts";
import { deliveryWatchMaxAgeMs, deliveryWatchTarget, exactHead, type DeliveryWatchTarget } from "./delivery-watch-terminal.ts";
import { reviewRevision } from "./supervisor-admission.ts";
// @ts-expect-error Fixed generated watcher discovery.
import { resolveDeliveryWatcher } from "./domain/background-service/delivery-observer.domain.mjs";
// @ts-expect-error Fixed generated Outcome reader.
import { supervisorOutcome } from "./domain/background-service/ci-observation.domain.mjs";

const run = promisify(execFile);
const sessionReadLimit = 16 * 1024 * 1024;
type LiveManager = Pick<SessionManager, "getSessionId" | "getCwd" | "getBranch">;
type Candidate = Pick<TrustedDeliveryCandidateCheck, "head" | "state" | "observedAtMs" | "latestAdmissionId" | "latestBatchHead">;

/** A one-shot read of the fixed installed watcher, with no provider queries on background polling or list requests. */
export async function readSupervisorCandidate(root: string, target: DeliveryWatchTarget, cwd: string): Promise<Candidate | undefined> {
  try {
    const script = join(dirname(resolveDeliveryWatcher(root)), "observe-supervisor-delivery.mjs");
    const { stdout } = await run(process.execPath, [script, "--repo", target.repository, "--pr", String(target.pullRequest), "--json"], {
      cwd, timeout: 12_000, maxBuffer: 16 * 1024, windowsHide: true,
    });
    const observation = JSON.parse(stdout) as Partial<Candidate> | null;
    if (!observation || !exactHead(observation.head) || !Number.isSafeInteger(observation.observedAtMs) ||
      (observation.state !== "open-unqueued" && observation.state !== "queued" && observation.state !== "closed")) return;
    if (observation.latestAdmissionId !== undefined && !/^[\w:-]{1,160}$/.test(observation.latestAdmissionId)) return;
    if (observation.latestBatchHead !== undefined && !exactHead(observation.latestBatchHead)) return;
    return {
      head: observation.head, state: observation.state, observedAtMs: observation.observedAtMs!,
      latestAdmissionId: observation.latestAdmissionId, latestBatchHead: observation.latestBatchHead,
    };
  } catch { return; }
}

/** Read the active persisted path without opening a writable SDK SessionManager. */
async function readOwnerBranch(path: string, owner: SupervisorReviewRecord["owner"]): Promise<SessionEntry[] | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size <= 0 || stat.size > sessionReadLimit) return;
      if (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o022))) return;
      const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(stat.size), position: 0 });
      const after = await file.stat();
      if (bytesRead !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || buffer.at(-1) !== 10) return;
      const [header, ...entries] = parseSessionEntries(buffer.toString("utf8"));
      if (header?.type !== "session" || header.id !== owner.sessionId || await realpath(header.cwd) !== owner.workspace) return;
      const byId = new Map<string, SessionEntry>();
      for (const entry of entries) {
        if (entry.type === "session" || byId.has(entry.id)) return;
        byId.set(entry.id, entry);
      }
      const newest = entries.at(-1);
      if (!newest || newest.type === "session") return;
      const branch: SessionEntry[] = [];
      let leaf: string | null = newest.id;
      while (leaf !== null && branch.length < byId.size) {
        const entry = byId.get(leaf);
        if (!entry) return;
        branch.push(entry);
        leaf = entry.parentId;
      }
      if (leaf === null) return branch.reverse();
    } finally { await file.close(); }
  } catch { return; }
}

export function createDeliveryReviewVerifier(root: string, sources: {
  sessionFile(review: SupervisorReviewRecord): string | undefined;
  liveSession(review: SupervisorReviewRecord): LiveManager | undefined;
  candidate?: typeof readSupervisorCandidate;
  allowed(review: SupervisorReviewRecord): boolean;
}) {
  return async function current(review: SupervisorReviewRecord) {
    if (review.scenario !== deliveryDriftScenario || !sources.allowed(review)) return;
    const setting = reviewRevision(root, deliveryDriftScenario);
    const [repo, number] = review.subject.split("#");
    const target = deliveryWatchTarget(repo, Number(number));
    if (!setting || !target || `${target.repository}#${target.pullRequest}` !== review.subject) return;
    const candidate = await (sources.candidate ?? readSupervisorCandidate)(root, target, review.owner.workspace);
    if (!candidate || Date.now() - candidate.observedAtMs > deliveryWatchMaxAgeMs) return;
    const live = sources.liveSession(review);
    let branch;
    if (live) {
      if (live.getSessionId() !== review.owner.sessionId || await realpath(live.getCwd()) !== review.owner.workspace) return;
      branch = live.getBranch();
    } else {
      const path = sources.sessionFile(review);
      if (path) branch = await readOwnerBranch(path, review.owner);
    }
    if (!branch || !sources.allowed(review) || reviewRevision(root, deliveryDriftScenario) !== setting) return;
    const anchored = branch.some(entry => entry.id === review.owner.branchId);
    const outcome = supervisorOutcome(branch) as { id: string } | undefined;
    return currentDeliveryDriftRevision(root, review, {
      ...candidate, target, owner: { ...review.owner, branchId: anchored ? review.owner.branchId : null },
      outcomeRevision: outcome?.id ?? "inactive-outcome",
    });
  };
}
