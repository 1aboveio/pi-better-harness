import { copyToClipboard, getAgentDir, getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Loader, Text } from "@earendil-works/pi-tui";
import { join } from "node:path";
import { runDoctor } from "../../lib/runtime-doctor.mjs";
import { RUNTIME_MODE_STATUS_REQUEST, type RuntimeModeStatus, type RuntimeModeStatusRequest } from "../shared-runtime-mode.ts";
import { observedProfile } from "../shared-runtime-profile.ts";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("harness-doctor", {
    description: "Diagnose Managed, Direct and Auto execution [--probe]",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const flag = args.trim();
      if (flag && flag !== "--probe") { ctx.ui.notify("Usage: /harness-doctor [--probe]", "warning"); return; }
      const collect = async (signal?: AbortSignal) => {
        try {
          const runtimeModes: RuntimeModeStatus[] = [];
          pi.events.emit(RUNTIME_MODE_STATUS_REQUEST, { reply: status => { runtimeModes.push(status); } } satisfies RuntimeModeStatusRequest);
          const { text } = await runDoctor({ agentDir: getAgentDir(), piManifest: join(getPackageDir(), "package.json"),
            probe: flag === "--probe", signal, runtimeModes, runtimeProfile: observedProfile(getAgentDir())?.capabilityStatus() });
          return text as string;
        } catch { return "Runtime Doctor could not load. Reinstall matching Harness and Server packages."; }
      };
      if (ctx.mode !== "tui") { ctx.ui.notify(await collect(ctx.signal), "info"); return; }
      const text = await ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
        const controller = new AbortController();
        const loader = new Loader(tui, value => theme.fg("accent", value), value => theme.fg("muted", value), "Collecting Runtime Doctor report (Esc to cancel)");
        void collect(controller.signal).then(report => done(controller.signal.aborted ? undefined : report));
        return {
          render: width => loader.render(width),
          invalidate: () => loader.invalidate(),
          handleInput: data => {
            if (keys.matches(data, "tui.select.cancel")) controller.abort();
          },
          dispose: () => { controller.abort(); loader.stop(); },
        };
      });
      if (!text) return;
      await ctx.ui.custom<void>((tui, theme, keys, done) => {
        const report = new Text(text, 1, 0);
        const footer = new Text("Up/Down: scroll  C: copy redacted report  Esc: close", 1, 0);
        let offset = 0;
        return {
          render(width) {
            const lines = report.render(width);
            const pageSize = Math.max(1, tui.terminal.rows - 5);
            offset = Math.max(0, Math.min(offset, lines.length - pageSize));
            return [...lines.slice(offset, offset + pageSize), ...footer.render(width)];
          },
          invalidate() { report.invalidate(); footer.invalidate(); },
          handleInput(data) {
            if (keys.matches(data, "tui.select.cancel")) return done();
            if (keys.matches(data, "tui.select.up")) offset--;
            if (keys.matches(data, "tui.select.down")) offset++;
            if (data === "c") void copyToClipboard(text).then(() => {
              footer.setText(theme.fg("success", "Redacted report copied. Esc: close"));
              tui.requestRender();
            }, () => {
              footer.setText(theme.fg("warning", "Clipboard unavailable. Run pi-better-doctor --json to export."));
              tui.requestRender();
            });
            tui.requestRender();
          },
        };
      });
    },
  });
}
