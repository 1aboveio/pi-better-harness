import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function harnessServer(pi: ExtensionAPI): void {
  pi.registerCommand("harness-server", {
    description: "Manage the local Harness server",
    getArgumentCompletions: prefix => "restart".startsWith(prefix) ? [{ value: "restart", label: "restart" }] : null,
    handler: async (args, ctx) => {
      try {
        const action = args.trim();
        if (action && action !== "restart") throw new Error("Usage: /harness-server [restart]");
        if (!action) {
          if (!ctx.hasUI) throw new Error("Use /harness-server restart outside the interactive terminal.");
          const choice = await ctx.ui.select("Local Harness server", ["Restart server", "Cancel"]);
          if (choice !== "Restart server") return;
        }
        ctx.ui.notify("Checking the local Harness server for restart...", "info");
        const { restartLocalServer } = await import("pi-better-server/src/runtime/restart.ts");
        await restartLocalServer({ agentDir: getAgentDir(), serverDir: process.env.PI_SERVER_DIR });
        ctx.ui.notify("The local Harness server restarted and is ready.", "info");
      } catch (error) {
        if (!ctx.hasUI) throw error;
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });
}
