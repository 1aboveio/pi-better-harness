import assert from "node:assert/strict";
import test, { after } from "node:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSettingsRegistry } from "../packages/pi-better-harness/extensions/settings/registry.ts";
import { chooseHarnessSetting } from "../packages/pi-better-harness/extensions/settings/page.ts";
import { harnessMenu, withHarnessCommands } from "../packages/pi-better-harness/extensions/settings/commands.ts";
import { runtimeModeControls } from "../packages/pi-better-harness/extensions/settings/runtime-modes.ts";
import harnessSettings from "../packages/pi-better-harness/extensions/settings/index.ts";
import backgroundTasks from "../packages/pi-better-background-tasks/src/index.ts";
import { getKeybindings, setKeybindings, KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const isolatedAgentDir = mkdtempSync(join(tmpdir(), "harness-settings-tests-"));
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
after(() => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  rmSync(isolatedAgentDir, { recursive: true, force: true });
});

function eventApi(bus = new EventEmitter()) {
  const entries = [];
  return { bus, entries, appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
    events: { on(name, handler) { bus.on(name, handler); return () => bus.off(name, handler); }, emit: (name, data) => bus.emit(name, data) } };
}
const theme = { fg: (_key, text) => text, bold: text => text, inverse: text => text };

test("Autopilot model shortcuts route to the two distinct catalog definitions", async () => {
  const commands = new Map(), opened = [];
  const pi = { ...eventApi(), on() {}, registerCommand(name, command) { commands.set(name, command); } };
  withHarnessCommands(api => api.registerCommand("agents", { handler: args => opened.push(args) }))(pi);
  harnessMenu(pi).open = async (ctx, actions) => {
    for (const item of actions.filter(item => item.tab === "Autopilot")) await item.run(ctx);
  };
  await commands.get("harness-settings").handler("", { mode: "tui" });
  assert.deepEqual(opened, ["show role.user-proxy", "show role.suggestion-reviewer"]);
});

test("settings discovery supports both load orders, deduplicates and removes conflicts", async () => {
  const pi = eventApi();
  let opened = 0;
  const link = { id: "sandbox", label: "Sandbox", command: "/harness-settings sandbox", open: async () => { opened++; } };
  pi.bus.emit("harness-settings:register", link);
  pi.bus.on("harness-settings:request", () => pi.bus.emit("harness-settings:register", link));
  const registry = createSettingsRegistry(pi);
  registry.refresh();
  pi.bus.emit("harness-settings:register", link);
  assert.equal(registry.list().length, 1);
  await registry.list()[0].open({});
  assert.equal(opened, 1);
  pi.bus.emit("harness-settings:register", { ...link, open() {} });
  assert.deepEqual(registry.list(), []);
  registry.refresh();
  assert.equal(registry.list().length, 1);
  registry.dispose();
  assert.equal(pi.bus.listenerCount("harness-settings:register"), 0);
  assert.deepEqual(registry.list(), []);
});

test("discovery rejects malformed links and sorts valid contributions", () => {
  const pi = eventApi();
  const registry = createSettingsRegistry(pi);
  for (const value of [null, {}, { id: "../file", label: "bad", command: "/bad", open() {} },
    { id: "bad", label: "bad", command: "!shell", open() {} }, { id: "bad", label: "bad", command: "/bad" }]) pi.bus.emit("harness-settings:register", value);
  assert.deepEqual(registry.list(), []);
  for (const id of ["subagents", "goal", "sandbox"]) pi.bus.emit("harness-settings:register", { id, label: id, command: `/${id}`, open() {} });
  assert.deepEqual(registry.list().map(link => link.id), ["goal", "sandbox", "subagents"]);
  registry.dispose();
});

