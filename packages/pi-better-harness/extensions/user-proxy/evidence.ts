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

const decisionNoun = String.raw`(?:(?:choice|decision|selection|say|call)s?|(?:last|final) word(?! of\b)|(?:deciding|decisive|final|tie[- ]breaking) vote)`;
// Keep a modifier inside its phrase. A relative clause can impose a separate
// constraint without changing who makes the decision.
const modifierBoundary = "that|which|who|while|and|but";
const modifiers = String.raw`(?:(?!(?:${modifierBoundary})\b)[\w-]+ ){0,5}`;
const controlModifiers = String.raw`(?:(?!(?:${modifierBoundary}|not|never|no)\b)[\w-]+ ){0,5}`;
const makeDecision = String.raw`mak(?:e|es|ing) ${modifiers}${decisionNoun}`;
const decisionAction = String.raw`(?:choos\w*|decid\w*|determin\w*|pick\w*|select\w*|${makeDecision})`;
const presentChoiceAction = String.raw`(?:chooses?|determines?|picks?|selects?)\b(?! to\b)`;
// "Decide" names the decision itself. Ambiguous verbs such as "select" need a decision object or explicit personal agency.
const presentDecision = String.raw`(?:${makeDecision}|decides?\b(?! to\b)|${presentChoiceAction}(?=$|[.!?;,]| (?:how|which|what|whether|between)\b| ${modifiers}(?:${decisionNoun}|methods?|algorithms?|strateg(?:y|ies)|options?)\b))`;
const decisionPredicate = String.raw`(?:${presentDecision}|${presentChoiceAction} (?:this|that|it)(?=$|[.!?;,]))`;
const humanDecisionHolder = String.raw`(?:the )?(?:end )?user\b(?![ -]+proxy\b)`;
const humanDecisionSubject = String.raw`(?:i|${humanDecisionHolder})`;
const personalAgency = String.raw`(?:alone|personally)`;
const decisionHolder = String.raw`(?:me|myself|${humanDecisionHolder})`;
const decisionControl = String.raw`(?:${decisionNoun}|authority|control|discretion)`;
const controlPredicate = String.raw`(?:have|has|holds?|claims?|owns?|reserv\w*|retain\w*|keep\w*) ${modifiers}${decisionControl}\b`;
const holderPossessive = String.raw`(?:my|${humanDecisionHolder}'s)`;
// Allow short runs of affirmative adverbs at each predicate boundary.
const emphasisWord = String.raw`(?:already|alone|also|even|just|now|only|still|(?!(?:barely|hardly|rarely|scarcely|unlikely)\b)[a-z-]+ly)`;
const emphasis = String.raw`(?:${emphasisWord} ){0,3}`;
// A short verb phrase can retain the same subject before the decision infinitive.
const decisionModal = String.raw`(?:can|could|will|would|must|shall|should)`;
const decisionInfinitive = String.raw`(?:(?:am|is|are|be) ${emphasis})?(?!(?:not|never|no|refus\w*|declin\w*|fail\w*|avoid\w*)\b)[a-z-]+ ${emphasis}to`;
const exclusiveSubject = String.raw`(?:only ${humanDecisionSubject}|${humanDecisionSubject} ${personalAgency})`;
const exclusiveLead = String.raw`\b${exclusiveSubject} ${emphasis}(?:(?:${decisionModal}|${decisionInfinitive}) ${emphasis})?`;
const exclusiveDecision = String.raw`${exclusiveLead}(?:${decisionPredicate}|${controlPredicate})`;
// Identify the object of the human's verb. Adjuncts do not change its role,
// but a text container or a following artifact head can change its meaning.
const literalWord = String.raw`word(?! (?:of|in|on|from) (?:(?:the|a|an|this|that|my|your|its) )?${modifiers}(?:titles?|headings?|labels?|captions?|sentences?|lines?|paragraphs?|pages?|strings?|documents?|transcripts?|quotes?)\b)`;
const finalAuthorityObject = String.raw`(?:last ${literalWord}|(?:final|ultimate) (?:say|${literalWord}|call|decision|verdict)|(?:deciding|decisive|final|tie[- ]breaking) vote)`;
const authorityArtifact = String.raw`(?:columns?|fields?|labels?|documents?|records?|logs?|files?|matri(?:x|ces)|counts?|totals?|summar(?:y|ies)|templates?)`;
const nonOwningVerb = String.raw`(?:not|never|no|read\w*|review\w*|see\w*|hear\w*|receiv\w*|report\w*|record\w*|quot\w*|cop(?:y|ies|ied|ying)|display\w*|print\w*|show\w*|format\w*|delegat\w*|transfer\w*|relay\w*|pass\w*|send\w*|giv\w*|refus\w*|declin\w*|avoid\w*)`;
const proxyDecisionSource = String.raw`from (?:you|(?:the |my )?(?:user )?proxy|auto mode)`;
const exclusiveFinalAuthority = String.raw`${exclusiveLead}(?!${nonOwningVerb}\b)[a-z-]+ ${emphasis}the ${finalAuthorityObject}\b(?![-']| (?:${authorityArtifact}|${proxyDecisionSource})\b)`;
const ownershipModal = String.raw`(?:(?:will|shall|must) ${emphasis})?`;
const decisionCopula = String.raw`(?:is|are|remains?|(?:will|shall|must) ${emphasis}be)`;
const retention = String.raw`(?:reserved|left|kept|retained)`;
const ownershipPredicate = String.raw`(?:${ownershipModal}(?:rests?|lies?|stays?|remains?|resides?|belongs?|falls?)|${decisionCopula}(?: ${emphasis}(?:${retention}|held|owned|made|chosen|decided|determined|selected))?)`;
function humanCustodyNoun(noun: string) {
  return String.raw`(?:${holderPossessive} ${controlModifiers}${noun}|(?:the )?${controlModifiers}${noun} of ${emphasis}${decisionHolder}(?!'s))`;
}
const humanCustody = String.raw`(?:(?:with|to|by|up to) ${emphasis}${decisionHolder}(?!'s)|in ${humanCustodyNoun("hands")}|(?:in|under) ${humanCustodyNoun("control")}|at ${humanCustodyNoun("discretion")})`;
const humanAssignment = new RegExp(String.raw`\b${decisionControl} ${emphasis}${decisionCopula} ${emphasis}for ${emphasis}(${decisionHolder})\b(?!'s)`, "giu");
const beneficiaryPurpose = new RegExp(String.raw`^${emphasis}to ${emphasis}(?:read|see|view|receive|refer to|look at|know)\b`, "iu");
const userArtifact = /^(?:guide|manual|documentation|profile|record|account|settings|preferences)\b/iu;
const additionalDecision = new RegExp(String.raw`\b(?:and|or|then) (?:to )?${emphasis}(?:make|${decisionAction})\b`, "iu");

