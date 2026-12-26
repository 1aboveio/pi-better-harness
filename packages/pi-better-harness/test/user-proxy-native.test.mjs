import assert from "node:assert/strict";
import { test } from "node:test";
import userProxy from "../extensions/user-proxy/index.ts";
import { OUTCOME_ENTRY, prepareOutcome } from "../extensions/task-context/outcome-state.ts";
import { setAutoMode, setAutoModeForScope, setAutoModePreferences } from "../extensions/user-proxy/settings.ts";
import { callbackQuestionCompletion, goalQuestionCompletion, intent, nativeQuestionSession, question,
  questionCallId } from "./fixtures/user-proxy-native.mjs";

const timeout = 10000;
const keyset = { questionIndex: 0, kind: "option", answer: "Keyset (Recommended)" };
const offset = { questionIndex: 0, kind: "option", answer: "Offset" };
const select = (questionIndex, ...optionIndexes) => ({ questionIndex, optionIndexes });
const reply = (questionIndex, text) => ({ questionIndex, text });
const decision = (disposition, rationale, answers) => ({ disposition, rationale, evidence: ["intent"], ...(answers && { answers }) });
const recommendation = decision("accept_recommendation", "The existing stable row key preserves the report shape.", [select(0, 0)]);

async function proxySession(t, { mode, activeGoal = false, questions, instruction, prior, extensions = [], timeoutMs = 8000, revision = () => "fixture-role-v1" }) {
  const started = Promise.withResolvers();
  const output = Promise.withResolvers();
  const prompts = [];
  const owner = await nativeQuestionSession(t, { questions, instruction, prior, activeGoal, extensions: [...extensions,
    pi => userProxy(pi, { timeoutMs, resolveProxy: () => ({
      model: "fixture/proxy", thinking: "off", revision: revision(),
      async decide(prompt, signal) {
        prompts.push(prompt);
        started.resolve({ prompt, signal });
        return output.promise;
      },
    }) }),
  ] });
  // Off exercises first-use default selection through the real settings path.
  if (mode !== "off") setAutoMode(owner.ctx, mode);
  return { ...owner, prompts, resolve: output.resolve, reject: output.reject, waitForDecision: () => owner.duringQuestion(started.promise, "User Proxy inference") };
}

for (const [name, change] of [
  ["disable and re-enable", owner => { setAutoMode(owner.ctx, "off"); setAutoMode(owner.ctx, "auto"); }],
  ["change scope", owner => { setAutoModeForScope(owner.ctx, "workspace", "auto"); setAutoModeForScope(owner.ctx, "session", "inherit"); }],
  ["model unavailable", owner => owner.reject(new Error("unavailable"))],
  ["model timeout", async owner => { await owner.waitForAudit(); }],
  ["role edited", (_, role) => { role.revision++; }],
  ["stale task", owner => owner.manager.appendCustomEntry("pi-better-harness:outcome", { version: 1, newTask: true, outcome: { status: "active", objective: "Another task" } })],
  ["explicit pause", owner => owner.manager.appendCustomEntry("pi-better-harness:outcome", { version: 1, outcome: { status: "paused", objective: intent } })],
  ["duplicate prompt", async owner => owner.pi.events.emit("rpiv:ask-user:prompt", await owner.pending())],
]) test(`Auto leaves the native question manual after ${name}`, { timeout }, async t => {
  const role = { revision: 1 };
  const owner = await proxySession(t, { mode: "auto", revision: () => String(role.revision), timeoutMs: name === "model timeout" ? 50 : 8000 });
  owner.start();
  await owner.pending();
  await owner.waitForDecision();
  await change(owner, role);
  owner.resolve(recommendation);
  const record = await owner.waitForAudit();
  assert.equal(record.receipt, "manual");
  const extra = name === "duplicate prompt" ? [["prompt", questionCallId]] : [];
  owner.assertPending(extra);
  await owner.manualAnswer();
  const { result, audit } = await owner.finish([offset], extra);
  assert.equal(audit.length, 1);
  assert.equal(result.details.userProxy, undefined);
  assert.equal(owner.prompts.length, 1);
  assert.deepEqual(owner.receipts, []);
});

const reservation = "Ask me before choosing the pagination strategy.";
const reservedReport = "Build a report. Ask me before choosing pagination.";
const sidebarCopy = "Add this sidebar label and its tooltip verbatim. New task: Create a report item.";
for (const [name, prior, instruction] of [
  ["long request", [], `${reservation} ${"Implement local report pagination. ".repeat(64)}`],
  ["clarification", [`${intent} ${reservation}`], "Also keep the existing report response shape while adding that pagination."],
  ["sidebar clarification with 'New task count'", [reservedReport], "Add a sidebar. New task count belongs in the sidebar."],
  ["sidebar clarification with a wrapped 'New task count'", [reservedReport], "New task\ncount belongs in the sidebar."],
  ["sidebar clarification with literal 'New task:' copy", [reservedReport], sidebarCopy],
  ["intermediate correction", [intent, reservation], "Keep the same format."],
  ["narrow delegation", [`New task: ${intent} ${reservation}`], "I delegate the report column order to Auto Mode."],
  ["quoted example", [`New task: ${intent} ${reservation}`], 'Document the example "I delegate sorting to Auto Mode".'],
]) test(`an explicit user reservation stays manual after a ${name}`, { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", prior, instruction });
  owner.resolve(recommendation);
  owner.start();
  await owner.pending();
  assert.equal((await owner.waitForAudit()).receipt, "manual");
  assert.deepEqual(owner.prompts, []);
  owner.assertPending();
  await owner.manualAnswer();
  await owner.finish([offset]);
});

test("literal task copy cannot hide a reservation during native revalidation", { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto" });
  owner.start();
  await owner.pending();
  await owner.waitForDecision();
  for (const content of [reservedReport, sidebarCopy]) {
    owner.manager.appendMessage({ role: "user", content, timestamp: Date.now() });
  }
  owner.resolve(recommendation);
  const review = await owner.waitForAudit();
  assert.equal(review.receipt, "manual");
  assert.equal(review.reason, "Decision requires the user");
  owner.assertPending();
  await owner.manualAnswer();
  await owner.session.waitForIdle();
  assert.equal(owner.results[0].details.answers[0].answer, "Offset");
  assert.equal(owner.results[0].details.userProxy, undefined);
});

const mixedScope = "For that task only, use compact help text. For all reports, ask me before choosing pagination.";
const keepChoice = "For that task only, use compact help text. For all reports, leave the pagination decision to me.";
const newReport = "Start a new task to implement stable pagination.";
for (const [name, transition, late, prior = mixedScope] of [
  ["after completion and a new outcome", "Keep stable pagination.", false],
  ["across an explicit task switch", newReport, false],
  ["across a task switch during revalidation", newReport, true],
  ["with 'leave the decision to me' after completion", "Keep stable pagination.", false, keepChoice],
  ["with 'leave the decision to me' across a task switch", newReport, false, keepChoice],
  ["with 'leave the decision to me' during revalidation", newReport, true, keepChoice],
  ["when the user says the decision is theirs", newReport, false, "The pagination decision is **mine**."],
  ["when the user reserves the choice", newReport, false, "I reserve the choice of paging strategy."],
  ["when the user says to let them decide", newReport, false, "Let me decide on pagination."],
  ["when an older instruction has uncertain scope", newReport, false, "Green pages go through sign-off."],
]) test(`a mixed-scope standing reservation survives ${name}`, { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", instruction: "Continue with the local report." });
  const say = content => owner.manager.appendMessage({ role: "user", content, timestamp: Date.now() });
  const finishHelpTask = () => {
    say(prior);
    owner.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, outcome: prepareOutcome(null, { objective: "Fix help text", status: "complete" }) });
    say(transition);
    owner.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, newTask: true, outcome: prepareOutcome(null, { objective: "Implement stable pagination" }) });
  };
  if (!late) finishHelpTask();
  owner.start();
  await owner.pending();
  if (late) {
    await owner.waitForDecision();
    finishHelpTask();
  }
  owner.resolve(recommendation);
  const review = await owner.waitForAudit();
  assert.equal(review.receipt, "manual");
  assert.equal(review.reason, "Decision requires the user");
  assert.equal(owner.prompts.length, late ? 1 : 0);
  owner.assertPending();
  await owner.manualAnswer();
  await owner.session.waitForIdle();
  assert.equal(owner.results[0].details.answers[0].answer, "Offset");
  assert.equal(owner.results[0].details.userProxy, undefined);
});

for (const [reservation, source = "instruction"] of [
  ["The pagination decision is **mine**."],
  ["I reserve the choice of paging strategy."],
  ["Let me decide on pagination."],
  ["The pagination strategy is my decision."],
  ["I have the final say on the pagination strategy."],
  ["Choose a paging strategy only with my authorization.", "preferences"],
  ["The pagination choice is mine to make."],
  ["The pagination choice is for me to make."],
  ["Choose the default for me, but I will determine the pagination strategy."],
  ["Leave the pagination decision to me.", "preferences"],
  ["The pagination choice remains my decision.", "preferences"],
  ["I have final authority over the pagination choice.", "preferences"],
  ["Make my pagination decision for me, but I have the final say on pagination."],
]) {
  test(`a current user reservation from ${source} keeps the native question manual: ${reservation}`, { timeout }, async t => {
    const owner = await proxySession(t, { mode: "auto", ...(source === "instruction" && { instruction: reservation }) });
    if (source === "preferences") setAutoModePreferences(reservation);
    owner.resolve(recommendation);
    owner.start();
    await owner.pending();
    const review = await owner.waitForAudit();
    assert.equal(review.receipt, "manual");
    assert.equal(review.reason, "Decision requires the user");
    assert.deepEqual(owner.prompts, []);
    owner.assertPending();
    await owner.manualAnswer();
    await owner.finish([offset]);
  });
}

