import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getKeybindings, setKeybindings, KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { createSubagentSettingsPage } from "../settings-page.ts";

const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text, inverse: (text) => text };

function skillFile(name) {
    const dir = mkdtempSync(join(tmpdir(), `skill-page-${name}-`));
    const path = join(dir, "SKILL.md");
    writeFileSync(path, "---\nname: test\n---\n");
    return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function harness({ openAgents = true, skills, height, discovered = [] } = {}) {
    const savedSkills = { mode: "inherit", paths: [], source: "default" };
    let current = {
        mode: "adaptive", maxConcurrent: 4, maxMinutes: 60, modeSource: "config", capSource: "config",
        defaultMode: "adaptive", defaultCap: 4,
        timeoutSource: "default",
        toolWaitMinutes: 5, stuckMinutes: 10, toolWaitSource: "default", stuckSource: "default",
        defaultToolWaitMinutes: 5, defaultStuckMinutes: 10,
        skillsMode: "inherit", skillsPaths: [], skillsSource: "default",
        ...skills,
    };
    let reads = 0;
    let saved = 0;
    let closed = 0;
    let agents = 0;
    let saveFailure = false;
    let savedMaxMinutes = current.maxMinutes;
    const handlers = {
        get: () => { reads++; return current; },
        changeMode(mode) { current = { ...current, mode, modeSource: "session" }; },
        changeCap(maxConcurrent) { current = { ...current, maxConcurrent, capSource: "session" }; },
        changeTiming(key, minutes) {
            if (!Number.isFinite(minutes) || minutes < 0) throw new Error("Timing must be minutes from 0.");
            const source = key === "maxMinutes" ? "timeoutSource" : key === "toolWaitMinutes" ? "toolWaitSource" : "stuckSource";
            current = {
                ...current, [key]: minutes,
                [source]: "session",
            };
        },
        changeSkills(mode, paths) {
            if (mode !== "explicit" && paths.length > 0) throw new Error("Only Selected skills carries a path list.");
            if (mode === "explicit" && paths.some((path) => !path.startsWith("/"))) {
                throw new Error("Enter absolute skill paths so every child resolves the same files.");
            }
            current = { ...current, skillsMode: mode, skillsPaths: [...paths], skillsSource: "session" };
        },
        save() {
            if (saveFailure) return { ok: false, message: "Read-only config." };
            if (current.skillsMode === "explicit" && current.skillsPaths.length === 0) {
                return { ok: false, message: "Add at least one skill path, or choose Load no skills." };
            }
            saved++;
            savedMaxMinutes = current.maxMinutes;
            savedSkills.mode = current.skillsMode;
            savedSkills.paths = [...current.skillsPaths];
            savedSkills.source = "config";
            current = {
                ...current, defaultMode: current.mode, defaultCap: current.maxConcurrent,
                defaultToolWaitMinutes: current.toolWaitMinutes, defaultStuckMinutes: current.stuckMinutes,
                modeSource: "config", capSource: "config", skillsSource: "config",
                timeoutSource: "config",
                toolWaitSource: "config", stuckSource: "config",
            };
            return { ok: true, message: "Subagent defaults saved." };
        },
        reset() {
            current = {
                ...current, mode: current.defaultMode, maxConcurrent: current.defaultCap, maxMinutes: savedMaxMinutes,
                modeSource: "config", capSource: "config",
                toolWaitMinutes: current.defaultToolWaitMinutes, stuckMinutes: current.defaultStuckMinutes,
                timeoutSource: "config",
                toolWaitSource: "config", stuckSource: "config",
                skillsMode: savedSkills.mode, skillsPaths: [...savedSkills.paths], skillsSource: savedSkills.source,
            };
        },
    };
    handlers.discoverSkills = () => discovered;
    if (openAgents) handlers.openAgents = () => { agents++; };
    const page = createSubagentSettingsPage(theme, handlers, () => {}, () => { closed++; }, height);
    page.focused = true;
    return { page, reads: () => reads, settings: () => current, changeMode: handlers.changeMode, saved: () => saved, closed: () => closed, agents: () => agents, failSave: () => { saveFailure = true; } };
}

const LABELS = [
    "Delegation mode", "Concurrent subagents", "Git workspace", "Execution mode", "Run timeout", "Tool-wait alert", "No-progress alert",
    "Skill exposure", "Selected skills", "Agent catalog", "Reset to defaults",
];

test("run timeout accepts minutes or 24 hours, supports the existing zero value, and restores saved defaults", () => {
    const h = harness();
    assert.equal(h.settings().maxMinutes, 60);
    selectLabel(h.page, "Run timeout");
    assert.match(selectedText(h.page), /60 min/);
    assert.match(h.page.render(40).join("\n"), /Space for 24 hours/);
    h.page.handleInput(" ");
    assert.match(selectedText(h.page), /24 hours/);
    h.page.handleInput("\r");
    typeAndSubmit(h.page, "-1");
    assert.equal(h.settings().maxMinutes, 0);
    assert.match(h.page.render(100).join("\n"), /Enter 24 hours or a duration/);
    typeAndSubmit(h.page, "10081");
    assert.equal(h.settings().maxMinutes, 0);
    typeAndSubmit(h.page, "90");
    assert.equal(h.settings().maxMinutes, 90);
    h.page.handleInput("\x13");
    assert.equal(h.saved(), 1);
    h.page.handleInput("\r");
    typeAndSubmit(h.page, " nO LiMit ");
    assert.equal(h.settings().maxMinutes, 0);
    assert.match(selectedText(h.page), /24 hours/);
    h.page.handleInput("\r");
    typeAndSubmit(h.page, "0");
    assert.equal(h.settings().maxMinutes, 0);
    assert.match(selectedText(h.page), /24 hours/);
    selectLabel(h.page, "Reset to defaults");
    h.page.handleInput("\r");
    assert.equal(h.settings().maxMinutes, 90, "reset restores the saved timeout default");
});

function rowLabels(page) {
    return page.render(100).flatMap((line) => {
        const text = line.trimStart().replace(/^> /, "");
        const label = LABELS.find((name) => text.startsWith(name));
        return label ? [label] : [];
    });
}

function stripAnsi(text) {
    return text.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b_pi:[^\x07]*\x07/g, "");
}

