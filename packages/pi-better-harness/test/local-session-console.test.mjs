import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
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
  registerLocalSessions({ on(event, cb) { events.set(event, cb); }, sendUserMessage(text) { sent.push(text); } }, dir);
  events.get("session_start")({}, { mode: "tui", hasUI: true, cwd: dir, isIdle: () => true,
    ui:{setWidget(_id,factory){factory?.(tui);}}, sessionManager: {
    getSessionName: () => { nameReads++; return name; },
    getBranch: () => assert.fail("Conversation must not enumerate the whole branch"),
    getLeafEntry: () => { entryReads++; return leaf; },
    getEntry: id => { entryReads++; return history.get(id); }
  } });
  t.after(() => events.get("session_shutdown")());
  return {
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

async function viewer(t, web, focus) {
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
  send({ token: web.token, focus });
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

function proxySession(t, dir) {
  const events = createEventBus(), hooks = new Map(), sent = [];
  const manager = SessionManager.inMemory(dir);
  registerLocalSessions({ events, on: (event, cb) => hooks.set(event, cb), sendUserMessage: text => sent.push(text) }, dir);
  const request = manager.appendMessage({ role: "user", content: "Check the cache policy." });
  const question = { header: "Cache", question: "Which checks should run?", multiSelect: true, recommendedIndex: 0,
    options: [{ label: "Cache test", description: "Checks the hit path" }, { label: "Unit tests", description: "Checks error handling" }] };
  const call = id => ({ type: "toolCall", id, name: "ask_user_question", arguments: { questions: [question] } });
  manager.appendMessage({ role: "assistant", content: [call("shadow-call"), call("auto-call"), call("prefix-call")] });
  hooks.get("session_start")({}, { mode: "tui", hasUI: true, cwd: dir, sessionManager: manager,
    isIdle: () => false, ui: {} });
  t.after(() => hooks.get("session_shutdown")());
  return {
    manager, sent,
    review(overrides = {}) {
      manager.appendCustomEntry("harness-user-proxy", {
        source: "User Proxy", mode: "shadow", scope: "session", model: "fixture/proxy", thinking: "low",
        roleRevision: "role-42", settingsRevision: "settings-7", toolCallId: "shadow-call", questions: [question],
        decision: { disposition: "select_alternative", rationale: "Both paths changed.", evidence: ["test/cache.test.ts"],
          answers: [{ questionIndex: 0, optionIndexes: [0, 1], text: "Check the warm cache too." }] },
        receipt: "shadow", at: 1_800_000_000_000, ...overrides
      });
      events.emit("harness-user-proxy:recorded", { sessionId: manager.getSessionId() });
    },
    result(toolCallId, text, details) {
      const message = { role: "toolResult", toolName: "ask_user_question", toolCallId, isError: false,
        content: [{ type: "text", text }], details };
      hooks.get("message_end")({ message });
      manager.appendMessage(message);
    },
    branchAway() { manager.branch(request); hooks.get("session_tree")(); }
  };
}

test("conversation reviews native User Proxy decisions without changing question results or branch scope", async t => {
  const { dir, web } = await startWeb(t);
  const list = await viewer(t, web, "list");
  await until(() => readdirSync(localSessionDirectory(dir)).some(name => name.endsWith(".json")));
  const owner = proxySession(t, dir);
  const { row } = await until(() => list.frames.find(f => f.row?.sessionId === owner.manager.getSessionId()));
  const detail = await viewer(t, web, row.id);
  detail.send({ type: "view", view: "conversation" });
  await until(() => detail.frames.find(f => f.entries?.some(entry => entry.status === "Pending")));

  owner.review();
  const proposed = await until(() => detail.frames.find(f => f.entries?.some(entry => entry.mode === "shadow")));
  const review = proposed.entries.at(-1);
  assert.equal(review.role, "user-proxy");
  assert.equal(review.receipt, "shadow");
  const fields = Object.fromEntries(review.fields);
  assert.deepEqual([fields.Scope, fields.Model, fields.Thinking, fields["Role revision"], fields["Settings revision"]],
    ["session", "fixture/proxy", "low", "role-42", "settings-7"]);
  assert.match(fields["Question 1 (multiple selections)"], /Which checks should run\?\n1\. Cache test \(recommended\)\nChecks the hit path/);
  assert.equal(fields["Answer to question 1"], "1. Cache test\n2. Unit tests\nCheck the warm cache too.");
  assert.equal(fields.Rationale, "Both paths changed.");
  assert.equal(fields.Evidence, "test/cache.test.ts");
  assert.deepEqual(proposed.entries.filter(entry => entry.role === "tool").map(entry => entry.status), ["Pending", "Pending", "Pending"]);

  owner.result("shadow-call", "Manually selected Unit tests");
  owner.result("auto-call", "Selected Cache test", { userProxy: { source: "User Proxy" }, private: "omit this detail" });
  const prefixed = "User Proxy (select_alternative). Advice within existing scope only. No human consent or permission granted. Selected Unit tests";
  owner.result("prefix-call", prefixed);
  owner.review({ mode: "auto", toolCallId: "auto-call", receipt: "delivered", decision: {
    disposition: "accept_recommendation", evidence: ["\u0000".repeat(60000)]
  } });
  owner.review({ mode: "auto", toolCallId: "prefix-call", receipt: "manual", reason: "Model unavailable",
    scope: undefined, model: undefined, thinking: undefined, decision: undefined, questions: undefined });
  const answered = await until(() => detail.frames.find(f => f.entries?.some(entry => entry.receipt === "manual")));
  assert.deepEqual(answered.entries.filter(entry => entry.role === "tool").map(({ output, source }) => [output, source]), [
    ["Manually selected Unit tests", undefined], ["Selected Cache test", "User Proxy"], [prefixed, "User Proxy"]
  ]);
  assert.deepEqual(answered.entries.at(-1).fields.find(([label]) => label === "Fallback reason"), ["Fallback reason", "Model unavailable"]);
  assert.equal(answered.entries.find(entry => entry.receipt === "delivered").clipped, true);
  assert.ok(!JSON.stringify(answered).includes("omit this detail"));

  const frames = detail.frames.length;
  owner.branchAway();
  const otherBranch = await until(() => detail.frames.slice(frames).find(f => f.type === "conversation"));
  assert.deepEqual(otherBranch.entries.map(entry => entry.role), ["user"]);
  assert.deepEqual(owner.sent, []);
});

test("browser opens a live Shadow review while the question is still pending", {
  skip: process.env.PI_CONSOLE_BROWSER_ACCEPTANCE !== "1", timeout: 45_000
}, async t => {
  const { dir, web } = await startWeb(t);
  const list = await viewer(t, web, "list");
  await until(() => readdirSync(localSessionDirectory(dir)).some(name => name.endsWith(".json")));
  const owner = proxySession(t, dir);
  const { row } = await until(() => list.frames.find(f => f.row?.sessionId === owner.manager.getSessionId()));
  const config = join(dir, "browser.json");
  writeFileSync(config, "{}");
  const browser = async (...args) => (await promisify(execFile)("agent-browser",
    ["--config", config, "--session", `proxy-review-${process.pid}`, ...args], { timeout: 12000 })).stdout.trim();
  const url = new URL(web.url);
  let failure;
  try {
    await browser("open", `${url.origin}/sessions/local-${row.id}${url.hash}`);
    await browser("find", "role", "button", "click", "--name", "Conversation", "--exact");
    await browser("wait", ".chat-tool-status[data-status=Pending]");
    owner.review();
    await browser("wait", ".chat-proxy button");
    await browser("find", "role", "button", "click", "--name", "User Proxy Shadow Proposal only", "--exact");
    await browser("wait", "--text", "Cache test (recommended)");
    await browser("wait", "--text", "Both paths changed.");
    await browser("wait", "--text", "role-42");
    assert.equal(await browser("eval", "document.querySelector('[data-role=user] h3')?.textContent"), '"You"');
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
