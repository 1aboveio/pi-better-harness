import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { WebSocket } from "ws";
import { registerLocalSessions } from "../lib/local-session-terminal.mjs";
import { startPromptWeb } from "../lib/prompt-web.mjs";
import { localSessionDirectory } from "../lib/local-session-discovery.mjs";
import { Interaction } from "../../pi-better-ui/src/interaction.ts";
import userProxy from "../extensions/user-proxy/index.ts";
import { setAutoMode } from "../extensions/user-proxy/settings.ts";
import { nativeQuestionSession, question } from "./fixtures/user-proxy-native.mjs";

async function until(get) {
  for (let n = 0; n < 250; n++) {
    const value = get();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out waiting for the local session connection");
}

function terminal(t, dir, name) {
  const events = new Map(), sent = [];
  const bus = new EventEmitter();
  let interaction;
  const handle = {
    current: () => interaction?.availability() ?? null,
    subscribe(fn) { bus.on("selection", fn); return () => bus.off("selection", fn); },
    claim: (...args) => interaction.claim(...args),
    answer: (...args) => interaction.answer(...args),
    release: (...args) => interaction.release(...args)
  };
  const history = new Map();
  let leaf;
  function add(id, message) {
    leaf = { id, parentId: leaf?.id, message };
    history.set(id, leaf);
  }
  if (name === "owner") for (let i = 0; i < 2000; i++) add(`custom:${i}`);
  add("request", { role: "user", content: name });
  let reads = 0, line = name;
  let entryReads = 0, nameReads = 0;
  const tui = {terminal:{columns:80,rows:24},extractCursorPosition(){return null;},doRender(){},
    getScreenLines(){reads++; return [line];},handleInput(key){sent.push(key);line+=key;this.doRender();}};
  registerLocalSessions({ events: bus, on(event, cb) { events.set(event, cb); }, sendUserMessage(text) { sent.push(text); } }, dir);
  bus.emit("pi-ui/1:register", { version: "pi-ui/1", handle });
  events.get("session_start")({}, { mode: "tui", hasUI: true, cwd: dir, isIdle: () => true,
    ui:{setWidget(_id,factory){factory?.(tui);}}, sessionManager: {
    getSessionId: () => "same-session-file",
    getSessionName: () => { nameReads++; return name; },
    getBranch: () => assert.fail("Conversation must not enumerate the whole branch"),
    getLeafEntry: () => { entryReads++; return leaf; },
    getEntry: id => { entryReads++; return history.get(id); }
  } });
  t.after(() => events.get("session_shutdown")());
  return {
    selection(title, complete, cell = title) {
      const view = randomUUID();
      interaction = new Interaction({ view, title, source: "fixture", readAt: "2026-01-01T00:00:00Z",
        columns: [{ field: "title", label: "Title" }], details: [], selectable: true,
        rows: [{ key: 92, cells: [cell], details: [], fields: ["state"] }] }, () => true, complete,
        () => bus.emit("selection", handle.current()));
      bus.emit("selection", handle.current());
      return interaction;
    },
    render(text) {line=text;tui.doRender();}, sent, reads: () => reads,
    entryReads: () => entryReads,
    nameReads: () => nameReads,
    rename(newName) { events.get("session_info_changed")({ name: newName }); },
    replaceBranch(id, message) {
      history.clear();
      leaf = undefined;
      add(id, message);
      events.get("session_tree")();
    },
    startTurn() { events.get("agent_start")(); },
    append(id, message) { events.get("message_end")({ message }); add(id, message); }
  };
}

async function viewer(t, web, focus, options = {}) {
  const url = new URL(web.url), frames = [];
  const sizes = new WeakMap();
  const ws = new WebSocket("ws://" + url.host + "/local-viewer", { origin: url.origin });
  ws.on("message", data => {
    const frame = JSON.parse(data);
    sizes.set(frame, data.length);
    frames.push(frame);
  });
  await once(ws, "open");
  const send = msg => ws.send(JSON.stringify(msg));
  send({ token: web.token, focus, ...options });
  t.after(() => ws.terminate());
  return { frames, send, ws, bytes: frame => sizes.get(frame) };
}

async function startWeb(t) {
  const dir = mkdtempSync(join(tmpdir(), "pbh-live-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const original = process.env.PI_HARNESS_WEB_UI;
  process.env.PI_HARNESS_WEB_UI = "1";
  t.after(() => { if (original === undefined) delete process.env.PI_HARNESS_WEB_UI; else process.env.PI_HARNESS_WEB_UI = original; });
  const web = await startPromptWeb(dir);
  t.after(() => web.close());
  return { dir, web };
}

for (const others of [1, 16]) test(`last tab releases sessions; updating one terminal with ${others} unrelated terminals`, async t => {
  const { dir, web } = await startWeb(t);
  const sessionDir = localSessionDirectory(dir);
  const markers = () => readdirSync(sessionDir).filter(x => x.endsWith(".json"));
  assert.deepEqual(markers(), []);
  const list = await viewer(t, web, "list");
  await until(() => markers().length === 1);
  const owner = terminal(t, dir, "owner");
  const row = await until(() => list.frames.find(f => f.row?.name === "owner"));
  const detail = await viewer(t, web, row.row.id);
  await until(() => detail.frames.some(f => f.type === "tui"));
  const unrelated = Array.from({ length: others }, (_, i) => terminal(t, dir, String(i)));
  await until(() => new Set(list.frames.filter(f => f.type === "row").map(f => f.row.id)).size === others + 1);
  const before = owner.reads(), frames = detail.frames.length;
  owner.render("edited at terminal");
  await until(() => detail.frames.length === frames + 1);
  assert.equal(owner.reads() - before, 1);
  assert.ok(unrelated.every(peer => peer.reads() === 0));
  detail.send({ type: "input", data: "from the browser" });
  await until(() => detail.frames.some(f => f.screen?.lines.includes("edited at terminalfrom the browser")));
  assert.deepEqual(owner.sent, ["from the browser"]);
  assert.ok(unrelated.every(peer => peer.sent.length === 0));

  detail.send({ type: "view", view: "conversation" });
  const first = await until(() => detail.frames.find(f => f.type === "conversation"));
  assert.deepEqual(first.entries, [{ id: "request:0", role: "user", text: "owner" }]);
  const reads = owner.reads();
  owner.render("terminal-only update");
  assert.equal(owner.reads(), reads);
  owner.append("reply", { role: "assistant", content: [
    { type: "text", text: "Checking the logs" },
    { type: "toolCall", id: "check", name: "read", arguments: { path: "missing.log" } },
    { type: "toolCall", id: "other-log", name: "read", arguments: { path: "ready.log", options: [1, { tail: true }] } },
    { type: "toolCall", id: "interrupted", name: "bash" }
  ] });
  owner.append("ready-result", { role: "toolResult", toolCallId: "other-log", isError: false, content: [
    { type: "text", text: "Ready" },
    { type: "image", data: "raw-image", mimeType: "image/png" },
    { type: "text", text: "Listening" }
  ], details: { hidden: "tool result metadata" } });
  owner.append("missing-result", { role: "toolResult", toolCallId: "check", isError: true, content: [{ type: "text", text: "File missing" }] });
  const beforeRefresh = owner.entryReads();
  const namesBeforeRefresh = owner.nameReads();
  const updated = await until(() => detail.frames.find(f => f.entries?.length === 5));
  assert.deepEqual(updated.entries.slice(1), [
    { id: "reply:0", role: "assistant", text: "Checking the logs" },
    { id: "reply:1", role: "tool", name: "read", status: "Failed", input: '{"path":"missing.log"}', output: "File missing" },
    { id: "reply:2", role: "tool", name: "read", status: "Done", input: '{"path":"ready.log","options":[1,{"tail":true}]}', output: "Ready\nListening" },
    { id: "reply:3", role: "tool", name: "bash", status: "No result" }
  ]);
  assert.equal(owner.reads(), reads);
  assert.ok(owner.entryReads() - beforeRefresh <= 321);
  assert.equal(owner.nameReads(), namesBeforeRefresh);
  assert.ok(unrelated.every(peer => peer.entryReads() === 0));
  assert.ok(unrelated.every(peer => peer.reads() === 0));
  assert.ok(!list.frames.some(f => f.type === "conversation"));

  const compatible = { view: "conversation", ui: "pi-ui/1" };
  const focused = await viewer(t, web, row.row.id, compatible);
  await until(() => focused.frames.some(f => f.type === "conversation"));
  const unrelatedViewers = await Promise.all(list.frames.filter(f => f.type === "row" && f.row.id !== row.row.id)
    .map(f => viewer(t, web, f.row.id, compatible)));
  await until(() => unrelatedViewers.every(other => other.frames.some(f => f.type === "conversation")));
  const budgets = unrelated.map(peer => [peer.entryReads(), peer.reads()]);
  const histories = owner.entryReads();
  const framesBefore = unrelatedViewers.map(other => other.frames.length);
  let selection;
  const view = owner.selection("Only on the focused terminal", value => { selection = value; }).view.view;
  await until(() => focused.frames.some(f => f.available?.view === view));
  focused.send({ type: "ui.open", view });
  const { present } = await until(() => focused.frames.find(f => f.type === "ui.present"));
  focused.send({ type: "ui.answer", view, epoch: present.epoch, action: "continue", ids: [92], fields: ["state"] });
  await until(() => focused.frames.some(f => f.type === "ui.closed"));
  assert.deepEqual(selection, { view, action: "continue", ids: [92], fields: ["state"] });
  assert.equal(owner.entryReads(), histories);
  assert.deepEqual(unrelated.map(peer => [peer.entryReads(), peer.reads()]), budgets);
  assert.deepEqual(unrelatedViewers.map(other => other.frames.length), framesBefore);
  assert.deepEqual(focused.frames.filter(f => f.type === "ui.present").map(f => f.present.rows[0].key), [92]);
  assert.ok(!list.frames.some(f => f.type.startsWith("ui.")));
  for (const other of [focused, ...unrelatedViewers]) {
    const closed = once(other.ws, "close");
    other.ws.close(); await closed;
  }

  owner.rename("Renamed conversation");
  await until(() => detail.frames.some(f => f.type === "conversation" && f.row.name === "Renamed conversation"));
  assert.equal(owner.nameReads(), namesBeforeRefresh);

  owner.startTurn();
  const started = await until(() => detail.frames.find(f => f.type === "conversation" && f.row.running));
  assert.equal(started.entries.find(entry => entry.name === "bash").status, "No result");
  owner.append("next", { role: "user", content: "Try again" });
  owner.append("failure", { role: "assistant", content: [], stopReason: "error", errorMessage: "Model unavailable" });
  const failed = await until(() => detail.frames.find(f => f.entries?.at(-1)?.role === "error"));
  assert.equal(failed.entries.at(-1).text, "Model unavailable");

  for (let i = 0; i < 320; i++) owner.append(`trailing:${i}`, { role: "custom" });
  owner.startTurn();
  await until(() => detail.frames.some(f => f.limited && f.entries?.length === 0));

  detail.send({ type: "send", text: "Continue from the browser" });
  await until(() => detail.frames.some(f => f.type === "result" && !f.error));
  assert.deepEqual(owner.sent, ["from the browser", "Continue from the browser"]);
  detail.send({ type: "view", view: "terminal" });
  await until(() => detail.frames.some(f => f.screen?.lines.includes("terminal-only update")));

  list.ws.close(); await once(list.ws, "close");
  assert.equal(markers().length, 1);
  detail.ws.close(); await once(detail.ws, "close");
  await until(() => markers().length === 0);
  const again = await viewer(t, web, "list");
  await until(() => again.frames.some(f => f.row?.name === "Renamed conversation"));
  again.ws.close(); await once(again.ws, "close");
  await until(() => markers().length === 0);
});

test("selection scopes projection and receipts to a compatible claimed terminal connection", async t => {
  const { dir, web } = await startWeb(t);
  const list = await viewer(t, web, "list", { view: "conversation", ui: "pi-ui/1" });
  await until(() => readdirSync(localSessionDirectory(dir)).some(name => name.endsWith(".json")));
  const owner = terminal(t, dir, "owner"), other = terminal(t, dir, "other");
  const [{ row: a }, { row: b }] = await Promise.all(["owner", "other"].map(name => until(() => list.frames.find(f => f.row?.name === name))));
  assert.equal(a.sessionId, b.sessionId);
  assert.notEqual(a.id, b.id);
  const options = { view: "conversation", ui: "pi-ui/1" };
  const first = await viewer(t, web, a.id, options), second = await viewer(t, web, a.id, options);
  const unrelated = await viewer(t, web, b.id, options);
  const legacy = await viewer(t, web, a.id, { ...options, ui: "pi-ui/2" });
  const wrongToken = await viewer(t, web, a.id, { ...options, token: "fixture-unauthorized" });
  assert.equal((await once(wrongToken.ws, "close"))[0], 1008);
  for (const headers of [{ origin: "http://localhost" }, { origin: new URL(web.url).origin, headers: { Host: "localhost" } }]) {
    const rejected = new WebSocket(`ws://127.0.0.1:${web.port}/local-viewer`, headers);
    await assert.rejects(once(rejected, "open"), /socket hang up/);
  }
  const completions = [];
  const pending = owner.selection("Projection belongs to owner", value => completions.push(value));
  const view = pending.view.view;
  const otherView = other.selection("Different live terminal", value => completions.push(value)).view.view;
  await until(() => first.frames.some(f => f.available?.view === view) && second.frames.some(f => f.available?.view === view) &&
    unrelated.frames.some(f => f.available?.view === otherView));
  const next = (tab, type, after = 0) => until(() => tab.frames.slice(after).find(f => f.type === type));
  unrelated.send({ type: "ui.open", view, focus: a.id });
  assert.match((await next(unrelated, "ui.error")).error, /no longer available/);
  first.send({ type: "ui.open", view });
  const { present } = await next(first, "ui.present");
  second.send({ type: "ui.open", view });
  assert.match((await next(second, "ui.error")).error, /another window/);
  legacy.send({ type: "ui.open", view });
  const answer = { type: "ui.answer", view, epoch: present.epoch, action: "continue", ids: [92], fields: ["state"] };
  const expectError = async (tab, command, error) => {
    const count = tab.frames.length;
    tab.send(command);
    assert.match((await next(tab, "ui.error", count)).error, error);
  };
  await expectError(second, answer, /no longer available/);
  await expectError(first, { ...answer, ids: ["92"] }, /available fields/);
  await expectError(first, { ...answer, fields: ["hidden"] }, /available fields/);
  await expectError(first, { ...answer, fields: ["你".repeat(6000)] }, /too large/);
  assert.deepEqual(completions, []);
  pending.reclaim();
  await until(() => first.frames.filter(f => f.available?.status === "available").length === 2);
  await expectError(first, answer, /no longer available/);

  second.send({ type: "ui.open", view });
  const secondClaim = (await next(second, "ui.present")).present;
  assert.notEqual(secondClaim.epoch, present.epoch);
  second.ws.terminate();
  await until(() => first.frames.filter(f => f.available?.status === "available").length === 3);
  const reopened = first.frames.length;
  first.send({ type: "ui.open", view });
  const thirdClaim = (await next(first, "ui.present", reopened)).present;
  await expectError(first, { ...answer, epoch: secondClaim.epoch }, /no longer available/);
  first.send({ ...answer, epoch: thirdClaim.epoch });
  first.send({ ...answer, epoch: thirdClaim.epoch });
  const closed = await next(first, "ui.closed");
  assert.deepEqual(closed, { type: "ui.closed", view, epoch: thirdClaim.epoch, action: "continue" });
  await until(() => first.frames.at(-1)?.available === null);
  assert.deepEqual(completions, [{ view, action: "continue", ids: [92], fields: ["state"] }]);
  assert.deepEqual(owner.sent, []);
  assert.ok(!legacy.frames.some(f => f.type.startsWith("ui.")));
  assert.ok(!list.frames.some(f => f.type.startsWith("ui.")));
  assert.ok(!unrelated.frames.some(f => JSON.stringify(f).includes(pending.view.title)));
  assert.ok(!first.frames.some(f => JSON.stringify(f).includes("Different live terminal")));
  assert.ok(!first.frames.some(f => Object.hasOwn(f, "route")));

  const large = owner.selection("Large projection", value => completions.push(value), "你".repeat(200000)).view.view;
  await until(() => first.frames.some(f => f.available?.view === large));
  await expectError(first, { type: "ui.open", view: large }, /size limit/);
  assert.equal(completions.length, 1);
});

test("conversation bounds tool previews and JSON-escaped WebSocket payloads", async t => {
  const { dir, web } = await startWeb(t);
  const sessionDir = localSessionDirectory(dir);
  const list = await viewer(t, web, "list");
  await until(() => readdirSync(sessionDir).some(name => name.endsWith(".json")));
  const owner = terminal(t, dir, "owner");
  const { row } = await until(() => list.frames.find(f => f.row?.name === "owner"));
  const detail = await viewer(t, web, row.id);
  const oversized = "\u0000".repeat(80000);
  const calls = Array.from({ length: 79 }, (_, i) => ({
    type: "toolCall", id: `tool:${i}`, name: "\u0001".repeat(200), arguments: { command: oversized }
  }));
  owner.append("large-text", { role: "user", content: oversized });
  owner.append("large-reply", { role: "assistant", content: calls });
  const text = [{ type: "text", text: oversized }];
  const images = Array(64).fill({ type: "image", data: "raw-image", mimeType: "image/png" });
  for (const { id } of calls) {
    const content = id === "tool:77" ? [...images, { type: "text", text: "Beyond the preview scan" }] : text;
    owner.append(`result:${id}`, { role: "toolResult", toolCallId: id, content, isError: false });
  }
  detail.send({ type: "view", view: "conversation" });
  const frame = await until(() => detail.frames.find(f => f.type === "conversation"));
  const [message, ...tools] = frame.entries;
  assert.equal(message.text, oversized.slice(0, 60000));
  assert.equal(tools.length, calls.length);
  assert.ok(tools.every(tool => tool.status === "Done" && tool.inputClipped && tool.outputClipped));
  assert.equal(tools.at(-1).input.length, 2048);
  assert.ok(tools.at(-1).input.startsWith('{"command":"\\u0000'));
  assert.equal(tools.at(-1).output, oversized.slice(0, 4096));
  assert.equal(tools.at(-2).output, undefined);
  assert.equal(tools[0].input, undefined);
  assert.equal(tools[0].output, undefined);
  assert.equal(tools.reduce((total, tool) => total + (tool.input?.length ?? 0) + (tool.output?.length ?? 0), 0), 40000);
  const bytes = detail.bytes(frame);
  assert.ok(bytes < 768 * 1024, `Received a ${bytes}-byte WebSocket message`);
  t.diagnostic(`JSON-escaped WebSocket message: ${bytes} bytes`);

  owner.replaceBranch("only-message", { role: "user", content: "x".repeat(60001) });
  const clipped = await until(() => detail.frames.find(f => f.entries?.[0]?.id === "only-message:0"));
  assert.equal(clipped.entries[0].text.length, 60000);
  assert.equal(clipped.limited, true);
});

function savedProxySession(t, dir) {
  const events = createEventBus(), hooks = new Map(), sent = [];
  const manager = SessionManager.create(dir, dir);
  registerLocalSessions({ events, on: (event, cb) => hooks.set(event, cb), sendUserMessage: text => sent.push(text) }, dir);
  const request = manager.appendMessage({ role: "user", content: "Check the cache policy." });
  const question = { header: "Cache", question: "Which checks should run?", multiSelect: true, recommendedIndex: 0,
    options: [{ label: "Cache test", description: "Checks the hit path" }, { label: "Unit tests", description: "Checks error handling" }] };
  const call = id => ({ type: "toolCall", id, name: "ask_user_question", arguments: { questions: [question] } });
  manager.appendMessage({ role: "assistant", content: [call("shadow-call"), call("auto-call"), call("prefix-call"), call("manual-call")] });
  return {
    review(overrides = {}) {
      manager.appendCustomEntry("harness-user-proxy", {
        source: "User Proxy", mode: "shadow", scope: "session", model: "fixture/proxy", thinking: "low",
        roleRevision: "role-42", settingsRevision: "settings-7", toolCallId: "shadow-call", questions: [question],
        decision: { disposition: "select_alternative", rationale: "Both paths changed.", evidence: ["test/cache.test.ts"],
          answers: [{ questionIndex: 0, optionIndexes: [0, 1], text: "Check the warm cache too." }] },
        receipt: "shadow", at: 1_800_000_000_000, ...overrides
      });
    },
    result(toolCallId, text, details) {
      manager.appendMessage({ role: "toolResult", toolName: "ask_user_question", toolCallId, isError: false,
        content: [{ type: "text", text }], details });
    },
    open() {
      const saved = SessionManager.open(manager.getSessionFile());
      hooks.get("session_start")({}, { mode: "tui", hasUI: true, cwd: dir, sessionManager: saved,
        isIdle: () => true, ui: {} });
      t.after(() => hooks.get("session_shutdown")());
      return {
        sessionId: saved.getSessionId(), sent,
        branchAway() { saved.branch(request); hooks.get("session_tree")(); }
      };
    }
  };
}

test("conversation attaches saved decisions to their original question without relabelling human answers", async t => {
  const { dir, web } = await startWeb(t);
  const list = await viewer(t, web, "list");
  await until(() => readdirSync(localSessionDirectory(dir)).some(name => name.endsWith(".json")));
  const saved = savedProxySession(t, dir);
  saved.review();
  saved.result("shadow-call", "Manually selected Unit tests");
  saved.result("auto-call", "Selected Cache test", { userProxy: { source: "User Proxy" }, private: "omit this detail" });
  const prefixed = "User Proxy (select_alternative). Advice within existing scope only. No human consent or permission granted. Selected Unit tests";
  saved.result("prefix-call", prefixed);
  saved.result("manual-call", "User Proxy (the name I use for my team)");
  saved.review({ mode: "auto", toolCallId: "auto-call", receipt: "delivered", decision: {
    disposition: "accept_recommendation", evidence: ["\u0000".repeat(60000)]
  } });
  // A saved record alone cannot establish who answered.
  saved.review({ mode: "auto", toolCallId: "manual-call", receipt: "delivered" });
  saved.review({ mode: "auto", toolCallId: "prefix-call", receipt: "manual", reason: "Model unavailable" });

  const owner = saved.open();
  const { row } = await until(() => list.frames.find(f => f.row?.sessionId === owner.sessionId));
  const detail = await viewer(t, web, row.id);
  detail.send({ type: "view", view: "conversation" });
  const answered = await until(() => detail.frames.find(f => f.type === "conversation"));
  assert.deepEqual(answered.entries.map(({ role, text, status, output, source, review }) =>
    [role, text ?? output, status, source, review?.receipt]), [
    ["user", "Check the cache policy.", undefined, undefined, undefined],
    ["tool", "Manually selected Unit tests", "Done", undefined, "shadow"],
    ["tool", "Selected Cache test", "Done", "User Proxy", "delivered"],
    ["tool", prefixed, "Done", "User Proxy", "delivered"],
    ["tool", "User Proxy (the name I use for my team)", "Done", undefined, undefined],
  ]);
  const fields = Object.fromEntries(answered.entries[1].review.fields);
  assert.deepEqual([fields.Scope, fields.Model, fields.Thinking, fields["Role revision"], fields["Settings revision"]],
    ["session", "fixture/proxy", "low", "role-42", "settings-7"]);
  assert.match(fields["Question 1 (multiple selections)"], /Which checks should run\?\n1\. Cache test \(recommended\)\nChecks the hit path/);
  assert.equal(fields["Answer to question 1"], "1. Cache test\n2. Unit tests\nCheck the warm cache too.");
  assert.equal(fields.Rationale, "Both paths changed.");
  assert.equal(fields.Evidence, "test/cache.test.ts");
  assert.equal(answered.entries[2].review.clipped, true);
  assert.doesNotMatch(JSON.stringify(answered), /omit this detail|Model unavailable/);

  const frames = detail.frames.length;
  owner.branchAway();
  const otherBranch = await until(() => detail.frames.slice(frames).find(f => f.type === "conversation"));
  assert.deepEqual(otherBranch.entries.map(entry => entry.role), ["user"]);
  assert.deepEqual(owner.sent, []);
});

test("browser shows a live Autopilot delivery on the original question tool", {
  skip: process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout: 45_000
}, async t => {
  const { dir, web } = await startWeb(t);
  const list = await viewer(t, web, "list");
  await until(() => readdirSync(localSessionDirectory(dir)).some(name => name.endsWith(".json")));
  const decision = Promise.withResolvers();
  const rationale = "The stable row key preserves the report shape.";
  const owner = await nativeQuestionSession(t, { mirrorTerminal: true, extensions: [
    pi => registerLocalSessions(pi, dir), pi => userProxy(pi, { timeoutMs: 35_000, resolveProxy: () => ({
      model: "fixture/proxy", thinking: "off", revision: "role-42", decide: () => decision.promise,
    }) }),
  ] });
  setAutoMode(owner.ctx, "auto");
  owner.start();
  await owner.pending();
  const { row } = await until(() => list.frames.find(f => f.row?.sessionId === owner.manager.getSessionId()));
  const config = join(dir, "browser.json");
  writeFileSync(config, "{}");
  const browser = async (...args) => (await promisify(execFile)("agent-browser",
    ["--config", config, "--session", `autopilot-${process.pid}`, ...args], { timeout: 12000 })).stdout.trim();
  const url = new URL(web.url);
  let failure;
  try {
    await browser("open", `${url.origin}/sessions/local-${row.id}${url.hash}`);
    await browser("wait", "--text", "Conversation");
    await browser("find", "role", "button", "click", "--name", "Conversation", "--exact");
    await browser("wait", ".chat-tool-status[data-status=Pending]");
    owner.assertPending();
    decision.resolve({ disposition: "accept_recommendation", rationale, evidence: ["intent"],
      answers: [{ questionIndex: 0, optionIndexes: [0] }] });
    await owner.finish([{ questionIndex: 0, kind: "option", answer: "Keyset (Recommended)" }]);
    await browser("wait", ".chat-tool-status[data-source='User Proxy']");
    assert.equal(await browser("get", "count", ".chat-transcript .chat-tool-trigger"), "1");
    assert.equal(await browser("get", "text", "[data-role=user] h3"), "You");
    assert.equal(await browser("get", "attr", ".chat-tool-trigger", "aria-expanded"), "false");
    // Activate the existing disclosure with the keyboard.
    await browser("focus", ".chat-tool-trigger");
    await browser("press", "Enter");
    const panel = await browser("get", "text", ".chat-tool-panel");
    assert.match(panel, /Autopilot receipt\s+Source\s+User Proxy\s+Receipt\s+Delivered/);
    assert.ok(panel.includes(rationale), panel);
    assert.match(panel, /role-42/);
    assert.match(panel, /Keyset \(Recommended\)/);
    assert.match(panel, /No human consent or permission granted/);
    assert.match(await browser("get", "text", ".chat-tool-trigger"), /ask_user_question\s+Done\s+Autopilot/);
    if (process.env.PI_CONSOLE_SCREENSHOTS) {
      await browser("eval", "document.querySelector('.chat-tool-trigger').scrollIntoView({block:'start'})");
      await browser("screenshot", join(process.env.PI_CONSOLE_SCREENSHOTS, "autopilot-receipt.png"));
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await browser("close").catch(error => {
      if (!failure) throw error;
      t.diagnostic(`Browser cleanup failed: ${error.message}`);
    });
  }
});

test("browser shows a native reserved decision with its question and recommendation", {
  skip: process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout: 45_000
}, async t => {
  const { dir, web } = await startWeb(t);
  const list = await viewer(t, web, "list");
  await until(() => readdirSync(localSessionDirectory(dir)).some(name => name.endsWith(".json")));
  const text = "Should we review it before people pin it there? Only I get the last word here.";
  const owner = await nativeQuestionSession(t, { questions: [{ ...question, question: text }], mirrorTerminal: true, extensions: [
    pi => registerLocalSessions(pi, dir), pi => userProxy(pi, { resolveProxy: () => assert.fail("Reserved question reached inference") }),
  ] });
  setAutoMode(owner.ctx, "auto");
  owner.start();
  await owner.pending();
  const audit = await owner.waitForAudit();
  assert.equal(audit.receipt, "manual");
  assert.equal(audit.reason, "Decision requires the user");
  const { row } = await until(() => list.frames.find(f => f.row?.sessionId === owner.manager.getSessionId()));
  const config = join(dir, "browser.json");
  writeFileSync(config, "{}");
  const browser = async (...args) => (await promisify(execFile)("agent-browser",
    ["--config", config, "--session", `manual-proxy-review-${process.pid}`, ...args], { timeout: 12000 })).stdout.trim();
  const url = new URL(web.url);
  let failure;
  try {
    await browser("open", `${url.origin}/sessions/local-${row.id}${url.hash}`);
    await browser("wait", "--text", "Conversation");
    await browser("find", "role", "button", "click", "--name", "Conversation", "--exact");
    await browser("wait", "--text", "Manual review");
    await browser("find", "role", "button", "click", "--name", "ask_user_question Pending Manual review", "--exact");
    const panel = await browser("get", "text", ".chat-tool-panel");
    assert.ok(panel.includes(text), panel);
    assert.match(panel, /Keyset \(Recommended\) \(recommended\)/);
    assert.match(panel, /Decision requires the user/);
    owner.assertPending();
    await owner.manualAnswer();
    const { result } = await owner.finish([{ questionIndex: 0, kind: "option", answer: "Offset" }]);
    assert.equal(result.details.userProxy, undefined);
    await browser("wait", ".chat-tool-status[data-status=Done]");
    const answered = await browser("get", "text", ".chat-tool-panel");
    assert.match(answered, /Output[\s\S]*Offset/);
    assert.doesNotMatch(answered, /Decision requires the user/);
    assert.doesNotMatch(await browser("get", "text", ".chat-tool-trigger"), /Autopilot|Manual review/);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await browser("close").catch(error => {
      if (!failure) throw error;
      t.diagnostic(`Browser cleanup failed: ${error.message}`);
    });
  }
});
