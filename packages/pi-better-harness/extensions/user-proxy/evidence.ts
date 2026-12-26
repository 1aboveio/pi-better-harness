import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { getAgentDir, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { currentContinuationState, reconstructGoalSnapshot } from "pi-better-goal/src/goal-state.ts";
import { supervisorSubject, supervisorSubjectOwner } from "pi-better-server/src/runtime/supervisor-scope.ts";
import { supervisorAssignment } from "pi-better-subagents/supervisor-client.mjs";
import { OUTCOME_ENTRY, restoreOutcome } from "../task-context/outcome-state.ts";
import { check, normalizeQuestions, questionText, respectReservation, sensitiveText, type Question } from "./decision.ts";

export const ENTRY = "harness-user-proxy";
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const QUESTIONNAIRE_EXCERPT_LIMIT = 450;
const EVIDENCE_ROW_LIMIT = 8;
type QuestionnaireAnswer = { answer?: unknown; selected?: unknown; notes?: unknown };
type QuestionnaireDetails = { userProxy?: unknown; cancelled?: boolean; answers?: QuestionnaireAnswer[]; globalNote?: unknown };
type EvidenceRow = [index: number, text: string];

// Only the current native turn has access to the provider's open questionnaire. Also reject
// replacement of a persisted transcript (including another attachment appending during inference).
function transcript(ctx: ExtensionContext) {
  const file = ctx.sessionManager.getSessionFile();
  if (!file) return null;
  const { dev, ino, size, mtimeNs } = statSync(file, { bigint: true });
  return [file, dev, ino, size, mtimeNs].join(":");
}

function userInstruction(entry: SessionEntry) {
  if (entry.type !== "message" || entry.message.role !== "user") return;
  const content = entry.message.content;
  return typeof content === "string" ? content : content.map(block => {
    check(block.type === "text", "Non-text user instruction");
    return block.text;
  }).join("\n");
}

function questionnaireReply(details: QuestionnaireDetails) {
  const answers = JSON.stringify(details.answers);
  check(answers.length <= QUESTIONNAIRE_EXCERPT_LIMIT, "Questionnaire answer exceeds decision budget");
  const note = typeof details.globalNote === "string" && details.globalNote.trim() ? details.globalNote : "";
  if (!note) return answers;
  const quoted = JSON.stringify(note);
  check(quoted.length <= QUESTIONNAIRE_EXCERPT_LIMIT, "Questionnaire note exceeds decision budget");
  return `${answers} | User note: ${quoted}`;
}

function taskStart(branch: SessionEntry[]) {
  let start = 0;
  let completion = -1;
  let nextInstruction = -1;
  let hasOutcome = false;
  let unconfirmed = false;
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    if (completion >= 0 && nextInstruction < 0 && entry.type === "message" && entry.message.role === "user") {
      nextInstruction = i;
    }
    if (entry.type !== "custom" || entry.customType !== OUTCOME_ENTRY) continue;
    const data = entry.data as { version?: number; newTask?: boolean; outcome?: { status?: string; objective?: string } } | undefined;
    const outcome = data?.outcome;
    if (data?.version !== 1 || typeof outcome?.objective !== "string" || !outcome.objective.trim()) continue;
    if (outcome.status === "complete" || outcome.status === "cancelled") {
      completion = i;
      nextInstruction = -1;
    } else if (outcome.status === "active") {
      // A newTask marker alone cannot retire a user instruction or reservation.
      if (data.newTask) {
        if (nextInstruction >= 0) {
          start = nextInstruction;
          unconfirmed = false;
        } else if (hasOutcome) unconfirmed = true;
      }
      completion = nextInstruction = -1;
    }
    hasOutcome = true;
  }
  return { start, unconfirmed };
}

function checkInstruction(text: string, earlierTask: boolean) {
  if (!earlierTask) return respectReservation(text);
  // Expire only explicit, standalone task-only reservations after a proven boundary.
  for (const clause of text.split(/(?<=[.!?。！？;；])\s+|[\r\n]+/u)) {
    const local = /^\s*for (?:this|that) task only, (?:ask me|wait for me|check with me|confirm with me) before ([\p{L}\p{N} -]+)[.!]?\s*$/iu.exec(clause);
    if (local && !/\b(?:and|or|but|then|also|for|unless|except|until|afterwards|next|always|subsequent|every|all)\b/iu.test(local[1])) continue;
    respectReservation(clause);
  }
}

function replyFields(details: QuestionnaireDetails): string[] {
  const fields: string[] = [];
  const add = (value: unknown) => {
    if (value == null) return;
    check(typeof value === "string", "Unclear questionnaire reply");
    fields.push(value);
  };
  add(details.globalNote);
  check(details.answers === undefined || Array.isArray(details.answers), "Unclear questionnaire reply");
  for (const answer of details.answers ?? []) {
    check(answer && typeof answer === "object", "Unclear questionnaire reply");
    add(answer.answer);
    add(answer.notes);
    if (answer.selected === undefined) continue;
    check(Array.isArray(answer.selected), "Unclear questionnaire reply");
    answer.selected.forEach(add);
  }
  return fields;
}

