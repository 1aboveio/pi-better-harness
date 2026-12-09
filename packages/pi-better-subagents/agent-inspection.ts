/**
 * Human and agent-facing inspection.
 *
 * Catalog validity, inheritance, and execution restrictions come from the
 * catalog resolver. Model availability, actual model, actual effort, and the
 * final launch decision are injected by the resolution unit. A valid
 * definition is not reported as launchable unless that enrichment says so,
 * and a catalog block stays not launchable even if enrichment disagrees.
 */
import { inspectCatalog, listCatalog, type CatalogInspection } from "./catalog-resolver.ts";
import { formatDiagnostic, shortRoleName, type Diagnostic } from "./catalog-schema.ts";
import type { CatalogSnapshot } from "./catalog-store.ts";
import { loadConfig, normalizeTools, SAFE_DEFAULT_TOOLS, type SubagentConfig } from "./config.ts";
import { resolveExtensions } from "./extensions.ts";
import { configuredSkillExposure } from "./skills.ts";
import type { PermissionProfile } from "./permission-policy.ts";

export const LEGACY_CAPABILITY_CONTROLS = [
    "tool selection",
    "extension loading",
    "sandbox and workspace",
    "nested delegation",
] as const;

export const CAPABILITY_NOTE = "Tool selection, extension loading, sandbox and workspace, and nested delegation stay on the existing spawn path. Skill exposure is the one launch value a definition carries (`defaults.skills` / `overrides.skills`) because the launcher reproduces it exactly; like those controls it grants no extra tools or permissions, it only narrows which skills the child can see. A role name or instruction that says read-only is not enforcement.";

/** Existing spawn defaults a catalog launch uses when the caller does not override them. Not grants. */
export interface EffectiveLaunchCapabilities {
    toolAllowlist: string | "unknown";
    extensions: {
        mode: "isolated" | "clean" | "inherit" | "unknown";
        specs: readonly string[];
        unmapped: readonly string[];
        /** "unknown" when no actual model was resolved, so provider packages are not guessed. */
        providerExtensions: "resolved" | "unknown";
    };
    sandbox: {
        /** Current default spawn policy; sandbox:true can also request confinement. */
        enabled: boolean;
        /** Unknown for an enabled profile until launch verifies confinement. */
        applied: boolean | "unknown";
        writes: "working-directory" | "unconfined" | "unknown";
        /** Published human profile, including retained details while disabled. Not catalog grants. */
        permissions?: PermissionProfile;
    };
    workspace: {
        cwd: string | "unknown";
        gitClone: false;
        sandboxRoot: string | null | "unknown";
    };
    nesting: { allowNested: false };
}

export interface LaunchEnrichment {
    availability: "available" | "unavailable" | "unknown";
    requestedModel: string | null;
    actualModel: string | null;
    requestedEffort: string | null;
    actualEffort: string | null;
    modelReason?: string;
    effortReason?: string;
    /** Final model/effort launch decision. Ignored when the catalog itself blocks launch. */
    launchable: boolean;
    capabilities?: {
        grantedByCatalog?: false;
        note?: string;
        /** Ignored unless every name is already an existing spawn control. */
        enforcedExistingControls?: readonly string[];
        effective?: EffectiveLaunchCapabilities;
    };
}

export type LaunchEnricher = (input: {
    inspection: CatalogInspection;
    snapshotDigest: string;
    snapshot?: CatalogSnapshot;
}) => LaunchEnrichment | undefined;

/** The active default a launch would use when the definition chooses nothing. */
export interface SkillDefaultsSnapshot {
    /** Explicit session discovery is `undefined`; none is `[]`. */
    value?: readonly string[] | null;
    source: "session" | "config" | "default";
    error?: string;
}

export type ReadSkillDefaults = () => SkillDefaultsSnapshot;

export interface OperationField {
    value: string | null;
    source: "agent-override" | "role-default" | "absent";
    explicit: boolean;
    inherited: boolean;
}

export interface DefinitionDefaults {
    model: string | null;
    effort: string | null;
    /** Compact `model@effort` form, as shown in the catalog list and launch notes. */
    label: string;
}

