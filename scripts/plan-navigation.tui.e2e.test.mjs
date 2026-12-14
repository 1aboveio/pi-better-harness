import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const piBin = process.env.PI_TODO_TUI_CLI ?? process.env.PI_PLAN_TUI_CLI ?? join(repoRoot, "node_modules", ".bin", "pi");
const extensionPath = join(repoRoot, "packages", "pi-better-harness", "extensions", "task-context", "index.ts");
const testMouse = process.env.PI_TODO_TUI_MOUSE === "1" || process.env.PI_PLAN_TUI_MOUSE === "1";
const startupTimeoutMs = 30_000;

// @covers todo.passive-widget
// @level e2e
test("golden path: the todo stays passive and right arrow remains editor input", (t) => {
  const { command, reload, sendKey, sendLiteral, captureScreen, waitForScreen } = startPiSession(t);
  reload("/seed-todo");
  const initial = waitForScreen("the short Todo", (screen) => /^todo  1\/3 complete/im.test(screen));
  assertBlankRowBefore(initial, /^todo  1\/3 complete/im, "generic todo section");
  assert.match(initial, /●\s+2\s+Implement todo navigation\s+active/);
  const initialHeader = initial.split("\n").find((line) => /^todo(?:\s|$)/.test(line));
  assert.equal(initialHeader, "todo  1/3 complete · ●", "a short Todo has no fold caret and shows active work");
  assert.doesNotMatch(initial, /^› /m, "the todo starts visible but unfocused");
  assert.doesNotMatch(initial, /→ (plan|todo)/, "the footer does not advertise todo navigation");

  sendKey("Right");
  const unchanged = assertScreenNeverMatches(captureScreen, /^› /m, 500);
  assert.doesNotMatch(unchanged, /→ (plan|todo)/);
  sendLiteral("draft");
  waitForScreen("the typed draft", (screen) => editorText(screen) === "draft");
  assert.doesNotMatch(captureScreen(), /^› /m, "typing does not focus the todo");
  sendKey("C-u");
  command("/harness-settings todo hide");
  waitForScreen("the hidden short Todo", (screen) => !/^todo(?:\s|$)/m.test(screen));
  command("/harness-settings todo");
  const revealed = waitForScreen("the revealed short Todo", (screen) => /^todo  1\/3 complete/im.test(screen) &&
    screen.includes("Implement todo navigation") && !/^› /m.test(screen));
  assert.doesNotMatch(revealed, /after: step_1|↑↓ navigate/, "/harness-settings todo must reveal the compact overview, not the removed detail view");
});

