import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeMeta as writeTaskMeta } from "../packages/pi-better-background-tasks/src/registry.ts";
import { writeMeta as writeSubagentMeta } from "../packages/pi-better-subagents/registry.ts";
import { prepareOwnedRuntime, removeOwnedFixture, stopOwnedRuntime } from "./test-support/remove-owned-fixture.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const extensionRoot = resolve(process.env.PI_HARNESS_E2E_PACKAGE_ROOT ?? repoRoot);
const piBin = process.env.PI_NAVIGATOR_CLI ?? join(repoRoot, "node_modules", ".bin", "pi");
const sdkRequire = createRequire(realpathSync(piBin));
const { visibleWidth } = await import(pathToFileURL(sdkRequire.resolve("@earendil-works/pi-tui")).href);
const mouseRouting = existsSync(join(dirname(createRequire(realpathSync(piBin)).resolve("@earendil-works/pi-tui")), "tui-alt-screen.js"));
const goldenSession = `pi-navigator-e2e-${process.pid}`;
const closeSession = `pi-navigator-close-e2e-${process.pid}`;
const refocusSession = `pi-navigator-refocus-e2e-${process.pid}`;
const replaceSession = `pi-navigator-replace-e2e-${process.pid}`;
const wrapSession = `pi-navigator-wrap-e2e-${process.pid}`;
const diagnosticSession = `pi-navigator-diagnostic-e2e-${process.pid}`;
const clickSession = `pi-navigator-click-e2e-${process.pid}`;
// Each test drives its own private tmux server; these point at the active one.
let session = goldenSession;
let tmuxArgs = ["-L", session];
const evidenceDir = resolve(process.env.PI_NAVIGATOR_EVIDENCE_DIR ?? join(tmpdir(), `${goldenSession}-evidence`));
const unicodeLog = `GOLDEN_LOG_BEGIN${"甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳".repeat(4)}GOLDEN_LOG_END`;
const taskTitle = `background golden path ${"中文任务标题".repeat(8)}`;
// Keep the private Unix socket below macOS's 103-byte limit.
const fixtures = realpathSync(mkdtempSync("/tmp/pi-nav-"));
const agentDir = join(fixtures, "agent");
const serverDir = join(agentDir, "server");
let runtimeOwner;
const launches = [];
let launchSequence = 0;
const WARMUP_TIMEOUT_MS = 60_000;
const defaultSubagentId = `sa_navigator_e2e_${process.pid}`;
const defaultTaskId = `bg_navigator_e2e_${process.pid}`;
const dummyWorkers = [];
const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const skip = hasTmux || process.env.CI || process.env.PI_NAVIGATOR_REQUIRE_TMUX
  ? false
  : "requires tmux for a real terminal session (test:golden requires it)";
// Fullscreen mouse exists only on newer Pi hosts. A keyboard-only SDK is not a
// passing mouse run, so the pointer journey skips unless one is supplied.
const mouseSkip = skip || (mouseRouting || process.env.PI_NAVIGATOR_MOUSE === "1"
  ? false
  : "requires a fullscreen mouse-capable Pi host; set PI_NAVIGATOR_MOUSE=1 and PI_NAVIGATOR_CLI to one");

// Populate only the module cache. Do not run extension factories or session
// handlers here: their first execution must retain the journey's 10s budget.
before(async (t) => {
  if (skip) return;
  mkdirSync(evidenceDir, { recursive: true });
  assertPrivateRegistry();
  assert.ok(hasTmux, "the navigator warmup requires tmux");
  // Prepare the immutable runtime separately from the UI journey's readiness budget.
  runtimeOwner = await prepareOwnedRuntime(agentDir);
  if (!/\.[cm]?js$/.test(realpathSync(piBin))) {
    t.diagnostic("Import setup skipped for a compiled Pi host; its embedded loader owns compilation.");
    return;
  }
  const result = spawnSync(process.execPath, [join(repoRoot, "scripts", "warm-tui-imports.mjs"), extensionRoot, piBin], {
    cwd: repoRoot, encoding: "utf8", timeout: WARMUP_TIMEOUT_MS,
  });
  writeFileSync(join(evidenceDir, "import-setup.log"), `${result.stdout ?? ""}${result.stderr ?? ""}`);
  assert.ifError(result.error);
  assert.equal(result.status, 0, `extension import setup failed: ${result.stderr}`);
});

after(async () => {
  for (const launch of launches) stopLaunch(launch);
  for (const worker of dummyWorkers) {
    try { process.kill(-worker.pid, "SIGKILL"); } catch { /* already stopped */ }
  }
  // Stop the registry writer before removing the state it supervises.
  await stopOwnedRuntime(serverDir, runtimeOwner);
  // The registries live under the private TMPDIR from scripts/isolate-registry.mjs,
  // which removes it at exit. Never touch registries in any other TMPDIR (the tests
  // refuse to seed without the preload, so there is nothing of ours there).
  if (isPrivateRegistry()) {
    rmSync(join(tmpdir(), "pi-better-subagents"), { recursive: true, force: true });
    rmSync(join(tmpdir(), "pi-better-background-tasks"), { recursive: true, force: true });
  }
  removeOwnedFixture(fixtures);
});

function isPrivateRegistry() {
  const isolated = process.env.PI_SCRIPTS_TEST_ISOLATED_TMPDIR;
  return Boolean(isolated) && tmpdir() === isolated;
}

function assertPrivateRegistry() {
  assert.ok(isPrivateRegistry(),
    "run with --import ./scripts/isolate-registry.mjs so the seeded runs stay out of the machine registry");
}