function selectedLine(page) {
    return page.render(300).find((line) => stripAnsi(line).trimStart().startsWith("> "));
}

function selectedText(page) {
    const line = selectedLine(page);
    return line === undefined ? undefined : stripAnsi(line).trimStart().slice(2).trim();
}

function selectLabel(page, label) {
    for (let attempt = 0; attempt < 32; attempt++) page.handleInput("\x1b[A");
    for (let attempt = 0; attempt < 32; attempt++) {
        const text = selectedText(page) ?? "";
        if (text === label || text.startsWith(label + " ")) return text;
        page.handleInput("\x1b[B");
    }
    throw new Error(`could not select ${label}; selected ${selectedText(page)}`);
}

function typeAndSubmit(page, value) {
    page.handleInput("\x15");
    page.handleInput(value);
    page.handleInput("\r");
}

function enterCap(page, value) {
    page.handleInput("\r");
    typeAndSubmit(page, value);
}

function pickerOpen(page) {
    return /Apply selection|Applying an empty selection loads no skills/.test(stripAnsi(page.render(160).join("\n")));
}

function selectPickerEntry(page, text) {
    const screen = () => stripAnsi(page.render(160).join("\n"));
    for (let attempt = 0; attempt < 48; attempt++) page.handleInput("\x1b[A");
    for (let attempt = 0; attempt < 64; attempt++) {
        if ((selectedText(page) ?? "").includes(text) || screen().includes(`> ${text}`)) return;
        page.handleInput("\x1b[B");
    }
    throw new Error(`could not select picker entry ${text}; selected ${selectedText(page)}`);
}

function openSkillPicker(page) {
    selectLabel(page, "Selected skills");
    page.handleInput("\r");
    if (!pickerOpen(page)) throw new Error(`skill picker did not open:\n${stripAnsi(page.render(120).join("\n"))}`);
}

function applySkillPicker(page) {
    selectPickerEntry(page, "Apply selection");
    page.handleInput("\r");
}

function addSkillViaPicker(page, path) {
    selectPickerEntry(page, "Add skill path");
    page.handleInput("\r");
    typeAndSubmit(page, path);
}