/** `model@effort`, `model`, or `effort <level>` when only an effort is set. Undefined when neither is set. */
export function formatModelEffort(model: string | null | undefined, effort: string | null | undefined): string | undefined {
    const m = typeof model === "string" && model.trim() !== "" ? model : undefined;
    const e = typeof effort === "string" && effort.trim() !== "" ? effort : undefined;
    if (m && e) return `${m}@${e}`;
    if (m) return m;
    if (e) return `effort ${e}`;
    return undefined;
}

export interface OperationCapabilities {
    grantedByCatalog: false;
    sameAsLegacySpawn: true;
    extraGrants: readonly [];
    controls: readonly string[];
    note: string;
    /** Actual default tool, extension, sandbox, workspace, and nesting values. Not role grants. */
    effective: EffectiveLaunchCapabilities;
}

export interface OperationView {
    id: string;
    found: boolean;
    definitionValid: boolean;
    catalogLaunchable: boolean;
    /** Null until model resolution is injected. Never implied by definitionValid. */
    launchable: boolean | null;
    launchabilityDecided: boolean;
    launchabilityReason: string;
    identity: {
        id: string;
        kind?: string;
        name?: string;
        description?: string;
        scope?: string;
        path?: string;
    };
    role?: { id?: string; found: boolean; path?: string };
    winningSource?: { scope: string; path: string; contentDigest: string; id: string };
    shadowed: { scope: string; path: string; contentDigest: string; reason: string }[];
    instructionMode?: string;
    preferenceSources?: Partial<Record<"model" | "effort", { scope: "user" | "project"; path: string; bundled?: boolean }>>;
    instructions?: string;
    fields?: { model: OperationField; effort: OperationField; tier: OperationField };
    toolAllowlist?: CatalogInspection["toolAllowlist"];
    /** Skill exposure the definition resolves to; absent is discovery. */
    skills?: {
        value: string[] | null;
        source: OperationField["source"];
        explicit: boolean;
        inherited: boolean;
        /** Global `defaultSkills`; null when the current config sets none. */
        global: string[] | null;
        /** What a launch with no `skills` option would use for this definition. */
        effective: {
            mode: "discovery" | "none" | "explicit" | "error";
            paths: string[];
            source: "agent-override" | "role-default" | "session" | "global" | "discovery";
            error?: string;
        };
    };
    /** The definition's own default model and effort (role default, or the agent's override or inherited value). Null when neither is set. */
    defaults: DefinitionDefaults | null;
    requestedModel: string | null;
    requestedEffort: string | null;
    actualModel: string | null;
    actualEffort: string | null;
    availability?: LaunchEnrichment["availability"];
    modelReason?: string;
    effortReason?: string;
    capabilities: OperationCapabilities;
    restrictions: {
        name: string;
        value: unknown;
        required: boolean;
        honored: boolean;
        enforced: false;
        reason?: string;
    }[];
    codexProvenanceModel: string | null;
    validation: { code: string; message: string; blocking: boolean; path?: string; field?: string }[];
    text: string;
}

export interface OperationList {
    revision: string;
    entries: OperationView[];
    diagnostics: Diagnostic[];
    text: string;
}

const STATIC_CAPABILITIES = {
    grantedByCatalog: false as const,
    sameAsLegacySpawn: true as const,
    extraGrants: [] as const,
    controls: LEGACY_CAPABILITY_CONTROLS,
    note: CAPABILITY_NOTE,
};

/**
 * Values `spawnSubagentRun` uses when a catalog launch omits tools, sandbox,
 * workspace, and nesting. A missing model does not invent provider extensions.
 * Without a published profile, sandboxing defaults to off.
 */
