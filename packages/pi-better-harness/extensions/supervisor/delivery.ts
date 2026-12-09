import { readFileSync, realpathSync } from "node:fs";
import { parseSessionEntries, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { OUTCOME_ENTRY, type Outcome } from "../task-context/outcome-state.ts";

export const SUPERVISOR_DELIVERY = "pi-better-harness:supervisor-delivery";

export interface ApprovedSupervisorDelivery {
  readonly deliveryId: string;
  readonly owner: Readonly<{ workspace: string; sessionId: string; branchId: string }>;
  readonly outcomeId: string;
  readonly approvedText: string;
  readonly eventId?: string;
}

export type SupervisorDeliveryState = "pending" | "in-flight" | "indeterminate";
export type SupervisorDeliveryResult =
  | { status: "receipt"; deliveryId: string; entryId: string; deliveredAt: number }
  | { status: "pending"; reason: "recipient-unavailable" | "scope-changed" | "transcript-unavailable" | "boundary-unavailable" | "claim-unavailable" }
  | { status: "in-flight" }
  | { status: "indeterminate"; reason: "no-receipt" | "conflicting-entry" | "claim-failed"; error?: unknown };

type RecipientContext = Pick<ExtensionContext, "cwd" | "sessionManager" | "isIdle">;
type DeliveryRecipient = {
  currentContext(): RecipientContext | undefined;
  /** The existing delivery and Goal rules permit an idle, no-turn append at this boundary. */
  allowsNoTurnAppend(ctx: RecipientContext): boolean;
  /** True only inside a confined boundary of the eligible foreground run. */
  allowsSteer?(ctx: RecipientContext): boolean;
  /** Atomically and durably move this exact delivery from never-attempted pending to in-flight. */
  claimPending(delivery: ApprovedSupervisorDelivery): Promise<boolean>;
  /** Commit the send authority of an initially recoverable steering reservation. */
  armSteering?(): Promise<boolean>;
  /** Invoke append synchronously only while the claiming attachment is still the writer. */
  appendAsCurrentWriter(append: () => void): boolean;
  steeringInvoked?(): void;
  /** Attest that the same writer returned before invoking sendMessage. */
  releaseUnsentClaim?(delivery: ApprovedSupervisorDelivery): Promise<void>;
};

function inScope(leaf: string | null, entries: Map<string, SessionEntry>, delivery: ApprovedSupervisorDelivery) {
  let branchMatches = false;
  let outcomeMatches = false;
  for (let remaining = entries.size; leaf !== null && remaining > 0; remaining--) {
    const entry = entries.get(leaf);
    if (!entry) return false;
    branchMatches ||= entry.id === delivery.owner.branchId;
    if (!outcomeMatches && entry.type === "custom" && entry.customType === OUTCOME_ENTRY) {
      const data = entry.data as { version?: number; outcome?: Outcome } | undefined;
      if (entry.id !== delivery.outcomeId || data?.version !== 1 || data.outcome?.status !== "active"
        || typeof data.outcome.objective !== "string" || !data.outcome.objective.trim()) return false;
      outcomeMatches = true;
    }
    if (branchMatches && outcomeMatches) return true;
    leaf = entry.parentId;
  }
  return false;
}

function inspectTranscript(ctx: RecipientContext, delivery: ApprovedSupervisorDelivery) {
  const file = ctx.sessionManager.getSessionFile();
  if (!file) return;
  let transcript: string;
  try {
    transcript = readFileSync(file, "utf8");
  } catch {
    return;
  }
  // A file path can exist in SessionManager before Pi flushes any entries.
  if (!transcript.endsWith("\n")) return;
  const [header, ...entries] = parseSessionEntries(transcript);
  if (header?.type !== "session" || header.id !== delivery.owner.sessionId) return;
  const index = new Map<string, SessionEntry>();
  const matches = [];
  for (const entry of entries) {
    if (!entry || entry.type === "session") continue;
    index.set(entry.id, entry);
    if (entry.type === "custom_message" && entry.customType === SUPERVISOR_DELIVERY
      && (entry.details as { deliveryId?: string } | undefined)?.deliveryId === delivery.deliveryId) matches.push(entry);
  }
  const match = matches[0];
  if (!match) return { index };
  const deliveredAt = Date.parse(match.timestamp);
  const proof: SupervisorDeliveryResult = matches.length === 1 && match.content === delivery.approvedText && Number.isFinite(deliveredAt)
    && match.display === true && inScope(match.parentId, index, delivery)
    ? { status: "receipt", deliveryId: delivery.deliveryId, entryId: match.id, deliveredAt }
    : { status: "indeterminate", reason: "conflicting-entry" };
  return { index, proof };
}

/** Call at a recipient delivery boundary. The context and send API must belong to the same attachment.
 * The caller owns the immutable approval and a durable claim that survives reconnect and lease expiry.
 * Only a confirmed pre-send refusal on the claiming writer can release the claim. An orphaned
 * claim is reconciled from persisted transcript evidence. */
export async function reconcileSupervisorDelivery(
  pi: Pick<ExtensionAPI, "sendMessage">,
  recipient: DeliveryRecipient,
  delivery: ApprovedSupervisorDelivery,
  state: SupervisorDeliveryState,
): Promise<SupervisorDeliveryResult> {
  const observe = (maySend: boolean): SupervisorDeliveryResult | { status: "ready"; ctx: RecipientContext; steer: boolean } => {
    const ctx = recipient.currentContext();
    if (!ctx || workspace(ctx.cwd) !== delivery.owner.workspace || ctx.sessionManager.getSessionId() !== delivery.owner.sessionId)
      return { status: "pending", reason: "recipient-unavailable" };
    const transcript = inspectTranscript(ctx, delivery);
    if (transcript?.proof) return transcript.proof;
    if (!transcript) return { status: "pending", reason: "transcript-unavailable" };
    if (!inScope(ctx.sessionManager.getLeafId(), transcript.index, delivery))
      return { status: "pending", reason: "scope-changed" };
    const steer = !ctx.isIdle();
    if (!maySend || !(steer ? recipient.allowsSteer?.(ctx) : recipient.allowsNoTurnAppend(ctx)))
      return { status: "pending", reason: "boundary-unavailable" };
    return { status: "ready", ctx, steer };
  };

  const initial = observe(state === "pending");
  if (initial.status === "receipt" || initial.status === "indeterminate") return initial;
  if (state === "in-flight") return { status: "in-flight" };
  if (state === "indeterminate") return { status: "indeterminate", reason: "no-receipt" };
  if (initial.status !== "ready") return initial;
  const manager = initial.ctx.sessionManager;
  try {
    if (!(await recipient.claimPending(delivery))) return { status: "pending", reason: "claim-unavailable" };
  } catch (error) {
    return { status: "indeterminate", reason: "claim-failed", error };
  }

  const refuse = async (result: ReturnType<typeof observe>): Promise<SupervisorDeliveryResult> => {
    if ((result.status === "ready" || result.status === "pending" && result.reason !== "recipient-unavailable")
      && recipient.currentContext() === initial.ctx && initial.ctx.sessionManager === manager) {
      await recipient.releaseUnsentClaim?.(delivery);
    }
    return result.status === "ready" ? { status: "pending", reason: "boundary-unavailable" } : result;
  };
  let current = observe(true);
  if (current.status !== "ready" || current.steer !== initial.steer) return refuse(current);
  if (current.steer && recipient.armSteering) {
    try {
      if (!await recipient.armSteering()) {
        await recipient.releaseUnsentClaim?.(delivery);
        return { status: "pending", reason: "claim-unavailable" };
      }
    } catch (error) {
      return { status: "indeterminate", reason: "claim-failed", error };
    }
    current = observe(true);
    if (current.status !== "ready" || !current.steer) return refuse(current);
  }
  if (current.ctx !== initial.ctx || current.ctx.sessionManager !== manager)
    return { status: "pending", reason: "recipient-unavailable" };
  let error: unknown;
  try {
    if (!recipient.appendAsCurrentWriter(() => {
      if (current.steer) recipient.steeringInvoked?.();
      pi.sendMessage({
        customType: SUPERVISOR_DELIVERY, content: delivery.approvedText, display: true,
        details: { deliveryId: delivery.deliveryId, ...(delivery.eventId && { eventId: delivery.eventId }) },
      }, current.steer ? { deliverAs: "steer", triggerTurn: true } : { triggerTurn: false });
    })) return { status: "pending", reason: "recipient-unavailable" };
  } catch (cause) {
    error = cause;
  }
  if (current.steer && error === undefined) return { status: "in-flight" };
  // A successful call can still lack a persisted entry. Evidence comes from the actual custom message.
  const proof = inspectTranscript(current.ctx, delivery)?.proof;
  return proof ?? { status: "indeterminate", reason: "no-receipt", ...(error === undefined ? {} : { error }) };
}

function workspace(cwd: string) {
  try { return realpathSync(cwd); } catch { return undefined; }
}
