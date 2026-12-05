import { readRuntimeModes, writeRuntimeMode } from "../shared-runtime-mode-settings.ts";
import { EXECUTION_MODES, EXECUTION_OVERRIDES } from "../shared-runtime-mode.ts";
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
      if (target === "runtime") return "Default for new Subagents and Background Tasks work. Component overrides take precedence.";
      const mode = modes[target];
      return `Effective mode: ${label(mode.effectiveMode)} (${source[mode.source]}). Applies to new tasks.`;
    },
    get: () => label(target === "runtime" ? modes.global : modes[target].requestedMode),
    change(value: string) {
      writeRuntimeMode(target, value.toLowerCase());
      modes = readRuntimeModes();
    },
  }));
}
