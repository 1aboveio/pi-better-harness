import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { SupervisorReviewRecord, SupervisorReviewRevision, SupervisorReviews } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import type { CatalogAdmission } from "./catalog-admission.ts";
import { isSqliteLockContention } from "./log-checkpoints.ts";
import { reviewRevision } from "./supervisor-admission.ts";
import { isEventScenario } from "./supervisor-scenarios.ts";
import { isSupervisorScopeRevision, unknownSupervisorObservation, type SupervisorSubjectObservation } from "./supervisor-scope.ts";
// @ts-expect-error Generated canonical coordinator.
import { supervisorRecipientHintPath } from "./domain/coordinator/src/supervisor-recipient-hint.mjs";

export { supervisorRecipientHintPath };

export const SUPERVISOR_RECIPIENT_COMMAND = "runtime_supervisor_recipient";
export const SUPERVISOR_RECIPIENT_PAGE_SIZE = 16;
export const SUPERVISOR_RECIPIENT_EVENT = "runtime_supervisor_recipient_ready";
const WRITER_FENCE_BUSY_MS = 250;

type RecipientScope = { workspace: string; sessionId: string };
export type SupervisorWake = { type: typeof SUPERVISOR_RECIPIENT_EVENT; reviewId: string } |
  { type: "runtime_supervisor_event_ready" } |
  { type: "runtime_supervisor_event_verify"; eventId: string; nonce: string; branch?: string; scenario?: string } |
  { type: "runtime_supervisor_subject_observe"; nonce: string } |
  { type: "runtime_supervisor_scope_verify"; branch: string; outcome: string; nonce: string };
type CheckEvidence = boolean | SupervisorSubjectObservation;
type Attachment = { authority: unknown; scope: RecipientScope; wake: (event: SupervisorWake) => void; writerId: string; events: boolean;
  queued?: string;
  checks: Map<string, (evidence: CheckEvidence | undefined) => void> };
type Journal = Pick<SupervisorReviews, "recipientRevision" | "recipientDeliveries" | "claimDelivery" | "armSteeringClaim" | "hasArmedDeliveryClaim" | "recoverSteeringReservation" |
  "releaseUnsentDeliveryClaim" | "recordDeliveryReceipt" | "invalidate">;

function recipientKey({ workspace, sessionId }: RecipientScope) {
  return JSON.stringify([workspace, sessionId]);
}