function chooseSkillPath(page, path) {
    openSkillPicker(page);
    addSkillViaPicker(page, path);
    applySkillPicker(page);
}

function selectSkillMode(page, label) {
    selectLabel(page, "Skill exposure");
    page.handleInput("\r");
    selectLabel(page, label);
    page.handleInput("\r");
}

test("settings page changes session mode and numeric cap, saves both, and resets", (t) => {
    const skill = skillFile("saved");
    t.after(skill.cleanup);
    const h = harness();
    h.page.handleInput("\r");
    assert.equal(h.settings().mode, "coordinator");
    assert.equal(h.saved(), 0, "editing applies only to the session");
    h.page.handleInput("\x1b[B");
    enterCap(h.page, "7");
    assert.equal(h.settings().maxConcurrent, 7);
    assert.equal(h.settings().capSource, "session");
    assert.equal(h.saved(), 0, "cap changes do not save defaults");
    chooseSkillPath(h.page, skill.path);
    h.page.handleInput("\x13");
    assert.equal(h.saved(), 1);
    assert.equal(h.settings().defaultCap, 7);
    assert.equal(h.settings().defaultMode, "coordinator");
    assert.deepEqual(h.settings().skillsPaths, [skill.path]);
    selectLabel(h.page, "Concurrent subagents");
    enterCap(h.page, "2");
    selectSkillMode(h.page, "Load all skills");
    selectLabel(h.page, "Reset to defaults");
    h.page.handleInput("\r");
    assert.equal(h.settings().maxConcurrent, 7);
    assert.equal(h.settings().skillsMode, "explicit");
    assert.deepEqual(h.settings().skillsPaths, [skill.path]);
    h.page.handleInput("\x1b");
    assert.equal(h.closed(), 1);
});

test("numeric cap validation and cancel leave the active cap unchanged", () => {
    for (const value of ["", "0", "-1", "1.5", "abc", "9007199254740992"]) {
        const h = harness();
        h.page.handleInput("\x1b[B");
        enterCap(h.page, value);
        assert.equal(h.settings().maxConcurrent, 4, value);
        assert.match(h.page.render(80).join("\n"), /positive whole number/);
        h.page.handleInput("\x1b");
        assert.equal(h.closed(), 0, "escape cancels editing before closing the page");
        enterCap(h.page, "5");
        assert.equal(h.settings().maxConcurrent, 5);
    }
});

test("tool-wait and no-progress alerts are separate editable times that save and reset", () => {
    const h = harness();
    selectLabel(h.page, "Tool-wait alert");
    h.page.handleInput("\r");
    typeAndSubmit(h.page, "7.5");
    assert.equal(h.settings().toolWaitMinutes, 7.5);
    assert.equal(h.settings().toolWaitSource, "session");
    assert.equal(h.settings().stuckMinutes, 10, "editing one time leaves the other unchanged");
    assert.equal(h.saved(), 0, "the edit applies to this session first");

    selectLabel(h.page, "No-progress alert");
    h.page.handleInput("\r");
    typeAndSubmit(h.page, "0");
    assert.equal(h.settings().stuckMinutes, 0, "0 turns the alert off");
    assert.equal(h.settings().toolWaitMinutes, 7.5);
    assert.match(h.page.render(100).join("\n"), /No-progress alert\s+Off/);

    for (const [label, value] of [["Tool-wait alert", "-1"], ["No-progress alert", "soon"], ["Tool-wait alert", ""]]) {
        selectLabel(h.page, label);
        h.page.handleInput("\r");
        typeAndSubmit(h.page, value);
        assert.equal(h.settings()[label === "Tool-wait alert" ? "toolWaitMinutes" : "stuckMinutes"],
            label === "Tool-wait alert" ? 7.5 : 0, `${label} rejects ${JSON.stringify(value)}`);
        assert.match(h.page.render(160).join("\n"), /minutes from 0/);
        h.page.handleInput("\x1b");
    }

    h.page.handleInput("\x13");
    assert.equal(h.saved(), 1);
    assert.equal(h.settings().defaultToolWaitMinutes, 7.5);
    assert.equal(h.settings().defaultStuckMinutes, 0);
    assert.equal(h.settings().toolWaitSource, "config");
    assert.equal(h.settings().stuckSource, "config");

    selectLabel(h.page, "Tool-wait alert");
    h.page.handleInput("\r");
    typeAndSubmit(h.page, "9");
    selectLabel(h.page, "No-progress alert");
    h.page.handleInput("\r");
    typeAndSubmit(h.page, "11");
    selectLabel(h.page, "Reset to defaults");
    h.page.handleInput("\r");
    assert.equal(h.settings().toolWaitMinutes, 7.5, "reset restores the saved tool-wait default");
    assert.equal(h.settings().stuckMinutes, 0, "reset restores the saved no-progress default");
});

