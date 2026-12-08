import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readRuntimeModeSnapshot } from "../shared-runtime-mode.ts";
import { retainInstalledGeneration } from "./generation.ts";
import { observeTaskRecord, taskRecordWriter } from "./task-record.ts";

/** Explicit Wave 0 entry. Pi's regular Harness entries remain the default. */
export default async function runtimeGeneration(pi: ExtensionAPI) {
  const agent = getAgentDir();
  const modes = readRuntimeModeSnapshot(agent, path => JSON.parse(readFileSync(path, "utf8")));
  if (modes.backgroundTasks.effectiveMode !== "direct" || modes.subagents.effectiveMode !== "direct") {
    throw new Error("The Wave 0 generation experiment requires explicit Direct execution for Background Tasks and Subagents");
  }
  const root = retainInstalledGeneration(agent, resolve(fileURLToPath(new URL("../../", import.meta.url))));
  const background = join(root, "node_modules/pi-better-background-tasks/src/index.ts");
  const subagents = join(root, "node_modules/pi-better-subagents/index.ts");
  const load = (path: string) => import(pathToFileURL(path).href);
  const [{ default: startSubagents }, { default: startBackground }] = await Promise.all([load(subagents), load(background)]);
  await startSubagents(pi);
  await startBackground(pi, { observeDirectTask: taskRecordWriter(agent) });
  pi.events.on("pi-better-harness:runtime-generation-path-v1", request => {
    if (typeof (request as { reply?: unknown })?.reply === "function") (request as { reply(value: unknown): void }).reply({ background, subagents });
  });
  pi.registerTool({
    name: "runtime_task_observe",
    label: "Observe Runtime Task",
    description: "Read the versioned status of a known task ID in this workspace. Provides no task control.",
    parameters: Type.Object({ id: Type.String({ maxLength: 128 }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const details = observeTaskRecord(agent, realpathSync(ctx.cwd), params.id);
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });
}
