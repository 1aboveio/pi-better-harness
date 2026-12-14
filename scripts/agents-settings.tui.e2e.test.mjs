import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { makeOwnedRuntimeFixture, prepareOwnedRuntime, removeOwnedFixture, stopOwnedRuntime } from "./test-support/remove-owned-fixture.mjs";


const root = dirname(dirname(fileURLToPath(import.meta.url)));
const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

test("agent session edits, explicit saves and confirmed model setup in the real TUI", { skip: !hasTmux }, async (t) => {
    const fixture = makeOwnedRuntimeFixture("pi-agents-settings-");
    const agent = join(fixture, "agent");
    let runtimeOwner;
    t.after(async () => {
        await stopOwnedRuntime(join(agent, "server"), runtimeOwner);
        removeOwnedFixture(fixture);
    });
    const rolePath = join(agent, "agents/roles/role.fixture.md");
    mkdirSync(dirname(rolePath), { recursive: true });
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ tuiMode: "fullscreen" }));
    const original = "---\nschema: pi-agent/v1\nkind: role\nid: role.fixture\nname: Fixture\ndefaults:\n  model: openai/gpt-4o-mini\n  effort: medium\n---\nInspect the fixture.\n";
    writeFileSync(rolePath, original);
    const developerPath = join(dirname(rolePath), "role.developer.md");
    const developerOriginal = original.replaceAll("role.fixture", "role.developer").replace("name: Fixture", "name: Developer").replace("Inspect the fixture.", "Legacy developer instructions.");
    writeFileSync(developerPath, developerOriginal);
    const preferencesPath = join(agent, "agents", "settings.json");
    const scopePath = join(fixture, "scope.json");
    const probePath = join(fixture, "scope-probe.mjs");
    writeFileSync(probePath, `import { writeFileSync } from "node:fs";
export default function(pi) {
    pi.on("session_start", (_event, ctx) => writeFileSync(${JSON.stringify(scopePath)}, JSON.stringify(ctx.scopedModels ?? null)));
}`);
    const args = ["-L", `pi-agents-settings-${process.pid}`];
    const q = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
    const piBin = process.env.PI_AGENTS_SETTINGS_CLI ?? process.env.PI_HARNESS_SETTINGS_CLI ?? join(root, "node_modules/.bin/pi");
    const mouse = process.env.PI_AGENTS_SETTINGS_MOUSE === "1";
    const command = `cd ${q(fixture)} && exec env PI_CODING_AGENT_DIR=${q(agent)} PI_OFFLINE=1 OPENAI_API_KEY=placeholder ${q(piBin)} -e ${q(join(root, "packages/pi-better-subagents/index.ts"))} -e ${q(join(root, "packages/pi-better-harness/extensions/settings/index.ts"))} -e ${q(probePath)} --no-skills --no-context-files --approve --model openai/gpt-4o-mini --models openai/gpt-4o`;
    const tmux = (...more) => execFileSync("tmux", [...args, ...more], { encoding: "utf8" });
    const key = (value) => tmux("send-keys", "-t", "agents", value);
    const literal = (value) => tmux("send-keys", "-t", "agents", "-l", value);
    const wait = (pattern, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        let screen = "";
        while (Date.now() < deadline) {
            screen = tmux("capture-pane", "-t", "agents", "-p");
            if (typeof pattern === "function" ? pattern(screen) : pattern.test(screen)) return screen;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
        }
        assert.fail(`Missing ${pattern}:\n${screen}`);
    };
    const open = () => {
        literal("/harness-settings agents inspect role.fixture"); wait(/\/harness-settings agents inspect role.fixture/); key("Tab"); key("Enter");
        wait(/Agents \/ Fixture/);
        wait(/> Model/);
    };
    const close = () => {
        wait(/Actual\s+openai\/gpt-4o\s/);
        key("Escape"); wait(/Search/);
        key("Escape"); wait(/^(?![\s\S]*Agents \/ Fixture)(?![\s\S]*Search)/);
    };
    try {
        runtimeOwner = await prepareOwnedRuntime(agent);
        tmux("new-session", "-d", "-s", "agents", "-x", "100", "-y", "40", command);
        wait(/pi-better-subagents/, 30_000);
        wait(/agent roles? needs? a model.*agents init/);
        literal("/harness-settings"); key("Tab"); key("Enter");
        let hub = wait(/^> Delegation mode/m);
        // The catalog follows the inline Subagent controls in the scrollable Agents tab.
        for (let i = 0; i < 24 && !/^> Agent catalog\s+›/m.test(hub); i++) {
            const active = hub.split("\n").find(line => line.startsWith("> "));
            key("Down");
            hub = wait(screen => screen.split("\n").some(line => line.startsWith("> ") && line !== active));
        }
        assert.match(hub, /^> Agent catalog\s+›/m);
        key("Enter");
        const catalogScreen = wait(/Agents.*definitions/);
        assert.match(catalogScreen.split("\n")[0], /^Agents/);
        assert.match(catalogScreen, /MODEL\s+EFFORT/);
        assert.match(catalogScreen, /F2 Set up missing models/);
        assert.match(catalogScreen, /Fixture\s+openai\/gpt-4o-mini\s+off/);
        assert.doesNotMatch(catalogScreen, /Harness settings/, "fullscreen catalog covers the settings hub");
        assert.equal(readFileSync(rolePath, "utf8"), original, "the settings shortcut does not write catalog defaults");
        key("F2");
        wait(/Set up missing agent models/);
        key("Escape");
        wait(/Harness settings/);
        key("Down");
        wait(/^> Initialize agent models/m);
        key("Enter");
        const proposed = wait(/Apply recommended agent models/);
        assert.match(proposed, /openai\/gpt-4o@off/);
        key("Escape");
        wait(/Harness settings/);
        assert.equal(existsSync(preferencesPath), false);
        key("Escape"); wait(/^(?![\s\S]*Harness settings)/);
        open();
        const settingsScreen = wait(/Agents \/ Fixture/);
        assert.match(settingsScreen.split("\n")[0], /^Agents \/ Fixture/);
        assert.doesNotMatch(settingsScreen, /Search/, "fullscreen detail covers the catalog list");
        assert.match(settingsScreen, /\[Settings\].*Instructions.*Files/, "detail opens the Settings tab");
        assert.doesNotMatch(settingsScreen, /Inspect the fixture\./, "instructions stay in their own tab");
        assert.doesNotMatch(settingsScreen, /> Save defaults/, "saving has no selectable row");
        key("Tab");
        const promptScreen = wait(/\[Instructions\]/);
        assert.match(promptScreen, /Inspect the fixture\./);
        key("Tab"); wait(/\[Files\]/);
        wait(/Definition/);
        key("Tab"); wait(/\[Settings\]/);
        key("Enter");
        const modelPicker = wait(/Agents \/ model/);
        assert.match(modelPicker, /openai\/gpt-4o/);
        const scope = JSON.parse(readFileSync(scopePath, "utf8"));
        if (Array.isArray(scope)) {
            assert.ok(scope.length > 0, "the host must resolve the configured model scope");
            assert.doesNotMatch(modelPicker, /openai\/gpt-4o-mini/, "a saved out-of-scope model stays in the details, not the picker");
        } else t.diagnostic("This host does not expose scopedModels; use PI_AGENTS_SETTINGS_CLI or PI_HARNESS_SETTINGS_CLI to exercise scope filtering on a newer Pi.");
        literal("openai/gpt-4o"); wait(/openai\/gpt-4o/); key("Enter");
        wait(/Model\s+openai\/gpt-4o\s+session/);
        key("Down"); key("Enter"); wait(/Agents \/ effort/);
        key("Up"); key("Enter"); wait(/Effort\s+low\s+session/);
        assert.equal(readFileSync(rolePath, "utf8"), original, "session editing must not write catalog defaults");
        close(); literal("/reload"); key("Enter"); wait(/Reloaded/);
        open(); wait(/Effort\s+low\s+session/); wait(/Model\s+openai\/gpt-4o\s+session/);
        assert.equal(readFileSync(rolePath, "utf8"), original);
        key("C-s"); wait(/saved/i);
        const saved = JSON.parse(readFileSync(preferencesPath, "utf8")).defaults["role.fixture"];
        assert.equal(saved.effort, "low");
        assert.equal(saved.model, "openai/gpt-4o");
        assert.equal(readFileSync(rolePath, "utf8"), original, "Ctrl+S writes config without copying or rewriting the Markdown prompt");
        tmux("resize-window", "-t", "agents", "-x", "40", "-y", "24");
        wait(/Agents \/ Fixture/);
        tmux("new-window", "-t", "agents", "-n", "fresh-defaults", command);
        tmux("resize-window", "-t", "agents", "-x", "100", "-y", "40");
        wait(/pi-better-subagents/, 30_000);
        open();
        wait(/Model\s+openai\/gpt-4o\s+user config/);
        const freshSettings = wait(/Effort\s+low\s+user config/);
        assert.doesNotMatch(freshSettings, /^\s*>?\s*(?:Model|Effort)\s{2,}[^\n]*\bsession\b/m, "fresh settings come from durable catalog defaults");
        close();
        literal("/harness-settings agents inspect role.developer"); key("Tab"); key("Enter");
        wait(/Agents \/ Developer/);
        const actionable = wait(/Reset to bundled/);
        if (mouse) {
            const row = actionable.split("\n").findIndex(line => line.includes("Reset to bundled"));
            literal(`\x1b[<0;5;${row + 1}M`);
            literal(`\x1b[<0;5;${row + 1}m`);
        } else {
            key("Down"); key("Down"); key("Down"); // Model -> Effort -> Skills -> Reset
            wait(/> Reset to bundled/);
            key("Enter");
        }
        wait(/Bundled model\/effort restored/);
        assert.equal(readFileSync(developerPath, "utf8"), developerOriginal, "runtime reset keeps the role prompt");
        assert.deepEqual(JSON.parse(readFileSync(preferencesPath, "utf8")).defaults["role.developer"], { bundled: true });
        wait(/Model\s+openai\/gpt-6.1-sol\s+bundled/);
        wait(/Effort\s+high\s+bundled/);
        key("Tab");
        const instructionTab = wait(screen => /\[Instructions\]/.test(screen) && /^\s*> Reset to bundled$/m.test(screen));
        assert.match(instructionTab, /Source:\s+user definition/);
        assert.match(instructionTab, /Legacy developer instructions/);
        if (mouse) {
            const row = instructionTab.split("\n").findIndex(line => line.includes("Reset to bundled"));
            literal(`\x1b[<0;5;${row + 1}M`);
            literal(`\x1b[<0;5;${row + 1}m`);
        } else key("Enter");
        const reset = wait(screen => /\[Instructions\]/.test(screen) && /Source:\s+bundled/.test(screen) && /Bundled instructions restored/.test(screen));
        assert.doesNotMatch(reset, /Legacy developer instructions/);
        assert.equal(existsSync(developerPath), false);
        const backup = readdirSync(dirname(developerPath)).find(name => name.startsWith(".role.developer.md.") && name.endsWith(".backup"));
        assert.equal(readFileSync(join(dirname(developerPath), backup), "utf8"), developerOriginal);
        assert.deepEqual(JSON.parse(readFileSync(preferencesPath, "utf8")).defaults["role.developer"], { bundled: true }, "prompt reset keeps bundled runtime inheritance");
        wait(/Delivery and publishing belong to the coordinator/);
        key("Escape"); wait(/\[Settings\].*Instructions/);
        key("Escape"); wait(/Search/);
        key("Escape"); wait(/^(?![\s\S]*Search)/);
        literal("/harness-settings agents init custom"); key("Tab"); key("Enter");
        const setup = wait(/Set up missing agent models/);
        const tiers = [...setup.split("Set up missing agent models").at(-1).matchAll(/(Frontier|Balanced|Efficient|Writing)\s+Select/g)].map(m => m[1]);
        assert.ok(tiers.length, setup);
        for (const [index, tier] of tiers.entries()) {
            wait(/Set up missing agent models/);
            for (let i = 0; i < index; i++) key("Down");
            key("Enter"); wait(new RegExp("Choose a model for " + tier));
            key("Enter");
        }
        wait(/Save personal defaults/);
        key("Enter");
        const preview = wait(/Save these personal agent defaults/);
        assert.match(preview, /openai\/gpt-4o@off/);
        key("Escape"); wait(/Set up missing agent models/);
        key("Escape"); wait(/Model setup skipped/);
        const beforeSetup = JSON.parse(readFileSync(preferencesPath, "utf8")).defaults;
        literal("/harness-settings"); key("Tab"); key("Enter");
        hub = wait(/^> Delegation mode/m);
        for (let i = 0; i < 24 && !/^> Initialize agent models/m.test(hub); i++) {
            const active = hub.split("\n").find(line => line.startsWith("> "));
            key("Down");
            hub = wait(screen => screen.split("\n").some(line => line.startsWith("> ") && line !== active));
        }
        assert.match(hub, /^> Initialize agent models/m);
        key("Enter"); wait(/Apply recommended agent models/);
        assert.deepEqual(JSON.parse(readFileSync(preferencesPath, "utf8")).defaults, beforeSetup);
        key("Enter"); wait(/Harness settings/);
        const settings = JSON.parse(readFileSync(preferencesPath, "utf8")).defaults;
        const initialized = Object.keys(settings).filter(id => !beforeSetup[id]);
        assert.ok(initialized.length);
        for (const id of initialized) assert.deepEqual(settings[id], { model: "openai/gpt-4o", effort: "off" });
        for (const id in beforeSetup) assert.deepEqual(settings[id], beforeSetup[id]);
        assert.deepEqual(settings["role.developer"], { bundled: true });
        if (!mouse) t.diagnostic("Verified both Settings and Instructions keyboard resets.");
    } finally {
        spawnSync("tmux", [...args, "kill-server"], { stdio: "ignore" });
    }
});