test("single value column keeps current settings readable without showing saved values", () => {
    const h = harness();
    h.page.handleInput("\r");
    const wide = h.page.render(100).join("\n");
    assert.match(wide, /Delegation mode\s+coordinator/);
    assert.doesNotMatch(wide, /adaptive|Session\s+Default|Save as defaults/);
    const narrow = h.page.render(30).join("\n");
    assert.match(narrow, /Delegation mode\s+coordinator/);
    h.page.handleInput("\x1b[B");
    h.page.handleInput("\r");
    const editing = h.page.render(100);
    const capLine = editing.find((line) => line.includes("Concurrent subagents"));
    assert.ok(capLine.includes("4"), "the cap input stays in its table row");
});

test("failed save keeps session choices and narrow rendering fits the terminal", (t) => {
    const skill = skillFile("narrow");
    t.after(skill.cleanup);
    const h = harness({ skills: { skillsMode: "explicit", skillsPaths: [skill.path], skillsSource: "config" } });
    h.page.handleInput("\r");
    h.failSave();
    h.page.handleInput("\x13");
    assert.equal(h.saved(), 0);
    assert.equal(h.settings().mode, "coordinator");
    assert.equal(h.settings().modeSource, "session");
    assert.match(h.page.render(80).join("\n"), /Read-only config/);
    for (const width of [1, 10, 20, 40, 59, 60, 80, 120]) {
        for (const line of h.page.render(width)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    }
    h.page.handleInput("\x1b[B");
    h.page.handleInput("\r");
    for (const line of h.page.render(20)) assert.ok(visibleWidth(line) <= 20);
});

test("the footer follows remapped keys for selection, input, and cancellation", () => {
    const previous = getKeybindings();
    try {
        setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, {
            "tui.select.confirm": "x", "tui.input.submit": "ctrl+g", "tui.select.cancel": "q",
        }));
        const h = harness();
        selectLabel(h.page, "Run timeout");
        const screen = () => h.page.render(120).join("\n");
        assert.match(screen(), /Space for 24 hours · x to edit minutes/);
        assert.match(screen(), /q to go back/);
        h.page.handleInput("x");
        assert.match(screen(), /Ctrl\+g to apply · q to cancel/);
        h.page.handleInput("\x15");
        h.page.handleInput("75");
        h.page.handleInput("\x07");
        assert.equal(h.settings().maxMinutes, 75);
        h.page.handleInput("x");
        h.page.handleInput("q");
        assert.equal(h.closed(), 0);
        h.page.handleInput("q");
        assert.equal(h.closed(), 1);
    } finally { setKeybindings(previous); }
});

test("a short terminal keeps the active input and its validation visible", () => {
    const h = harness({ height: () => 8 });
    selectLabel(h.page, "Run timeout");
    h.page.handleInput("\r");
    typeAndSubmit(h.page, "-1");
    const lines = h.page.render(22);
    assert.ok(lines.length <= 8);
    assert.ok(lines.every(line => visibleWidth(line) <= 22));
    const screen = stripAnsi(lines.join("\n"));
    assert.match(screen, /> Run timeout/);
    assert.match(screen, /-1/);
    assert.match(screen, /Enter 24 hours/);
    assert.equal(h.settings().maxMinutes, 60);
});

