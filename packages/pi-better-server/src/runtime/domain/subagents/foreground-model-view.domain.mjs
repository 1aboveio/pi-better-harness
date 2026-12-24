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
        const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null;
        const available = ctx.modelRegistry.getAvailable().filter(model => typeof model.reasoning === "boolean").map(model => {
            const thinkingLevelMap = {};
            for (const level of THINKING_LEVELS) {
                const value = model.thinkingLevelMap?.[level];
                if (value === null || typeof value === "string")
                    thinkingLevelMap[level] = value;
            }
            return { provider: model.provider, id: model.id, reasoning: model.reasoning, virtual: model.api === "pi-virtual",
                ...(model.thinkingLevelMap && { thinkingLevelMap }) };
        });
        return readForegroundModels({ current, available });
    }
    catch {
        throw new Error("Cannot read foreground model availability for this catalog launch. Refresh the foreground model registry and try again. No child was started.");
    }
}
function recordWithKeys(value, keys) {
    return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
}
function modelRow(value) {
    return recordWithKeys(value, ["provider", "id", "reasoning", "virtual", "thinkingLevelMap"])
        && typeof value.provider === "string" && value.provider.trim() !== "" && !value.provider.includes("/")
        && typeof value.id === "string" && value.id.trim() !== ""
        && typeof value.reasoning === "boolean" && typeof value.virtual === "boolean"
        && (value.thinkingLevelMap === undefined || (recordWithKeys(value.thinkingLevelMap, THINKING_LEVELS)
            && Object.values(value.thinkingLevelMap).every(level => level === null || typeof level === "string")));
}
export function readForegroundModels(value) {
    if (value === undefined)
        throw new Error("Missing foreground model view for this catalog launch. Update or restart the foreground Pi and runtime together. No child was started.");
    if (!recordWithKeys(value, ["current", "available"])
        || !(value.current === null || (typeof value.current === "string" && /^[^/]+\/.+$/s.test(value.current)))
        || !Array.isArray(value.available) || !value.available.every(modelRow)) {
        throw new Error("Invalid foreground model view for this catalog launch. Update or restart the foreground Pi and runtime together. No child was started.");
    }
    return { current: value.current, available: value.available };
}
