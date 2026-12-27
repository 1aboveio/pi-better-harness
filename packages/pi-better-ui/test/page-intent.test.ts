import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import { registerUiGen } from "../src/command.ts";
import { BIND_RESULT_DATA, type DataRegistration } from "../src/result-data.ts";

const table = { title: "Public sample", publicTable: { columns: ["Unit"], rows: [[1]] } };
const page = { ...table, intent: "result-page" };
const refused = /requires explicit page intent/;
const stale = /no longer current/;
const prepared = /Public table prepared/;

function fixture() {
  type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
  const hooks = new Map<string, Handler[]>();
  const tools = new Map<string, ToolDefinition>();
  const events = new EventEmitter();
  const pi = {
    events,
    on(name: string, handler: Handler) {
      const handlers = hooks.get(name);
      if (handlers) handlers.push(handler);
      else hooks.set(name, [handler]);
    },
    registerCommand() {},
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
  } as unknown as ExtensionAPI;
  extension(pi);

  let leaf: unknown;
  let widgets = 0;
  let questions = 0;
  const context = (id: string) => ({
    cwd: "/fixture", mode: "tui", hasUI: true,
    sessionManager: { getSessionId: () => id, getLeafEntry: () => leaf },
    ui: { setWidget: () => widgets++, custom: async () => { questions++; return { cancelled: true }; } },
  }) as unknown as ExtensionToolContext;
  const ctx = context("own");
  const other = context("foreign");
  const emit = (event: string, input: unknown, target = ctx) => {
    let result: unknown;
    for (const handler of hooks.get(event)!) result = handler(input, target) ?? result;
    return result;
  };
  emit("session_start", {});

  const name = "ui_render";
  const submit = (content: string) => emit("message_end", { message: { role: "user", content } });
  const call = (id: string, input: Record<string, unknown>, target = ctx, peer?: string) => {
    leaf = { type: "message", message: { role: "assistant", content: [
      { type: "toolCall", name, id }, ...(peer ? [{ type: "toolCall", name: peer, id: "peer" }] : []),
    ] } };
    return emit("tool_call", { toolName: name, toolCallId: id, input }, target);
  };
  const execute = async (id: string, input: Record<string, unknown>, target = ctx, signal?: AbortSignal) => {
    const result = await tools.get(name)!.execute(id, input, signal, undefined, target);
    return result.content.map(part => part.type === "text" ? part.text : "").join("");
  };
  const unsuccessfulSettlement = async (aborted = false) => {
    emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Final answer" }] }] });
    await emit("agent_settled", { aborted });
    assert.equal(widgets, 0);
  };
  return { submit, call, execute, other, ctx, events, unsuccessfulSettlement, questions: () => questions };
}