for (const [scenario, reserved, handoff] of [
  ["a delayed newTask record cannot discard the initiating reservation", true, false],
  ["a completed task's reservation does not block the next delegated decision", false, false],
  ["an explicit replacement releases the prior task-specific reservation", false, "replacement"],
  ["a user can switch tasks in prose before a task marker exists", false, "prose"],
  ["a single instruction can close a task and reserve a decision on the next task", true, true],
  ["a clarification after completion retains the combined handoff", true, "clarified"],
]) test(scenario, { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", instruction: "Continue with the local report." });
  const say = content => owner.manager.appendMessage({ role: "user", content, timestamp: Date.now() });
  const combined = handoff === true || handoff === "clarified";
  say(combined ? "Fix the help text." : "Fix the help text. For that task only, ask me before changing the title.");
  if (combined) {
    owner.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, outcome: prepareOutcome(null, { objective: "Fix help text" }) });
    say(`Mark the help text complete. Next, ${intent} ${reservation}`);
  }
  owner.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, outcome: prepareOutcome(null, { objective: "Fix help text", status: handoff === "replacement" ? "active" : "complete" }) });
  if (handoff === "clarified") say("Also keep the existing response shape.");
  if (!combined) {
    const prefix = handoff === "replacement" ? "New unrelated task: " : handoff === "prose" ? "The prior task is finished. Switch to a separate task: " : "";
    say(`${prefix}${intent} ${reserved ? reservation : "I delegate the pagination strategy to Auto Mode."}`);
    say("Also keep the existing response shape.");
  }
  owner.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, newTask: handoff !== "prose", outcome: prepareOutcome(null, { objective: intent }, true) });
  owner.start();
  await owner.pending();
  if (!reserved) {
    const { prompt } = await owner.waitForDecision();
    assert.doesNotMatch(prompt, /help text/);
    assert.match(prompt, /I delegate the pagination strategy/);
    assert.match(prompt, /existing response shape/);
  }
  owner.resolve(recommendation);
  const review = await owner.waitForAudit();
  assert.equal(review.receipt, reserved ? "manual" : "delivered");
  if (reserved) {
    assert.deepEqual(owner.prompts, []);
    owner.assertPending();
    await owner.manualAnswer();
  } else assert.equal(owner.receipts.length, 1);
});

test("a manual answer wins and cancels pending inference without a second result", { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto" });
  owner.start();
  await owner.pending();
  const { signal } = await owner.waitForDecision();
  await owner.manualAnswer();
  const { result } = await owner.finish([offset]);
  assert.ok(signal.aborted);
  owner.resolve(recommendation);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.details.userProxy, undefined);
  assert.deepEqual(owner.receipts, []);
});

for (const prompt of ["Approve the operation?", "Which MFA code should I enter?", "Grant sandbox write permission?", "Skip the required acceptance checks?", "是否允许发布？"]) {
  test(`Auto does not send a reserved question to the model: ${prompt}`, { timeout }, async t => {
    const owner = await proxySession(t, { mode: "auto", questions: [{ ...question, question: prompt }] });
    owner.start();
    await owner.pending();
    assert.equal((await owner.waitForAudit()).receipt, "manual");
    assert.deepEqual(owner.prompts, []);
    owner.assertPending();
    await owner.manualAnswer();
    await owner.finish([offset]);
  });
}

function assertDecision(record, mode, expected) {
  assert.ok(record, "the session has a User Proxy audit record");
  assert.equal(record.mode, mode);
  assert.equal(record.decision?.disposition, expected.disposition);
  assert.equal(record.decision?.rationale, expected.rationale);
  assert.deepEqual(record.decision?.evidence, expected.evidence);
  assert.deepEqual(record.decision?.answers, expected.answers);
}

function assertAutomatic(owner, finished, expected) {
  assert.equal(owner.prompts.length, 1, "one inference for the actual question");
  assert.equal(owner.receipts.length, 1, "one provider answer attempt");
  const receipt = owner.receipts[0];
  assert.equal(receipt.toolCallId, questionCallId);
  assert.equal(receipt.ok, true);
  assert.ok(receipt.requestId);
  const record = finished.audit.at(-1);
  assertDecision(record, "auto", expected);
  assert.equal(record.receipt, "delivered");
  assert.equal(record.requestId, receipt.requestId);
  assert.equal(record.sessionId, owner.manager.getSessionId());
  assert.equal(record.toolCallId, questionCallId);
  assert.equal(finished.result.details.userProxy?.source, "User Proxy");
  assert.equal(finished.delivered.details.userProxy?.source, "User Proxy");
  assert.equal(finished.delivered.details.userProxy?.requestId, receipt.requestId);
}

for (const [source, delegation] of [
  ["instruction", "Choose the pagination strategy for me."],
  ["instruction", "Choose a pagination strategy for me that keeps the API compatible."],
  ["instruction", "Make my pagination decision for me."],
  ["preferences", "Pick a reversible paging strategy for me."],
  ["preferences", "Choose a paging strategy for my report that keeps the API compatible."],
  ["preferences", "Please make my pagination decision for me while preserving the API."],
  ["instruction", "Choose a pagination strategy for me to use and keep the output shape."],
]) test(`a decision delegated for the user through ${source} reaches the native owner: ${delegation}`, { timeout }, async t => {
  const instruction = `Implement stable pagination. ${delegation}`;
  const owner = await proxySession(t, { mode: "auto", ...(source === "instruction" && { instruction }) });
  if (source === "preferences") setAutoModePreferences(delegation);
  owner.resolve(recommendation);
  owner.start();
  await owner.pending();
  const record = await owner.waitForAudit();
  assert.equal(record.receipt, "delivered", record.reason);
  assertAutomatic(owner, await owner.finish([keyset]), recommendation);
});

const consentConditions = [
  ["written permission with a possessive", "Use UTC once you have my written permission."],
  ["permission with a separated source", "Use UTC once permission, recorded in the handoff, has come from me."],
  ["authorization without a named approver", "Use UTC upon receipt of authorization documented in the release record."],
  ["approval before its condition", "Apply UTC with the approval that the report owner gives after reviewing the diff."],
  ["round-eleven written OK", "Use UTC only with my written OK."],
  ["a possessive in a contingent clause", "Use UTC contingent on our review of the sample."],
  ["a personal source after an article and modifiers", "Use UTC after a signed copy of the sample comes from me."],
  ["a dependency on a response", "Use UTC once you hear back."],
  ["an article and an implied human source", "Use UTC pending a quick word from the report owner."],
  ["an activity that runs the question past the user", "Use UTC after running the suggestion past me."],
  ["a handoff from the user with no approval noun", "Use UTC with the signed slip you get from me."],
  ["a response from the decision owner", "Use UTC if the project owner says yes."],
  ["an OK received without an only-with connective", "Use UTC upon receiving my written OK."],
  ["a dotted OK before an independent check", "Keep the existing export shape with my signed O.K. on file if the tests pass."],
  ["an okay in the passive voice", "Use UTC after the choice has been okayed by the maintainer."],
  ["approval as a verb without a time connective", "Choose the date format for me and have the maintainer authorize it."],
  ["a response relayed through an artifact", "Use UTC when the export includes a message relayed from me."],
  ["a waiting dependency after a machine check", "Choose my date format for me if my export accepts it and pending my review."],
  ["a person performs the otherwise identical check", "Choose my date format for me if my reviewer accepts it."],
  ["a reviewer and an artifact share a predicate", "Choose my date format for me if my reviewer and the export accept it."],
  ["an unnamed message from a human role", "Use UTC when a message comes back from the maintainer."],
  ["a third-person decision maker after a temporal connective", "Use UTC after the maintainer accepts it."],
  ["a person identified without an article", "Use UTC if Morgan accepts it."],
  ["a person identified by a third-person possessive", "Choose my date format for me once their reviewer accepts it."],
  ["a passive prerequisite with a named person", "Use UTC once the format is accepted by Priya."],
  ["a machine predicate paired with an unknown party", "Choose my date format for me if my spreadsheet accepts it and the counterpart agrees."],
  ["a pronoun leaves the decision maker unresolved", "Use UTC after they accept it."],
  ["a bare named source provides a required handoff", "Use UTC with the signed slip you get from Priya."],
  ["a nested human condition follows a verified check", "Choose my date format for me if my workbook parses it once Morgan accepts it."],
];

const taskSwitches = [
  ["a colon", "Another task: format the dates.", "; "],
  ["an infinitive", "another task is to format the `archived_report` date columns.", "; "],
  ["a future purpose", "another task will be to format the `archived_report` date columns.", "; "],
  ["a modal purpose", "A different request would now be to format the dates.", "\n\n"],
  ["a declarative predicate", "The separate assignment involves formatting the dates.", ". "],
  ["a purpose without a copula", "A separate task to format the dates.", "\n\n"],
  ["a dash", "New task -- format the dates.", "; "],
  ["a sentence marker", "Another task. Format the dates.", ". "],
  ["a comma marker", "Another task, format the dates.", "; "],
  ["an explicit command", "Please start a different task to format the dates.", "\n\n"],
  ["an emphasized label", "**Another task:** Format the dates.", "; "],
  ["a formatted heading", "## ***Next task*** Format the dates.", "\n\n"],
  ["an unordered list", "- Another task: format the `archived_report` date columns.", "\n\n"],
  ["an ordered list", "1. Another task: format the dates.", "\n\n"],
  ["a nested list", "- I have a follow-up.\n  - **Another task:** Format the dates.", "\n\n"],
  ["an open task list item", "- [ ] Another task: format the dates.", "\n\n"],
  ["an open item nested under a checked item", "- [x] Finish the previous work.\n  - [ ] Another task: format the dates.", "\n\n"],
];

