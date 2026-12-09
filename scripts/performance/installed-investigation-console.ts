import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  let web: { url: string; token: string; close(): void } | undefined;
  pi.registerCommand("fixture-console", {
    description: "Open the installed Console for the private investigation replay",
    async handler(_args, ctx) {
      const agent = getAgentDir();
      const installed = join(agent, "npm/node_modules/pi-better-harness");
      const { observedProfile } = await import(pathToFileURL(join(installed, "extensions/shared-runtime-profile.ts")).href);
      const host = observedProfile(agent)?.embedded();
      assert.ok(host?.supervisorAvailable, "The installed Embedded host did not advertise Supervisor");
      await assert.rejects(host.client.request("console_supervisor_reviews", { payload: { op: "pending" } }), /authenticated local Web Console/);
      const { startPromptWeb } = await import(pathToFileURL(join(installed, "lib/prompt-web.mjs")).href);
      web = await startPromptWeb(agent);
      const path = join(process.env.PI_FAKE_GATE_DIR!, `console-private-${ctx.sessionManager.getSessionId()}.json`);
      writeFileSync(path, JSON.stringify({ url: web!.url, token: web!.token }), { mode: 0o600, flag: "wx" });
    },
  });
  pi.on("session_shutdown", () => web?.close());
}