export function describeDefaultLaunchCapabilities(input: {
    config: SubagentConfig;
    model?: string | null;
    cwd?: string;
    sandboxPermissions?: PermissionProfile;
}): EffectiveLaunchCapabilities {
    const rawTools = input.config.defaultTools ?? SAFE_DEFAULT_TOOLS;
    const toolAllowlist = typeof rawTools === "string" ? normalizeTools(rawTools) : "unknown";
    const model = typeof input.model === "string" && input.model.trim() !== "" ? input.model : undefined;
    let extensions: EffectiveLaunchCapabilities["extensions"];
    if (toolAllowlist === "unknown") {
        extensions = { mode: "unknown", specs: [], unmapped: [], providerExtensions: model ? "resolved" : "unknown" };
    } else {
        const resolution = resolveExtensions({
            tools: toolAllowlist,
            ...(model ? { model } : {}),
            clean: false,
            allowNested: false,
            config: input.config,
        });
        extensions = {
            mode: resolution.mode,
            specs: resolution.specs,
            unmapped: resolution.unmapped,
            providerExtensions: model ? "resolved" : "unknown",
        };
    }
    const cwd = typeof input.cwd === "string" && input.cwd.trim() !== "" ? input.cwd : "unknown";
    const permissions = input.sandboxPermissions;
    const enabled = permissions?.enabled ?? false;
    return {
        toolAllowlist,
        extensions,
        sandbox: {
            enabled,
            applied: enabled ? "unknown" : false,
            // Profiles can permit outside writes or disallow project writes.
            writes: enabled ? "unknown" : "unconfined",
            ...(permissions ? { permissions } : {}),
        },
        workspace: {
            cwd,
            gitClone: false,
            sandboxRoot: enabled ? cwd : null,
        },
        nesting: { allowNested: false },
    };
}

export function presentCatalog(
    snapshot: CatalogSnapshot,
    enrich?: LaunchEnricher,
    readSkillDefaults?: ReadSkillDefaults,
): OperationList {
    const entries = listCatalog(snapshot).map((entry) => presentCatalogEntry(snapshot, entry.id, enrich, readSkillDefaults));
    const lines = [
        `Catalog revision ${snapshot.digest}.`,
        "Definition validity is not launchability. Model availability is decided only by the injected resolver.",
        ...snapshot.diagnostics.map((diagnostic) => formatDiagnostic(diagnostic)),
        ...entries.flatMap((entry) => [
            renderCatalogListLine(entry),
            `  description: ${JSON.stringify(entry.identity.description ?? "")}`,
        ]),
    ];
    return { revision: snapshot.digest, entries, diagnostics: [...snapshot.diagnostics], text: lines.join("\n") };
}