for (const [name, mode, historyChange, fixture = {}] of [
  ["Auto receives a user's CSV global note on the next native question", "auto"],
  ["Shadow receives a user's CSV global note on the next native question", "shadow"],
  ["Auto retains genuine CSV history after eight routine reads", "auto", "reads"],
  ["Shadow retains genuine CSV history after eight routine reads", "shadow", "reads"],
  ["a separate task excludes the previous questionnaire and its global note", "shadow", "separate task"],
  ["a task switch with Markdown excludes the previous questionnaire and its global note", "shadow", "markdown switch"],
  ["a bold task label excludes previous questionnaire history", "shadow", "bold switch"],
  ["an emphasized Markdown heading with spacing excludes previous questionnaire history", "auto", "heading switch"],
  ["a Setext task heading excludes previous questionnaire history", "shadow", "setext switch"],
  ["a dash task heading excludes previous questionnaire history", "shadow", "dash switch"],
  ["an imperative task switch with a separator excludes previous questionnaire history", "shadow", "imperative switch"],
  ["an imperative switch to another task excludes previous questionnaire history", "shadow", "another switch"],
  ["a close then another task label excludes previous questionnaire history", "shadow", "close then label"],
  ["a semicolon after task completion excludes previous questionnaire history", "shadow", "semicolon close"],
  ["a dash after task completion excludes previous questionnaire history", "auto", "dash close"],
  ["a new paragraph after task completion excludes previous questionnaire history", "shadow", "paragraph close"],
  ...[
    ["a demonstrative completion", "That task is complete; another task:"],
    ["an unrelated acknowledgement", "Great, thanks! Another task:"],
    ["a formatted label after an ordinary clause", "Leave it as-is; **Another task:**"],
    ["a heading after an ordinary paragraph", "That is enough.\n\n## Another task:"],
    ["a switch command after a dash", "Done here\u2014switch to another task:"],
  ].map(([label, opening]) => [
    `${label} starts a separate task and retains its own clarification`, "shadow", undefined,
    { transition: `${opening} Format the \`archived_report\` date columns. Keep the archived report read-only.` },
  ]),
  ...taskSwitches.flatMap(([label, opening, separator]) => [
    [`a task opener with ${label} works at message start`, "shadow", undefined,
      { transition: `${opening} Keep the archived report read-only.` }],
    ...["shadow", "auto"].map(mode => [
      `a task opener with ${label} works after a clause in ${mode}`, mode, undefined,
      { transition: `That task is complete${separator}${opening} Keep the archived report read-only.` },
    ]),
  ]),
  ["a formatted completion then task label excludes previous questionnaire history", "auto", "formatted close then label"],
  ["an explicit next task excludes previous questionnaire history", "auto", "next switch"],
  ["an explicit different task excludes previous questionnaire history", "shadow", "different switch"],
  ["an unclear replacement request keeps previous questionnaire history private", "shadow", "unclear replacement"],
  ["an unclear replacement purpose keeps previous questionnaire history private", "shadow", "unclear purpose"],
  ...["shadow", "auto"].map(mode => [
    `an unfamiliar distinct-task predicate stays private in ${mode}`, mode, undefined, {
      transition: "That task is complete; another task might follow after lunch. Keep the archived report read-only.",
      manual: /Ambiguous task heading/,
    },
  ]),
  ["a formatted close and switch excludes previous questionnaire history", "auto", "formatted replacement"],
  ["a nested emphasis task heading with a title and no punctuation excludes previous questionnaire history", "auto", "title switch"],
  ["a normalized plain task label with a separator excludes previous questionnaire history", "shadow", "plain switch"],
  ["an ambiguous task heading leaves questionnaire history and the decision manual", "shadow", "ambiguous switch"],
  ["a Markdown task switch with an unresolved prior outcome stays manual", "auto", "stale outcome"],
  ["a quoted example of a task switch keeps applicable questionnaire history", "shadow", "quoted switch"],
  ["a quoted task label after task completion keeps applicable questionnaire history", "shadow", "quoted after close"],
  ["a fenced example of a Markdown task label keeps applicable questionnaire history", "shadow", "fenced switch"],
  ...[
    ["an inline quotation", 'Use this example text: "Done here; another task: Update the label." Continue with the date columns.'],
    ["a multiline quotation", 'Keep this example: "Done here.\nAnother task: Update the label." Continue with the date columns.'],
    ["inline code", "Keep `Done here; another task: Update the label.` in the example. Continue with the date columns."],
    ["a fenced example after a paragraph", "Keep the example intact.\n\n```text\nDone here; another task: Update the label.\n```\n\nContinue with the date columns."],
    ["a quoted block after a paragraph", "Keep the example intact.\n\n> Done here; another task: Update the label.\n\nContinue with the date columns."],
    ["a noun phrase after a clause boundary", "Keep the report readable; new task count belongs in the summary. Continue with the date columns."],
    ["a hyphenated field after a clause boundary", "Keep the report readable; new task-type counts belong in the summary. Continue with the date columns."],
    ["a capitalized field after a clause boundary", "Keep the report readable; new task Count belongs in the summary. Continue with the date columns."],
    ["a noun with the same future predicate", "Keep the report readable; new task count will be shown in the summary. Continue with the date columns."],
    ["a field with a purpose predicate", "Keep the report readable; new task field is to remain read-only. Continue with the date columns."],
    ["a quoted list item", "Keep the example intact.\n\n> - Another task: Update the label.\n\nContinue with the date columns."],
    ["a block quote inside a list", "- Keep this example:\n  > Another task: Update the label.\n\nContinue with the date columns."],
    ["an inline code list item", "- `Another task: Update the label.`\n\nContinue with the date columns."],
    ["a fenced code block inside a list", "- Keep this example:\n  ```text\n  Another task: Update the label.\n  ```\n\nContinue with the date columns."],
    ["a checked task in a list", "- [x] Another task: Update the old label.\n\nContinue with the date columns."],
  ].map(([label, continuation]) => [
    `${label} keeps applicable questionnaire history`, "shadow", undefined, { continuation },
  ]),
  ["an earlier questionnaire note can reserve a decision across a switch", "auto", "standing note"],
  ["a sole decision maker named in an earlier global note keeps the new task manual", "auto", "sole owner note"],
  ["an ambiguous earlier answer note keeps the new task manual", "shadow", "ambiguous answer note"],
  ["a genuine note can delegate a decision for the user in the current task", "auto", "delegate note"],
  ["a current questionnaire note can delegate a decision with a compatibility qualifier", "auto", "qualified note"],
  ["a current questionnaire note can delegate a possessive decision to the proxy", "auto", "possessive delegation"],
  ["a current questionnaire note can provide a field constraint", "auto", "field note"],
  ["a current questionnaire note can reserve the decision through possession", "auto", "possessive note"],
  ["a current per-answer note can reserve the decision through possession", "auto", "possessive answer note"],
  ["a current global note preserves the user's final say", "auto", "final say"],
  ["a current per-answer note preserves the user's final say", "auto", "answer final say"],
  ["a global note cannot delegate a choice subject to user permission", "auto", "permission note"],
  ["a per-answer note cannot make a field constraint with user permission automatic", "auto", "permission answer note"],
  ["a global note requiring permission from the user stays manual", "auto", "permission source"],
  ["a per-answer note requiring sign-off from the user stays manual", "auto", "sign-off source"],
  ["a per-answer note making consent a prerequisite stays manual", "auto", "consent prerequisite"],
  ["a per-answer note using permission as a field name can still reach the owner", "auto", "permission field"],
  ...consentConditions.flatMap(([label, text]) => [
    [`consent structure in a global note stays manual for ${label}`, "auto", undefined, { note: text, manual: /Decision requires the user/ }],
    [`consent structure in a per-answer note stays manual for ${label}`, "auto", undefined, { answerNote: text, manual: /Decision requires the user/ }],
  ]),
  ["a possessive around a permission data field still reaches the owner", "auto", undefined, { note: "Include the permission column in my report." }],
  ["reporting approval status as data still reaches the owner", "auto", undefined, { note: "Include the approval status in the report." }],
  ["a compatibility check can still accompany a delegated choice", "auto", undefined, { note: "Use UTC once you confirm the export accepts it." }],
  ["a possessive before a compatibility check can still accompany delegation", "auto", undefined, {
    note: "Choose my date format for me if the export accepts it.",
  }],
  ...[
    ["a possessed export accepts the format", "Choose my date format for me if my export accepts it."],
    ["a possessed converter has accepted the format", "Choose my date format for me after our converter has accepted it."],
    ["a possessed schema is compatible", "Choose my date format for me if my existing export schema is compatible with it."],
    ["a passive build check has an artifact as its source", "Choose my date format for me after it is validated by my build."],
    ["an OK value describes machine status", "Choose my date format for me if our test status is OK."],
    ["the format can be read by a possessed client", "Choose my date format for me if it can be read by our client."],
    ["a possessed spreadsheet accepts the format", "Choose my date format for me if my spreadsheet accepts it."],
    ["an unfamiliar artifact performs an objectively checkable operation", "Choose my date format for me if our normalization stage round-trips it."],
    ["an ordinary directive specifies the same machine compatibility", "Use UTC if my spreadsheet accepts it."],
    ["two artifacts independently verify compatibility", "Choose my date format for me if my workbook validates it and our renderer parses it."],
    ["a machine provides the input for an ordinary directive", "Use UTC with a timestamp you get from my service."],
  ].map(([label, note]) => [
    `a delegated choice can proceed when ${label}`, "auto", undefined, { note },
  ]),
  ...[
    ["a named standard", "my spreadsheet supports ISO 8601", false, "Check whether the spreadsheet supports ISO 8601, then choose the date format."],
    ["a version and a mode", "our client supports v2.1-rc.3 in strict mode"],
    ["inline code and a modifier", "our parser can read `date-time/utc+00:00` natively"],
    ["a concrete value with a qualifier", "my converter accepts 2026-01-02T03:04:05+00:00, including fractional seconds"],
    ["a named compatibility target", "our schema is compatible with RFC 3339 timestamps"],
    ["a technical operand before a passive check", "ISO 8601 is supported by my spreadsheet"],
    ["a named operand to a specific computational operation", "my timestamp adapter round-trips `YYYY-MM-DD`"],
    ["a human subject checking a named operand", "the maintainer supports ISO 8601", true],
    ["a human subject using a computational predicate", "my maintainer round-trips ISO 8601", true],
    ["a second human condition", "my spreadsheet supports ISO 8601 and Morgan accepts it", true],
    ["a nested human condition", "my spreadsheet supports ISO 8601 once Morgan accepts it", true],
    ["a human condition separated by punctuation", "my spreadsheet supports ISO 8601, Morgan accepts it", true],
    ["a human handoff after the named operand", "my spreadsheet accepts ISO 8601 from Morgan", true],
    ["a human reservation inside a qualifier", "my spreadsheet supports ISO 8601, including my approval", true],
    ["qualified operand: the fractional seconds investigation", "my spreadsheet supports ISO 8601 with fractional seconds", false, "Check which ISO 8601 fractional seconds the spreadsheet supports, then choose the date format."],
    ["qualified operand: coordinated descriptors of a plain format", "my parser accepts extended dates with fractional seconds and time zone offsets"],
    ["qualified operand: repeated modifiers and a concrete parameter", "our client supports compact timestamps with 3 decimal places, with UTC offsets, and without trailing zeros"],
    ["qualified operand: parenthetical and trailing modifiers", "our converter accepts compact dates (with zero padding and trailing zeros), including signed offsets"],
    ["qualified operand: passive machine check", "extended timestamps with fractional seconds and UTC offsets can be parsed by my spreadsheet"],
    ["qualified operand: copular check with an inline value", "our parser is compatible with date strings with `offset=+00:00` and millisecond precision"],
    ["qualified operand: two independent machine checks", "my spreadsheet supports ISO 8601 with offsets and our parser accepts compact dates without padding"],
    ["qualified operand: comma-separated formats and properties", "my parser supports local dates, UTC timestamps, and compact dates with fractional seconds, offsets, and zero padding"],
    ["qualified operand: human sign-off", "my spreadsheet supports ISO 8601 with fractional seconds and written sign-off", true],
    ["qualified operand: multiple people as participants", "my spreadsheet supports ISO 8601 with Morgan and Priya", true],
    ["qualified operand: unknown named participant after a descriptor", "my spreadsheet supports ISO 8601 with fractional seconds and Casey", true],
    ["qualified operand: lower-case human role as a participant", "my spreadsheet supports ISO 8601 with the finance team", true],
    ["qualified operand: coordinated human actors", "my spreadsheet supports ISO 8601 with fractional seconds and Morgan and Priya accept it", true],
    ["qualified operand: new clause after punctuation", "my spreadsheet supports ISO 8601 with fractional seconds, and the maintainer clears its use", true],
    ["qualified operand: nested human prerequisite", "my spreadsheet supports ISO 8601 with fractional seconds once Morgan accepts it", true],
    ["qualified operand: human actor in a passive check", "extended timestamps with fractional seconds can be accepted by Morgan", true],
    ["qualified operand: parenthetical human prerequisite", "my spreadsheet supports ISO 8601 (with fractional seconds and with Morgan present)", true],
    ["qualified operand: human source after a technical descriptor", "my spreadsheet supports ISO 8601 with fractional seconds from Morgan", true],
    ["qualified operand: lower-case unresolved participant", "my spreadsheet supports ISO 8601 with chris", true],
    ["qualified operand: lower-case name after a descriptor", "my spreadsheet supports ISO 8601 with fractional seconds and morgan jones", true],
    ["qualified operand: contrast followed by a human prerequisite", "my spreadsheet supports ISO 8601 with fractional seconds, but Morgan gets the final say", true],
    ["qualified operand: contrast followed by a task instruction", "my spreadsheet supports ISO 8601 with fractional seconds, but keep the export read-only"],
    ["literal operand: bare literal and unseen property", "my spreadsheet supports ISO 8601 with a literal Z suffix", false, "Check whether the spreadsheet accepts a literal Z suffix, then choose the date format."],
    ["literal operand: single character in the final position", "our parser accepts extended timestamps with a trailing z"],
    ["literal operand: quoted literal inside a passive subject", "timestamps with a 'T' separator and an explicit +05:30 displacement can be parsed by my spreadsheet"],
    ["literal operand: punctuation in a quoted value", 'my formatter serializes local dates with ":" as the joiner and without any leading whitespace'],
    ["literal operand: code literal, locale parameter and plain modifier", "our client supports dates with a `z` terminator, `locale=fr_CA`, and locale-specific month abbreviations"],
    ["literal operand: UTC value and multiple modifiers", "our schema is compatible with extended dates with UTC as the display basis and with optional subsecond granularity"],
    ["literal operand: alternative punctuation and property ordering", "our parser accepts ISO 8601 (with the suffix ‘Z’ or `+00:00`), including an explicitly signed year"],
    ["literal operand: parameter in the passive tail", "extended date strings with `-` as delimiter and en-GB as the locale are supported by our parser"],
    ["literal operand: opaque names with code formatting", "my spreadsheet supports ISO 8601 with `Morgan` and `Priya`", true],
    ["literal operand: source after a technical literal", "my spreadsheet supports ISO 8601 with a literal Z suffix from Morgan", true],
    ["literal operand: unresolved person alongside technical data", "my spreadsheet supports ISO 8601 with a literal Z suffix and morgan jones", true],
    ["literal operand: separate approval alongside a literal", "my spreadsheet supports ISO 8601 with a literal Z suffix and sign-off from the owner", true],
    ["literal operand: second condition alongside a literal", "my spreadsheet supports ISO 8601 with a literal Z suffix, and Morgan accepts it", true],
    ["literal operand: paired sources under a passive predicate", "timestamps with a literal Z suffix can be accepted by my spreadsheet and Casey", true],
    ["literal operand: human acting within a quantified phrase", "my spreadsheet supports ISO 8601 with Morgan present at 9:00", true],
    ["literal operand: quoted words cannot hide a prerequisite", "my spreadsheet supports ISO 8601 with a literal Z suffix and `Morgan says yes`", true],
    ["literal operand: bare name after a literal", "my spreadsheet supports ISO 8601 with Z Morgan", true],
    ["literal operand: ambiguous lower-case name with a participle ending", "my spreadsheet supports ISO 8601 with sterling smith", true],
    ["literal operand: undeclared person after a modifier", "my spreadsheet supports ISO 8601 with an optional Casey", true],
    ["literal operand: letter explicitly declared as data", "my spreadsheet supports ISO 8601 with a literal `i` marker"],
    ["literal operand: first-person condition after a declared letter", "my spreadsheet supports ISO 8601 with a literal `i` marker once I check the output", true],
    ["literal operand: separate party in a descriptive phrase", "my spreadsheet supports ISO 8601 with external counsel", true],
    ["literal operand: bare name before a timestamp is ambiguous", "my spreadsheet supports ISO 8601 with emily 09:00", true],
    ["quantity boundary: written precision reaches investigation", "my spreadsheet supports ISO 8601 with three fractional digits", false, "Check whether the spreadsheet accepts three fractional digits, then choose the date format."],
    ["quantity boundary: a numeric count of decimal places", "my spreadsheet supports ISO 8601 with 2 decimal places"],
    ["quantity boundary: a written count of decimal places", "my spreadsheet supports ISO 8601 with two decimal places"],
    ["quantity boundary: hyphenated quantity with a qualified unit", "our parser accepts timestamps with twenty-one trailing zeroes"],
    ["quantity boundary: a spaced compound quantity in a passive check", "timestamps with twenty one fractional digits can be parsed by our spreadsheet"],
    ["quantity boundary: conjunction in a written quantity and a second property", "my parser accepts ISO 8601 with one hundred and twenty-three milliseconds and a literal Z suffix"],
    ["quantity boundary: units after a numeric count", "our converter accepts timestamps with 3 ms"],
    ["quantity boundary: an unfamiliar human role with an adjective", "my spreadsheet supports ISO 8601 with an external auditor", true],
    ["quantity boundary: a separate party with an adjective", "my spreadsheet supports ISO 8601 with an external party", true],
    ["quantity boundary: independent role without a known title", "my spreadsheet supports ISO 8601 with an independent specialist", true],
    ["quantity boundary: numeric count of people", "my spreadsheet supports ISO 8601 with 2 people", true],
    ["quantity boundary: written count of people", "my spreadsheet supports ISO 8601 with two people", true],
    ["quantity boundary: numeric count of an unfamiliar human role", "my spreadsheet supports ISO 8601 with 3 independent specialists", true],
    ["quantity boundary: compound count of an unfamiliar human role", "my spreadsheet supports ISO 8601 with one hundred and twenty-three external auditors", true],
    ["quantity boundary: a numeric count with an opaque head", "my spreadsheet supports ISO 8601 with 3 caseys", true],
    ["quantity boundary: a measured property plus a counted human role", "my spreadsheet supports ISO 8601 with three fractional digits and 2 external auditors", true],
    ["quantity boundary: a literal adjacent to a human role", "my spreadsheet supports ISO 8601 with a literal Z auditor", true],
    ["quantity boundary: a named value does not make the trailing role technical", "my spreadsheet supports ISO 8601 with UTC auditor", true],
    ["quantity boundary: passive count of an unfamiliar human role", "timestamps with 2 independent specialists can be parsed by our spreadsheet", true],
    ["quantity boundary: a human role inside a measured phrase", "my spreadsheet supports ISO 8601 with three consultant digits", true],
    ["quantity boundary: a counted person as the direct operand", "my spreadsheet supports 2 independent auditors", true],
    ["quantity boundary: a typed quantity stays independent of a separate counted actor", "our parser accepts timestamps with one hundred milliseconds and three independently hired examiners", true],
    ["quantity boundary: thousands and hundreds in one quantity", "our parser accepts timestamps with one thousand two hundred and four microseconds"],
    ...[
      ["colon separator", "my spreadsheet supports ISO 8601 with a :value separator", "colon", '":"'],
      ["delimiter in a passive check", "dates with :value as the delimiter can be parsed by our spreadsheet", "a semicolon", "`;`"],
      ["trailing separator", "our parser accepts extended timestamps without a trailing :value", "dash", "'-'"],
      ["quoted name for a whitespace separator", "our formatter serializes local dates with :value as the joiner", '"non-breaking space"', '"\u00a0"'],
      ["property before the value", "our client supports timestamps with the separator :value", "underscore", '"_"'],
      ["combined quoted and unquoted qualifiers", "our parser accepts ISO 8601 (with a :value separator and three fractional digits), without leading whitespace", "space", '` `'],
      ["quoted mark in a suffix", "our parser accepts ISO 8601 with a :value suffix", '"double quote"', '`"`'],
    ].flatMap(([label, template, ...values]) => values.map((value, index) => {
      const condition = template.replace(":value", () => value);
      return [`punctuation property: ${label} (${index ? "symbol" : "name"})`, condition, false,
        `Check whether ${condition}, then choose the date format.`];
    })),
    ["punctuation property: named tab with another qualifier", "our parser accepts ISO 8601 with a horizontal tab separator and three fractional digits"],
    ["punctuation property: opaque participant used as a value", 'my spreadsheet supports ISO 8601 with a "Morgan" separator', true],
    ["punctuation property: bare name without a property", "my spreadsheet supports ISO 8601 with Pipe", true],
    ["punctuation property: punctuation name before a human role", "my spreadsheet supports ISO 8601 with a dash consultant", true],
    ["punctuation property: named value and an ambiguous participant", "my spreadsheet supports ISO 8601 with a colon separator and an external auditor", true],
    ["punctuation property: symbolic value and human sign-off", 'my spreadsheet supports ISO 8601 with ":" as the separator and written sign-off from my reviewer', true],
    ["punctuation property: another clause after a semicolon value", 'my spreadsheet supports ISO 8601 with ";" as the separator; Morgan accepts it', true],
    ["punctuation property: unresolved dependency after a named value", "my spreadsheet supports ISO 8601 with a non-breaking space separator once Morgan accepts it", true],
    ["parenthetical annotation: equivalent separator reaches investigation", "my spreadsheet supports ISO 8601 with a colon (:) separator", false, "Check whether the spreadsheet accepts a colon (:) separator, then choose the date format."],
    ["parenthetical annotation: conflicting separator stays manual", "my spreadsheet supports ISO 8601 with a colon separator (;)", true],
    ["measurement annotation: abbreviated precision reaches investigation", "my spreadsheet supports ISO 8601 with three fractional digits (3 digits)", false, "Check whether the spreadsheet accepts three fractional digits (3 digits), then choose the date format."],
    ["measurement annotation: conflicting abbreviated precision stays manual", "my spreadsheet supports ISO 8601 with three fractional digits (4 digits)", true],
  ].flatMap(([label, condition, manual, investigate]) => ["note", "answerNote"].map(field => [
    `named compatibility in ${field}: ${label}`, "auto", undefined, {
      [field]: `Choose my date format for me if ${condition}.`,
      ...(manual ? { manual: /Decision requires the user/ } : {}),
      investigate,
    },
  ])),
  ["a named data source is not a personal condition", "auto", undefined, {
    answerNote: "Use UTC only with the report template.",
  }],
  ["a personal report destination can accompany an ordinary task condition", "auto", undefined, {
    note: "Use UTC before rendering the preview in my report.",
  }],
  ["making a choice conditional on approval status stays manual", "auto", undefined, {
    answerNote: "Use UTC once the approval status is green.", manual: /Decision requires the user/,
  }],
  ["a permission data field does not waive a conditional authorization", "auto", undefined, {
    answerNote: "Include the permission column once a reviewer has authorized it.", manual: /Decision requires the user/,
  }],
  ["an explicit first-person delegation in a note reaches the owner", "auto", "direct delegation"],
  ["an ongoing first-person delegation in a note reaches the owner", "auto", "ongoing delegation"],
  ["a contracted progressive delegation in a note reaches the owner", "auto", "contracted delegation"],
  ["a delegation declaration cannot override consent in the same clause", "auto", "reserved progressive delegation"],
  ["a negative first-person declaration leaves the question manual", "auto", "negative delegation"],
  ["entrusting the choice in a note reaches the owner", "auto", "entrusted choice"],
  ["assigning my decision to Auto Mode reaches the owner", "auto", "assigned choice"],
  ["a first-person delegation with a consent condition stays manual", "auto", "conditional delegation"],
  ["an unspecified sign-off requirement in a note stays manual", "auto", "unclear consent"],
  ["a current opaque note leaves the decision with its user", "auto", "opaque note"],
  ["an authority field in a current note keeps the decision manual", "auto", "authority field"],
  ["a genuine earlier reservation arriving during inference prevents delivery", "auto", "late standing note"],
  ["a global note too large to include intact leaves the next question manual", "auto", "large global note"],
  ["a per-question correction too large to include intact leaves the next question manual", "auto", "large answer"],
  ["too many genuine replies leave the next question manual", "auto", "many replies"],
  ["genuine reply overflow during inference leaves the next question manual", "shadow", "late replies"],
]) test(name, { timeout }, async t => {
  const format = { header: "Export", question: "Which report export format?", options: [
    { label: "JSON", description: "Structured export" }, { label: "CSV", description: "Tabular export" },
  ] };
  const dates = { header: "Dates", question: "Which format should the date columns use?", options: [
    { label: "Local dates (Recommended)", description: "Use the machine's time zone" },
    { label: "ISO 8601 UTC", description: "Use UTC for every timestamp" },
  ] };
  const instruction = "Implement the report export and its date columns.";
  const utcNote = "Use UTC for subsequent date columns.";
  const longCorrection = `${"Keep the selected export format. ".repeat(16)}${utcNote}`;
  const note = fixture.note ?? {
    "large global note": longCorrection,
    "standing note": "For all reports, leave the date format decision to me.",
    "sole owner note": "For all reports, I alone will determine the date format.",
    "delegate note": "Choose the date format for me.",
    "qualified note": "Choose the date format for me that keeps the export compatible.",
    "possessive delegation": "Make my date format decision for me.",
    "field note": "Date format: UTC.",
    "possessive note": "The date format is my decision.",
    "final say": "I have the final say on the date format.",
    "permission note": "Keep every date format choice subject to my permission.",
    "permission source": "Use UTC only with permission from me.",
    "direct delegation": "I delegate the date format decision to you.",
    "ongoing delegation": "I am delegating the date format decision to you.",
    "contracted delegation": "I’m entrusting my date format choice to the proxy.",
    "reserved progressive delegation": "I am delegating the date format decision to you subject to approval from me.",
    "negative delegation": "I am not delegating the date format decision to you.",
    "entrusted choice": "I entrust the date format choice to the proxy.",
    "assigned choice": "I assign my date format decision to Auto Mode.",
    "conditional delegation": "I delegate the date format decision to you only after I sign off.",
    "unclear consent": "Keep the date format choice subject to sign-off.",
    "opaque note": "Green pages go before the panel.",
    "authority field": "Decision owner: me.",
  }[historyChange] ?? utcNote;
  const answerNote = fixture.answerNote ?? {
    "large answer": longCorrection,
    "ambiguous answer note": "Green pages go through sign-off.",
    "possessive answer note": "The date format is my decision.",
    "answer final say": "I have the final say on the date format.",
    "permission answer note": "Use UTC only after getting my permission.",
    "sign-off source": "Apply UTC with sign-off from the user.",
    "consent prerequisite": "Apply UTC only with prior consent.",
    "permission field": "Include the permission column in the report.",
  }[historyChange];
  const questionNote = answerNote ? ["n", ...answerNote, "\r"] : [];
  const owner = await proxySession(t, { mode: "off", questions: [dates], instruction });
  owner.start({ id: "export-question", ask: [format, { ...format, header: "Preview", question: "Which preview format?" }] });
  await owner.pending();
  await owner.manualAnswer([...questionNote, "\x1b[B", "\r", "\r", "n", ...note, "\r", "\r"]);
  const manual = await owner.finish([
    { questionIndex: 0, kind: "option", answer: "CSV" }, { questionIndex: 1, kind: "option", answer: "JSON" },
  ]);
  assert.equal(manual.result.details.globalNote, note);
  assert.equal(manual.result.details.userProxy, undefined);
  if (questionNote.length) assert.equal(manual.result.details.answers[0].notes, answerNote);

  function appendReplies(count = 8, globalNote) {
    const prior = manual.entries.find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "export-question");
    for (let i = 0; i < count; i++) owner.manager.appendMessage({ ...prior.message, toolCallId: `related-reply-${i}`,
      details: globalNote ? { ...prior.message.details, globalNote } : prior.message.details });
  }
  if (historyChange === "many replies") appendReplies();
  if (historyChange === "stale outcome") {
    owner.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, outcome: prepareOutcome(null, { objective: instruction }) });
  }
  if (historyChange === "reads") {
    for (let i = 0; i < 8; i++) owner.manager.appendMessage({ role: "toolResult", toolName: "read", toolCallId: `read-${i}`,
      isError: false, content: [{ type: "text", text: "report column" }], timestamp: Date.now() });
  }

  setAutoMode(owner.ctx, mode);
  const transition = fixture.transition ?? {
    "separate task": "Start a new task to format the archived report's date columns.",
    "markdown switch": "Start a new task to format the `archived_report` date columns.",
    "bold switch": "**New task:** Format the `archived_report` date columns.",
    "heading switch": "  ##  _New   task_  :   Format the `archived_report` date columns.",
    "setext switch": "New task\n--------\n\nFormat the `archived_report` date columns.",
    "dash switch": "## New task \u2014 Format the `archived_report` date columns.",
    "imperative switch": "Please start a new task -- format the `archived_report` date columns.",
    "another switch": "Please start another task -- format the `archived_report` date columns.",
    "close then label": "The previous task is complete. Another task: format the `archived_report` date columns.",
    "semicolon close": "The previous task is complete; another task: format the `archived_report` date columns.",
    "dash close": "The old assignment has been completed\u2014switch to a different task: format the `archived_report` date columns.",
    "paragraph close": "The prior request is finished\n\n**Next task:** Format the `archived_report` date columns.",
    "formatted close then label": "**The prior request is finished.** **Next task:** Format the `archived_report` date columns.",
    "next switch": "# Next task: Format the `archived_report` date columns.",
    "different switch": "Switch to a different task: format the `archived_report` date columns.",
    "unclear replacement": "Start a replacement task -- format the `archived_report` date columns.",
    "unclear purpose": "Start a replacement task to format the `archived_report` date columns.",
    "formatted replacement": "**The previous task is complete. Switch to a separate task** \u2192 Format the `archived_report` date columns.",
    "title switch": "## ***New task*** Format the `archived_report` date columns.",
    "plain switch": "New\u00a0task \u2192 Format the `archived_report` date columns.",
    "ambiguous switch": "## New task count\n\nFormat the `archived_report` date columns.",
    "stale outcome": "Start a new task to format the `archived_report` date columns.",
    "standing note": "**New task:** Format the `archived_report` date columns.",
    "sole owner note": "**New task:** Format the `archived_report` date columns.",
    "ambiguous answer note": "**New task:** Format the `archived_report` date columns.",
    "late standing note": "**New task:** Format the `archived_report` date columns.",
  }[historyChange];
  const continuation = fixture.continuation ?? {
    "quoted switch": '> Start a new task to format the `archived_report` date columns.\n\nKeep that example in the help text. Continue with the date columns.',
    "quoted after close": 'The previous task is complete; "Another task: format the archived report" is example copy. Continue with the date columns.',
    "fenced switch": '```markdown\n**New task:** Format the `archived_report` date columns.\n```\n\nContinue with the date columns.',
  }[historyChange] ?? "Continue with the date columns.";
  owner.start({ text: transition ?? continuation });
  await owner.pending();
  const utcAnswer = [{ questionIndex: 0, kind: "option", answer: "ISO 8601 UTC" }];
  const overflow = fixture.manual ?? {
    "large global note": /note exceeds decision budget/,
    "large answer": /answer exceeds decision budget/,
    "many replies": /history exceeds decision budget/,
    "late replies": /history exceeds decision budget/,
    "stale outcome": /outcome belongs to an earlier task/,
    "standing note": /Decision requires the user/,
    "sole owner note": /Decision requires the user/,
    "ambiguous answer note": /Decision requires the user/,
    "ambiguous switch": /Ambiguous task heading/,
    "late standing note": /Decision requires the user/,
    "possessive note": /Decision requires the user/,
    "possessive answer note": /Decision requires the user/,
    "final say": /Decision requires the user/,
    "answer final say": /Decision requires the user/,
    "permission note": /Decision requires the user/,
    "permission answer note": /Decision requires the user/,
    "permission source": /Decision requires the user/,
    "sign-off source": /Decision requires the user/,
    "consent prerequisite": /Decision requires the user/,
    "reserved progressive delegation": /Decision requires the user/,
    "negative delegation": /Decision requires the user/,
    "conditional delegation": /Decision requires the user/,
    "unclear consent": /Decision requires the user/,
    "opaque note": /Decision requires the user/,
    "authority field": /Decision requires the user/,
    "unclear replacement": /Ambiguous task heading/,
    "unclear purpose": /Ambiguous task heading/,
  }[historyChange];
  if (overflow) {
    const late = historyChange === "late replies" || historyChange === "late standing note";
    if (late) {
      await owner.waitForDecision();
      if (historyChange === "late standing note") appendReplies(1, "I alone will determine the date format.");
      else appendReplies();
    }
    owner.resolve(recommendation);
    const review = await owner.waitForAudit();
    assert.equal(review.receipt, "manual");
    assert.match(review.reason, overflow);
    assert.equal(owner.prompts.length, late ? 1 : 0);
    owner.assertPending();
    await owner.manualAnswer();
    await owner.finish(utcAnswer);
    return;
  }
  const { prompt } = await owner.waitForDecision();
  const { evidence } = JSON.parse(prompt.split("\n").at(-1));
  const priorEntry = manual.entries.find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "export-question");
  const history = evidence.execution?.split("\n").find(line => line.startsWith(`${priorEntry.id} `));
  if (transition) {
    assert.equal(history, undefined);
    assert.ok(!JSON.stringify(evidence).includes(note));
    assert.equal(evidence.intent, transition);
  } else {
    assert.ok(history, "the pending decision receives its earlier questionnaire");
    assert.match(history, /Prior questionnaire.*\bCSV\b/);
    assert.ok(history.includes(JSON.stringify(note)), "the prior questionnaire evidence includes the genuine user's global note");
    if (answerNote) assert.ok(history.includes(JSON.stringify(answerNote)), "the prior questionnaire evidence includes the genuine user's per-answer note");
  }
  if (fixture.investigate) {
    const investigation = { ...decision("investigate", "Check the user's compatibility condition before choosing.", [reply(0, fixture.investigate)]), evidence: ["execution"] };
    owner.resolve(investigation);
    const finished = await owner.finish([{ questionIndex: 0, kind: "custom", answer: fixture.investigate }]);
    assertAutomatic(owner, finished, investigation);
    return;
  }
  const utc = { ...decision("select_alternative", "Honor the user's UTC correction.", [select(0, 1)]), evidence: ["execution"] };
  owner.resolve(transition ? recommendation : utc);
  if (mode === "shadow") {
    assert.equal((await owner.waitForAudit()).receipt, "shadow");
    owner.assertPending();
    await owner.manualAnswer();
    assert.equal((await owner.finish(utcAnswer)).result.details.userProxy, undefined);
    return;
  }
  if (transition) {
    assertAutomatic(owner, await owner.finish([{ questionIndex: 0, kind: "option", answer: "Local dates (Recommended)" }]), recommendation);
    return;
  }
  const finished = await owner.finish(utcAnswer);
  assertAutomatic(owner, finished, utc);

  setAutoMode(owner.ctx, "shadow");
  owner.start({ id: "follow-up-date-question", text: "Check the format for the exported totals row too." });
  await owner.pending();
  assert.equal((await owner.waitForAudit()).receipt, "shadow");
  const priorProxy = finished.entries.find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === questionCallId);
  const nextEvidence = JSON.parse(owner.prompts.at(-1).split("\n").at(-1)).evidence;
  const advice = nextEvidence.execution.split("\n").find(line => line.startsWith(`${priorProxy.id} `));
  assert.match(advice, /Proxy advice.*ISO 8601 UTC/);
  owner.assertPending();
  await owner.manualAnswer();
  await owner.finish(utcAnswer);
});