function instructions(branch: SessionEntry[]) {
  const { start, unconfirmed } = taskStart(branch);
  check(!unconfirmed, "Unconfirmed task boundary");
  const messages: string[] = [];
  const replies: EvidenceRow[] = [];
  const calls = new Map<string, unknown>();
  let remaining = 12000;
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    check((entry.type as string) !== "context_edit" && (entry.type !== "branch_summary" || i < start), "Edited or summarized task context");
    if (entry.type !== "message") continue;
    if (entry.message.role === "assistant") {
      for (const call of entry.message.content) {
        if (i >= start && call.type === "toolCall" && call.name === "ask_user_question") calls.set(call.id, call.arguments.questions);
      }
    } else if (entry.message.role === "toolResult" && entry.message.toolName === "ask_user_question") {
      const result = entry.message;
      const details = result.details as QuestionnaireDetails | undefined;
      const originalInput = calls.get(result.toolCallId);
      calls.delete(result.toolCallId);
      if (details && !details.userProxy && !result.isError && !details.cancelled) {
        const fields = replyFields(details);
        for (const field of fields) checkInstruction(field, i < start);
        if (i >= start && fields.length) {
          check(originalInput !== undefined, "Unclear questionnaire provenance");
          const original = normalizeQuestions(originalInput);
          check(!sensitiveText([...questionText(original), ...fields]), "Sensitive context");
          check(details.answers, "Unclear questionnaire reply");
          check(replies.length < EVIDENCE_ROW_LIMIT, "Questionnaire history exceeds decision budget");
          replies.push([i, `${entry.id} Prior questionnaire (user reply): ${questionnaireReply(details)}`]);
        }
      }
    }
    const text = userInstruction(entry);
    if (text === undefined) continue;
    checkInstruction(text, i < start);
    if (i < start) continue;

    remaining -= Buffer.byteLength(text);
    check(text.trim() && remaining >= 0 && messages.length < 16, "Incomplete or oversized task instructions");
    messages.push(text);
  }
  check(messages.length, "Missing user instruction");
  return { messages, replies, start };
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
  const { messages: [intent, ...clarifications], replies, start } = instructions(branch);
  if (start && goal) check(reconstructGoalSnapshot(branch.slice(start))?.goalId === goal.goalId, "Goal belongs to an earlier task");
  const evidence: Record<string, string> = { intent };
  if (clarifications.length) evidence.clarifications = JSON.stringify(clarifications);
  if (goal) evidence.goal = goal.objective;
  if (outcome) evidence.criteria = JSON.stringify({ objective: outcome.objective, boundaries: outcome.boundaries, doneWhen: outcome.doneWhen });
  const rules = Array.from(ctx.getSystemPrompt().matchAll(/<project_instructions [^>]*>\n?([\s\S]*?)<\/project_instructions>/g), m => m[1]).join("\n");
  if (rules) evidence.rules = rules;
  check(Buffer.byteLength(JSON.stringify(evidence)) <= 20000, "Task instructions and rules exceed decision budget");
  const recent: EvidenceRow[] = [];
  for (let i = branch.length - 1; i >= start && recent.length < EVIDENCE_ROW_LIMIT; i--) {
    const entry = branch[i];

    if (entry.type === "message" && entry.message.role === "toolResult") {
      const result = entry.message;
      if (result.toolName === "ask_user_question") {
        const details = result.details as QuestionnaireDetails | undefined;
        if (!result.isError && details?.userProxy && !details.cancelled && details.answers) {
          const answers = JSON.stringify(details.answers).slice(0, QUESTIONNAIRE_EXCERPT_LIMIT);
          recent.push([i, `${entry.id} Proxy advice (not user intent): ${answers}`]);
        }
      } else recent.push([i, `${entry.id} ${result.toolName} ${result.isError ? "error" : "completed"}`]);
    }
    if (entry.type === "message" && entry.message.role === "assistant") {
      const summary = entry.message.content.filter(block => block.type === "text").map(block => block.text).join(" ").slice(-500);
      if (summary) recent.push([i, `${entry.id} Owner report: ${summary}`]);
    }
  }
  if (replies.length || recent.length) {
    evidence.execution = [...replies, ...recent].sort(([a], [b]) => a - b).map(([, text]) => text).join("\n");
  }
  check(!sensitiveText([intent, ...clarifications, ...Object.values(evidence)]), "Sensitive context");
  respectReservation([evidence.criteria, evidence.goal, rules].join(" "));
  const identity = { sessionId: owner.sessionId, owner: digest(owner), branch: scope.branchAnchor, turn: turn.id,
    scopeRevision: scope.revision, questionRevision: digest(questions), toolCallId };
  return { identity, evidence, revision: digest([identity, session.getLeafId(), transcript(ctx), evidence]) };
}