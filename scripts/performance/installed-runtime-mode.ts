import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("baseline-mode", {
    description: "Report the active execution modes for the installed baseline fixture",
    handler: async (_args, ctx) => {
      const statuses: unknown[] = [];
      // This is the same live process status event queried by Runtime Doctor.
      pi.events.emit("harness-runtime-mode:request-v1", { reply: (status: unknown) => statuses.push(status) });
      ctx.ui.notify(`baseline-mode ${JSON.stringify(statuses)}`, "info");
    },
  });
}