function assignsHumanDecision(clause: string): boolean {
  for (const match of clause.matchAll(humanAssignment)) {
    // Examine the nearby purpose as words so asides do not change the holder.
    const end = match.index + match[0].length;
    const tail = clause.slice(end, end + 160).split(/[.!?;。！？；]/u, 1)[0];
    if (/user$/iu.test(match[1]) && userArtifact.test(tail.trimStart())) continue;
    const words = tail.match(/[a-z-]+/giu)?.join(" ") ?? "";
    if (!beneficiaryPurpose.test(words) || additionalDecision.test(words)) return true;
  }
  return false;
}
// The same decision can be the actor's object or the subject of a custody statement.
const heldDecision = [
  String.raw`\b${humanDecisionSubject} ${controlModifiers}${controlPredicate}`,
  String.raw`\b${decisionControl} ${emphasis}${ownershipPredicate} ${emphasis}${humanCustody}\b`,
  String.raw`\b${decisionControl} ${emphasis}${decisionCopula} ${emphasis}(?:mine|${humanDecisionHolder}'s|${retention} ${emphasis}for ${emphasis}${decisionHolder}(?!'s))\b`,
];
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
const operandBoundary = [
  humanRole,
  "i|we|you|he|she|they|me|us|him|her|them|my|our|your|their|his",
  "from|by|via|who|whose|which|where|then|plus|following|given",
  "is|are|was|were|can|could|would|will|must|has|have|had",
  "says?|agrees?|accepts?|supports?|reads?|parses?|validates?|rejects?|confirms?|decides?|chooses?|reviews?|allows?|clears?|releases?",
].join("|");
const operandToken = new RegExp(String.raw`^(?!(?:${operandBoundary})\b)[<>=~^+-]*[\p{L}\p{N}_][\p{L}\p{N}_.:/@%=+~-]*(?:,\d+)*$`, "iu");
const qualifier = /^(?:with|without|including|excluding)$/iu;
const coordination = /^(?:and|or)$/iu;
const namedParticipant = /^(?:people|person|part(?:y|ies)|teams?|colleagues?|staff|peers?|counterparts?|friends?|managers?|delegates?|committee|(?:sub)?contractors?|stakeholders?|approvers?|partners?|vendors?|agenc(?:y|ies)|counsel|signator(?:y|ies)|participants?|present|involved|available|ready)$/iu;
const literalToken = /^(?:\p{L}|[\p{P}\p{S}]+|[+-]?[0-9][0-9,.:+-]*%?|[a-z]{2,3}[-_][a-z]{2}|(?:utc|gmt)(?:[+-]\d[\d:]*)?|[\p{L}\p{N}_-]+[=:/][\p{L}\p{N}_.:@%=+~/-]+|--[\p{L}][\p{L}\p{N}_-]*|v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?)$/iu;
const operandPart = /("[^"\r\n]+"|'[^'\r\n]+'|[()]|,(?= |$)| +)/u;
const quotedOperand = /^(?:"([^"]+)"|'([^']+)')$/u;
const symbolCharacters = /^[\p{P}\p{S}\p{Zs}\t]+$/u;
const punctuationNames = new Map(Object.entries({
  colon: ":", semicolon: ";", "semi colon": ";", comma: ",", period: ".", "full stop": ".", dot: ".",
  "question mark": "?", "exclamation mark": "!", "exclamation point": "!",
  dash: "-", hyphen: "-", "en dash": "\u2013", "em dash": "\u2014", "minus sign": "\u2212", "plus sign": "+",
  underscore: "_", slash: "/", "forward slash": "/", backslash: "\\", pipe: "|", "vertical bar": "|",
  "single quote": "'", "single quotation mark": "'", apostrophe: "'", "double quote": '"', "double quotation mark": '"',
  asterisk: "*", space: " ", "non breaking space": "\u00a0", tab: "\t", "horizontal tab": "\t",
  newline: "\n", "line break": "\n", "line feed": "\n", "carriage return": "\r",
}));
const determiner = /^(?:a|an|the|any|each|no)$/iu;
const descriptorPreamble = /^(?:explicit(?:ly)?|optional(?:ly)?|exactly|approximately|roughly|strictly)$/iu;
const measurement = /^(?:(?:nano|micro|milli|sub)?(?:seconds?|bytes?|meters?)|minutes?|hours?|days?|bits?|digits?|decimals?|places?|characters?|samples?|ns|us|ms)$/iu;
const formatProperty = /^(?:dates?|timestamps?|strings?|formats?|modes?|years?|months?|days?|abbreviations?|delimiters?|separators?|joiners?|prefix(?:es)?|suffix(?:es)?|terminators?|markers?|offsets?|displacements?|locales?|whitespace|padding|precisions?|granularit(?:y|ies)|zero(?:e)?s)$/iu;
const propertyModifier = /^(?:compact|strict|fixed|variable|leading|trailing|(?:un)?signed|time|zone|time-zone|timezone|display|local|locale-(?:specific|aware|independent)|extended|fractional|decimal|significant|binary|hexadecimal|numeric|alphabetic|zero-padded|positive|negative)$/iu;
const numericQuantity = /^\d+(?:\.\d+)?$/u;
// Parse the quantity span before checking the head. An "and" inside a
// hundreds group is part of the count; other conjunctions keep their scope.
const numberUnit = "(?:one|two|three|four|five|six|seven|eight|nine)";
const underHundred = `(?:${numberUnit}|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[ -]${numberUnit})?)`;
const hundreds = `(?:${numberUnit} hundred(?: (?:and )?${underHundred})?|${underHundred})`;
const writtenQuantity = new RegExp(`^(?:zero|${hundreds}(?: (?:thousand|million|billion)(?: (?:and )?${hundreds})?)?)(?= |$)`, "iu");
const numberWords = new Map([
  ..."zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
    .split(" ").map((word, value) => [word, value] as const),
  ..."twenty thirty forty fifty sixty seventy eighty ninety".split(" ").map((word, value) => [word, (value + 2) * 10] as const),
]);
const numberScales = new Map([["thousand", 1e3], ["million", 1e6], ["billion", 1e9]]);
const unitNames = new Map([["ns", "nanosecond"], ["us", "microsecond"], ["ms", "millisecond"], ["s", "second"]]);
const numberGroup = /^(?:hundred|thousand|million|billion)$/iu;
const whitespaceEscapes = new Map([["\\t", "\t"], ["\\n", "\n"], ["\\r", "\r"]]);