// @covers todo.workflow-projection
// @level e2e
test("golden path: Rush-owned units appear in the real todo widget", (t) => {
  const { command, reload, resize, sendLiteral, waitForScreen, recordOutput } = startPiSession(t, {
    runId: "e2e-run", planRevision: 7, warehouseCanaryRequired: false,
    fleet: { explore: { status: "succeeded" }, implement: { status: "pending" } },
    issues: [
      { id: "214", title: "Extract shared core", stage: "done", status: "in-flight", headSha: "abc", reviewedHead: "abc", delivery: "ci", dependsOn: [] },
      { id: "215", title: "Add mux support", stage: "done", status: "blocked", headSha: "def", reviewedHead: "def", delivery: "ci", dependsOn: [] },
    ],
  });
  reload("/seed-rush");
  const widget = waitForScreen("the Rush Todo", (screen) => screen.includes("rush-issues · rev 7") && screen.includes("Extract shared core"));
  assertBlankRowBefore(widget, /^todo  0\/2 complete/i, "Rush todo section");
  const rushHeader = widget.split("\n").find((line) => /^todo(?:\s|$)/.test(line));
  assert.equal(rushHeader, "todo  0/2 complete · ●", "the icon reflects the reviewed issue in CI");
  assert.match(widget, /◑ +#214 +Extract shared core +│ Implement 2\/2/);
  const tasks = widget.split("\n").filter(line => line.includes(" │ "));
  assert.deepEqual(tasks.map(line => line.split(" │ ")[0].trimEnd()).filter(Boolean), [
    "◑ #214 Extract shared core", "! #215 Add mux support",
  ]);
  assert.equal(tasks[0].indexOf("│"), 49);
  assert.doesNotMatch(widget, /Old generic step/);
  const dividerAt = (screen, column) => screen.split("\n").some(line => line.includes("#214") && line.indexOf("│") === column);
  command("/harness-settings todo split 3:2");
  let adjusted = waitForScreen("the 3:2 Rush split", screen => dividerAt(screen, 59));
  if (testMouse) {
    const y = adjusted.split("\n").findIndex(line => line.includes("#214") && line.includes(" │ ")) + 1;
    const output = recordOutput();
    sendLiteral(`\x1b[<35;60;${y}M`);
    waitForScreen("the divider resize cursor", () => output().includes("\x1b]22;ew-resize\x1b\\"));
    sendLiteral("\x1b[<35;1;1M");
    waitForScreen("the default cursor outside the plan", () => output().includes("\x1b]22;\x1b\\"));
    sendLiteral(`\x1b[<0;60;${y}M\x1b[<32;40;${y}M`);
    waitForScreen("the dragged Rush divider", screen => dividerAt(screen, 39)); // while the button is still held
    sendLiteral("\x1b[<0;40;1m"); // release above the widget after the pointer leaves it
    reload();
    adjusted = waitForScreen("the saved Rush divider after reload", screen => dividerAt(screen, 39));
    assert.match(adjusted, /#215 Add mux support/);
  }
  command("/harness-settings todo split 1:1");
  waitForScreen("the 1:1 Rush split", screen => dividerAt(screen, 49));
  command("/harness-settings todo hide");
  waitForScreen("the hidden Rush Todo", (screen) => !/^todo(?:\s|$)/m.test(screen));
  command("/harness-settings todo");
  const revealed = waitForScreen("the revealed Rush Todo", (screen) => screen.includes("rush-issues · rev 7") &&
    /^todo  0\/2 complete/im.test(screen) && !/^› /m.test(screen));
  assert.match(revealed, /#214 Extract shared core +│ Implement 2\/2/);
  assert.match(revealed, /Review ✓2\/2 ─┬ ─→ Ship/);
  assert.match(revealed, /Ship !1 ●1/);
  assert.match(revealed, /Extract shared core/);
  assert.match(revealed, /Add mux support/);
  assert.doesNotMatch(revealed, /done · in-flight|after: #214|↑↓ navigate/,
    "the workflow overview does not open the removed detail view");
  resize(40, 32);
  const narrow = waitForScreen("the narrow Rush layout", screen => /#214[^│\n]*│ Implement 2\/2/.test(screen) && screen.includes("↺ Review") &&
    !screen.includes("Extract shared core"));
  assert.match(narrow, /↳ Fix —/);
  resize(35, 32);
  const stacked = waitForScreen("the stacked Rush layout", screen => /^Implement 2\/2$/m.test(screen) && screen.includes("↺ Review"));
  assert.match(stacked, /#215[^]*\nImplement 2\/2/);
});

// @covers todo.compact-folding
// @level e2e
test("long todos fold through commands, survive reload, and accept fullscreen mouse clicks", (t) => {
  const { command, reload, resize, sendKey, sendLiteral, waitForScreen } = startPiSession(t);
  reload("/seed-long-todo");
  let screen = waitForScreen("the default folded Todo", (value) => value.includes("... 4 more steps"));
  assert.doesNotMatch(screen, /Long task 9/);
  assert.equal(todoHeader(screen), "todo ▸  0/9 complete", "the fold caret follows the Todo title at the compact width");
  command("/harness-settings todo expand");
  screen = waitForScreen("the expanded Todo", (value) => /○\s+9\s+Long task 9/.test(value));
  assert.equal(todoHeader(screen), "todo ▾  0/9 complete");
  reload();
  screen = waitForScreen("the expanded Todo after reload", (value) => /○\s+9\s+Long task 9/.test(value));
  assert.equal(todoHeader(screen), "todo ▾  0/9 complete", "reload keeps the expanded Todo and its caret state");
  command("/harness-settings todo collapse");
  screen = waitForScreen("the Todo to collapse by command", (value) => value.includes("... 4 more steps") && !/○\s+9\s+Long task 9/.test(value));
  assert.equal(todoHeader(screen), "todo ▸  0/9 complete");
  resize(40, 32);
  screen = waitForScreen("the folded Todo at 40 columns", (value) => todoHeader(value) === "todo ▸  0/9 complete" && value.includes("... 4 more steps"));
  assert.ok(Math.max(...screen.split("\n").map((line) => line.trimEnd().length)) <= 40, "the terminal is actually 40 columns");
  assert.ok(todoHeader(screen).length <= 40, "the compact header fits a 40-column terminal");
  assert.equal(screen.split("\n").filter((line) => /^todo(?:\s|$)/.test(line)).length, 1, "the header never wraps into two rows");
  sendLiteral("narrow-editor-draft");
  screen = waitForScreen("a draft in the narrow editor", (value) => editorText(value) === "narrow-editor-draft");
  assert.ok(!screen.split("\n").some((line) => line.includes("narrow-editor-draft") && /todo/.test(line)), "the Todo widget stays out of the editor row at 40 columns");
  sendKey("C-u");
  resize(100, 32);
  screen = waitForScreen("the clear wide editor", (value) => editorText(value) === "");
  if (testMouse) {
    const clickHeading = (value) => {
      const rows = value.split("\n");
      const y = rows.findIndex((line) => /^todo\s+[▸▾]\s{2}0\/9/i.test(line));
      assert.ok(y >= 0, `todo heading missing:\n${value}`);
      const x = rows[y].toLowerCase().indexOf("todo");
      sendLiteral(`\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`);
    };
    clickHeading(screen);
    screen = waitForScreen("the Todo to expand by mouse", (value) => /○\s+9\s+Long task 9/.test(value));
    clickHeading(screen);
    waitForScreen("the Todo to collapse by mouse", (value) => value.includes("... 4 more steps") && !/○\s+9\s+Long task 9/.test(value));
    sendLiteral("still editing");
    waitForScreen("typing after the mouse clicks", (value) => editorText(value) === "still editing");
  }
});

test("dynamic Todo keeps tasks beside the review loop and reflows in a narrow terminal", (t) => {
  const { command, reload, resize, waitForScreen } = startPiSession(t);
  reload("/seed-dynamic");
  resize(160, 35);
  const graph = waitForScreen("the wide dynamic Todo", screen => /✓ Draft report +│ ✓ Draft report ─→ · Review draft/.test(screen));
  assert.match(graph, /○ Revise draft +│ +└─ ○ Revise draft ←─+┘/);
  assert.match(graph, /┬ ─→ · Deliver report/);
  assert.doesNotMatch(graph, /Review draft waiting|Revise draft ready/);
  resize(40, 35);
  const narrow = waitForScreen("the narrow dynamic Todo", screen => screen.includes("↺ Review draft") && screen.includes("↓ · Deliver report"));
  assert.match(narrow, /^✓ Draft[^│\n]*│ ✓ Draft report/m);
  resize(30, 35);
  waitForScreen("the stacked dynamic Todo", screen => screen.includes("↺ Review draft") && /^✓ Draft report *$/m.test(screen) && !screen.includes("│ ✓ Draft report"));
  resize(120, 35);
  command("/harness-settings todo split 2:1");
  waitForScreen("the 2:1 dynamic Todo split", screen => screen.split("\n").some(line => line.startsWith("✓ Draft report") && line.indexOf("│") === 79));
});

function startPiSession(t, rushPlan) {
  assert.equal(spawnSync("tmux", ["-V"], { stdio: "ignore" }).status, 0, "real TUI todo rendering requires tmux");
  const fixtures = mkdtempSync(join(tmpdir(), "pi-todo-navigation-"));
  const socket = `todo-navigation-${process.pid}-${fixtures.slice(-6)}`;
  const agentDir = join(fixtures, "agent");
  const readyPath = join(fixtures, "ready");
  const probePath = join(fixtures, "seed-todo.mjs");
  const runDir = join(fixtures, ".resolve-issues", "rush", "e2e-run");
  const rushPath = join(runDir, "task-plan.json");
  t.after(() => {
    spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore", timeout: 5_000 });
    rmSync(fixtures, { recursive: true, force: true });
  });
  if (rushPlan) {
    mkdirSync(runDir, { recursive: true });
    writeFileSync(rushPath, JSON.stringify(rushPlan));
  }
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    tuiMode: "fullscreen",
    packages: [],
    quietStartup: true,
    piBetterHarness: { outcomeTodo: { version: 1, enabled: true } },
  }));
  writeFileSync(probePath, seedTodoExtension(readyPath, rushPath));
  const launch = [
    `cd ${shellQuote(fixtures)}`,
    "&& exec env",
    `PI_CODING_AGENT_DIR=${shellQuote(agentDir)}`,
    "PI_OFFLINE=1",
    "OPENAI_API_KEY=sk-todo-e2e-placeholder",
    shellQuote(piBin),
    `-e ${shellQuote(extensionPath)}`,
    `-e ${shellQuote(probePath)}`,
    "--approve",
    "--no-skills",
    "--no-context-files",
    `--session-dir ${shellQuote(join(fixtures, "sessions"))}`,
    "--name todo-navigation-e2e",
    "--model openai/gpt-4o-mini",
  ].join(" ");
  const tmux = (...args) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8", timeout: 5_000 });
  tmux("start-server", ";", "set-option", "-gw", "remain-on-exit", "on", ";",
    "new-session", "-d", "-s", "test", "-x", "100", "-y", "32", launch);

  const captureScreen = () => {
    const [status, ...rows] = tmux("display-message", "-p", "-t", "test", "#{?pane_dead,Pi exited (status #{pane_dead_status}),}",
      ";", "capture-pane", "-t", "test", "-p").split("\n");
    const screen = rows.join("\n").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
    if (status) throw new Error(`${status}. Current screen:\n${screen}`);
    return screen;
  };
  const waitForScreen = (what, matches, timeoutMs = 10_000) => {
    const deadline = performance.now() + timeoutMs;
    let screen;
    do {
      screen = captureScreen();
      if (matches(screen)) return screen;
      Atomics.wait(sleeper, 0, 0, 50);
    } while (performance.now() < deadline);
    throw new Error(`Timed out waiting for ${what}. Current screen:\n${screen}`);
  };
  const sendKey = (key) => tmux("send-keys", "-t", "test", key);
  const sendLiteral = (text) => tmux("send-keys", "-t", "test", "-l", text);
  const command = (text) => {
    sendLiteral(`\x1b[200~${text}\x1b[201~`);
    waitForScreen(`the editor to contain ${text}`, (screen) => editorText(screen) === text);
    sendKey("Enter");
    waitForScreen(`the editor to submit ${text}`, (screen) => editorText(screen) !== text);
  };
  const reload = (text = "/reload") => {
    rmSync(readyPath, { force: true });
    command(text);
    // session_start runs before the reload box gives the editor focus again.
    waitForScreen(`${text} to restore the editor`, (screen) => existsSync(readyPath) &&
      screen.includes("Reloaded keybindings") && editorText(screen) === "");
  };
  const resize = (width, height) => {
    tmux("resize-window", "-t", "test", "-x", String(width), "-y", String(height));
    waitForScreen(`the editor to resize to ${width} columns`, (screen) => screen.split("\n").includes("─".repeat(width)));
  };
  waitForScreen("Pi to start the session and render the editor", (screen) =>
    existsSync(readyPath) && editorText(screen) === "", startupTimeoutMs);
  const recordOutput = () => {
    const path = join(fixtures, "terminal.log");
    writeFileSync(path, "");
    tmux("pipe-pane", "-t", "test", `cat > ${shellQuote(path)}`);
    return () => readFileSync(path, "utf8");
  };
  return { command, reload, resize, sendKey, sendLiteral, captureScreen, waitForScreen, recordOutput };
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function editorText(screen) {
  const rows = screen.split("\n");
  const borders = rows.flatMap((row, index) => (/^─{20,}$/u.test(row) ? [index] : []));
  return borders.length < 2 ? null : rows.slice(borders[0] + 1, borders[1]).join("\n").trim();
}

function todoHeader(screen) {
  return screen.split(/\r?\n/).map((line) => line.trimEnd()).find((line) => /^todo(?:\s|$)/.test(line));
}

function seedTodoExtension(readyPath, rushPath) {
  return `import { writeFileSync } from "node:fs";
export default function(pi) {
  pi.on("session_start", () => {
    writeFileSync(${JSON.stringify(readyPath)}, "ready");
  });
  pi.registerCommand("seed-todo", {
    description: "Seed todo navigation fixture",
    handler: async (_args, ctx) => {
      const now = Math.floor(Date.now() / 1000);
      pi.appendEntry("pi-better-plan", {
        version: 1,
        kind: "set",
        at: now,
        plan: {
          version: 1,
          planId: "plan_e2e",
          revision: 1,
          steps: [
            { id: "step_1", step: "Inspect the navigator", status: "completed" },
            { id: "step_2", step: "Implement todo navigation", status: "in_progress" },
            { id: "step_3", step: "Verify the terminal journey", status: "pending" }
          ],
          createdAt: now,
          updatedAt: now
        }
      });
      await ctx.reload();
    }
  });
  pi.registerCommand("seed-dynamic", {
    handler: async (_args, ctx) => {
      pi.appendEntry("pi-better-harness:dynamic-workflow", { version: 1, run: {
        id: "report-example", revision: 3, objective: "Publish the interview report", criteria: ["Both sources verified"],
        steps: [
          { id: "draft", title: "Draft report", output: "Draft" },
          { id: "review", title: "Review draft", dependsOn: ["draft"], output: "Verdict", review: { artifact: "draft", revision: "fix" } },
          { id: "fix", title: "Revise draft", output: "Revised report" },
          { id: "ship", title: "Deliver report", dependsOn: ["review"], output: "Receipt" }
        ],
        history: [{ step: "draft", result: "draft.md" }, { step: "review", version: 1, verdict: "changes_requested", result: "Verify second source" }],
        catalogChoices: [], workers: {}
      } });
      await ctx.reload();
    }
  });
  pi.registerCommand("seed-rush", {
    description: "Seed Rush workflow plan fixture",
    handler: async (_args, ctx) => {
      pi.appendEntry("pi-better-plan", { version: 1, kind: "set", at: Date.now(), plan: {
        version: 1, planId: "generic", revision: 1,
        steps: [{ id: "old", step: "Old generic step", status: "in_progress" }],
        createdAt: Date.now(), updatedAt: Date.now()
      } });
      pi.appendEntry("pi-better-workflow", { version: 1, kind: "set", owner: {
        name: "rush-issues", path: "fixture", role: "coordinator", planOwner: "workflow"
      } });
      pi.appendEntry("pi-better-workflow-plan", { version: 1, kind: "set", owner: "rush-issues",
        path: ${JSON.stringify(rushPath)}, runId: "e2e-run" });
      await ctx.reload();
    }
  });
  pi.registerCommand("seed-long-todo", {
    description: "Seed a compact todo fixture",
    handler: async (_args, ctx) => {
      pi.appendEntry("pi-better-plan", { version: 1, kind: "set", at: Date.now(), plan: {
        version: 1, planId: "long-plan", revision: 1,
        steps: Array.from({ length: 9 }, (_, index) => ({ id: "long_" + index, step: "Long task " + (index + 1), status: "pending" })),
        createdAt: Date.now(), updatedAt: Date.now()
      } });
      await ctx.reload();
    }
  });
}
`;
}

function assertScreenNeverMatches(captureScreen, pattern, durationMs) {
  const deadline = performance.now() + durationMs;
  let screen = "";
  while (performance.now() < deadline) {
    screen = captureScreen();
    assert.doesNotMatch(screen, pattern);
    Atomics.wait(sleeper, 0, 0, 25);
  }
  return screen;
}

function assertBlankRowBefore(screen, headingPattern, sectionName) {
  const rows = screen.split(/\r?\n/).map((line) => line.trimEnd());
  const headingIndex = rows.findIndex((line) => headingPattern.test(line.trim()));
  assert.ok(headingIndex > 0, `${sectionName} heading must be visible:\n${screen}`);
  assert.equal(rows[headingIndex - 1]?.trim(), "", `${sectionName} must have one blank row above its heading:\n${screen}`);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
