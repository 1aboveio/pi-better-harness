import { realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { foregroundProfile, isHostedRuntime } from "../shared-runtime-profile.ts";
import { resolveRetainedDependency, retainInstalledGeneration } from "../runtime-generation/generation.ts";

export default async function subagents(pi: ExtensionAPI) {
  const agent = getAgentDir();
  const installed = fileURLToPath(new URL("../../", import.meta.url)).replace(/[/\\]$/, "");
  const profile = isHostedRuntime(pi.events) ? undefined : foregroundProfile(agent);
  let retained;
  if (profile?.modes.backgroundTasks.effectiveMode === "auto" && profile.modes.subagents.effectiveMode === "auto"
      && ["darwin", "linux"].includes(process.platform) && installed === join(realpathSync(agent), "npm/node_modules/pi-better-harness")) {
    // The Background entrypoint owns reporting a retention failure at startup.
    try { retained = retainInstalledGeneration(agent, installed); } catch { /* The installed extension still registers its tools. */ }
  }
  const { default: activate } = retained
    ? await import(pathToFileURL(resolveRetainedDependency(retained.root, "pi-better-subagents/index.ts")).href)
    : await import("pi-better-subagents/index.ts");
  activate(pi);
}