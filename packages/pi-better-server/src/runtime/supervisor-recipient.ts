import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { SupervisorReviewRecord, SupervisorReviewRevision, SupervisorReviews } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import type { CatalogAdmission } from "./catalog-admission.ts";
import { reviewRevision } from "./supervisor-admission.ts";

export const SUPERVISOR_RECIPIENT_COMMAND = "runtime_supervisor_recipient";
export const SUPERVISOR_RECIPIENT_PAGE_SIZE = 16;
export const SUPERVISOR_RECIPIENT_EVENT = "runtime_supervisor_recipient_ready";

type RecipientScope = { workspace: string; sessionId: string };
type Attachment = { authority: unknown; scope: RecipientScope; wake: (id: string) => void; writerId: string };
type Journal = Pick<SupervisorReviews, "recipientDeliveries" | "claimDelivery" | "releaseUnsentDeliveryClaim" | "recordDeliveryReceipt" | "invalidate">;

function recipientKey({ workspace, sessionId }: RecipientScope) {
  return JSON.stringify([workspace, sessionId]);
}

// One stable lock per session. The kernel releases it on process exit, with no lease expiry.
function withWriterFence<T>(agentDir: string, scope: RecipientScope, run: (db: DatabaseSync) => T): T {
  const key = createHash("sha256").update(recipientKey(scope)).digest("hex");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  // Catalog admission already creates and validates this private directory.
  const db = new DatabaseSync(join(agentDir, "catalog-host-admission", `recipient-${key}.sqlite`));
  try {
    db.exec("BEGIN IMMEDIATE");
    const result = run(db);
    db.exec("COMMIT");
    return result;
  } finally { db.close(); }
}

/** Read the current attachment and run a synchronous mutation while replacement is excluded. */
export function withSupervisorRecipientWriter<T>(agentDir: string, scope: RecipientScope, writerId: string, run: () => T): T | undefined {
  return withWriterFence(agentDir, scope, db => {
    const writer = db.prepare("SELECT id FROM writer").get();
    if (writer?.id === writerId) return run();
  });
}

/** Daemon authority only. Supply fresh revisions from the same authoritative sources used by
 * confirmation. An absent observation leaves delivery pending. Never echo the review's revisions. */
export type CurrentSupervisorReview = (review: SupervisorReviewRecord) =>
  SupervisorReviewRevision | undefined | Promise<SupervisorReviewRevision | undefined>;

export class SupervisorRecipientRuntime {
  private readonly sockets = new Map<object, Attachment>();
  private readonly recipients = new Map<string, Attachment>();
  private readonly agentDir: string;
  private readonly admission: CatalogAdmission;
  private readonly reviews: () => Journal;
  private readonly current: CurrentSupervisorReview;

  constructor(agentDir: string, admission: CatalogAdmission, reviews: () => Journal, current: CurrentSupervisorReview) {
    this.agentDir = agentDir;
    this.admission = admission;
    this.reviews = reviews;
    this.current = current;
  }

  /** Invoke after confirmation commits. The wake contains an ID only. */
  notify(review: SupervisorReviewRecord) {
    if (review.delivery?.status !== "pending" || review.owner.kind !== "parent-session" || review.owner.assignmentId != null) return;
    this.recipients.get(recipientKey(review.owner))?.wake(review.id);
  }

  close(socket: object) {
    const attachment = this.sockets.get(socket);
    if (!attachment) return;
    this.sockets.delete(socket);
    const key = recipientKey(attachment.scope);
    if (this.recipients.get(key) === attachment) this.recipients.delete(key);
  }

  async handle(socket: object, command: Record<string, unknown>, wake: (id: string) => void) {
    const { action, authority, reviewId, after, deliveryId, claimId, entryId, deliveredAt } = command;
    if (action === "attach") {
      const grant = this.admission.verify(authority, socket);
      if (command.writerFence !== true) throw new Error("Supervisor recipient requires writer fencing");
      const scope = { workspace: grant.cwd, sessionId: grant.sessionId };
      const attachment = { authority, scope, wake, writerId: randomUUID() };
      withWriterFence(this.agentDir, scope, db => {
        db.exec("CREATE TABLE IF NOT EXISTS writer (id TEXT NOT NULL); DELETE FROM writer");
        db.prepare("INSERT INTO writer (id) VALUES (?)").run(attachment.writerId);
      });
      this.close(socket);
      // Earlier attachments may still report a durable receipt for a send they already made.
      this.sockets.set(socket, attachment);
      this.recipients.set(recipientKey(scope), attachment);
      return { status: "attached", writerId: attachment.writerId };
    }
    const attachment = this.sockets.get(socket);
    if (!attachment) throw new Error("Supervisor recipient requires an authenticated Pi attachment");
    this.admission.verify(attachment.authority, socket);
    const reviews = this.reviews();
    if (action === "list") {
      if (after !== undefined && (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0)) throw new Error("Invalid recipient cursor");
      if (reviewId !== undefined && typeof reviewId !== "string") throw new Error("Invalid Supervisor review ID");
      return { reviews: reviews.recipientDeliveries(attachment.scope, { after, id: reviewId }).map(review => ({
        scenario: review.scenario, delivery: review.delivery!,
      })) };
    }
    if (action !== "claim" && action !== "release-unsent" && action !== "receipt" && action !== "check") throw new Error("Unknown Supervisor recipient action");
    if (typeof reviewId !== "string" || typeof deliveryId !== "string") throw new Error("Invalid Supervisor delivery reference");
    const key = recipientKey(attachment.scope);
    if (action !== "receipt" && this.recipients.get(key) !== attachment) return { status: "unavailable" };
    const [review] = reviews.recipientDeliveries(attachment.scope, { id: reviewId });
    const delivery = review?.delivery;
    if (!delivery || delivery.deliveryId !== deliveryId) return { status: "unavailable" };
    if (action === "release-unsent") {
      if (typeof claimId !== "string") throw new Error("Invalid Supervisor delivery claim");
      const released = withSupervisorRecipientWriter(this.agentDir, attachment.scope, attachment.writerId,
        () => reviews.releaseUnsentDeliveryClaim(delivery, { claimId, writerId: attachment.writerId }));
      return { status: released ? "released" : "unavailable" };
    }
    if (action === "receipt") {
      if (typeof entryId !== "string" || typeof deliveredAt !== "number") throw new Error("Invalid Supervisor recipient receipt");
      reviews.recordDeliveryReceipt(delivery, { entryId, deliveredAt, deliveryId, recipient: delivery.owner, approvedText: delivery.approvedText });
      return { status: "recorded" };
    }
    const revision = reviewRevision(this.agentDir, review.scenario);
    if (!revision || delivery.status !== "pending" || delivery.attempts) return { status: "unavailable" };
    let current: SupervisorReviewRevision | undefined;
    try { current = await this.current(review); } catch { return { status: "unavailable" }; }
    if (!current || this.recipients.get(key) !== attachment || reviewRevision(this.agentDir, review.scenario) !== revision)
      return { status: "unavailable" };
    this.admission.verify(attachment.authority, socket);
    return withSupervisorRecipientWriter(this.agentDir, attachment.scope, attachment.writerId, () => {
      if (action === "check") return { status: reviews.invalidate(delivery, current).delivery?.status };
      const claim = reviews.claimDelivery(delivery, current, attachment.writerId);
      return claim.started ? { status: "claimed", claimId: claim.claimId } : { status: "unavailable" };
    }) ?? { status: "unavailable" };
  }
}
