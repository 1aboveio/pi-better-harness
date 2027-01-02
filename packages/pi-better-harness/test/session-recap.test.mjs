import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import installGoal from "pi-better-goal/src/index.ts";
import { sessionIdleEvent } from "pi-better-goal/src/types.ts";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomEditor, SessionManager } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, getKeybindings, KeybindingsManager, setKeybindings, stripTerminalSequences, TuiAltScreen, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import recapExtension from "../extensions/recap/index.ts";
import { previewSuggestion } from "../extensions/recap/preview.ts";
import { resolveProxy } from "../extensions/user-proxy/model.ts";
import { DEFAULT_PROMPT, ENTRY, latestAnswer, parseSummary, summarize } from "../extensions/recap/summary.ts";

const reply = { recap: "PR merged. Local Pi still uses 0.51.3.", next: "Verify the staged install." };
const tick = () => new Promise((resolve) => setImmediate(resolve));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-recap-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  const sessionManager = SessionManager.inMemory();
  const requests = [],
    settings = new Map(),
    handlers = new Map(),
    commands = new Map();
  const renderers = new Map(), bus = new EventEmitter(),
    updates = [],
    notices = [];
  let editorResult,
    editorInitial,
    response = Promise.resolve(fauxAssistantMessage(JSON.stringify(reply)));
  const model = { provider: "test", id: "physical" };
  const ctx = {
    cwd: dir,
    mode: "tui",
    hasUI: true,
    sessionManager,
    isIdle: () => true,
    hasPendingMessages: () => false,
    modelRegistry: {
      find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
      streamSimple(model, context, options) {
        requests.push({ model, context, options });
        return { result: () => response };
      },
    },
    ui: {
      setWidget: key => assert.notEqual(key, ENTRY, "Recap belongs in the transcript"),
      notify: (...args) => notices.push(args),
      editor: async (_title, value) => {
        editorInitial = value;
        return editorResult;
      },
    },
  };
  const fire = (name, event = {}) => handlers.get(name)?.(event, ctx);
  const pi = {
    on: (name, fn) => handlers.set(name, fn),
    registerCommand: (name, cmd) => commands.set(name, cmd),
    registerEntryRenderer: (type, renderer) => renderers.set(type, renderer),
    appendEntry: (key, data) => {
      updates.push(data);
      sessionManager.appendCustomEntry(key, data);
    },
    events: {
      on: (key, handler) => { bus.on(key, handler); return () => bus.off(key, handler); },
      emit: (key, data) => {
        bus.emit(key, data);
        if (key === "harness-settings:register") settings.set(data.id, data);
      },
    },
  };
  const start = () => {
    recapExtension(pi);
    fire("session_start");
  };
  start();
  function answer(question = "Ship", text = "PR merged.") {
    fire("agent_start");
    sessionManager.appendMessage({ role: "user", content: question, timestamp: 1 });
    const message = { ...fauxAssistantMessage(text), provider: model.provider, model: model.id };
    const id = sessionManager.appendMessage(message);
    fire("agent_end", { messages: [message] });
    return id;
  }
  return {
    ctx,
    sessionManager,
    fire,
    answer,
    requests,
    bus, pi,
    rendered(expanded = false, width = 80) {
      const result = [];
      for (const entry of sessionManager.getBranch()) {
        if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
        const render = renderers.get(ENTRY);
        const component = render(entry, { expanded }, { fg: (_, text) => text, italic: text => text, bold: text => text });
        if (component) result.push(...component.render(width).map(line => line.trimEnd()));
      }
      return result;
    },
    updates,
    notices,
    settings,
    start,
    switchTo: (value) => settings.get("session-recap").change(value, ctx),
    async edit(value) {
      editorResult = value;
      await settings.get("recap-prompt").open(ctx);
      return editorInitial;
    },
    respond(value) {
      response = value;
    },
  };
}

test("settings edit, cancel and restore the auxiliary prompt without changing foreground context", async (t) => {
  const f = fixture(t);
  f.answer();
  f.fire("agent_settled");
  assert.equal(f.requests.length, 0);
  assert.equal(await f.edit("Use Chinese."), DEFAULT_PROMPT);
  assert.equal(await f.edit(undefined), "Use Chinese.");
  f.switchTo("On");
  f.start();
  assert.equal(f.settings.get("session-recap").get(), "On");
  const id = f.answer();
  const before = f.sessionManager.buildSessionContext();
  f.fire("agent_settled");
  f.fire("agent_settled");
  await tick();
  assert.equal(f.requests.length, 1);
  assert.match(f.requests[0].context.systemPrompt, /Use Chinese\./);
  assert.equal(f.requests[0].context.tools, undefined);
  assert.notEqual(f.requests[0].options.sessionId, f.sessionManager.getSessionId());
  assert.deepEqual(f.sessionManager.buildSessionContext(), before);
  assert.equal(f.updates[0].sourceId, id);
  assert.equal(f.updates[0].next, reply.next);
  assert.ok(f.rendered().some(line => line.includes(reply.recap)));
  f.start();
  assert.ok(f.rendered().some(line => line.includes(reply.recap)));
  assert.equal(f.requests.length, 1);
  assert.equal(await f.edit(""), "Use Chinese.");
  assert.equal(await f.edit(undefined), DEFAULT_PROMPT);
  f.answer();
  f.fire("agent_settled");
  await tick();
  assert.ok(f.requests[1].context.systemPrompt.includes(DEFAULT_PROMPT));
  assert.notEqual(f.requests[1].options.sessionId, f.requests[0].options.sessionId);
  f.switchTo("Off");
  assert.deepEqual(f.rendered(), Array(2).fill(["↳ Recap: " + reply.recap, "         Next: " + reply.next]).flat());
  assert.deepEqual(f.rendered(true), f.rendered());
});

test("the transcript keeps the recap without saving or replaying the input preview", async t => {
  const f = fixture(t);
  f.switchTo("On");
  const recap = "数据服务已部署。";
  const suggestion = "能帮我看看 Airflow 里最新一次任务是否成功吗？";
  f.respond(Promise.resolve(fauxAssistantMessage(JSON.stringify({ recap, suggestion }))));
  f.answer("部署数据服务，上游用 Airflow 调度。", recap);
  const before = f.sessionManager.buildSessionContext();
  f.fire("agent_settled");
  await tick();
  assert.ok(!Object.hasOwn(f.updates[0], "suggestion"));
  assert.deepEqual(f.rendered(), ["↳ Recap: " + recap]);
  assert.deepEqual(f.sessionManager.buildSessionContext(), before);
  f.start();
  assert.deepEqual(f.rendered(), ["↳ Recap: " + recap]);
  assert.equal(f.requests.length, 1);
});

