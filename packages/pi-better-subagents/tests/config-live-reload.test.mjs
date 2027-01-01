import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeChildProviders, ordinaryChildConfig, loadConfig, setConfigForTests, setConfigPathForTests, writeDelegationMode, writeExecutionMode } from "../config.ts";
import { resolveExtensions } from "../extensions.mjs";
import { writeRuntimeMode } from "../../harness-settings/runtime-mode-settings.ts";

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), "saved-config-live-"));
    const path = join(root, "settings.json");
    const bundled = join(root, "bundled.json");
    writeFileSync(bundled, JSON.stringify({ delegationMode: "adaptive", maxConcurrent: 4, defaultTools: "read" }));
    setConfigPathForTests(path, bundled);
    t.after(() => {
        setConfigPathForTests(undefined);
        rmSync(root, { recursive: true, force: true });
    });
    const save = (subagents) => writeFileSync(path, JSON.stringify({ theme: "light", piBetterHarness: { subagents, goal: { enabled: true } } }));
    return { root, path, bundled, save };
}

test("only active user entrypoints with an unambiguous registration can supply a child", (t) => {
    const { root } = fixture(t);
    const path = join(root, "tool.ts");
    writeFileSync(path, "");
    const tool = (name, scope) => ({ name, sourceInfo: { scope, path, baseDir: root, source: "local" } });
    const providers = activeChildProviders({
        getAllTools: () => [tool("loaded", "user"), tool("inactive", "user"), tool("local", "project"),
            tool("duplicate", "user"), tool("duplicate", "project"), tool("apply_patch", "user")],
        getActiveTools: () => ["loaded", "local", "duplicate", "apply_patch"],
    });
    assert.deepEqual(Object.keys(providers), ["loaded"]);
    assert.ok(providers.loaded.endsWith("/tool.ts"));
});

test("overriding one ordinary provider preserves the other packaged mappings", (t) => {
    const { bundled, save } = fixture(t);
    writeFileSync(bundled, JSON.stringify({ toolExtensions: { web_search: "web", web_fetch: "web" } }));
    save({ toolExtensions: { web_search: [], apply_patch: "custom-patch" } });
    const providers = ordinaryChildConfig(loadConfig()).toolExtensions;
    assert.deepEqual(providers.web_search, []);
    assert.equal(providers.web_fetch, "web");
    assert.equal(providers.apply_patch, "custom-patch");
});

test("saved config reloads same-size edits and atomic replacements with preserved mtime", (t) => {
    const { path, save } = fixture(t);
    save({ maxConcurrent: 6, defaultModel: "local/first" });
    assert.equal(loadConfig().maxConcurrent, 6);
    const original = statSync(path);
    save({ maxConcurrent: 1, defaultModel: "local/other" });
    utimesSync(path, original.atime, original.mtime);
    assert.equal(statSync(path).size, original.size);
    assert.deepEqual(loadConfig(), { delegationMode: "adaptive", maxConcurrent: 1, defaultTools: "read", defaultModel: "local/other" });
    const replacement = path + ".next";
    writeFileSync(replacement, JSON.stringify({ piBetterHarness: { subagents: { maxConcurrent: 3 } } }));
    utimesSync(replacement, original.atime, original.mtime);
    renameSync(replacement, path);
    assert.equal(loadConfig().maxConcurrent, 3);
    assert.equal(loadConfig().defaultModel, undefined);
});

test("missing and invalid saved config keep fallback semantics and recover after external repair", (t) => {
    const { path, save } = fixture(t);
    const fallback = { delegationMode: "adaptive", maxConcurrent: 4, defaultTools: "read" };
    assert.deepEqual(loadConfig(), fallback);
    save({ maxConcurrent: 6 });
    assert.equal(loadConfig().maxConcurrent, 6);
    for (const invalid of ["{broken", "[]", '{"piBetterHarness":[]}', '{"piBetterHarness":{"subagents":null}}']) {
        writeFileSync(path, invalid);
        assert.deepEqual(loadConfig(), fallback);
        save({ maxConcurrent: 1 });
        assert.equal(loadConfig().maxConcurrent, 1);
    }
    rmSync(path);
    assert.deepEqual(loadConfig(), fallback);
});

