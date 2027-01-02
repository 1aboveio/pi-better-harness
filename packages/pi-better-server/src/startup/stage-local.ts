import { execFile, spawn } from "node:child_process";
import { accessSync, chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { checkWindowsContents, checkWindowsExecuteAccess, ensureWindowsCodeDirectory, ensureWindowsDirectory } from "../runtime/windows-directory.ts";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { windowsSystemRoot } from "../runtime/windows-native.ts";
import { digest, isSupportedManagedNode, knownNodeIntegrity, localStageIdentity, managedNodeDownload, nodeDistribution, validateStaged, type ArtifactPayload } from "../../scripts/private-runtime/format.ts";
import { decodeServerArtifact } from "./artifact.ts";
import { download, MAX_DOWNLOAD_BYTES, type StageRuntimeOptions } from "./install.ts";
import type { RuntimePlatform, ServerBuild, StagedRuntime } from "./managed-types.ts";

const execute = promisify(execFile);
const windows = process.platform === "win32";

export class RuntimeDirectoryError extends Error {
  readonly reason: "invalid-root" | "unsafe-object" | "unsafe-ownership";
  readonly path?: string;
  constructor(reason: RuntimeDirectoryError["reason"], message: string, path?: string) {
    super(message);
    this.reason = reason;
    this.path = path;
  }
}

export function checkDirectory(path: string, create: boolean): boolean {
  const parent = dirname(path);
  if (parent !== path && !checkDirectory(parent, create)) return false;
  let stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    stat = lstatSync(path);
  }
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new RuntimeDirectoryError("unsafe-object", `permission: unsafe directory ${path}`, path);
  if (process.getuid && (stat.uid !== 0 && stat.uid !== process.getuid() || (stat.mode & 0o022) && !(stat.mode & 0o1000))) {
    throw new RuntimeDirectoryError("unsafe-ownership", `permission: unsafe directory ownership or write access at ${path}`, path);
  }
  return true;
}

type LocalRoot = { installRoot: string; agentDir?: string } | { agentDir: string; installRoot?: string };

