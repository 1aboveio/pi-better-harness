import type { DecisionView } from "./decision.js";
import { EXTENSION_NAME } from "./types.js";

export const GOAL_DISPATCH_ENTRY = "pi-better-goal:dispatch";

export interface DispatchReceipt {
  version: 1;
  goalId: string;
  id: string;
  actionKey: string;
  phase: "reserved" | "accepted" | "started" | "settled";
  outcome?: "suppressed";
}

interface EntryLike { type: string; customType?: string; data?: unknown; details?: unknown }

export function readDispatch(entries: readonly EntryLike[], goalId: string): DispatchReceipt | undefined {
  let delivered: string | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.type === "custom_message" && entry.customType === EXTENSION_NAME) {
      delivered ??= dispatchMessageId(entry);
    }
    if (entry.type !== "custom" || entry.customType !== GOAL_DISPATCH_ENTRY) continue;
    const receipt = entry.data as Partial<DispatchReceipt> | undefined;
    if (receipt?.version !== 1 || receipt.goalId !== goalId || typeof receipt.id !== "string" ||
        typeof receipt.actionKey !== "string") continue;
    if (receipt.phase === "settled") return receipt as DispatchReceipt;
    if (receipt.phase === "accepted" || receipt.phase === "started" || receipt.phase === "reserved") {
      // Transcript delivery proves acceptance, even if Pi disconnected before
      // our receipt was written. It supplies no evidence of a live run now.
      return { ...receipt, phase: receipt.phase === "reserved" && delivered === receipt.id ? "accepted" : receipt.phase } as DispatchReceipt;
    }
  }
}

export function dispatchMessageId(message: { details?: unknown }): string | undefined {
  const id = (message.details as { dispatchId?: unknown } | undefined)?.dispatchId;
  return typeof id === "string" ? id : undefined;
}

export const dispatchMarker = (id: string) => `Goal continuation receipt: ${id}`;

export function dispatchDecision(receipt: DispatchReceipt, live: boolean, owner: string): DecisionView {
  const queued = receipt.phase === "accepted";
  return {
    state: queued ? "waiting" : "stalled", owner, actionKey: receipt.actionKey,
    reason: queued ? "Continuation queued. Waiting for the original start receipt."
      : live && receipt.phase === "reserved" ? "Waiting for acceptance of the original continuation."
      : "The coordinator cannot confirm the original continuation's current state. It may still be running.",
    nextAction: "Use /goal recheck to inspect the original dispatch receipt.",
  };
}