test("Skill exposure offers all three modes and waits for confirmation", () => {
    const h = harness();
    selectLabel(h.page, "Skill exposure");
    assert.match(selectedText(h.page), /Load all skills/);
    h.page.handleInput(" ");
    assert.deepEqual(h.page.render(100).map(line => line.trim()).filter(line => /^(> )?Load /.test(line)), [
        "> Load all skills", "Load no skills", "Load selected skills only",
    ]);
    const before = h.settings();
    const reads = h.reads();
    selectLabel(h.page, "Load selected skills only");
    assert.equal(h.reads(), reads, "browsing and redrawing modes uses the cached settings");
    h.page.handleInput("\r");
    assert.ok(pickerOpen(h.page));
    h.page.handleInput("\x1b");
    assert.equal(selectedText(h.page), "Load selected skills only");
    h.page.handleInput("\x1b");
    assert.equal(h.settings(), before, "cancelling both menus leaves the session untouched");
    assert.match(selectedText(h.page), /^Skill exposure\s+Load all skills/);

    selectSkillMode(h.page, "Load selected skills only");
    applySkillPicker(h.page);
    assert.equal(h.settings().skillsMode, "none");
    assert.deepEqual(h.settings().skillsPaths, []);
    assert.match(selectedText(h.page), /^Skill exposure\s+Load no skills/);
    h.page.handleInput(" ");
    assert.equal(selectedText(h.page), "Load no skills");
    selectLabel(h.page, "Load all skills");
    h.page.handleInput(" ");
    assert.equal(h.settings().skillsMode, "inherit");
    assert.equal(h.saved(), 0);
});

test("Add a skill path opens an input and Escape cancels without adding", () => {
    const h = harness();
    openSkillPicker(h.page);
    selectPickerEntry(h.page, "Add skill path");
    h.page.handleInput("\r");
    const editing = stripAnsi(h.page.render(100).join("\n"));
    assert.match(editing, /Add skill path/);
    assert.match(editing, /Absolute SKILL\.md or skill directory/);
    h.page.handleInput("half-typed-path");
    h.page.handleInput("\x1b");
    assert.deepEqual(h.settings().skillsPaths, []);
    assert.equal(h.closed(), 0);
    assert.match(h.page.render(100).join("\n"), /Add path cancelled/);
    h.page.handleInput("\x1b");
    assert.equal(h.closed(), 0, "Escape from the picker returns to the settings page");
    h.page.handleInput("\x1b");
    assert.equal(h.closed(), 1);
});

test("a checked path is applied, saved, and shown with its source", (t) => {
    const skill = skillFile("add");
    t.after(skill.cleanup);
    const h = harness();
    chooseSkillPath(h.page, skill.path);
    assert.equal(h.settings().skillsMode, "explicit");
    assert.deepEqual(h.settings().skillsPaths, [skill.path]);
    assert.equal(h.settings().skillsSource, "session");
    assert.match(h.page.render(100).join("\n"), /Selected skills\s+1 checked/);
    h.page.handleInput("\x13");
    assert.equal(h.saved(), 1);
    assert.deepEqual(h.settings().skillsPaths, [skill.path]);
    selectLabel(h.page, "Skill exposure");
    assert.match(h.page.render(100).join("\n"), /Source: config defaultSkills/);
});

test("picker path validation retains the input and keeps the current list", (t) => {
    const skill = skillFile("validation");
    t.after(skill.cleanup);
    const h = harness();
    openSkillPicker(h.page);

    selectPickerEntry(h.page, "Add skill path");
    h.page.handleInput("\r");
    typeAndSubmit(h.page, "relative/SKILL.md");
    assert.match(h.page.render(120).join("\n"), /absolute path/);
    assert.deepEqual(h.settings().skillsPaths, []);
    h.page.handleInput("\x1b");

    selectPickerEntry(h.page, "Add skill path");
    h.page.handleInput("\r");
    typeAndSubmit(h.page, join(tmpdir(), "missing-skill-page-path", "SKILL.md"));
    assert.match(h.page.render(120).join("\n"), /No file or directory/);
    assert.deepEqual(h.settings().skillsPaths, []);
    h.page.handleInput("\x1b");

    selectPickerEntry(h.page, "Add skill path");
    h.page.handleInput("\r");
    typeAndSubmit(h.page, "");
    assert.match(h.page.render(120).join("\n"), /Enter an absolute path/);
    h.page.handleInput("\x1b");

    addSkillViaPicker(h.page, skill.path);
    assert.match(h.page.render(120).join("\n"), /Skill path added/);
    selectPickerEntry(h.page, "Add skill path");
    h.page.handleInput("\r");
    typeAndSubmit(h.page, skill.path);
    assert.match(h.page.render(120).join("\n"), /already selected/);
    assert.deepEqual(h.settings().skillsPaths, []);
    h.page.handleInput("\x1b");
    applySkillPicker(h.page);
    assert.deepEqual(h.settings().skillsPaths, [skill.path]);
});

