import { readRuntimeModes, writeRuntimeMode } from "../shared-runtime-mode-settings.ts";
import { EXECUTION_MODES, EXECUTION_OVERRIDES } from "../shared-runtime-mode.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { observedProfile } from "../shared-runtime-profile.ts";
import type { SettingsControl } from "./registry.ts";

const label = (mode: string) => mode[0]!.toUpperCase() + mode.slice(1);

export function runtimeModeControls(): SettingsControl[] {
  let modes = readRuntimeModes();
  const source = { component: "component override", global: "global setting", default: "built-in default" };
  return (["runtime", "subagents", "backgroundTasks"] as const).map(target => ({
    id: { runtime: "runtime-mode", subagents: "subagents-runtime-mode", backgroundTasks: "background-runtime-mode" }[target],
    label: { runtime: "Default execution mode", subagents: "Subagents override", backgroundTasks: "Background Tasks override" }[target],
    values: (target === "runtime" ? EXECUTION_MODES : EXECUTION_OVERRIDES).map(label),
    get description() {
      const profile = observedProfile(getAgentDir());
      if (target === "runtime") return `Default for the next Pi process. Component overrides take precedence.${profile && profile.modes.global !== modes.global ? " Restart required." : ""}`;
      const mode = modes[target];
      const current = profile?.status(target);
      const restart = current && (current.restartRequired || current.requestedMode !== mode.requestedMode || current.effectiveMode !== mode.effectiveMode || current.source !== mode.source);
      return `Saved: ${label(mode.effectiveMode)} (${source[mode.source]}).${current ? ` Process: ${current.backend ?? profile!.snapshot().managed.status}.` : ""}${restart ? " Restart required." : " Applies on startup."}`;
    },
    get: () => label(target === "runtime" ? modes.global : modes[target].requestedMode),
    change(value: string) {
      writeRuntimeMode(target, value.toLowerCase());
      modes = readRuntimeModes();
    },
  }));
}
