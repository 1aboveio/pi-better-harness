import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentCommandUi } from "./agent-commands.ts";
import { canInitializeRole, withAgentSessionSettings, type AgentSessionOverrides } from "./agent-session-settings.ts";
import { catalogModelChoices, type ScopedModelLike } from "./catalog-editor.ts";
import { APPROVED_ROLE_DEFAULTS, type ThinkingLevel } from "./catalog-schema.ts";
import { loadCatalog, type CatalogSnapshot, type LoadCatalogInput } from "./catalog-store.ts";
import { nearestSupportedEffort, supportedEfforts, type ModelRegistryView, type ResolvableModel } from "./model-resolution.ts";
import { normalizeTierPolicy, type TierPolicy } from "./tier-policy.ts";
import { THINKING_LEVELS } from "./thinking.ts";

const groups = ["Frontier", "Balanced", "Efficient", "Writing"] as const;
const setupCommand = "/harness-settings agents init";

function missingRoles(snapshot: CatalogSnapshot, available: ReadonlyMap<string, unknown>) {
    return APPROVED_ROLE_DEFAULTS.filter(role => canInitializeRole(snapshot, role.id) && !available.has(role.model));
}

function availableModels(registry: ModelRegistryView): Map<string, ResolvableModel> {
    return new Map(registry.getAvailable().filter(model => typeof model.reasoning === "boolean")
        .map(model => [`${model.provider}/${model.id}`, model]));
}

/** The startup hint never takes input focus or starts a catalog subscription. */
export function suggestCatalogSetup(ctx: ExtensionContext, location: LoadCatalogInput, settings: AgentSessionOverrides) {
    if (ctx.mode !== "tui" || !ctx.hasUI || !ctx.modelRegistry?.getAvailable) return;
    const marker = join(location.userRoot, ".agent-catalog-setup-v1");
    if (existsSync(marker)) return;
    try {
        const available = availableModels(ctx.modelRegistry);
        if (APPROVED_ROLE_DEFAULTS.every(role => available.has(role.model))) return;
        const snapshot = withAgentSessionSettings(loadCatalog(location), settings);
        const missing = missingRoles(snapshot, available);
        if (!missing.length) return;
        // Concurrent Pi windows share one invitation per personal agent directory.
        writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
        ctx.ui.notify(available.size
            ? `${missing.length} agent role${missing.length === 1 ? " needs" : "s need"} a model. Run ${setupCommand}.`
            : `No models available. Connect a provider with /login, then run ${setupCommand}.`, "info");
    } catch {
        // A read-only profile, an unavailable registry or a concurrent invitation must not block startup.
    }
}

