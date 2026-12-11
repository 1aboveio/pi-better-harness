import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { observeTaskRecord, taskRecordWriter } from "./task-record.ts";
import { resolveRetainedDependency, type Generation } from "./generation.ts";

export default async function activate(pi: ExtensionAPI, agent: string, { root, leaseFd, bytes, reclaimed }: Generation) {
  const background = resolveRetainedDependency(root, "pi-better-background-tasks/src/index.ts");
  const subagents = resolveRetainedDependency(root, "pi-better-subagents/index.ts");
  const load = (path: string) => import(pathToFileURL(path).href);
  const [{ default: startSubagents }, { default: startBackground }] = await Promise.all([load(subagents), load(background)]);
  await startSubagents(pi, undefined, leaseFd);
  await startBackground(pi, process.platform === "win32" ? undefined : { observeDirectTask: taskRecordWriter(agent) });
  pi.events.on("pi-better-harness:runtime-generation-path-v1", request => {
    if (typeof (request as { reply?: unknown })?.reply === "function") (request as { reply(value: unknown): void }).reply({ background, subagents, root, bytes, reclaimed });
  });
  // The experimental POSIX task record has a separate filesystem contract.
  if (process.platform === "win32") return;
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