test("grouped settings menu selects package links without opening or changing them itself", async () => {
  let page;
  let opened = false;
  const ctx = { ui: { custom(build) { return new Promise(resolve => { page = build({}, theme, {}, resolve); }); } } };
  const selected = chooseHarnessSetting(ctx, [{ id: "sandbox", label: "Sandbox", command: "/harness-settings sandbox", open() { opened = true; } }], "link:sandbox");
  assert.match(page.render(80).join("\n"), /Sandbox settings\s+›/);
  const narrow = page.render(24);
  assert.ok(narrow.every(line => visibleWidth(line) <= 24));
  assert.match(narrow.join("\n"), /Permissions\s+> Sandbox settings\s+›/);
  assert.match(narrow.join(" "), /to open/);
  assert.match(page.render(80).join("\n"), /You can also run \/harness-settings sandbox/);
  page.handleInput("\r");
  assert.equal(await selected, "link:sandbox");
  assert.equal(opened, false);
});

test("Background contributes the review interval and the native selector saves it", async () => {
  const pi = { ...eventApi(), on() {}, registerTool() {} };
  const registry = createSettingsRegistry(pi);
  backgroundTasks(pi);
  registry.refresh();
  const control = registry.controls().find(item => item.id === "background-review-interval");
  assert.ok(control);
  let page;
  const ctx = { ui: { custom(build) {
    return new Promise(resolve => { page = build({}, theme, {}, resolve); });
  } } };
  const opened = chooseHarnessSetting(ctx, [], undefined, undefined, [control]);
  assert.match(page.render(100).join("\n"), /Background wait reviews\s+10 minutes/);
  page.handleInput("\r");
  await new Promise(resolve => setImmediate(resolve));
  assert.match(page.render(100).join("\n"), /Background wait reviews\s+15 minutes/);
  assert.equal(JSON.parse(readFileSync(join(isolatedAgentDir, "settings.json"), "utf8")).piBetterHarness.backgroundReviewIntervalMinutes, 15);
  page.handleInput("\x1b");
  await opened;
  registry.dispose();
});

test("Runtime settings save all three selectors and show the effective component sources", async () => {
  const dir = mkdtempSync(join(tmpdir(), "runtime-settings-menu-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const path = join(dir, "settings.json");
    writeFileSync(path, '{"piBetterHarness":{"runtime":{"executionMode":"managed"},"subagents":{"executionMode":"auto"}}}');
    let page;
    const ctx = { ui: { custom(build) { return new Promise(resolve => { page = build({}, theme, {}, resolve); }); } } };
    const opening = chooseHarnessSetting(ctx, [], "setting:runtime-mode", undefined, runtimeModeControls());
    const render = () => page.render(100).join("\n");
    assert.match(render(), /Default execution mode\s+Managed/);
    const change = async () => { page.handleInput("\r"); await new Promise(resolve => setImmediate(resolve)); };
    await change();
    assert.match(render(), /Default execution mode\s+Direct/);
    page.handleInput("\x1b[B");
    assert.match(render(), /Saved: Auto \(component override\).*Applies on startup/);
    await change();
    assert.match(render(), /Saved: Managed \(component override\).*Applies on startup/);
    page.handleInput("\x1b[B");
    assert.match(render(), /Saved: Direct \(global setting\).*Applies on startup/);
    await change();
    assert.match(render(), /Saved: Auto \(component override\).*Applies on startup/);
    page.handleInput("\x1b");
    await opening;
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).piBetterHarness, {
      runtime: { executionMode: "direct" }, subagents: { executionMode: "managed" }, backgroundTasks: { executionMode: "auto" },
    });
  } finally {
    process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the selected setting explains its effect at narrow and wide terminal widths", async () => {
  let page;
  const ctx = { ui: { custom(build) { return new Promise(resolve => { page = build({}, theme, {}, resolve); }); } } };
  const links = [{ id: "subagents", label: "Subagents", command: "/subagents settings", open() {} }];
  const callbacks = { get: () => ({ mode: "hold", source: "default" }), change() {}, save() {} };
  const opening = chooseHarnessSetting(ctx, links, "callbacks:while-busy", callbacks);
  for (const width of [48, 100]) {
    const lines = page.render(width);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    const text = lines.join(" ");
    assert.match(text, /Completion delivery\s+When idle/);
    assert.match(text, /Ctrl\+S saves\s+your default/);
    assert.doesNotMatch(text, /Tree groups related work/);
  }
  page.handleInput("\x1b[C");
  assert.match(page.render(100).join("\n"), /Subagent settings\s+›/);
  assert.match(page.render(100).join("\n"), /You can also run \/subagents settings/);
  page.handleInput("\x1b");
  await opening;
});

