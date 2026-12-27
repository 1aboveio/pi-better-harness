import assert from "node:assert/strict";
import { test } from "node:test";
import { ASK_USER_ANSWER_EVENT } from "@juicesharp/rpiv-ask-user-question/events";
import { callbackQuestionCompletion, goalQuestionCompletion, nativeQuestionSession, question, questionCallId } from "./fixtures/user-proxy-native.mjs";

test("installed rpiv rejects an invalid answer, then delivers a valid answer and releases the queued callback", { timeout: 10000 }, async t => {
  const work = callbackQuestionCompletion();
  const owner = await nativeQuestionSession(t, { extensions: [work.extension] });
  work.prepare(owner);
  owner.start();
  const prompt = await owner.pending();
  assert.deepEqual(prompt.questions, [{ ...question, multiSelect: false,
    options: question.options.map(option => ({ ...option, hasPreview: false })) }]);

  owner.pi.events.emit(ASK_USER_ANSWER_EVENT, { toolCallId: questionCallId, requestId: "invalid",
    answers: [{ questionIndex: 0, optionIndexes: [2] }] });
  assert.deepEqual(owner.receipts.map(({ ok, code, requestId, toolCallId }) => ({ ok, code, requestId, toolCallId })),
    [{ ok: false, code: "invalid_answer", requestId: "invalid", toolCallId: questionCallId }]);
  assert.equal(owner.session.isStreaming, true);
  assert.equal(owner.requests.length, 1);
  assert.deepEqual(owner.results, []);
  await work.complete();

  owner.pi.events.emit(ASK_USER_ANSWER_EVENT, { toolCallId: questionCallId, requestId: "valid",
    answers: [{ questionIndex: 0, optionIndexes: [0] }] });
  assert.deepEqual(owner.receipts.at(-1), { ok: true, requestId: "valid", toolCallId: questionCallId });
  const { entries } = await owner.finish([{ questionIndex: 0, kind: "option", answer: "Keyset (Recommended)" }]);
  work.assertDelivered(owner, entries);
});

test("a keyboard answer lets the native Goal owner harvest a completion queued during the real question", { timeout: 10000 }, async t => {
  const owner = await nativeQuestionSession(t, { activeGoal: true });
  const work = goalQuestionCompletion(owner);
  owner.start();
  await owner.pending();
  work.complete();
  owner.assertPending();
  await owner.manualAnswer();
  const { entries } = await owner.finish([{ questionIndex: 0, kind: "option", answer: "Offset" }]);
  work.assertDelivered(entries);
  assert.deepEqual(owner.receipts, []);
});
