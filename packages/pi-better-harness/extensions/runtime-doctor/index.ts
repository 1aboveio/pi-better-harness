import { copyToClipboard, getAgentDir, getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Loader, Text } from "@earendil-works/pi-tui";
import { join } from "node:path";
import { exportDoctorReport, formatDoctorSummary, runDoctor } from "../../lib/runtime-doctor.mjs";
import { RUNTIME_MODE_STATUS_REQUEST, type RuntimeModeStatus, type RuntimeModeStatusRequest } from "../shared-runtime-mode.ts";
import { observedProfile } from "../shared-runtime-profile.ts";
import { foregroundEmbeddedPreflight } from "../runtime-generation/foreground-preflight.ts";

const exportError = "Runtime Doctor could not save the report to the system temporary folder.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("harness-doctor", {
    description: "Diagnose Managed, Direct and Auto execution [--probe] [--export]",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const flags = args.trim().split(/\s+/).filter(Boolean);
      if (flags.some(flag => flag !== "--probe" && flag !== "--export")) {
        ctx.ui.notify("Usage: /harness-doctor [--probe] [--export]", "warning");
        return;
      }
      const collect = async (signal?: AbortSignal) => {
        try {
          const runtimeModes: RuntimeModeStatus[] = [];
          pi.events.emit(RUNTIME_MODE_STATUS_REQUEST, { reply: status => { runtimeModes.push(status); } } satisfies RuntimeModeStatusRequest);
          return await runDoctor({ agentDir: getAgentDir(), piManifest: join(getPackageDir(), "package.json"),
            probe: flags.includes("--probe"), signal, runtimeModes, runtimeProfile: observedProfile(getAgentDir())?.capabilityStatus(),
            embeddedUpgrade: (await foregroundEmbeddedPreflight(getAgentDir()))?.observation() });
        } catch {
          if (!signal?.aborted) ctx.ui.notify("Runtime Doctor could not load. Reinstall matching Harness and Server packages.", "error");
        }
      };
      const result = ctx.mode !== "tui" ? await collect(ctx.signal) : await ctx.ui.custom<Awaited<ReturnType<typeof collect>>>((tui, theme, keys, done) => {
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
      if (!result || ctx.signal?.aborted) return;
      const { report, text } = result;
      if (flags.includes("--export")) {
        try {
          const path = await exportDoctorReport(report);
          ctx.ui.notify(`Runtime Doctor report saved to ${path}`, "info");
        } catch { ctx.ui.notify(exportError, "error"); }
        return;
      }
      if (ctx.mode !== "tui") { ctx.ui.notify(text, "info"); return; }
      let lastExport: Promise<string | undefined> | undefined;
      await ctx.ui.custom<void>((tui, theme, keys, done) => {
        const body = new Text("", 1, 0);
        const footer = new Text("", 1, 0);
        let full = false;
        let offset = 0;
        let pageSize = 1;
        let feedback: { tone: "success" | "warning" | "muted"; text: string } | undefined;
        let saving = false;
        let closed = false;
        const updateBody = () => body.setText(full ? text : formatDoctorSummary(report, {
          color: (tone: Parameters<typeof theme.fg>[0], value: string) => theme.fg(tone, value),
        }));
        const updateFooter = () => {
          const controls = `D ${full ? "Summary" : "Details"}  C Copy  E Export  Esc Close\nUp/Down Scroll  B/F Page`;
          footer.setText(theme.fg("muted", controls) + (feedback ? `\n${theme.fg(feedback.tone, feedback.text)}` : ""));
        };
        const showFeedback = (tone: "success" | "warning" | "muted", text: string) => {
          if (closed) return;
          feedback = { tone, text };
          updateFooter();
          tui.requestRender();
        };
        updateBody();
        updateFooter();
        return {
          render(width) {
            const lines = body.render(width);
            const footerLines = footer.render(width);
            pageSize = Math.max(1, tui.terminal.rows - footerLines.length - 4);
            offset = Math.max(0, Math.min(offset, lines.length - pageSize));
            return [...lines.slice(offset, offset + pageSize), ...footerLines];
          },
          invalidate() { updateBody(); updateFooter(); body.invalidate(); footer.invalidate(); },
          dispose() { closed = true; },
          handleInput(data) {
            if (keys.matches(data, "tui.select.cancel")) return done();
            if (keys.matches(data, "tui.select.up")) offset--;
            else if (keys.matches(data, "tui.select.down")) offset++;
            else if (data === "b") offset -= pageSize;
            else if (data === "f") offset += pageSize;
            else if (data === "d") {
              full = !full;
              offset = 0;
              updateBody();
              updateFooter();
            } else if (data === "c") {
              void copyToClipboard(text).then(() => {
                showFeedback("success", "Redacted report copied.");
              }, () => {
                showFeedback("warning", "Clipboard unavailable. Press E to export.");
              });
              return;
            } else if (data === "e" && !saving) {
              saving = true;
              showFeedback("muted", "Saving redacted report...");
              lastExport = exportDoctorReport(report).then(path => {
                showFeedback("success", `Report saved to ${path}`);
                return path;
              }, () => {
                showFeedback("warning", exportError);
                return undefined;
              }).finally(() => { saving = false; });
              return;
            } else return;
            tui.requestRender();
          },
        };
      });
      if (lastExport) {
        const path = await lastExport;
        if (path) ctx.ui.notify(`Runtime Doctor report saved to ${path}`, "info");
        else ctx.ui.notify(exportError, "error");
      }
    },
  });
}
