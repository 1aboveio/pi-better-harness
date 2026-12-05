import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { openSupervisorScenarios, readSupervisorSettings, setSupervisorEnabled } from "./supervisor.ts";
import registerNativeCompaction, { nativeCompactionSetting } from "../native-compaction/index.ts";
import { availableActions, harnessMenu } from "./commands.ts";
import { chooseHarnessSetting } from "./page.ts";
import { createSettingsRegistry } from "./registry.ts";
import { runtimeModeControls } from "./runtime-modes.ts";
import { changeCallbackSetting, getCallbackSettings, saveCallbackDefault } from "pi-better-background-tasks/src/shared-callback-batcher.ts";

export default function harnessSettingsExtension(pi: ExtensionAPI): void {
  registerNativeCompaction(pi);
  const registry = createSettingsRegistry(pi);
  const supervisorMode = {
    id: "supervisor-mode", label: "Supervisor mode (Beta)", values: ["Off", "On"],
    description: "Run the selected scenarios for sessions sharing this agent directory. Turning the mode off keeps your selections.",
    get() {
      try { return readSupervisorSettings().enabled ? "On" : "Off"; }
      catch { return "Unavailable"; }
    },
    change(value: string) { setSupervisorEnabled(value === "On"); },
  };
  pi.on("session_start", () => registry.refresh());
  pi.on("session_shutdown", () => registry.dispose());

  harnessMenu(pi).open = async (ctx, actions) => {
    registry.refresh();
    let selected: string | undefined;
    const reported = new Set<string>();
    const readSettings = (): ReturnType<typeof getCallbackSettings> => {
      try { return getCallbackSettings(ctx); }
      catch (error) {
        const message = `Callback default unavailable. Using When idle. ${error instanceof Error ? error.message : String(error)}`;
        if (!reported.has(message)) { ctx.ui.notify(message, "error"); reported.add(message); }
        return { mode: "hold", source: "default" };
      }
    };
    while (true) {
      const links = registry.list();
      const controls = registry.controls();
      const available = availableActions(actions, links, controls);
      try {
        selected = await chooseHarnessSetting(ctx, links, selected, {
          get: readSettings,
          change: mode => changeCallbackSetting(pi, ctx, mode),
          save: () => saveCallbackDefault(readSettings().mode),
        }, [...controls, nativeCompactionSetting, supervisorMode, ...runtimeModeControls()], [
          ...available,
          { id: "supervisor:scenarios", label: "Supervisor scenarios", kind: "page",
            description: "Choose which scenarios run when Supervisor mode is on." },
        ]);
      } catch (error) {
        ctx.ui.notify(`Settings unavailable: ${error instanceof Error ? error.message : String(error)}`, "error");
        return;
      }
      if (!selected) return;
      const action = available.find(item => item.id === selected);
      if (action) {
        try { if (await action.run(ctx) && action.exitsMenu) return; }
        catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
        continue;
      }
      if (selected === "supervisor:scenarios") {
        try { await openSupervisorScenarios(ctx); }
        catch (error) { ctx.ui.notify(`Supervisor mode: ${error instanceof Error ? error.message : String(error)}`, "error"); }
        continue;
      }
      const link = links.find(item => `link:${item.id}` === selected);
      if (!link) continue;
      try { await link.open(ctx); }
      catch (error) { ctx.ui.notify(`Settings unavailable: ${error instanceof Error ? error.message : String(error)}`, "error"); }
    }
  };
}
