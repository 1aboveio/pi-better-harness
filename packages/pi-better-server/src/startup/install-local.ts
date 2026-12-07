import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { managedNodeLaunch } from "../runtime/node-options.ts";
import { runtimeRoot } from "../runtime/root.ts";
import { createServerArtifact, readActiveRuntime } from "./artifact.ts";
import { resolveNodeIntegrity, selectLocalNodeVersion, stageLocalRuntime } from "./stage-local.ts";
import { isSupportedManagedNode, BUNDLED_NODE_VERSIONS, validateBuild } from "../../scripts/private-runtime/format.ts";
import { registeredRuntime } from "./runtime.ts";
import type { ActivationResult, RuntimePlatform } from "./managed-types.ts";

export async function installLocalServer(packageDir: string, agentDir: string): Promise<ActivationResult> {
  const registration = registeredRuntime();
  const selectedAgent = process.env.PI_CODING_AGENT_DIR || registration?.agentDir || agentDir;
  const root = runtimeRoot(selectedAgent, process.env.PI_SERVER_DIR || (registration?.agentDir === selectedAgent
    ? registration.defaultServerDir : join(selectedAgent, "server")));
  const platform = `${process.platform}-${process.arch}` as RuntimePlatform;
  const active = readActiveRuntime(root.serverDir)?.build;
  const options = { agentDir: root.agentDir };
  const preferred = isSupportedManagedNode(process.versions.node) ? process.versions.node : BUNDLED_NODE_VERSIONS[0];
  const nodeVersion = selectLocalNodeVersion(platform, BUNDLED_NODE_VERSIONS, options, active?.nodeVersion, preferred);
  const nodeIntegrity = active?.nodeVersion === nodeVersion ? validateBuild(active).nodeIntegrity : await resolveNodeIntegrity(platform, nodeVersion, options);
  const artifact = createServerArtifact({ packageDir, platform, nodeVersion, nodeIntegrity });
  const runtime = await stageLocalRuntime({ artifact, agentDir: root.agentDir });
  // The coordinator and successor must survive replacement of the npm package.
  const { env } = managedNodeLaunch();
  const { stdout } = await promisify(execFile)(runtime.node, [runtime.entrypoint, "activate", "--installed", "--agent", "pi",
    "--runtime", runtime.manifestPath, "--agent-dir", root.agentDir, "--server-dir", root.serverDir, "--operation-id", randomUUID()], { env });
  return JSON.parse(stdout);
}
