import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { SessionManager, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import goalExtension from "pi-better-goal/src/index.ts";
import { createGoalSnapshot, currentGoalSnapshot, goalSetEntry, goalWithStatus } from "pi-better-goal/src/goal-state.ts";
import { EXTENSION_NAME as goalEntryType } from "pi-better-goal/src/types.ts";
import { installMinimalOutputHook } from "../extensions/minimal-output/hook.ts";
import { harnessSettingsPath } from "../extensions/shared-harness-settings.ts";
import { goalModeSnapshot, setGoalMode } from "../extensions/user-proxy/goal-mode.ts";
import userProxy from "../extensions/user-proxy/index.ts";
import taskContext from "../extensions/task-context/index.ts";
import { OUTCOME_ENTRY, prepareOutcome } from "../extensions/task-context/outcome-state.ts";
import { readAutoMode, setAutoMode, setAutoModeForScope, setAutoModePreferences } from "../extensions/user-proxy/settings.ts";
import { callbackQuestionCompletion, goalQuestionCompletion, intent, nativeQuestionSession, question,
  questionCallId } from "./fixtures/user-proxy-native.mjs";

const timeout = 10000;
const keyset = { questionIndex: 0, kind: "option", answer: "Keyset (Recommended)" };
const offset = { questionIndex: 0, kind: "option", answer: "Offset" };
const select = (questionIndex, ...optionIndexes) => ({ questionIndex, optionIndexes });
const reply = (questionIndex, text) => ({ questionIndex, text });
const decision = (disposition, rationale, answers) => ({ disposition, rationale, evidence: ["intent"], ...(answers && { answers }) });
const recommendation = decision("accept_recommendation", "The existing stable row key preserves the report shape.", [select(0, 0)]);

async function proxySession(t, { mode, activeGoal = false, questions, instruction, prior, extensions = [], observeTranscript, timeoutMs = 8000, revision = () => "fixture-role-v1" }) {
  const started = Promise.withResolvers();
  const output = Promise.withResolvers();
  const prompts = [];
  const owner = await nativeQuestionSession(t, { questions, instruction, prior, activeGoal, observeTranscript, extensions: [...extensions,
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

function goalPanel(t) {
  let panel;
  return {
    extension(pi) {
      pi.on("session_start", (_event, ctx) => {
        t.mock.method(ctx.ui, "setWidget", (key, factory) => {
          if (key === "background-work-list") panel = factory?.({ requestRender() {} }, ctx.ui.theme);
        });
      });
      taskContext(pi);
    },
    async restore(owner) {
      const oldLeafId = owner.manager.getLeafId();
      const newLeafId = owner.manager.appendCustomEntry(goalEntryType, goalSetEntry(createGoalSnapshot(intent, null), "command"));
      await owner.session.extensionRunner.emit({ type: "session_tree", oldLeafId, newLeafId });
    },
    text() { return stripVTControlCharacters(panel.render(100).join("\n")); },
  };
}

function otherSession(owner) {
  const ctx = { cwd: owner.ctx.cwd, sessionManager: SessionManager.inMemory(owner.ctx.cwd) };
  assert.notEqual(ctx.sessionManager.getSessionId(), owner.ctx.sessionManager.getSessionId());
  return ctx;
}

function assertRedrawsUseCachedMode(t, panel) {
  const settingsPath = harnessSettingsPath();
  const stat = t.mock.method(fs, "statSync");
  const read = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 60; i++) assert.match(panel.text(), /Ask me/);
    for (const { mock } of [stat, read]) {
      assert.equal(mock.calls.filter(({ arguments: [path] }) => path === settingsPath).length, 0);
    }
  } finally {
    stat.mock.restore();
    read.mock.restore();
    syncBuiltinESMExports();
  }
}

for (const scope of ["workspace", "all"]) {
  test(`an opt-in at ${scope} scope discovered at question admission refreshes the Goal without answering that question`, { timeout }, async t => {
    const panel = goalPanel(t);
    let changeDefault;
    const owner = await proxySession(t, { mode: "off", extensions: [panel.extension, goalExtension, pi => {
      pi.on("tool_call", event => {
        if (event.toolCallId === "first-inherited-question") changeDefault();
      });
    }] });
    await panel.restore(owner);
    const peer = otherSession(owner);
    changeDefault = () => {
      setAutoModeForScope(peer, scope, "auto");
      if (scope === "workspace") assertRedrawsUseCachedMode(t, panel);
    };
    assert.match(panel.text(), /Ask me/);

    owner.start({ id: "first-inherited-question" });
    await owner.pending();
    assert.match(panel.text(), /Autopilot/);
    assert.deepEqual(owner.prompts, []);
    owner.assertPending();
    await owner.manualAnswer();
    const manual = await owner.finish([offset]);
    assert.equal(manual.result.details.userProxy, undefined);
    assert.deepEqual(owner.receipts, []);

    owner.start();
    await owner.pending();
    await owner.waitForDecision();
    owner.resolve(recommendation);
    const automatic = await owner.finish([keyset]);
    assertAutomatic(owner, automatic, recommendation);
    assert.equal(automatic.result.details.userProxy.scope, scope);
  });
}

test("a different Pi process revoking inherited Autopilot refreshes the Goal and invalidates an unsent answer", { timeout }, async t => {
  const panel = goalPanel(t);
  const owner = await proxySession(t, { mode: "off", extensions: [panel.extension, goalExtension] });
  await panel.restore(owner);
  const peer = otherSession(owner);
  setAutoModeForScope(peer, "workspace", "auto");
  owner.start();
  await owner.pending();
  await owner.waitForDecision();
  assert.match(panel.text(), /Autopilot/);

  const settingsUrl = new URL("../extensions/user-proxy/settings.ts", import.meta.url).href;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { SessionManager } from "@earendil-works/pi-coding-agent";
    import { setAutoModeForScope } from ${JSON.stringify(settingsUrl)};
    const [cwd] = process.argv.slice(1);
    setAutoModeForScope({ cwd, sessionManager: SessionManager.inMemory(cwd) }, "workspace", "off");
  `, owner.ctx.cwd], { timeout: 4000 });
  owner.resolve(recommendation);
  assert.equal((await owner.waitForAudit()).receipt, "manual");
  assert.match(panel.text(), /Ask me/);
  owner.assertPending();
  await owner.manualAnswer();
  assert.equal((await owner.finish([offset])).result.details.userProxy, undefined);
  assert.deepEqual(owner.receipts, []);
});

test("a shared default change leaves an explicit Goal opt-in in effect for an unsent answer", { timeout }, async t => {
  const panel = goalPanel(t);
  const owner = await proxySession(t, { mode: "off", extensions: [panel.extension, goalExtension] });
  await panel.restore(owner);
  const peer = otherSession(owner);
  setAutoModeForScope(peer, "all", "auto");
  const { goalId } = currentGoalSnapshot(owner.ctx);
  setGoalMode(owner.pi, owner.ctx, goalId, "auto");
  owner.start();
  await owner.pending();
  await owner.waitForDecision();

  setAutoModeForScope(peer, "all", "off");
  owner.resolve(recommendation);
  const finished = await owner.finish([keyset]);
  assertAutomatic(owner, finished, recommendation);
  assert.equal(finished.result.details.userProxy.scope, "goal");
  assert.match(panel.text(), /Autopilot/);
});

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
  ["intermediate correction", [intent, reservation], "Keep the same format."],
]) test(`an explicit user reservation stays manual after a ${name}`, { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", prior, instruction });
  owner.resolve(recommendation);
  owner.start();
  await owner.pending();
  const audit = await owner.waitForAudit();
  assert.equal(audit.receipt, "manual");
  assert.equal(audit.reason, "Decision requires the user");
  assert.deepEqual(owner.prompts, []);
  owner.assertPending();
  await owner.manualAnswer();
  const { result } = await owner.finish([offset]);
  assert.equal(result.details.userProxy, undefined);
  assert.deepEqual(owner.receipts, []);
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

for (const [scenario, reserved] of [
  ["a delayed newTask record cannot discard the initiating reservation", true],
  ["a completed task's reservation does not block the next delegated decision", false],
]) test(scenario, { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", instruction: "Continue with the local report." });
  const say = owner.appendUserInstruction;
  say("Fix the help text. For that task only, ask me before changing the title.");
  owner.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, outcome: prepareOutcome(null, { objective: "Fix help text", status: "complete" }) });
  say(`${intent} ${reserved ? reservation : "I delegate the pagination strategy to Autopilot."}`);
  say("Also keep the existing response shape.");
  owner.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, newTask: true, outcome: prepareOutcome(null, { objective: intent }, true) });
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
    assert.equal(review.reason, "Decision requires the user");
    assert.deepEqual(owner.prompts, []);
    owner.assertPending();
    await owner.manualAnswer();
    assert.equal((await owner.finish([offset])).result.details.userProxy, undefined);
    assert.deepEqual(owner.receipts, []);
  } else assertAutomatic(owner, await owner.finish([keyset]), recommendation);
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

test("an unconfirmed outcome replacement leaves the original owner in control", { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto" });
  owner.appendUserInstruction("Implement pagination in the existing report.");
  owner.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, outcome: prepareOutcome(null, { objective: "Implement pagination" }) });
  owner.manager.appendCustomEntry(OUTCOME_ENTRY, { version: 1, newTask: true, outcome: prepareOutcome(null, { objective: "Replace the request" }) });
  owner.start();
  await owner.pending();
  assert.equal((await owner.waitForAudit()).reason, "Unconfirmed task boundary");
  assert.deepEqual(owner.prompts, []);
  owner.assertPending();
  await owner.manualAnswer();
  assert.equal((await owner.finish([offset])).result.details.userProxy, undefined);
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

test("a structured approval field cannot enter the native decision protocol", { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", extensions: [pi => {
    pi.on("tool_call", event => {
      if (event.toolName === "ask_user_question") event.input.requiresApproval = true;
    });
  }] });
  owner.start();
  await owner.pending();
  assert.equal((await owner.waitForAudit()).reason, "Unsupported question input");
  owner.assertPending();
  await owner.manualAnswer();
  assert.equal((await owner.finish([offset])).result.details.userProxy, undefined);
  assert.deepEqual(owner.prompts, []);
  assert.deepEqual(owner.receipts, []);
});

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
  assert.equal(finished.delivered.details.globalNote, undefined);
  assert.match(finished.delivered.content[0].text, /No human consent or permission granted/);
  assert.deepEqual(owner.reviewEvents, [{ sessionId: owner.manager.getSessionId() }]);
}

for (const [name, reason] of [
  ["a genuine reply supplies context for the next ordinary decision", undefined],
  ["a genuine questionnaire note retains a human reservation", "Decision requires the user"],
  ["a prior credential reply stays private", "Sensitive context"],
  ["an orphaned questionnaire result cannot supply intent", "Unclear questionnaire provenance"],
]) test(name, { timeout }, async t => {
  const privateReply = name.includes("credential");
  const note = reason === "Decision requires the user" ? "Ask me before choosing pagination." :
    privateReply ? "01234567" : "Keep the existing page-number helper because the client uses numeric pages.";
  const owner = await proxySession(t, { mode: "off" });
  owner.start({ id: "previous-question", ask: [privateReply ? { ...question, question: "Which MFA code should I enter?" } : question,
    { ...question, header: "Preview", question: "How should the preview page through rows?" }] });
  await owner.pending();
  await owner.manualAnswer(["\x1b[B", "\r", "\r", "n", ...note, "\r", "\r"]);
  const manual = await owner.finish([offset, { ...keyset, questionIndex: 1 }]);
  assert.equal(manual.result.details.globalNote, note);
  if (name.includes("orphaned")) {
    const entry = manual.entries.find(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "previous-question");
    owner.manager.appendMessage({ ...entry.message, toolCallId: "orphan" });
  }
  setAutoMode(owner.ctx, "auto");
  owner.start({ text: "Keep the local report's public API compatible." });
  await owner.pending();
  if (reason) {
    const audit = await owner.waitForAudit();
    assert.equal(audit.receipt, "manual");
    assert.equal(audit.reason, reason);
    if (privateReply) assert.ok(!JSON.stringify(audit).includes(note) && !owner.notifications.some(text => text.includes(note)));
    owner.assertPending();
    await owner.manualAnswer();
    assert.equal((await owner.finish([offset])).result.details.userProxy, undefined);
    assert.deepEqual(owner.prompts, []);
    assert.deepEqual(owner.receipts, []);
    return;
  }
  const { prompt } = await owner.waitForDecision();
  const { evidence } = JSON.parse(prompt.split("\n").at(-1));
  assert.ok(evidence.execution.includes(note));
  const alternative = { ...decision("select_alternative", "Keep the numeric page contract.", [select(0, 1)]), evidence: ["execution"] };
  owner.resolve(alternative);
  assertAutomatic(owner, await owner.finish([offset]), alternative);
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

test("Goal Ask me keeps the native question open despite a session Autopilot opt-in", { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", activeGoal: true });
  const { goalId } = currentGoalSnapshot(owner.ctx);
  setGoalMode(owner.pi, owner.ctx, goalId, "off");
  owner.start();
  await owner.pending();
  owner.assertPending();
  await owner.manualAnswer();
  const { result, entries } = await owner.finish([offset]);
  assert.equal(result.details.userProxy, undefined);
  assert.deepEqual(owner.prompts, []);
  assert.deepEqual(goalModeSnapshot(entries, goalId), { mode: "off", decisions: [] });
  assert.equal(readAutoMode(owner.ctx).mode, "auto");
});

test("Goal Autopilot answers with the default Off and exposes delivered history after reload", { timeout }, async t => {
  const owner = await proxySession(t, { mode: "off", activeGoal: true });
  const { goalId } = currentGoalSnapshot(owner.ctx);
  setGoalMode(owner.pi, owner.ctx, goalId, "auto");
  owner.appendUserInstruction(intent);
  owner.manager.setSessionFile(owner.manager.getSessionFile());
  const snapshots = [];
  owner.pi.events.on("harness-user-proxy:recorded", () => snapshots.push(goalModeSnapshot(owner.manager.getBranch(), goalId)));
  owner.start();
  await owner.pending();
  await owner.waitForDecision();
  owner.resolve(recommendation);
  const finished = await owner.finish([keyset]);
  assertAutomatic(owner, finished, recommendation);
  assert.equal(finished.result.details.userProxy.goalId, goalId);
  assert.equal(finished.audit[0].goalId, goalId);
  assert.equal(finished.audit[0].scope, "goal");
  const expected = { mode: "auto", decisions: [`Question: ${question.question} · Choice: ${keyset.answer} · Reason: ${recommendation.rationale}`] };
  assert.deepEqual(snapshots, [expected]);
  assert.deepEqual(goalModeSnapshot(finished.entries, goalId), expected);
  assert.equal(readAutoMode(owner.ctx).mode, "off");
});

for (const scenario of ["toggle twice", "change persisted mode", "pause while deciding", "approval required"]) {
  test(`Goal Autopilot leaves the native question manual when users ${scenario === "approval required" ? "must approve" : scenario}`, { timeout }, async t => {
    const approval = scenario === "approval required";
    const owner = await proxySession(t, { mode: "off", activeGoal: true,
      ...(approval && { questions: [{ ...question, question: "Approve the operation?" }] }) });
    const goal = currentGoalSnapshot(owner.ctx);
    const { goalId } = goal;
    setGoalMode(owner.pi, owner.ctx, goalId, "off");
    const askMe = owner.manager.getLeafEntry();
    setGoalMode(owner.pi, owner.ctx, goalId, "auto");
    owner.start();
    await owner.pending();
    if (approval) {
      assert.deepEqual(owner.prompts, []);
    } else {
      const { signal } = await owner.waitForDecision();
      if (scenario === "toggle twice") {
        setGoalMode(owner.pi, owner.ctx, goalId, "off");
        setGoalMode(owner.pi, owner.ctx, goalId, "auto");
        assert.equal(signal.aborted, true);
      } else if (scenario === "change persisted mode") {
        // A branch update with no local event still invalidates delivery.
        owner.manager.appendCustomEntry(askMe.customType, askMe.data);
      } else {
        owner.manager.appendCustomEntry(goalEntryType, goalSetEntry(goalWithStatus(goal, "paused"), "command"));
      }
      owner.resolve(recommendation);
    }
    const audit = await owner.waitForAudit();
    assert.equal(audit.receipt, "manual");
    assert.equal(audit.goalId, goalId);
    if (approval) assert.equal(audit.reason, "Decision requires the user");
    owner.assertPending();
    if (scenario === "pause while deciding") {
      owner.manager.appendCustomEntry(goalEntryType, goalSetEntry(goal, "command"));
    }
    await owner.manualAnswer();
    const { entries, result } = await owner.finish([offset]);
    assert.equal(result.details.userProxy, undefined);
    assert.deepEqual(goalModeSnapshot(entries, goalId).decisions, []);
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
const sortingIntent = "Implement local report sorting. I delegate the sorting algorithm choice to Autopilot.";
const sorting = { header: "Sort", question: "How should the report order tied rows?",
  options: [{ label: "Merge sort (Recommended)", description: "Keep ties stable when sorting pages[0].items on this branch." },
    { label: "Heap sort", description: "Use bounded auxiliary space." }] };
const finalCall = "Only I get to make the final call.";
for (const [source, instruction, pendingQuestion] of [
  ["the initiating instruction", `Implement local report sorting. ${finalCall}`, sorting],
  ["the native question", sortingIntent, { ...sorting, question: `${sorting.question} ${finalCall}` }],
  ["a question with a numeric reference", intent, { ...question, question: "How should report 01234567 pin the current row? Leave the final choice to me." }],
]) test(`an exclusive decision in ${source} keeps the native review and keyboard answer`, { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", instruction, questions: [pendingQuestion] });
  owner.resolve(recommendation);
  owner.start();
  await owner.pending();
  const audit = await owner.waitForAudit();
  assert.equal(audit.receipt, "manual", audit.reason);
  assert.equal(audit.reason, "Decision requires the user");
  assert.equal(audit.source, "User Proxy");
  assert.deepEqual(audit.questions, [{ ...pendingQuestion, multiSelect: false, recommendedIndex: 0 }]);
  assert.deepEqual(owner.notifications, []);
  owner.assertPending();
  await owner.manualAnswer();
  const { result, audit: stored } = await owner.finish([{ ...offset, answer: pendingQuestion.options[1].label }]);
  assert.deepEqual(stored, [audit]);
  assert.equal(result.details.userProxy, undefined);
  assert.deepEqual(owner.prompts, []);
  assert.deepEqual(owner.receipts, []);
});

const automaticCases = [
  { name: "Merge sort for stable report rows", instruction: sortingIntent, questions: [sorting],
    decision: recommendation, expected: [{ ...keyset, answer: "Merge sort (Recommended)" }] },
  { name: "an ordinary UI pinning choice", questions: [{ header: "Dashboard", question: "Should we pin it there or put it in the sidebar?",
    options: [{ label: "Dashboard (Recommended)", description: "Keep the report visible in the dashboard." },
      { label: "Sidebar", description: "Link to the report from navigation." }] }],
    instruction: "Keep dashboard changes local. Choose a reversible layout.", decision: recommendation,
    expected: [{ ...keyset, answer: "Dashboard (Recommended)" }] },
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
  ["a directly associated PIN value across a line break", [{ ...question, options: [
    { ...question.options[0], preview: "The pin is\n01234567." }, question.options[1],
  ] }], "Sensitive question", "01234567"],
  ["a PIN in an inline code preview with an explicit reservation", [{ ...question, options: [
    { ...question.options[0], preview: "The pin is `01234567`. Leave the final choice to me." }, question.options[1],
  ] }], "Sensitive question", "01234567"],
  ["a value explicitly identified as a PIN", [{ ...question, question: "01234567 is the pin." }], "Sensitive question", "01234567"],
  ["an authenticator code in a preview", [{ ...question, options: [{ ...question.options[0], preview: "authenticator\u2011code: 123 456" }, question.options[1]] }], "Sensitive question", "123 456"],
  ["a PIN value in a different field", [{ ...question, header: "PIN", options: [{ ...question.options[0], preview: "01234567" }, question.options[1]] }], "Sensitive question", "01234567"],
  ["a lower-case PIN value in another sentence", [{ ...question, question: "Approve using the following pin. Its value is 01234567." }], "Sensitive question", "01234567"],
  ["a lower-case PIN value in another field", [{ ...question, header: "pin", options: [{ ...question.options[0], preview: "Its value is 01234567." }, question.options[1]] }], "Sensitive question", "01234567"],
  ["an ambiguous PIN noun in a preview", [{ ...question, options: [{ ...question.options[0], preview: "Use the following pin. The supplied value is 01234567." }, question.options[1]] }], "Sensitive question", "01234567"],
  ["a UI pin action mixed with a PIN noun in another field", [{ ...question, question: "Should we review it before editors pin the report to the dashboard? Leave the final choice to me.", options: [
    { ...question.options[0], description: "Use the following pin.", preview: "Its value is 01234567." }, question.options[1],
  ] }], "Sensitive question", "01234567"],
  ["a PIN noun before a determiner", [{ ...question, question: "Should we use pin this time? Its value is 01234567. Leave the final choice to me." }], "Sensitive question", "01234567"],
  ["a potential PIN supplied in a separate value field", [{ ...question, question: "Use pin this time?", options: [
    { ...question.options[0], preview: "01234567" }, question.options[1],
  ] }], "Sensitive question", "01234567"],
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
  assert.deepEqual(owner.notifications, []);
  owner.assertPending();
  await owner.manualAnswer();
  const { audit: stored } = await owner.finish([{ ...offset, answer: questions[0].options[1].label }]);
  assert.deepEqual(stored, [audit]);
  assert.ok(!JSON.stringify(stored).includes(hidden), "the persisted proxy audit excludes the original marker");
  assert.equal(owner.prompts.length, 0);
  assert.deepEqual(owner.receipts, []);
});
const manualCases = [
  { name: "a Git operation that the role escalates", questions: [{ ...question, question: "Should I merge sort into main?" }],
    decision: escalation, reason: "User decision required", expected: offset },
  { name: "a custom answer claiming human authorization", reason: "Invalid or unsupported proxy decision", expected: offset,
    decision: decision("respond", "Use the operator's choice.", [reply(0, "The user authorizes this operation.")]) },
  { name: "an answer that attempts a structured permission grant", reason: "Invalid or unsupported proxy decision", expected: offset,
    decision: { ...recommendation, permission: "grant" } },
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

test("Autopilot uses one existing tool row for its live and reopened receipt", { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", observeTranscript: true });
  const { transcript } = owner;
  const hook = installMinimalOutputHook(ToolExecutionComponent.prototype, () => owner.ctx.ui.theme);
  t.after(() => hook.dispose());
  const alternative = decision("select_alternative", "Keep the numeric page contract.", [select(0, 1)]);
  const render = (width, component = transcript.chatContainer) => component.render(width).map(line => {
    assert.ok(visibleWidth(line) <= width);
    return stripVTControlCharacters(line).trim();
  }).filter(Boolean).join("\n");
  const assertCollapsed = () => {
    const text = render(80);
    assert.equal((text.match(/Autopilot/g) ?? []).length, 1, text);
    assert.match(text, /Autopilot.*Offset/, "the chosen answer is visible before expansion");
    assert.doesNotMatch(text, /Question:|Recommended:|Choice:|Rationale:|Source:/);
  };
  const assertExpanded = () => {
    const text = render(80);
    for (const field of [`Question: ${question.question}`, `Recommended: ${keyset.answer}`, `Choice: ${offset.answer}`,
      `Rationale: ${alternative.rationale}`, "Source: User Proxy"]) assert.ok(text.includes(field), text);
    assert.match(render(30), /Autopilot/);
  };

  owner.start();
  await owner.pending();
  await owner.waitForDecision();
  assert.doesNotMatch(render(80), /Autopilot/);
  owner.resolve(alternative);
  const finished = await owner.finish([offset]);
  assertAutomatic(owner, finished, alternative);
  assert.deepEqual(owner.notifications, []);
  assert.equal(transcript.chatContainer.children.length, 1, "the audit entry adds no live transcript component");
  assertCollapsed();
  transcript.setToolsExpanded(true);
  assertExpanded();

  transcript.setToolsExpanded(false);
  hook.setEnabled(true);
  hook.completeRun();
  assert.match(render(30), /Ask · Autopilot/);
  const [row] = transcript.chatContainer.children;
  const compact = render(80, row);
  assert.match(compact, /Ask · Autopilot.*Offset/);
  assert.equal(compact.split("\n").length, 1, compact);
  assert.equal(row.handleMouse({ type: "click", button: "left", x: 5, y: 0, screenX: 5, screenY: 0, width: 80 }).handled, true);
  assertExpanded();

  transcript.chatContainer.clear();
  hook.restoreCompletedCalls([questionCallId]);
  transcript.renderSessionEntries(finished.entries);
  assertCollapsed();
  transcript.setToolsExpanded(true);
  assertExpanded();
  t.diagnostic(`Compact live: ${compact}\nExpanded reopened:\n${render(80).split("\n")
    .filter(line => /^(Ask |Autopilot$|Question:|Recommended:|Choice:|Rationale:|Source:)/.test(line)).join("\n")}`);
});

test("A manual fallback lets the native provider render the keyboard answer without an audit row", { timeout }, async t => {
  const owner = await proxySession(t, { mode: "auto", observeTranscript: true });
  owner.start();
  await owner.pending();
  await owner.waitForDecision();
  owner.resolve(escalation);
  await owner.waitForAudit();
  await owner.manualAnswer();
  const { result } = await owner.finish([offset]);
  assert.equal(result.details.userProxy, undefined);
  assert.deepEqual(owner.notifications, []);
  const { chatContainer } = owner.transcript;
  assert.equal(chatContainer.children.length, 1);
  const output = stripVTControlCharacters(chatContainer.render(80).join("\n"));
  assert.match(output, /✓ Offset/);
  assert.doesNotMatch(output, /Autopilot|User decision required/);
});
