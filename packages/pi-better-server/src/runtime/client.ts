import { spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readFileSync } from "node:fs";
import { checkWindowsContents, checkWindowsFile } from "./windows-directory.ts";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { connectRuntimeSocket as connect, windowsSystemRoot } from "./windows-native.ts";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ownArtifacts, recoverPendingPublication, workspaceClient } from "./workspace-publication.ts";
import { resolveNodeIntegrity, RuntimeCacheUnavailable, selectLocalNodeVersion, stageLocalRuntime } from "../startup/stage-local.ts";
import { inspectDaemonOwner } from "../daemon-owner.ts";
import { decodeServerArtifact, readActiveRuntime, readPackagedServerArchive, retargetServerArtifact, serverArchiveVariant } from "../startup/artifact.ts";
import { isSupportedManagedNode, PINNED_NODE_VERSION, BUNDLED_NODE_VERSIONS, validateBuild } from "../../scripts/private-runtime/format.ts";
import type { RuntimePlatform, ServerArtifact, ServerBuild } from "../startup/managed-types.ts";
import { managedNodeLaunch } from "./node-options.ts";
import { runtimeRoot } from "./root.ts";
import { socketPathFor } from "./socket.ts";
import { connectWorkClient } from "./work-client.mjs";
export { WorkClient } from "./work-client.mjs";

// End-to-end release support. Building an artifact for a new target does not enable it here.
export const releasedManagedPlatforms: readonly string[] = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"] satisfies RuntimePlatform[];

type UnavailablePhase = RuntimeCacheUnavailable["phase"] | "runtime-platform" | "runtime-installation";
class RuntimeStartupUnavailable extends Error {
  readonly code = "MANAGED_STARTUP_UNAVAILABLE";
  readonly phase: UnavailablePhase;
  constructor(phase: UnavailablePhase, message: string, options?: ErrorOptions) {
    super(message, options);
    this.phase = phase;
  }
}

function supportedPlatform() {
  const platform = `${process.platform}-${process.arch}`;
  if (!releasedManagedPlatforms.includes(platform)) {
    const tracking = process.platform === "win32" ? " Track native Windows support at https://github.com/1aboveio/pi-better-harness/issues/917" : "";
    throw new RuntimeStartupUnavailable("runtime-platform", `runtime-unavailable: this release does not support managed Subagents and Background Tasks on ${platform}. `
      + `Use a supported host (${releasedManagedPlatforms.join(", ")}).${tracking}`);
  }
  return platform as RuntimePlatform;
}

export interface RuntimeOptions {
  agentDir: string;
  serverDir?: string;
  installRoot?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (stage: string) => void;
  offline?: boolean;
}

function reportWindowsRuntimeRoot(root: string, preferred?: string) {
  const fallback = preferred && preferred.toLowerCase() !== root.toLowerCase();
  // Both standalone clients may finish the same cold start concurrently.
  try { closeSync(openSync(join(root, fallback ? ".fallback-reported" : ".location-reported"), "wx", 0o600)); }
  catch { return; }
  process.stderr.write(fallback
    ? `Pi: PI_SERVER_RUNTIME_ROOT was unavailable. Using runtime cache ${root}\n`
    : `Pi: Using runtime cache ${root}\n`);
}

type RuntimeOwner = { agentDir: string; serverDir: string; instanceId: string };
type Startup = { worker: Worker; waiters: number; owner?: RuntimeOwner; unavailable?: { phase: UnavailablePhase; error: Error } };
const startupKey = Symbol.for("pi-better-runtime.foreground-starts.v1");
const starts = (globalThis as typeof globalThis & { [startupKey]?: Map<string, Startup> })[startupKey] ??= new Map<string, Startup>();