export function presentCatalogEntry(
    snapshot: CatalogSnapshot,
    id: string,
    enrich?: LaunchEnricher,
    readSkillDefaults?: ReadSkillDefaults,
): OperationView {
    const inspection = inspectCatalog(snapshot, id);
    const entry = snapshot.roles.get(id) ?? snapshot.agents.get(id) ?? snapshot.blocked.find((item) => item.id === id);
    const definitionValid = Boolean(entry?.structurallyValid && entry.definition);
    const catalogLaunchable = inspection.launchable;
    const validation: OperationView["validation"] = inspection.validation.map((diagnostic) => ({
        code: String(diagnostic.code),
        message: diagnostic.message,
        blocking: diagnostic.blocking,
        path: diagnostic.path,
        field: diagnostic.field,
    }));
    let enrichment: LaunchEnrichment | undefined;
    let enrichmentFailed = false;
    if (enrich && inspection.found) {
        try {
            enrichment = enrich({ inspection, snapshotDigest: snapshot.digest, snapshot });
        } catch (error) {
            enrichmentFailed = true;
            validation.push({
                code: "launch-enrichment-failed",
                message: `Model enrichment failed (${error instanceof Error ? error.message : String(error)}). The definition was still listed. Launchability stays undecided rather than assumed.`,
                blocking: false,
            });
        }
    }
    if (enrichment?.capabilities?.grantedByCatalog) {
        validation.push({
            code: "capability-not-granted",
            message: "Enrichment tried to grant a catalog capability. The catalog does not grant tools, sandbox modes, or permissions, so that claim was ignored.",
            blocking: false,
        });
    }
    const unknownControls = (enrichment?.capabilities?.enforcedExistingControls ?? []).filter((control) => !LEGACY_CAPABILITY_CONTROLS.includes(control as typeof LEGACY_CAPABILITY_CONTROLS[number]));
    if (unknownControls.length > 0) {
        validation.push({
            code: "capability-not-granted",
            message: `Controls ${unknownControls.join(", ")} are not existing spawn controls and were not granted.`,
            blocking: false,
        });
    }
    const fields = inspection.fields
        ? {
            model: field(inspection.fields.model),
            effort: field(inspection.fields.effort),
            tier: field(inspection.fields.tier),
        }
        : undefined;
    let launchable: boolean | null;
    let launchabilityDecided: boolean;
    let launchabilityReason: string;
    if (!inspection.found || !catalogLaunchable) {
        launchable = false;
        launchabilityDecided = true;
        launchabilityReason = inspection.validation.find((diagnostic) => diagnostic.blocking)?.message
            ?? `Id ${id} is not a launchable catalog definition.`;
    } else if (!enrichment || enrichmentFailed) {
        launchable = null;
        launchabilityDecided = false;
        launchabilityReason = "The catalog definition has no blocking diagnostic, but that is not launchability. Inject model availability and effort support before launching. No actual model was selected here.";
    } else {
        launchable = enrichment.launchable;
        launchabilityDecided = true;
        launchabilityReason = enrichment.launchable
            ? enrichment.modelReason ?? "Injected model resolution marked this definition launchable."
            : enrichment.modelReason ?? enrichment.effortReason ?? "Injected model resolution blocked launch.";
    }
    const metadata = entry?.definition && "metadata" in entry.definition ? entry.definition.metadata : undefined;
    const codex = metadata && typeof metadata === "object" ? (metadata as { codex?: { model?: unknown } }).codex : undefined;
    const codexProvenanceModel = typeof codex?.model === "string" ? codex.model : null;
    const skillDefaults = readSkillDefaults?.() ?? configuredSkillDefaults();
    const globalSkills = skillDefaults.value === undefined || skillDefaults.value === null
        ? null : [...skillDefaults.value];
    const view: OperationView = {
        id,
        found: inspection.found,
        definitionValid,
        catalogLaunchable,
        launchable,
        launchabilityDecided,
        launchabilityReason,
        identity: {
            id,
            kind: inspection.kind,
            name: inspection.name,
            description: inspection.description,
            scope: inspection.winningSource?.scope,
            path: inspection.winningSource?.path,
        },
        role: inspection.roleId || inspection.kind === "agent"
            ? { id: inspection.roleId, found: inspection.roleFound, path: undefined }
            : inspection.kind === "role"
                ? { id, found: inspection.roleFound, path: inspection.winningSource?.path }
                : undefined,
        winningSource: inspection.winningSource,
        shadowed: inspection.shadowed.map((item) => ({ ...item })),
        instructionMode: inspection.instructionMode,
        preferenceSources: Object.fromEntries((["model", "effort"] as const).flatMap(key => {
            const owner = inspection.kind === "agent" && fields?.[key].inherited ? inspection.roleId : id;
            const source = owner ? snapshot.preferenceSources?.[owner]?.[key] : undefined;
            return source ? [[key, source]] : [];
        })),
        instructions: inspection.instructions,
        fields,
        toolAllowlist: inspection.toolAllowlist,
        skills: inspection.skills ? {
            value: inspection.skills.value ? [...inspection.skills.value] : null,
            source: inspection.skills.source,
            explicit: inspection.skills.explicit,
            inherited: inspection.skills.source === "role-default",
            global: globalSkills,
            effective: effectiveSkillExposure(inspection.skills, skillDefaults),
        } : undefined,
        defaults: definitionDefaults(fields),
        requestedModel: enrichment?.requestedModel ?? fields?.model.value ?? null,
        requestedEffort: enrichment?.requestedEffort ?? (fields?.effort.value ?? null),
        actualModel: enrichment?.actualModel ?? null,
        actualEffort: enrichment?.actualEffort ?? null,
        availability: enrichment?.availability,
        modelReason: enrichment?.modelReason,
        effortReason: enrichment?.effortReason,
        capabilities: {
            ...STATIC_CAPABILITIES,
            effective: enrichment?.capabilities?.effective ?? describeDefaultLaunchCapabilities({
                config: loadConfig(),
                model: enrichment?.actualModel ?? null,
            }),
        },
        restrictions: inspection.restrictions.map((restriction) => ({
            name: restriction.name,
            value: restriction.value,
            required: restriction.required,
            honored: restriction.honored,
            enforced: false,
            reason: restriction.reason,
        })),
        codexProvenanceModel,
        validation,
        text: "",
    };
    view.text = renderOperationView(view);
    return view;
}