test("keyboard order groups controls with their package pages and keeps third-party contributions reachable", async () => {
  const controls = ["extra-control", "background-review-interval",
    "goal-auto-start", "tool-output", "navigator-sticky", "outcome-todo-ledger", "tool-call-guard"]
    .map(id => ({ id, label: id, values: ["Off", "On"], get: () => "Off", change() {} }));
  const links = ["agents", "extra-page", "sandbox", "subagents"]
    .map(id => ({ id, label: id, command: `/${id}`, open() {} }));
  const callbacks = { get: () => ({ mode: "hold", source: "default" }), change() {}, save() {} };
  let page;
  const opening = chooseHarnessSetting({ ui: { custom: build => new Promise(resolve => {
    page = build({}, theme, {}, resolve);
  }) } }, links, undefined, callbacks, controls);
  const expected = [
    "Auto-start Goals", "Project work ledger",
    "Subagent settings", "Agent catalog", "Sandbox settings",
    "Foreground wait guard", "Background wait reviews", "Completion delivery",
    "Pin work panels", "tool-output",
    "extra-control", "extra-page",
  ];
  const firstInTab = new Set(["Subagent settings", "Sandbox settings", "Foreground wait guard", "Pin work panels", "extra-control"]);
  for (const label of expected) {
    if (firstInTab.has(label)) page.handleInput("\x1b[C");
    assert.ok(page.render(80).some(line => line.startsWith(`> ${label}  `)), label);
    page.handleInput("\x1b[B");
  }
  page.handleInput("\x1b");
  await opening;
});

test("selection restoration preserves ordering and rebound native navigation", async () => {
  const original = getKeybindings();
  const rebound = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.down": "j", "tui.select.up": "k" });
  setKeybindings(rebound);
  try {
    let page;
    const ctx = { ui: { custom(build) { return new Promise(resolve => { page = build({}, theme, {}, resolve); }); } } };
    const links = ["agents", "subagents"].map(id => ({ id, label: id, command: `/${id} settings`, open() {} }));
    const chosen = chooseHarnessSetting(ctx, links, "link:subagents");
    assert.equal(getKeybindings(), rebound, "restore never replaces the user's active bindings");
    const lines = page.render(80).join("\n");
    assert.match(lines, /> Subagent settings/);
    assert.ok(lines.indexOf("Subagent settings") < lines.indexOf("Agent catalog"));
    page.handleInput("j");
    assert.match(page.render(80).join("\n"), /> Agent catalog/);
    page.handleInput("k");
    page.handleInput("\r");
    assert.equal(await chosen, "link:subagents");
  } finally { setKeybindings(original); }
});

test("hub opens package-owned settings, returns to selection and reports opener failure", async () => {
  const pi = eventApi();
  const handlers = new Map();
  let command;
  pi.on = (name, fn) => { const previous = handlers.get(name); handlers.set(name, (...args) => { previous?.(...args); fn(...args); }); };
  pi.registerCommand = (name, options) => { assert.ok(["harness-settings", "better-harness-settings"].includes(name)); command = options.handler; };
  let opened = 0;
  let pages = 0;
  const notifications = [];
  const ctx = { mode: "tui", sessionManager: { getBranch: () => [] }, ui: { notify: (...args) => notifications.push(args), custom(build) {
    return new Promise(resolve => {
      const page = build({}, theme, {}, resolve);
      if (++pages === 1) { assert.match(page.render(80).join("\n"), /> Sandbox settings/); page.handleInput("\r"); }
      else page.handleInput("\x1b");
    });
  } } };
  const link = { id: "sandbox", label: "Sandbox", command: "/harness-settings sandbox", open(current) { assert.equal(current, ctx); opened++; throw new Error("Synthetic opener failure"); } };
  pi.bus.on("harness-settings:request", () => pi.bus.emit("harness-settings:register", link));
  harnessSettings(pi);
  handlers.get("session_start")({}, ctx);
  await command("", ctx);
  assert.equal(opened, 1);
  assert.equal(pages, 2);
  assert.deepEqual(notifications, [["Settings unavailable: Synthetic opener failure", "error"]]);
  handlers.get("session_shutdown")({}, ctx);
  assert.equal(pi.bus.listenerCount("harness-settings:register"), 0);
});