test("actual slash alias preserves arguments and leaves Pi to expand the skill", () => {
  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  registerUiGen({ on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => hooks.set(name, handler) } as unknown as ExtensionAPI);
  const notices: string[] = [];
  const ctx = { mode: "tui", hasUI: true, cwd: "/fixture", sessionManager: { getSessionId: () => "one" },
    ui: { notify: (text: string) => notices.push(text) } };
  const invoke = (text: string, source = "interactive", streamingBehavior?: string) => hooks.get("input")!({ text, source, streamingBehavior, images: [{ type: "image" }] }, ctx);
  const expanded = '<skill name="ui-gen" location="/fixture/SKILL.md">\nInstalled instructions.\n</skill>\n\n"page query"';
  const begin = (event: unknown, owner = ctx) => assert.equal(hooks.get("before_agent_start")!(event, owner), undefined);
  const endUser = (text: string, owner = ctx) => hooks.get("message_end")!({ message: { role: "user", content: [{ type: "text", text }] } }, owner);
  const start = (owner = ctx, prompt = expanded) => {
    begin({ systemPrompt: "System", prompt }, owner);
    return endUser(expanded, owner);
  };
  const provenance = () => {
    const change = start() as { message: { role: string; content: { text: string }[] } };
    assert.equal(change.message.role, "user");
    assert.equal(change.message.content.length, 1);
    assert.match(change.message.content[0].text, /explicitly invoked the installed ui-gen skill/);
    assert.equal(change.message.content[0].text.split("</skill>")[1], '\n\n"page query"');
    assert.equal(notices.at(-1), "Using the installed ui-gen skill.");
  };
  assert.deepEqual(invoke("/ui-gen\t\"page query\""), { action: "transform", text: '/skill:ui-gen "page query"' });
  provenance();
  assert.equal(start(), undefined);
  assert.deepEqual(invoke("/ui-gen"), { action: "transform", text: "/skill:ui-gen" });
  assert.equal(invoke("/skill:ui-gen query"), undefined);
  provenance();
  for (const text of ["/ui-gen-more", "/skill:ui-gen-more", "Example:\n/ui-gen", '<skill name="ui-gen">foo</skill>']) {
    assert.equal(invoke(text), undefined);
    assert.equal(start(), undefined);
  }
  assert.equal(invoke("/ui-gen", "extension"), undefined);
  assert.equal(start(), undefined);
  invoke("/ui-gen queued", "interactive", "steer");
  assert.equal(start(), undefined);
  invoke("/ui-gen query");
  assert.equal(start({ ...ctx, cwd: "/foreign" }), undefined);
  assert.equal(start(), undefined);
  invoke("/ui-gen query");
  assert.equal(start(ctx, "Unexpanded input"), undefined);

  // A custom kickoff can interrupt an invocation even after the prompt was captured.
  invoke('/ui-gen "page query"');
  begin({ messageType: "user", systemPrompt: "System", prompt: expanded });
  const beforeCustom = notices.length;
  begin({ messageType: "custom", systemPrompt: "System", message: { role: "custom", content: expanded } });
  assert.equal(start(), undefined, "The custom start must discard the pending invocation");
  invoke("An unrelated user question");
  begin({ messageType: "user", systemPrompt: "System", prompt: "An unrelated user question" });
  assert.equal(endUser("An unrelated user question"), undefined);
  assert.equal(notices.length, beforeCustom);
});

test("page admission requires the typed signal regardless of quoted or pasted user text", async () => {
  const run = fixture();
  run.submit('<skill name="ui-gen">Create a page.</skill>');
  assert.equal(run.call("naked", table), undefined);
  assert.match(await run.execute("naked", table), refused);
  assert.match(await run.execute("unadmitted", page), /alone as a top-level tool/);
  await run.unsuccessfulSettlement();
});

test("JSX shares page admission and a compiled view cannot replace a newer turn", async t => {
  const run = fixture();
  const source = { title: "Public calculation", jsx: "export default () => <p>Total</p>" };
  const generated = { ...source, intent: "result-page", publicTable: null, ref: null, publicQuestion: null };
  run.submit("Translate: show an interactive calculation");
  run.call("naked-jsx", source);
  assert.match(await run.execute("naked-jsx", source), refused);
  const mixed = { ...generated, publicQuestion: "Choose a public row" };
  run.call("mixed-jsx", mixed);
  assert.match(await run.execute("mixed-jsx", mixed), /needs a public table and the answer action/);
  const unknownAction = { ...generated, actions: ["submit"] };
  run.call("unknown-action", unknownAction);
  assert.match(await run.execute("unknown-action", unknownAction), /registered JSX actions/);
  run.call("stale-jsx", generated);
  const once = Worker.prototype.once;
  let advanced = false;
  let supersede = true;
  const hook = t.mock.method(Worker.prototype, "once", function (this: Worker, event: string, listener: (...args: unknown[]) => void) {
    if (event !== "message") return once.call(this, event, listener);
    // Drive compiler completion without relying on prepack having built runtime assets.
    queueMicrotask(() => {
      if (supersede) {
        advanced = true;
        run.submit("A newer turn");
      }
      listener({ ok: true, code: "compiled fixture" });
    });
    return this;
  });
  try {
    assert.match(await run.execute("stale-jsx", generated), stale);
    assert.equal(advanced, true);
    await run.unsuccessfulSettlement();
    supersede = false;
    run.submit("Let me adjust the calculation myself");
    run.call("valid-jsx", generated);
    assert.match(await run.execute("valid-jsx", generated), /Interactive page prepared/);
    await run.unsuccessfulSettlement(true);
  } finally {
    hook.mock.restore();
  }
});

test("strict provider null placeholders are omissions while concrete mixed payloads fail closed", async () => {
  const run = fixture();
  run.submit("A fixture user turn");
  const strictProvider = { ...page, ref: null, path: null, columns: null, key: null, details: null, fields: null, includeKeys: null, publicQuestion: null };
  run.call("valid", strictProvider);
  assert.match(await run.execute("valid", strictProvider), prepared);
  const mixed = { ...strictProvider, ref: "business-ref" };
  run.call("replacement", mixed);
  assert.match(await run.execute("replacement", mixed), /only title, intent, and a public table/);
  await run.unsuccessfulSettlement();
});

