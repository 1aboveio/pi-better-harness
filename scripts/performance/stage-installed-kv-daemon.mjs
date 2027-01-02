import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [directory] = process.argv.slice(2);
assert.ok(directory && process.env.PI_CODING_AGENT_DIR, "expected the private installed fixture and agent directory");
const modules = join(resolve(directory), "node_modules");
const server = pathToFileURL(`${join(modules, "pi-better-server")}/`);
const { PINNED_NODE_VERSION: nodeVersion } = await import(new URL("scripts/private-runtime/format.ts", server));
const { stageLocalRuntime } = await import(new URL("src/startup/stage-local.ts", server));
const { readClientArtifact } = await import(new URL("src/runtime/client.ts", server));
const platform = `${process.platform}-${process.arch}`;
const artifacts = join(modules, "pi-better-background-tasks", "runtime-client", "artifacts");
const signal = AbortSignal.timeout(140_000);
const artifact = await readClientArtifact(artifacts, platform, nodeVersion, signal);
const runtime = await stageLocalRuntime({ artifact, agentDir: process.env.PI_CODING_AGENT_DIR, signal });
console.log(JSON.stringify({ nodeVersion, contentId: runtime.build.contentId }));
