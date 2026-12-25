import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { getAgentDir, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { currentContinuationState, reconstructGoalSnapshot } from "pi-better-goal/src/goal-state.ts";
import { supervisorSubject, supervisorSubjectOwner } from "pi-better-server/src/runtime/supervisor-scope.ts";
import { supervisorAssignment } from "pi-better-subagents/supervisor-client.mjs";
import { OUTCOME_ENTRY, restoreOutcome } from "../task-context/outcome-state.ts";
import { check, type Question } from "./decision.ts";

export const ENTRY = "harness-user-proxy";
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function sensitive(text: string) {
  return /(?:bearer\s+\S+|-----BEGIN .*PRIVATE KEY|(?:secret|password|token|api[_-]?key)\s*["']?\s*[:=]|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[a-zA-Z0-9_-]{10,}|:\/\/[^/\s]+:[^/\s]+@)/i.test(text);
}

// Only the current native turn has access to the provider's open questionnaire. Also reject
// replacement of a persisted transcript (including another attachment appending during inference).
function transcript(ctx: ExtensionContext) {
  const file = ctx.sessionManager.getSessionFile();
  if (!file) return null;
  const { dev, ino, size, mtimeNs } = statSync(file, { bigint: true });
  return [file, dev, ino, size, mtimeNs].join(":");
}

function respectReservation(text: string) {
  const normalized = text.normalize("NFKC").replace(/\s+/g, " ");
  check(!/\b(ask me|wait for me|check with me|confirm with me|do not decide|don't decide|only i (can|will)|i('ll| will| want to) (choose|decide|select)|my (explicit )?(consent|approval|confirmation)|manual only)\b|问我|等我|由我决定|手动确认|我来选|我来决定|让我确认/i.test(normalized), "Decision requires the user");
}

// A user turn can close one task and start another. Keep the closing exchange
// since the last active checkpoint, even if newTask follows more clarifications.
function instructions(branch: SessionEntry[]) {
  let start = 0;
  let newTask = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "custom" || entry.customType !== OUTCOME_ENTRY) continue;
    const data = entry.data as { version?: number; newTask?: boolean; outcome?: { status?: string } } | undefined;
    if (data?.version !== 1 || !data.outcome) continue;
    if (newTask >= 0 && (data.outcome.status === "complete" || data.outcome.status === "cancelled")) {
      start = i + 1;
      const hasInitiator = branch.slice(start, newTask).some(e => e.type === "message" && e.message.role === "user");
      if (!hasInitiator) start = 0;
      for (let j = i - 1; j >= 0; j--) {
        const earlier = branch[j];
        if (earlier.type !== "custom" || earlier.customType !== OUTCOME_ENTRY) continue;
        const previous = (earlier.data as { outcome?: { status?: string } })?.outcome;
        if (previous) {
          if (previous.status === "active" || !hasInitiator) start = j + 1;
          break;
        }
      }
      break;
    }
    if (data.newTask === true && newTask < 0) newTask = i;
  }
  const messages: string[] = [];
  let remaining = 12000;
  for (let i = start; i < branch.length; i++) {
    const entry = branch[i];
    check((entry.type as string) !== "context_edit", "Edited task context");
    if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "ask_user_question") {
      const details = entry.message.details as { userProxy?: unknown; answers?: unknown; globalNote?: string } | undefined;
      if (details && !details.userProxy) respectReservation(JSON.stringify([details.answers, details.globalNote]));
    }
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const content = entry.message.content;
    const text = typeof content === "string" ? content : content.map(block => {
      check(block.type === "text", "Non-text user instruction");
      return block.text;
    }).join("\n");
    respectReservation(text);

    remaining -= Buffer.byteLength(text);
    check(text.trim() && remaining >= 0 && messages.length < 16, "Incomplete or oversized task instructions");
    messages.push(text);
  }
  check(messages.length, "Missing user instruction");
  return { messages, start };
}

export function capture(ctx: ExtensionContext, toolCallId: string, questions: Question[]) {
  const session = ctx.sessionManager;
  const owner = supervisorSubjectOwner(getAgentDir(), ctx.cwd, session.getSessionId());
  check(owner?.sessionId && !supervisorAssignment(owner), "No native foreground owner");
  const branch = session.getBranch();
  const scope = supervisorSubject(owner, branch);
  const goal = reconstructGoalSnapshot(branch);
  const outcome = restoreOutcome(branch, goal);
  check(scope?.instructionId, "Missing original user instruction");
  check((!goal || goal.status === "active" && !currentContinuationState(ctx, goal.goalId)?.blocked) &&
    (!outcome || outcome.status === "active"), "Goal is paused, held or inactive");
  const turn = [...branch].reverse().find(e => e.type === "message" && e.message.role === "assistant");
  check(turn?.type === "message" && turn.message.role === "assistant" && turn.message.content.some(c =>
    c.type === "toolCall" && c.name === "ask_user_question" && c.id === toolCallId), "Missing original assistant turn");
  const { messages: [intent, ...clarifications], start } = instructions(branch);
  const evidence: Record<string, string> = { intent };
  if (clarifications.length) evidence.clarifications = JSON.stringify(clarifications);
  if (goal) evidence.goal = goal.objective;
  if (outcome) evidence.criteria = JSON.stringify({ objective: outcome.objective, boundaries: outcome.boundaries, doneWhen: outcome.doneWhen });
  const rules = Array.from(ctx.getSystemPrompt().matchAll(/<project_instructions [^>]*>\n?([\s\S]*?)<\/project_instructions>/g), m => m[1]).join("\n");
  if (rules) evidence.rules = rules;
  check(Buffer.byteLength(JSON.stringify(evidence)) <= 20000, "Task instructions and rules exceed decision budget");
  const recent: string[] = [];
  for (let i = branch.length - 1; i >= start && recent.length < 8; i--) {
    const entry = branch[i];

    if (entry.type === "message" && entry.message.role === "toolResult") {
      const result = entry.message;
      if (result.toolName === "ask_user_question") {
        const details = result.details as { userProxy?: unknown; cancelled?: boolean; answers?: unknown[] } | undefined;
        if (!result.isError && details && !details.cancelled && details.answers) {
          recent.push(`${entry.id} ${details.userProxy ? "Proxy advice (not user intent)" : "Prior questionnaire"}: ${JSON.stringify(details.answers).slice(0, 450)}`);
        }
      } else recent.push(`${entry.id} ${result.toolName} ${result.isError ? "error" : "completed"}`);
    }
    if (entry.type === "message" && entry.message.role === "assistant") {
      const summary = entry.message.content.filter(block => block.type === "text").map(block => block.text).join(" ").slice(-500);
      if (summary) recent.push(`${entry.id} Owner report: ${summary}`);
    }
  }
  if (recent.length) evidence.execution = recent.reverse().join("\n");
  check(!sensitive(JSON.stringify(evidence)) && !sensitive(JSON.stringify(questions)), "Sensitive context");
  respectReservation([evidence.criteria, evidence.goal, rules].join(" "));
  const identity = { sessionId: owner.sessionId, owner: digest(owner), branch: scope.branchAnchor, turn: turn.id,
    scopeRevision: scope.revision, questionRevision: digest(questions), toolCallId };
  return { identity, evidence, revision: digest([identity, session.getLeafId(), transcript(ctx), evidence]) };
}