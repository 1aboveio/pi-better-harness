// Generated from packages/pi-better-subagents/agent-session-settings.ts. Do not edit directly.
/** Branch-local catalog preferences. Null removes a definition's own value. */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { EFFORT_LEVELS } from "./catalog-schema.mjs";
import { contentDigest, projectCatalogPaths, userCatalogPaths } from "./catalog-store.mjs";
import { initializeCatalogPreferences, writeCatalogPreferences } from "./catalog-preferences.mjs";
export const AGENT_SESSION_SETTINGS_ENTRY = "pi-better-subagents-agent-settings";
function validId(id) {
    return typeof id === "string" && /^(role|agent)\.[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id);
}
function valid(id, key, value) {
    return validId(id) &&
        (key === "model" || key === "effort") && (value === null || typeof value === "string" &&
        (key === "model" ? /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value)
            : EFFORT_LEVELS.includes(value)));
}
export function readAgentSessionSettings(ctx, onlyId) {
    const overrides = {};
    const branch = ctx.sessionManager?.getBranch?.();
    if (Array.isArray(branch)) {
        for (const entry of branch) {
            if (!entry || entry.type !== "custom" || entry.customType !== AGENT_SESSION_SETTINGS_ENTRY)
                continue;
            const data = entry.data;
            if (data?.version !== 1 || (onlyId && data.id !== onlyId))
                continue;
            if (data.kind === "reset") {
                if (validId(data.id))
                    delete overrides[data.id];
            }
            else if (valid(data.id, data.key, data.value)) {
                overrides[data.id] = { ...overrides[data.id], [data.key]: data.value };
            }
        }
    }
    for (const override of Object.values(overrides))
        Object.freeze(override);
    return Object.freeze(overrides);
}
/** The host must restore from the current context before constructing catalog hosts. */
export function createAgentSessionSettings(pi) {
    let overrides = Object.freeze({});
    const apply = (id, key, value) => {
        overrides = Object.freeze({ ...overrides, [id]: Object.freeze({ ...overrides[id], [key]: value }) });
    };
    const reset = (id) => {
        const next = { ...overrides };
        delete next[id];
        overrides = Object.freeze(next);
    };
    return {
        snapshot: () => overrides,
        clear() { overrides = Object.freeze({}); },
        restore(ctx) { overrides = readAgentSessionSettings(ctx); },
        change(id, key, value) {
            if (!valid(id, key, value))
                throw new Error("Choose a catalog id and a valid model or effort. Nothing changed.");
            // Append first: a persistence failure must not become an ephemeral edit.
            pi.appendEntry(AGENT_SESSION_SETTINGS_ENTRY, { version: 1, id, key, value });
            apply(id, key, value);
        },
        reset(id) {
            if (!validId(id))
                throw new Error("Choose a valid catalog id. Nothing changed.");
            // Append first, just like changes: failed persistence leaves the session intact.
            pi.appendEntry(AGENT_SESSION_SETTINGS_ENTRY, { version: 1, kind: "reset", id });
            reset(id);
        },
    };
}
/** Copy only preferences; never repair or bypass a catalog validation failure. */
export function sessionPreferences(definition, settings = {}, saved = {}) {
    const own = { ...(definition.kind === "role" ? definition.defaults : definition.overrides) };
    const patch = { ...saved[definition.id], ...settings[definition.id] };
    for (const key of ["model", "effort"]) {
        if (!patch || !Object.hasOwn(patch, key))
            continue;
        if (patch[key] === null)
            delete own[key];
        else if (patch[key] !== undefined)
            Object.assign(own, { [key]: patch[key] });
    }
    return own;
}
/** A launch batch retains this immutable overlay, even if the UI changes later. */
export function withAgentSessionSettings(snapshot, settings) {
    if (!settings || Object.keys(settings).length === 0)
        return snapshot;
    const ordered = Object.fromEntries(Object.keys(settings).sort().map((id) => [id, Object.freeze({
            ...(Object.hasOwn(settings[id], "model") ? { model: settings[id].model } : {}),
            ...(Object.hasOwn(settings[id], "effort") ? { effort: settings[id].effort } : {}),
        })]));
    const digest = contentDigest(JSON.stringify([snapshot.digest, ordered]));
    return Object.freeze({ ...snapshot, digest, revision: digest, sessionSettings: Object.freeze(ordered) });
}
export function canInitializeRole(snapshot, id) {
    const role = snapshot.roles.get(id);
    return role?.scope === "bundled" && role.schemaLaunchable && role.definition?.kind === "role"
        && !snapshot.savedSettings?.[id] && !snapshot.sessionSettings?.[id];
}
export function initializeAgentDefaults(snapshot, defaults, userRoot) {
    if (!Object.keys(defaults).length || snapshot.diagnostics.some(d => d.code === "catalog-preferences" && d.blocking)) {
        throw new Error("Check catalog preferences before running model setup.");
    }
    for (const [id, patch] of Object.entries(defaults)) {
        if (!canInitializeRole(snapshot, id) || !patch.model || patch.effort === null) {
            throw new Error(`Cannot initialize ${id}. Reopen model setup.`);
        }
    }
    const root = userCatalogPaths(userRoot).root;
    mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
    const { path } = initializeCatalogPreferences(root, defaults);
    return { ok: true, scope: "user", path, diagnostics: [] };
}
/** Save selected preference edits without copying or rewriting Markdown definitions. */
export function saveAgentSessionDefaults(snapshot, id, settings, location) {
    const entry = snapshot.roles.get(id) ?? snapshot.agents.get(id);
    if (!entry?.definition || !entry.structurallyValid || entry.duplicate) {
        return { ok: false, diagnostics: [{ severity: "error", code: "agents-save", message: `Cannot save ${id}: repair the catalog definition first. Session edits are unchanged.`, blocking: true, structural: false }] };
    }
    const edits = settings[id] ?? {};
    const sources = snapshot.preferenceSources?.[id];
    const editsProjectField = ["model", "effort"].some(key => Object.hasOwn(edits, key) && sources?.[key]?.scope === "project");
    const scope = entry.scope === "project" || editsProjectField ? "project" : "user";
    if (scope === "project" && !location.projectTrusted) {
        return { ok: false, diagnostics: [{ severity: "error", code: "agents-save", message: "Project catalog preferences require a trusted project. Nothing changed.", blocking: true, structural: false }] };
    }
    const root = scope === "project" ? projectCatalogPaths(location.cwd, location.projectConfigDirName).root : userCatalogPaths(location.userRoot).root;
    try {
        mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
        const saved = writeCatalogPreferences(root, id, current => ({ ...current, ...settings[id] }));
        return { ok: true, path: saved.path, scope, diagnostics: [] };
    }
    catch (error) {
        return { ok: false, diagnostics: [{ severity: "error", code: "agents-save", message: error instanceof Error ? error.message : String(error), blocking: true, structural: false }] };
    }
}
