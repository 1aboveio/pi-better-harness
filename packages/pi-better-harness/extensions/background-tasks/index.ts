import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { foregroundProfile, isHostedRuntime } from "../shared-runtime-profile.ts";
import { resolveRetainedDependency, retainInstalledGeneration, type Generation } from "../runtime-generation/generation.ts";

export default async function backgroundTasks(pi: ExtensionAPI) {
  const installed = fileURLToPath(new URL("../../", import.meta.url)).replace(/[/\\]$/, "");
  const hosted = isHostedRuntime(pi.events);
  const agent = getAgentDir();
  const profile = hosted ? undefined : foregroundProfile(agent);
  let generation: Generation | undefined;
  if (profile?.modes.backgroundTasks.effectiveMode === "auto" && ["darwin", "linux"].includes(process.platform) &&
      installed === join(realpathSync(agent), "npm", "node_modules", "pi-better-harness")) {
    let retentionFailure: unknown;
    try { generation = retainInstalledGeneration(agent, installed); }
    catch (error) { retentionFailure = error; }
    const retained = generation;
    profile.offerEmbedded({ generation: retained?.root, async start() {
      if (!retained) throw retentionFailure;
      const module = await import(pathToFileURL(join(retained.root, "../pi-better-server/src/runtime/embedded.ts")).href);
      if (typeof module.startSharedEmbeddedBackground !== "function") {
        throw Object.assign(new Error("The installed Server does not support shared Embedded Background"), { code: "EMBEDDED_UNSUPPORTED" });
      }
      return module.startSharedEmbeddedBackground(profile.agentDir, {
        generationLease: retained.leaseFd,
        sharedSubagents: profile.modes.subagents.effectiveMode === "auto",
        ordinarySubagents: true,
      });
    } });
    pi.on("session_shutdown", async event => {
      if (event.reason === "quit") await profile.stopEmbedded();
    });
  }
  const { default: activate } = generation
    ? await import(pathToFileURL(resolveRetainedDependency(generation.root, "pi-better-background-tasks/src/index.ts")).href)
    : await import("pi-better-background-tasks/src/index.ts");
  activate(pi);
}