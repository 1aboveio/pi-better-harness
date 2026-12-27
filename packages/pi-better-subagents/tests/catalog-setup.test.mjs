import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { executeAgentsCommand } from "../agent-commands.ts";
import { suggestCatalogSetup } from "../catalog-setup.ts";
import { loadCatalog } from "../catalog-store.ts";
import { writeCatalogPreferences, initializeCatalogPreferences } from "../catalog-preferences.ts";
import { resolveSelection, resolveSuggestionReviewerRole, resolveUserProxyRole } from "../catalog-resolver.ts";
import { assessCatalog } from "../model-resolution.ts";

function fixture(t) {
    const userRoot = mkdtempSync(join(tmpdir(), "catalog-setup-"));
    t.after(() => rmSync(userRoot, { force: true, recursive: true }));
    const cwd = join(userRoot, "project");
    mkdirSync(cwd);
    const root = join(userRoot, "agents");
    const path = join(root, "settings.json");
    const models = [{ provider: "local", id: "reason", reasoning: true }, { provider: "local", id: "fast", reasoning: false }];
    const notifications = [];
    const picks = [];
    const ui = {
        notify(text) { notifications.push(text); },
        async select(title, options) {
            const pick = picks.shift();
            assert.ok(pick, title);
            const match = options.find(o => o.startsWith(pick));
            assert.ok(match, `${pick} missing in ${options}`);
            return match;
        },
        async confirm() { return true; },
    };
    const host = { mode: "tui", hasUI: true, cwd, ui, isProjectTrusted: () => true,
        foregroundModel: "local/reason", modelRegistry: { getAvailable: () => models } };
    const location = { userRoot, cwd, projectTrusted: true };
    const run = (deps = {}, command = "init custom") => executeAgentsCommand(command, host, { userRoot, ...deps });
    return { host, location, path, root, models, notifications, picks, run };
}

test("one confirmation previews tier choices and preserves effort before preferring the foreground model", async t => {
    const { host, path, run, models } = fixture(t);
    models.unshift({ provider: "another", id: "reason", reasoning: true });
    host.foregroundModel = "local/fast";
    host.ui.select = () => assert.fail("automatic setup should not open a picker");
    const setupTiers = () => ({ tiers: { efficient: {
        members: ["local/fast"], candidates: [{ model: "local/fast", crossProvider: true }],
    } } });
    const decisions = [false, true];
    host.ui.confirm = async (title, text) => {
        assert.match(title, /Apply recommended/);
        assert.match(text, /Architect  local\/reason@high/);
        assert.match(text, /Explorer  local\/fast@off/);
        assert.match(text, /Reviewer  local\/reason@medium/);
        assert.equal(existsSync(path), false);
        return decisions.shift();
    };
    assert.equal((await run({ setupTiers }, "init")).wrote, false);
    assert.equal(existsSync(path), false);
    const saved = await run({ setupTiers }, "init");
    assert.equal(saved.wrote, true, saved.message);
    assert.equal(decisions.length, 0);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).defaults["role.explorer"], { model: "local/fast", effort: "off" });
});

test("one non-blocking invitation per profile, never for headless or fully available catalogs", t => {
    const { host, location, path, notifications, models } = fixture(t);
    for (const mode of ["rpc", "json", "print"]) suggestCatalogSetup({ ...host, mode }, location, {});
    for (const id of ["gpt-6.3-astra", "gpt-6.1-sol", "gpt-6-luna", "gpt-6.1-terra"]) {
        models.push({ provider: "openai", id, reasoning: true });
    }
    suggestCatalogSetup(host, location, {});
    assert.equal(notifications.length, 0);
    models.pop();
    for (let i = 0; i < 16; i++) suggestCatalogSetup(host, location, {});
    assert.equal(notifications.length, 1);
    assert.match(notifications[0], /1 agent role.*agents init/);
    assert.equal(existsSync(path), false);
});

