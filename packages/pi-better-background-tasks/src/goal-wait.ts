import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface ObservedGoalWait {
  waitId: string;
  generation: number;
  phase: "waiting" | "ready";
  goalAnchor: string | null;
  owner: { sessionId: string; workspace: string; branchId: string | null; goalId: string | null };
  dependencies: Array<{ id: string; terminalRevision: number; terminalOutcome: string | null }>;
}

/** Read the recipient's current policy at handoff. The outbox still owns delivery. */
export function mayWakeForGroupedWait(pi: ExtensionAPI, ctx: ExtensionContext, wait: Pick<ObservedGoalWait, "waitId" | "generation">,
  { goalId, goalAnchor }: { goalId: string | null; goalAnchor: string | null }): boolean {
  if (process.env.PI_BETTER_BACKGROUND_GROUPED_WAKE_DISABLED === "1") return false;
  const request = { session: ctx.sessionManager, wait, goalId, goalAnchor, allowed: !goalId };
  pi.events.emit("pi-better-goal:grouped-wait-wake", request);
  return request.allowed;
}