test("filtering keeps checked items and unavailable saved paths survive apply", () => {
    const available = "/skills/available/SKILL.md";
    const unavailable = "/skills/legacy, archived/SKILL.md";
    const h = harness({
        skills: { skillsMode: "explicit", skillsPaths: [unavailable], skillsSource: "config" },
        discovered: [
            { name: "available", description: "Available skill.", path: available },
            { name: "another", description: "Another skill.", path: "/skills/another/SKILL.md" },
        ],
    });
    openSkillPicker(h.page);
    assert.match(h.page.render(120).join("\n"), /\(unavailable\)/);
    selectPickerEntry(h.page, "available");
    h.page.handleInput(" ");
    h.page.handleInput("another");
    assert.doesNotMatch(h.page.render(120).join("\n"), /\[x\] available/, "filter hides the unchecked row");
    assert.match(h.page.render(120).join("\n"), /checked hidden by filter|1 checked/);
    applySkillPicker(h.page);
    assert.deepEqual(h.settings().skillsPaths, [unavailable, available], "hidden checked items and unavailable paths survive");
});

test("Enter on Selected skills edits the same picker list without saving", (t) => {
    const first = skillFile("edit-first");
    const second = skillFile("edit-second");
    t.after(first.cleanup);
    t.after(second.cleanup);
    const h = harness();
    chooseSkillPath(h.page, first.path);
    chooseSkillPath(h.page, second.path);
    assert.deepEqual(h.settings().skillsPaths, [first.path, second.path]);
    assert.equal(h.saved(), 0);
});

test("switching away from Selected skills and back keeps the draft list", (t) => {
    const skill = skillFile("remember");
    t.after(skill.cleanup);
    const h = harness();
    chooseSkillPath(h.page, skill.path);
    selectSkillMode(h.page, "Load no skills");
    assert.deepEqual(h.settings().skillsPaths, []);
    selectSkillMode(h.page, "Load selected skills only");
    applySkillPicker(h.page);
    assert.deepEqual(h.settings().skillsPaths, [skill.path]);
    assert.match(selectedText(h.page), /^Skill exposure\s+Load selected skills only/);
});

test("saving a non-explicit choice forgets an abandoned path draft", (t) => {
    const skill = skillFile("forget");
    t.after(skill.cleanup);
    const h = harness();
    chooseSkillPath(h.page, skill.path);
    selectSkillMode(h.page, "Load no skills");
    h.page.handleInput("\x13");
    assert.equal(h.saved(), 1);
    openSkillPicker(h.page);
    applySkillPicker(h.page);
    assert.deepEqual(h.settings().skillsPaths, [], "the saved none default does not resurrect the old draft");
});

test("reset restores the saved skill default together with mode and cap", (t) => {
    const skill = skillFile("reset");
    t.after(skill.cleanup);
    const h = harness();
    chooseSkillPath(h.page, skill.path);
    h.page.handleInput("\x13");
    selectSkillMode(h.page, "Load no skills");
    assert.equal(h.settings().skillsMode, "none");
    selectLabel(h.page, "Reset to defaults");
    h.page.handleInput("\r");
    assert.equal(h.settings().skillsMode, "explicit");
    assert.deepEqual(h.settings().skillsPaths, [skill.path]);
    assert.equal(h.settings().skillsSource, "config");
});

test("resizing and navigating the grouped menu reuse the settings snapshot", () => {
    const h = harness();
    for (let frame = 0; frame < 60; frame++) {
        h.page.render(frame % 2 ? 24 : 98);
        h.page.handleInput(frame % 2 ? "\x1b[A" : "\x1b[B");
    }
    assert.equal(h.reads(), 1);
    h.page.handleInput(" ");
    assert.equal(h.reads(), 3, "activation reads the effective value, then refreshes after saving");
    assert.match(selectedText(h.page), /coordinator/);
});