function operandValue(token: string): string {
  const quoted = quotedOperand.exec(token);
  return quoted ? quoted[1] ?? quoted[2] : token;
}

function punctuationName(text: string): string | undefined {
  return punctuationNames.get(text.toLowerCase().replace(/-/g, " "));
}

function literalOperand(token: string): boolean {
  const value = operandValue(token);
  return literalToken.test(value) || value !== token && symbolCharacters.test(value);
}

function isOperandWord(token: string, previous: string): boolean {
  if (qualifier.test(token) || coordination.test(token) || /^[(),]$/u.test(token)) return false;
  const value = operandValue(token);
  // A quote keeps punctuation together. Its contents still have to be an
  // actual value or a word that passes the same authority checks as prose.
  return !namedParticipant.test(value) && (operandToken.test(value) || (literalOperand(token) || punctuationName(value) !== undefined) &&
    (!/^i$/iu.test(value) || /^literal$/iu.test(previous)));
}

function checkableProperty(words: string[], role = false): boolean {
  const head = words.at(-1) ?? "";
  return (measurement.test(head) || formatProperty.test(head) || role && /^basis$/iu.test(head)) &&
    words.slice(0, -1).every(word => propertyModifier.test(word) || measurement.test(word) || formatProperty.test(word));
}

function punctuationNameLength(tokens: string[], trailing: boolean): number {
  // Names such as "non breaking space" may span up to three words or one quote.
  for (let length = Math.min(3, tokens.length); length > 0; length--) {
    const span = trailing ? tokens.slice(-length) : tokens.slice(0, length);
    if (punctuationName(operandValue(span.join(" "))) !== undefined) return length;
  }
  return 0;
}

