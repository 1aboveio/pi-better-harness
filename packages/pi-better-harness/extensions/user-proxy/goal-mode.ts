import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createDisplayBranch } from "pi-better-goal/src/display-branch.ts";
import { reconstructDisplayGoal, reconstructGoalSnapshot } from "pi-better-goal/src/goal-state.ts";
import { sensitiveText, type Decision, type Question } from "./decision.ts";
import { ENTRY } from "./evidence.ts";
import { USER_PROXY_SOURCE } from "./renderer.ts";
import { autoModeValues, readAutoMode, type AutoMode, type EffectiveAutoMode } from "./settings.ts";

const MODE_ENTRY = "harness-user-proxy:goal-mode";
export const GOAL_MODE_CHANGED = "harness-user-proxy:goal-mode-changed";

function modeEntry(entry: SessionEntry) {
  if (entry.type !== "custom" || entry.customType !== MODE_ENTRY) return;
  const data = entry.data as { goalId?: string; mode?: AutoMode } | undefined;
  if (typeof data?.goalId === "string" && (data.mode === "off" || data.mode === "auto")) {
    return { goalId: data.goalId, mode: data.mode, revision: entry.id };
  }
}

export function setGoalMode(pi: ExtensionAPI, ctx: ExtensionContext, goalId: string, mode: AutoMode): void {
  if (!autoModeValues.includes(mode)) throw new Error("Invalid Goal Autopilot selection.");
  const entries = ctx.sessionManager.getBranch();
  const goal = reconstructGoalSnapshot(entries);
  if (!goalId || goal?.goalId !== goalId || goal.status === "complete") {
    throw new Error("Autopilot mode can only be changed for the current unfinished Goal.");
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = modeEntry(entries[i]);
    if (entry?.goalId !== goalId) continue;
    if (entry.mode === mode) return;
    break;
  }
  pi.appendEntry(MODE_ENTRY, { goalId, mode });
  pi.events.emit(GOAL_MODE_CHANGED, { sessionId: ctx.sessionManager.getSessionId(), goalId });
}

function plainText(value: unknown): string {
  if (typeof value !== "string") return "";
  return stripVTControlCharacters(value).replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
}

function excerpt(text: string) {
  const chars = Array.from(text);
  return chars.length <= 240 ? text : `${chars.slice(0, 239).join("")}…`;
}

function deliveredDecision(data: unknown, goalId: string): string | undefined {
  const row = data as { goalId?: string; source?: string; mode?: string; receipt?: string; requestId?: string;
    questions?: Question[]; decision?: Decision } | undefined;
  if (row?.goalId !== goalId || row.source !== USER_PROXY_SOURCE || row.mode !== "auto" || row.receipt !== "delivered" ||
      typeof row.requestId !== "string" || !row.requestId || !Array.isArray(row.questions) ||
      !row.questions.length || row.questions.length > 4 || !Array.isArray(row.decision?.answers) ||
      row.decision.answers.length !== row.questions.length) return;

  const reason = plainText(row.decision.rationale);
  const fields: string[] = [reason];
  const answers: string[] = [];
  for (const [index, q] of row.questions.entries()) {
    const answer = row.decision.answers[index];
    const question = plainText(q?.question);
    if (!question || answer?.questionIndex !== index) return;
    const choices = Array.isArray(answer.optionIndexes)
      ? answer.optionIndexes.map(i => Number.isInteger(i) && Array.isArray(q.options) ? plainText(q.options[i]?.label) : "")
      : [plainText(answer.text)];
    if (!choices.length || choices.some(choice => !choice)) return;
    fields.push(question, ...choices);
    answers.push(`Question: ${excerpt(question)} · Choice: ${excerpt(choices.join(", "))}`);
  }
  if (!reason || sensitiveText(fields)) return;
  return `${answers.join(" | ")} · Reason: ${excerpt(reason)}`;
}

export function goalModeSnapshot(entries: readonly SessionEntry[], goalId: string): { mode?: AutoMode; decisions: string[] } {
  let mode: AutoMode | undefined;
  const decisions: string[] = [];
  if (goalId) for (const entry of entries) {
    if (entry.type !== "custom") continue;
    const selection = modeEntry(entry);
    if (selection?.goalId === goalId) mode = selection.mode;
    if (entry.customType === ENTRY) {
      const decision = deliveredDecision(entry.data, goalId);
      if (decision) decisions.push(decision);
    }
  }
  return { ...(mode === undefined ? {} : { mode }), decisions };
}

export type ProxyMode = Omit<EffectiveAutoMode, "scope"> & {
  scope: EffectiveAutoMode["scope"] | "goal";
  goalId?: string;
};

export function createProxyModeReader() {
  // The append-only projection follows Pi's leaf and reads only the new suffix on the same branch.
  // Evidence capture still independently checks the current Goal and its continuation hold.
  const branch = createDisplayBranch<{
    goal: ReturnType<typeof reconstructDisplayGoal>;
    modes: Map<string, NonNullable<ReturnType<typeof modeEntry>>>;
  }>((entries, previous) => {
    const modes = previous?.modes ?? new Map();
    for (const entry of entries) {
      const selection = modeEntry(entry);
      if (selection) modes.set(selection.goalId, selection);
    }
    return { goal: reconstructDisplayGoal(entries, previous?.goal), modes };
  });
  return (ctx: ExtensionContext, base = readAutoMode(ctx)): ProxyMode => {
    const { goal, modes } = branch.read(ctx.sessionManager);
    if (!goal || goal.status === "complete") return base;
    const { goalId, status } = goal;
    const selection = modes.get(goalId);
    if (!selection || base.revision === "unavailable") {
      return { ...base, goalId, revision: JSON.stringify([base.revision, goalId, status]) };
    }
    // The Goal selection replaces the default scope. Decision preferences still apply.
    const revision = JSON.stringify([base.preferencesRevision, goalId, status, selection.revision]);
    return { ...base, goalId, revision, scope: "goal", mode: selection.mode };
  };
}