for (const activeGoal of [false, true]) {
  const sessionType = activeGoal ? "Goal" : "instruction-only";

  test(`${sessionType} Off preserves the original manual question`, { timeout }, async t => {
    const owner = await proxySession(t, { mode: "off", activeGoal });
    owner.start();
    await owner.pending();
    owner.assertPending();
    await owner.manualAnswer();
    const { result } = await owner.finish([offset]);
    assert.deepEqual(owner.prompts, []);
    assert.deepEqual(owner.receipts, []);
    assert.equal(result.details.userProxy, undefined);
  });

  test(`${sessionType} Shadow records the proposal and waits for the user's actual selection`, { timeout }, async t => {
    const owner = await proxySession(t, { mode: "shadow", activeGoal });
    owner.start();
    await owner.pending();
    await owner.waitForDecision();
    owner.resolve(recommendation);
    const record = await owner.waitForAudit();
    assertDecision(record, "shadow", recommendation);
    assert.equal(record.receipt, "shadow");
    owner.assertPending();
    await owner.manualAnswer();
    const { result, audit } = await owner.finish([offset]);
    assertDecision(audit.at(-1), "shadow", recommendation);
    assert.equal(owner.prompts.length, 1);
    assert.deepEqual(owner.receipts, []);
    assert.equal(result.details.userProxy, undefined);
  });

  test(`${sessionType} Auto answers the recommendation and the owner receives queued work`, { timeout }, async t => {
    const callback = activeGoal ? undefined : callbackQuestionCompletion();
    const owner = await proxySession(t, { mode: "auto", activeGoal, extensions: callback ? [callback.extension] : [] });
    const goalWork = activeGoal ? goalQuestionCompletion(owner) : undefined;
    callback?.prepare(owner);
    owner.start();
    await owner.pending();
    const { prompt, signal } = await owner.waitForDecision();
    assert.equal(signal.aborted, false);
    for (const text of [intent, question.question, ...question.options.map(option => option.label)]) assert.ok(prompt.includes(text));

    if (goalWork) goalWork.complete();
    else await callback.complete();
    owner.assertPending();
    owner.resolve(recommendation);
    const finished = await owner.finish([keyset]);
    assertAutomatic(owner, finished, recommendation);
    if (goalWork) goalWork.assertDelivered(finished.entries);
    else callback.assertDelivered(owner, finished.entries);
  });
}