// One stable lock per session. The kernel releases it on process exit, with no lease expiry.
function withWriterFence<T>(agentDir: string, scope: RecipientScope, run: (db: DatabaseSync) => T): T | undefined {
  const key = createHash("sha256").update(recipientKey(scope)).digest("hex");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  // Catalog admission already creates and validates this private directory.
  const db = new DatabaseSync(join(agentDir, "catalog-host-admission", `recipient-${key}.sqlite`));
  try {
    db.exec(`PRAGMA busy_timeout = ${WRITER_FENCE_BUSY_MS}`);
    try { db.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      // No claim, attachment, or append ran if acquiring the fence failed.
      if (isSqliteLockContention(error)) return undefined;
      throw error;
    }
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

function writerIdentity(db: DatabaseSync): string | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='writer'").get()) return null;
  return db.prepare("SELECT id FROM writer").get()?.id as string | undefined ?? null;
}

/** Daemon authority only. Supply fresh revisions from the same authoritative sources used by
 * confirmation. An absent observation leaves delivery pending. Never echo the review's revisions. */
export type CurrentSupervisorReview = (review: SupervisorReviewRecord) =>
  SupervisorReviewRevision | undefined | Promise<SupervisorReviewRevision | undefined>;

export class SupervisorRecipientRuntime {
  private readonly sockets = new Map<object, Attachment>();
  private readonly recipients = new Map<string, Attachment>();
  private readonly agentDir: string;
  private readonly settingsRoot: string;
  private readonly admission: CatalogAdmission;
  private readonly reviews: () => Journal;
  private readonly current: CurrentSupervisorReview;
  private readonly attached?: (scope: RecipientScope, path: unknown) => void;
  private readonly scopeOnlyReview?: (review: SupervisorReviewRecord) => boolean;
  private readonly sharedWriters: boolean;

  constructor(agentDir: string, admission: CatalogAdmission, reviews: () => Journal, current: CurrentSupervisorReview,
    attached?: (scope: RecipientScope, path: unknown) => void, settingsRoot = agentDir,
    scopeOnlyReview?: (review: SupervisorReviewRecord) => boolean, sharedWriters = false) {
    this.agentDir = agentDir;
    this.settingsRoot = settingsRoot;
    this.admission = admission;
    this.reviews = reviews;
    this.current = current;
    this.attached = attached;
    this.scopeOnlyReview = scopeOnlyReview;
    this.sharedWriters = sharedWriters;
  }

  /** Invoke after confirmation commits. The wake contains an ID only. */
  notify(review: SupervisorReviewRecord) {
    if (review.delivery?.status !== "pending" || review.owner.kind !== "parent-session" || review.owner.assignmentId != null) return;
    if (!reviewRevision(this.settingsRoot, review.scenario, review.owner.sessionId)) return;
    this.recipients.get(recipientKey(review.owner))?.wake({ type: SUPERVISOR_RECIPIENT_EVENT, reviewId: review.id });
  }

  eventScope(socket: object) {
    return this.eventBinding(socket).scope;
  }

  eventBinding(socket: object) {
    const attachment = this.sockets.get(socket);
    if (!attachment?.events || this.recipients.get(recipientKey(attachment.scope)) !== attachment) throw new Error("Supervisor observation requires the current Pi owner.");
    if (this.sharedWriters && this.scopeWriter(attachment.scope) !== attachment.writerId) throw new Error("Supervisor recipient writer was replaced.");
    const grant = this.admission.verify(attachment.authority, socket);
    return { scope: attachment.scope, writerId: attachment.writerId, sessionFile: grant.supervisorSessionFile as unknown };
  }

  observing(scope: RecipientScope) { return this.recipients.get(recipientKey(scope))?.events === true; }

  queueObserved(scope: RecipientScope, deliveryId: string) {
    const attachment = this.recipients.get(recipientKey(scope));
    return attachment?.queued === deliveryId && (!this.sharedWriters || this.scopeWriter(scope) === attachment.writerId);
  }

  scopeWriter(scope: RecipientScope) { return withWriterFence(this.agentDir, scope, writerIdentity); }

  withScopeWriter<T>(scope: RecipientScope, run: () => T, expected: string | null) {
    return withWriterFence(this.agentDir, scope, db => writerIdentity(db) === expected ? run() : undefined);
  }

  notifyEvent(scope: RecipientScope) {
    const attachment = this.recipients.get(recipientKey(scope));
    if (attachment?.events) attachment.wake({ type: "runtime_supervisor_event_ready" });
  }

  verifyEvent(scope: RecipientScope, eventId: string, branch?: string, scenario?: string) {
    if (!this.observing(scope)) return;
    return this.check(scope, nonce => ({ type: "runtime_supervisor_event_verify", eventId, nonce, branch, scenario }))?.then(booleanEvidence);
  }

  verifyScope(scope: RecipientScope, branch: string, outcome: string) {
    return this.check(scope, nonce => ({ type: "runtime_supervisor_scope_verify", branch, outcome, nonce }))?.then(booleanEvidence);
  }

  async observeSubject(scope: RecipientScope) {
    const evidence = this.observing(scope) && await this.check(scope, nonce => ({ type: "runtime_supervisor_subject_observe", nonce }));
    return evidence && typeof evidence === "object" ? evidence : unknownSupervisorObservation();
  }

  private check(scope: RecipientScope, event: (nonce: string) => SupervisorWake) {
    const key = recipientKey(scope);
    const attachment = this.recipients.get(key);
    if (!attachment) return;
    if (this.sharedWriters && this.scopeWriter(scope) !== attachment.writerId) return;
    if (attachment.checks.size >= 16) return Promise.resolve(undefined);
    const nonce = randomUUID();
    const evidence = new Promise<CheckEvidence | undefined>(resolve => {
      const finish = (fresh: CheckEvidence | undefined) => {
        clearTimeout(timer);
        attachment.checks.delete(nonce);
        resolve(this.recipients.get(key) === attachment ? fresh : undefined);
      };
      const timer = setTimeout(() => finish(undefined), 2000);
      attachment.checks.set(nonce, finish);
      attachment.wake(event(nonce));
    });
    return this.sharedWriters ? evidence.then(fresh => fresh !== undefined && this.scopeWriter(scope) === attachment.writerId ? fresh : undefined) : evidence;
  }

  close(socket: object) {
    const attachment = this.sockets.get(socket);
    if (!attachment) return;
    this.sockets.delete(socket);
    for (const finish of attachment.checks.values()) finish(undefined);
    const key = recipientKey(attachment.scope);
    if (this.recipients.get(key) === attachment) this.recipients.delete(key);
  }

  async handle(socket: object, command: Record<string, unknown>, wake: (event: SupervisorWake) => void) {
    const { action, authority, reviewId, after, deliveryId, claimId, entryId, deliveredAt } = command;
    if (action === "attach") {
      const grant = this.admission.verify(authority, socket);
      if (command.writerFence !== true) throw new Error("Supervisor recipient requires writer fencing");
      const scope = { workspace: grant.cwd, sessionId: grant.sessionId };
      const attachment: Attachment = { authority, scope, wake, writerId: randomUUID(), events: command.events === true, checks: new Map() };
      const attached = withWriterFence(this.agentDir, scope, db => {
        db.exec("CREATE TABLE IF NOT EXISTS writer (id TEXT NOT NULL); DELETE FROM writer");
        db.prepare("INSERT INTO writer (id) VALUES (?)").run(attachment.writerId);
        return true;
      });
      if (!attached) throw new Error("runtime-overloaded: Supervisor recipient writer is busy");
      this.close(socket);
      // Earlier attachments may still report a durable receipt for a send they already made.
      this.sockets.set(socket, attachment);
      this.recipients.set(recipientKey(scope), attachment);
      this.attached?.(scope, grant.supervisorSessionFile);
      if (process.platform !== "win32") {
        try { closeSync(openSync(supervisorRecipientHintPath(this.agentDir, scope), "wx", 0o600)); }
        catch { /* A marker may already exist. The revision also supports repair without a watch. */ }
      }
      return { status: "attached", writerId: attachment.writerId, steeringReservations: true, recipientRevision: this.reviews().recipientRevision(scope) };
    }
    if (action === "verify-event" || action === "verify-scope" || action === "observe-subject") {
      const attachment = this.sockets.get(socket);
      if (!attachment || this.recipients.get(recipientKey(attachment.scope)) !== attachment) throw new Error("Supervisor verification requires the current Pi owner.");
      this.admission.verify(attachment.authority, socket);
      if (typeof command.nonce !== "string") throw new Error("Invalid Supervisor verification response.");
      if (action === "observe-subject") {
        const snapshot = command.snapshot as SupervisorSubjectObservation | undefined;
        if (snapshot?.coverage === "observed" && (!isSupervisorScopeRevision(snapshot.subject?.revision) ||
          snapshot.subject?.workspace !== attachment.scope.workspace || snapshot.subject?.sessionId !== attachment.scope.sessionId))
          throw new Error("Invalid Supervisor subject observation.");
        attachment.checks.get(command.nonce)?.(snapshot?.coverage === "observed" ? snapshot : undefined);
      } else {
        if (typeof command.fresh !== "boolean") throw new Error("Invalid Supervisor verification response.");
        attachment.checks.get(command.nonce)?.(command.fresh);
      }
      return { status: "verified" };
    }
    const attachment = this.sockets.get(socket);
    if (!attachment) throw new Error("Supervisor recipient requires an authenticated Pi attachment");
    if (action === "revision") {
      this.admission.verifyRevisionGrant(attachment.authority, socket);
      return { revision: this.reviews().recipientRevision(attachment.scope) };
    }
    this.admission.verify(attachment.authority, socket);
    const reviews = this.reviews();
    if (action === "list") {
      if (after !== undefined && (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0)) throw new Error("Invalid recipient cursor");
      if (reviewId !== undefined && typeof reviewId !== "string") throw new Error("Invalid Supervisor review ID");
      const listed = reviews.recipientDeliveries(attachment.scope, { after, id: reviewId });
      return { reviews: listed.map(row => {
        const delivery = row.delivery!;
        const review = delivery.attempts === 1 && delivery.status === "pending" && this.recipients.get(recipientKey(attachment.scope)) === attachment
          ? withSupervisorRecipientWriter(this.agentDir, attachment.scope, attachment.writerId,
            () => reviews.recoverSteeringReservation(delivery, attachment.writerId)) ?? row : row;
        return {
          scenario: review.scenario, delivery: review.delivery!, ...(isEventScenario(review.scenario) && {
            eventId: review.subject, ...(this.scopeOnlyReview?.(review) && { scopeOnly: true }),
          }),
        };
      }) };
    }
    if (action !== "claim" && action !== "reserve" && action !== "arm" && action !== "release-unsent" && action !== "receipt" && action !== "check" && action !== "queued") throw new Error("Unknown Supervisor recipient action");
    if (typeof reviewId !== "string" || typeof deliveryId !== "string") throw new Error("Invalid Supervisor delivery reference");
    const key = recipientKey(attachment.scope);
    if (action !== "receipt" && this.recipients.get(key) !== attachment) return { status: "unavailable" };
    const [review] = reviews.recipientDeliveries(attachment.scope, { id: reviewId });
    const delivery = review?.delivery;
    if (!delivery || delivery.deliveryId !== deliveryId) return { status: "unavailable" };
    if (action === "queued") {
      if (typeof claimId !== "string" || !reviews.hasArmedDeliveryClaim(delivery, { claimId, writerId: attachment.writerId }))
        return { status: "unavailable" };
      attachment.queued = deliveryId;
      return { status: "observed" };
    }
    if (action === "release-unsent") {
      if (typeof claimId !== "string") throw new Error("Invalid Supervisor delivery claim");
      const released = withSupervisorRecipientWriter(this.agentDir, attachment.scope, attachment.writerId,
        () => reviews.releaseUnsentDeliveryClaim(delivery, { claimId, writerId: attachment.writerId }));
      return { status: released ? "released" : "unavailable" };
    }
    if (action === "receipt") {
      if (typeof entryId !== "string" || typeof deliveredAt !== "number") throw new Error("Invalid Supervisor recipient receipt");
      reviews.recordDeliveryReceipt(delivery, { entryId, deliveredAt, deliveryId, recipient: delivery.owner, approvedText: delivery.approvedText });
      if (attachment.queued === deliveryId) attachment.queued = undefined;
      return { status: "recorded" };
    }
    const setting = () => reviewRevision(this.settingsRoot, review.scenario, attachment.scope.sessionId);
    const revision = setting();
    if (action === "arm") {
      if (typeof claimId !== "string") throw new Error("Invalid Supervisor delivery claim");
      const armed = revision && withSupervisorRecipientWriter(this.agentDir, attachment.scope, attachment.writerId,
        () => setting() === revision && reviews.armSteeringClaim(delivery, { claimId, writerId: attachment.writerId }));
      return armed ? { status: "armed", claimId: armed } : { status: "unavailable" };
    }
    // Event checks can retire stale deliveries after their owner loses eligibility.
    if ((!revision && (action !== "check" || !isEventScenario(review.scenario))) || delivery.status !== "pending" || delivery.attempts)
      return { status: "unavailable" };
    let current: SupervisorReviewRevision | undefined;
    try { current = await this.current(review); } catch { return { status: "unavailable" }; }
    if (!current || this.recipients.get(key) !== attachment) return { status: "unavailable" };
    this.admission.verify(attachment.authority, socket);
    return withSupervisorRecipientWriter(this.agentDir, attachment.scope, attachment.writerId, () => {
      if (setting() !== revision) return { status: "unavailable" };
      if (action === "check") return { status: reviews.invalidate(delivery, current).delivery?.status };
      const claim = reviews.claimDelivery(delivery, current, attachment.writerId, action === "reserve");
      return claim.started ? { status: "claimed", claimId: claim.claimId } : { status: "unavailable" };
    }) ?? { status: "unavailable" };
  }
}

function booleanEvidence(value: CheckEvidence | undefined) {
  return typeof value === "boolean" ? value : undefined;
}
