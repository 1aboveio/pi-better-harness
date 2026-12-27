import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeAgentsCommand } from "../agent-commands.ts";
import { createAgentSessionSettings, withAgentSessionSettings } from "../agent-session-settings.ts";
import { writeCatalogPreferences } from "../catalog-preferences.ts";
import { resolveSuggestionReviewerRole, resolveUserProxyRole } from "../catalog-resolver.ts";
import { SUGGESTION_REVIEWER_ROLE_ID, USER_PROXY_ROLE_ID } from "../catalog-schema.ts";
import { loadCatalog } from "../catalog-store.ts";
import * as direct from "../catalog-runtime.ts";
import * as hosted from "../../pi-better-server/src/runtime/domain/subagents/catalog-runtime.domain.mjs";

function fixture(t) {
    const userRoot = mkdtempSync(join(tmpdir(), "catalog-decision-role-"));
    t.after(() => rmSync(userRoot, { recursive: true, force: true }));
    const cwd = join(userRoot, "project");
    mkdirSync(cwd);
    return { cwd, userRoot, projectTrusted: true };
}

test("the dedicated resolvers use distinct bundled defaults", t => {
    const snapshot = loadCatalog(fixture(t));
    const userProxy = resolveUserProxyRole(snapshot);
    const suggestionReviewer = resolveSuggestionReviewerRole(snapshot);
    assert.deepEqual([userProxy.id, userProxy.model.value, userProxy.effort.value, userProxy.tier.value],
        ["role.user-proxy", "openai/gpt-6.3-astra", "low", "frontier"]);
    assert.deepEqual([suggestionReviewer.id, suggestionReviewer.model.value, suggestionReviewer.effort.value, suggestionReviewer.tier.value],
        ["role.suggestion-reviewer", "openai/gpt-6-luna", "low", "efficient"]);
});

for (const roleId of [USER_PROXY_ROLE_ID, SUGGESTION_REVIEWER_ROLE_ID]) test(`worker admission refuses ${roleId} by role or named agent after a personal role override`, async t => {
    const location = fixture(t);
    const { userRoot } = location;
    const roles = join(userRoot, "agents", "roles");
    const agents = join(userRoot, "agents", "agents");
    mkdirSync(roles, { recursive: true });
    mkdirSync(agents);
    writeFileSync(join(roles, "decision.md"), `---
schema: pi-agent/v1
kind: role
id: ${roleId}
name: Personal Decision Role
defaults:
  model: test/available
  effort: off
---
Edited instructions.
`);
    writeFileSync(join(agents, "named.md"), `---
schema: pi-agent/v1
kind: agent
id: agent.named
name: Named Decision Agent
roleId: ${roleId}
---
Named agent instructions.
`);
    const host = {
        ...location, foregroundModel: "test/available",
        registry: { getAvailable: () => [{ provider: "test", id: "available", reasoning: false }] },
    };
    for (const runtime of [direct, hosted]) {
        const snapshot = runtime.loadLaunchSnapshot(host);
        for (const selector of [{ role: roleId.slice("role.".length) }, { role: roleId }, { agent: "agent.named" }]) {
            const prepared = await runtime.prepareCatalogJob(snapshot, {
                prompt: "Run an ordinary worker", tools: "read,bash,write", model: "test/available", ...selector,
            }, host);
            assert.equal(prepared.status, "blocked");
            assert.ok(prepared.message.includes(`${roleId} is reserved for Autopilot decisions`), prepared.message);
        }
    }
});

test("Suggestion Reviewer stays editable in the catalog and honors saved and session overrides", async t => {
    const location = fixture(t);
    const id = SUGGESTION_REVIEWER_ROLE_ID;
    const sessionSettings = createAgentSessionSettings({ appendEntry() {} });
    const projectRoot = join(location.cwd, ".pi", "agents");
    let listView, modelPicker, editedModel;
    const listed = await executeAgentsCommand("list", {
        cwd: location.cwd, mode: "tui", hasUI: true, isProjectTrusted: () => true,
        ui: {
            notify() {},
            async custom(factory) {
                const page = factory({ requestRender() {} }, { fg: (_color, text) => text }, {}, () => {});
                for (const key of "Suggestion") page.handleInput(key);
                listView = page.render(120).join("\n");
                page.handleInput("\r");
                page.handleInput("\r");
                modelPicker = page.render(120).join("\n");
                page.handleInput("personal");
                page.handleInput("\r");
                editedModel = sessionSettings.snapshot()[id]?.model;
                page.handleInput("\x13");
            },
        },
    }, { userRoot: location.userRoot, sessionSettings, editableModels: () => ["test/personal"] });
    assert.match(listView, /Suggestion Reviewer/);
    assert.match(modelPicker, /Agents \/ model/);
    assert.equal(editedModel, "test/personal");
    assert.ok(listed.wrote, listed.message);
    assert.equal(listed.scope, "user");
    const personal = resolveSuggestionReviewerRole(loadCatalog(location));
    assert.equal(personal.model.value, "test/personal");
    assert.equal(personal.source.scope, "bundled");

    mkdirSync(projectRoot, { recursive: true });
    writeCatalogPreferences(projectRoot, id, { model: "test/project", effort: "high" });
    const project = loadCatalog(location);
    assert.equal(resolveSuggestionReviewerRole(project).model.value, "test/project");
    assert.equal(resolveSuggestionReviewerRole(loadCatalog({ ...location, projectTrusted: false })).model.value, "test/personal");
    sessionSettings.change(id, "model", "test/session");
    const session = resolveSuggestionReviewerRole(withAgentSessionSettings(project, sessionSettings.snapshot()));
    assert.equal(session.model.value, "test/session");
    assert.equal(session.effort.value, "high");
    assert.equal(session.instructions, personal.instructions);
    assert.equal(resolveUserProxyRole(project).model.value, "openai/gpt-6.3-astra");
});

test("the dedicated Suggestion Reviewer resolver uses trusted project instructions and respects blocking diagnostics", t => {
    const location = fixture(t);
    const roles = join(location.cwd, ".pi", "agents", "roles");
    mkdirSync(roles, { recursive: true });
    const path = join(roles, "reviewer.md");
    const definition = `---
schema: pi-agent/v1
kind: role
id: role.suggestion-reviewer
name: Project Suggestion Reviewer
defaults:
  model: test/project
---
Project review instructions.
`;
    writeFileSync(path, definition);
    const project = resolveSuggestionReviewerRole(loadCatalog(location));
    assert.equal(project.source.scope, "project");
    assert.equal(project.instructions.trim(), "Project review instructions.");
    writeFileSync(path, definition.replace("\n---\n", "\ntools: []\n---\n"));
    assert.equal(resolveSuggestionReviewerRole(loadCatalog(location)), undefined);
});