function checkableDescriptor(tokens: string[], quantityLength: number): boolean {
  const words = tokens.map(operandValue);
  const [lead] = words;
  if (quantityLength) return checkableProperty(words.slice(quantityLength));
  const declared = /^literal$/iu.test(lead);
  const values = declared ? tokens.slice(1) : tokens;
  const literal = values.length > 0 && (literalOperand(values[0]) || declared && quotedOperand.test(values[0]));
  const prefixLength = literal ? 1 : punctuationNameLength(values, false);
  if (prefixLength) {
    const property = words.slice(prefixLength + Number(declared));
    // An undeclared name on its own may denote another participant or object.
    if (!property.length) return literal || declared;
    if (/^as$/iu.test(property[0])) return checkableProperty(property.slice(determiner.test(property[1]) ? 2 : 1), true);
    return checkableProperty(property);
  }
  const suffixLength = literalOperand(tokens.at(-1)!) ? 1 : punctuationNameLength(tokens, true);
  if (suffixLength && suffixLength < words.length) {
    const property = words.slice(0, -suffixLength);
    return checkableProperty(property) || property.length === 1 && /^(?:leading|trailing)$/iu.test(lead);
  }
  return checkableProperty(words);
}

function writtenNumber(text: string): number {
  let total = 0, group = 0;
  for (const word of text.toLowerCase().split(/[ -]/u)) {
    const scale = numberScales.get(word);
    if (scale) {
      total += group * scale;
      group = 0;
    } else if (word === "hundred") group *= 100;
    else group += numberWords.get(word) ?? 0; // The quantity grammar has already checked the words.
  }
  return total + group;
}

