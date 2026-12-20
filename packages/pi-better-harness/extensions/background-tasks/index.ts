import { loadExtension } from "../compiled.ts";
import { quitWatchCleanup } from "../quit-cleanup.ts";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { foregroundProfile, isHostedRuntime } from "../shared-runtime-profile.ts";
import { embeddedEntry, isInstalledForegroundGeneration, resolveRetainedDependency, retainForegroundGeneration, type ForegroundGeneration } from "../runtime-generation/generation.ts";
import { attachEmbeddedPreflight } from "../runtime-generation/foreground-preflight.ts";

export default async function backgroundTasks(pi: ExtensionAPI) {
  const installed = fileURLToPath(new URL("../../", import.meta.url)).replace(/[/\\]$/, "");
  const hosted = isHostedRuntime(pi.events);
  const agent = getAgentDir();
  const profile = hosted ? undefined : foregroundProfile(agent);
  let generation: ForegroundGeneration | undefined;
  if (profile?.modes.backgroundTasks.effectiveMode === "auto" && isInstalledForegroundGeneration(agent, installed)) {
    let retentionFailure: unknown;
    try { generation = await retainForegroundGeneration(agent, installed); }
    catch (error) { retentionFailure = error; }
    const retained = generation;
    profile.offerEmbedded({ generation: retained && "release" in retained ? retained.release : retained?.root, async start() {
      if (!retained) throw retentionFailure;
      const module = await import(pathToFileURL(embeddedEntry(retained)).href);
      if (typeof module.startSharedEmbeddedBackground !== "function") {
        throw Object.assign(new Error("The installed Server does not support shared Embedded Background"),
          process.platform === "win32" ? {} : { code: "EMBEDDED_UNSUPPORTED" });
      }
      return module.startSharedEmbeddedBackground(profile.agentDir, {
        generationLease: retained.leaseFd,
        observationBuildId: retained.buildId,
        // Retention verifies code identity. Shared-layout admission has no census or fence for legacy observers.
        observationCoverage: () => ({ status: "unknown", reason: "Embedded admission cannot verify and exclude unfenced writers in this shared layout." }),
        sharedSubagents: profile.modes.subagents.effectiveMode === "auto",
        ordinarySubagents: true,
      });
    } });
    pi.on("session_shutdown", async (event, ctx) => {
      if (event.reason === "quit") await profile.stopEmbedded(quitWatchCleanup(event.reason, ctx.hasUI));
    });
  }
  const specifier = "pi-better-background-tasks/src/index.ts";
  const { default: activate } = await loadExtension(specifier, generation && resolveRetainedDependency(generation.root, specifier));
  activate(pi, { loadModule: (url: string) => import(url) });
  if (profile && generation) attachEmbeddedPreflight(pi, profile, generation);
}
