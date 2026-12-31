// Generated fixed launch domain from packages/pi-better-subagents/foreground-model-view.ts. Do not edit directly.
import { normalizeSessionSelector, mergeJobOptions } from "./batch.mjs";
import { hasCatalogSelector } from "./catalog-runtime.domain.mjs";
import { THINKING_LEVELS } from "./thinking.domain.mjs";
export const CATALOG_MODEL_GRANT_VERSION = 2;
export const LAUNCH_GRANT_MAX_BYTES = 1024 * 1024;
const launchModels = Symbol("foreground catalog launch models");
export async function withForegroundModels(ctx, view, launch) {
    if (!view)
        return launch(ctx);
    const scope = { models: modelViewForLaunch(view) };
    const context = { ...ctx, [launchModels]: scope };
    try {
        return await launch(context);
    }
    finally {
        scope.models = undefined;
    }
}
export function foregroundModels(ctx) {
    return ctx[launchModels]?.models;
}
function modelViewForLaunch(view) {
    const byName = new Map(view.available.map(model => [`${model.provider}/${model.id}`, model]));
    return {
        foregroundModel: view.current ?? undefined,
        registry: { getAvailable: () => view.available },
        isVirtual: (model) => model !== undefined && byName.get(model)?.virtual === true,
    };
}
export function newCatalogLaunch(tool, params) {
    if (tool !== "subagent_spawn" && tool !== "subagent_spawn_batch")
        return false;
    const request = params;
    const fresh = (job) => normalizeSessionSelector(job.session_id) === undefined
        && normalizeSessionSelector(job.session_name) === undefined && hasCatalogSelector(job);
    if (tool === "subagent_spawn")
        return !!request && fresh(request);
    return Array.isArray(request?.jobs) && request.jobs.some(job => job && fresh(mergeJobOptions(request.shared, job)));
}
export function captureForegroundModels(ctx) {
    try {
        const selected = ctx.model;
        let current = null;
        if (selected != null) {
            const { provider, id } = selected;
            if (!modelProvider(provider) || !modelId(id))
                throw new Error("Invalid current model identity");
            current = `${provider}/${id}`;
        }
        const listed = ctx.modelRegistry.getAvailable();
        if (!Array.isArray(listed))
            throw new Error("Invalid available model list");
        const available = listed.map(model => {
            const thinkingLevelMap = snapshotThinkingLevelMap(model.thinkingLevelMap);
            return { provider: model.provider, id: model.id, reasoning: model.reasoning, virtual: model.api === "pi-virtual",
                ...(thinkingLevelMap !== undefined && { thinkingLevelMap }) };
        });
        return readForegroundModels({ current, available });
    }
    catch {
        throw new Error("Cannot read foreground model availability for this catalog launch. Refresh the foreground model registry and try again. No child was started.");
    }
}
function recordWithKeys(value, keys) {
    return !!value && typeof value === "object" && Object.prototype.toString.call(value) === "[object Object]"
        && Object.keys(value).every(key => keys.includes(key));
}
function modelId(value) {
    return typeof value === "string" && value.trim() !== "";
}
function modelProvider(value) {
    return modelId(value) && !value.includes("/");
}
export function parseQualifiedModel(value) {
    if (typeof value !== "string")
        return undefined;
    const separator = value.indexOf("/");
    if (separator <= 0)
        return undefined;
    const provider = value.slice(0, separator), id = value.slice(separator + 1);
    return modelProvider(provider) && modelId(id) ? { provider, id } : undefined;
}
function effortValue(value) {
    return value === null || typeof value === "string";
}
function snapshotThinkingLevelMap(value) {
    if (value === undefined)
        return undefined;
    if (!recordWithKeys(value, THINKING_LEVELS))
        throw new Error("Invalid thinking level map");
    const snapshot = {};
    for (const level of THINKING_LEVELS) {
        const mapped = value[level];
        if (mapped === undefined)
            continue;
        if (!effortValue(mapped))
            throw new Error("Invalid thinking level mapping");
        snapshot[level] = mapped;
    }
    return snapshot;
}
function modelRow(value) {
    return recordWithKeys(value, ["provider", "id", "reasoning", "virtual", "thinkingLevelMap"])
        && modelProvider(value.provider) && modelId(value.id)
        && typeof value.reasoning === "boolean" && typeof value.virtual === "boolean"
        && (value.thinkingLevelMap === undefined || (recordWithKeys(value.thinkingLevelMap, THINKING_LEVELS)
            && Object.values(value.thinkingLevelMap).every(effortValue)));
}
function modelRows(value) {
    if (!Array.isArray(value))
        return false;
    for (const row of value)
        if (!modelRow(row))
            return false;
    return true;
}
export function readForegroundModels(value) {
    if (value === undefined)
        throw new Error("Missing foreground model view for this catalog launch. Update or restart the foreground Pi and runtime together. No child was started.");
    if (!recordWithKeys(value, ["current", "available"])
        || (value.current !== null && (typeof value.current !== "string" || !parseQualifiedModel(value.current)))
        || !modelRows(value.available)) {
        throw new Error("Invalid foreground model view for this catalog launch. Update or restart the foreground Pi and runtime together. No child was started.");
    }
    return { current: value.current, available: value.available };
}
