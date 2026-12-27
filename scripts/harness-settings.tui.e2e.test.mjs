import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const installed = process.env.PI_HARNESS_SETTINGS_PACKAGE_DIR;
const settingsExtension = installed ? join(installed, "extensions/settings/index.ts") : join(root, "packages/pi-better-harness/extensions/settings/index.ts");
const toolOutputExtension = installed ? join(installed, "extensions/minimal-output/index.ts") : join(root, "packages/pi-better-harness/extensions/minimal-output/index.ts");
const goalExtension = installed ? join(installed, "extensions/goal/index.ts") : join(root, "packages/pi-better-goal/src/index.ts");
const backgroundExtension = createRequire(settingsExtension).resolve("pi-better-background-tasks/src/index.ts");
const piCli = process.env.PI_HARNESS_SETTINGS_CLI ?? join(root, "node_modules/.bin/pi");
const mouseRouting = existsSync(join(dirname(createRequire(realpathSync(piCli)).resolve("@earendil-works/pi-tui")), "tui-alt-screen.js"));
const q = text => `'${text.replaceAll("'", "'\\''")}'`;

test("real TUI hub saves scoped decision defaults, autosaves callback mode, and routes packages without model requests", { skip: spawnSync("tmux", ["-V"], { stdio: "ignore" }).status !== 0 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-harness-settings-"));
  const socket = `harness-settings-${process.pid}`;
  const log = join(dir, "calls.jsonl");
  const defaultsLog = join(dir, "defaults-changed.jsonl");
  const ready = join(dir, "ready");
  const fixture = join(dir, "fixture.mjs");
  const agent = join(dir, "agent");
  const fixtureSource = `import { appendFileSync, writeFileSync } from 'node:fs';
function streamSimple(){
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({unexpectedModelRequest:true})+'\\n');
  throw new Error('Settings must not invoke the model');
}
export default function(pi){
  pi.events.on('harness-user-proxy:defaults-changed', event => {
    appendFileSync(${JSON.stringify(defaultsLog)}, JSON.stringify(event)+'\\n');
  });
  pi.registerProvider('harness-test',{api:'harness-test-api',apiKey:'fake',baseUrl:'http://localhost:0',streamSimple,
    models:[{id:'local',name:'Local test',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:100000,maxTokens:4096}]});
  pi.on('session_start',async(_e,ctx)=>{
    await pi.setModel(ctx.modelRegistry.find('harness-test','local'));

    if (!ctx.sessionManager.getBranch().some(entry=>entry.type==='message' && entry.message.role==='assistant')) {
      ctx.sessionManager.appendMessage({role:'assistant',content:[{type:'text',text:'Settings journey fixture'},
        {type:'toolCall',id:'fixture-first',name:'read',arguments:{path:'fixture-first.txt'}},
        {type:'toolCall',id:'fixture-second',name:'read',arguments:{path:'fixture-second.txt'}}],
        api:'harness-test-api',provider:'harness-test',model:'local',stopReason:'toolUse',timestamp:0,
        usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
      for (const id of ['fixture-first','fixture-second']) ctx.sessionManager.appendMessage({
        role:'toolResult',toolCallId:id,toolName:'read',content:[{type:'text',text:'TOOL_DETAIL_SENTINEL '+id}],isError:false,timestamp:0});
      ctx.sessionManager.appendMessage({role:'assistant',content:[{type:'text',text:'Settings journey answer'}],
        api:'harness-test-api',provider:'harness-test',model:'local',stopReason:'stop',timestamp:0,
        usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
    }
    writeFileSync(${JSON.stringify(ready)},JSON.stringify({sessionFile:ctx.sessionManager.getSessionFile(),sessionId:ctx.sessionManager.getSessionId()}));
  });
}`;
  const tmux = (...args) => execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8" });
  const screen = () => tmux("capture-pane", "-t", "test", "-p");
  const ansiScreen = () => tmux("capture-pane", "-t", "test", "-p", "-e");
  const send = text => tmux("send-keys", "-t", "test", "-l", text);
  const key = name => tmux("send-keys", "-t", "test", name);
  const wait = (predicate, capture = screen) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const pane = capture();
      if (predicate(pane)) return pane;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    }
    throw new Error(`TUI condition timed out:\n${screen()}\nANSI: ${JSON.stringify(ansiScreen())}\n${existsSync(log) ? readFileSync(log, "utf8") : "no calls"}`);
  };
  const selectedTab = () => {
    const lines = ansiScreen().split("\n");
    const heading = lines.findIndex(line => line.includes("Harness settings"));
    return heading < 0 ? undefined : lines[heading + 1]?.match(/\x1b\[7m\s+([^\x1b]+?)\s+\x1b\[/)?.[1];
  };
  const select = label => {
    const target = new RegExp("^> " + label + "(?:  |$)", "m");
    const visible = new RegExp("^[> ] " + label + "(?:  |$)", "m");
    for (let tab = 0; tab < 8; tab++) {
      let pane = screen();
      if (visible.test(pane)) {
        for (let step = 0; step < 20; step++) {
          if (target.test(pane)) return;
          const active = pane.split("\n").find(line => line.startsWith("> "));
          key("Down");
          pane = wait(next => !next.split("\n").includes(active));
        }
      }
      wait(() => selectedTab() !== undefined);
      const previous = selectedTab();
      key("Right");
      wait(() => {
        const current = selectedTab();
        return current !== undefined && current !== previous;
      });
    }
    assert.fail(`Could not select ${label}`);
  };
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const defaultsEvents = () => existsSync(defaultsLog) ? readFileSync(defaultsLog, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  let started = false;
  const failures = [];
  try {
    mkdirSync(agent);
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ tuiMode: "fullscreen", packages: [], quietStartup: true }));
    writeFileSync(fixture, fixtureSource);
    const command = ["exec env", `PI_CODING_AGENT_DIR=${q(agent)}`, "PI_OFFLINE=1", q(piCli),
      "--approve --no-skills --no-context-files", "-e", q(goalExtension),
      "-e", q(settingsExtension), "-e", q(toolOutputExtension), "-e", q(backgroundExtension), "-e", q(fixture)].join(" ");
    tmux("start-server", ";", "set-option", "-gw", "remain-on-exit", "on", ";",
      "new-session", "-d", "-s", "test", "-x", "100", "-y", "32", command);
    started = true;
    wait(() => existsSync(ready));
    const { sessionFile: originalSessionFile, sessionId } = JSON.parse(readFileSync(ready, "utf8"));
    assert.equal(typeof originalSessionFile, "string");
    assert.equal(typeof sessionId, "string");
    send("/harness-settings"); key("Enter");
    wait(pane => pane.includes("Harness settings") && /Auto-start Goals\s+Off/.test(pane));
    select("Autopilot");
    wait(pane => /^> Autopilot\s+Ask me · Default/m.test(pane));
    assert.match(screen(), /Required approvals still ask you\./);
    key("Enter");
    wait(pane => /^> Current session \(Inherit\)/m.test(pane) && pane.includes("This workspace (Inherit)") && pane.includes("All sessions (Ask me)"));
    key("Enter");
    wait(pane => pane.includes("Decision default · Current session") && pane.includes("→ Ask me"));
    assert.doesNotMatch(screen(), /Shadow/);
    key("Down"); key("Enter");
    wait(pane => pane.includes("Decision defaults · Autopilot · Current session") && defaultsEvents().length >= 1);
    assert.deepEqual(defaultsEvents(), [{ sessionId }]);
    key("Up");
    wait(pane => /^> Decision preferences/m.test(pane));
    key("Enter");
    wait(pane => pane.includes("Decision preferences") && pane.includes("newline"));
    send("Prefer reversible changes."); key("Enter");
    wait(pane => pane.includes("Decision defaults · Autopilot · Current session") && defaultsEvents().length >= 2);
    assert.deepEqual(defaultsEvents(), [{ sessionId }, { sessionId }]);
    key("Up"); key("Enter");
    wait(pane => pane.includes("Prefer reversible changes.") && pane.includes("newline"));
    key("Escape");
    wait(pane => pane.includes("Decision defaults · Autopilot · Current session"));
    key("Escape");
    wait(pane => pane.includes("Harness settings") && /^> Autopilot\s+Autopilot · Current session/m.test(pane));
    select("Completion delivery");
    wait(pane => /Completion delivery\s+When idle/.test(pane) && pane.includes("Ctrl+S saves your default"));
    key("Enter");
    wait(pane => /Completion delivery\s+During run/.test(pane) && pane.includes("Session setting saved"));
    const preferences = join(agent, "settings.json");
    assert.equal(JSON.parse(readFileSync(preferences, "utf8")).piBetterHarness?.callbacks, undefined, "changing the session must not save a global default");
    key("Escape");
    wait(pane => !pane.includes("Harness settings") && defaultsEvents().length >= 3);
    assert.deepEqual(defaultsEvents(), [{ sessionId }, { sessionId }, { sessionId }]);
    send("/better-harness-settings"); key("Enter");
    wait(pane => pane.includes("Harness settings"));
    select("Completion delivery");
    wait(pane => pane.includes("Harness settings") && /Completion delivery\s+During run/.test(pane));
    key("C-s");
    wait(pane => pane.includes("Callback default saved"));
    assert.equal(JSON.parse(readFileSync(preferences, "utf8")).piBetterHarness.callbacks.mode, "steer");
    select("Auto-start Goals");
    wait(pane => /^> Auto-start Goals\s+Off/m.test(pane));
    key("Space");
    wait(pane => /Auto-start Goals\s+On/.test(pane) && pane.includes("Setting saved"));
    assert.equal(JSON.parse(readFileSync(preferences, "utf8")).piBetterHarness.goal.autoStartFromOutcome, true);
    key("Space");
    wait(pane => /Auto-start Goals\s+Off/.test(pane) && pane.includes("Setting saved"));
    assert.equal(JSON.parse(readFileSync(preferences, "utf8")).piBetterHarness.goal.autoStartFromOutcome, false);
    select("Responses compaction");
    const optimization = screen();
    assert.match(optimization, /OpenAI Optimization/);
    assert.match(optimization, /Responses compaction\s+On/);
    assert.doesNotMatch(optimization, /Model instruction/);
    key("Space");
    wait(pane => /Responses compaction\s+Off/.test(pane));
    const defaults = JSON.parse(readFileSync(preferences, "utf8")).piBetterHarness;
    assert.equal(defaults.openaiNativeCompaction, false);
    assert.equal(defaults.openaiModelInstructionTemplate, undefined);
    select("Pin work panels");
    const pinSelected = /^> Pin work panels\s+On/m;
    const pinHelp = "Keeps the work panels above the editor";
    const pinHelpWide = `${pinHelp} as the conversation scrolls.`;
    wait(pane => pinSelected.test(pane) && pane.includes(pinHelpWide));
    // tmux can resize the pane before Pi reflows it. Wait for each painted width.
    tmux("resize-window", "-t", "test", "-x", "48", "-y", "28");
    wait(pane => pinSelected.test(pane) && pane.includes(pinHelp) && !pane.includes(pinHelpWide));
    tmux("resize-window", "-t", "test", "-x", "100", "-y", "32");
    wait(pane => pinSelected.test(pane) && pane.includes(pinHelpWide));
    select("Tool output");
    wait(pane => /^> Tool output\s+Compact/m.test(pane));
    key("Space");
    wait(pane => /Tool output\s+Full/.test(pane) && pane.includes("Setting saved"));
    key("Space");
    wait(pane => /Tool output\s+Compact/.test(pane) && pane.includes("Setting saved"));
    key("Escape");
    wait(pane => !pane.includes("Harness settings"));
    const compactBorder = "≡ View Flat  ⚒ Tools Compact";
    const navigator = wait(pane => pane.includes(compactBorder));
    assert.match(navigator, /^─+ ≡ View Flat  ⚒ Tools Compact ─$/m);
    const border = pane => pane.split("\n").find(line => line.startsWith("─") && line.includes("≡"));
    t.diagnostic(border(navigator));
    tmux("resize-window", "-t", "test", "-x", "40", "-y", "28");
    wait(pane => border(pane)?.length === 40 && border(pane).includes(compactBorder));
    tmux("resize-window", "-t", "test", "-x", "24", "-y", "28");
    const narrow = wait(pane => /^─+ ≡ Flat  ⚒ Compact ─$/m.test(pane));
    assert.equal(border(narrow).length, 24);
    t.diagnostic(border(narrow));
    tmux("resize-window", "-t", "test", "-x", "100", "-y", "32");
    wait(pane => border(pane) === border(navigator));
    if (mouseRouting) {
      const clickBorder = label => {
        const lines = screen().split("\n");
        const y = lines.findIndex(line => line.startsWith("─") && line.includes(label));
        assert.ok(y >= 0, `Expected ${label} on the input border`);
        const x = lines[y].indexOf(label) + 1;
        send(`\x1b[<0;${x};${y + 1}M\x1b[<0;${x};${y + 1}m`);
      };
      send("keep this draft");
      wait(pane => pane.includes("keep this draft"));
      clickBorder("≡");
      wait(pane => border(pane)?.includes("View Tree") && pane.includes("keep this draft"));
      clickBorder("View Tree");
      wait(pane => border(pane)?.includes("View Flat") && pane.includes("keep this draft"));
      clickBorder("⚒");
      const full = wait(pane => pane.includes("Tools Full") && pane.includes("keep this draft") && !pane.includes("2 tool calls"));
      assert.equal(border(full).indexOf("Tools"), border(navigator).indexOf("Tools"));
      t.diagnostic(border(full));
      clickBorder("Tools Full");
      wait(pane => pane.includes("Tools Compact") && pane.includes("keep this draft") && pane.includes("2 tool calls"));
      key("C-u");
      wait(pane => !pane.includes("keep this draft"));
    }
    send("\x1b[200~/harness-settings tool-output normal\x1b[201~"); key("Enter");
    wait(pane => /^─+ ≡ View Flat  ⚒ Tools Full {4}─$/m.test(pane) && !pane.includes("2 tool calls"));
    send("\x1b[200~/harness-settings tool-output minimal\x1b[201~"); key("Enter");
    const folded = wait(pane => pane.includes(compactBorder) && pane.includes("2 tool calls") && pane.includes("Settings journey answer"));
    assert.equal(folded.includes("TOOL_DETAIL_SENTINEL"), false);
    assert.match(folded, /^ {3}\u25b8 2 tool calls/m);
    if (mouseRouting) {
      const background = /\x1b\[(?:48;|4[0-7]m|10[0-7]m|7m)/;
      const locate = (pane, text) => {
        const lines = pane.split("\n");
        const index = lines.findIndex(line => stripVTControlCharacters(line).includes(text));
        if (index >= 0) return { y: index + 1, highlighted: background.test(lines[index]) };
      };
      const mouseY = text => {
        const target = locate(ansiScreen(), text);
        assert.ok(target, `Mouse target is visible: ${text}`);
        return target.y;
      };
      const move = text => send(`\x1b[<35;5;${mouseY(text)}M`);
      const click = text => {
        const y = mouseY(text);
        // Queue both reports together so Pi can dispatch one complete click.
        send(`\x1b[<0;5;${y}M\x1b[<0;5;${y}m`);
      };
      assert.equal(locate(ansiScreen(), "2 tool calls")?.highlighted, false);
      move("2 tool calls");
      wait(pane => locate(pane, "2 tool calls")?.highlighted, ansiScreen);
      move("Settings journey answer");
      wait(pane => locate(pane, "2 tool calls")?.highlighted === false, ansiScreen);
      click("2 tool calls");
      const open = wait(pane => pane.includes("fixture-first.txt") && pane.includes("fixture-second.txt"));
      assert.match(open, /^ {6}\u25a4 Read/m, "icons are centered in the three-column gutter");
      move("fixture-first.txt");
      wait(pane => locate(pane, "fixture-first.txt")?.highlighted, ansiScreen);
      click("fixture-first.txt");
      wait(pane => pane.includes("TOOL_DETAIL_SENTINEL fixture-first"));
      key("C-o");
      wait(pane => pane.includes("TOOL_DETAIL_SENTINEL fixture-second"));
      key("C-o");
      wait(pane => pane.includes("2 tool calls") && !pane.includes("TOOL_DETAIL_SENTINEL"));
    }
    key("C-o");
    wait(pane => pane.includes("TOOL_DETAIL_SENTINEL fixture-first") && pane.includes("TOOL_DETAIL_SENTINEL fixture-second"));
    key("C-o");
    wait(pane => pane.includes("2 tool calls") && !pane.includes("TOOL_DETAIL_SENTINEL"));
    rmSync(ready);
    send("/reload"); key("Enter");
    wait(pane => existsSync(ready) && pane.includes("Reloaded keybindings"));
    send("/harness-settings"); key("Enter");
    wait(pane => pane.includes("Harness settings"));
    select("Autopilot");
    assert.match(screen(), /^> Autopilot\s+Autopilot · Current session/m);
    select("Completion delivery");
    assert.match(screen(), /Completion delivery\s+During run/);
    select("Tool output");
    const reloaded = wait(pane => /Tool output\s+Compact/.test(pane));
    assert.equal((reloaded.match(/Tool output/g) ?? []).length, 1, "reload must not duplicate the tool-output contribution");
    assert.doesNotMatch(reloaded, /Tool progress animation/);
    select("Auto-start Goals");
    assert.equal((screen().match(/Auto-start Goals/g) ?? []).length, 1);
    assert.match(screen(), /Auto-start Goals\s+Off/);
    assert.doesNotMatch(reloaded, /Goal execution settings|Goal and Todo (?:tools|panel)/);
    key("Escape");
    wait(pane => !pane.includes("Harness settings"));
    send("\x1b[200~/goal settings\x1b[201~"); key("Enter");
    wait(pane => pane.includes("Goal execution settings") && pane.includes("Automatic continuation"));
    key("Escape");
    wait(pane => !pane.includes("Goal execution settings"));
    rmSync(ready);
    tmux("new-window", "-t", "test", "-n", "fresh-session", command);
    wait(() => existsSync(ready));
    send("/harness-settings"); key("Enter");
    wait(pane => pane.includes("Harness settings"));
    select("Autopilot");
    assert.match(screen(), /^> Autopilot\s+Ask me · Default/m);
    select("Completion delivery");
    wait(pane => /Completion delivery\s+During run/.test(pane) && pane.includes("Using the default."));
    key("Enter");
    wait(pane => /Completion delivery\s+When idle/.test(pane) && pane.includes("Session setting saved"));
    select("Tool output"); key("Space");
    wait(pane => /Tool output\s+Full/.test(pane) && pane.includes("Setting saved"));
    assert.equal(JSON.parse(readFileSync(preferences, "utf8")).piBetterHarness.toolStyle.enabled, false);
    key("Escape");
    rmSync(ready);
    tmux("new-window", "-t", "test", "-n", "resumed-session", `${command} --session ${q(originalSessionFile)}`);
    wait(() => existsSync(ready));
    send("/harness-settings"); key("Enter");
    wait(pane => pane.includes("Harness settings"));
    select("Autopilot");
    assert.match(screen(), /^> Autopilot\s+Autopilot · Current session/m);
    key("Enter");
    wait(pane => /^> Current session \(Autopilot\)/m.test(pane));
    key("Enter");
    wait(pane => pane.includes("Decision default · Current session") && pane.includes("→ Ask me"));
    key("Enter");
    wait(pane => pane.includes("Decision defaults · Ask me · Current session"));
    key("Enter");
    wait(pane => pane.includes("Decision default · Current session") && pane.includes("Inherit"));
    key("Down"); key("Down"); key("Enter");
    wait(pane => pane.includes("Decision defaults · Ask me · Default"));
    key("Escape");
    wait(pane => pane.includes("Harness settings") && /^> Autopilot\s+Ask me · Default/m.test(pane));
    select("Completion delivery");
    wait(pane => /Completion delivery\s+During run/.test(pane) && pane.includes("Using this session’s setting."));
    key("Escape");
    wait(pane => pane.includes("2 tool calls") && pane.includes("Settings journey answer") && !pane.includes("TOOL_DETAIL_SENTINEL"));
    assert.deepEqual(calls(), [], "opening settings never invokes the model");
  } catch (error) {
    failures.push(error);
  } finally {
    if (started) {
      try {
        // Each pane execs Pi. Keep the PTYs open until tmux reaps all three sessions.
        const livePids = () => tmux("list-panes", "-a", "-F", "#{?pane_dead,,#{pane_pid}}").trim().split(/\s+/).filter(Boolean);
        for (const pid of livePids()) {
          try { process.kill(Number(pid), "SIGTERM"); }
          catch (error) { if (error.code !== "ESRCH") throw error; }
        }
        const deadline = performance.now() + 5_000;
        let remaining = livePids();
        while (remaining.length && performance.now() < deadline) {
          await delay(30);
          remaining = livePids();
        }
        assert.equal(remaining.length, 0, `Pi panes still running during fixture cleanup: ${remaining.join(", ")}`);
      } catch (error) { failures.push(error); }
      try { tmux("kill-server"); }
      catch (error) { failures.push(error); }
    }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
    catch (error) { failures.push(error); }
  }
  if (failures.length) {
    for (const error of failures.slice(1)) t.diagnostic(error?.stack ?? String(error));
    throw failures[0];
  }
});
