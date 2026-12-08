import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { foregroundProfile, isHostedRuntime } from "../shared-runtime-profile.ts";
import { isEmbeddedInstallation, retainInstalledGeneration, type Generation } from "../runtime-generation/generation.ts";

export default async function subagents(pi: ExtensionAPI) {
  const agent = getAgentDir();
  const profile = isHostedRuntime(pi.events) ? undefined : foregroundProfile(agent);
  let generation: Generation | undefined;
  if (profile?.modes.backgroundTasks.effectiveMode === "auto" && profile.modes.subagents.effectiveMode !== "managed") {
    const installed = fileURLToPath(new URL("../../", import.meta.url)).replace(/[/\\]$/, "");
    try {
      if (isEmbeddedInstallation(agent, installed)) generation = retainInstalledGeneration(agent, installed);
    } catch {
      // The Background startup profile reports the retention refusal. Keep independent Subagents available.
    }
  }
  if (generation) {
    const { default: activate } = await import(pathToFileURL(join(generation.root, "node_modules/pi-better-subagents/index.ts")).href);
    return activate(pi, undefined, generation.leaseFd);
  }
  const { default: activate } = await import("../../node_modules/pi-better-subagents/index.ts");
  return activate(pi);
}