export class RuntimeCacheUnavailable extends Error {
  readonly phase: "runtime-cache-root" | "runtime-cache-miss" | "runtime-node-download";
  constructor(phase: RuntimeCacheUnavailable["phase"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.phase = phase;
  }
}

export function checkLocalRuntimeRoot(path: string, create = false): string | undefined {
  const root = resolve(path);
  if (!isAbsolute(path) || root === parse(root).root || root.toLowerCase().split(sep).includes("node_modules") || /[\0\r\n]/.test(root))
    throw new RuntimeDirectoryError("invalid-root", "permission: unsafe install root; supply an absolute, dedicated runtime directory");
  if (windows) ensureWindowsCodeDirectory(path, create);
  else if (!checkDirectory(root, create)) return undefined;
  if (realpathSync(root) !== root || (process.getuid && lstatSync(root).uid !== process.getuid()))
    throw new RuntimeDirectoryError("unsafe-ownership", "permission: unsafe install root", root);
  return root;
}

export function probeWindowsRuntimeLayout(root: string, locks: string, releases: string, onCleanupError?: () => void) {
  // Exercise the directory operations used to lock and publish a build.
  let probe = mkdtempSync(join(root, ".probe-"));
  let failed = false;
  try {
    const file = join(probe, "check.exe");
    writeFileSync(file, "Pi runtime directory probe\n", { flag: "wx" });
    checkWindowsExecuteAccess(file);
    for (const parent of [locks, releases]) {
      const target = join(parent, basename(probe));
      renameSync(probe, target);
      probe = target;
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { rmSync(probe, { recursive: true, maxRetries: 3 }); }
    catch (error) {
      if (!failed) throw error;
      onCleanupError?.();
    }
  }
}

function prepareRoot(path: string): string {
  const root = checkLocalRuntimeRoot(path, true)!;
  if (windows) {
    const locks = join(root, "locks"), releases = join(root, "releases");
    ensureWindowsDirectory(locks);
    ensureWindowsDirectory(releases);
    probeWindowsRuntimeLayout(root, locks, releases);
  }
  return root;
}

export function localRuntimeRootCandidates(agentDir: string) {
  const legacy = join(agentDir, "managed-runtime");
  if (!windows) return [{ role: "agent-cache", path: legacy }];
  const local = process.env.LOCALAPPDATA;
  const localBase = local && isAbsolute(local) ? local : undefined;
  const candidates = [
    { role: "configured-cache", path: process.env.PI_SERVER_RUNTIME_ROOT },
    { role: "existing-agent-cache", path: existsSync(legacy) ? legacy : undefined },
    { role: "local-app-data-cache", path: localBase ? join(localBase, "PiBetter", "managed-runtime") : undefined },
    { role: "agent-cache", path: legacy },
    { role: "programs-cache", path: localBase ? join(localBase, "Programs", "PiBetter", "managed-runtime") : undefined },
  ];
  const seen = new Set<string>();
  return candidates.flatMap(({ role, path }) => {
    if (!path || seen.has(path)) return [];
    seen.add(path);
    return [{ role, path }];
  });
}

export function prepareLocalRuntimeRoot(options: LocalRoot): string {
  if (options.installRoot !== undefined) return prepareRoot(options.installRoot);
  if (!windows) return prepareRoot(join(options.agentDir!, "managed-runtime"));
  const failures: Error[] = [];
  for (const { path } of localRuntimeRootCandidates(options.agentDir!)) {
    try { return prepareRoot(path); }
    catch (cause) { failures.push(new Error(`${path}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })); }
  }
  throw new RuntimeCacheUnavailable("runtime-cache-root", `permission: no usable Windows runtime root. ${failures.map(error => error.message).join("\n")}\nSet PI_SERVER_RUNTIME_ROOT to an approved private directory before starting pi.`, { cause: failures });
}

function nodeArchivePath(root: string, distribution: ReturnType<typeof nodeDistribution>): string {
  const extension = basename(distribution.url).slice(distribution.directory.length);
  return join(root, `${distribution.directory}-${distribution.archiveSha256}${extension}`);
}

function readCachedNodeArchive(root: string, distribution: ReturnType<typeof nodeDistribution>): Buffer | undefined {
  const path = nodeArchivePath(root, distribution);
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry?.isFile()) return;
    const fd = openSync(path, constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_DOWNLOAD_BYTES) return;
      // Bound reads even if the cache entry changes while open. Verify the exact bytes sent to tar.
      const bytes = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const length = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (length === 0) return;
        offset += length;
      }
      if (fstatSync(fd).size === bytes.length && digest(bytes) === distribution.archiveSha256) return bytes;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (!["ENOENT", "EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

export function selectLocalNodeVersion(platform: RuntimePlatform, versions: readonly string[], options: LocalRoot, activeVersion?: string, fallback = versions[0]!): string {
  const requested = process.env.PI_SERVER_NODE_VERSION;
  if (requested !== undefined && !isSupportedManagedNode(requested)) {
    throw new Error(`Unsupported PI_SERVER_NODE_VERSION ${JSON.stringify(requested)} for ${platform}; use a stable Node 22.19.0 or newer.`);
  }
  if (requested) return requested;
  if (isSupportedManagedNode(activeVersion)) return activeVersion;

  const roots = options.installRoot ? [options.installRoot] : localRuntimeRootCandidates(options.agentDir!).map(candidate => candidate.path!);
  const host = process.versions.node;
  const preferred = versions.includes(host) ? [host, ...versions.filter(version => version !== host)] : versions;
  for (const root of roots) {
    for (const version of preferred) {
      if (lstatSync(nodeArchivePath(root, nodeDistribution(platform, version)), { throwIfNoEntry: false })?.isFile()) return version;
    }
  }
  return fallback;
}

function localExtractor(systemRoot?: string) {
  if (systemRoot) return { tar: join(systemRoot, "System32", "tar.exe"), env: { SystemRoot: systemRoot } };
  // npm prepends package binaries. Keep them and cwd-relative entries out of both tar and its gzip lookup.
  const dirs = (process.env.PATH ?? "/usr/bin:/bin").split(":")
    .filter(dir => isAbsolute(dir) && !dir.split("/").includes("node_modules"));
  for (const dir of dirs) {
    const tar = join(dir, "tar");
    try {
      accessSync(tar, constants.X_OK);
      if (statSync(tar).isFile()) return { tar, env: { PATH: dirs.join(":") } };
    } catch { /* Try the next PATH entry. */ }
  }
  throw new Error("Runtime staging: no executable tar found on PATH");
}

/** Resolve an official archive once, before committing its hashes to a new build. */
export async function resolveNodeIntegrity(platform: RuntimePlatform, version: string, options?: LocalRoot, signal?: AbortSignal): Promise<ServerBuild["nodeIntegrity"]> {
  const paths = managedNodeDownload(platform, version);
  if (knownNodeIntegrity(platform, version)) return undefined;
  const filename = basename(paths.url);
  const checksums = new URL("SHASUMS256.txt", paths.url);
  const response = await fetch(checksums, { redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) });
  if (!response.ok) throw new Error(`Node ${version} checksums: HTTP ${response.status} from ${checksums}`);
  const archiveSha256 = (await response.text()).split("\n").map(line => line.trim().split(/\s+/))
    .find(([hash, file]) => file === filename && /^[a-f0-9]{64}$/.test(hash ?? ""))?.[0];
  if (!archiveSha256) throw new Error(`Node ${version} checksums: no official digest for ${filename}`);
  const root = options && prepareLocalRuntimeRoot(options);
  const work = mkdtempSync(join(root ?? tmpdir(), ".node-download-"));
  try {
    const archive = join(work, "node.archive");
    const cachePath = root && nodeArchivePath(root, { ...paths, archiveSha256, executableSha256: "" });
    const cached = root && readCachedNodeArchive(root, { ...paths, archiveSha256, executableSha256: "" });
    const bytes = cached || await download(paths.url, `sha256-${archiveSha256}`, signal);
    writeFileSync(archive, bytes, { mode: 0o600 });
    const { tar, env } = localExtractor(windows ? windowsSystemRoot() : undefined);
    const { stdout } = await execute(tar, ["-xOf", archive, paths.executable], { env, signal, encoding: "buffer", maxBuffer: MAX_DOWNLOAD_BYTES, timeout: 30_000, windowsHide: true });
    if (!stdout.length) throw new Error(`Node ${version} archive has no executable for ${platform}`);
    if (cachePath) cacheVerifiedArchive(archive, cachePath);
    return { archiveSha256, executableSha256: digest(stdout) };
  } finally { rmSync(work, { recursive: true, force: true, maxRetries: 3 }); }
}

function cacheVerifiedArchive(source: string, destination: string): void {
  try { linkSync(source, destination); }
  catch (error) {
    if (!["EEXIST", "ENOTSUP", "EPERM", "EACCES", "EMLINK"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

async function prepareLocalNpm(payload: ArtifactPayload, work: string, bundledNpm: string, cwd?: string, signal?: AbortSignal) {
  const hostNpm = join(dirname(process.execPath), windows ? "node_modules/npm/bin/npm-cli.js" : "npm");
  const resolved = existsSync(hostNpm) ? realpathSync(hostNpm) : undefined;
  const cli = resolved && basename(resolved) === "npm-cli.js" ? resolved : bundledNpm;
  const helper = join(work, "npm-network.mjs");
  for (const [source, destination] of [["src/startup/npm-network.mjs", helper],
    ["scripts/private-runtime/package-lock.json", join(work, "npm-lock.json")]] as const) {
    const file = payload.files.find(entry => entry.path === source);
    if (!file) throw new Error(`Runtime staging: missing ${source} in Server package`);
    writeFileSync(destination, Buffer.from(file.data, "base64"), { mode: 0o600, flag: "wx" });
  }
  // Keep the original cwd and environment for npmrc path and variable expansion.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(NODE_OPTIONS|NODE_PATH|NODE_CHANNEL_FD|NODE_DEBUG|NODE_TLS_REJECT_UNAUTHORIZED)$/i.test(key)) delete env[key];
  }
  let result: { offline?: boolean; registry?: string; error?: string };
  try {
    const { stdout } = await execute(process.execPath, [helper, cli, bundledNpm, String(MAX_DOWNLOAD_BYTES)], {
      cwd, env, windowsHide: true, encoding: "utf8", signal, timeout: 240_000, maxBuffer: 64 * 1024,
    });
    result = JSON.parse(stdout);
  } catch {
    signal?.throwIfAborted();
    throw new Error("Runtime staging: cannot prepare npm dependencies. Check the npm configuration and network.");
  }
  if (result.offline) return { mode: "offline" };
  if (result.registry) return { mode: "online", registry: result.registry };
  const messages: Record<string, string> = {
    registry: "npm registry must be an HTTP(S) URL without credentials, query or fragment.",
    insecure: "npm registry authentication requires HTTPS.",
    ca: "npm TLS verification failed. Check the certificate and npm cafile.",
    redirect: "npm registry redirect refused. Configure the final registry URL.",
    integrity: "npm archive integrity mismatch. Check the mirror against the locked package.",
    401: "npm registry authentication failed (401). Check the scoped npm credentials.",
    403: "npm registry denied access (403). Check read access to the package.",
    404: "npm archive missing (404). Check the mirror path and package version.",
    407: "npm proxy authentication failed (407). Check the proxy credentials.",
  };
  throw new Error(`Runtime staging: ${messages[result.error ?? ""] ?? "npm download failed. Check the registry, CA and proxy settings."}`);
}

function stageIdentity(path: string): string | undefined {
  if (!windows) return localStageIdentity(path);
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat?.isDirectory() && !stat.isSymbolicLink()) return `${stat.dev}:${stat.ino}`;
}

async function removeLocalStage(work: string, identity: string, installerCleans: boolean) {
  // An exited Windows executable or scanner can still hold a sharing lock.
  // Recheck the directory between attempts as a failed removal can be partial.
  const delays = [100, 200, 400, 800, 1_600, 1_600, 1_600];
  for (let attempt = 0; ; attempt++) {
    try {
      if (stageIdentity(work) !== identity) return;
      // A remaining PID marker means the POSIX installer did not relinquish its stage.
      if (installerCleans && lstatSync(join(work, "installer.pid"), { throwIfNoEntry: false })) return;
      rmSync(work, { recursive: true, force: true });
      return;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      const retryable = code === "EACCES" ? windows : ["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"].includes(code ?? "");
      if (!retryable || attempt >= delays.length) throw error;
      await delay(delays[attempt]);
    }
  }
}

// execFile cannot detach. On POSIX, give the installer its own session so a
// closing terminal cannot stop it before it releases its lock and stage.
function startInstaller(node: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  const child = spawn(node, args, { ...options, detached: !windows, windowsHide: true, stdio: "pipe" });
  const result = new Promise<string>((resolve, reject) => {
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve(stdout);
      else reject(Object.assign(new Error(`Command failed: ${[node, ...args].join(" ")}\n${stderr}`), { code, signal, stdout, stderr }));
    });
  });
  return { child, result };
}

export async function stageLocalRuntime(options: Omit<StageRuntimeOptions, "run" | "installRoot"> & LocalRoot & { npmConfigCwd?: string }): Promise<StagedRuntime> {
  const { artifact, signal, onProgress } = options;
  signal?.throwIfAborted();
  const payload = decodeServerArtifact(artifact);
  onProgress?.("probe");
  if (process.env.PI_SERVER_COMMAND) throw new Error("Runtime staging: explicit PI_SERVER_COMMAND opts out of managed installation");
  if (artifact.build.platform !== `${process.platform}-${process.arch}`) throw new Error("Runtime staging: artifact platform does not match target");
  const root = prepareLocalRuntimeRoot(options);
  const systemRoot = windows ? windowsSystemRoot() : undefined;
  const distribution = nodeDistribution(artifact.build.platform, artifact.build.nodeVersion, artifact.build.nodeIntegrity);
  const finalRoot = join(root, "releases", artifact.build.contentId);
  const work = mkdtempSync(join(root, ".stage-"));
  const workIdentity = stageIdentity(work);
  if (!workIdentity) throw new RuntimeDirectoryError("unsafe-ownership", "permission: unsafe private stage", work);
  let installerCleans = false;
  let failed = false;
  let runtime: StagedRuntime;
  const node = join(work, distribution.nodePath);
  // The installer cooperatively cancels at its publication boundary and releases its own lock.
  const cancel = () => {
    if (stageIdentity(work) !== workIdentity) return;
    try { writeFileSync(join(work, "cancel"), ""); }
    catch (error) {
      // The installer can finish removing the stage before its caller sees child exit.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const reuse = checkDirectory(finalRoot, false);
    if (windows && reuse) {
      ensureWindowsDirectory(finalRoot, false);
      checkWindowsContents(finalRoot);
    }
    const archivePath = join(work, "artifact.gz");
    let sha = artifact.sha256;
    const cached = join(finalRoot, "artifact.gz");
    const cachedStat = reuse && lstatSync(cached, { throwIfNoEntry: false });
    if (cachedStat) {
      if (!cachedStat.isFile() || cachedStat.size > 32 * 1024 * 1024) throw new Error("corrupt cache: unsafe runtime archive");
      const bytes = readFileSync(cached);
      // Accept an older gzip encoding only if the authenticated payload is the requested build.
      sha = digest(bytes);
      decodeServerArtifact({ build: artifact.build, bytes, sha256: sha });
      writeFileSync(archivePath, bytes);
    } else {
      writeFileSync(archivePath, artifact.bytes);
    }
    for (const name of ["installer.ts", "format.ts"]) {
      const file = payload.files.find(entry => entry.path === `scripts/private-runtime/${name}`)!;
      writeFileSync(join(work, name), Buffer.from(file.data, "base64"));
    }
    onProgress?.("verifying");
    if (reuse) {
      const cachedNode = join(finalRoot, distribution.nodePath);
      if (!checkDirectory(dirname(cachedNode), false) || !lstatSync(cachedNode).isFile()) throw new Error("corrupt cache: expected regular Node executable");
      mkdirSync(dirname(node), { recursive: true, mode: 0o700 });
      copyFileSync(cachedNode, node);
    } else {
      if (options.offline) throw new RuntimeCacheUnavailable("runtime-cache-miss", `Offline cache miss: connect once to install the pinned runtime at ${finalRoot}`);
      const archive = join(work, "node.archive");
      let bytes = readCachedNodeArchive(root, distribution);
      if (!bytes) {
        onProgress?.("node-download");
        bytes = await download(distribution.url, `sha256-${distribution.archiveSha256}`, signal).catch(error => {
          signal?.throwIfAborted();
          // Fetch keeps the transport code on its cause. HTTP, TLS and integrity errors stay fatal.
          const code = error?.cause?.code;
          if (error?.name === "TimeoutError" || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) {
            throw new RuntimeCacheUnavailable("runtime-node-download", `Node ${artifact.build.nodeVersion} download failed (${code ?? error.name}) from ${distribution.url}: ${error.message}`, { cause: error });
          }
          throw error;
        });
      }
      writeFileSync(archive, bytes, { mode: 0o600 });
      // The entire official distribution is pinned before passing it to the system extractor.
      // Extract into an empty, private directory using tar's default path and link protections.
      const { tar, env } = localExtractor(systemRoot);
      await execute(tar, ["-xf", archive], { cwd: work, env, signal, timeout: 120_000, windowsHide: true });
      renameSync(join(work, distribution.directory), join(work, "node"));
    }
    if (!lstatSync(node).isFile() || digest(readFileSync(node)) !== distribution.executableSha256) throw new Error("Node executable integrity mismatch");
    if (!reuse) {
      // Publish only complete verified bytes. Other installers may have cached them already.
      cacheVerifiedArchive(join(work, "node.archive"), nodeArchivePath(root, distribution));
    }
    chmodSync(node, 0o700);
    signal?.throwIfAborted();
    if (!reuse) onProgress?.("dependencies");
    const home = join(work, "home");
    const env = { HOME: home, ...(systemRoot ? { SystemRoot: systemRoot, USERPROFILE: home, TEMP: work, TMP: work } : {}),
      PATH: dirname(node) };
    // A POSIX installer can unlink its own executable and outlive this caller.
    const handoff = windows ? [] : ["--clean-local-stage", workIdentity, ...(reuse ? [String(process.pid)] : [])];
    // Verification owns no lock or npm child, so this caller can still clean up after it crashes.
    installerCleans = !windows && !reuse;
    const installation = startInstaller(node, [join(work, "installer.ts"), work, root, sha, reuse ? "reuse-only" : "local", artifact.build.contentId, "--caller-cleans", ...handoff],
      { cwd: work, env });
    let preparationError: unknown;
    if (!reuse) {
      const { stdin, stderr } = installation.child;
      const closed = new AbortController();
      installation.child.once("exit", () => closed.abort());
      stdin.on("error", () => {}); // Installer exit is reported by execFile.
      const lines = createInterface({ input: stderr });
      lines.on("line", async line => {
        if (line !== "prepare-local-npm") return;
        lines.close();
        stderr.resume(); // Keep draining installer diagnostics after the handshake.
        const stop = signal ? AbortSignal.any([closed.signal, signal]) : closed.signal;
        try {
          const plan = await prepareLocalNpm(payload, work, join(work, distribution.npmPath), options.npmConfigCwd, stop);
          stdin.end(JSON.stringify(plan));
        } catch (error) {
          preparationError = error;
          stdin.end();
        }
      });
    }
    const stdout = await installation.result.catch(error => {
      if (preparationError) throw preparationError;
      if (windows && ["EPERM", "EACCES"].includes(error.code)) {
        throw new Error(`permission: Windows refused to start the verified runtime in ${root}: ${error.message}`, { cause: error });
      }
      throw error;
    });
    signal?.throwIfAborted();
    runtime = validateStaged(JSON.parse(stdout));
    if (runtime.root !== finalRoot) throw new Error("Runtime staging: unexpected published identity");
    onProgress?.("staged");
  } catch (error) {
    failed = true;
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    try { await removeLocalStage(work, workIdentity, installerCleans); }
    catch (error) {
      if (!failed && !signal?.aborted) throw error;
      process.emitWarning(`Runtime staging could not remove ${work}: ${error instanceof Error ? error.message : String(error)}`,
        { code: "PI_RUNTIME_STAGE_CLEANUP" });
    }
  }
  signal?.throwIfAborted();
  return runtime;
}
