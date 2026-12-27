import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerNativeCompaction, { nativeCompactionSetting } from "../native-compaction/index.ts";
import { autoModeSettingsLink } from "./auto-mode.ts";
import { publishAutoMode } from "../user-proxy/settings.ts";
import { availableActions, harnessMenu } from "./commands.ts";
import { chooseHarnessSetting } from "./page.ts";
import { createSettingsRegistry } from "./registry.ts";
import { runtimeModeControls } from "./runtime-modes.ts";
import { changeCallbackSetting, getCallbackSettings, saveCallbackDefault } from "pi-better-background-tasks/src/shared-callback-batcher.ts";

export default function harnessSettingsExtension(pi: ExtensionAPI): void {
  registerNativeCompaction(pi);
  const registry = createSettingsRegistry(pi);
  pi.on("session_start", () => registry.refresh());
  pi.on("session_shutdown", () => registry.dispose());

  harnessMenu(pi).open = async (ctx, actions, selected) => {
    const defaultsChanged = () => {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (!sessionId) return;
      publishAutoMode(pi, ctx);
      pi.events.emit("harness-user-proxy:defaults-changed", { sessionId });
    };
    const reported = new Set<string>();
    const readSettings = (): ReturnType<typeof getCallbackSettings> => {
      try { return getCallbackSettings(ctx); }
      catch (error) {
        const message = `Callback default unavailable. Using When idle. ${error instanceof Error ? error.message : String(error)}`;
        if (!reported.has(message)) { ctx.ui.notify(message, "error"); reported.add(message); }
        return { mode: "hold", source: "default" };
      }
    };
    try {
      registry.refresh();
      while (true) {
        const links = [...registry.list(), autoModeSettingsLink(ctx, defaultsChanged)];
        const controls = registry.controls();
        const available = availableActions(actions, links, controls);
        try {
          selected = await chooseHarnessSetting(ctx, links, selected, {
            get: readSettings,
            change: mode => changeCallbackSetting(pi, ctx, mode),
            save: () => saveCallbackDefault(readSettings().mode),
          }, [...controls, nativeCompactionSetting, ...runtimeModeControls()], available);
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
        const link = links.find(item => `link:${item.id}` === selected);
        if (!link) continue;
        try { await link.open(ctx); }
        catch (error) { ctx.ui.notify(`Settings unavailable: ${error instanceof Error ? error.message : String(error)}`, "error"); }
      }
    } finally {
      defaultsChanged();
    }
  };
}