function editorFixture() {
  let widget;
  const tui = { terminal: { rows: 24 }, requestRender() {}, getFocusedComponent: () => editor, hasOverlay: () => false };
  const editor = new CustomEditor(tui, { borderColor: s => s }, getKeybindings());
  editor.focused = true;
  editor.onEscape = () => {};
  const ui = {
    theme: { fg: (color, text) => color === "dim" ? `\x1b[2m${text}\x1b[22m` : text, inverse: text => text },
    getEditorText: () => editor.getText(),
    setWidget(_key, factory) { widget?.dispose?.(); widget = factory?.(tui); },
  };
  const ctx = { ui, isIdle: () => true, hasPendingMessages: () => false };
  return { editor, tui, ui, ctx, widget: () => widget, offer: text => previewSuggestion(ctx, text) };
}

function fullscreenFixture(t, { copyOnSelect = true, host = tui => tui } = {}) {
  let input, current;
  const noop = () => {};
  const terminal = {
    columns: 80, rows: 14, start(handler) { input = handler; }, stop: noop, write: noop,
    hideCursor: noop, showCursor: noop, moveBy: noop, clearLine: noop, clearFromCursor: noop, clearScreen: noop,
  };
  const copies = [];
  const tui = new TuiAltScreen(terminal, false, undefined, {
    copyOnSelect,
    copySelection: async text => { copies.push(text); return true; },
  });
  const extensionTui = host(tui);
  const { editor, ctx } = editorFixture();
  ctx.ui.setWidget = (_, factory) => {
    if (current) { current.dispose(); tui.removeChild(current); }
    current = factory?.(extensionTui);
    if (current) tui.addChild(current);
  };
  tui.addChild(editor);
  tui.setFocus(editor);
  tui.start();
  t.after(() => { current?.dispose(); tui.stop(); });
  const sent = [];
  const offer = (question, review) => previewSuggestion(ctx, question, review, () => sent.push(question));
  const screen = () => { tui.renderNow(); return tui.getScreenLines().map(stripTerminalSequences); };
  const locate = text => {
    const lines = screen();
    const y = lines.findIndex(line => line.includes(text));
    assert.ok(y >= 0, `Missing ${text} in ${lines.join("\n")}`);
    return { x: visibleWidth(lines[y].slice(0, lines[y].indexOf(text))) + 1, y: y + 1 };
  };
  const press = ({ x, y }) => input(`\x1b[<0;${x};${y}M`);
  const drag = ({ x, y }) => input(`\x1b[<32;${x};${y}M`);
  const release = ({ x, y }) => input(`\x1b[<0;${x};${y}m`);
  const click = point => { press(point); release(point); };
  return { copies, sent, offer, screen, locate, press, drag, release, click, input, copy: () => tui.copyActiveSelectionToClipboard() };
}

test("a pending hint waits for a drag to start and recovers when the terminal cancels the press", async t => {
  const f = fullscreenFixture(t);
  const pending = Promise.withResolvers();
  const question = "Check deployment?";
  f.offer(question, () => pending.promise);
  const word = f.locate("deployment");
  f.press(word);
  pending.resolve(true);
  await tick();
  assert.equal(f.screen()[word.y - 1].trim(), `${question}  [ Send ]`);
  f.input("\x1b[O"); // Focus out cancels the drag without sending a release to the editor.
  f.input("\x1b[I");
  assert.equal(f.screen()[word.y - 1].trim(), `Recommended · ${question}  [ Send ]`);
  assert.deepEqual(f.copies, []);
  assert.deepEqual(f.sent, []);
});

for (const [adopt, hint] of [[true, "Recommended"], [false, "Review first"]]) {
  for (const gesture of ["double-click", "triple-click", "drag"]) {
    for (const copyOnSelect of [false, true]) {
      const timing = copyOnSelect ? "before release" : "before manual copy";
      test(`${gesture} keeps the original text when ${hint} arrives ${timing}`, async t => {
        const f = fullscreenFixture(t, { copyOnSelect });
        const pending = Promise.withResolvers();
        const question = "Check deployment?";
        let reviews = 0;
        f.offer(question, () => { reviews++; return pending.promise; });
        const word = f.locate("deployment");
        await tick();
        assert.equal(reviews, 1);
        const middle = { x: word.x + 4, y: word.y };
        const end = gesture === "drag" ? { x: word.x + 9, y: word.y } : middle;
        if (gesture === "drag") {
          f.press(word);
          f.drag(end);
        } else {
          f.click(middle);
          if (gesture === "triple-click") f.click(middle);
          f.press(middle);
        }
        if (!copyOnSelect) f.release(end);
        f.screen();
        pending.resolve(adopt);
        await tick();
        const during = f.screen();
        if (copyOnSelect) f.release(end);
        else {
          assert.deepEqual(f.copies, []);
          assert.equal(await f.copy(), true);
        }
        const selected = gesture === "triple-click" ? question : "deployment";
        // The second click in a triple-click already copied the word in auto mode.
        assert.deepEqual(f.copies, copyOnSelect && gesture === "triple-click" ? ["deployment", selected] : [selected]);
        assert.equal(during[word.y - 1].trim(), `${question}  [ Send ]`);
        assert.equal(f.screen()[word.y - 1].trim(), `${question}  [ Send ]`);
        assert.deepEqual(f.sent, []);
        f.click({ x: 75, y: word.y });
        assert.equal(f.screen()[word.y - 1].trim(), `${hint} · ${question}  [ Send ]`);
        assert.equal(reviews, 1);
        f.click(f.locate("Send"));
        assert.deepEqual(f.sent, [question]);
      });
    }
  }
}

test("triple-click copies just the suggestion through Pi's native selection path", t => {
  const f = fullscreenFixture(t);
  const question = "Fix quoting & retry";
  f.offer(question);
  const word = f.locate("quoting");
  f.click(word);
  f.click(word);
  f.click(word);
  assert.deepEqual(f.copies, ["quoting", question]);
  assert.deepEqual(f.sent, []);
});

