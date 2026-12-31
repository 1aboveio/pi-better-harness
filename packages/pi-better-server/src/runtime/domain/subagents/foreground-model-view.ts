import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeSessionSelector, mergeJobOptions } from "./batch.mjs";
import { hasCatalogSelector } from "./catalog-runtime.ts";
import type { ResolvableModel } from "./model-resolution.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "./thinking.ts";

export const CATALOG_MODEL_GRANT_VERSION = 2;
export const LAUNCH_GRANT_MAX_BYTES = 1024 * 1024;

interface AvailableModel extends ResolvableModel {
    virtual: boolean;
}

export interface ForegroundModelView {
    current: string | null;
    available: readonly AvailableModel[];
}

const launchModels = Symbol("foreground catalog launch models");
type ModelScope = { models?: ReturnType<typeof modelViewForLaunch> };
type LaunchContext = ExtensionContext & { [launchModels]?: ModelScope };

export async function withForegroundModels<T>(ctx: ExtensionContext, view: ForegroundModelView | undefined, launch: (ctx: ExtensionContext) => T | Promise<T>): Promise<T> {
    if (!view) return launch(ctx);
    const scope: ModelScope = { models: modelViewForLaunch(view) };
    const context: LaunchContext = { ...ctx, [launchModels]: scope };
    // Context copies can outlive admission in completion callbacks.
    try { return await launch(context); }
    finally { scope.models = undefined; }
}

export function foregroundModels(ctx: LaunchContext) {
    return ctx[launchModels]?.models;
}

function modelViewForLaunch(view: ForegroundModelView) {
    const byName = new Map(view.available.map(model => [`${model.provider}/${model.id}`, model]));
    return {
        foregroundModel: view.current ?? undefined,
        registry: { getAvailable: () => view.available },
        isVirtual: (model: string | undefined) => model !== undefined && byName.get(model)?.virtual === true,
    };
}

export function newCatalogLaunch(tool: string, params: unknown): boolean {
    if (tool !== "subagent_spawn" && tool !== "subagent_spawn_batch") return false;
    const request = params as (CatalogJob & { shared?: CatalogJob; jobs?: CatalogJob[] }) | undefined;
    const fresh = (job: CatalogJob) => normalizeSessionSelector(job.session_id) === undefined
        && normalizeSessionSelector(job.session_name) === undefined && hasCatalogSelector(job);
    if (tool === "subagent_spawn") return !!request && fresh(request);
    return Array.isArray(request?.jobs) && request.jobs.some(job => job && fresh(mergeJobOptions(request.shared, job)));
}

interface CatalogJob {
    role?: string | readonly string[];
    agent?: string;
    session_id?: string;
    session_name?: string;
}

export function captureForegroundModels(ctx: ExtensionContext): ForegroundModelView {
    try {
        const selected = ctx.model;
        let current: string | null = null;
        if (selected != null) {
            const { provider, id } = selected;
            if (!modelProvider(provider) || !modelId(id)) throw new Error("Invalid current model identity");
            current = `${provider}/${id}`;
        }
        const listed = ctx.modelRegistry.getAvailable();
        if (!Array.isArray(listed)) throw new Error("Invalid available model list");
        const available = listed.map(model => {
            const thinkingLevelMap = snapshotThinkingLevelMap(model.thinkingLevelMap);
            return { provider: model.provider, id: model.id, reasoning: model.reasoning, virtual: model.api === "pi-virtual",
                ...(thinkingLevelMap !== undefined && { thinkingLevelMap }) };
        });
        return readForegroundModels({ current, available });
    } catch {
        throw new Error("Cannot read foreground model availability for this catalog launch. Refresh the foreground model registry and try again. No child was started.");
    }
}

function recordWithKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
    return !!value && typeof value === "object" && Object.prototype.toString.call(value) === "[object Object]"
        && Object.keys(value).every(key => keys.includes(key));
}

function modelId(value: unknown): value is string {
    return typeof value === "string" && value.trim() !== "";
}

function modelProvider(value: unknown): value is string {
    return modelId(value) && !value.includes("/");
}

export function parseQualifiedModel(value: unknown) {
    if (typeof value !== "string") return undefined;
    const separator = value.indexOf("/");
    if (separator <= 0) return undefined;
    const provider = value.slice(0, separator), id = value.slice(separator + 1);
    return modelProvider(provider) && modelId(id) ? { provider, id } : undefined;
}

function effortValue(value: unknown): value is string | null {
    return value === null || typeof value === "string";
}

function snapshotThinkingLevelMap(value: unknown): AvailableModel["thinkingLevelMap"] {
    if (value === undefined) return undefined;
    if (!recordWithKeys(value, THINKING_LEVELS)) throw new Error("Invalid thinking level map");
    const snapshot: Partial<Record<ThinkingLevel, string | null>> = {};
    for (const level of THINKING_LEVELS) {
        const mapped = value[level];
        if (mapped === undefined) continue;
        if (!effortValue(mapped)) throw new Error("Invalid thinking level mapping");
        snapshot[level] = mapped;
    }
    return snapshot;
}

function modelRow(value: unknown): value is AvailableModel {
    return recordWithKeys(value, ["provider", "id", "reasoning", "virtual", "thinkingLevelMap"])
        && modelProvider(value.provider) && modelId(value.id)
        && typeof value.reasoning === "boolean" && typeof value.virtual === "boolean"
        && (value.thinkingLevelMap === undefined || (recordWithKeys(value.thinkingLevelMap, THINKING_LEVELS)
            && Object.values(value.thinkingLevelMap).every(effortValue)));
}

function modelRows(value: unknown): value is AvailableModel[] {
    if (!Array.isArray(value)) return false;
    for (const row of value) if (!modelRow(row)) return false;
    return true;
}

export function readForegroundModels(value: unknown): ForegroundModelView {
    if (value === undefined) throw new Error("Missing foreground model view for this catalog launch. Update or restart the foreground Pi and runtime together. No child was started.");
    if (!recordWithKeys(value, ["current", "available"])
        || (value.current !== null && (typeof value.current !== "string" || !parseQualifiedModel(value.current)))
        || !modelRows(value.available)) {
        throw new Error("Invalid foreground model view for this catalog launch. Update or restart the foreground Pi and runtime together. No child was started.");
    }
    return { current: value.current, available: value.available };
}