// @covers navigator.detail-overlay navigator.unicode-rendering
// @level e2e
test("golden path: navigate both providers and read complete Unicode logs without a TUI crash", { skip }, (t) => {
  mkdirSync(evidenceDir, { recursive: true });
  t.diagnostic(`terminal evidence: ${evidenceDir}`);
  try {
    assertPrivateRegistry();
    assert.ok(hasTmux, "navigator golden path requires tmux; skipping cannot satisfy this gate");
    assert.ok(existsSync(piBin), `workspace Pi binary is missing: ${piBin}`);
    assert.ok(existsSync(join(extensionRoot, "package.json")), `extension package is missing: ${extensionRoot}`);

    const { state, piPid } = launchPi(goldenSession);
    seedNavigatorState({ cwd: state.cwd, sessionId: state.sessionId, piPid });

    sendKey("Left");
    const overview = waitForScreen((screen) => screen.includes("subagent golden path")
      && screen.includes("background golden path") && screen.includes("中文")
      && !screen.includes("provider Background Tasks") && !screen.includes("provider Subagents"));
    saveScreen("overview", overview);
    assertNoPersistentFooterBadges(overview);
    assertBlankRowBefore(overview, "subagents", "navigator section");
    sendKey("Down");
    const subagentPage = waitForScreen((screen) => screen.includes("subagent golden path") && screen.includes("provider Subagents")
      && screen.includes("transcript · latest 25 rows") && hasSettledInputFrame(screen));
    saveScreen("subagent-detail", subagentPage);
    assertSingleInputFrame(subagentPage, "subagent detail");
    assert.match(subagentPage.split("\n")[0], /中文.*\.\.\.\s*$/, "long Unicode subagent title must fit with a visible truncation marker");
    assert.match(subagentPage, /transcript · latest 25 rows/, "subagent detail must default to a 25-row transcript tail");
    assert.match(subagentPage, /← main/, "subagent detail must use the structured transcript renderer");
    assertSubagentMetadata(subagentPage, "40-row subagent detail");
    // Assignment revision/reason/process/evidence occupy four additional rows.
    // Metadata always renders; latest 25 is a cap on the remaining transcript space.
    assert.deepEqual(transcriptRows(subagentPage), rowRange(22, 30), "a 40-row terminal shows the newest transcript rows that fit below the metadata");
    assertDetailBounds(subagentPage, 100, 40, "40-row subagent detail");

    execFileSync("tmux", [...tmuxArgs, "resize-window", "-t", session, "-y", "60"]);
    // A resize repaints the whole pane; wait for the input frame too so the capture is not mid-redraw.
    const expandedPage = waitForScreen((screen) => screen.includes("transcript · latest 25 rows") && screen.includes("transcript-row-07")
      && hasSettledInputFrame(screen));
    saveScreen("expanded-subagent-detail", expandedPage);
    assertSingleInputFrame(expandedPage, "expanded subagent detail");
    assertSubagentMetadata(expandedPage, "60-row subagent detail");
    assertDetailBounds(expandedPage, 100, 60, "60-row subagent detail");
    // The 25-row cap includes the transcript's closing fence line, so rows 07-30 are the newest 24 content rows.
    assert.deepEqual(transcriptRows(expandedPage), rowRange(7, 30), "a 60-row terminal fits the whole 25-row cap");
    sendKey("l");
    const shortPage = waitForScreen((screen) => screen.includes("transcript · latest 10 rows") && hasSettledInputFrame(screen));
    saveScreen("short-subagent-detail", shortPage);
    assertSubagentMetadata(shortPage, "10-row subagent detail");
    assertDetailBounds(shortPage, 100, 60, "10-row subagent detail");
    assert.deepEqual(transcriptRows(shortPage), rowRange(22, 30), "l switches to the latest 10 rows");
    sendKey("l");
    const restoredPage = waitForScreen((screen) => screen.includes("transcript · latest 25 rows")
      && screen.includes("transcript-row-07") && hasSettledInputFrame(screen));
    saveScreen("restored-subagent-detail", restoredPage);
    assert.deepEqual(transcriptRows(restoredPage), rowRange(7, 30), "switching back restores the whole 25-row cap");
    assertDetailBounds(restoredPage, 100, 60, "restored subagent detail");
    execFileSync("tmux", [...tmuxArgs, "resize-window", "-t", session, "-y", "40"]);
    const shrunkPage = waitForScreen((screen) => screen.split(/\r?\n/).length === 41
      && screen.includes("transcript · latest 25 rows") && !screen.includes("transcript-row-21")
      && screen.includes("transcript-row-22") && hasSettledInputFrame(screen));
    saveScreen("shrunk-subagent-detail", shrunkPage);
    assertSubagentMetadata(shrunkPage, "resized-back subagent detail");
    assert.deepEqual(transcriptRows(shrunkPage), rowRange(22, 30), "shrinking back preserves the newest rows without overlap");
    assertDetailBounds(shrunkPage, 100, 40, "resized-back subagent detail");

    sendKey("Down");
    for (const width of [100, 80]) {
      execFileSync("tmux", [...tmuxArgs, "resize-window", "-t", session, "-x", String(width), "-y", "40"]);
      const taskPage = waitForScreen((screen) => screen.includes("provider Background Tasks")
        && screen.includes("中文") && screen.includes("GOLDEN_LOG_BEGIN")
        // On fullscreen hosts the pane border can resize one frame before the title.
        && /\.\.\.\s*$/.test(screen.split("\n")[0] ?? "") && hasSettledInputFrame(screen)
        && screen.split(/\r?\n/).some((line) => line.trimEnd() === "─".repeat(width)));
      saveScreen(`background-detail-${width}`, taskPage);
      assertSingleInputFrame(taskPage, `background-task detail at ${width} columns`);
      assertDetailBounds(taskPage, width, 40, `background-task detail at ${width} columns`);
      for (const field of ["provider", "kind", "elapsed", "cwd", "pid", "pgid"]) {
        assert.match(taskPage, new RegExp(`^\\s+${field}\\s+\\S`, "m"), `background-task detail at ${width} columns: ${field} metadata must stay visible`);
      }
      assert.match(taskPage.split("\n")[0], /\.\.\.\s*$/, "long Unicode title must show truncation rather than overflow the terminal");
      assert.match(taskPage, /log(?: tail)? · latest 25 rows/, "background-task detail must default to a 25-row log tail");
      assert.ok(taskPage.replace(/\s/g, "").includes(unicodeLog), `wrapped log lost content at ${width} columns:\n${taskPage}`);
    }

    const expandedCommand = waitForScreen((screen) => screen.includes("provider Background Tasks")
      && screen.includes("Enter collapse") && hasSettledInputFrame(screen));
    assert.match(expandedCommand, /Enter collapse/, "the command section starts expanded");
    sendKey("Enter");
    const foldedCommand = waitForScreen((screen) => screen.includes("provider Background Tasks")
      && screen.includes("Enter expand") && /^\s+command\s+.*folded\s*$/m.test(screen) && hasSettledInputFrame(screen));
    saveScreen("background-command-folded", foldedCommand);
    sendKey("Enter");
    const unfoldedCommand = waitForScreen((screen) => screen.includes("provider Background Tasks")
      && screen.includes("Enter collapse") && screen.includes("GOLDEN_LOG_BEGIN") && hasSettledInputFrame(screen));
    saveScreen("background-command-unfolded", unfoldedCommand);

    sendKey("Escape");
    waitForScreen((screen) => !screen.includes("provider Background Tasks"));
    execFileSync("tmux", [...tmuxArgs, "send-keys", "-t", session, "-l", "golden-editor-alive"]);
    const returned = waitForScreen((screen) => screen.includes("golden-editor-alive") && !screen.includes("provider Background Tasks"));
    saveScreen("returned-to-editor", returned);
    assertNoPersistentFooterBadges(returned);
    writeResult("pass");
  } catch (error) {
    try { saveScreen("failure", captureScreen()); } catch { /* The TUI may have exited. */ }
    writeResult("fail", String(error));
    throw error;
  }
});

