import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CallbackWakeAdmission } from "./shared-callback-batcher.js";

export interface ObservedGoalWait {
  waitId: string;
  generation: number;
  phase: "waiting" | "ready";
  goalAnchor: string | null;
  owner: { sessionId: string; workspace: string; branchId: string | null; goalId: string | null };
  dependencies: Array<{ id: string; terminalRevision: number; terminalOutcome: string | null }>;
}

/** Reserve an eligible wake at handoff. The outbox still owns receipt delivery. */
export function reserveGroupedWaitWake(pi: ExtensionAPI, ctx: ExtensionContext, wait: Pick<ObservedGoalWait, "waitId" | "generation">,
  { goalId, goalAnchor }: { goalId: string | null; goalAnchor: string | null }): CallbackWakeAdmission {
  if (process.env.PI_BETTER_BACKGROUND_GROUPED_WAKE_DISABLED === "1") return false;
  const request: { session: ExtensionContext["sessionManager"]; wait: typeof wait; goalId: string | null; goalAnchor: string | null;
    allowed: boolean; onRefused?: () => void } = { session: ctx.sessionManager, wait, goalId, goalAnchor, allowed: !goalId };
  pi.events.emit("pi-better-goal:grouped-wait-wake", request);
  return request.allowed && (request.onRefused ? { onRefused: request.onRefused } : true);
}