test("generated data references require the originating live grant and current user turn", async () => {
  const run = fixture();
  let authorized = true;
  let dataRef: string | undefined;
  const result = {
    workspace: run.ctx.cwd, session: run.ctx.sessionManager.getSessionId(), body: "",
    available: () => authorized,
    binding: { descriptor: { action: "sample" as const, scope: "read scope" }, async read() {} },
  };
  const register = (ctx = run.ctx) => run.events.emit(BIND_RESULT_DATA, {
    ctx, result, accept(ref) { dataRef = ref; },
  } satisfies DataRegistration);
  const generated = { ...page, jsx: "export default () => <p>Total</p>" };
  register();
  assert.equal(dataRef, undefined);
  run.submit("Open this analysis as an interactive result");
  register(run.other);
  assert.equal(dataRef, undefined);
  register();
  assert.ok(dataRef);
  const old = { ...generated, dataRef };
  run.submit("Show a different result");
  run.call("expired-ref", old);
  assert.match(await run.execute("expired-ref", old), /data reference cannot be used/);
  register();
  assert.notEqual(dataRef, old.dataRef);
  const revoked = { ...generated, dataRef };
  run.call("revoked-ref", revoked);
  authorized = false;
  assert.match(await run.execute("revoked-ref", revoked), /data reference cannot be used/);
  await run.unsuccessfulSettlement();
});

test("waiting public questions require the same current page admission before opening terminal UI", async () => {
  const run = fixture();
  const naked = { ...table, publicQuestion: "Which public unit should I use?" };
  const question = { ...naked, intent: "result-page" };
  run.submit("Translate this sentence: Show these readings in a browser.");
  run.call("naked-question", naked);
  assert.match(await run.execute("naked-question", naked), refused);
  run.submit("Choose a public unit interactively");
  run.call("superseded-question", question);
  run.call("revoked-question", question);
  assert.match(await run.execute("superseded-question", question), stale);
  run.events.emit("pi-ui/1:invalidate");
  assert.match(await run.execute("revoked-question", question), stale);
  assert.equal(run.questions(), 0);

  run.submit("Choose one public unit interactively");
  run.call("current-question", question);
  assert.deepEqual(JSON.parse(await run.execute("current-question", question)), { cancelled: true });
  assert.equal(run.questions(), 1);
});

test("page grants expire with turn, scope, revocation, and newer attempts", async () => {
  const run = fixture();
  run.call("no-turn", page);
  assert.match(await run.execute("no-turn", page), stale);
  run.submit("First user turn");
  run.call("old-turn", page);
  run.submit("Next user turn");
  assert.match(await run.execute("old-turn", page), stale);
  run.call("foreign-admission", page, run.other);
  assert.match(await run.execute("foreign-admission", page), stale);
  run.call("foreign-execution", page);
  assert.match(await run.execute("foreign-execution", page, run.other), /No current snapshot/);
  run.call("older", page);
  run.call("newer", page);
  assert.match(await run.execute("older", page), stale);
  assert.match(await run.execute("newer", page), prepared);
  assert.deepEqual(run.call("mixed", page, run.ctx, "otherTool"), { block: true, reason: "Call ui_render alone as a top-level tool." });
  await run.unsuccessfulSettlement();
  run.submit("Final user turn");
  run.call("revoked", page);
  run.events.emit("pi-ui/1:invalidate");
  assert.match(await run.execute("revoked", page), stale);
});

test("abort and a subsequent user turn suppress staged pages before settlement", async () => {
  const run = fixture();
  run.submit("First user turn");
  run.call("page", page);
  assert.match(await run.execute("page", page), prepared);
  await run.unsuccessfulSettlement(true);
  run.submit("Second user turn");
  run.call("second", page);
  assert.match(await run.execute("second", page), prepared);
  run.submit("Third user turn");
  await run.unsuccessfulSettlement();
  run.submit("Fourth user turn");
  run.call("pre-aborted", page);
  assert.match(await run.execute("pre-aborted", page, run.ctx, AbortSignal.abort()), /No current snapshot/);
  await run.unsuccessfulSettlement();
});