// @covers navigator.pointer-detail
// @level e2e
test("plain left clicks open each provider's own detail while headers, blanks and modifiers stay inert", { skip: mouseSkip }, () => {
  assertPrivateRegistry();
  assert.ok(hasTmux, "the pointer journey needs a real terminal");
  assert.ok(mouseRouting, "the pointer journey needs a fullscreen mouse-capable Pi host");
  mkdirSync(evidenceDir, { recursive: true });
  // Only the pointer journey opts into fullscreen; the keyboard journeys keep
  // the host's own TUI mode and its existing layout expectations.
  mkdirSync(join(fixtures, "agent"), { recursive: true });
  writeFileSync(join(fixtures, "agent", "settings.json"), JSON.stringify({ tuiMode: "fullscreen", packages: [], quietStartup: true }));
  const { state, piPid } = launchPi(clickSession);
  seedNavigatorState({
    cwd: state.cwd, sessionId: state.sessionId, piPid,
    subagentId: `sa_navigator_click_${process.pid}`, taskId: `bg_navigator_click_${process.pid}`,
  });
  const press = (y, button = 0) => sendLiteral(`\x1b[<${button};5;${y + 1}M`);
  const release = (y, button = 0) => sendLiteral(`\x1b[<${button};5;${y + 1}m`);
  const click = (y, button = 0) => { press(y, button); release(y, button); };
  const rowY = (needle) => {
    const y = captureScreen().split(/\r?\n/).findIndex((line) => line.includes(needle));
    assert.ok(y >= 0, `row ${needle} must be visible before clicking:\n${captureScreen()}`);
    return y;
  };
  const assertNoDetail = (durationMs = 400) => {
    const deadline = Date.now() + durationMs;
    while (Date.now() < deadline) {
      assert.doesNotMatch(captureScreen(), /provider (?:Subagents|Background Tasks)/, "a rejected pointer gesture must not open detail");
      sleep(40);
    }
  };

  // The rail mounts its rows when first focused; unfocusing leaves the same
  // rows visible with no keyboard selection, so the next gesture is a plain
  // pointer click rather than the navigator's Left-key path.
  sendKey("Left");
  waitForScreen((screen) => screen.includes("subagent golden path") && screen.includes("background golden path") && /^› /m.test(screen));
  sendKey("Left");
  waitForScreen((screen) => screen.includes("subagent golden path") && screen.includes("background golden path") && screen.includes("← work navigator") && !/^› /m.test(screen));
  // A real terminal sends one-based SGR coordinates for moves, presses and releases.
  const layoutPointer = (label, button, event) => {
    const y = rowY(label);
    const line = captureScreen().split("\n")[y];
    const x = visibleWidth(line.slice(0, line.indexOf(label))) + 1;
    sendLiteral(`\x1b[<${button};${x};${y + 1}${event}`);
  };
  const styledSwitchRow = () => execFileSync("tmux", [...tmuxArgs, "capture-pane", "-t", session, "-pe"], { encoding: "utf8" })
    .split("\n")[rowY("[Flat] / Tree")];
  const unhighlighted = styledSwitchRow();
  const terminalLog = join(fixtures, "terminal.log");
  writeFileSync(terminalLog, "");
  execFileSync("tmux", [...tmuxArgs, "pipe-pane", "-t", session, `cat > ${shellQuote(terminalLog)}`]);
  layoutPointer("[Flat] / Tree", 35, "M");
  waitForScreen(() => styledSwitchRow() !== unhighlighted && readFileSync(terminalLog, "utf8").includes("\x1b]22;pointer\x1b\\"));
  sendLiteral("\x1b[<35;1;1M"); // Move outside the entire Navigator.
  waitForScreen(() => styledSwitchRow() === unhighlighted && readFileSync(terminalLog, "utf8").includes("\x1b]22;\x1b\\"));
  execFileSync("tmux", [...tmuxArgs, "pipe-pane", "-t", session]);
  for (const [from, to, value] of [["[Flat] / Tree", "Flat / [Tree]", "tree"], ["Flat / [Tree]", "[Flat] / Tree", "flatten"]]) {
    layoutPointer(from, 0, "M");
    layoutPointer(from, 0, "m");
    waitForScreen(screen => screen.includes(to));
    assert.equal(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).piBetterHarness.navigatorView, value);
  }
  const subagentY = rowY("subagent golden path");
  const taskY = rowY("background golden path");
  const headerY = rowY("subagents");
  const shortcutY = rowY("work navigator");
  const blankY = captureScreen().split(/\r?\n/).findIndex((line, index) => index > 1 && line === "");
  assert.ok(blankY > 0, "the list has a blank separator row to reject");

  // A plain press claims the row without opening anything; Pi synthesizes the
  // click only from the release on that same row, the way a real terminal does.
  press(subagentY);
  assertNoDetail(500);
  release(subagentY);
  const subagentDetail = waitForScreen((screen) => screen.includes("provider Subagents") && screen.includes("subagent golden path"));
  assert.match(subagentDetail, /^━━ subagent golden path/m, "the clicked row's own detail is the one that opens");
  assert.match(subagentDetail, new RegExp(`id\\s+sa_navigator_click_${process.pid}`));
  assert.doesNotMatch(subagentDetail, /provider Background Tasks/, "the other provider's detail must not open");
  assertSingleInputFrame(subagentDetail, "clicked subagent detail");
  saveScreen("click-subagent-detail", subagentDetail);
  sendKey("Escape");
  waitForScreen((screen) => !screen.includes("provider ") && screen.includes("← work navigator"));

  // Headers, the blank separator and the shortcut text to the left of the switch are inert.
  for (const y of [headerY, blankY, shortcutY]) {
    click(y);
    assertNoDetail(300);
  }
  // A modified left click is not a plain click and must not open detail either.
  click(subagentY, 4 /* SGR shift+left */);
  assertNoDetail(400);

  // Resize narrow, then click the other provider's row: the pointer resolves
  // the row by structure rather than by untruncated text.
  execFileSync("tmux", [...tmuxArgs, "resize-window", "-t", session, "-x", "80", "-y", "40"]);
  waitForScreen((screen) => { const max = Math.max(...screen.split(/\r?\n/).map((line) => line.trimEnd().length)); return max <= 80 && screen.includes("background golden path"); });
  const narrowTaskY = rowY("background golden path");
  click(narrowTaskY);
  const taskDetail = waitForScreen((screen) => screen.includes("provider Background Tasks") && hasSettledInputFrame(screen));
  assert.match(taskDetail, /^━━ background golden path/m, "the second provider opens its own detail");
  assert.doesNotMatch(taskDetail, /provider Subagents/, "the previous row's detail must not stay mounted");
  assertSingleInputFrame(taskDetail, "clicked background-task detail at 80 columns");
  saveScreen("click-background-detail-80", taskDetail);
  sendKey("Escape");
  waitForScreen((screen) => !screen.includes("provider ") && screen.includes("← work navigator"));

  // The pointer journey never takes over the editor: typing after Esc lands in
  // the live input and no list focus marker is left behind.
  execFileSync("tmux", [...tmuxArgs, "send-keys", "-t", session, "-l", "click-editor-alive"]);
  const typed = waitForScreen((screen) => screen.includes("click-editor-alive") && !screen.includes("provider "));
  assert.doesNotMatch(typed, /^› /m, "a click does not leave the list's keyboard focus");
  saveScreen("click-editor-alive", typed);
});

