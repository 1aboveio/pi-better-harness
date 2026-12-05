import type { SupervisorReviewRecord, SupervisorReviewRevision, SupervisorReviews } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import type { CatalogAdmission } from "./catalog-admission.ts";
import { reviewRevision } from "./supervisor-admission.ts";

export const SUPERVISOR_RECIPIENT_COMMAND = "runtime_supervisor_recipient";
export const SUPERVISOR_RECIPIENT_PAGE_SIZE = 16;
export const SUPERVISOR_RECIPIENT_EVENT = "runtime_supervisor_recipient_ready";

type RecipientScope = { workspace: string; sessionId: string };
type Attachment = { authority: unknown; scope: RecipientScope; wake: (id: string) => void };
type Journal = Pick<SupervisorReviews, "recipientDeliveries" | "claimDelivery" | "recordDeliveryReceipt" | "invalidate">;

/** Daemon authority only. Supply fresh revisions from the same authoritative sources used by
 * confirmation. An absent observation leaves delivery pending. Never echo the review's revisions. */
export type CurrentSupervisorReview = (review: SupervisorReviewRecord) =>
  SupervisorReviewRevision | undefined | Promise<SupervisorReviewRevision | undefined>;

export class SupervisorRecipientRuntime {
  private readonly sockets = new Map<object, Attachment>();
  private readonly recipients = new Map<string, Set<Attachment>>();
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
    for (const recipient of this.recipients.get(this.key(review.owner)) ?? []) recipient.wake(review.id);
  }

  close(socket: object) {
    const attachment = this.sockets.get(socket);
    if (!attachment) return;
    this.sockets.delete(socket);
    const key = this.key(attachment.scope);
    const recipients = this.recipients.get(key)!;
    recipients.delete(attachment);
    if (!recipients.size) this.recipients.delete(key);
  }

  async handle(socket: object, command: Record<string, unknown>, wake: (id: string) => void) {
    const { action, authority, reviewId, after, deliveryId, entryId, deliveredAt } = command;
    if (action === "attach") {
      const grant = this.admission.verify(authority, socket);
      this.close(socket);
      const scope = { workspace: grant.cwd, sessionId: grant.sessionId };
      const attachment = { authority, scope, wake };
      this.sockets.set(socket, attachment);
      const key = this.key(scope);
      const recipients = this.recipients.get(key) ?? new Set<Attachment>();
      recipients.add(attachment);
      this.recipients.set(key, recipients);
      return { status: "attached" };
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
    if (action !== "claim" && action !== "receipt" && action !== "check") throw new Error("Unknown Supervisor recipient action");
    if (typeof reviewId !== "string" || typeof deliveryId !== "string") throw new Error("Invalid Supervisor delivery reference");
    const [review] = reviews.recipientDeliveries(attachment.scope, { id: reviewId });
    const delivery = review?.delivery;
    if (!delivery || delivery.deliveryId !== deliveryId) return { status: "unavailable" };
    if (action === "receipt") {
      if (typeof entryId !== "string" || typeof deliveredAt !== "number") throw new Error("Invalid Supervisor recipient receipt");
      reviews.recordDeliveryReceipt(delivery, { entryId, deliveredAt, deliveryId, recipient: delivery.owner, approvedText: delivery.approvedText });
      return { status: "recorded" };
    }
    const revision = reviewRevision(this.agentDir, review.scenario);
    if (!revision || delivery.status !== "pending" || delivery.attempts) return { status: "unavailable" };
    let current: SupervisorReviewRevision | undefined;
    try { current = await this.current(review); } catch { return { status: "unavailable" }; }
    if (!current || this.sockets.get(socket) !== attachment || reviewRevision(this.agentDir, review.scenario) !== revision)
      return { status: "unavailable" };
    this.admission.verify(attachment.authority, socket);
    if (action === "check") return { status: reviews.invalidate(delivery, current).delivery?.status };
    return { status: reviews.claimDelivery(delivery, current).started ? "claimed" : "unavailable" };
  }

  private key({ workspace, sessionId }: RecipientScope) {
    return JSON.stringify([workspace, sessionId]);
  }
}
