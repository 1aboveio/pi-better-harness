import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import userProxy from "../extensions/user-proxy/index.ts";
import { setAutoMode } from "../extensions/user-proxy/settings.ts";

const toolName = "ask_user_question";
const toolCallId = "question-1";
const question = { header: "Order", question: "Which sort order?", multiSelect: false,
  options: [{ label: "Ascending (Recommended)", description: "Oldest first" }, { label: "Descending", description: "Newest first" }] };
const event = { toolName, toolCallId, input: { questions: [question] } };
const provider = fileURLToPath(import.meta.resolve("@juicesharp/rpiv-ask-user-question"));

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "proxy-owner-"));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(dir, { recursive: true, force: true });
  });
  return (id, path = provider) => {
    const handlers = {}, events = createEventBus(), records = [], answers = [];
    const output = Promise.withResolvers();
    const counts = { reads: 0, calls: 0 };
    const abort = new AbortController();
    const branch = [{ type: "message", id: "intent", message: { role: "user", content: "Sort the local report." } },
      { type: "message", id: "turn", message: { role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: event.input }] } }];
    const ctx = { mode: "tui", hasUI: true, ui: { notify() {} }, cwd: dir, isIdle: () => false, signal: abort.signal,
      getSystemPrompt: () => "", sessionManager: { getSessionId: () => id, getSessionFile: () => undefined,
        getLeafId: () => branch.at(-1).id, getBranch: () => { counts.reads++; return branch; } } };
    const pi = { on: (name, fn) => { handlers[name] = fn; }, events, appendEntry: (_, row) => records.push(row),
      registerToolRenderer() {},
      getAllTools: () => [{ name: toolName, sourceInfo: { path, scope: "user" } }] };
    events.on("rpiv:ask-user:answer", data => answers.push(data));
    userProxy(pi, { resolveProxy: () => ({ revision: "v1", model: "fixture/model", thinking: "off",
      decide: () => { counts.calls++; return output.promise; } }) });
    t.after(() => handlers.session_shutdown());
    setAutoMode(ctx, "auto");
    function start() {
      handlers.tool_call(event, ctx);
      events.emit("rpiv:ask-user:prompt", { toolCallId, questions: [{ ...question, options: question.options.map(o => ({ ...o, hasPreview: false })) }] });
      events.emit("rpiv:ask-user:blocked", { toolCallId, active: true });
    }
    async function finish() {
      output.resolve({ disposition: "accept_recommendation", rationale: "Consistent order", evidence: ["intent"],
        answers: [{ questionIndex: 0, optionIndexes: [0] }] });
      await new Promise(resolve => setImmediate(resolve));
    }
    return { start, finish, records, answers, counts, ctx, events, handlers, abort, branch };
  };
}

for (const [reason, replace] of [
  ["writer", o => { o.ctx.sessionManager = { ...o.ctx.sessionManager }; }],
  ["session", o => { o.ctx.sessionManager.getSessionId = () => "replacement"; }],
  ["branch", o => { o.branch.at(-1).id = "fork"; }],
  ["tree navigation", o => o.handlers.session_tree()],
  ["shutdown", o => o.handlers.session_shutdown()],
  ["turn cancellation", o => o.abort.abort()],
]) test(`a late model cannot answer after ${reason}`, async t => {
  const owner = setup(t)("owner");
  owner.start();
  assert.equal(owner.counts.calls, 1);
  replace(owner);
  await owner.finish();
  assert.deepEqual(owner.answers, []);
  if (reason !== "turn cancellation") assert.deepEqual(owner.records, []);
});

test("RPC and unknown providers report manual handling before reading model context", t => {
  const create = setup(t);
  const rpc = create("rpc");
  rpc.ctx.mode = "rpc";
  for (const owner of [rpc, create("other", import.meta.filename)]) {
    owner.start();
    assert.equal(owner.counts.calls, 0);
    assert.equal(owner.records[0].receipt, "manual");
    assert.match(owner.records[0].reason, /TUI|rpiv/);
  }
});

test("lost receipts never retry or wake other sessions with the same tool ID", async t => {
  const create = setup(t);
  const work = [];
  for (const count of [1, 16]) {
    const others = Array.from({ length: count }, (_, i) => create(`idle-${i}`));
    const owner = create(`owner-${count}`);
    owner.start();
    await owner.finish();
    owner.events.emit("rpiv:ask-user:blocked", { active: true, toolCallId });
    assert.equal(owner.answers.length, 1);
    assert.equal(owner.records[0].receipt, "uncertain");
    assert.equal(owner.counts.calls, 1);
    work.push(owner.counts);
    for (const other of others) {
      assert.deepEqual(other.counts, { reads: 0, calls: 0 });
      assert.deepEqual(other.answers, []);
      assert.deepEqual(other.records, []);
    }
  }
  assert.deepEqual(work[1], work[0]);
});