import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readRuntimeModeSnapshot } from "../shared-runtime-mode.ts";
import { retainInstalledGeneration, retainWindowsInstalledGeneration } from "./generation.ts";

/** Explicit retained Direct entry. Pi's regular Harness entries remain the default. */
export default async function runtimeGeneration(pi: ExtensionAPI) {
  const agent = getAgentDir();
  const modes = readRuntimeModeSnapshot(agent, path => JSON.parse(readFileSync(path, "utf8")));
  if (modes.backgroundTasks.effectiveMode !== "direct" || modes.subagents.effectiveMode !== "direct") {
    throw new Error("The Wave 0 generation experiment requires explicit Direct execution for Background Tasks and Subagents");
  }
  const installed = resolve(fileURLToPath(new URL("../../", import.meta.url)));
  const generation = process.platform === "win32" ? await retainWindowsInstalledGeneration(agent, installed) : retainInstalledGeneration(agent, installed);
  const { default: activate } = await import(pathToFileURL(join(generation.root, "extensions/runtime-generation/activate.ts")).href);
  await activate(pi, agent, generation);
}