// Return typed parts for a local expression. Unknown words, predicates and
// conjunctions outside a written count cannot become annotations.
function annotationParts(tokens: string[]): string[] {
  if (tokens.length > 12) return [];
  const parts: string[] = [];
  const words = tokens.map(operandValue);
  let index = 0;
  if (/^(?:a|an|the)$/iu.test(words[index] ?? "")) index++;
  while (/^(?:any|each|no)$/iu.test(words[index] ?? "") || descriptorPreamble.test(words[index] ?? "")) {
    parts.push(`property:${words[index++].toLowerCase()}`);
  }
  if (/^literal$/iu.test(words[index] ?? "")) index++;
  const quantity = writtenQuantity.exec(words.slice(index).join(" "))?.[0];
  const word = words[index] ?? "";
  if (quantity) {
    parts.push(`count:${writtenNumber(quantity)}`);
    index += quantity.split(" ").length;
  } else if (numericQuantity.test(word)) {
    // Compare decimal digits exactly, without floating-point rounding.
    parts.push(`count:${word.replace(/^0+(?=\d)/u, "").replace(/(\.\d*?)0+$/u, "$1").replace(/\.$/u, "")}`);
    index++;
  }
  while (index < words.length) {
    const value = words[index].toLowerCase();
    const nameLength = punctuationNameLength(tokens.slice(index), false);
    if (nameLength) {
      parts.push(`symbol:${punctuationName(operandValue(tokens.slice(index, index + nameLength).join(" ")))}`);
      index += nameLength;
      continue;
    }
    if (symbolCharacters.test(value) || whitespaceEscapes.has(value)) parts.push(`symbol:${whitespaceEscapes.get(value) ?? value}`);
    else if (unitNames.has(value) || measurement.test(value) && !(propertyModifier.test(value) &&
      words.slice(index + 1).some(word => measurement.test(word) || formatProperty.test(word)))) {
      parts.push(`unit:${unitNames.get(value) ?? value.replace(/s$/u, "")}`);
    } else if (propertyModifier.test(value) || formatProperty.test(value) || /^(?:as|a|an|the|basis)$/u.test(value)) {
      parts.push(`property:${value === "zeroes" ? "zeros" : value}`);
    } else if (literalToken.test(words[index])) parts.push(`literal:${words[index]}`);
    else return [];
    index++;
  }
  return parts;
}

function annotationKind(part: string): string {
  return part.slice(0, part.indexOf(":"));
}

function annotationNeighborWord(tokens: string[], index: number): boolean {
  return isOperandWord(tokens[index], "literal") || /^and$/iu.test(tokens[index]) && numberGroup.test(tokens[index - 1] ?? "");
}

function propertyPart(part: string, pattern: RegExp): boolean {
  return part.startsWith("property:") && pattern.test(part.slice("property:".length));
}

function measurementHead(parts: string[]): number {
  const unit = parts.findIndex(part => part.startsWith("unit:"));
  if (unit >= 0) return unit;
  // Counted format properties, such as trailing zeros, also have a single head.
  return propertyPart(parts.at(-1) ?? "", formatProperty) ? parts.length - 1 : -1;
}

function quantifiedMeasurement(parts: string[]) {
  const count = parts.findIndex(part => part.startsWith("count:"));
  const head = measurementHead(parts);
  if (count < 0 || head <= count) return;
  const beforeHead = parts.slice(count + 1, head);
  const afterHead = parts.slice(head + 1);
  if (!beforeHead.every(part => propertyPart(part, propertyModifier)) ||
      !afterHead.every(part => propertyPart(part, propertyModifier) || propertyPart(part, formatProperty))) return;
  return { count: parts[count], head: parts[head], preamble: parts.slice(0, count).join(" "),
    beforeHead: beforeHead.join(" "), afterHead: afterHead.join(" ") };
}