function renderHeader(view: OperationView, shownId: string): string {
    return [
        view.identity.kind ?? "missing",
        shownId,
        view.identity.name ? JSON.stringify(view.identity.name) : "unnamed",
        `scope=${view.identity.scope ?? "none"}`,
        `definitionValid=${yesNo(view.definitionValid)}`,
        `catalogLaunchable=${yesNo(view.catalogLaunchable)}`,
        `launchable=${view.launchable === null ? "unknown" : yesNo(view.launchable)}`,
        ...(view.defaults ? [`default ${view.defaults.label}`] : []),
    ].join(" ");
}

/**
 * One `agents_catalog` list line. A role shows its short name (`role developer
 * "Developer" …`), which is what the `role` field accepts; a named agent keeps
 * its full id. Inspect output and structured details keep the full id.
 */
export function renderCatalogListLine(view: OperationView): string {
    return renderHeader(view, view.identity.kind === "role" ? shortRoleName(view.id) : view.id);
}

export function renderOperationView(view: OperationView): string {
    const header = renderHeader(view, view.id);
    const lines = [
        header,
        `identity: id=${view.id} kind=${view.identity.kind ?? "unknown"} name=${JSON.stringify(view.identity.name ?? "")} description=${JSON.stringify(view.identity.description ?? "")}`,
        view.winningSource
            ? `winning source: ${view.winningSource.scope} ${view.winningSource.path} digest=${view.winningSource.contentDigest}`
            : "winning source: none",
        ...view.shadowed.map((item) => `shadowed: ${item.scope} ${item.path} ${item.reason}`),
        view.role ? `role: ${view.role.id ?? "none"} found=${yesNo(view.role.found)}` : "role: none",
        view.instructionMode ? `instruction mode: ${view.instructionMode}` : "instruction mode: none",
        `instructions: ${JSON.stringify(view.instructions ?? "")}`,
    ];
    if (view.fields) {
        for (const key of ["model", "effort", "tier"] as const) {
            const fieldValue = view.fields[key];
            lines.push(`${key}: value=${JSON.stringify(fieldValue.value)} source=${fieldValue.source} explicit=${yesNo(fieldValue.explicit)} inherited=${yesNo(fieldValue.inherited)}`);
        }
    }
    lines.push(view.skills
        ? `skills: value=${JSON.stringify(view.skills.value)} mode=${skillMode(view.skills.value)} source=${view.skills.source} explicit=${yesNo(view.skills.explicit)} inherited=${yesNo(view.skills.inherited)}`
        : "skills: mode=discovery source=default");
    if (view.skills) {
        lines.push(`skills effective: mode=${view.skills.effective.mode} source=${view.skills.effective.source} paths=${JSON.stringify(view.skills.effective.paths)}${view.skills.effective.error ? ` error=${JSON.stringify(view.skills.effective.error)}` : ""}`);
        lines.push(`skills default: ${view.skills.global === null ? "not set" : JSON.stringify(view.skills.global)}`);
    }
    lines.push(`requested model: ${JSON.stringify(view.requestedModel)}`);
    lines.push(`actual model: ${JSON.stringify(view.actualModel)}`);
    lines.push(`requested effort: ${JSON.stringify(view.requestedEffort)}`);
    lines.push(`actual effort: ${JSON.stringify(view.actualEffort)}`);
    lines.push(`availability: ${view.availability ?? "not-resolved"}`);
    lines.push(view.launchabilityReason);
    if (view.launchable !== true) lines.push("Definition validity is not launchability.");
    if (view.codexProvenanceModel) {
        lines.push(`Codex model recorded as provenance only, not by itself an override: ${JSON.stringify(view.codexProvenanceModel)}`);
    }
    lines.push(`capabilities: ${view.capabilities.controls.join(", ")}`);
    lines.push(view.capabilities.note);
    lines.push("capabilities.grantedByCatalog=false");
    lines.push("capabilities.extraGrants=[]");
    lines.push(`tool allowlist: ${JSON.stringify(view.capabilities.effective.toolAllowlist)}`);
    if (view.toolAllowlist) lines.push(`scoped role tool allowlist: ${JSON.stringify(view.toolAllowlist)}`);
    lines.push(`extensions: ${JSON.stringify(view.capabilities.effective.extensions)}`);
    lines.push(`sandbox: ${JSON.stringify(view.capabilities.effective.sandbox)}`);
    lines.push(`workspace: ${JSON.stringify(view.capabilities.effective.workspace)}`);
    lines.push(`nesting: ${JSON.stringify(view.capabilities.effective.nesting)}`);
    lines.push("These values are the existing spawn defaults. The catalog did not grant them.");
    if (view.restrictions.length === 0) lines.push("execution restrictions: none");
    for (const restriction of view.restrictions) {
        lines.push(`execution restriction ${restriction.name}=${JSON.stringify(restriction.value)} required=${yesNo(restriction.required)} honored=${yesNo(restriction.honored)} enforced=false`);
        if (restriction.reason) lines.push(restriction.reason);
    }
    for (const diagnostic of view.validation) lines.push(`${diagnostic.code}: ${diagnostic.message}`);
    return lines.join("\n");
}

