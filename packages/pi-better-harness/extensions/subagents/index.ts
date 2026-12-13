import { loadExtension } from "../compiled.ts";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { foregroundProfile, isHostedRuntime } from "../shared-runtime-profile.ts";
import { isInstalledForegroundGeneration, resolveRetainedDependency, retainForegroundGeneration } from "../runtime-generation/generation.ts";

export default async function subagents(pi: ExtensionAPI) {
  const agent = getAgentDir();
  const installed = fileURLToPath(new URL("../../", import.meta.url)).replace(/[/\\]$/, "");
  const profile = isHostedRuntime(pi.events) ? undefined : foregroundProfile(agent);
  let retained;
  if (profile?.modes.backgroundTasks.effectiveMode === "auto" && profile.modes.subagents.effectiveMode === "auto"
      && isInstalledForegroundGeneration(agent, installed)) {
    // The Background entrypoint owns reporting a retention failure at startup.
    try { retained = await retainForegroundGeneration(agent, installed); } catch { /* The installed extension still registers its tools. */ }
  }
  const specifier = "pi-better-subagents/index.ts";
  const { default: activate } = await loadExtension(specifier, retained && resolveRetainedDependency(retained.root, specifier));
  activate(pi);
}