// @covers navigator.detail-overlay
// @level e2e
test("closing work from its detail opens the next row, then returns the keyboard to the editor", { skip }, () => {
  assertPrivateRegistry();
  assert.ok(hasTmux, "navigator golden path requires tmux; skipping cannot satisfy this gate");
  mkdirSync(evidenceDir, { recursive: true });
  const { state, piPid } = launchPi(closeSession);
  const origin = { cwd: state.cwd, sessionId: state.sessionId };
  const now = Date.now();
  const subagentWorker = startDummyWorker();
  const taskWorker = startDummyWorker();
  const closeSubagentId = `sa_navigator_close_${process.pid}`;
  const closeTaskId = `bg_navigator_close_${process.pid}`;
  const subagentDir = join(tmpdir(), "pi-better-subagents", "runs", closeSubagentId);
  mkdirSync(subagentDir, { recursive: true });
  writeFileSync(join(subagentDir, "output.log"), "");
  writeSubagentMeta({
    id: closeSubagentId, name: "subagent to close", status: "running",
    pid: subagentWorker, pgid: subagentWorker, spawnPid: piPid, model: "openai/gpt-5.5", cwd: state.cwd,
    promptPreview: "close me from the navigator", startedAt: now - 20_000, logPath: join(subagentDir, "output.log"),
    sessionId: closeSubagentId, callbackOrigin: origin, callback: false,
  });
  const taskDir = join(tmpdir(), "pi-better-background-tasks", "tasks", closeTaskId);
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, "output.log"), "task output\n");
  writeTaskMeta({
    id: closeTaskId, name: "task to close", kind: "command_watch", status: "running", startedAt: now - 10_000,
    logPath: join(taskDir, "output.log"), cwd: state.cwd, command: "sleep 300", shell: true,
    pid: taskWorker, pgid: taskWorker, spawnPid: piPid, callbackOrigin: origin, callback: false,
    intervalMs: 15_000, deadlineAt: now + 600_000,
  });

  const hiddenList = (screen) => /Work · \d|↑↓ select/.test(screen);
  observeSeededRows("subagent to close", "task to close");
  sendKey("Left");
  sendKey("Down");
  waitForScreen((screen) => screen.includes("provider Subagents") && hasSettledInputFrame(screen));
  sendKey("x");
  sendKey("x");
  const next = waitForScreen((screen) => screen.includes("provider Background Tasks") && hasSettledInputFrame(screen));
  assert.ok(!hiddenList(next), `a confirmed close must open the next row's detail, not a list overlay:\n${next}`);
  sendKey("x");
  sendKey("x");
  // Back to the normal layout: the unfocused rail and the editor with Pi's footer below it.
  const closed = waitForScreen((screen) => !screen.includes("provider Background Tasks") && screen.includes("← work navigator"));
  assert.ok(!hiddenList(closed), `no list overlay may remain after the last close:\n${closed}`);
  execFileSync("tmux", [...tmuxArgs, "send-keys", "-t", session, "-l", "typed-after-close"]);
  const typed = waitForScreen((screen) => screen.includes("typed-after-close"));
  assert.ok(!hiddenList(typed), typed);
  saveScreen("closed-then-typed", typed);
});

// @covers navigator.detail-overlay
// @level e2e
test("after an editor swap, the detail overlay is reused and Esc returns the keyboard to the live editor", { skip }, () => {
  assertPrivateRegistry();
  assert.ok(hasTmux, "navigator golden path requires tmux; skipping cannot satisfy this gate");
  mkdirSync(evidenceDir, { recursive: true });
  const { state, piPid, focusStealPath } = launchPi(refocusSession);
  seedNavigatorState({
    cwd: state.cwd, sessionId: state.sessionId, piPid,
    subagentId: `sa_navigator_refocus_${process.pid}`, taskId: `bg_navigator_refocus_${process.pid}`,
  });

  sendKey("Left");
  waitForScreen((screen) => screen.includes("subagent golden path") && screen.includes("background golden path"));
  sendKey("Down");
  waitForScreen((screen) => screen.includes("provider Subagents") && hasSettledInputFrame(screen));

  // Another extension re-installs the editor (setEditorComponent), which mounts a
  // new editor instance with focus while the navigator overlay stays mounted.
  writeFileSync(focusStealPath, "");
  waitFor(() => !existsSync(focusStealPath), "the probe to swap the editor");
  sleep(400);
  sendKey("Down");
  const moved = waitForScreen((screen) => screen.includes("provider Background Tasks") && hasSettledInputFrame(screen));
  saveScreen("refocused-detail", moved);
  const titleRules = moved.split(/\r?\n/).filter((line) => /^━━ /u.test(line));
  assert.equal(titleRules.length, 1, `exactly one detail header may be visible:\n${moved}`);

  sendKey("Escape");
  const closed = waitForScreen((screen) => !screen.includes("provider ") && screen.includes("← work navigator"));
  assert.doesNotMatch(closed, /^━━ /mu, `Esc must close the navigator, not reveal a stale overlay:\n${closed}`);
  execFileSync("tmux", [...tmuxArgs, "send-keys", "-t", session, "-l", "typed-after-refocus"]);
  waitForScreen((screen) => screen.includes("typed-after-refocus") && !screen.includes("provider "));
});

// @covers navigator.detail-overlay
// @level e2e
test("when another extension replaces the editor, the detail overlay closes and typing shows in the new editor", { skip }, () => {
  assertPrivateRegistry();
  assert.ok(hasTmux, "navigator golden path requires tmux; skipping cannot satisfy this gate");
  mkdirSync(evidenceDir, { recursive: true });
  const { state, piPid, replacePath } = launchPi(replaceSession);
  seedNavigatorState({
    cwd: state.cwd, sessionId: state.sessionId, piPid,
    subagentId: `sa_navigator_replace_${process.pid}`, taskId: `bg_navigator_replace_${process.pid}`,
  });

  sendKey("Left");
  waitForScreen((screen) => screen.includes("subagent golden path") && screen.includes("background golden path"));
  sendKey("Down");
  waitForScreen((screen) => screen.includes("provider Subagents") && hasSettledInputFrame(screen));

  // Another extension restores Pi's default editor (setEditorComponent(undefined)): ours is unmounted.
  writeFileSync(replacePath, "");
  waitFor(() => !existsSync(replacePath), "the probe to replace the editor");
  const closed = waitForScreen((screen) => !screen.includes("provider Subagents"));
  assert.doesNotMatch(closed, /^━━ /mu, `the detail overlay must not stay over the replacement editor:\n${closed}`);
  execFileSync("tmux", [...tmuxArgs, "send-keys", "-t", session, "-l", "typed-after-replace"]);
  const typed = waitForScreen((screen) => screen.includes("typed-after-replace"));
  saveScreen("replaced-editor-typed", typed);
});