test("hub offers callback settings without package contributions and rejects non-TUI mode", async () => {
  const pi = eventApi();
  let command;
  pi.on = () => {};
  pi.registerCommand = (_name, options) => { command = options.handler; };
  harnessSettings(pi);
  const notifications = [];
  let pages = 0;
  const ui = { notify: (...args) => notifications.push(args), custom(build) {
    pages++;
    return new Promise(resolve => {
      const page = build({}, theme, {}, resolve);
      assert.match(page.render(80).join("\n"), /Completion delivery/);
      page.handleInput("\x1b");
    });
  } };
  await command("", { mode: "tui", ui });
  await command("", { mode: "rpc", ui });
  assert.equal(pages, 1);
  assert.deepEqual(notifications, [["Harness settings requires the interactive TUI.", "warning"]]);
});

test("hub autosaves callback changes in the session and saves the future default only on ctrl+s", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-callback-settings-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const pi = eventApi();
    let command;
    pi.on = () => {};
    pi.registerCommand = (_name, options) => { command = options.handler; };
    harnessSettings(pi);
    const path = join(dir, "settings.json");
    let page;
    const notifications = [];
    const ctx = { mode: "tui", isIdle: () => true, sessionManager: { getBranch: () => pi.entries },
      ui: { notify: (...args) => notifications.push(args), custom(build) {
        return new Promise(resolve => { page = build({}, theme, {}, resolve); });
      } } };
    const opening = command("", ctx);
    assert.match(page.render(80).join("\n"), /^> Completion delivery\s+When idle/m);
    page.handleInput("\r");
    assert.match(page.render(80).join("\n"), /^> Completion delivery\s+During run/m);
    assert.equal(pi.entries.length, 1);
    assert.equal(existsSync(path), false, "session autosave must not alter future defaults");
    page.handleInput("\x13");
    assert.match(page.render(80).join("\n"), /Callback default saved/);
    assert.equal(existsSync(path), true);
    page.handleInput("\x1b");
    await opening;
    const reopening = command("", ctx);
    assert.match(page.render(80).join("\n"), /^> Completion delivery\s+During run/m);
    page.handleInput("\r");
    assert.match(page.render(80).join("\n"), /^> Completion delivery\s+When idle/m);
    const savedDefault = readFileSync(path, "utf8");
    assert.equal(pi.entries.length, 2);
    page.handleInput("\x1b");
    await reopening;
    assert.equal(readFileSync(path, "utf8"), savedDefault, "later session edits leave the saved default alone");
    const newSession = command("", { ...ctx, sessionManager: { getBranch: () => [] } });
    assert.match(page.render(80).join("\n"), /^> Completion delivery\s+During run/m);
    page.handleInput("\x1b");
    await newSession;
    assert.deepEqual(notifications, []);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("callback control rolls back a failed session save and reports a failed default save without closing", async () => {
  let page;
  let mode = "hold";
  const ctx = { ui: { custom(build) { return new Promise(resolve => { page = build({}, theme, {}, resolve); }); } } };
  const opening = chooseHarnessSetting(ctx, [], undefined, {
    get: () => ({ mode, source: "default" }),
    change() { throw new Error("Session write unavailable"); },
    save() { throw new Error("Default write unavailable"); },
  });
  page.handleInput("\r");
  assert.match(page.render(80).join("\n"), /^> Completion delivery\s+When idle/m);
  assert.doesNotMatch(page.render(80).join("\n"), /^> Completion delivery\s+During run/m);
  assert.match(page.render(80).join("\n"), /Session write unavailable/);
  page.handleInput("\x13");
  assert.match(page.render(80).join("\n"), /Default write unavailable/);
  assert.equal(mode, "hold");
  page.handleInput("\x1b");
  assert.equal(await opening, undefined);
});

test("an invalid callback default reports once, leaves package settings usable, and can be repaired by ctrl+s", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-invalid-callback-default-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    mkdirSync(join(dir, "extensions"));
    writeFileSync(join(dir, "extensions", "pi-better-callback-preferences.json"), "malformed");
    const pi = eventApi();
    let command;
    let opened = 0;
    let pages = 0;
    pi.on = () => {};
    pi.registerCommand = (_name, options) => { command = options.handler; };
    const link = { id: "sandbox", label: "Sandbox", command: "/harness-settings sandbox", open() { opened++; } };
    pi.bus.on("harness-settings:request", () => pi.bus.emit("harness-settings:register", link));
    harnessSettings(pi);
    const notifications = [];
    const ctx = { mode: "tui", isIdle: () => true, sessionManager: { getBranch: () => pi.entries },
      ui: { notify: (...args) => notifications.push(args), custom(build) {
        return new Promise(resolve => {
          const page = build({}, theme, {}, resolve);
          assert.match(page.render(80).join("\n"), /Sandbox/);
          if (++pages === 1) { assert.match(page.render(80).join("\n"), /> Sandbox settings/); page.handleInput("\r"); }
          else {
            if (pages === 2) {
              page.handleInput("\x13");
              assert.match(page.render(80).join("\n"), /Callback default saved/);
            }
            page.handleInput("\x1b");
          }
        });
      } } };
    await command("", ctx);
    assert.equal(opened, 1);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0][0], /Callback default unavailable/);
    await command("", ctx);
    assert.equal(notifications.length, 1, "the repaired default must load without another error");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