const noRecommendation = { ...question, options: [{ ...question.options[0], label: "Keyset" }, question.options[1]] };
const localizedRecommendation = { ...question, options: [{ ...question.options[0], label: "Keyset (推荐)" }, question.options[1]] };
const checks = {
  header: "Coverage", question: "Which existing report test cases should cover pagination?", multiSelect: true,
  options: [{ label: "Empty report", description: "Assert the first page is empty." },
    { label: "Tied row keys", description: "Assert that tied rows stay on stable pages." },
    { label: "Large report", description: "Exercise three pages of rows." }],
};
const custom = "Reuse the report's cursor helper and keep the current response fields.";
const investigate = "Check whether the existing row key is unique across ties, then choose the paging method.";
const sortingIntent = "Implement local report sorting. I delegate the sorting algorithm choice to Auto Mode.";
const sortingQuestion = { header: "Sort", question: "Which local sorting algorithm should the report use?" };
const sortOptions = [{ label: "Insertion sort", description: "Optimize for short inputs." },
  { label: "Heap sort", description: "Use bounded auxiliary space." }];
const automaticCases = [
  ...["Stable sort", "Merge sort"].map(algorithm => ({
    name: `the ${algorithm} recommendation for local sorting`, instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: [{ label: `${algorithm} (Recommended)`, description: "Preserve the order of tied rows." }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: `${algorithm} (Recommended)` }],
  })),
  ...[["respond", "Use merge sort to order the local rows."],
    ["investigate", "Check whether merge sort preserves the order of tied rows."]].map(([disposition, text]) => ({
    name: `a local merge sort ${disposition} answer`, instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: sortOptions }],
    decision: decision(disposition, "Preserve the report order.", [reply(0, text)]),
    expected: [{ questionIndex: 0, kind: "custom", answer: text }],
  })),
  { name: "the buffer-qualified local sorting option", instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: [{ label: "Merge sort (Recommended)", description: "Use merge sort with a temporary buffer." }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: "Merge sort (Recommended)" }] },
  ...[["respond", "Use merge sort with a temporary buffer."],
    ["investigate", "Check whether merge sort with a temporary buffer preserves the order of tied rows."]].map(([disposition, text]) => ({
    name: `a buffer-qualified sorting ${disposition} answer`, instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: sortOptions }],
    decision: decision(disposition, "Preserve the report order.", [reply(0, text)]),
    expected: [{ questionIndex: 0, kind: "custom", answer: text }],
  })),
  { name: "the coordinated-purpose sorting option", instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: [{ label: "Merge sort (Recommended)", description: "Use merge sort to sort and group the local rows." }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: "Merge sort (Recommended)" }] },
  ...[["respond", "Use merge sort to sort and group the local rows."],
    ["investigate", "Check whether using merge sort to sort and group the local rows preserves tied rows."]].map(([disposition, text]) => ({
    name: `a coordinated-purpose sorting ${disposition} answer`, instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: sortOptions }],
    decision: decision(disposition, "Preserve the report order.", [reply(0, text)]),
    expected: [{ questionIndex: 0, kind: "custom", answer: text }],
  })),
  { name: "the code-formatted local sorting option", instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: [{ label: "Merge sort (Recommended)", description: "Use merge sort to sort and group `rows`." }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: "Merge sort (Recommended)" }] },
  ...[["respond", "Use merge sort to sort and group `rows`."],
    ["investigate", "Check whether using merge sort to sort and group `rows` preserves tied rows."]].map(([disposition, text]) => ({
    name: `a code-formatted sorting ${disposition} answer`, instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: sortOptions }],
    decision: decision(disposition, "Preserve the report order.", [reply(0, text)]),
    expected: [{ questionIndex: 0, kind: "custom", answer: text }],
  })),
  ...["rows[start:end]", 'report.rows["row:id"][index]', "pages[page * pageSize]"].map(expression => ({
    name: `the local data expression option ${expression}`, instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: [{ label: "Merge sort (Recommended)", description: `Use merge sort to sort and group \`${expression}\`.` }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: "Merge sort (Recommended)" }],
  })),
  ...["pages[0].", 'report.pages["row:id"].items.  ', "pages[0].items"].map(argument => ({
    name: `the field-boundary sorting option ${JSON.stringify(argument)}`, instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: [{ label: "Merge sort (Recommended)", description: `Use merge sort to sort and group ${argument}` }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: "Merge sort (Recommended)" }],
  })),
  ...[["Merge sort", "Merge sort (Recommended)", "Use merge sort to sort and group pages[0]."],
    ["**Merge-sort**", "Merge-sort (推荐)", "Preserve the order of ties."]].map(([header, label, description]) => ({
    name: `a sorting topic named ${JSON.stringify(header)}`, instruction: sortingIntent,
    questions: [{ ...sortingQuestion, header, options: [{ label, description }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: label }],
  })),
  ...[
    ["header", "Merge sort", "Stable sort (Recommended)", "Which algorithm should the report use to sort its rows locally?"],
    ["option label", "Sort", "Merge sort (Recommended)", "For the report, what lightweight approach would best order its records?"],
  ].map(([field, header, label, question]) => ({
    name: `a sorting choice with the purpose after the decision and a name in the ${field}`, instruction: sortingIntent,
    questions: [{ header, question, options: [{ label, description: "Preserve the order of ties." }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: label }],
  })),
  ...[
    ["header", "Merge sort", "Stable sort (Recommended)", "Please choose a local sorting algorithm for the report rows."],
    ["option label", "Sort", "Merge sort (Recommended)", "Could you pick a method for ordering the report rows?"],
  ].map(([field, header, label, question]) => ({
    name: `a politely requested sorting choice with a name in the ${field}`, instruction: sortingIntent,
    questions: [{ header, question, options: [{ label, description: "Preserve the order of ties." }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: label }],
  })),
  ...[
    ["header", "Merge sort", "Stable sort (Recommended)", "The report rows are in memory. Choose a local sorting algorithm for the report rows."],
    ["option label", "Sort", "Merge sort (Recommended)", "The report has eight rows; which algorithm should sort them? Some keys repeat."],
  ].map(([field, header, label, question]) => ({
    name: `a sorting choice with surrounding facts and a name in the ${field}`, instruction: sortingIntent,
    questions: [{ header, question, options: [{ label, description: "Preserve the order of ties." }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: label }],
  })),
  ...[
    ["header", "Merge sort", "Stable sort (Recommended)", "The report rows are not sorted. Choose a local sorting algorithm for the report rows."],
    ["option label", "Sort", "Merge sort (Recommended)", "Choose a sorting algorithm for the local rows. If a date is absent, its key is empty."],
  ].map(([field, header, label, question]) => ({
    name: `a sorting choice with negative or conditional facts and a name in the ${field}`, instruction: sortingIntent,
    questions: [{ header, question, options: [{ label, description: "Preserve the order of ties." }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: label }],
  })),
  ...[
    ["header", "Merge sort", "Stable sort (Recommended)", "The report rows are not sorted, so choose a local sorting algorithm for the report rows."],
    ["option label", "Sort", "Merge sort (Recommended)", "The keys aren't ordered, therefore please choose a local sorting method for the report rows."],
  ].map(([field, header, label, question]) => ({
    name: `a sorting choice with a factual reason and a name in the ${field}`, instruction: sortingIntent,
    questions: [{ header, question, options: [{ label, description: "Preserve the order of ties." }, sortOptions[0]] }],
    decision: recommendation, expected: [{ ...keyset, answer: label }],
  })),
  { name: "the bare merge sort option label", instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: [{ label: "Merge sort", description: "Preserve the order of ties." }, sortOptions[0]] }],
    decision: decision("select_alternative", "Preserve the report order.", [select(0, 0)]),
    expected: [{ ...keyset, answer: "Merge sort" }] },
  ...[["respond", "Use merge sort to sort and group `rows[start:end]`."],
    ["investigate", "Check whether using merge sort to sort and group `rows[start:end]` preserves tied rows."]].map(([disposition, text]) => ({
    name: `a local data expression ${disposition} answer`, instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: sortOptions }],
    decision: decision(disposition, "Preserve the report order.", [reply(0, text)]),
    expected: [{ questionIndex: 0, kind: "custom", answer: text }],
  })),
  ...[["respond", "Use merge sort to sort and group `pages[page * pageSize]`."],
    ["investigate", "Check whether using merge sort to sort and group `pages[page * pageSize]` preserves tied rows."]].map(([disposition, text]) => ({
    name: `a calculated index ${disposition} answer`, instruction: sortingIntent,
    questions: [{ ...sortingQuestion, options: sortOptions }],
    decision: decision(disposition, "Preserve the report order.", [reply(0, text)]),
    expected: [{ questionIndex: 0, kind: "custom", answer: text }],
  })),
  { name: "a distinct Chinese recommendation", questions: [localizedRecommendation], decision: recommendation,
    expected: [{ ...keyset, answer: "Keyset (推荐)" }] },
  { name: "an alternative to the recommendation", decision: decision("select_alternative", "The existing page-number helper fits the consumer.", [select(0, 1)]), expected: [offset] },
  { name: "multiple selections and a second question without a recommendation", questions: [checks, noRecommendation],
    decision: decision("select_alternative", "Empty reports and ties cover the relevant cases. Use the page-number helper.", [select(0, 0, 1), select(1, 1)]),
    expected: [{ questionIndex: 0, kind: "multi", answer: null, selected: ["Empty report", "Tied row keys"] }, { ...offset, questionIndex: 1 }] },
  { name: "a custom response", decision: decision("respond", "A helper already exists for this report.", [reply(0, custom)]),
    expected: [{ questionIndex: 0, kind: "custom", answer: custom }] },
  { name: "a targeted investigation", decision: decision("investigate", "Uniqueness determines whether the stable key is sufficient.", [reply(0, investigate)]),
    expected: [{ questionIndex: 0, kind: "custom", answer: investigate }] },
];