// @covers navigator.detail-overlay
// @level e2e
test("when another extension wraps the editor, Esc from the reused overlay returns the keyboard to it", { skip }, () => {
  assertPrivateRegistry();
  assert.ok(hasTmux, "navigator golden path requires tmux; skipping cannot satisfy this gate");
  mkdirSync(evidenceDir, { recursive: true });
  const { state, piPid, focusStealPath } = launchPi(wrapSession);
  seedNavigatorState({
    cwd: state.cwd, sessionId: state.sessionId, piPid,
    subagentId: `sa_navigator_wrap_${process.pid}`, taskId: `bg_navigator_wrap_${process.pid}`,
  });

  sendKey("Left");
  waitForScreen((screen) => screen.includes("subagent golden path") && screen.includes("background golden path"));
  sendKey("Down");
  waitForScreen((screen) => screen.includes("provider Subagents") && hasSettledInputFrame(screen));

  // Another extension wraps our editor in its own component: pi-tui mounts the wrapper, not ours.
  writeFileSync(focusStealPath, "wrap");
  waitFor(() => !existsSync(focusStealPath), "the probe to wrap the editor");
  sleep(400);
  sendKey("Down");
  const moved = waitForScreen((screen) => screen.includes("provider Background Tasks") && hasSettledInputFrame(screen));
  assert.equal(moved.split(/\r?\n/).filter((line) => /^━━ /u.test(line)).length, 1, `the wrapped editor keeps one overlay:\n${moved}`);
  sendKey("Escape");
  const closed = waitForScreen((screen) => !screen.includes("provider ") && screen.includes("← work navigator"));
  assert.doesNotMatch(closed, /^━━ /mu, closed);
  execFileSync("tmux", [...tmuxArgs, "send-keys", "-t", session, "-l", "typed-after-wrap"]);
  const typed = waitForScreen((screen) => screen.includes("typed-after-wrap"));
  saveScreen("wrapped-editor-typed", typed);
});

// @covers navigator.detail-overlay
// @level e2e
test("switching full-page details with multiline diagnostics keeps exactly one title bar", { skip }, () => {
  assertPrivateRegistry();
  assert.ok(hasTmux, "navigator regression requires tmux");
  mkdirSync(evidenceDir, { recursive: true });
  const { state, piPid } = launchPi(diagnosticSession, { multilineDiagnostic: true });
  execFileSync("tmux", [...tmuxArgs, "resize-window", "-t", session, "-x", "132", "-y", "54"]);
  const ids = [`sa_diagnostic_alpha_${process.pid}`, `sa_diagnostic_beta_${process.pid}`];
  for (const id of ids) seedNavigatorState({ cwd: state.cwd, sessionId: state.sessionId, piPid, subagentId: id });
  waitForScreen(value => (value.match(/subagent golden path/g) ?? []).length === ids.length);

  sendKey("Left");
  waitForScreen((screen) => screen.includes("subagent golden path") && !screen.includes("provider Subagents"));
  sendKey("Down");
  let screen = waitForScreen((value) => value.includes("provider Subagents") && hasSettledInputFrame(value));
  const firstId = ids.find((id) => screen.includes(id));
  assert.ok(firstId, "initial detail must show one of the seeded runs");
  const secondId = ids.find((id) => id !== firstId);
  for (let index = 0; index < 6; index++) {
    sendKey(index % 2 ? "Up" : "Down");
    const id = index % 2 ? firstId : secondId;
    screen = waitForScreen((value) => value.includes(id) && value.includes("provider Subagents") && hasSettledInputFrame(value));
    saveScreen(`multiline-diagnostic-${index}`, screen);
    assert.equal(screen.split(/\r?\n/).filter((line) => /^━━ /u.test(line)).length, 1,
      `switch ${index}: previous detail title must not remain visible:\n${screen}`);
    assert.match(screen, /^\s+No failures need action \(history\)$/m);
    assert.match(screen, /^\s+Showing the latest 2\.0 MB of the transcript\.$/m);
    assertSingleInputFrame(screen, `multiline diagnostic switch ${index}`);
  }
});

// @covers navigator.detail-overlay
// @level e2e
test("a late-starting previous Pi cannot satisfy the next launch's readiness", { skip }, () => {
  assertPrivateRegistry();
  assert.ok(hasTmux, "the navigator late-start regression requires tmux");
  const previousGate = join(fixtures, "late-previous.gate");
  const currentGate = join(fixtures, "late-current.gate");
  execFileSync("mkfifo", [previousGate]);
  execFileSync("mkfifo", [currentGate]);
  let previous;
  let current;
  try {
    // Both Pi processes are held before they execute. Each launch owns its probe
    // file, so releasing the previous one must never create the current one's
    // readiness file.
    previous = startPiLaunch(`pi-navigator-late-previous-e2e-${process.pid}`, { gatePath: previousGate });
    current = startPiLaunch(`pi-navigator-late-current-e2e-${process.pid}`, { gatePath: currentGate });
    assert.notEqual(previous.probePath, current.probePath, "every launch needs its own probe file");
    assert.equal(existsSync(previous.statePath), false, "the gated previous launch must not be ready yet");
    assert.equal(existsSync(current.statePath), false, "the gated current launch must not be ready yet");

    releaseLaunchGate(previous);
    waitFor(() => existsSync(previous.statePath) || existsSync(current.statePath),
      "the released previous Pi to report readiness", 10_000);
    assert.ok(existsSync(previous.statePath), "the late previous Pi must write only its own readiness");
    assert.equal(existsSync(current.statePath), false, "a previous launch must not write the current launch's readiness");
    const previousState = waitForLaunchReady(previous).state;
    assert.equal(previousState.piPid, previous.piPid);
    assert.equal(previousState.probeId, previous.probeId);

    releaseLaunchGate(current);
    const currentState = waitForLaunchReady(current).state;
    assert.equal(currentState.piPid, current.piPid);
    assert.equal(currentState.probeId, current.probeId);
    assert.notEqual(currentState.sessionId, previousState.sessionId);
  } finally {
    if (previous) stopLaunch(previous);
    if (current) stopLaunch(current);
  }
});

// @covers navigator.detail-overlay
// @level e2e
test("a launch that never becomes ready is stopped immediately", { skip }, () => {
  assertPrivateRegistry();
  assert.ok(hasTmux, "the navigator failed-launch regression requires tmux");
  const name = `pi-navigator-failed-launch-e2e-${process.pid}`;
  execFileSync("mkfifo", [join(fixtures, "failed-launch.gate")]);
  let failure;
  try {
    launchPi(name, { gatePath: join(fixtures, "failed-launch.gate"), readyTimeoutMs: 300 });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, "the gated launch must fail readiness");
  assert.match(failure.message, /Timed out waiting for Pi session probe/);
  assert.ok(failure.launch?.piPid, "the failed launch must expose its Pi pid for cleanup verification");
  waitFor(() => !isProcessAlive(failure.launch.piPid), "the failed launch's Pi process to stop", 2_000);
  assert.notEqual(
    spawnSync("tmux", ["-L", name, "has-session", "-t", name], { stdio: "ignore" }).status,
    0,
    "a launch that fails readiness must not leave its tmux server or Pi running",
  );
});

