import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { checkWindowsPrivateChild } from "../runtime/windows-directory.ts";
import { promisify } from "node:util";
import { managedNodeLaunch } from "../runtime/node-options.ts";
import { runtimeRoot } from "../runtime/root.ts";
import { createServerArtifact, decodeServerArchive, readActiveRuntime, readPackagedServerArchive, readStagedRuntime, serverArchiveVariant } from "./artifact.ts";
import { checkLocalRuntimeRoot, localRuntimeRootCandidates, resolveNodeIntegrity, selectLocalNodeVersion, stageLocalRuntime } from "./stage-local.ts";
import { digest, isSupportedManagedNode, BUNDLED_NODE_VERSIONS, validateBuild } from "../../scripts/private-runtime/format.ts";
import { registeredRuntime } from "./runtime.ts";
import type { ActivationResult, RuntimePlatform } from "./managed-types.ts";

/** The publisher seals the release before the atomic rename. Only inspect
 * bounded metadata here. Never invoke the installer from the Pi foreground. */
export function preparedServerRoot(packageDir: string, agentDir: string, serverVersion: string) {
  const platform = `${process.platform}-${process.arch}` as RuntimePlatform;
  const selected = selectLocalNodeVersion(platform, BUNDLED_NODE_VERSIONS, { agentDir });
  const header = join(packageDir, "runtime-artifacts", serverArchiveVariant(platform, selected) + ".build.gz");
  if (!existsSync(header)) return;
  const expected = validateBuild(JSON.parse(gunzipSync(readFileSync(header), { maxOutputLength: 4096 }).toString() + "}").build);
  if (expected.platform !== platform || expected.nodeVersion !== selected || expected.serverVersion !== serverVersion) return;
  for (const { path } of localRuntimeRootCandidates(agentDir)) {
    if (!path) continue;
    const releases = join(path, "releases");
    const root = join(releases, expected.contentId);
    if (!existsSync(root)) continue;
    for (const directory of [path, releases, root, join(root, "src"), join(root, "src/runtime")]) {
      if (!checkLocalRuntimeRoot(directory)) throw new Error("Missing Server release directory");
    }
    for (const name of ["runtime.json", "managed-build.json", "integrity.json", "src/runtime/embedded.ts", "src/runtime/query-worker.mjs"]) {
      const file = join(root, name);
      const stat = lstatSync(file);
      if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o222)))) {
        throw new Error(`Unsafe published Server file ${file}`);
      }
      if (process.platform === "win32") checkWindowsPrivateChild(file, false);
    }
    const manifest = readStagedRuntime(join(root, "runtime.json"));
    const build = validateBuild(JSON.parse(readFileSync(join(root, "managed-build.json"), "utf8")));
    if (manifest.build.contentId !== expected.contentId || build.contentId !== expected.contentId) {
      throw new Error("Published Server build mismatch");
    }
    return root;
  }
}

/** Prewarm immutable files only. A slow hook from a previous npm update must
 * never activate its daemon or change the active runtime pointer. */
export async function prepareInstalledRuntime(packageDir: string, agentDir: string, npmConfigCwd?: string) {
  const platform = `${process.platform}-${process.arch}` as RuntimePlatform;
  const selectedAgent = process.env.PI_CODING_AGENT_DIR || registeredRuntime()?.agentDir || agentDir;
  const serverVersion = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
  if (preparedServerRoot(packageDir, selectedAgent, serverVersion)) return;
  const version = selectLocalNodeVersion(platform, BUNDLED_NODE_VERSIONS, { agentDir: selectedAgent });
  const bytes = readPackagedServerArchive(packageDir, platform, undefined, version);
  const { build } = decodeServerArchive(bytes);
  if (build.platform !== platform || build.nodeVersion !== version || build.serverVersion !== serverVersion) throw new Error("Unexpected packaged Server build");
  return stageLocalRuntime({ artifact: { build, bytes, sha256: digest(bytes) }, agentDir: selectedAgent, npmConfigCwd,
    // Windows can spend up to four minutes installing dependencies after
    // extracting Node. Keep this detached warmup separate from client timeouts.
    signal: AbortSignal.timeout(process.platform === "win32" ? 360_000 : 120_000) });
}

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