function matchesMeasurement(annotation: string[], neighbor: string[]): boolean {
  const short = quantifiedMeasurement(annotation);
  const full = quantifiedMeasurement(neighbor);
  if (!short || !full || short.count !== full.count || short.head !== full.head || short.preamble !== full.preamble) return false;
  // A bare count and unit can refer to the complete measurement. An
  // annotation with descriptors must repeat them in full, in the same roles.
  return !short.beforeHead && !short.afterHead || short.beforeHead === full.beforeHead && short.afterHead === full.afterHead;
}

function removeEquivalentAnnotations(tokens: string[]): boolean {
  const openings: number[] = [];
  for (let end = 0; end < tokens.length; end++) {
    if (tokens[end] === "(") openings.push(end);
    if (tokens[end] !== ")" || !openings.length) continue;
    const start = openings.pop()!;
    const marker = qualifier.test(tokens[start + 1] ?? "") ? tokens[start + 1].toLowerCase() : "";
    const annotation = annotationParts(tokens.slice(start + 1 + Number(!!marker), end));
    const kinds = new Set(annotation.map(annotationKind).filter(kind => kind !== "property"));
    if (!kinds.size) continue;

    let left = start, right = end + 1;
    while (left > 0 && annotationNeighborWord(tokens, left - 1)) left--;
    while (right < tokens.length && annotationNeighborWord(tokens, right)) right++;
    const sharesValueKind = (parts: string[]) => parts.some(part => kinds.has(annotationKind(part)));
    const before = tokens.slice(left, start);
    const after = tokens.slice(end + 1, right);
    const counted = kinds.has("count") && measurementHead(annotation) >= 0;
    // An inline annotation can interrupt the measurement it refers to.
    // Inspect the adjacent phrase as a whole before comparing its value.
    const candidates = counted ? [annotationParts([...before, ...after])] : [annotationParts(before), annotationParts(after)];
    const neighbor = candidates.find(sharesValueKind);
    if (!neighbor) continue;
    // An explicit qualifier can add a different property. If it repeats the
    // same property, the value and the direction of the condition must agree.
    if (marker) {
      const property = annotation.filter(part => /^(?:property|unit):/u.test(part)).at(-1);
      if (!property || !neighbor.includes(property)) continue;
      const enclosing = tokens[left - 1]?.toLowerCase() ?? "";
      const excludes = /^(?:without|excluding)$/u;
      if (excludes.test(marker) !== excludes.test(enclosing)) return false;
    }
    const equivalent = counted ? matchesMeasurement(annotation, neighbor) :
      neighbor.some((_, index) => annotation.every((part, offset) => neighbor[index + offset] === part));
    if (!equivalent) return false;
    tokens.splice(start, end - start + 1);
    end = start - 1;
  }
  return true;
}

// Once a machine predicate is established, its modifiers can describe values,
// properties or lists of those. A name, actor or further predicate in a
// modifier still needs its own check. Keep punctuation and coordination local
// to the operand and consume its tokens once.
function checkableOperand(text: string): boolean {
  const tokens = text.split(operandPart).filter(token => token.trim());
  if (tokens.length > 48 || tokens.includes("(") && !removeEquivalentAnnotations(tokens)) return false;
  let index = 0;
  const current = () => tokens[index] ?? "";
  function phrase(descriptor: boolean): boolean {
    const start = index;
    let content = start;
    while (determiner.test(tokens[content] ?? "") || descriptorPreamble.test(tokens[content] ?? "")) content++;
    const quantity = writtenQuantity.exec(tokens.slice(content, start + 12).join(" "));
    const writtenLength = quantity ? quantity[0].split(" ").length : 0;
    const quantityLength = writtenLength || Number(numericQuantity.test(tokens[content] ?? ""));
    while (current() && (index < content + writtenLength || isOperandWord(current(), index > start ? tokens[index - 1] : ""))) index++;
    if (index === start || index - start > 12) return false;
    const descriptiveBase = content > start || index > content + 1 &&
      (quantityLength > 0 || propertyModifier.test(tokens[content]));
    if (!descriptor && !descriptiveBase) return true;
    return content < index && checkableDescriptor(tokens.slice(content, index), quantityLength);
  }
  function qualifiers(inParens: boolean): boolean {
    while (current() && current() !== ")") {
      if (current() === "(" && !inParens) {
        index++;
        if (qualifier.test(current())) index++;
        if (!phrase(true) || !qualifiers(true) || current() !== ")") return false;
        index++;
        continue;
      }
      const start = index;
      if (current() === ",") index++;
      if (coordination.test(current())) index++;
      if (qualifier.test(current())) index++;
      if (index === start || !phrase(true)) return false;
    }
    return true;
  }
  return phrase(false) && qualifiers(false) && !current();
}

