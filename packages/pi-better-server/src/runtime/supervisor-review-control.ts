import type { SupervisorReviewRecord, SupervisorReviewRevision, SupervisorReviewSummary } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import type { Store } from "../../../operation-coordinator/src/store.ts";
import { isEventScenario } from "./supervisor-scenarios.ts";

type Reviews = ReturnType<Store["supervisorReviews"]>;

type Event = {
  sessionId: string;
  branchAnchor: string;
  eventId: string;
  at: string;
};

type ReviewSources = {
  current(review: SupervisorReviewRecord): SupervisorReviewRevision | undefined | Promise<SupervisorReviewRevision | undefined>;
  event(sessionId: string): { display: Event; source: Parameters<Reviews["recordMissedTrigger"]>[0] } | undefined;
  queueObserved?(owner: SupervisorReviewRecord["owner"], deliveryId: string): boolean;
};

const pageSize = 32;

function summary(row: SupervisorReviewSummary) {
  return {
    id: row.id, kind: row.kind, revision: row.revision, evidenceRevision: row.evidenceRevision,
    workspace: row.owner.workspace, repo: row.subject, sessionId: row.owner.sessionId,
    triggeredAt: row.createdAt, reason: row.reason, readAt: row.openedAt,
    decision: row.decision, delivery: row.deliveryStatus,
  };
}

function detail(row: SupervisorReviewRecord, sources: ReviewSources) {
  const delivery = row.delivery;
  return {
    ...summary(row), draft: row.originalText, expected: row.verification, evidence: row.evidence,
    branch: row.owner.branchId, outcomeRevision: row.outcomeRevision, eventId: isEventScenario(row.scenario) ? row.subject : undefined,
    timing: row.timing?.replaceAll("-", "_") ?? null, advice: row.advice?.replaceAll("-", "_") ?? null,
    approvedText: row.delivery?.approvedText, receipt: row.delivery?.receipt,
    attempts: row.delivery ? { count: row.delivery.attempts, lastAt: row.delivery.lastAttemptAt } : undefined,
    handoff: delivery && (delivery.receipt ? "complete" : sources.queueObserved?.(row.owner, delivery.deliveryId) ? "queued" :
      delivery.attempts ? "unverified" : delivery.status === "pending" ? "awaiting-boundary" : "closed"),
    transcript: delivery && (delivery.receipt ? "verified" : "unverified"),
    modelInclusion: delivery && "unknown",
  };
}

function text(value: unknown, field: string, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`Invalid ${field}.`);
  return value;
}

function integer(value: unknown, field: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${field}.`);
  return value;
}

function rating<T extends string>(value: unknown, options: readonly T[], field: string): T | null | undefined {
  if (value === null || value === undefined) return value;
  const valueWithHyphens = text(value, field).replaceAll("_", "-");
  const match = options.find(option => option === valueWithHyphens);
  if (!match) throw new Error(`Invalid ${field}.`);
  return match;
}

/** The agent-directory Console owns human decisions; recipients are always resolved from SQLite. */
export function supervisorReviewControl(reviews: Reviews, sources: ReviewSources, confirmed?: (record: SupervisorReviewRecord) => void) {
  return {
    event(sessionId: string) { return sources.event(sessionId)?.display; },
    async handle(command: Record<string, unknown>) {
      const op = command.op;
      if (op === "event") return sources.event(text(command.sessionId, "sessionId"))?.display ?? null;
      if (op === "pending") return { pendingCount: reviews.countPending() };
      if (op === "list" || op === "pending-list") {
        const before = command.cursor === undefined ? undefined : integer(command.cursor, "cursor");
        const rows = reviews.list({ before, pendingOnly: op === "pending-list", limit: pageSize + 1 });
        return {
          pendingCount: reviews.countPending(), reviews: rows.slice(0, pageSize).map(summary),
          nextCursor: rows.length > pageSize ? rows[pageSize - 1]?.sequence : undefined,
        };
      }
      if (op === "missed") {
        const event = sources.event(text(command.sessionId, "sessionId"));
        if (!event || event.display.branchAnchor !== command.branchAnchor || event.display.eventId !== command.eventId ||
            event.display.at !== command.at) throw new Error("The observed event changed. Refresh the owning session to report it.");
        return detail(reviews.recordMissedTrigger(event.source).record, sources);
      }
      if (op !== "open" && op !== "rate" && op !== "dismiss" && op !== "confirm") throw new Error("Unknown Supervisor review operation.");
      const row = reviews.getById(text(command.reviewId, "reviewId"));
      if (!row) throw new Error("Supervisor review unavailable.");
      const ref = { id: row.id, owner: row.owner };
      if (op === "open") return detail(reviews.open(ref), sources);
      if (op === "rate") {
        return detail(reviews.rate(ref, {
          timing: rating(command.timing, ["too-early", "right-time", "too-late", "unnecessary"], "timing"),
          advice: rating(command.advice, ["use-as-written", "edit", "reject"], "advice"),
        }), sources);
      }
      const expectedReviewRevision = integer(command.expectedRevision, "expectedRevision");
      if (op === "dismiss") {
        return detail(reviews.decide(ref, { action: "dismiss", expectedReviewRevision, expectedEvidenceRevision: row.evidenceRevision }), sources);
      }
      const expectedEvidenceRevision = text(command.evidenceRevision, "evidenceRevision");
      const approvedText = command.editedText === undefined ? undefined : text(command.editedText, "editedText", 8192);
      // An identical confirmation retry is resolved by the atomic journal. Other decisions
      // require the trusted producer's current scope and candidate observation.
      const current = row.decision === "confirmed" ? row : await sources.current(row);
      if (!current) throw new Error(row.outcomeRevision.startsWith("subject-v1:")
        ? "Supervisor cannot verify the current task scope and candidate. Try again when evidence is available."
        : "Supervisor cannot verify the current Outcome and candidate. Try again when evidence is available.");
      const updated = reviews.decide(ref, { action: "confirm", expectedReviewRevision, expectedEvidenceRevision, current, approvedText });
      if (updated.decision === "confirmed") confirmed?.(updated);
      return detail(updated, sources);
    },
  };
}