function definitionDefaults(fields: OperationView["fields"]): DefinitionDefaults | null {
    const model = fields?.model.value ?? null;
    const effort = fields?.effort.value ?? null;
    const label = formatModelEffort(model, effort);
    return label ? { model, effort, label } : null;
}

function field(value: { value: string | null; source: OperationField["source"]; explicit: boolean }): OperationField {
    return {
        value: value.value,
        source: value.source,
        explicit: value.explicit,
        inherited: value.source === "role-default",
    };
}

/** The child's observable skill modes: discovery, none, or exactly these paths. */
function skillMode(value: string[] | null): "discovery" | "none" | "explicit" {
    if (value === null) return "discovery";
    return value.length === 0 ? "none" : "explicit";
}

/** Saved global `defaultSkills`; a malformed or unreadable config stays visible as an error. */
function configuredSkillDefaults(): SkillDefaultsSnapshot {
    try {
        const exposure = configuredSkillExposure(loadConfig().defaultSkills);
        return {
            value: exposure.mode === "inherit" ? null : exposure.paths,
            source: exposure.source,
        };
    } catch (error) {
        return {
            source: "config",
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

/** Where the active default resolves: session choice, saved global config, or discovery. */
function defaultSkillSource(defaults: SkillDefaultsSnapshot): NonNullable<OperationView["skills"]>["effective"]["source"] {
    if (defaults.source === "session") return "session";
    if (defaults.source === "config" && (defaults.error || (defaults.value !== undefined && defaults.value !== null))) return "global";
    return "discovery";
}

/**
 * The exposure a launch with no `skills` option would resolve for this
 * definition. A definition's own list wins; otherwise an explicit null or an
 * absent key falls to the active default and then discovery. A session choice
 * that means discovery stays a session source, not a false discovery fallback.
 */
function effectiveSkillExposure(
    field: { value: readonly string[] | null; source: OperationField["source"] },
    defaults: SkillDefaultsSnapshot,
): NonNullable<OperationView["skills"]>["effective"] {
    if (field.value !== null) {
        const paths = [...field.value];
        return {
            mode: paths.length === 0 ? "none" : "explicit",
            paths,
            source: field.source === "agent-override" ? "agent-override" : "role-default",
        };
    }
    const source = defaultSkillSource(defaults);
    if (defaults.error) {
        return { mode: "error", paths: [], source, error: defaults.error };
    }
    if (defaults.value === undefined || defaults.value === null) {
        return { mode: "discovery", paths: [], source };
    }
    const paths = [...defaults.value];
    return { mode: paths.length === 0 ? "none" : "explicit", paths, source };
}

function yesNo(value: boolean): "yes" | "no" {
    return value ? "yes" : "no";
}