/** Both standalone packages can join the same cold start without staging an archive on Pi's event loop. */
export async function ensureRuntimeInBackground({ agentDir, serverDir = process.env.PI_SERVER_DIR, timeoutMs, signal, retain }:
  Pick<RuntimeOptions, "agentDir" | "serverDir" | "timeoutMs" | "signal"> & { retain?: boolean }): Promise<RuntimeOwner> {
  signal?.throwIfAborted();
  const platform = supportedPlatform();
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000))
    throw new Error("Runtime timeout must be from 1 to 120000 ms");
  const deadline = timeoutMs === undefined ? signal : AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  if (workspaceClient) await recoverPendingPublication(deadline);
  const pin = await readFile(new URL(`../../artifacts/${platform}.json`, import.meta.url), { encoding: "utf8", signal: deadline }).catch(error => {
    if (error.code === "ENOENT") throw new RuntimeStartupUnavailable("runtime-installation", `runtime-unavailable: missing managed runtime manifest for ${platform}. Reinstall the task package.`, { cause: error });
    throw error;
  });
  deadline?.throwIfAborted();
  const offline = process.env.PI_OFFLINE === "1";
  const windowsEnv = process.platform === "win32" ? { SystemRoot: windowsSystemRoot(), LOCALAPPDATA: process.env.LOCALAPPDATA ?? "",
    PI_SERVER_RUNTIME_ROOT: process.env.PI_SERVER_RUNTIME_ROOT ?? "" } : undefined;
  const key = JSON.stringify([agentDir, pin, offline, windowsEnv]);
  let start = starts.get(key);
  if (!start) {
    const worker = new Worker(new URL("./startup-worker.mjs", import.meta.url), {
      name: "pi-managed-startup",
      // Windows workers have case-sensitive environment copies. Git Bash can
      // supply SYSTEMROOT while the native DLL and tar loaders use SystemRoot.
      ...(windowsEnv ? { env: { ...process.env, ...windowsEnv } } : {}),
      execArgv: [], workerData: { client: import.meta.url, options: { agentDir, serverDir, offline, timeoutMs: 120000 } },
    });
    worker.setMaxListeners(0);
    // All waiters can abort before the worker reports a staging error.
    worker.on("error", () => {});
    const pending: Startup = { worker, waiters: 0 };
    worker.once("message", message => {
      if (message.owner) pending.owner = message.owner;
      else pending.unavailable = message;
    });
    start = pending;
    starts.set(key, start);
  }
  start.waiters++;
  try {
    const [code] = await once(start.worker, "exit", { signal: deadline });
    if (start.unavailable) throw new RuntimeStartupUnavailable(start.unavailable.phase, start.unavailable.error.message,
      { cause: start.unavailable.error });
    if (code !== 0) throw new Error(`runtime-unavailable: startup worker exited with code ${code}`);
    const owner = start.owner;
    if (!owner) throw new Error("runtime-unavailable: startup returned no verified owner");
    if (retain) {
      const client = await connectWorkClient(socketPathFor(owner.serverDir), owner.agentDir, [], { timeoutMs: 2500, signal: deadline });
      if ((await client.ready).instanceId !== owner.instanceId) {
        client.close();
        throw new Error("runtime-unavailable: owner changed during startup");
      }
      // Preserve the verified owner across idle sessions and /reload without
      // keeping Pi alive. This connection carries no task subscription.
      client.unref();
    }
    return owner;
  } finally {
    if (--start.waiters === 0) {
      starts.delete(key);
      if (deadline?.aborted) {
        start.worker.postMessage("abort");
        start.worker.unref();
      }
    }
  }
}

/** One bounded LF-JSON exchange; importing this module never loads the Pi SDK. */
export async function runtimeStatus(socketPath: string, agentDir: string, artifact: Pick<ServerArtifact, "build">, timeoutMs = 2000,
  alternateBuild?: (version: string) => ServerBuild | undefined): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`runtime-unhealthy: no response at ${socketPath}; inspect the live owner`)); }, timeoutMs);
    let buffer = "", greeted = false;
    const fail = (error: Error) => { clearTimeout(timer); socket.destroy(); reject(error); };
    socket.on("error", fail);
    socket.on("end", () => fail(new Error("runtime-unavailable: server closed the connection")));
    socket.on("connect", () => socket.write(JSON.stringify({ id: "hello", type: "hello", protocolVersion: 1, runtimeRoot: agentDir, requiredCapabilities: ["runtime-status-v1"] }) + "\n"));
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) return fail(new Error("runtime-unhealthy: response exceeds 1 MiB"));
      while (buffer.includes("\n")) {
        const index = buffer.indexOf("\n"), line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        try {
          const reply = JSON.parse(line);
          if (!reply.success) throw new Error(reply.error ?? "runtime-unavailable");
          const data = reply.data;
          if (!greeted) {
            const expected = data?.nodeVersion === artifact.build.nodeVersion ? artifact.build : alternateBuild?.(data?.nodeVersion);
            if (reply.id !== "hello" || data?.protocolVersion !== 1 || data.agentDir !== agentDir
              || !expected || data.build?.contentId !== expected.contentId || data.nodeVersion !== expected.nodeVersion
              || !data.capabilities?.includes("runtime-status-v1") || !data.instanceId) throw new Error("capability-mismatch: root, pinned build, Node or runtime capability differs; update the installed packages together");
            greeted = true;
            socket.write(JSON.stringify({ id: "status", type: "runtime_get_status" }) + "\n");
          } else {
            if (reply.id !== "status") throw new Error("runtime-unhealthy: unexpected response");
            clearTimeout(timer); socket.destroy(); resolve(data);
          }
        } catch (error) { return fail(error as Error); }
      }
    });
  });
}