// @covers navigator.detail-overlay
// @level e2e
test("a Pi process exiting before readiness retains diagnostics and is cleaned up", { skip }, () => {
  assertPrivateRegistry();
  const gate = join(fixtures, "exiting-launch.gate");
  execFileSync("mkfifo", [gate]);
  const launch = startPiLaunch(`pi-navigator-exiting-e2e-${process.pid}`, { gatePath: gate });
  try {
    process.kill(launch.piPid, "SIGKILL");
    waitFor(() => !isProcessAlive(launch.piPid), "the killed launch to exit", 2_000);
    let failure;
    try { finishPiLaunch(launch); } catch (error) { failure = error; }
    assert.match(failure?.message ?? "", /Pi launch exited before Pi session probe/);
    assert.equal(failure.launchDiagnostics.processAlive, false);
    assert.equal(failure.launchDiagnostics.stateExists, false);
    const saved = JSON.parse(readFileSync(join(evidenceDir, `${launch.launchId}-failure.json`), "utf8"));
    assert.equal(saved.launchId, launch.launchId);
    assert.equal(saved.processAlive, false);
    assert.notEqual(spawnSync("tmux", [...launch.tmuxArgs, "has-session", "-t", launch.session], { stdio: "ignore" }).status, 0);
  } finally {
    stopLaunch(launch);
  }
});

function launchPi(name, { multilineDiagnostic = false, gatePath = null, readyTimeoutMs = 10_000 } = {}) {
  const launch = startPiLaunch(name, { multilineDiagnostic, gatePath });
  return finishPiLaunch(launch, readyTimeoutMs);
}

function finishPiLaunch(launch, readyTimeoutMs = 10_000) {
  try {
    return waitForLaunchReady(launch, readyTimeoutMs);
  } catch (error) {
    saveLaunchDiagnostics(launch, error);
    stopLaunch(launch);
    error.launch = launch;
    throw error;
  }
}

function saveLaunchDiagnostics(launch, error) {
  const diagnostics = launchDiagnostics(launch);
  try {
    writeFileSync(join(evidenceDir, `${launch.launchId}-failure.json`), JSON.stringify(diagnostics, null, 2) + "\n");
  } catch { /* the evidence directory may not exist for a launch outside a test */ }
  error.launchDiagnostics = diagnostics;
}

function launchDiagnostics(launch) {
  const readTail = (path, lines) => {
    try { return readFileSync(path, "utf8").split(/\r?\n/).slice(-lines); } catch { return []; }
  };
  let paneInfo = "";
  try {
    paneInfo = execFileSync("tmux", [...launch.tmuxArgs, "display-message", "-p", "-t", launch.session,
      "#{pane_pid}|#{pane_current_command}|#{pane_dead}|#{pane_dead_status}|#{pane_dead_signal}"], { encoding: "utf8" }).trim();
  } catch (error) {
    paneInfo = `unavailable: ${String(error instanceof Error ? error.message : error).split(/\r?\n/)[0]}`;
  }
  let pane = "";
  try { pane = captureScreen(); } catch { /* tmux may already be gone */ }
  return {
    launchId: launch.launchId,
    piPid: launch.piPid,
    processAlive: launch.piPid ? isProcessAlive(launch.piPid) : false,
    processInfo: (() => {
      try { return execFileSync("ps", ["-o", "pid,ppid,stat,pcpu,etime,time,args", "-p", String(launch.piPid)], { encoding: "utf8" }).trim(); } catch { return ""; }
    })(),
    paneInfo,
    paneBlank: pane.replace(/\s/g, "") === "",
    paneTail: pane.split(/\r?\n/).slice(-40),
    stateExists: existsSync(launch.statePath),
    activityExists: existsSync(launch.activityPath),
    piLogTail: readTail(launch.piLogPath, 200),
    files: (() => { try { return readdirSync(launch.dir); } catch { return []; } })(),
  };
}

function startPiLaunch(name, { multilineDiagnostic = false, gatePath = null } = {}) {
  const sequence = ++launchSequence;
  const launchId = `launch-${sequence}-${name}`;
  const dir = join(fixtures, launchId);
  mkdirSync(dir, { recursive: true });
  const launch = {
    session: name,
    tmuxArgs: ["-L", name],
    launchId,
    dir,
    probeId: `${launchId}-${process.pid}`,
    probePath: join(dir, "session-probe.mjs"),
    statePath: join(dir, "session-state.json"),
    activityPath: join(dir, "session-state.json.activity.json"),
    focusStealPath: join(dir, "steal-focus"),
    replacePath: join(dir, "replace-editor"),
    sessionDir: join(dir, "sessions"),
    piLogPath: join(dir, "pi.log"),
    gatePath,
  };
  // A launch never rewrites another launch's probe or fixtures. The exclusive
  // write also makes an accidental reuse fail at its source.
  writeFileSync(launch.probePath, probeExtension(launch, multilineDiagnostic), { flag: "wx" });
  session = name;
  tmuxArgs = ["-L", name];
  launches.push(launch);
  try {
    startPiSession(launch);
    launch.piPid = panePid(launch);
  } catch (error) {
    saveLaunchDiagnostics(launch, error);
    stopLaunch(launch);
    throw error;
  }
  return launch;
}

function waitForLaunchReady(launch, timeoutMs = 10_000) {
  const expected = `launch ${launch.launchId}, probe ${launch.probeId}, pid ${launch.piPid}`;
  const state = waitForJson(launch.statePath, {
    timeoutMs,
    what: `Pi session probe for ${expected}`,
    validate: (value) => validateLaunchJson(launch, value, "session readiness"),
    alive: () => isProcessAlive(launch.piPid),
  });
  waitForJson(launch.activityPath, {
    timeoutMs,
    what: `Pi activity probe for ${expected}`,
    validate: (value) => validateLaunchProducer(launch, value, "activity readiness"),
    alive: () => isProcessAlive(launch.piPid),
  });
  if (process.env.PI_NAVIGATOR_SAVE_PI_LOGS === "1") {
    try { writeFileSync(join(evidenceDir, `${launch.launchId}-pi.log`), readFileSync(launch.piLogPath)); } catch { /* optional evidence */ }
  }
  launch.state = state;
  return {
    state,
    piPid: launch.piPid,
    focusStealPath: launch.focusStealPath,
    replacePath: launch.replacePath,
    launch,
  };
}

function validateLaunchProducer(launch, value, what) {
  if (value?.launchId !== launch.launchId || value?.probeId !== launch.probeId || value?.piPid !== launch.piPid) {
    throw new Error(`${what} came from a different producer; expected launch ${launch.launchId} probe ${launch.probeId} pid ${launch.piPid}, got ${JSON.stringify(value).slice(0, 500)}`);
  }
  return true;
}

function validateLaunchJson(launch, value, what) {
  validateLaunchProducer(launch, value, what);
  if (typeof value.cwd !== "string" || typeof value.sessionId !== "string" || value.sessionId.length === 0) {
    throw new Error(`${what} is missing cwd/sessionId: ${JSON.stringify(value).slice(0, 500)}`);
  }
  return true;
}

function panePid(launch) {
  const value = execFileSync("tmux", [...launch.tmuxArgs, "display-message", "-p", "-t", launch.session, "#{pane_pid}"], { encoding: "utf8" }).trim();
  const pid = Number(value);
  assert.ok(Number.isInteger(pid) && pid > 0, `Pi launch ${launch.launchId} has no pane pid: ${value}`);
  return pid;
}

