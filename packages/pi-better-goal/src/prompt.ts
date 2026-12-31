/**
 * Goal-owned guidance delivered as a deduplicated tail custom message.
 *
 * Volatile Goal state (paused notices, running background IDs, holds, and
 * workflow overrides) must never mutate `sections.goal` or return
 * `systemPrompt`: both rewrite the system-prompt prefix and invalidate the
 * prompt/KV cache (and returning `systemPrompt` sets `forceSystemPrompt`).
 *
 * Instead, emit a hidden tail `custom_message` only when the rendered guidance
 * changes (or after compaction drops it from the model-visible projection),
 * matching `pi-better-harness:outcome-update` in task-context.
 */
export const GOAL_GUIDANCE_UPDATE = "pi-better-goal:guidance-update";

/** The minimum session context this module needs to deduplicate guidance. */
export interface GuidanceSessionContext {
  sessionManager?: {
    buildSessionProjection?(): { messages: readonly unknown[] };
    getBranch?(): readonly unknown[];
  };
}

/** Return shape consumed by Pi's `before_agent_start` runner. */
export interface BeforeAgentStartMessageResult {
  message: {
    customType: typeof GOAL_GUIDANCE_UPDATE;
    display: false;
    content: string;
    details?: { stateKey: string };
  };
}

interface PreviousGuidance {
  content: string;
  stateKey?: string;
}

function readMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string"
      ? (block as { text: string }).text
      : ""))
    .join("");
}

function latestGuidance(ctx: GuidanceSessionContext): PreviousGuidance | null {
  const manager = ctx.sessionManager;
  if (!manager) return null;
  const entries = typeof manager.buildSessionProjection === "function"
    ? manager.buildSessionProjection().messages
    : typeof manager.getBranch === "function"
      ? manager.getBranch()
      : [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as {
      role?: unknown;
      type?: unknown;
      customType?: unknown;
      content?: unknown;
      details?: unknown;
    };
    if (candidate.customType !== GOAL_GUIDANCE_UPDATE) continue;
    if ("role" in candidate ? candidate.role !== "custom" : candidate.type !== "custom_message") continue;
    const content = readMessageContent(candidate.content);
    if (!content) continue;
    const stateKey = candidate.details && typeof candidate.details === "object" && typeof (candidate.details as { stateKey?: unknown }).stateKey === "string"
      ? (candidate.details as { stateKey: string }).stateKey
      : undefined;
    return stateKey !== undefined ? { content, stateKey } : { content };
  }
  return null;
}

/**
 * Deliver Goal guidance as a tail custom message when it differs from the
 * latest model-visible guidance message (or when the state key advanced).
 *
 * Returning `undefined` leaves the system prompt prefix untouched and avoids
 * repeating identical guidance across turns.
 */
export function publishGoalGuidance(
  ctx: GuidanceSessionContext,
  stateKey: string | (() => string),
  ...parts: Array<string | undefined | false>
): BeforeAgentStartMessageResult | undefined {
  const text = parts
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n\n");
  if (!text) return undefined;
  const key = typeof stateKey === "function" ? stateKey() : stateKey;
  const previous = latestGuidance(ctx);
  if (previous && previous.content === text && previous.stateKey === key) return undefined;
  return {
    message: {
      customType: GOAL_GUIDANCE_UPDATE,
      display: false,
      content: text,
      ...(key ? { details: { stateKey: key } } : {}),
    },
  };
}