export async function readClientArtifact(directory: string, platform: RuntimePlatform, version: string, signal?: AbortSignal): Promise<ServerArtifact> {
  // A local variant can validate even when other variants are still mixed.
  if (workspaceClient) await recoverPendingPublication(signal);
  try { return readArtifact(directory, platform, version); }
  catch (error) {
    if (!workspaceClient) throw error;
    // Publication may have started (and even completed) between the two reads.
    await recoverPendingPublication(signal);
    return readArtifact(directory, platform, version);
  }
}

function readArtifact(directory: string, platform: RuntimePlatform, version: string): ServerArtifact {
  const manifest = JSON.parse(readFileSync(join(directory, `${serverArchiveVariant(platform, version)}.json`), "utf8"));
  const serverDir = dirname(createRequire(import.meta.url).resolve("pi-better-server/package.json"));
  const artifact = { ...manifest, bytes: readPackagedServerArchive(serverDir, platform, readFileSync, version) };
  decodeServerArtifact(artifact);
  if (artifact.build.platform !== platform) throw new Error(`Artifact targets ${artifact.build.platform}, expected ${platform}`);
  if (artifact.build.nodeVersion !== version) throw new Error(`Artifact has Node ${artifact.build.nodeVersion}, expected ${version}`);
  return artifact;
}