function releaseLaunchGate(launch) {
  assert.ok(launch.gatePath, `launch ${launch.launchId} has no gate`);
  execFileSync("sh", ["-c", `printf '%s\\n' go > ${shellQuote(launch.gatePath)}`], { timeout: 5_000, stdio: "ignore" });
}

function stopLaunch(launch) {
  try {
    execFileSync("tmux", [...launch.tmuxArgs, "kill-server"], { stdio: "ignore" });
  } catch {
    // The launch may have failed before its tmux server existed.
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function waitFor(condition, what, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}.${screenForError()}`);
}

/** A stand-in process for a run the navigator can stop, in its own process group. */
function startDummyWorker() {
  const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  child.unref();
  dummyWorkers.push(child);
  return child.pid;
}

function saveScreen(name, screen) {
  writeFileSync(join(evidenceDir, `${name}.txt`), screen);
}

function writeResult(status, note) {
  writeFileSync(join(evidenceDir, "smoke-results.json"), JSON.stringify([
    { id: "navigator-unicode", status, evidence: evidenceDir, note },
  ], null, 2) + "\n");
}

function startPiSession(launch) {
  const gate = launch.gatePath ? `read -r _ < ${shellQuote(launch.gatePath)} && ` : "";
  const command = [
    `${gate}cd ${shellQuote(extensionRoot)}`,
    "&& exec env",
    `PI_CODING_AGENT_DIR=${shellQuote(join(fixtures, "agent"))}`,
    // Explicit, so Pi's registries follow the test's private TMPDIR whatever tmux's global env holds.
    `TMPDIR=${shellQuote(tmpdir())}`,
    "PI_OFFLINE=1",
    "PI_TIMING=1",
    "OPENAI_API_KEY=sk-tui-e2e-placeholder",
    shellQuote(piBin),
    `-e ${shellQuote(extensionRoot)}`,
    `-e ${shellQuote(launch.probePath)}`,
    "--approve",
    "--no-skills",
    "--no-context-files",
    `--session-dir ${shellQuote(launch.sessionDir)}`,
    "--name navigator-tui-e2e",
    "--model openai/gpt-4o-mini",
    `2>${shellQuote(launch.piLogPath)}`,
  ].join(" ");
  execFileSync("tmux", [...launch.tmuxArgs, "new-session", "-d", "-s", launch.session, "-x", "100", "-y", "40", command]);
}

function probeExtension(launch, multilineDiagnostic) {
  // Besides reporting the session, the probe re-installs the current editor when the
  // test creates focusStealPath, the way any extension that wraps the editor does (with
  // "wrap" in the file, inside its own proxy component), and restores Pi's default
  // editor when it creates replacePath.
  return `import * as fs from "node:fs";
const identity = ${JSON.stringify({ launchId: launch.launchId, probeId: launch.probeId })};
function writeJson(file, value) {
  const temp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(value));
  fs.renameSync(temp, file);
}
export default function(pi) {
  const activityPath = ${JSON.stringify(launch.activityPath)};
  pi.events.on("pi-better-goal:activity", (snapshot) => {
    if (snapshot.activeBackgroundCount > 0 && !fs.existsSync(activityPath)) writeJson(activityPath, { ...identity, piPid: process.pid, snapshot });
  });
  pi.on("session_start", async (_event, ctx) => {
    const fs = await import("node:fs");
    pi.events.emit("pi-better-goal:register-provider", {
      id: "footer-fixture",
      getActivity: () => ({ providerId: "footer-fixture", items: [{ id: "footer-work", status: "running", active: true }] }),
    });
    writeJson(${JSON.stringify(launch.statePath)}, { ...identity, piPid: process.pid, cwd: ctx.cwd, sessionId: ctx.sessionManager?.getSessionId() });
    if (${JSON.stringify(multilineDiagnostic)}) {
      const provider = globalThis[Symbol.for("pi-better-harness.navigator.state")]?.providers.get("subagents");
      if (!provider) throw new Error("navigator diagnostic fixture: subagent provider missing");
      const detail = provider.detail.bind(provider);
      provider.detail = (...args) => {
        const value = detail(...args);
        return value ? { ...value, transcriptDiagnostic: "No failures need action (history)\\nShowing the latest 2.0 MB of the transcript." } : value;
      };
    }
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(launch.focusStealPath)})) return;
      const mode = fs.readFileSync(${JSON.stringify(launch.focusStealPath)}, "utf8").trim();
      fs.rmSync(${JSON.stringify(launch.focusStealPath)}, { force: true });
      const prev = ctx.ui.getEditorComponent();
      if (mode !== "wrap") ctx.ui.setEditorComponent(prev);
      // Wrap the current editor in this extension's own component, delegating everything to it.
      else ctx.ui.setEditorComponent((t, th, kb) => new Proxy(prev(t, th, kb), {
        get(target, prop) { const value = Reflect.get(target, prop); return typeof value === "function" ? value.bind(target) : value; },
      }));
    }, 100);
    const replacer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(launch.replacePath)})) return;
      fs.rmSync(${JSON.stringify(launch.replacePath)}, { force: true });
      ctx.ui.setEditorComponent(undefined);
    }, 100);
    replacer.unref?.();
    timer.unref?.();
  });
}
`;
}

function seedNavigatorState({ cwd, sessionId, piPid, subagentId = defaultSubagentId, taskId = `${defaultTaskId}_${piPid}` }) {
  const now = Date.now();
  const callbackOrigin = { cwd, sessionId };
  const subagentDir = join(tmpdir(), "pi-better-subagents", "runs", subagentId);
  mkdirSync(subagentDir, { recursive: true });
  const subagentLog = join(subagentDir, "output.log");
  const transcript = Array.from({ length: 30 }, (_, i) => `transcript-row-${String(i + 1).padStart(2, "0")}`).join("\n");
  writeFileSync(subagentLog, `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `\`\`\`text\n${transcript}\n\`\`\`` }] } })}\n`);
  writeSubagentMeta({
    id: subagentId,
    name: `subagent golden path ${"中文任务标题".repeat(8)}`,
    status: "running",
    pid: piPid,
    pgid: piPid,
    spawnPid: piPid,
    model: "openai/gpt-5.5",
    cwd,
    promptPreview: "verify the subagent detail page",
    startedAt: now - 60_000,
    logPath: subagentLog,
    sessionId: subagentId,
    callbackOrigin,
    callback: false,
  });

  const taskDir = join(tmpdir(), "pi-better-background-tasks", "tasks", taskId);
  mkdirSync(taskDir, { recursive: true });
  const taskLog = join(taskDir, "output.log");
  writeFileSync(taskLog, `${unicodeLog}\n`);
  writeTaskMeta({
    id: taskId,
    name: taskTitle,
    kind: "command_watch",
    status: "running",
    startedAt: now - 30_000,
    logPath: taskLog,
    cwd,
    // The canonical server resumes this watch; every real poll retains the
    // Unicode evidence instead of pushing the initial seeded log out of the tail.
    command: `printf '%s\\n' '${unicodeLog}'`,
    shell: true,
    pid: piPid,
    pgid: piPid,
    spawnPid: piPid,
    callbackOrigin,
    callback: false,
    intervalMs: 15_000,
    deadlineAt: now + 600_000,
  });
  observeSeededRows("subagent golden path", "background golden path");
}

function observeSeededRows(subagentTitle, taskTitle) {
  // External fixture writes bypass the tools. Open the navigator to subscribe, then
  // give focus back to the editor so each scenario starts in its normal input state.
  sendKey("Left");
  const overview = waitForScreen(screen => screen.includes(subagentTitle) && screen.includes(taskTitle));
  if (overview.includes("Esc unfocus")) sendKey("Escape");
  waitForScreen(screen => screen.includes("← work navigator"));
}

function hasSettledInputFrame(screen) {
  const terminalRows = screen.split(/\r?\n/).map((line) => line.trimEnd());
  if (terminalRows.at(-1) === "") terminalRows.pop();
  return terminalRows.filter((line) => /^─{20,}$/u.test(line)).length === 2 && /^─{20,}$/u.test(terminalRows.at(-1) ?? "");
}

function assertSingleInputFrame(screen, pageName) {
  const terminalRows = screen.split(/\r?\n/).map((line) => line.trimEnd());
  if (terminalRows.at(-1) === "") terminalRows.pop();
  const borderRows = terminalRows
    .filter((line) => /^─{20,}$/u.test(line));
  assert.equal(
    borderRows.length,
    2,
    `${pageName} must contain exactly one input frame (two border rows), found ${borderRows.length}:\n${screen}`,
  );
  assert.match(
    terminalRows.at(-1) ?? "",
    /^─{20,}$/u,
    `${pageName} input frame must be flush with the bottom so no second editor can render below it:\n${screen}`,
  );
}

function assertNoPersistentFooterBadges(screen) {
  assert.doesNotMatch(screen, /← work ·|\bbg \d+|tools: minimal|sandbox · available/u,
    `persistent operational badges must not appear:\n${screen}`);
}

function assertBlankRowBefore(screen, heading, sectionName) {
  const rows = screen.split(/\r?\n/).map((line) => line.trimEnd());
  const headingIndex = rows.findIndex((line) => line.trim() === heading);
  assert.ok(headingIndex > 0, `${sectionName} heading must be visible:\n${screen}`);
  assert.equal(rows[headingIndex - 1]?.trim(), "", `${sectionName} must have one blank row above its heading:\n${screen}`);
}

function sendKey(key) {
  execFileSync("tmux", [...tmuxArgs, "send-keys", "-t", session, key]);
}

function sendLiteral(value) {
  execFileSync("tmux", [...tmuxArgs, "send-keys", "-t", session, "-l", value]);
}

function captureScreen() {
  return execFileSync("tmux", [...tmuxArgs, "capture-pane", "-t", session, "-p"], { encoding: "utf8" })
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function waitForScreen(matches, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let screen = "", previous;
  while (Date.now() < deadline) {
    screen = captureScreen();
    // tmux can expose a partially applied frame with both old and new rows.
    // Require the same matching frame twice before asserting its exact layout.
    if (matches(screen) && screen === previous) return screen;
    previous = screen;
    sleep(50);
  }
  throw new Error(`Timed out waiting for navigator page. Current screen:\n${screen}`);
}

function waitForJson(path, {
  timeoutMs = 10_000,
  what = "Pi session probe",
  validate = () => true,
  alive = undefined,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastValue = "";
  while (Date.now() < deadline) {
    if (alive && !alive()) {
      throw new Error(`Pi launch exited before ${what}.${screenForError()}`);
    }
    if (!existsSync(path)) {
      sleep(50);
      continue;
    }
    let value;
    try {
      value = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") {
        sleep(50);
        continue;
      }
      lastValue = `unreadable JSON: ${error instanceof Error ? error.message : String(error)}`;
      sleep(50);
      continue;
    }
    if (validate(value)) return value;
    lastValue = JSON.stringify(value).slice(0, 500);
    sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}${lastValue ? `; last producer: ${lastValue}` : ""}.${screenForError()}`);
}

