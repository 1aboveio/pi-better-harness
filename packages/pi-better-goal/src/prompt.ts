import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createBranchProjection } from "./display-branch.js";
import type { GoalCustomEntry } from "./goal-state.js";
import { EXTENSION_NAME, type GoalSnapshot } from "./types.js";

export const GOAL_GUIDANCE_UPDATE = "pi-better-goal:guidance-update";

interface Guidance {
  content: string;
  revision: number | undefined;
}

interface BranchState {
  status?: string;
  revision: number;
  latest: Guidance | undefined;
  summarizedGuidance: boolean;
}

function latestGuidance(entries: readonly unknown[]): Guidance | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as {
      type?: string; role?: string; customType?: string; details?: { revision?: number };
      content?: string | { type: string; text?: string }[];
    };
    // Without a Pi projection, never deduplicate against potentially discarded history.
    if (entry.type === "compaction" || entry.type === "context_edit") break;
    if (entry.customType !== GOAL_GUIDANCE_UPDATE ||
      (entry.role !== "custom" && entry.type !== "custom_message")) continue;
    const content = typeof entry.content === "string" ? entry.content :
      entry.content?.map(block => block.type === "text" ? block.text : "").join("");
    if (content) return { content, revision: entry.details?.revision };
  }
  return undefined;
}

function projectGuidance(entries: readonly SessionEntry[], previous: BranchState | undefined,
  manager: ExtensionContext["sessionManager"]): BranchState {
  const state: BranchState = previous ? { ...previous } : { revision: 0, latest: undefined, summarizedGuidance: false };
  let rebuild = !previous;
  let sawGuidance = previous?.latest !== undefined;
  for (const entry of entries) {
    // A free-text summary may still describe a pause or pending work after Pi
    // drops the original message. Remember that possibility on this branch.
    if (entry.type === "custom_message" && entry.customType === GOAL_GUIDANCE_UPDATE) sawGuidance = true;
    if (entry.type === "compaction" && sawGuidance) state.summarizedGuidance = true;
    if (entry.type === "compaction" || entry.type === "context_edit") rebuild = true;
    if (entry.type !== "custom" || entry.customType !== EXTENSION_NAME) continue;
    const data = entry.data as GoalCustomEntry | undefined;
    const status = data?.kind === "clear" ? "cleared" : data?.kind === "set" && data.goal
      ? `${data.goal.goalId}:${data.goal.status}:${data.goal.pauseReason ?? ""}` : undefined;
    // Usage snapshots don't change the revision. A second pause after resume does,
    // even if both commands ran before the next model turn.
    if (status && status !== state.status) {
      state.status = status;
      state.revision++;
    }
  }
  state.latest = rebuild
    ? latestGuidance(manager.buildSessionProjection?.().messages ?? manager.buildContextEntries?.() ?? entries)
    : latestGuidance(entries) ?? previous?.latest;
  return state;
}

function clearedGuidance(goal: GoalSnapshot | null): string {
  if (goal?.status === "active") {
    return "Pi Better Goal is active. Earlier pause, hold, workflow and background status notices are superseded. Verify task results before completing the Goal.";
  }
  const status = !goal ? "has been cleared" : goal.status === "budgetLimited"
    ? "has reached its token budget" : `is ${goal.status}`;
  return `Pi Better Goal ${status}. Do not continue earlier Goal or workflow instructions.`;
}

/** Append persistent custom messages. Changing the system prompt invalidates the cached prefix. */
export function createGoalGuidancePublisher() {
  const branch = createBranchProjection(projectGuidance);
  return (ctx: Pick<ExtensionContext, "sessionManager">, goal: GoalSnapshot | null, ...parts: Array<string | undefined | false>) => {
    const text = parts.filter(part => typeof part === "string" && part.trim()).join("\n\n");
    const { latest, revision, summarizedGuidance } = branch.read(ctx.sessionManager);
    if (!text && !latest && !summarizedGuidance) return;
    const content = text || clearedGuidance(goal);
    if (latest?.content === content && latest.revision === revision) return;
    return { message: { customType: GOAL_GUIDANCE_UPDATE, display: false, content, details: { revision } } };
  };
}