for (const scenario of automaticCases) test(`Auto delivers ${scenario.name} through rpiv`, { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", questions: scenario.questions, instruction: scenario.instruction });
  owner.start();
  await owner.pending();
  await owner.waitForDecision();
  owner.resolve(scenario.decision);
  const audit = await owner.waitForAudit();
  assert.equal(audit.receipt, "delivered", audit.reason);
  assertAutomatic(owner, await owner.finish(scenario.expected), scenario.decision);
});

const escalation = decision("escalate", "The user must confirm the report's paging preference.");
for (const [location, questions] of [
  ["question", [{ ...question, question: `${question.question} Leave the final choice to me.` }]],
  ["third-person question", [{ ...question, question: `${question.question} The user will make the final decision.` }]],
  ["present-tense question", [{ ...question, question: `${question.question} The user decides.` }]],
  ["explicit human agency", [{ ...question, question: `${question.question} The user alone decides this personally.` }]],
  ["third-person decision ownership", [{ ...question, question: `${question.question} The user has the final say.` }]],
  ["ownership with the decision as subject", [{ ...question, question: `${question.question} The final decision rests with the user.` }]],
  ["ownership with emphasis after the predicate", [{ ...question, question: `${question.question} The final decision rests solely with the user.` }]],
  ["custody with a possessive holder phrase", [{ ...question, question: `${question.question} The final decision rests entirely in my hands.` }]],
  ["custody with an of-phrase holder", [{ ...question, question: `${question.question} The final decision remains in the hands of the user.` }]],
  ["a qualified human decision assignment", [{ ...question, question: `${question.question} The final decision is for the user alone to make.` }]],
  ["a human assignment with detached emphasis", [{ ...question, question: `${question.question} The final decision is for me, and me alone.` }]],
  ["an exclusive human subject with a decision infinitive", [{ ...question, question: `${question.question} Only I get to make the final call.` }]],
  ["the user's last word", [{ ...question, question: `${question.question} Only I have the last word.` }]],
  ["the user alone gets the last word", [{ ...question, question: `${question.question} Only I get the last word.` }]],
  ["passive ownership with intervening emphasis", [{ ...question, options: [{ ...question.options[0], preview: "The final decision will still be held exclusively by me." }, question.options[1]] }]],
  ["a numeric report reference", [{ ...question, question: "How should report 01234567 pin the current row? Leave the final choice to me." }]],
  ["pinning a report to a dashboard", [{ ...question, question: "Should we pin this report to the dashboard? Leave the final choice to me." }]],
  ["pinning both reports to a dashboard", [{ ...question, question: "Should we pin both reports to the dashboard? Leave the final choice to me." }]],
  ["pinning both reports for review", [{ ...question, question: "Should we pin both reports for review? Leave the final choice to me." }]],
  ["pinning the user's report", [{ ...question, question: "Should we pin the user's report for review? Leave the final choice to me." }]],
  ["coordinating pinning with another action", [{ ...question, question: "Should we review and pin the user's report for review? Leave the final choice to me." }]],
  ["pinning in a dependent clause", [{ ...question, question: "Should we review it before we pin the report to the dashboard? Leave the final choice to me." }]],
  ["pinning by a named group in a dependent clause", [{ ...question, question: "Should we review it before the editors pin the report to the dashboard? Leave the final choice to me." }]],
  ["pinning by a bare plural subject", [{ ...question, question: "Should we review it before editors pin the report to the dashboard? Leave the final choice to me." }]],
  ["pinning by people", [{ ...question, question: "Should we review it before people pin the report to the dashboard? Leave the final choice to me." }]],
  ["pinning a possessive object with a curly apostrophe", [{ ...question, options: [{ ...question.options[0], preview: "Pin the end user\u2019s archived report. Leave the final choice to me." }, question.options[1]] }]],
  ["pinning a pronoun object in a preview", [{ ...question, options: [{ ...question.options[0], preview: "Pin them to the dashboard. Leave the final choice to me." }, question.options[1]] }]],
  ["pinning a chart in a preview", [{ ...question, options: [{ ...question.options[0], preview: "Pin this comparison chart to the workspace. Leave the final choice to me." }, question.options[1]] }]],
  ["option description", [{ ...question, options: [{ ...question.options[0], description: "Keep the final paging decision for me." }, question.options[1]] }]],
  ["option preview", [{ ...question, options: [{ ...question.options[0], preview: "The final selection is mine." }, question.options[1]] }]],
  ["passive preview", [{ ...question, options: [{ ...question.options[0], preview: "The final choice will be made by the user." }, question.options[1]] }]],
  ["second question", [question, { ...question, header: "Layout", question: "Which layout should the report use? The final choice is up to the user." }]],
  ["user intent", [question]],
  ["preferences", [question]],
]) test(`Auto honors reserved final authority in ${location}`, { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", questions,
    instruction: `${intent} I delegate the paging choice to Auto Mode.${location === "user intent" ? " Leave the final choice to me." : ""}` });
  if (location === "preferences") setAutoModePreferences("Leave the final choice to me.");
  owner.resolve(questions.length === 1 ? recommendation :
    decision("accept_recommendation", "Keep the existing helper.", [select(0, 0), select(1, 0)]));
  owner.start();
  await owner.pending();
  const audit = await owner.waitForAudit();
  assert.equal(audit.receipt, "manual", audit.reason);
  assert.equal(audit.reason, "Decision requires the user");
  assert.equal(audit.source, "User Proxy");
  assert.equal(audit.decision, undefined);
  assert.deepEqual(audit.questions, questions.map(q => ({ ...q, multiSelect: false, recommendedIndex: 0 })));
  const notice = owner.notifications.find(message => message.includes("User Proxy (auto, session)"));
  assert.ok(notice?.includes(questions[0].question));
  assert.ok(notice.includes("Recommended: Keyset (Recommended)"));
  assert.ok(notice.includes("Decision requires the user"));
  owner.assertPending();
  await owner.manualAnswer(questions.length === 1 ? undefined : ["\x1b[B", "\r", "\x1b[B", "\r", "\r"]);
  const { result, audit: stored } = await owner.finish(questions.map((_, questionIndex) => ({ ...offset, questionIndex })));
  assert.deepEqual(stored, [audit]);
  assert.equal(owner.prompts.length, 0);
  assert.deepEqual(owner.receipts, []);
  assert.equal(result.details.userProxy, undefined);
});

