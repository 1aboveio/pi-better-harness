import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startWorkRuntimeFixture } from "../packages/pi-better-subagents/tests/work-runtime-fixture.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const paneWidth = 100;

// tmux emits style transitions only when neighboring cells have different attributes.
function capturedCells(line) {
    const cells = [];
    let style = {};
    for (const [part, parameters] of line.matchAll(/\x1b\[([0-9;]*)m|[^\x1b]+/g)) {
        if (parameters === undefined) {
            for (const char of part) cells.push({ char, ...style });
            continue;
        }
        const codes = parameters.split(";").map(Number);
        for (let i = 0; i < codes.length; i++) {
            const code = codes[i];
            if (code === 0) style = {};
            else if (code === 1 || code === 22) style.bold = code === 1;
            else if (code === 4 || code === 24) style.underline = code === 4;
            else if (code === 7 || code === 27) style.inverse = code === 7;
            else if (code === 49) delete style.background;
            else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) style.background = String(code);
            else if (code === 38 || code === 48) {
                const end = i + (codes[i + 1] === 2 ? 5 : 3);
                if (code === 48) style.background = codes.slice(i, end).join(";");
                i = end - 1;
            }
        }
    }
    return cells;
}

test("tmux color parameters preserve subsequent style changes", () => {
    assert.deepEqual(capturedCells("\x1b[7;38;5;123;27mA"), [{ char: "A", inverse: false }]);
    assert.deepEqual(capturedCells("\x1b[48;2;1;2;3;4mB"), [{ char: "B", background: "48;2;1;2;3", underline: true }]);
});

