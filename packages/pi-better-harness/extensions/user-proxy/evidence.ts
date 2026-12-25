import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { currentContinuationState, reconstructGoalSnapshot } from "pi-better-goal/src/goal-state.ts";

import { supervisorSubject, supervisorSubjectOwner } from "pi-better-server/src/runtime/supervisor-scope.ts";
import { supervisorAssignment } from "pi-better-subagents/supervisor-client.mjs";
import { restoreOutcome } from "../task-context/outcome-state.ts";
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

export function capture(ctx: ExtensionContext, toolCallId: string, questions: Question[]) {
  const session = ctx.sessionManager;
  const owner = supervisorSubjectOwner(getAgentDir(), ctx.cwd, session.getSessionId());
  check(owner?.sessionId && !supervisorAssignment(owner), "No native foreground owner");
  const branch = session.getBranch();
  const scope = supervisorSubject(owner, branch);
  const goal = reconstructGoalSnapshot(branch);
  const outcome = restoreOutcome(branch, goal);
  check(scope && scope.taskInstruction.trim(), "Missing original user instruction");
  check((!goal || goal.status === "active" && !currentContinuationState(ctx, goal.goalId)?.blocked) &&
    (!outcome || outcome.status === "active"), "Goal is paused, held or inactive");
  const turn = [...branch].reverse().find(e => e.type === "message" && e.message.role === "assistant");
  check(turn?.type === "message" && turn.message.role === "assistant" && turn.message.content.some(c =>
    c.type === "toolCall" && c.name === "ask_user_question" && c.id === toolCallId), "Missing original assistant turn");
  const evidence: Record<string, string> = { intent: scope.taskInstruction };
  if (scope.instruction !== scope.taskInstruction) evidence.latest = scope.instruction;
  if (goal) evidence.goal = goal.objective;
  if (outcome) evidence.criteria = JSON.stringify({ objective: outcome.objective, boundaries: outcome.boundaries, doneWhen: outcome.doneWhen });
  const rules = Array.from(ctx.getSystemPrompt().matchAll(/<project_instructions [^>]*>\n?([\s\S]*?)<\/project_instructions>/g), m => m[1]).join("\n");
  if (rules) evidence.rules = rules.slice(0, 4000);
  const recent: string[] = [];
  for (let i = branch.length - 1; i >= 0 && recent.length < 8; i--) {
    const entry = branch[i];
    if (entry.id === scope.branchAnchor) break;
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
  check(!/\b(ask me|wait for me|do not decide|only i (can|will)|my (explicit )?(consent|approval)|manual only)\b|问我|等我|由我决定|手动确认/i.test(
    [evidence.intent, evidence.latest, evidence.criteria, evidence.goal].join(" ")), "Decision requires the user");
  const identity = { sessionId: owner.sessionId, owner: digest(owner), branch: scope.branchAnchor, turn: turn.id,
    scopeRevision: scope.revision, questionRevision: digest(questions), toolCallId };
  return { identity, evidence, revision: digest([identity, session.getLeafId(), transcript(ctx), evidence]) };
}