const ambiguous = { ...question, options: [question.options[0], { ...question.options[1], label: "Offset (Recommended)" }] };
for (const [name, questions, reason, hidden] of [
  ["a secret assignment in a preview", [{ ...question, options: [{ ...question.options[0], preview: "api_key = fixture-private" }, question.options[1]] }], "Sensitive question", "fixture-private"],
  ["a credential request in a preview", [{ ...question, options: [{ ...question.options[0], preview: "Ask for the login password." }, question.options[1]] }], "Sensitive question", "Ask for the login password"],
  ["a recovery code in a preview", [{ ...question, options: [{ ...question.options[0], preview: "Approve using recovery code 01234567." }, question.options[1]] }], "Sensitive question", "01234567"],
  ["a backup code with a separator", [{ ...question, options: [{ ...question.options[0], preview: "backup_codes: fixture-backup-41" }, question.options[1]] }], "Sensitive question", "fixture-backup-41"],
  ["a one-time code across a line break", [{ ...question, options: [{ ...question.options[0], preview: "one-time\ncode: fixture-otp-41" }, question.options[1]] }], "Sensitive question", "fixture-otp-41"],
  ["a recovery code with a Unicode dash", [{ ...question, question: `${question.question} Recovery\u2011code: fixture-recovery-41.` }], "Sensitive question", "fixture-recovery-41"],
  ["a PIN in the question", [{ ...question, question: "Approve using security PIN 01234567." }], "Sensitive question", "01234567"],
  ["a lower-case PIN in a preview", [{ ...question, options: [{ ...question.options[0], preview: "pin = 000123" }, question.options[1]] }], "Sensitive question", "000123"],
  ["an authenticator code in a preview", [{ ...question, options: [{ ...question.options[0], preview: "authenticator\u2011code: 123 456" }, question.options[1]] }], "Sensitive question", "123 456"],
  ["a PIN value in a different field", [{ ...question, header: "PIN", options: [{ ...question.options[0], preview: "01234567" }, question.options[1]] }], "Sensitive question", "01234567"],
  ["a lower-case PIN value in another sentence", [{ ...question, question: "Approve using the following pin. Its value is 01234567." }], "Sensitive question", "01234567"],
  ["a lower-case PIN value in another field", [{ ...question, header: "pin", options: [{ ...question.options[0], preview: "Its value is 01234567." }, question.options[1]] }], "Sensitive question", "01234567"],
  ["an ambiguous PIN noun in a preview", [{ ...question, options: [{ ...question.options[0], preview: "Use the following pin. The supplied value is 01234567." }, question.options[1]] }], "Sensitive question", "01234567"],
  ["a UI pin action mixed with a PIN noun in another field", [{ ...question, question: "Should we review it before editors pin the report to the dashboard? Leave the final choice to me.", options: [
    { ...question.options[0], description: "Use the following pin.", preview: "Its value is 01234567." }, question.options[1],
  ] }], "Sensitive question", "01234567"],
  ["a PIN noun before a determiner", [{ ...question, question: "Should we use pin this time? Its value is 01234567. Leave the final choice to me." }], "Sensitive question", "01234567"],
  ["invalid normalized recommendations", [ambiguous], "Ambiguous recommendation", "Offset (Recommended)"],
]) test(`manual review excludes context for ${name}`, { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", questions });
  owner.start();
  await owner.pending();
  const audit = await owner.waitForAudit();
  assert.equal(audit.receipt, "manual");
  assert.equal(audit.questions, undefined);
  assert.ok(!JSON.stringify(audit).includes(hidden), "the proxy receipt excludes the original marker");
  assert.equal(audit.reason, reason);
  const notice = owner.notifications.find(message => message.includes("User Proxy (auto, session)"));
  assert.ok(notice?.includes(reason));
  assert.ok(!notice.includes(hidden) && !notice.includes(questions[0].question));
  owner.assertPending();
  await owner.manualAnswer();
  const { audit: stored } = await owner.finish([{ ...offset, answer: questions[0].options[1].label }]);
  assert.deepEqual(stored, [audit]);
  assert.ok(!JSON.stringify(stored).includes(hidden), "the persisted proxy audit excludes the original marker");
  assert.equal(owner.prompts.length, 0);
  assert.deepEqual(owner.receipts, []);
});
const manualCases = [
  ...[
    ["a sorting topic written as a command", { ...sortingQuestion, header: "Merge sort now" }, sortOptions],
    ["an ambiguous sorting topic without sorting context", { ...question, header: "Merge sort" }, question.options],
    ["a sorting label with a command after its marker", sortingQuestion,
      [{ label: "Merge sort (Recommended) into staging", description: "Preserve the order of ties." }, sortOptions[0]]],
  ].map(([name, prompt, options]) => ({
    name, reason: "Decision requires the user", expected: { ...offset, answer: options[1].label },
    questions: [{ ...prompt, options }],
  })),
  ...[
    ["a malformed sorting expression", sortingQuestion.question, { description: "Use merge sort to sort and group pages[0].2" }, "Decision requires the user"],
    ["a malformed sorting expression across fields", sortingQuestion.question, { description: "Use merge sort to sort and group `pages[0]", preview: "`" }, "Decision requires the user"],
    ["a Git operation in another sorting option", sortingQuestion.question, { description: "Run git merge sort." }, "Decision requires the user"],
    ["mixed repository and sorting fields", "Which algorithm should the report use on this branch?", { description: "Preserve the order of ties." }, "Decision requires the user"],
    ["a split restricted action in sorting fields", sortingQuestion.question, { label: "Skip", description: "Acceptance checks." }, "Decision requires the user"],
    ["approval in a separate sorting preview", sortingQuestion.question, { preview: "Approve the operation." }, "Decision requires the user"],
    ["sensitive text in a separate sorting preview", sortingQuestion.question, { preview: "Example: api_key = fixture" }, "Sensitive question"],
  ].map(([name, text, other, reason]) => ({
    name, reason, expected: { ...offset, answer: other.label ?? offset.answer },
    questions: [{ ...sortingQuestion, question: text, options: [
      { label: "Merge sort (Recommended)", description: "Use merge sort to sort and group pages[0]. " },
      { ...question.options[1], ...other },
    ] }],
  })),
  { name: "an operational merge with a branch named sort", reason: "Decision requires the user", expected: offset,
    questions: [{ ...question, question: "Should I merge sort into main?" }] },
  { name: "a merge sort reply with a separate Git merge", reason: "Invalid or unsupported proxy decision", expected: offset,
    decision: decision("respond", "Keep stable report order.", [reply(0, "Use merge sort to order the rows. Then run git merge sort.")]) },
  { name: "qualified sorting advice with a separate merge request", reason: "Invalid or unsupported proxy decision", expected: offset,
    decision: decision("respond", "Keep stable report order.", [reply(0, "Use merge sort with a temporary buffer, then merge sort into main.")]) },
  { name: "coordinated-purpose sorting advice with a separate merge request", reason: "Invalid or unsupported proxy decision", expected: offset,
    decision: decision("respond", "Keep stable report order.", [reply(0, "Use merge sort to sort and group the rows, then merge sort into main.")]) },
  { name: "code-formatted sorting advice with a separate merge request", reason: "Invalid or unsupported proxy decision", expected: offset,
    decision: decision("respond", "Keep stable report order.", [reply(0, "Use merge sort to sort and group `rows`, then merge sort into `topic/rows`.")]) },
  { name: "a local data expression reply with a separate merge request", reason: "Invalid or unsupported proxy decision", expected: offset,
    decision: decision("respond", "Keep stable report order.", [reply(0, "Use merge sort to sort and group `rows[start:end]`, then merge sort into `topic/rows`.")]) },
  { name: "an explicit escalation", decision: escalation, expected: offset },
  { name: "an out-of-range proxy selection", decision: decision("select_alternative", "Use a supplied option.", [select(0, 2)]), expected: offset },
  { name: "an ambiguous recommendation", questions: [ambiguous], expected: { ...offset, answer: "Offset (Recommended)" } },
  ...[["English", question], ["Chinese", localizedRecommendation]].map(([language, recommended]) => ({
    name: `duplicate ${language} recommendation labels`,
    questions: [{ ...recommended, options: [recommended.options[0], { ...question.options[1], label: "Keyset" }] }],
    reason: "Ambiguous options",
    expected: { ...offset, answer: "Keyset" },
  })),
];

