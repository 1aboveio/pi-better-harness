import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateRuntime } from "./runtime-generation.mjs";
import { publishRuntime } from "./runtime-publication.mjs";
import { lockRuntimeBuild } from "./runtime-sync-lock.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const selected = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url ? process.argv[2] : undefined;
if (selected && !["pi-better-subagents", "pi-better-background-tasks", "pi-better-server", "pi-better-harness"].includes(selected))
  throw Error("Unknown runtime package: " + selected);

const release = await lockRuntimeBuild(root);
try { await publishRuntime(work => generateRuntime(work, selected)); }
finally { await release(); }