const compatibility = [
  String.raw`${artifact} ${auxiliary}(?:accept|support|read|parse|validat|pass|work|reject)\w*(?: (.+))?`,
  String.raw`${artifact} (?:is|are|was|were|will be) (?:compatible(?: with (.+))?|ok(?:ay)?)`,
  String.raw`(.+?) (?:(?:is|are|was|were) |${auxiliary})(?:read|validated|parsed|checked|accepted|supported) by ${artifact}`,
  // A specific computational operation can identify the check even when the
  // artifact is unfamiliar. Acceptance alone says nothing about its actor.
  String.raw`${article} ${nounPhrase}(?!${humanRole}\b)[\p{L}\p{N}_-]+ ${auxiliary}(?:round-trip|serializ|deserializ|transcod)\w*(?: (.+))?`,
].map(pattern => new RegExp(`^(?:${pattern})$`, "iu"));
const taskOperation = new RegExp(String.raw`^(?:rendering|formatting|generating|reading|parsing|writing) ${artifact}(?: (?:in|for) ${artifact})?$`, "iu");
const inputArtifact = new RegExp(String.raw`^${artifact}$`, "iu");
const personalDecision = new RegExp([
  String.raw`\bmy ${modifiers}${decisionNoun}\b`,
  String.raw`\b${humanDecisionHolder} (?:alone )?${decisionModal} (?:alone )?${decisionPredicate}`,
  String.raw`\b${humanDecisionSubject} (?:${personalAgency} )?${presentDecision}`,
  exclusiveDecision,
  exclusiveFinalAuthority,
  String.raw`\b(?:let me|for me to|i(?:'ll|(?: alone)? (?:will|must|should|can|intend to|need to|want to))(?: alone)?) (?:\w+ly )?${decisionAction}\b`,
  ...heldDecision,
  String.raw`\b(?:leav\w*|reserv\w*|retain\w*|keep\w*|giv\w*) ${modifiers}${decisionNoun} ${modifiers}(?:to|for) ${decisionHolder}\b`,
].join("|"), "i");

const authorityLiteral = /(`(?:(?!`)[\p{P}\p{S}\p{Zs}\t])+`|"(?:(?!")[\p{P}\p{S}\p{Zs}\t])+"|'(?:(?!')[\p{P}\p{S}\p{Zs}\t])+'|“(?:(?!”)[\p{P}\p{S}\p{Zs}\t])+”|‘(?:(?!’)[\p{P}\p{S}\p{Zs}\t])+’|\(\s*[\p{P}\p{S}]\s*\))/gu;
const spacedSymbolAnnotation = /\(\s*([\p{P}\p{S}])\s*\)/gu;

function normalizeAuthorityText(text: string) {
  // Normalize prose for the authority checks, preserving exact symbol values
  // inside quotes (in particular, space and non-breaking space differ).
  return text.split(authorityLiteral).map((part, index) => {
    if (index % 2 === 0) return part.normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
      .replace(/[*_`]/g, "").replace(/\bo\.k\.(?!\w)/giu, "OK").replace(/\s+/g, " ");
    if (part.startsWith("(")) return `(${part.slice(1, -1).trim()})`;
    if (part.startsWith('"') || part.startsWith("'")) return part;
    const value = part.slice(1, -1);
    return value.includes('"') && !value.includes("'") ? `'${value}'` : `"${value}"`;
  }).join("").trim();
}

