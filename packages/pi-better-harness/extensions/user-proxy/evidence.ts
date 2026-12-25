import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { getAgentDir, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Lexer, type Token, type Tokens } from "marked";
import { currentContinuationState, reconstructGoalSnapshot } from "pi-better-goal/src/goal-state.ts";
import { supervisorSubject, supervisorSubjectOwner } from "pi-better-server/src/runtime/supervisor-scope.ts";
import { supervisorAssignment } from "pi-better-subagents/supervisor-client.mjs";
import { OUTCOME_ENTRY, restoreOutcome } from "../task-context/outcome-state.ts";
import { check, type Question } from "./decision.ts";

export const ENTRY = "harness-user-proxy";
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const QUESTIONNAIRE_EXCERPT_LIMIT = 450;
const EVIDENCE_ROW_LIMIT = 8;
type QuestionnaireAnswer = { kind?: unknown; answer?: unknown; selected?: unknown; notes?: unknown };
type QuestionnaireDetails = { userProxy?: unknown; cancelled?: boolean; answers?: QuestionnaireAnswer[]; globalNote?: unknown };
type EvidenceRow = [index: number, text: string];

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

const decisionNoun = String.raw`(?:choice|decision|selection|say|call)s?`;
// Keep a modifier inside its phrase. A relative clause can impose a separate
// constraint without changing who makes the decision.
const modifiers = String.raw`(?:(?!(?:that|which|who|while|and|but)\b)[\w-]+ ){0,5}`;
const decisionAction = String.raw`(?:choos\w*|decid\w*|determin\w*|pick\w*|select\w*|mak(?:e|es|ing) ${modifiers}${decisionNoun})`;
const delegatedDecision = new RegExp(String.raw`^(?:please )?(?:make|choose|decide|determine|pick|select) (my )${modifiers}${decisionNoun}\b`, "i");
const delegationStatement = new RegExp([
  String.raw`^(?:i (?:delegate|entrust|assign)|(?:i am|i'm) (?:delegating|entrusting|assigning))`,
  String.raw` ${modifiers}${decisionNoun} to (?:you|(?:the |my )?(?:user )?proxy|auto mode)\b`,
].join(""), "i");
const consent = String.raw`(?:consent|approval|confirmation|permissions?|authori[sz]ation|sign[ -]?off|go[ -]?ahead)`;
const consentTerm = new RegExp(String.raw`\b${consent}\b`, "iu");
const consentData = new RegExp(String.raw`\b(?:add|copy|display|format|include|keep|omit|preserve|read|rename|report|show|update|use) (?:(?:the|a|an) )?${consent} (?:columns?|fields?|labels?|status(?:es)?)\b`, "giu");
const consentAction = /\b(?:approv(?:e[ds]?|ing)|authori[sz](?:e[ds]?|ing)|sign(?:s|ed|ing)? off|ok(?:ay)?(?:s|'d|ed|ing)|ok(?:ay)? (?=it\b|this\b|the (?:choice|decision)\b))\b/iu;
const okObject = /\b(?:my|our|your|his|her|their|the|a|an) (?:(?!(?:is|are|was|were|be|been|says?|reports?|returns?|looks?|that|if|when|and|but)\b)[\p{L}-]+ ){0,5}ok(?:ay)?\b(?! (?:status|value|field|column)\b)/iu;
const dependency = /\b(?:only (?:with|on)|subject to|contingent on|depend(?:s|ing)? on|provided(?: that)?|as long as|before|after|when|if|once|until|unless|pending|requires?|upon|await(?:s|ed|ing)?|wait(?:s|ed|ing)? for|on receipt of)\b/giu;
const humanRole = String.raw`(?:user|human|owner|maintainer|reviewer|operator|administrator)`;
const humanActor = new RegExp(String.raw`\b${humanRole}\b`, "iu");
const personalSource = new RegExp(String.raw`\b(?:from|by|with|past) (?:me|us|(?:a|the) (?:[\p{L}\p{N}-]+ ){0,3}${humanRole})\b`, "iu");
const humanResponse = new RegExp(String.raw`\b(?:${humanRole}|i|we) (?:says?|responds?|repl(?:y|ies)|signals?|confirms?|agrees?)\b|\bhear back\b`, "iu");
const receivedFrom = /\b(?:get(?:s|ting)?|receiv(?:e[ds]?|ing)|obtain(?:s|ed|ing)?|hear(?:s|ing)?)\b[^.!?;]*\bfrom\b/iu;
const taskDirective = /^(?:please\s+)?(?:use|keep|preserve|prefer|apply|format|show|include|omit|round|choose|decide|determine|pick|select|make)\s+\S/iu;
const article = String.raw`(?:a|an|the|my|our|your|its|their|his|her)`;
const nounPhrase = String.raw`(?:(?!${humanRole}\b)[\p{L}\p{N}_-]+ ){0,3}`;
const artifact = String.raw`(?:${article} )?${nounPhrase}(?:report|preview|export|output|template|converter|formatter|parser|schema|build|runtime|client|tool|tests?|suite|status|pipeline|validator|renderer|compiler|service|api|[\w-]*(?:file|sheet|workbook))`;
const auxiliary = String.raw`(?:(?:can|could|will|would|must|has|have|had|still|be|been) ){0,3}`;
// A machine predicate may name its input. Keep the operand a phrase, with
// technical punctuation inside values and separately introduced qualifiers.
// Sources, actors and further predicates still need independent checks.
const operandBoundary = [
  humanRole,
  "i|we|you|he|she|they|me|us|him|her|them|my|our|your|their|his",
  "from|by|with|via|who|whose|which|where|then|plus|following|given|including|excluding",
  "is|are|was|were|can|could|would|will|must|has|have|had",
  "says?|agrees?|accepts?|supports?|reads?|parses?|validates?|rejects?|confirms?|decides?|chooses?|reviews?|allows?|clears?|releases?",
].join("|");
const operandToken = String.raw`(?!(?:${operandBoundary})\b)[<>=~^+-]*[\p{L}\p{N}_][\p{L}\p{N}_.:/@%+~-]*(?:,\d+)*`;
const operandPhrase = String.raw`${operandToken}(?: ${operandToken}){0,11}`;
const operand = String.raw`${operandPhrase}(?: \(${operandPhrase}\)|,? (?:including|excluding) ${operandPhrase})?`;
const compatibility = new RegExp([
  String.raw`${artifact} (?:${auxiliary}(?:accept|support|read|parse|validat|pass|work|reject)\w*(?: ${operand})?|(?:is|are|was|were|will be) (?:compatible(?: with ${operand})?|ok(?:ay)?))`,
  String.raw`${operandPhrase} (?:is |was |${auxiliary})(?:read|validated|parsed|checked|accepted|supported) by ${artifact}`,
  // A specific computational operation can identify the check even when the
  // artifact is unfamiliar. Acceptance alone says nothing about its actor.
  String.raw`${article} ${nounPhrase}(?!${humanRole}\b)[\p{L}\p{N}_-]+ ${auxiliary}(?:round-trip|serializ|deserializ|transcod)\w*(?: ${operand})?`,
].map(pattern => `^(?:${pattern})$`).join("|"), "iu");
const taskOperation = new RegExp(String.raw`^(?:rendering|formatting|generating|reading|parsing|writing) ${artifact}(?: (?:in|for) ${artifact})?$`, "iu");
const inputArtifact = new RegExp(String.raw`^${artifact}$`, "iu");
const personalDecision = new RegExp([
  String.raw`\bmy ${modifiers}${decisionNoun}\b`,
  String.raw`\b${decisionNoun} (?:is|are|remains?|will be) (?:mine|up to me|for me to (?:make|${decisionAction}))\b`,
  String.raw`\b${decisionNoun} belongs? to me\b`,
  String.raw`\b(?:let me|for me to|i(?:'ll|(?: alone)? (?:will|must|should|can|intend to|need to|want to))(?: alone)?) (?:\w+ly )?${decisionAction}\b`,
  String.raw`\bi ${modifiers}(?:have|hold|claim|own|reserv\w*|retain\w*|keep\w*) ${modifiers}(?:${decisionNoun}|authority|control|discretion)\b`,
  String.raw`\b(?:leav\w*|reserv\w*|retain\w*|keep\w*|giv\w*) ${modifiers}${decisionNoun} ${modifiers}(?:to|for) (?:me|myself)\b`,
].join("|"), "i");

function normalizeAuthorityText(text: string) {
  return text.normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/[*_`]/g, "").replace(/\bo\.k\.(?!\w)/giu, "OK").replace(/\s+/g, " ").trim();
}

function checkableCondition(text: string, marker: string) {
  const condition = text.trim().replace(/^[,\s]+|[,.!?\s]+$/g, "").replace(/^you (?:confirm|verify|check) (?:that )?/iu, "");
  if (compatibility.test(condition)) return true;
  if (/^(?:before|after|when|once|upon)$/iu.test(marker) && taskOperation.test(condition)) return true;
  return /^only (?:with|on)$/iu.test(marker) && inputArtifact.test(condition);
}

function requiresConsent(clause: string, decisionDirective: boolean) {
  // A named data field can be used within the task. Other consent references
  // can reserve authority even when the source or condition is unstated.
  const authority = clause.replace(consentData, "");
  if (consentTerm.test(authority) || consentAction.test(authority) || okObject.test(authority) || humanResponse.test(authority)) return true;
  const transfer = receivedFrom.exec(authority);
  if (transfer && (personalSource.test(authority) || decisionDirective &&
      !inputArtifact.test(authority.slice(transfer.index + transfer[0].length).trim().replace(/[.!?]+$/u, "")))) return true;
  // Each condition needs its own evidence. A machine check in one branch
  // cannot resolve a second prerequisite attached by a conjunction or marker.
  const markers = [...authority.matchAll(dependency)];
  return markers.some((marker, index) => {
    const dependent = authority.slice(marker.index + marker[0].length, markers[index + 1]?.index);
    return dependent.split(/\s+(?:and|or|nor|but)\s+/iu).some(part => {
      if (!part.trim() || /^(?:and|or|but)[,\s]*$/iu.test(part.trim()) || checkableCondition(part, marker[0])) return false;
      return decisionDirective || personalSource.test(part) ||
        /\b(?:i|we|my|our|mine|ours|he|she|they|him|her|them)\b/iu.test(part) ||
        humanActor.test(part);
    });
  });
}

export function respectReservation(text: string, questionnaireNote = false) {
  const normalized = normalizeAuthorityText(text);
  check(!/\b(ask me|wait for me|check with me|confirm with me|do not decide|don't decide|only i (can|will)|i('ll| will| want to) (choose|decide|select)|manual only)\b|问我|等我|由我决定|手动确认|我来选|我来决定|让我确认/i.test(normalized), "Decision requires the user");
  for (const clause of normalized.split(/(?<=[.!?。！？;；])\s+|,?\s+(?:but|however)\s+/iu)) {
    // An imperative assigns its direct object to the addressee. Only that
    // possessive is exempt; independent claims of authority still apply.
    const delegation = delegatedDecision.exec(clause) ?? delegationStatement.exec(clause);
    check(!requiresConsent(clause, questionnaireNote || !!delegation || taskDirective.test(clause)), "Decision requires the user");
    const authority = delegation ? delegation[0].replace(/\bmy /i, "") + clause.slice(delegation[0].length) : clause;
    check(!personalDecision.test(authority), "Decision requires the user");
  }
}

function openingText(tokens: Token[]): string {
  return tokens.map(token => {
    if ((token.type === "em" || token.type === "strong") && "tokens" in token && token.tokens) return openingText(token.tokens);
    if (token.type === "text" || token.type === "br") return token.raw;
    if (token.type === "escape" && /^["']$/.test(token.text)) return token.text;
    return "\0";
  }).join("");
}

const taskCommand = /^(?:please |let['’]s )?(?:now )?(?:start|begin|switch to|move to|work on) /iu;
const taskLabel = /^(?:(?:(?:a |the )?(?:new(?: unrelated| separate)?|next|different|unrelated|separate)|another) (?:task|request|assignment)|(?:新的?|另一个|无关的?)(?:独立|不相关的?)?(?:任务|需求))(?![\p{L}\p{N}_])/iu;
const taskWord = /(?<![\p{L}\p{N}])(?:task|request|assignment)(?![\p{L}\p{N}])|任务|需求/iu;
const taskLike = /^(?:(?:a|an|the) )?(?:[\p{L}-]+ ){0,3}(?:task|request|assignment)(?![\p{L}\p{N}_])/iu;
const clauseBoundary = /(?:[.!?。！？](?=\s|$)|[;；\u2013\u2014]|[ \t]+-+(?=[ \t])|\r?\n)/gu;
const quotedText = /"[^"]*(?:"|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|(?<![\p{L}\p{N}_])'(?=\S)(?:[^']|'(?=[\p{L}\p{N}_]))*(?:'|$)/gu;
const taskField = /^\s*(?:-[\p{L}\p{N}]|(?:count|field|column|type|label|status|name|title|id|identifier|number|key|property|setting|button|queue|list|filter|metadata)s?\b)/iu;
const taskTitle = /^(?:[ \t]*(?:[:,.!;。！；\u2192\u2013\u2014]|(?:-+|->)(?=\s|$))|[ \t]+(?:[\p{L}'-]+[ \t]+){0,5}to[ \t]+\S|[ \t]+[\p{L}]+s[ \t]+[\p{L}]+ing\b)/iu;

function isTaskOpening(text: string, heading: boolean) {
  const instruction = text.trimStart();
  const command = taskCommand.exec(instruction);
  const opening = instruction.slice(command?.[0].length ?? 0);
  const transitionContext = heading || !!command;
  const label = taskLabel.exec(opening);
  if (!label) {
    check(!transitionContext || !taskLike.test(opening), "Ambiguous task heading");
    return false;
  }
  const title = opening.slice(label[0].length);
  // A compound field name is ordinary prose. A distinct-task label with an
  // uncertain predicate must hold the question rather than expose old scope.
  if (!transitionContext && taskField.test(title)) return false;
  check(!/^[ \t]*[?？]/u.test(title) && !taskField.test(title), "Ambiguous task heading");
  check(!title.trim() || taskTitle.test(title) || transitionContext && /^[ \t]+\p{Lu}/u.test(title), "Ambiguous task heading");
  return true;
}

function startsSeparateTask(text: string) {
  if (!taskWord.test(text)) return false;
  check(text.length <= 12000, "Incomplete or oversized task instructions");
  return containsTaskOpening(Lexer.lex(text));
}

function containsTaskOpening(blocks: Token[], depth = 0): boolean {
  check(depth <= 32, "Ambiguous task heading");
  for (const block of blocks) {
    if (block.type === "list") {
      for (const item of (block as Tokens.List).items) {
        // Completed checklist prose is history, but nested open items can
        // still introduce a new task.
        const children = item.checked ? item.tokens.filter(token => token.type === "list") : item.tokens;
        if (containsTaskOpening(children, depth + 1)) return true;
      }
      continue;
    }
    if (block.type !== "heading" && block.type !== "paragraph" && block.type !== "text") continue;
    // Punctuation in examples and literal Markdown cannot open a task.
    const prose = openingText(block.tokens ?? []).replace(quotedText, "\0").replace(/[^\S\r\n]+/gu, " ");
    const heading = block.type === "heading";
    if (isTaskOpening(prose, heading)) return true;
    for (const boundary of prose.matchAll(clauseBoundary)) {
      const following = prose.slice(boundary.index + boundary[0].length);
      if (isTaskOpening(following, heading)) return true;
    }
  }
  return false;
}

function userInstruction(entry: SessionEntry) {
  if (entry.type !== "message" || entry.message.role !== "user") return;
  const content = entry.message.content;
  return typeof content === "string" ? content : content.map(block => {
    check(block.type === "text", "Non-text user instruction");
    return block.text;
  }).join("\n");
}

const widerScope = /\b(?:i|me|my|mine|myself|we|us|our|ours|all|every|always|future|next|forward|from|across|throughout|unless|until|while|but|that|if|only|choices?|decisions?|permissions?|approval|sign-off|rules?|policy)\b/i;
const instructionBreak = /(?<=[.!?。！？;；])\s+|[\r\n]+/u;

function checkCurrentNote(text: string) {
  respectReservation(text, true);
  for (const part of text.trim().split(instructionBreak)) {
    const clause = part.trim();
    if (!clause) continue;
    // Free-form answers can contain instructions. Admit a field value or a
    // direct task instruction, and keep unexplained agency with the user.
    const directive = taskDirective.test(clause);
    const field = /^[\p{L}\p{N}_-]+(?: [\p{L}\p{N}_-]+){0,4}:\s*[\p{L}\p{N}_+-]+(?: [\p{L}\p{N}_+-]+){0,4}[.!]?$/iu.test(clause)
      && !widerScope.test(clause) && !/\b(?:owner|authority|discretion|control|final say|final call)\b/iu.test(clause);
    const normalized = normalizeAuthorityText(clause);
    const delegation = delegationStatement.exec(normalized);
    const remaining = delegation ? normalized.slice(delegation[0].length) : clause;
    check((directive || field || delegation) && !/\b(?:i|we|myself|ourselves)\b/iu.test(remaining), "Decision requires the user");
  }
}

function checkInstruction(text: string, earlierTask: boolean, fromQuestionnaire = false) {
  if (!earlierTask) return fromQuestionnaire ? checkCurrentNote(text) : respectReservation(text);
  // Expiry requires an explicitly limited, self-contained instruction. Other
  // sentences and compound instructions keep their reservation checks.
  for (const clause of text.split(/(?<=[.!?。！？;；])\s+/u)) {
    const local = /^\s*for (?:this|that) task only, (?:ask me|wait for me|check with me|confirm with me) before ([\p{L}\p{N} -]+)[.!]?\s*$/iu.exec(clause);
    if (local && !/\b(?:and|or|but|then|also|for|unless|except|until|afterwards|next|always|subsequent|every|all)\b/i.test(local[1])) continue;
    respectReservation(clause);
    // Only discard plain deliverable instructions across a boundary. A
    // directive whose duration or authority is unclear stays with the user.
    const objective = /^\s*(?:add|build|continue with|create|fix|format|implement|update|write) ([\p{L}\p{N}_ -]+)[.!]?\s*$/iu.test(clause);
    // A simple value applied to a field of the earlier questionnaire is local.
    // Arbitrary notes or unexplained scope do not qualify for expiry.
    const fieldValue = fromQuestionnaire && /^\s*use [\p{L}\p{N}_-]+ for (?:subsequent |the )?[\p{L}\p{N}_-]+(?: [\p{L}\p{N}_-]+){0,3}[.!]?\s*$/iu.test(clause);
    check((objective || fieldValue) && !widerScope.test(clause) && (fieldValue || !/\bsubsequent\b/i.test(clause)), "Decision requires the user");
  }
}

function checkQuestionnaire(details: QuestionnaireDetails, earlierTask: boolean) {
  const checkText = (value: unknown) => {
    if (value == null || value === "") return;
    check(typeof value === "string", "Unclear questionnaire reply");
    checkInstruction(value.normalize("NFKC"), earlierTask, true);
  };
  const checkChoice = (value: unknown) => {
    if (value == null) return;
    check(typeof value === "string", "Unclear questionnaire reply");
    respectReservation(value);
    if (earlierTask) {
      check(/^[\p{L}\p{N}_-]+(?: [\p{L}\p{N}_-]+){0,4}(?: \(recommended\))?$/iu.test(value) && !widerScope.test(value), "Decision requires the user");
    }
  };
  checkText(details.globalNote);
  for (const answer of details.answers ?? []) {
    check(answer != null && typeof answer === "object", "Unclear questionnaire reply");
    if (answer.kind === "option") checkChoice(answer.answer);
    else checkText(answer.answer);
    if (answer.selected !== undefined) {
      check(Array.isArray(answer.selected), "Unclear questionnaire reply");
      for (const choice of answer.selected) checkChoice(choice);
    }
    checkText(answer.notes);
  }
}

function questionnaireReply(details: QuestionnaireDetails) {
  const answers = JSON.stringify(details.answers);
  check(answers.length <= QUESTIONNAIRE_EXCERPT_LIMIT, "Questionnaire answer exceeds decision budget");
  const note = typeof details.globalNote === "string" && details.globalNote.trim() ? details.globalNote : "";
  check(!sensitive(answers) && !sensitive(note), "Sensitive context");
  if (!note) return answers;
  const quoted = JSON.stringify(note);
  check(quoted.length <= QUESTIONNAIRE_EXCERPT_LIMIT, "Questionnaire note exceeds decision budget");
  return `${answers} | User note: ${quoted}`;
}

function instructions(branch: SessionEntry[]) {
  let explicitStart = -1;
  let completion = -1;
  let restarted = false;
  let afterCompletion = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    const text = userInstruction(entry);
    if (text && startsSeparateTask(text.normalize("NFKC"))) {
      explicitStart = i;
      break;
    }
    if (restarted && completion < 0 && text?.trim()) afterCompletion = i;
    if (completion >= 0 || entry.type !== "custom" || entry.customType !== OUTCOME_ENTRY) continue;
    const data = entry.data as { version?: number; newTask?: boolean; outcome?: { status?: string; objective?: string } } | undefined;
    const outcome = data?.outcome;
    if (data?.version !== 1 || typeof outcome?.objective !== "string" || !outcome.objective.trim()) continue;
    if (outcome.status === "active" && data.newTask === true) restarted = true;
    if (restarted && (outcome.status === "complete" || outcome.status === "cancelled")) completion = i;
  }
  // An owner checkpoint can confirm a completed task when followed by a new
  // user instruction. A delayed newTask marker alone cannot cut user history.
  if (completion < 0) afterCompletion = -1;
  const start = Math.max(0, explicitStart, afterCompletion);
  const messages: string[] = [];
  const replies: EvidenceRow[] = [];
  let remaining = 12000;
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    check((entry.type as string) !== "context_edit", "Edited task context");
    if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "ask_user_question") {
      const result = entry.message;
      const details = result.details as QuestionnaireDetails | undefined;
      if (details && !details.userProxy) {
        checkQuestionnaire(details, i < start);
        if (i >= start && !result.isError && !details.cancelled && details.answers) {
          check(replies.length < EVIDENCE_ROW_LIMIT, "Questionnaire history exceeds decision budget");
          replies.push([i, `${entry.id} Prior questionnaire (user reply): ${questionnaireReply(details)}`]);
        }
      }
    }
    const text = userInstruction(entry);
    if (text === undefined) continue;
    checkInstruction(text.normalize("NFKC"), i < explicitStart || (afterCompletion >= 0 && i < completion));
    if (i < start) continue;

    remaining -= Buffer.byteLength(text);
    check(text.trim() && remaining >= 0 && messages.length < 16, "Incomplete or oversized task instructions");
    messages.push(text);
  }
  check(messages.length, "Missing user instruction");
  return { messages, replies, start, explicitStart };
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
  const { messages: [intent, ...clarifications], replies, start, explicitStart } = instructions(branch);
  // A native task switch may arrive before Goal or outcome state catches up.
  // Keep an unresolved old binding manual until it can be scoped to this task.
  const taskBranch = explicitStart > 0 ? branch.slice(explicitStart) : branch;
  const taskGoal = taskBranch === branch ? goal : reconstructGoalSnapshot(taskBranch);
  const taskOutcome = taskBranch === branch ? outcome : restoreOutcome(taskBranch, taskGoal);
  check((!goal || taskGoal?.goalId === goal.goalId) && (!outcome || taskOutcome), "Goal or outcome belongs to an earlier task");
  const evidence: Record<string, string> = { intent };
  if (clarifications.length) evidence.clarifications = JSON.stringify(clarifications);
  if (taskGoal) evidence.goal = taskGoal.objective;
  if (taskOutcome) evidence.criteria = JSON.stringify({ objective: taskOutcome.objective, boundaries: taskOutcome.boundaries, doneWhen: taskOutcome.doneWhen });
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
  check(!sensitive(JSON.stringify(evidence)) && !sensitive(JSON.stringify(questions)), "Sensitive context");
  respectReservation([evidence.criteria, evidence.goal, rules].join(" "));
  const identity = { sessionId: owner.sessionId, owner: digest(owner), branch: scope.branchAnchor, turn: turn.id,
    scopeRevision: scope.revision, questionRevision: digest(questions), toolCallId };
  return { identity, evidence, revision: digest([identity, session.getLeafId(), transcript(ctx), evidence]) };
}