function assertSelectedRow(capture, theme, activeColumn) {
    const focused = capture.split("\n")
        .find((line) => line.replace(/\x1b\[[0-9;]*m/g, "").startsWith("> Sandbox"));
    assert.ok(focused, "selected row is visible in the real terminal");
    const cells = capturedCells(focused);
    const text = cells.map(({ char }) => char).join("");
    const columns = Array.from(text.matchAll(/\b(?:Off|On)\b/g), ({ index }) => index);
    assert.equal(columns.length, 3);
    assert.equal(cells.length, paneWidth, `selected row reaches the right edge: ${JSON.stringify(focused)}`);
    if (theme === "dark") assert.ok(cells[0].background, "configured dark theme supplies a concrete selection color");
    for (const [index, cell] of cells.entries()) {
        const active = index >= columns[activeColumn] && index < (columns[activeColumn + 1] ?? paneWidth);
        const position = `column ${index + 1} in ${JSON.stringify(focused)}`;
        assert.ok(cell.bold, `selected row is bold at ${position}`);
        if (theme === "system") {
            assert.equal(cell.background, undefined, `system fallback uses terminal colors at ${position}`);
            assert.ok(cell.inverse, `system fallback inverts the selected row at ${position}`);
            assert.equal(Boolean(cell.underline), active, `underline identifies the active cell at ${position}`);
        } else {
            assert.equal(cell.background, cells[0].background, `selection color covers the full row at ${position}`);
            assert.equal(Boolean(cell.inverse), active, `inverse styling identifies the active cell at ${position}`);
        }
    }
}

async function verifyPermissionsJourney(theme) {
    const fixture = mkdtempSync(join(tmpdir(), "pi-permission-tui-"));
    const agent = join(fixture, "agent");
    const defaultsPath = join(agent, "settings.json");
    mkdirSync(agent);
    writeFileSync(defaultsPath, JSON.stringify({ theme }));
    // The Subagents extension opens its runtime on startup and reload. Give the TUI
    // a registered daemon so acceptance never installs a private runtime in this fixture.
    const stopRuntime = await startWorkRuntimeFixture({ ...process.env, PI_CODING_AGENT_DIR: agent });
    const server = `pi-permission-${process.pid}`;
    const args = ["-L", server, "-f", "/dev/null"];
    const q = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
    const command = `cd ${q(fixture)} && exec env PI_CODING_AGENT_DIR=${q(agent)} PI_OFFLINE=1 OPENAI_API_KEY=placeholder ${q(join(root, "node_modules/.bin/pi"))} -e ${q(join(root, "packages/pi-better-sandbox/index.ts"))} -e ${q(join(root, "packages/pi-better-subagents/index.ts"))} --no-skills --no-context-files --approve --model openai/gpt-4o-mini`;
    const tmux = (...more) => execFileSync("tmux", [...args, ...more], { encoding: "utf8" });
    const screen = () => tmux("capture-pane", "-t", "permissions", "-p");
    const styledScreen = () => tmux("capture-pane", "-t", "permissions", "-e", "-N", "-p");
    const key = (value) => tmux("send-keys", "-t", "permissions", value);
    const literal = (value) => tmux("send-keys", "-t", "permissions", "-l", value);
    const wait = (pattern, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        let text = "";
        while (Date.now() < deadline) {
            text = screen();
            if (pattern.test(text)) return text;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
        }
        assert.fail(`Missing ${pattern}:\n${text}`);
    };
    try {
        // A detached pane has no client terminal to report colors to the system theme.
        tmux("new-session", "-d", "-s", "permissions", "-x", String(paneWidth), "-y", "36", command);
        wait(/sandbox/, 30_000);
        literal("/harness-settings sandbox"); key("Enter");
        let text = wait(/Sandbox permissions\s+Main\s+Subagents\s+Background tasks/);
        assert.match(text, /Tool loading.*Use permissions/);
        key("Tab");
        text = wait(/Active Main tools/);
        assert.match(text, /Ordinary subagent defaults/);
        assert.match(text, /apply_patch\s+·\s+Harness/);
        assert.match(text, /read\s+·\s+Pi/);
        key("Tab");
        text = wait(/Sandbox permissions\s+Main\s+Subagents\s+Background tasks/);
        assert.doesNotMatch(text, /Save as defaults/);
        assert.match(text, /ctrl\+s Save default/);
        assert.match(text, /Sandbox\s+Off\s+Off\s+Off/);
        assertSelectedRow(styledScreen(), theme, 0);
        assert.match(text, /Project files\s+-\s+-\s+-/);
        assert.match(text, /Stored credentials\s+-\s+-\s+-/);
        assert.match(text, /Run applications\s+-\s+-\s+-/);
        assert.match(text, /Shell scripts\s+-\s+-\s+-/);
        assert.match(text, /Command time limit\s+-\s+-\s+-/);
        key("Right"); key("Space"); wait(/Sandbox\s+Off\s+On\s+Off/);
        assertSelectedRow(styledScreen(), theme, 1);
        key("Left");
        wait(/Project files\s+-\s+Write & delete/);
        wait(/Stored credentials\s+-\s+Write & delete/);
        key("Space"); wait(/Sandbox\s+On\s+On/);
        key("Down"); key("Space"); wait(/Project files\s+Off\s+Write & delete/);
        key("Up"); key("Space"); wait(/Project files\s+-\s+Write & delete/);
        key("Down"); key("Space"); // Inactive cell must not change the retained Off.
        key("Up"); key("Space"); wait(/Project files\s+Off\s+Write & delete/);
        key("Space"); wait(/Sandbox\s+Off\s+On/);
        key("Right"); key("Down"); key("Down");
        // Subagents default to Outside project = Write; its hint names the trade-off.
        wait(/Outside project\s+-\s+Write\s/);
        wait(/rename-based saves fail outside the project/);
        key("Space");
        wait(/Outside project\s+-\s+Write & delete/);
        for (let i = 0; i < 6; i++) key("Down");
        wait(/Process access\s+-\s+Read/);
        key("Space"); wait(/Process access\s+-\s+Off/);
        key("Space"); wait(/Process access\s+-\s+Read/);
        for (let i = 0; i < 6; i++) key("Up");
        key("Right"); key("Up"); key("Up");
        key("Space"); wait(/Sandbox\s+Off\s+On\s+On/);
        for (let i = 0; i < 7; i++) key("Down");
        key("Space"); wait(/Network access\s+-\s+On\s+Off/);
        assert.doesNotMatch(screen(), /\[[ x]\] apply_patch|Subagents · Tools/);
        const savedDefaults = () => existsSync(defaultsPath)
            ? JSON.parse(readFileSync(defaultsPath, "utf8")).piBetterHarness?.sandboxPermissions : undefined;
        assert.equal(savedDefaults(), undefined, "editing must not write global defaults");
        key("Enter"); // Not a save command.
        key("Escape"); wait(/^(?![\s\S]*Sandbox permissions\s+Main)/);
        literal("/reload"); key("Enter"); wait(/Reloaded/);
        literal("/harness-settings sandbox"); key("Enter");
        wait(/Outside project\s+-\s+Write & delete/);
        wait(/Sandbox\s+Off\s+On\s+On/);
        wait(/Network access\s+-\s+On\s+Off/);
        assert.equal(savedDefaults(), undefined, "reload restores the session without writing defaults");
        key("Space"); wait(/Project files\s+Off\s+Write & delete/);
        key("Space"); wait(/Sandbox\s+Off\s+On/);
        key("C-s"); wait(/Defaults saved\.\s+Looser: Subagents: outsideProject write → read-write/);
        wait(/Defaults saved/);
        const saved = savedDefaults();
        assert.equal(saved.permissions.main.enabled, false);
        assert.equal(saved.permissions.main.projectFiles, "off");
        assert.equal(saved.permissions.subagents.outsideProject, "read-write");
        assert.equal(saved.permissions.subagents.storedCredentials, "read-write");
        assert.equal(saved.permissions.subagents.processAccess, "read");
        assert.equal(saved.permissions.main.processAccess, "read");
        assert.equal(saved.permissions.main.shell, true);
        assert.equal(saved.permissions.main.commandTimeoutSeconds, null);
        assert.equal(saved.permissions.background.enabled, true);
        assert.equal(saved.permissions.background.network, false);
        assert.equal(saved.permissions.background.outsideProject, "read");
        assert.equal(saved.permissions.subagentTools.applyPatch, true);
        key("Space"); wait(/Project files\s+Off\s+Write & delete/); // Session-only Main on.
        key("Escape");
        wait(/^(?![\s\S]*Sandbox permissions\s+Main)/);
        literal("/new"); key("Enter"); wait(/New session/);
        literal("/harness-settings sandbox"); key("Enter");
        wait(/Sandbox\s+Off\s+On\s+On/);
        wait(/Network access\s+-\s+On\s+Off/);
        wait(/Outside project\s+-\s+Write & delete/);
    } finally {
        spawnSync("tmux", [...args, "kill-server"], { stdio: "ignore" });
        await stopRuntime();
        rmSync(fixture, { recursive: true, force: true });
    }
}

for (const theme of ["dark", "system"]) {
    test(`sandbox selection, session restore and Ctrl+S defaults in the real TUI (${theme} theme)`, { skip: !hasTmux },
        () => verifyPermissionsJourney(theme));
}