export async function chooseCatalogDefaults(input: {
    snapshot: CatalogSnapshot;
    registry: ModelRegistryView;
    scoped?: readonly ScopedModelLike[];
    foreground?: string;
    custom?: boolean;
    policy?: TierPolicy;
    ui: Pick<AgentCommandUi, "select" | "confirm">;
}): Promise<{ message: string; defaults?: AgentSessionOverrides }> {
    const { snapshot, registry, scoped, foreground, ui } = input;
    const blocking = snapshot.diagnostics.find(d => d.blocking && d.code === "catalog-preferences");
    if (blocking) throw new Error(blocking.message);
    const available = availableModels(registry);
    const missing = missingRoles(snapshot, available);
    if (!missing.length) return { message: "No bundled models need setup. Custom choices are unchanged." };
    if (!available.size) return { message: `No models available. Connect a provider with /login, then run ${setupCommand}.` };
    const choices = catalogModelChoices({ scoped, available: [...available.keys()] }).values
        .filter(id => available.has(id) && /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(id)
            && supportedEfforts(available.get(id)!).length);
    if (!choices.length) return { message: "No available models match the session scope and catalog format." };
    const tiers = groups.map(name => ({
        name, roles: missing.filter(role => (role.tier ?? "writing") === name.toLowerCase()),
    })).filter(group => group.roles.length);
    const picked = new Map<string, string>();
    if (!input.custom) {
        const policy = normalizeTierPolicy(input.policy);
        for (const { name, roles } of tiers) {
            const spec = policy.tiers[name.toLowerCase()];
            const candidate = spec?.candidates.find(c => spec.members.includes(c.model) && choices.includes(c.model)
                && (c.crossProvider || roles.every(role => role.model.startsWith(c.provider + "/"))));
            // Respect configured candidates first. Otherwise minimize effort changes
            // across the group, then prefer the active model and its provider.
            function score(id: string) {
                const model = available.get(id)!;
                const levels = supportedEfforts(model);
                const distance = roles.reduce((sum, role) => {
                    const nearest = nearestSupportedEffort(role.effort, levels)!.level;
                    return sum + Math.abs(THINKING_LEVELS.indexOf(nearest) - THINKING_LEVELS.indexOf(role.effort));
                }, 0);
                const preference = id === foreground ? 0 : foreground?.startsWith(model.provider + "/") ? 1 : 2;
                return distance * 3 + preference;
            }
            let best = choices[0]!;
            let bestScore = score(best);
            for (const id of choices.slice(1)) {
                const value = score(id);
                if (value < bestScore) { best = id; bestScore = value; }
            }
            picked.set(name, candidate?.model ?? best);
        }
    }
    const useCurrent = foreground && choices.includes(foreground) ? `Use current model for all · ${foreground}` : undefined;
    const save = "Save personal defaults";
    while (true) {
        const rows = tiers.map(({ name, roles }) =>
            `${name.padEnd(10)} ${picked.get(name) ?? "Select…"}  ·  ${roles.map(r => r.name).join(", ")}`);
        const ready = picked.size === tiers.length;
        const options = [...(ready ? [save] : []), ...rows, ...(!ready && useCurrent ? [useCurrent] : []), "Skip"];
        const choice = input.custom ? await ui.select("Set up missing agent models", options) : save;
        if (!choice || choice === "Skip") return { message: "Model setup skipped. No preferences changed." };
        if (choice === useCurrent) {
            for (const tier of tiers) picked.set(tier.name, foreground!);
            continue;
        }
        if (choice !== save || !ready) {
            const tier = tiers[rows.indexOf(choice)];
            if (!tier) continue;
            const model = await ui.select(`Choose a model for ${tier.name}`, choices);
            if (model && choices.includes(model)) picked.set(tier.name, model);
            continue;
        }
        const defaults: Record<string, { model: string; effort?: ThinkingLevel }> = {};
        const preview: string[] = [];
        for (const { name, roles } of tiers) {
            const model = picked.get(name)!;
            const supported = supportedEfforts(available.get(model)!);
            for (const role of roles) {
                const effort = nearestSupportedEffort(role.effort, supported)?.level;
                if (!effort) throw new Error(`No supported effort for ${model}. Choose a different model.`);
                // Keep inheriting the bundled effort when the replacement supports it.
                defaults[role.id] = effort === role.effort ? { model } : { model, effort };
                preview.push(`${role.name}  ${model}@${effort}`);
            }
        }
        const title = input.custom ? "Save these personal agent defaults?" : "Apply recommended agent models?";
        if (!await ui.confirm(title, preview.join("\n"))) {
            if (!input.custom) return { message: "Model setup cancelled. No preferences changed." };
            continue;
        }
        const latest = availableModels(registry);
        for (const role of missing) {
            const pick = defaults[role.id]!;
            const model = latest.get(pick.model);
            if (latest.has(role.model) || !model || !supportedEfforts(model).includes(pick.effort ?? role.effort)) {
                throw new Error("Available models changed. Reopen model setup.");
            }
        }
        return { message: `Saved personal defaults for ${missing.length} agent role(s).`, defaults };
    }
}