function checkableCondition(text: string, marker: string) {
  const condition = text.trim().replace(/^[,\s]+|[,.!?\s]+$/g, "").replace(/^you (?:confirm|verify|check) (?:that )?/iu, "");
  if (condition.length <= 512 && compatibility.some(pattern => {
    const match = pattern.exec(condition);
    return match !== null && (match[1] === undefined || checkableOperand(match[1]));
  })) return true;
  if (/^(?:before|after|when|once|upon)$/iu.test(marker) && taskOperation.test(condition)) return true;
  return /^only (?:with|on)$/iu.test(marker) && inputArtifact.test(condition);
}

function checkableConditions(text: string, marker: string): boolean {
  if (checkableCondition(text, marker)) return true;
  if (text.length > 512) return false;
  const parts = text.split(/(\s+(?:and|or|nor|but)\s+)/iu);
  // A conjunction can join descriptors or complete conditions. Consider only
  // reachable boundaries in this short clause, and validate every segment.
  if (parts.length < 3 || parts.length > 31) return false;
  const reachable = new Set([0]);
  for (const start of reachable) {
    for (let end = start + 1; end <= parts.length; end += 2) {
      if (!checkableCondition(parts.slice(start, end).join(""), marker)) continue;
      if (end === parts.length) return true;
      reachable.add(end + 1);
    }
  }
  return false;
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
    if (checkableConditions(dependent, marker[0])) return false;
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
  check(!/\b(ask me|wait for me|check with me|confirm with me|do not decide|don't decide|i('ll| will| want to) (choose|decide|select)|manual only)\b|问我|等我|由我决定|手动确认|我来选|我来决定|让我确认/i.test(normalized), "Decision requires the user");
  for (const sentence of normalized.split(/(?<=[.!?。！？;；])\s+/u)) {
    let conditionalDirective = false;
    for (const clause of sentence.split(/,?\s+(?:but|however),?\s+/iu)) {
      // An imperative assigns its direct object to the addressee. Only that
      // possessive is exempt; independent claims of authority still apply.
      const delegation = delegatedDecision.exec(clause) ?? delegationStatement.exec(clause);
      const directive = !!delegation || taskDirective.test(clause);
      const decisionDirective = questionnaireNote || directive;
      // A contrast following a condition must give its own machine check or
      // an actual task directive, even when the first condition was checkable.
      check(!conditionalDirective || directive || checkableConditions(clause, ""), "Decision requires the user");
      check(!requiresConsent(clause, decisionDirective), "Decision requires the user");
      const authority = delegation ? delegation[0].replace(/\bmy /i, "") + clause.slice(delegation[0].length) : clause;
      check(!personalDecision.test(authority) && !assignsHumanDecision(authority), "Decision requires the user");
      conditionalDirective ||= decisionDirective && clause.search(dependency) >= 0;
    }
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
  for (const part of text.normalize("NFKC").replace(spacedSymbolAnnotation, "($1)").trim().split(instructionBreak)) {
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
    const agency = remaining.replace(/\bliteral (?:(["'`])\p{L}\1|\p{L})(?![\p{L}\p{N}_-])/giu, "literal value");
    check((directive || field || delegation) && !/\b(?:i|we|myself|ourselves)\b/iu.test(agency), "Decision requires the user");
  }
}

function checkInstruction(text: string, earlierTask: boolean, fromQuestionnaire = false) {
  if (!earlierTask) return fromQuestionnaire ? checkCurrentNote(text) : respectReservation(text);
  // Expiry requires an explicitly limited, self-contained instruction. Other
  // sentences and compound instructions keep their reservation checks.
  for (const clause of text.normalize("NFKC").split(/(?<=[.!?。！？;；])\s+/u)) {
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
    checkInstruction(value, earlierTask, true);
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
    checkInstruction(text, i < explicitStart || (afterCompletion >= 0 && i < completion));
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