function screenForError() {
  try {
    return ` Current screen:\n${captureScreen()}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return ` No tmux screen was available: ${message.split(/\r?\n/)[0]}`;
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
function transcriptRows(screen) {
  return [...screen.matchAll(/transcript-row-(\d{2})/g)].map((match) => Number(match[1]));
}

function rowRange(first, last) {
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

function assertSubagentMetadata(screen, label) {
  const rows = screen.split(/\r?\n/);
  const transcriptHeading = rows.findIndex((row) => row.includes("transcript · latest"));
  assert.ok(transcriptHeading >= 0, `${label}: transcript heading must be visible`);
  for (const field of ["provider", "id", "model", "revision", "reason", "process", "evidence", "elapsed", "tools", "spend", "pid", "pgid"]) {
    assert.match(screen, new RegExp(`^\\s+${field}\\s+\\S`, "m"), `${label}: ${field} metadata must stay visible`);
    const matches = rows.flatMap((row, index) => new RegExp(`^\\s+${field}\\s+\\S`).test(row) ? [index] : []);
    assert.equal(matches.length, 1, `${label}: ${field} metadata must occupy exactly one row`);
    assert.ok(matches[0] < transcriptHeading, `${label}: ${field} metadata must not overlap the transcript`);
  }
  assert.match(screen, /^\s+revision [a-f0-9]{16}\s*$/m);
  assert.match(screen, /^\s+reason\s+Worker is advancing the assignment\.\s*$/m);
  assert.match(screen, /^\s+process\s+running; termination unproven\s*$/m);
  assert.match(screen, /^\s+evidence\s+run:sa_navigator_e2e_\d+:output\.log, run:sa_navigator_e2e_\d+:meta\.json\s*$/m);
}

function assertDetailBounds(screen, width, height, label) {
  const rows = screen.split(/\r?\n/);
  if (rows.at(-1) === "") rows.pop();
  assert.equal(rows.length, height, `${label}: pane must retain its exact terminal height`);
  for (const row of rows) assert.ok(visibleWidth(row) <= width, `${label}: row exceeds ${width} columns: ${row}`);
  assert.equal(rows.filter((row) => /^━━ /u.test(row)).length, 1, `${label}: exactly one title must be visible`);
  assertSingleInputFrame(screen, label);
  const inputTop = rows.findIndex((row) => /^─{20,}$/u.test(row));
  const railTop = rows.findIndex((row) => row.trim() === "subagents");
  assert.ok(railTop > 0 && railTop < inputTop, `${label}: rail and input must remain below the detail`);
  for (const [index, row] of rows.entries()) {
    if (/transcript-row-\d{2}|GOLDEN_LOG_(?:BEGIN|END)/.test(row)) {
      assert.ok(index < railTop, `${label}: transcript/log must not overlap the rail or input`);
    }
  }
}