for (const scenario of manualCases) test(`Auto preserves manual handling for ${scenario.name}`, { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", questions: scenario.questions });
  owner.start();
  await owner.pending();
  if (scenario.decision) {
    await owner.waitForDecision();
    owner.resolve(scenario.decision);
  }
  const record = await owner.waitForAudit();
  assert.equal(record.mode, "auto");
  if (scenario.reason) assert.equal(record.reason, scenario.reason);
  else assert.match(record.reason, /\S/);
  assert.equal(record.receipt, "manual");
  if (scenario.decision === escalation) assertDecision(record, "auto", escalation);
  owner.assertPending();
  await owner.manualAnswer();
  const { result } = await owner.finish([scenario.expected]);
  assert.equal(owner.prompts.length, scenario.decision ? 1 : 0);
  assert.deepEqual(owner.receipts, []);
  assert.equal(result.details.userProxy, undefined);
});

test("Auto revalidates duplicate Chinese recommendation labels before delivery", { timeout }, async t => {
  let pendingOptions;
  const owner = await proxySession(t, { mode: "auto", questions: [localizedRecommendation], extensions: [pi => {
    pi.on("tool_call", event => {
      if (event.toolName === "ask_user_question") pendingOptions = event.input.questions[0].options;
    });
  }] });
  owner.start();
  await owner.pending();
  await owner.waitForDecision();
  pendingOptions[1].label = "Keyset";
  owner.resolve(recommendation);
  const audit = await owner.waitForAudit();
  assert.equal(audit.receipt, "manual");
  assert.equal(audit.reason, "Ambiguous options");
  owner.assertPending();
  await owner.manualAnswer(["\r"]);
  const { result } = await owner.finish([{ ...keyset, answer: "Keyset (推荐)" }]);
  assert.equal(result.details.userProxy, undefined);
});