test("only global settings can supply defaults, with an empty bundled list allowed", (t) => {
    const { root, bundled, save } = fixture(t);
    const cwd = process.cwd();
    const project = join(root, "project");
    mkdirSync(join(project, ".pi"), { recursive: true });
    writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({
        piBetterHarness: { subagents: { defaultExtensions: "npm:project", maxConcurrent: 9 } },
    }));
    try {
        process.chdir(project);
        for (const value of ["npm:bundled", ["npm:bundled"], null, false]) {
            writeFileSync(bundled, JSON.stringify({ defaultExtensions: value, maxConcurrent: 4 }));
            assert.deepEqual(loadConfig(), { maxConcurrent: 4 });
        }
        writeFileSync(bundled, JSON.stringify({ defaultExtensions: [], maxConcurrent: 4 }));
        assert.deepEqual(loadConfig().defaultExtensions, []);
        save({ defaultExtensions: "npm:user" });
        assert.deepEqual(resolveExtensions({ config: loadConfig() }).specs, ["npm:user"]);
        save({ defaultExtensions: null });
        assert.equal(loadConfig().defaultExtensions, null);
        assert.deepEqual(resolveExtensions({ config: loadConfig() }).specs, []);
    } finally {
        process.chdir(cwd);
    }
});

test("explicit test overrides remain pinned until cleared and saves preserve sibling settings", (t) => {
    const { path, save } = fixture(t);
    save({ maxConcurrent: 6, defaultModel: "local/test", healthQuietMs: 123, defaultExtensions: "npm:user" });
    setConfigForTests({ maxConcurrent: 9 });
    save({ maxConcurrent: 1, defaultModel: "local/test", healthQuietMs: 123, defaultExtensions: "npm:user" });
    assert.deepEqual(loadConfig(), { maxConcurrent: 9 });
    setConfigForTests(undefined);
    assert.equal(loadConfig().maxConcurrent, 1);
    writeDelegationMode("manual");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
        theme: "light", piBetterHarness: { subagents: { maxConcurrent: 1, defaultModel: "local/test", healthQuietMs: 123, defaultExtensions: "npm:user", delegationMode: "manual" }, goal: { enabled: true } },
    });
    save({ maxConcurrent: 2 });
    assert.equal(loadConfig().maxConcurrent, 2);
});

test("migration and later global edits are visible without manually clearing the cache", (t) => {
    const root = mkdtempSync(join(tmpdir(), "saved-config-migration-live-"));
    const original = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = root;
    setConfigPathForTests(undefined);
    t.after(() => {
        setConfigPathForTests(undefined);
        if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = original;
        rmSync(root, { recursive: true, force: true });
    });
    mkdirSync(join(root, "extensions"));
    const baseline = loadConfig().maxConcurrent;
    assert.equal(baseline, 6);
    writeFileSync(join(root, "extensions/pi-better-subagents-config.json"), '{"maxConcurrent":6,"defaultTools":"read","defaultExtensions":"npm:legacy"}');
    assert.deepEqual(loadConfig().defaultExtensions, []);
    assert.equal(loadConfig().defaultTools, "read");
    const path = join(root, "settings.json");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).piBetterHarness.subagents, { maxConcurrent: 6, defaultTools: "read" });
    writeFileSync(path, '{"piBetterHarness":{"subagents":{"maxConcurrent":1}}}');
    assert.equal(loadConfig().maxConcurrent, 1);
});

for (const [label, writeMode] of [
    ["Subagents", () => writeExecutionMode("direct")],
    ["canonical runtime settings", root => writeRuntimeMode("subagents", "direct", { agentDir: () => root })],
]) {
    test(`${label} mode save migrates other legacy keys and excludes extension defaults`, (t) => {
        const { root, path, save } = fixture(t);
        mkdirSync(join(root, "extensions"));
        writeFileSync(join(root, "extensions/pi-better-subagents-config.json"), JSON.stringify({
            executionMode: "managed", maxConcurrent: 7, defaultExtensions: ["npm:legacy"], defaultTools: "read",
        }));
        writeMode(root);
        assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).piBetterHarness.subagents, {
            executionMode: "direct", maxConcurrent: 7, defaultTools: "read",
        });
        save({ executionMode: "managed", defaultExtensions: "npm:user" });
        writeMode(root);
        assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).piBetterHarness.subagents, {
            executionMode: "direct", defaultExtensions: "npm:user",
        });
    });
}
