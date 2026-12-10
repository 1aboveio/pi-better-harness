// Generated fixed launch domain from packages/pi-better-subagents/catalog-skill-edits.ts. Do not edit directly.
import { applySkillExposure, definitionSkillPreference, } from "./catalog-schema.domain.mjs";
import { loadCatalog, saveDefinition } from "./catalog-store.domain.mjs";
function sameSkillValue(left, right) {
    if (left === undefined || right === undefined)
        return left === right;
    if (left === null || right === null)
        return left === right;
    return left.length === right.length && left.every((value, index) => value === right[index]);
}
function actionLabel(edit) {
    if (edit.mode === "inherit")
        return "inherit";
    if (edit.mode === "none")
        return "none (--no-skills)";
    return `${edit.paths.length} selected`;
}
function alreadyMessage(definition, edit) {
    if (edit.mode === "inherit") {
        return definition.kind === "role"
            ? `Skills already inherit for ${definition.id}; nothing was written.`
            : `Skills already inherit the base role for ${definition.id}; nothing was written.`;
    }
    return `Skills already ${actionLabel(edit)} for ${definition.id}; nothing was written.`;
}
export function saveSkillExposure(input, edit) {
    try {
        const snapshot = loadCatalog(input);
        const entry = snapshot.roles.get(input.entry.id) ?? snapshot.agents.get(input.entry.id);
        if (!entry?.definition || !entry.structurallyValid || entry.duplicate) {
            throw new Error(`Cannot save skills for ${input.entry.id}: repair the catalog definition first. Nothing changed.`);
        }
        const source = input.entry.winningSource;
        if (!source)
            throw new Error(`Cannot save skills for ${input.entry.id}: the definition source is unavailable. Reopen its settings.`);
        if (source.path !== entry.path || source.contentDigest !== entry.contentDigest) {
            throw new Error(`${input.entry.id} changed since this screen opened. Reopen its settings. Nothing changed.`);
        }
        const before = definitionSkillPreference(entry.definition);
        const next = applySkillExposure(entry.definition, edit);
        const after = definitionSkillPreference(next);
        if (sameSkillValue(before, after))
            return { ok: true, message: alreadyMessage(entry.definition, edit) };
        const scope = entry.scope === "project" ? "project" : "user";
        const copiedFromBundled = entry.scope === "bundled";
        const saved = saveDefinition({
            ...input,
            definition: next,
            scope,
            replace: true,
        });
        if (!saved.ok || !saved.path) {
            throw new Error(saved.diagnostics.map((item) => item.message).join(" ") || `The ${scope} definition was not written.`);
        }
        const reloaded = loadCatalog(input);
        const persisted = reloaded.roles.get(entry.id) ?? reloaded.agents.get(entry.id);
        const reloadedValue = persisted?.definition ? definitionSkillPreference(persisted.definition) : undefined;
        if (!persisted || !persisted.structurallyValid || !sameSkillValue(reloadedValue, after)) {
            throw new Error(`Saved ${saved.path}, but the reloaded catalog did not report that skill value. Reopen its settings before relying on it.`);
        }
        const prefix = copiedFromBundled ? "Personal definition saved" : "Skills saved";
        return {
            ok: true,
            path: saved.path,
            scope: saved.scope,
            message: `${prefix} (${saved.scope}): ${entry.id} · ${actionLabel(edit)}`,
        };
    }
    catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
}