function selectRow(page, label) {
  for (let tab = 0; tab < 8; tab++) {
    const seen = new Set();
    while (true) {
      const selected = page.render(100).find(line => line.startsWith("> "));
      if (selected?.startsWith(`> ${label} `)) { page.handleInput("\r"); return; }
      if (seen.has(selected)) break;
      seen.add(selected);
      page.handleInput("\x1b[B");
    }
    page.handleInput("\x1b[C");
  }
  assert.fail(`Could not select ${label}`);
}

test("OpenAI Optimization saves Responses compaction", async () => {
  const pi = eventApi();
  let command;
  pi.on = () => {};
  pi.registerCommand = (_name, options) => { command = options.handler; };
  harnessSettings(pi);
  let page;
  const errors = [];
  const tabTheme = { ...theme, inverse: text => text.startsWith(" ") ? `[${text.trim()}]` : text };
  const open = () => command("", { mode: "tui", isIdle: () => true, sessionManager: { getBranch: () => [] },
    ui: { notify: message => errors.push(message), custom: build => new Promise(resolve => { page = build({}, tabTheme, {}, resolve); }) } });
  function openTab() {
    for (let i = 0; i < 8 && !page.render(100)[1].includes("[OpenAI Optimization]"); i++) page.handleInput("\x1b[C");
    assert.match(page.render(100)[1], /\[OpenAI Optimization\]/);
  }
  const assertRows = compaction => {
    const rows = page.render(100).join("\n");
    assert.match(rows, new RegExp(`Responses compaction\\s+${compaction}`));
    assert.doesNotMatch(rows, /Model instruction/);
  };
  async function toggle(label) {
    selectRow(page, label);
    await new Promise(resolve => setImmediate(resolve));
  }
  let opening = open();
  openTab();
  assertRows("On");
  await toggle("Responses compaction");
  assertRows("Off");
  page.handleInput("\x1b");
  await opening;

  const saved = JSON.parse(readFileSync(join(isolatedAgentDir, "settings.json"), "utf8")).piBetterHarness;
  assert.equal(saved.openaiNativeCompaction, false);
  assert.equal(saved.openaiModelInstructionTemplate, undefined);
  opening = open();
  openTab();
  assertRows("Off");
  await toggle("Responses compaction");
  assertRows("On");
  page.handleInput("\x1b");
  await opening;
  assert.deepEqual(errors, []);
});