test("triple-click preserves the suggestion for manual copy when auto-copy is off", async t => {
  const f = fullscreenFixture(t, { copyOnSelect: false });
  const question = "检查 deployment 吗？";
  f.offer(question);
  const word = f.locate("deployment");
  f.click(word);
  f.click(word);
  f.click(word);
  assert.deepEqual(f.copies, []);
  await f.copy();
  assert.deepEqual(f.copies, [question]);
  assert.deepEqual(f.sent, []);
});

for (const copyOnSelect of [true, false]) test(`triple-click keeps inherited selection coordinates (auto-copy ${copyOnSelect})`, async t => {
  const f = fullscreenFixture(t, {
    copyOnSelect,
    host: tui => new Proxy(tui, {
      get(target, key) {
        const value = target[key];
        if (value && (key === "selectionAnchor" || key === "selectionFocus")) {
          return Object.create(value, { row: { get: () => value.row } });
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  const question = "检查 deployment 吗？";
  f.offer(question);
  const word = f.locate("deployment");
  f.click(word);
  f.click(word);
  f.click(word);
  if (!copyOnSelect) {
    assert.deepEqual(f.copies, []);
    assert.equal(await f.copy(), true);
  }
  assert.deepEqual(f.copies, copyOnSelect ? ["deployment", question] : [question]);
  assert.deepEqual(f.sent, []);
});

for (const failure of ["throw", "throw after write", "reject", "return false"]) {
  test(`clipboard ${failure} keeps the selected suggestion without retrying the whole line`, async t => {
    let attempts = 0;
    const f = fullscreenFixture(t, {
      host: tui => new Proxy(tui, {
        get(target, key) {
          if (key === "copyActiveSelectionToClipboard") return () => {
            attempts++;
            if (failure === "throw after write") void target.copyActiveSelectionToClipboard();
            if (failure === "reject") return Promise.reject(new Error("clipboard unavailable"));
            if (failure === "return false") return Promise.resolve(false);
            throw new Error("clipboard unavailable");
          };
          const value = target[key];
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    });
    const question = "Check deployment?";
    f.offer(question);
    const word = f.locate("deployment");
    f.click(word);
    f.click(word);
    f.click(word);
    await tick();
    assert.equal(attempts, 1);
    const expected = failure === "throw after write" ? ["deployment", question] : ["deployment"];
    assert.deepEqual(f.copies, expected);
    assert.equal(await f.copy(), true);
    assert.deepEqual(f.copies, [...expected, question]);
    assert.deepEqual(f.sent, []);
    f.click(f.locate("Send"));
    assert.deepEqual(f.sent, [question]);
  });
}

// Only the extension sees the incompatible interface. Pi still owns mouse
// dispatch, the native selection and clipboard delivery.
for (const [scenario, overrides, set, copyOnSelect = true] of [
  ["missing selection field", { selectionGranularity: undefined }],
  ["changed point format", { selectionAnchor: { row: 1 }, selectionFocus: { row: 1 } }],
  ["changed clipboard method", { copyActiveSelectionToClipboard: true }],
  ["clipboard method getter throws", { get copyActiveSelectionToClipboard() { throw new Error("unavailable"); } }],
  ["unknown copy preference", { getCopyOnSelect: () => "off" }],
  ["unavailable selection getter", { get selectionAnchor() { throw new Error("unavailable"); } }],
  ["read-only focus", {}, (target, key, value) => key !== "selectionFocus" && Reflect.set(target, key, value)],
  ["read-only press state", {}, (target, key, value) => key !== "selectionPressActive" && Reflect.set(target, key, value)],
  ["ignored anchor write with manual copy", {}, (target, key, value) => key === "selectionAnchor" || Reflect.set(target, key, value), false],
  ["row lost while narrowing selection", {}, (target, key, value) => {
    if (key === "selectionAnchor" && value.col !== 0) return Reflect.set(target, key, { col: value.col });
    return Reflect.set(target, key, value);
  }],
]) test(`incompatible Pi host falls back to native line selection: ${scenario}`, async t => {
  const f = fullscreenFixture(t, {
    copyOnSelect,
    host: tui => new Proxy(tui, {
      get(target, key) {
        if (Object.hasOwn(overrides, key)) return overrides[key];
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
      set,
    }),
  });
  const question = "Check deployment?";
  f.offer(question);
  const nativeLine = f.screen().find(line => line.includes(question)).trimEnd();
  assert.ok(nativeLine.endsWith("[ Send ]"));
  const word = f.locate("deployment");
  f.click(word);
  f.click(word);
  f.click(word);
  if (!copyOnSelect) {
    assert.deepEqual(f.copies, []);
    await f.copy();
  }
  assert.deepEqual(f.copies, copyOnSelect ? ["deployment", nativeLine] : [nativeLine]);
  assert.deepEqual(f.sent, []);
  f.click(f.locate("Send"));
  assert.deepEqual(f.sent, [question]);
});

test("clipped suggestions retain native word and line selection without Send", t => {
  const f = fullscreenFixture(t);
  f.offer("Check " + "deployment ".repeat(22) + "?");
  const visible = f.screen().find(line => line.includes("deployment")).trim();
  assert.ok(visible.endsWith("…"));
  const firstLetter = f.locate("deployment");
  f.click(firstLetter);
  f.click(firstLetter);
  assert.deepEqual(f.copies, ["deployment"]);
  f.click(firstLetter);
  assert.deepEqual(f.copies, ["deployment", visible]);
  assert.deepEqual(f.sent, []);
});

test("a burst across fast replies cannot submit the replacement suggestion", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fullscreenFixture(t);
  f.offer("Fix quoting & retry");
  const button = f.locate("Send");
  f.click(button);
  assert.deepEqual(f.sent, ["Fix quoting & retry"]);
  f.offer("Show the test case?");
  f.screen();
  for (const elapsed of [350, 301]) {
    t.mock.timers.tick(elapsed);
    f.screen();
    f.click(button);
  }
  assert.deepEqual(f.sent, ["Fix quoting & retry"]);
  t.mock.timers.tick(501);
  f.click(f.locate("Send"));
  assert.deepEqual(f.sent, ["Fix quoting & retry", "Show the test case?"]);
});

test("a mounted suggestion follows live TUI mode changes and preserves the editor", () => {
  for (const initial of ["regular", "fullscreen"]) {
    const { editor, tui, ctx, widget } = editorFixture();
    tui.mode = initial;
    const question = "Check the deployment?";
    previewSuggestion(ctx, question, undefined, () => assert.fail("stale click"));
    const preview = widget();
    for (const mode of [initial, initial === "regular" ? "fullscreen" : "regular", initial]) {
      tui.mode = mode;
      preview.invalidate();
      const rows = editor.render(80);
      const cursor = rows.find(line => line.includes(CURSOR_MARKER));
      assert.ok(cursor.includes("\x1b[2m" + question));
      assert.equal(cursor.includes("[ Send ]"), mode === "fullscreen");
      assert.deepEqual(preview.render(80), []);
      editor.setText("draft");
      assert.equal(editor.getText(), "draft");
      assert.ok(!editor.render(80).some(line => line.includes(question)));
      editor.setText("");
    }
    editor.render(80);
    preview.render(80);
    editor.handleInput("\t");
    assert.equal(editor.getText(), question);
  }
});

test("fullscreen only sends from the visible inline button in an empty editor", () => {
  const { editor, tui, ctx, widget } = editorFixture();
  tui.mode = "fullscreen";
  const question = "检查一下 CSV quoting 的测试？";
  const sent = [];
  const original = editor.handleMouse;
  editor.setText("draft");
  previewSuggestion(ctx, question, undefined, () => sent.push(question));
  const render = () => editor.render(60).map(stripTerminalSequences);
  assert.ok(!render().some(line => line.includes(question) || line.includes("[ Send ]")));
  editor.setText("");
  const rows = render();
  assert.equal(rows.length, 3);
  assert.equal(rows[1].trim(), question + "  [ Send ]");
  const start = visibleWidth(rows[1].split("[")[0]);
  const mouse = (type, x = start, extra) => editor.handleMouse({ type, x, y: 1, width: 60, button: "left", ...extra });
  const click = x => { mouse("press", x); mouse("release", x); mouse("click", x); };
  click(start - 1);
  click(start + 8);
  mouse("press", start, { shift: true });
  mouse("click");
  mouse("press");
  widget().invalidate();
  render();
  mouse("click");
  mouse("press");
  tui.hasOverlay = () => true;
  mouse("click");
  tui.hasOverlay = () => false;
  ctx.hasPendingMessages = () => true;
  click(start);
  ctx.hasPendingMessages = () => false;
  mouse("press");
  editor.setText("draft");
  mouse("click");
  assert.equal(editor.getText(), "draft");
  editor.setText("");
  render();
  mouse("press");
  editor.render(40);
  render();
  mouse("click");
  assert.deepEqual(sent, []);
  mouse("press");
  render();
  mouse("click");
  assert.deepEqual(sent, [question]);
  assert.equal(widget(), undefined);
  assert.equal(editor.handleMouse, original);
});

test("Send fits exactly after two spaces or wraps to the left inside the editor", t => {
  const f = fullscreenFixture(t);
  const question = "查".repeat(34) + "?";
  f.offer(question);
  assert.ok(f.screen().some(line => line.trim() === question + "  [ Send ]"));
  f.offer(question + "!");
  const lines = f.screen();
  const row = lines.findIndex(line => line.includes(question + "!"));
  assert.equal(lines[row + 1].trimEnd(), "[ Send ]");
  assert.ok(lines[row + 2].includes("────"));
  f.click(f.locate("Send"));
  assert.deepEqual(f.sent, [question + "!"]);
});

test("fullscreen keeps an incomplete preview off the send path and Tab still fills the full question", () => {
  const { editor, tui, ctx } = editorFixture();
  tui.mode = "fullscreen";
  const question = "检查部署和数据库迁移的结果吗？".repeat(4);
  previewSuggestion(ctx, question, undefined, () => assert.fail("clipped question was submitted"));
  const wrapped = editor.render(66).map(stripTerminalSequences);
  assert.ok(wrapped.length > 3 && wrapped.at(-2).endsWith("[ Send ]"));
  assert.equal(wrapped.slice(1, -1).map(line => line.trim()).join("").replace(/\s*\[ Send \]$/, ""), question);
  for (const width of [2, 12, 26]) {
    const lines = editor.render(width);
    assert.ok(lines.every(line => visibleWidth(line) <= width && !line.includes("[ Send ]")));
    for (const type of ["press", "click"]) editor.handleMouse({ type, button: "left", x: width - 3, y: 1, width });
  }
  editor.handleInput("\t");
  assert.equal(editor.getText(), question);
});

test("recap reviews a suggestion only once it is visible, including when a draft predates the recap", async t => {
  const f = fixture(t);
  const { editor, ui, tui, widget } = editorFixture();
  Object.assign(f.ctx.ui, ui);
  f.ctx.isProjectTrusted = () => false;
  f.ctx.modelRegistry.getAvailable = () => [{ provider: "openai", id: "gpt-6-luna", reasoning: true }];
  f.switchTo("On");
  f.settings.get("review-suggestions").change("On", f.ctx);
  const suggestion = "Check deployment?";
  const offer = async () => {
    f.answer("Verify deployment.");
    f.respond(Promise.resolve(fauxAssistantMessage(JSON.stringify({ ...reply, suggestion }))));
    f.fire("agent_settled");
    f.respond(Promise.resolve(fauxAssistantMessage(JSON.stringify({ adopt: true, reason: "Check the rollout." }))));
    await tick();
  };
  const models = () => f.requests.map(request => request.model.id);
  tui.mode = "regular";
  editor.setText("Keep my draft");
  await offer();
  for (let i = 0; i < 60; i++) {
    assert.ok(!editor.render(80).some(line => line.includes(suggestion)));
    assert.deepEqual(widget().render(80), []);
  }
  await tick();
  assert.deepEqual(models(), ["physical"], "a hidden suggestion must not make a reviewer request");
  editor.setText("");
  for (let i = 0; i < 60; i++) editor.render(80);
  await tick();
  assert.deepEqual(models(), ["physical", "gpt-6-luna"]);
  assert.ok(editor.render(80).some(line => line.includes(`Recommended · ${suggestion}`)));
  tui.mode = "fullscreen";
  editor.setText("Keep my draft");
  await offer();
  assert.ok(!editor.render(80).some(line => line.includes(suggestion)));
  await tick();
  assert.deepEqual(models(), ["physical", "gpt-6-luna", "physical"]);
  assert.equal(editor.getText(), "Keep my draft");
  editor.setText("");
  for (let i = 0; i < 60; i++) editor.render(80);
  await tick();
  assert.deepEqual(models(), ["physical", "gpt-6-luna", "physical", "gpt-6-luna"]);
  assert.ok(editor.render(80).map(stripTerminalSequences).some(line => line.includes(`Recommended · ${suggestion}  [ Send ]`)));
});

test("the answering model generates suggestions and the optional reviewer only annotates the preview", async t => {
  const f = fixture(t);
  const { editor, ui } = editorFixture();
  Object.assign(f.ctx.ui, ui);
  f.ctx.isProjectTrusted = () => false;
  f.ctx.modelRegistry.getAvailable = () => ["gpt-6.3-astra", "gpt-6-luna"].map(id => ({ provider: "openai", id, reasoning: true }));
  assert.equal(resolveProxy(f.ctx).model, "openai/gpt-6.3-astra");
  assert.equal(resolveProxy(f.ctx).thinking, "low");
  const suggestion = "Check deployment?";
  f.switchTo("On");
  const offer = async (adopt = true, question = "Verify deployment.") => {
    f.answer(question);
    f.respond(Promise.resolve(fauxAssistantMessage(JSON.stringify({ ...reply, suggestion }))));
    f.fire("agent_settled");
    f.respond(Promise.resolve(fauxAssistantMessage(JSON.stringify({ adopt, reason: "Review the scope." }))));
    await tick();
    editor.render(80);
    await tick();
  };
  await offer();
  assert.equal(f.requests.length, 1);
  assert.ok(editor.render(80).some(line => line.includes(suggestion)));
  f.settings.get("review-suggestions").change("On", f.ctx);
  await offer();
  assert.deepEqual(f.requests.map(r => r.model.id), ["physical", "physical", "gpt-6-luna"]);
  const review = f.requests.at(-1);
  assert.equal(review.options.reasoning, "low");
  assert.equal(review.options.toolChoice, "none");
  assert.deepEqual(review.context.tools, []);
  assert.ok(editor.render(80).some(line => line.includes(`Recommended · ${suggestion}`)));
  assert.equal(editor.getText(), "");
  editor.handleInput("\t");
  assert.equal(editor.getText(), suggestion);
  assert.equal(f.updates.length, 2);
  assert.equal(f.requests.length, 3);
  editor.setText("");
  await offer(false);
  assert.ok(editor.render(80).some(line => line.includes(`Review first · ${suggestion}`)));
  assert.equal(editor.getText(), "");
  assert.equal(f.requests.length, 5);
  await offer(false, "Verify deployment. API key: fixture-secret");
  assert.equal(f.requests.length, 6, "credential text is not forwarded to a second model");
  assert.ok(editor.render(80).some(line => line.includes(suggestion)));
});

test("autocomplete keeps Tab while open and releases the deferred preview when closed", async () => {
  const { editor, ctx, tui } = editorFixture();
  tui.mode = "regular";
  const keys = [];
  let calls = 0;
  editor.handleInput = data => keys.push(data);
  editor.setText("/help");
  editor.isShowingAutocomplete = () => true;
  previewSuggestion(ctx, "Check deployment?", async () => { calls++; return true; }, () => {});
  editor.render(80);
  editor.handleInput("\t");
  assert.deepEqual(keys, ["\t"]);
  editor.setText("");
  editor.render(80);
  await tick();
  assert.equal(calls, 0);
  editor.isShowingAutocomplete = () => false;
  assert.ok(editor.render(80).some(line => line.includes("Check deployment?")));
  await tick();
  assert.equal(calls, 1);
  editor.render(80);
  editor.handleInput("\t");
  assert.equal(editor.getText(), "Check deployment?");
});

test("a session switch aborts an in-flight review and drops its late answer", async t => {
  const f = fixture(t);
  const { editor, ui, tui } = editorFixture();
  tui.mode = "regular";
  Object.assign(f.ctx.ui, ui);
  f.ctx.isProjectTrusted = () => false;
  f.ctx.modelRegistry.getAvailable = () => [{ provider: "openai", id: "gpt-6-luna", reasoning: true }];
  f.switchTo("On");
  f.settings.get("review-suggestions").change("On", f.ctx);
  const pending = Promise.withResolvers();
  f.answer("Verify deployment.");
  f.respond(Promise.resolve(fauxAssistantMessage(JSON.stringify({ ...reply, suggestion: "Check deployment?" }))));
  f.fire("agent_settled");
  f.respond(pending.promise);
  await tick();
  editor.render(80);
  await tick();
  const review = f.requests.at(-1);
  assert.equal(review.model.id, "gpt-6-luna");
  assert.equal(review.options.signal.aborted, false);
  f.fire("session_shutdown", { reason: "switch" });
  assert.equal(review.options.signal.aborted, true);
  f.ctx.sessionManager = SessionManager.inMemory();
  f.fire("session_start", { reason: "switch" });
  editor.setText("New session draft");
  const renders = t.mock.method(tui, "requestRender");
  pending.resolve(fauxAssistantMessage(JSON.stringify({ adopt: true, reason: "Late approval" })));
  await tick();
  assert.equal(editor.getText(), "New session draft");
  assert.equal(renders.mock.callCount(), 0);
  editor.setText("");
  assert.ok(!editor.render(80).some(line => line.includes("Check deployment?")));
});

test("a draft or dismissal before the queued review runs prevents the request", async () => {
  const { editor, ctx, tui } = editorFixture();
  tui.mode = "regular";
  let calls = 0;
  const dismiss = previewSuggestion(ctx, "Check deployment?", async () => { calls++; return true; }, () => {});
  editor.render(80);
  editor.setText("Keep my draft");
  await tick();
  assert.equal(calls, 0);
  editor.setText("");
  editor.render(80);
  dismiss();
  await tick();
  assert.equal(calls, 0);
});

test("a late review cannot replace a draft or alter the suggestion inserted by Tab", async () => {
  const { editor, ui } = editorFixture();
  const pending = Promise.withResolvers();
  let signal;
  const ctx = { ui, isIdle: () => true, hasPendingMessages: () => false };
  previewSuggestion(ctx, "Check deployment?", s => { signal = s; return pending.promise; });
  editor.render(80);
  await tick();
  editor.setText("My draft");
  assert.ok(signal.aborted);
  pending.resolve(false);
  await tick();
  assert.equal(editor.getText(), "My draft");
  editor.setText("");
  assert.ok(!editor.render(80).some(line => line.includes("Review first")));
  editor.handleInput("\t");
  assert.equal(editor.getText(), "Check deployment?");
});

test("Ctrl+C restores the dim preview and Tab fills the entire suggestion again", t => {
  const bindings = getKeybindings();
  t.after(() => setKeybindings(bindings));
  setKeybindings(new KeybindingsManager({ ...TUI_KEYBINDINGS, "app.clear": { defaultKeys: "ctrl+c" } }));
  const { editor, offer } = editorFixture();
  editor.onAction("app.clear", () => editor.setText(""));
  const suggestion = "可以检查一下订单服务还有哪些迁移未执行吗？";
  const original = editor.render(18);
  offer(suggestion);
  const lines = editor.render(18);
  assert.equal(lines.length, original.length);
  assert.ok(lines.every(line => visibleWidth(line) <= 18));
  assert.match(lines.find(line => line.includes(CURSOR_MARKER)), /\x1b\[2m可以.*…/);
  assert.equal(editor.getText(), "");
  editor.handleInput("\t");
  assert.equal(editor.getText(), suggestion);
  editor.handleInput("\x03");
  assert.equal(editor.getText(), "");
  assert.deepEqual(editor.render(18), lines);
  editor.handleInput("\t");
  assert.equal(editor.getText(), suggestion);
});

test("submitting a Tab draft retires the suggestion before Pi starts the next turn", () => {
  const { editor, offer } = editorFixture();
  const suggestion = "Check deployment?";
  const submitted = [];
  editor.onSubmit = text => {
    if (!text) return;
    submitted.push(text);
    assert.ok(!editor.render(80).some(line => line.includes(suggestion)));
  };
  offer(suggestion);
  editor.handleInput("\r");
  assert.ok(editor.render(80).some(line => line.includes(suggestion)));
  editor.handleInput("\t");
  editor.handleInput("\r");
  assert.deepEqual(submitted, [suggestion]);
  editor.handleInput("\t");
  assert.equal(editor.getText(), "");
});

test("a user binding for Tab keeps its normal editor action", t => {
  const original = getKeybindings();
  t.after(() => setKeybindings(original));
  const definitions = { ...TUI_KEYBINDINGS, "app.model.select": { defaultKeys: "ctrl+l" } };
  for (const bindings of [{ "app.model.select": "tab" }, { "app.model.select": "tab", "tui.input.tab": "ctrl+space" }]) {
    setKeybindings(new KeybindingsManager(definitions, bindings));
    const { editor, offer } = editorFixture();
    let opened = 0;
    editor.onAction("app.model.select", () => opened++);
    offer("Can you check deployment status?");
    editor.render(80);
    editor.handleInput("\t");
    assert.equal(opened, 1);
    assert.equal(editor.getText(), "");
  }
  setKeybindings(new KeybindingsManager(definitions, { "tui.select.down": "tab" }));
  const { editor, offer } = editorFixture();
  offer("Check deployment?");
  editor.render(80);
  editor.handleInput("\t");
  assert.equal(editor.getText(), "Check deployment?", "a closed menu does not own Tab");
});

test("the editor receives a legacy Tab byte when it also matches the user's Ctrl+I undo binding", t => {
  const original = getKeybindings();
  t.after(() => setKeybindings(original));
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.editor.undo": "ctrl+i" }));
  const { editor, offer } = editorFixture();
  const keys = [];
  editor.handleInput = data => keys.push(data);
  offer("Check deployment?");
  assert.ok(editor.render(80).some(line => line.includes("Check deployment?")));
  editor.handleInput("\x09");
  assert.deepEqual(keys, ["\x09"]);
  assert.equal(editor.getText(), "");
});

test("deleting the last character restores the same preview for Tab", () => {
  const { editor, offer } = editorFixture();
  const suggestion = "Can you check the deployment?";
  const visible = () => editor.render(80).some(line => line.includes(suggestion));
  offer(suggestion);
  assert.ok(visible());
  editor.handleInput("a");
  editor.handleInput("b");
  assert.ok(!visible());
  editor.handleInput("\x7f");
  assert.equal(editor.getText(), "a");
  assert.ok(!visible());
  editor.handleInput("\x7f");
  assert.equal(editor.getText(), "");
  assert.ok(visible(), "the preview returns when the draft is empty");
  editor.handleInput("\t");
  assert.equal(editor.getText(), suggestion);
});

test("redrawing a hidden preview does not reread the draft or lose editor changes", t => {
  const { editor, offer } = editorFixture();
  const changes = [];
  editor.onChange = text => changes.push(text);
  const suggestion = "Check deployment?";
  offer(suggestion);
  const draft = "A line of text\n".repeat(100);
  editor.setText(draft);
  const reads = t.mock.method(editor, "getText");
  for (let i = 0; i < 60; i++) {
    assert.ok(!editor.render(80).some(line => line.includes(suggestion)));
  }
  assert.equal(reads.mock.callCount(), 0);
  editor.setText("");
  assert.ok(editor.render(80).some(line => line.includes(suggestion)));
  assert.deepEqual(changes, [draft, ""]);
});

test("drafts and other input owners retain Tab", () => {
  const { editor, tui, offer } = editorFixture();
  const keys = [];
  editor.handleInput = key => keys.push(key);
  const suggestion = "Can you check the deployment?";
  editor.setText("my draft");
  offer(suggestion);
  editor.handleInput("\t");
  assert.equal(editor.getText(), "my draft");
  editor.setText("");
  offer(suggestion);
  assert.ok(editor.render(80).some(line => line.includes(suggestion)));
  tui.hasOverlay = () => true;
  editor.handleInput("\t");
  tui.hasOverlay = () => false;
  editor.isShowingAutocomplete = () => true;
  editor.handleInput("\t");
  editor.isShowingAutocomplete = () => false;
  editor.setText("/help");
  assert.ok(!editor.render(80).some(line => line.includes(suggestion)));
  editor.handleInput("\t");
  assert.deepEqual(keys, Array(4).fill("\t"));
  editor.setText("");
  assert.ok(editor.render(80).some(line => line.includes(suggestion)));
  editor.handleInput("\x1b");
  assert.equal(keys.at(-1), "\x1b", "the editor handles Escape");
  assert.ok(editor.render(80).some(line => line.includes(suggestion)), "Escape keeps the restored preview");
});

test("unsafe or duplicate suggestions leave the recap and agreed step intact", () => {
  const summary = { recap: "Service deployed.", next: "Check the migration." };
  for (const suggestion of ["\u001b[2J", "a".repeat(251), "   ", null, "Check  the migration.", summary.recap, " /reload", "!run", "@file"]) {
    assert.deepEqual(parseSummary({ ...summary, suggestion }), summary);
  }
});

test("recap wraps Chinese text at terminal cell boundaries and omits an absent next step", t => {
  const f = fixture(t);
  const recap = "两项改动已合并，等待双设备测试。";
  f.sessionManager.appendCustomEntry(ENTRY, { version: 2, recap });
  for (const width of [12, 24, 80]) {
    const lines = f.rendered(false, width);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    assert.equal(lines.join("").replace(/\s+/gu, ""), "↳Recap:" + recap);
    if (width === 24) assert.ok(lines.slice(1).every(line => line.startsWith("         ")));
  }
});

test("late replies cannot write to an abandoned branch, a new run, or a disabled session", async (t) => {
  const f = fixture(t);
  f.switchTo("On");
  const base = f.sessionManager.appendCustomEntry("base", {});
  for (const reason of ["branch", "new-run", "off", "shutdown"]) {
    let finish;
    f.respond(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    f.answer();
    f.fire("agent_settled");
    const req = f.requests.at(-1);
    if (reason === "branch") {
      f.sessionManager.branch(base);
      f.fire("session_tree");
    }
    if (reason === "new-run") f.fire("agent_start");
    if (reason === "off") f.switchTo("Off");
    if (reason === "shutdown") f.fire("session_shutdown");
    assert.equal(req.options.signal.aborted, true);
    finish(fauxAssistantMessage(JSON.stringify(reply)));
    await tick();
    assert.equal(f.updates.length, 0);
    f.switchTo("On");
  }
});

test("transcript replay follows the source answer and preserves a locally saved recap without a provider", async (t) => {
  const f = fixture(t);
  f.switchTo("On");
  const base = f.sessionManager.appendCustomEntry(ENTRY, { version: 1, recap: "Legacy turn widget" });
  assert.deepEqual(f.rendered(), [], "old widget entries lack verified idle evidence");
  f.answer();
  f.fire("agent_settled");
  await tick();
  const leaf = f.sessionManager.getLeafId();
  f.sessionManager.branch(base);
  f.fire("session_tree");
  assert.equal(f.rendered().length, 0);
  delete f.ctx.modelRegistry.streamSimple;
  f.sessionManager.branch(leaf);
  f.fire("session_tree");
  assert.ok(f.rendered().some(line => line.includes(reply.recap)));
  f.answer();
  f.fire("agent_settled");
  await tick();
  assert.equal(f.requests.length, 1);
});

test("skips busy, aborted and noninteractive settlements; rejected or malformed output never produces a panel", async (t) => {
  const f = fixture(t);
  f.switchTo("On");
  f.answer();
  f.fire("agent_settled", { aborted: true });
  f.ctx.hasPendingMessages = () => true;
  f.answer();
  f.fire("agent_settled");
  f.ctx.hasPendingMessages = () => false;
  for (const mode of ["rpc", "json", "print"]) {
    f.ctx.mode = mode;
    f.answer();
    f.fire("agent_settled");
  }
  assert.equal(f.requests.length, 0);
  f.ctx.mode = "tui";
  for (const output of ["invalid", "{}", '{"recap":"bad\\u001b[2J"}', JSON.stringify({ recap: "a".repeat(501) })]) {
    f.respond(Promise.resolve(fauxAssistantMessage(output)));
    f.answer();
    f.fire("agent_settled");
    await tick();
  }
  f.respond(Promise.reject(new Error("unavailable")));
  f.answer();
  f.fire("agent_settled");
  await tick();
  assert.equal(f.updates.length, 0);
  assert.deepEqual(parseSummary({ recap: "Done" }), { recap: "Done" });
});

test("Recap waits for both the real Goal and this session's workers, then appears once in the transcript", async (t) => {
  const f = fixture(t);
  const handlers = new Map(), commands = new Map();
  installGoal({ ...f.pi,
    on(event, handler) { const group = handlers.get(event) ?? []; group.push(handler); handlers.set(event, group); },
    registerCommand: (name, command) => commands.set(name, command),
    registerTool() {}, sendMessage() {}, sendUserMessage() {},
    appendEntry: (type, data) => f.sessionManager.appendCustomEntry(type, data),
  });
  const fireGoal = async (event, data = {}) => {
    for (const handler of handlers.get(event) ?? []) await handler(data, f.ctx);
  };
  let running = true, coverage = "verified", notify;
  f.bus.emit("pi-better-goal:register-provider", {
    id: "subagents", activityVersion: 1,
    getActivity: () => ({ providerId: "subagents", coverage, nextDeadline: null,
      items: running ? [{ id: "worker", status: "running", active: true }] : [] }),
    onActivityChanged(callback) { notify = callback; return () => {}; },
  });
  await fireGoal("session_start");
  t.after(() => fireGoal("session_shutdown"));
  f.switchTo("On");
  const command = args => commands.get("goal").handler(args, f.ctx);
  await command("Ship the change");
  await fireGoal("agent_start");
  f.answer();
  f.fire("agent_settled");
  await fireGoal("agent_settled");
  assert.equal(f.requests.length, 0);
  await command("pause");
  for (let i = 0; i < 16; ++i) f.bus.emit(sessionIdleEvent("other-" + i), true);
  assert.equal(f.requests.length, 0, "a paused Goal with an active worker still waits");
  let unrelatedUpdates = 0;
  for (let i = 0; i < 16; ++i) f.bus.on(sessionIdleEvent("other-" + i), () => unrelatedUpdates++);
  coverage = "unverified"; running = false; notify(); await tick();
  assert.equal(f.requests.length, 0);
  coverage = "verified"; notify(); await tick();
  assert.equal(f.requests.length, 1);
  assert.match(f.requests[0].context.systemPrompt, /Status: paused\nReason: Goal paused\.\nOwner: You\nNext: Use \/goal resume\./);
  const savedDecision = f.sessionManager.getBranch().find(entry => entry.customType === "pi-better-session-recap")?.data.goalDecision;
  assert.equal(savedDecision?.state, "paused");
  assert.equal(savedDecision?.nextAction, "Use /goal resume.");
  assert.equal(f.updates.length, 1);
  notify(); await tick();
  assert.equal(f.requests.length, 1);

  await command("resume");
  await fireGoal("agent_start");
  f.answer();
  await fireGoal("agent_settled");
  f.fire("agent_settled");
  assert.equal(f.requests.length, 1, "an active Goal still waits with zero workers");
  await command("complete"); await tick();
  assert.match(f.requests[1].context.systemPrompt, /Status: complete\nReason: Completed by the user/);
  assert.equal(f.updates.length, 2);
  assert.equal(unrelatedUpdates, 0, "only the owning session was notified");
});

test("an interrupted, paused Goal summarizes visible progress from this exchange only", async t => {
  const f = fixture(t);
  f.switchTo("On");
  const channel = sessionIdleEvent(f.sessionManager.getSessionId());
  f.bus.on(channel + ":inspect", state => { state.idle = true; });
  f.sessionManager.appendCustomEntry("pi-better-goal", {
    kind: "set", goal: { goalId: "paused", objective: "Verify the migration", status: "paused" },
  });
  for (const progress of [undefined, "First migration check passed."]) {
    f.fire("agent_start");
    f.sessionManager.appendMessage({ role: "user", content: "Check the migration", timestamp: 1 });
    if (progress) f.sessionManager.appendMessage({
      ...fauxAssistantMessage(progress), provider: "test", model: "physical", stopReason: "toolUse",
    });
    const aborted = { ...fauxAssistantMessage(""), provider: "test", model: "physical", stopReason: "aborted" };
    f.sessionManager.appendMessage(aborted);
    f.fire("agent_end", { messages: [aborted] });
    f.fire("agent_settled", { aborted: true });
    await tick();
    assert.equal(f.requests.length, progress ? 1 : 0);
  }
  assert.match(f.requests[0].context.systemPrompt, /turn was interrupted/);
  assert.match(f.requests[0].context.messages[0].content, /First migration check passed/);
});

test("work resuming during generation drops the late summary and waits for the next idle transition", async (t) => {
  const f = fixture(t);
  const channel = sessionIdleEvent(f.sessionManager.getSessionId());
  let idle = true, finish;
  f.bus.on(channel + ":inspect", state => { state.idle = idle; });
  f.switchTo("On");
  f.respond(new Promise(resolve => { finish = resolve; }));
  f.answer(); f.fire("agent_settled");
  idle = false; f.bus.emit(channel, idle);
  assert.equal(f.requests[0].options.signal.aborted, true);
  finish(fauxAssistantMessage(JSON.stringify(reply))); await tick();
  assert.equal(f.updates.length, 0);
  f.respond(Promise.resolve(fauxAssistantMessage(JSON.stringify(reply))));
  idle = true; f.bus.emit(channel, idle); await tick();
  assert.equal(f.updates.length, 1);
  assert.equal(f.bus.listenerCount(channel), 0);
});

test("a completed summary waits through unconfirmed activity without another model request", async t => {
  const f = fixture(t);
  const channel = sessionIdleEvent(f.sessionManager.getSessionId());
  let idle = true, finish;
  f.bus.on(channel + ":inspect", state => { state.idle = idle; });
  f.switchTo("On");
  f.respond(new Promise(resolve => { finish = resolve; }));
  f.answer(); f.fire("agent_settled");
  idle = "checking"; f.bus.emit(channel, idle);
  finish(fauxAssistantMessage(JSON.stringify(reply))); await tick();
  assert.equal(f.requests[0].options.signal.aborted, false);
  assert.equal(f.updates.length, 0);
  idle = true; f.bus.emit(channel, idle);
  assert.equal(f.requests.length, 1);
  assert.equal(f.updates.length, 1);
});

test("the configured provider retains foreground inputs and warm-cache reads across a real auxiliary call", async (t) => {
  const f = fixture(t);
  const core = createFauxCore({ tokensPerSecond: 10000 });
  const model = core.getModel();
  f.ctx.modelRegistry.find = () => model;
  const observed = [];
  f.ctx.modelRegistry.streamSimple = (m, c, o) => {
    observed.push({ m, c, o });
    return core.streamSimple(m, c, o);
  };
  const main = {
    systemPrompt: "Steady main rules",
    messages: [{ role: "user", content: "long stable prefix ".repeat(350), timestamp: 1 }],
    tools: [],
  };
  const next = { ...main, messages: [...main.messages, { role: "user", content: "continue", timestamp: 2 }] };
  async function foreground(key, context) {
    core.appendResponses([fauxAssistantMessage("ok")]);
    const response = await f.ctx.modelRegistry.streamSimple(model, context, { sessionId: key }).result();
    return response.usage.cacheRead;
  }
  await foreground("baseline", main);
  const baseline = await foreground("baseline", next);
  const key = f.sessionManager.getSessionId();
  await foreground(key, main);
  f.sessionManager.appendCustomEntry(ENTRY, { recap: "OLD-RECAP" });
  f.sessionManager.appendMessage({
    role: "toolResult",
    toolName: "test",
    toolCallId: "1",
    content: [{ type: "text", text: "TOOL-SECRET" }],
    timestamp: 0,
  });
  f.answer([
    { type: "text", text: "U".repeat(11000) },
    { type: "image", data: "IMAGE-SECRET", mimeType: "image/png" },
  ]);
  const branch = f.sessionManager.getBranch();
  core.appendResponses([fauxAssistantMessage(JSON.stringify(reply))]);
  const result = await summarize(
    f.ctx,
    branch,
    latestAnswer(branch),
    "PRIVATE RECAP PROMPT",
    AbortSignal.timeout(1000),
  );
  f.sessionManager.appendCustomEntry(ENTRY, result);
  const aux = observed.at(-1);
  assert.notEqual(aux.o.sessionId, key);
  assert.equal(aux.o.transport, "sse");
  assert.doesNotMatch(JSON.stringify(aux.c), /TOOL-SECRET|IMAGE-SECRET|OLD-RECAP/);
  assert.ok(aux.c.messages[0].content.length < 12000);
  assert.equal(await foreground(key, next), baseline);
  assert.ok(baseline > 0);
  assert.deepEqual(observed.at(-1).c, observed[1].c);
  assert.equal(observed.at(-1).o.sessionId, key);
});
