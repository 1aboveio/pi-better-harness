import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  autoModeValues, readAutoMode, readAutoModeSettings, setAutoModeForScope, setAutoModePreferences,
  type AutoModeScope, type EffectiveAutoMode,
} from "../user-proxy/settings.ts";
import { chooseSettingsOption } from "./menu.ts";
import { resolveProxy } from "../user-proxy/model.ts";
import type { SettingsLink } from "./registry.ts";

const modeLabels = { off: "Ask me", auto: "Autopilot", inherit: "Inherit" };
const scopeLabels = { session: "Current session", workspace: "This workspace", all: "All sessions", default: "Default" };
const scopeChoices = ["session", "workspace", "all"] satisfies AutoModeScope[];
const preferencesLabel = "Decision preferences";

function effectiveLabel(settings: EffectiveAutoMode) {
  return `${modeLabels[settings.mode]} · ${scopeLabels[settings.scope]}`;
}

async function openAutoModeSettings(ctx: ExtensionCommandContext, defaultsChanged: () => void) {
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
    } catch { /* Keep Ask me available without a configured provider. */ }
    const selected = await chooseSettingsOption(ctx, `Decision defaults · ${effectiveLabel(settings.effective)} · ${role}`, [
      ...choices.map(({ label }) => ({ label, group: "Scope" })),
      { label: preferencesLabel, group: "User Proxy" },
    ]);
    if (selected === undefined) return;
    if (selected === preferencesLabel) {
      const text = await ctx.ui.editor(preferencesLabel, settings.effective.preferences);
      if (text !== undefined) {
        setAutoModePreferences(text);
        defaultsChanged();
      }
      continue;
    }
    const scope = choices.find(choice => choice.label === selected)?.scope;
    if (!scope) return;
    const modes = scope === "all" ? [...autoModeValues] : [...autoModeValues, "inherit"] as const;
    const mode = await ctx.ui.select(`Decision default · ${scopeLabels[scope]}`, modes.map(mode => modeLabels[mode]));
    const value = modes.find(value => modeLabels[value] === mode);
    if (value) {
      setAutoModeForScope(ctx, scope, value);
      defaultsChanged();
    }
  }
}

export function autoModeSettingsLink(ctx: ExtensionCommandContext, defaultsChanged: () => void): SettingsLink {
  return {
    id: "auto-mode", label: "Autopilot", value: effectiveLabel(readAutoMode(ctx)),
    description: "Set who answers routine decisions by default. Required approvals still ask you.",
    open: ctx => openAutoModeSettings(ctx, defaultsChanged),
  };
}