test("external changes are visible after invalidation and are read before an edit", () => {
    const h = harness();
    h.changeMode("manual");
    h.page.invalidate();
    assert.match(selectedText(h.page), /manual/);
    h.changeMode("adaptive");
    h.page.handleInput(" ");
    assert.match(selectedText(h.page), /coordinator/);
});

test("Agents row opens the catalog action without touching settings", () => {
    const h = harness();
    h.page.handleInput("\r");
    h.page.handleInput("\x13");
    const before = h.settings();
    selectLabel(h.page, "Agent catalog");
    h.page.handleInput("\r");
    assert.equal(h.agents(), 1);
    assert.deepEqual(h.settings(), before, "opening Agents changes no settings");
    assert.equal(h.saved(), 1, "opening Agents saves nothing");
    assert.equal(h.closed(), 0, "the page does not close itself; its owner decides what follows");
    h.page.handleInput("\x1b");
    assert.equal(h.closed(), 1, "Escape still closes once");
});

test("settings follow task order and Reset restores saved defaults", () => {
    const h = harness();
    assert.deepEqual(rowLabels(h.page), LABELS);
    h.page.handleInput("\r");
    selectLabel(h.page, "Agent catalog");
    h.page.handleInput("\r");
    assert.equal(h.agents(), 1);
    assert.equal(h.settings().mode, "coordinator", "Agents is not the reset action");
    selectLabel(h.page, "Reset to defaults");
    h.page.handleInput("\r");
    assert.equal(h.settings().mode, "adaptive");
    assert.equal(h.agents(), 1);
});

test("Agents row stays inert when its handler is not provided", () => {
    const h = harness({ openAgents: false });
    const before = h.settings();
    selectLabel(h.page, "Agent catalog");
    h.page.handleInput("\r");
    assert.deepEqual(h.settings(), before);
    assert.equal(h.saved(), 0);
    assert.equal(h.closed(), 0);
});

test("selected paths render inside narrow and normal widths and name their source", (t) => {
    const skill = skillFile("widths");
    t.after(skill.cleanup);
    const longPath = join(skill.path, "..", "a-very-long-directory-name", "another-long-segment", "SKILL.md");
    const h = harness({
        skills: { skillsMode: "explicit", skillsPaths: [longPath, skill.path], skillsSource: "config" },
    });
    for (const width of [1, 10, 20, 39, 40, 60, 80, 120]) {
        const lines = h.page.render(width);
        for (const line of lines) assert.ok(visibleWidth(line) <= width, `${width}: ${JSON.stringify(line)}`);
    }
    assert.match(h.page.render(120).join("\n"), /Skill exposure/);
    selectLabel(h.page, "Skill exposure");
    assert.match(h.page.render(120).join("\n"), /Source: config defaultSkills/);
    assert.match(h.page.render(120).join("\n"), /Selected skills\s+2 checked/);
    openSkillPicker(h.page);
    for (const width of [1, 20, 40, 100]) {
        for (const line of h.page.render(width)) assert.ok(visibleWidth(line) <= width);
    }
    assert.match(h.page.render(120).join("\n"), /\(unavailable\)/);
});

test("long skill lists keep the selected checkbox visible after resize", () => {
    let height = 14;
    const discovered = Array.from({ length: 30 }, (_, index) => ({
        name: `skill-${index}`, description: `Description ${index}.`, path: `/skills/skill-${index}/SKILL.md`,
    }));
    const h = harness({ height: () => height, discovered });
    const screen = () => {
        const lines = h.page.render(80);
        assert.ok(lines.length <= height, "the picker must fit the available terminal height");
        return stripAnsi(lines.join("\n"));
    };
    openSkillPicker(h.page);
    selectPickerEntry(h.page, "skill-23");
    assert.match(screen(), /> \[ \] skill-23/);
    height = 8;
    assert.match(screen(), /skill-23/, "resize keeps the active row visible");
    for (let step = 0; step < 40; step++) h.page.handleInput("\x1b[A");
    assert.match(screen(), /> \[ \] skill-0/);
    h.page.handleInput("\x1b");
    for (let step = 0; step < 40; step++) h.page.handleInput("\x1b[A");
    assert.match(stripAnsi(h.page.render(80).join("\n")), /> Delegation mode/);
});