test("tier setup adjusts unsupported effort and configures worker and decision models", async t => {
    const { host, path, location, picks, run } = fixture(t);
    picks.push("Frontier", "local/reason", "Balanced", "local/reason", "Efficient", "local/fast", "Writing", "local/fast", "Save");
    let preview;
    host.ui.confirm = async (_, text) => { preview = text; return true; };
    const saved = await run();
    assert.equal(saved.wrote, true, saved.message);
    assert.match(preview, /Supervisor  local\/reason@high/);
    assert.match(preview, /Reviewer  local\/reason@medium/);
    assert.match(preview, /Writer  local\/fast@off/);
    const { defaults } = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(defaults["role.reviewer"], { model: "local/reason" });
    assert.deepEqual(defaults["role.explorer"], { model: "local/fast", effort: "off" });
    const catalog = loadCatalog(location);
    assert.equal(resolveSelection(catalog, { roleId: "role.supervisor" }).effective.model.value, "local/reason");
    const choices = assessCatalog(catalog, { registry: host.modelRegistry });
    const blocked = choices.filter(entry => !entry.launchable).map(entry => entry.id);
    assert.deepEqual(blocked, ["role.suggestion-reviewer", "role.user-proxy"]);
    assert.ok(choices.filter(entry => entry.launchable).every(entry => entry.availability === "preferred"));
    const proxy = resolveUserProxyRole(catalog);
    assert.equal(proxy.model.value, "local/reason");
    assert.equal(proxy.effort.value, "low");
    const suggestions = resolveSuggestionReviewerRole(catalog);
    assert.equal(suggestions.model.value, "local/fast");
    assert.equal(suggestions.effort.value, "off");
    assert.equal((await run()).wrote, false);
});

test("current model fills only unavailable bundled roles with no explicit preferences", async t => {
    const { host, models, root, path, picks, run } = fixture(t);
    models.push({ provider: "openai", id: "gpt-6-luna", reasoning: true });
    mkdirSync(join(root, "roles"), { recursive: true });
    const personal = join(root, "roles/role.writer.md");
    const text = readFileSync(new URL("../roles/role.writer.md", import.meta.url), "utf8");
    writeFileSync(personal, text);
    writeCatalogPreferences(root, "role.developer", { model: "other/custom" });
    writeCatalogPreferences(root, "role.supervisor", { bundled: true });
    mkdirSync(join(host.cwd, ".pi/agents"), { recursive: true });
    writeCatalogPreferences(join(host.cwd, ".pi/agents"), "role.researcher", { effort: "low" });
    picks.push("Use current", "Save");
    const result = await run({ sessionSettings: { snapshot: () => ({ "role.architect": { model: null } }) } });
    assert.equal(result.wrote, true, result.message);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).defaults, {
        "role.developer": { model: "other/custom" }, "role.supervisor": { bundled: true },
        "role.reviewer": { model: "local/reason" }, "role.product-manager": { model: "local/reason" },
        "role.ux-designer": { model: "local/reason" }, "role.user-proxy": { model: "local/reason" },
    });
    assert.equal(readFileSync(personal, "utf8"), text);
});

test("skip, cancelled confirmation, no models and out-of-scope models never write preferences", async t => {
    const { host, models, path, picks, run } = fixture(t);
    picks.push("Use current", "Save", "Skip");
    host.ui.confirm = async () => false;
    assert.equal((await run()).ok, true);
    assert.equal(picks.length, 0);
    host.scopedModels = [{ model: { provider: "absent", id: "other" } }];
    assert.match((await run()).message, /scope/);
    models.length = 0;
    assert.match((await run()).message, /login/);
    assert.equal(existsSync(path), false);
});

test("stale model choices and concurrent writes cannot partially initialize the catalog", async t => {
    const { host, models, path, root, picks, run } = fixture(t);
    picks.push("Use current", "Save", "Use current", "Save");
    host.ui.confirm = async () => { models.shift(); return true; };
    assert.match((await run()).message, /Available models changed/);
    assert.equal(existsSync(path), false);
    host.foregroundModel = "local/fast";
    host.ui.confirm = async () => { writeCatalogPreferences(root, "role.writer", { model: "local/other" }); return true; };
    assert.match((await run()).message, /Catalog changed/);
    assert.throws(() => initializeCatalogPreferences(root, { "role.developer": { model: "local/fast" }, "role.writer": { model: "local/fast" } }), /Preferences changed/);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).defaults, { "role.writer": { model: "local/other" } });
});