export async function ensureRuntime(options: RuntimeOptions): Promise<any> {
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs ?? 15000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error("Runtime timeout must be from 1 to 120000 ms");
  const platform = supportedPlatform();
  const directory = ownArtifacts;
  const manifestPath = (version: string) => join(directory, `${serverArchiveVariant(platform, version)}.json`);
  const versions = BUNDLED_NODE_VERSIONS.filter(version => version === PINNED_NODE_VERSION || existsSync(manifestPath(version)));
  let base: ServerArtifact;
  const load = (version: string) => readClientArtifact(directory, platform, version, options.signal);
  let root: ReturnType<typeof runtimeRoot>;
  let artifact: ServerArtifact;
  let active: ReturnType<typeof readActiveRuntime>;
  try {
    // Verify the installation before recording the root, including on Windows
    // where resolving the root can load the native addon in Server.
    base = await load(PINNED_NODE_VERSION);
    root = runtimeRoot(options.agentDir, options.serverDir ?? join(options.agentDir, "server"));
    active = readActiveRuntime(root.serverDir);
    const activeVersion = active?.build.nodeVersion;
    // Reconnect to the committed variant even when selection inputs have since changed.
    const installOptions = { agentDir: root.agentDir, installRoot: options.installRoot };
    const version = isSupportedManagedNode(activeVersion)
      ? activeVersion : selectLocalNodeVersion(platform, versions, installOptions);
    if (version === PINNED_NODE_VERSION) artifact = base;
    else if (versions.some(candidate => candidate === version)) artifact = await load(version);
    else {
      if (options.offline && !active) throw new RuntimeCacheUnavailable("runtime-cache-miss", `Offline cache miss: Node ${version} has no verified active build`);
      const integrity = active ? validateBuild(active.build).nodeIntegrity : await resolveNodeIntegrity(platform, version, installOptions, options.signal);
      artifact = retargetServerArtifact(base, version, integrity);
    }
  } catch (error) {
    if (error instanceof RuntimeCacheUnavailable) throw new RuntimeStartupUnavailable(error.phase, error.message, { cause: error });
    const message = `runtime-unavailable: invalid managed runtime installation for ${platform}. Reinstall the task package and its pinned pi-better-server dependency together. ${String(error)}`;
    if (["ENOENT", "MODULE_NOT_FOUND"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw new RuntimeStartupUnavailable("runtime-installation", message, { cause: error });
    }
    throw new Error(message, { cause: error });
  }
  const socketPath = socketPathFor(root.serverDir);
  const alternateBuild = active || process.env.PI_SERVER_NODE_VERSION ? undefined : (version: string) =>
    version === PINNED_NODE_VERSION ? base.build : versions.some(candidate => candidate === version) ? readArtifact(directory, platform, version).build : undefined;
  const query = () => runtimeStatus(socketPath, root.agentDir, artifact, Math.min(timeoutMs, 2000), alternateBuild);
  try { return await query(); }
  catch (error) {
    if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  const recovered = await waitForRuntimeOwner(root.serverDir, query, timeoutMs, options.signal);
  if (recovered !== undefined) return recovered;
  let runtime;
  try { runtime = await stageLocalRuntime({ artifact, agentDir: root.agentDir, installRoot: options.installRoot, signal: options.signal, onProgress: options.onProgress, offline: options.offline }); }
  catch (error) {
    const guidance = error instanceof Error && error.message.startsWith("permission:") ? "" : " Connect to the network to cache the pinned runtime, or repair the reported corrupt cache.";
    const message = `runtime-unavailable: ${String(error)}.${guidance} No fallback manager was started.`;
    if (error instanceof RuntimeCacheUnavailable) throw new RuntimeStartupUnavailable(error.phase, message, { cause: error });
    throw new Error(message, { cause: error });
  }
  options.signal?.throwIfAborted();
  const logPath = join(root.serverDir, "daemon.log");
  if (process.platform === "win32" && lstatSync(logPath, { throwIfNoEntry: false })) checkWindowsFile(logPath);
  const fd = openSync(logPath, "a", 0o600);
  try {
    const env: NodeJS.ProcessEnv = { ...managedNodeLaunch().env, PI_SERVER_DIR: root.serverDir, PI_CODING_AGENT_DIR: root.agentDir, PI_SERVER_AGENT: "pi" };
    for (const key of ["PI_SERVER_ACTIVATION_ID", "PI_SERVER_ROLLBACK_OPERATION_ID", "PI_SERVER_ROLLBACK_PERMIT"]) delete env[key];
    const child = spawn(runtime.node, [runtime.entrypoint, "--agent", "pi"], { cwd: root.serverDir, env, detached: true, windowsHide: true, stdio: ["ignore", fd, fd] });
    child.on("error", () => undefined); child.unref();
  } finally { closeSync(fd); }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    options.signal?.throwIfAborted();
    try {
      const status = await query();
      if (process.platform === "win32") reportWindowsRuntimeRoot(runtime.installRoot, options.installRoot ?? process.env.PI_SERVER_RUNTIME_ROOT);
      return status;
    }
    catch (error) { if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    await delay(50, undefined, { signal: options.signal });
  }
  throw new Error(`runtime-unavailable: startup timed out; inspect ${join(root.serverDir, "daemon.log")}; owner was not replaced`);
}

/** Wait for the current owner to listen or release ownership; never replace it. */
export async function waitForRuntimeOwner(serverDir: string, query: () => Promise<any>, timeoutMs: number, signal?: AbortSignal): Promise<any | undefined> {
  // A draining owner can outlive its listening socket. Wait for it rather than
  // treating the handoff window as failure or starting a competing writer.
  const ownerDeadline = Date.now() + timeoutMs;
  if (process.platform === "win32") checkWindowsContents(serverDir, ["daemon-owner"]);
  let backoff = 100;
  for (;;) {
    const owner = inspectDaemonOwner(serverDir);
    if (owner.status === "ambiguous") throw new Error(`runtime-unhealthy: existing ambiguous owner at ${serverDir}; no replacement was started`);
    if (owner.status !== "live") return undefined;
    signal?.throwIfAborted();
    if (Date.now() >= ownerDeadline) throw new Error("runtime-unavailable: reconnect deadline exceeded waiting for existing live owner");
    await delay(Math.min(backoff, ownerDeadline - Date.now()), undefined, { signal });
    backoff = Math.min(1000, backoff * 2);
    try { return await query(); }
    catch (error) { if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
  }
}
