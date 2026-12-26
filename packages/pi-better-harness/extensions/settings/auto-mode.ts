import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  autoModeValues, readAutoMode, readAutoModeSettings, setAutoModeForScope, setAutoModePreferences,
  type AutoModeScope, type EffectiveAutoMode,
} from "../user-proxy/settings.ts";
import { chooseSettingsOption } from "./menu.ts";
import { resolveProxy } from "../user-proxy/model.ts";
import type { SettingsLink } from "./registry.ts";

const modeLabels = { off: "Off", shadow: "Shadow", auto: "Auto", inherit: "Inherit" };
const scopeLabels = { session: "Current session", workspace: "This workspace", all: "All sessions", default: "Default" };
const scopeChoices = ["session", "workspace", "all"] satisfies AutoModeScope[];
const preferencesLabel = "Decision preferences";

function effectiveLabel(settings: EffectiveAutoMode) {
  return `${modeLabels[settings.mode]} · ${scopeLabels[settings.scope]}`;
}

async function openAutoModeSettings(ctx: ExtensionCommandContext) {
  while (true) {
    const settings = readAutoModeSettings(ctx);
    const choices = scopeChoices.map(scope => ({
      scope,
      label: `${scopeLabels[scope]} (${modeLabels[settings[scope]]})`,
    }));
    let role = "User Proxy unavailable";
    try {
      const { model, thinking } = resolveProxy(ctx);
      role = `${model} (${thinking})`;
    } catch { /* Keep Off and manual fallback available without a configured provider. */ }
    const selected = await chooseSettingsOption(ctx, `Autopilot · ${effectiveLabel(settings.effective)} · ${role}`, [
      ...choices.map(({ label }) => ({ label, group: "Delegation scope" })),
      { label: preferencesLabel, group: "User Proxy" },
    ]);
    if (selected === undefined) return;
    if (selected === preferencesLabel) {
      const text = await ctx.ui.editor(preferencesLabel, settings.effective.preferences);
      if (text !== undefined) setAutoModePreferences(text);
      continue;
    }
    const scope = choices.find(choice => choice.label === selected)?.scope;
    if (!scope) return;
    const modes = scope === "all" ? [...autoModeValues] : [...autoModeValues, "inherit"] as const;
    const mode = await ctx.ui.select(`Autopilot · ${scopeLabels[scope]}`, modes.map(mode => modeLabels[mode]));
    const value = modes.find(value => modeLabels[value] === mode);
    if (value) setAutoModeForScope(ctx, scope, value);
  }
}

export function autoModeSettingsLink(ctx: ExtensionCommandContext): SettingsLink {
  return {
    id: "auto-mode", label: "Autopilot", value: effectiveLabel(readAutoMode(ctx)),
    description: "Let AI handle routine decisions within your existing permissions.",
    open: openAutoModeSettings,
  };
}
