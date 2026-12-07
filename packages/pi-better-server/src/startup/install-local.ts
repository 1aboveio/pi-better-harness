import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { managedNodeLaunch } from "../runtime/node-options.ts";
import { runtimeRoot } from "../runtime/root.ts";
import { createServerArtifact, readActiveRuntime } from "./artifact.ts";
import { selectLocalNodeVersion, stageLocalRuntime } from "./stage-local.ts";
import { SUPPORTED_NODE_VERSIONS } from "../../scripts/private-runtime/format.ts";
import { registeredRuntime } from "./runtime.ts";
import type { ActivationResult, RuntimePlatform } from "./managed-types.ts";

export async function installLocalServer(packageDir: string, agentDir: string): Promise<ActivationResult> {
  const registration = registeredRuntime();
  const selectedAgent = process.env.PI_CODING_AGENT_DIR || registration?.agentDir || agentDir;
  const root = runtimeRoot(selectedAgent, process.env.PI_SERVER_DIR || (registration?.agentDir === selectedAgent
    ? registration.defaultServerDir : join(selectedAgent, "server")));
  const platform = `${process.platform}-${process.arch}` as RuntimePlatform;
  const nodeVersion = selectLocalNodeVersion(platform, SUPPORTED_NODE_VERSIONS, { agentDir: root.agentDir }, readActiveRuntime(root.serverDir)?.build.nodeVersion);
  const artifact = createServerArtifact({ packageDir, platform, nodeVersion });
  const runtime = await stageLocalRuntime({ artifact, agentDir: root.agentDir });
  // The coordinator and successor must survive replacement of the npm package.
  const { env } = managedNodeLaunch();
  const { stdout } = await promisify(execFile)(runtime.node, [runtime.entrypoint, "activate", "--installed", "--agent", "pi",
    "--runtime", runtime.manifestPath, "--agent-dir", root.agentDir, "--server-dir", root.serverDir, "--operation-id", randomUUID()], { env });
  return JSON.parse(stdout);
}
