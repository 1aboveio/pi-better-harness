import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { manageInstructions } from "../packages/pi-better-harness/lib/instructions.mjs";

const packages = fileURLToPath(new URL("../packages/", import.meta.url));
const background = join(packages, "pi-better-background-tasks/src/index.ts");
const audio = join(packages, "pi-better-read-aloud/src/index.ts");
const harness = join(packages, "pi-better-harness/extensions");
const theme = { fg: (_key, text) => text, bold: text => text, inverse: text => text };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-menus-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
  });
  return dir;
}

async function load(dir, paths) {
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir,
    settingsManager: SettingsManager.inMemory({ packages: [] }), additionalExtensionPaths: paths,
    noPromptTemplates: true, noThemes: true, noContextFiles: true });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  const commands = extensions.flatMap(extension => [...extension.commands.entries()]);
  assert.equal(new Set(commands.map(([name]) => name)).size, commands.length, "each slash name has one owner");
  return { commands: new Map(commands), skills: loader.getSkills().skills };
}

test("real Pi registers only the requested Harness entries, with every enabled action under either alias", async t => {
  const dir = fixture(t);
  const originalRemote = process.env.PI_BETTER_SERVER_ENABLE_REMOTE;
  process.env.PI_BETTER_SERVER_ENABLE_REMOTE = "1";
  t.after(() => {
    if (originalRemote === undefined) delete process.env.PI_BETTER_SERVER_ENABLE_REMOTE;
    else process.env.PI_BETTER_SERVER_ENABLE_REMOTE = originalRemote;
  });
  manageInstructions("enable", dir);
  const skill = join(dir, "skills", "fixture-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: fixture-skill\ndescription: Verify Pi skill discovery.\n---\n");
  const external = join(dir, "unrelated.ts");
  writeFileSync(external, 'export default pi => pi.registerCommand("unrelated", { description: "Third-party command", handler() {} });');
  const paths = [audio, background, join(packages, "pi-better-sandbox/index.ts"),
    join(packages, "pi-better-subagents/index.ts"), join(packages, "pi-better-goal/src/index.ts"),
    ...["task-context", "minimal-output", "recap", "supervisor", "harness-instructions", "settings"].map(name => join(harness, name, "index.ts")),
    join(harness, "server/remote.ts"), join(harness, "server/detach.ts"), external];
  const { commands, skills } = await load(dir, paths);
  assert.deepEqual([...commands.keys()].sort(), ["agents", "better-harness-settings", "goal", "harness-settings", "subagents", "unrelated"]);
  assert.equal(commands.get("agents").getArgumentCompletions, undefined);
  for (const [name, focus] of [["agents", /> Agent catalog/], ["subagents", /> Delegation mode/]]) {
    await commands.get(name).handler("", { mode: "tui", hasUI: true, sessionManager: { getBranch: () => [] }, ui: {
      notify(text) { assert.fail(text); },
      custom: build => new Promise(resolve => {
        const page = build({ terminal: { rows: 60 } }, theme, {}, resolve);
        assert.match(page.render(120).join("\n"), focus);
        page.handleInput("\x1b[C");
        assert.doesNotMatch(page.render(120).join("\n"), focus);
        page.handleInput("\x1b[D");
        assert.match(page.render(120).join("\n"), focus);
        page.handleInput("\x1b");
      }),
    } });
  }
  assert.ok(skills.some(skill => skill.name === "fixture-skill"));
  for (const name of ["harness-settings", "better-harness-settings"]) {
    const entry = commands.get(name);
    const routes = (await entry.getArgumentCompletions("")).map(item => item.value);
    assert.deepEqual(routes, ["agents", "better-activity", "detach", "dynamic-workflow", "goal", "ledger", "prompt-capture",
      "prompt-export", "prompt-import", "prompt-learning", "prompt-task-capture", "read-aloud", "read-aloud-stop",
      "recap-prompt", "remote", "sandbox", "subagents", "todo", "tool-output", "workflow"]);
    assert.deepEqual((await entry.getArgumentCompletions("todo pi")).map(item => item.value), ["todo pin auto", "todo pin on", "todo pin off"]);
    assert.equal(await entry.getArgumentCompletions("sandbox"), null, "Enter runs a complete action");
    const notices = [];
    await entry.handler("read-aloud-stop", { mode: "rpc", ui: { notify: text => notices.push(text) } });
    assert.match(notices[0], /playback/);
  }
  const tabs = [];
  await commands.get("harness-settings").handler("", { mode: "tui", sessionManager: { getBranch: () => [] }, ui: {
    notify(text) { assert.fail(text); },
    custom: build => new Promise(resolve => {
      const terminal = { rows: 90 };
      const page = build({ terminal }, theme, {}, resolve);
      for (let i = 0; i < 10; i++) {
        const lines = page.render(120);
        assert.equal(lines.length, 60);
        assert.equal(lines[2], "");
        tabs.push(lines.join("\n"));
        if (lines.some(line => line.includes("> Delegation mode"))) {
          terminal.rows = 24;
          const first = page.render(42);
          assert.equal(first.length, 16);
          assert.ok(first.every(line => !line.includes("Historical subagent waits")));
          for (let i = 0; i < 30; i++) page.handleInput("\x1b[B");
          const last = page.render(42);
          assert.deepEqual(last.slice(0, 3), first.slice(0, 3));
          assert.equal(last.length, first.length);
          assert.ok(last.some(line => line.includes("> Historical subagent waits")));
          for (let i = 0; i < 30; i++) page.handleInput("\x1b[A");
          terminal.rows = 90;
        }
        page.handleInput("\x1b[C");
      }
      page.handleInput("\x1b");
    }),
  } });
  assert.ok(tabs.every(screen => !screen.includes("Prompt manager") && !screen.includes("Supervision") && !screen.includes("Recovery commitments")));
  const expectedRows = [
    ["Current Todo", "Project ledgers", "Skill workflow", "Start or continue dynamic workflow"],
    ["Delegation mode", "Concurrent subagents", "Agent catalog", "Historical subagent waits"],
    ["Sandbox settings", "Sandbox activation", "Sandbox rules and diagnostics"],
    ["Inspect current activity"], ["Tool output"],
    ["Recap prompt", "Capture next response", "Capture task", "Load evaluation cases", "Export reviewed replay", "Case-based proposals"],
    ["Remote sessions", "Move session to host"], ["Read aloud", "Stop playback"],
  ];
  assert.ok(tabs.every(screen => !screen.includes("Manage agent definitions")));
  for (const rows of expectedRows) {
    assert.ok(tabs.some(screen => rows.every(row => screen.includes(row))), `One tab must contain ${rows.join(", ")}`);
  }
});

test("standalone packages share tabs for contributed controls and commands", async t => {
  const dir = fixture(t);
  const { commands } = await load(dir, [background, audio]);
  assert.deepEqual([...commands.keys()].sort(), ["better-harness-settings", "harness-settings"]);
  const screens = [];
  const notifications = [];
  await commands.get("better-harness-settings").handler("", { mode: "tui", ui: {
    notify: message => notifications.push(message),
    custom: build => new Promise(resolve => {
      const page = build({ terminal: { rows: 32 } }, theme, {}, resolve);
      screens.push(page.render(120).join("\n"));
      if (screens.length === 2) { page.handleInput("\x1b"); return; }
      assert.match(screens[0], /Background wait reviews/);
      for (let i = 0; i < 3 && !page.render(120).join("\n").includes("> Read aloud"); i++) page.handleInput("\x1b[C");
      assert.match(page.render(120).join("\n"), /> Read aloud/);
      page.handleInput("\x1b[B");
      page.handleInput("\r");
    }),
  } });
  assert.match(notifications[0], /playback/);
  assert.match(screens[1], /> Stop playback/);
});
