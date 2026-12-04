import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { windowsSystemRoot } from "../runtime/windows-native.ts";
import { digest, nodeDistribution, validateStaged } from "../../scripts/private-runtime/format.ts";
import { decodeServerArtifact } from "./artifact.ts";
import { download, type StageRuntimeOptions } from "./install.ts";
import type { StagedRuntime } from "./managed-types.ts";

const execute = promisify(execFile);
const windows = process.platform === "win32";

function checkDirectory(path: string, create: boolean): boolean {
  const parent = dirname(path);
  if (parent !== path && !checkDirectory(parent, create)) return false;
  let stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    stat = lstatSync(path);
  }
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`permission: unsafe directory ${path}`);
  if (process.getuid && (stat.uid !== 0 && stat.uid !== process.getuid() || (stat.mode & 0o022) && !(stat.mode & 0o1000))) {
    throw new Error(`permission: unsafe directory ownership or write access at ${path}`);
  }
  return true;
}

// File modes do not describe Windows access. Inspect the profile and installation ancestors
// before trusting cached code or creating a scratch directory that inherits their permissions.
async function checkWindowsRoot(root: string, systemRoot: string, signal?: AbortSignal) {
  const profile = realpathSync(userInfo().homedir);
  const within = relative(profile, root);
  if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw new Error("permission: install the Windows runtime inside the current user's profile");
  }
  const script = `
$ErrorActionPreference = 'Stop'
$trusted = @([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
$path = $env:PI_INSTALL_ROOT
while ($true) {
  if ([IO.Directory]::Exists($path)) {
    $acl = [IO.Directory]::GetAccessControl($path)
    if ($trusted -notcontains $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value) { throw "untrusted owner at $path" }
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights.value__ -band 0xD0156) -and
          $trusted -notcontains $rule.IdentityReference.Value -and $rule.IdentityReference.Value -ne 'S-1-3-0') { throw "untrusted write access at $path" }
    }
  }
  if ($path -eq $env:PI_INSTALL_PROFILE) { break }
  $path = [IO.Path]::GetDirectoryName($path)
  if (-not $path) { throw "installation path left the user profile" }
}`;
  const check = execute(join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: { SystemRoot: systemRoot, USERPROFILE: profile, TEMP: join(profile, "AppData/Local/Temp"), PI_INSTALL_ROOT: root, PI_INSTALL_PROFILE: profile },
      signal, windowsHide: true, timeout: 45_000,
    });
  check.child.stdin?.end();
  await check.catch(cause => {
    throw new Error(`permission: could not verify Windows runtime directory ownership: ${cause.stderr || cause.signal || cause.code}`, { cause });
  });
}

export async function stageLocalRuntime(options: Omit<StageRuntimeOptions, "run" | "installRoot"> & { installRoot: string }): Promise<StagedRuntime> {
  const { artifact, signal, onProgress } = options;
  signal?.throwIfAborted();
  const payload = decodeServerArtifact(artifact);
  onProgress?.("probe");
  if (process.env.PI_SERVER_COMMAND) throw new Error("Runtime staging: explicit PI_SERVER_COMMAND opts out of managed installation");
  if (artifact.build.platform !== `${process.platform}-${process.arch}`) throw new Error("Runtime staging: artifact platform does not match target");
  const root = resolve(options.installRoot);
  if (!isAbsolute(options.installRoot) || root === parse(root).root || root.toLowerCase().split(sep).includes("node_modules") || /[\0\r\n]/.test(root)) throw new Error("Runtime staging: unsafe install root");
  const systemRoot = windows ? windowsSystemRoot() : undefined;
  if (systemRoot) await checkWindowsRoot(root, systemRoot, signal);
  checkDirectory(root, true);
  if (realpathSync(root) !== root || (process.getuid && lstatSync(root).uid !== process.getuid())) throw new Error("permission: unsafe install root");
  const distribution = nodeDistribution(artifact.build.platform);
  const finalRoot = join(root, "releases", artifact.build.contentId);
  const work = mkdtempSync(join(root, ".stage-"));
  const node = join(work, distribution.nodePath);
  // The installer cooperatively cancels at its publication boundary and releases its own lock.
  const cancel = () => writeFileSync(join(work, "cancel"), "");
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const reuse = checkDirectory(finalRoot, false);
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
      if (options.offline) throw new Error(`Offline cache miss: connect once to install the pinned runtime at ${finalRoot}`);
      onProgress?.("node-download");
      const archive = join(work, "node.archive");
      writeFileSync(archive, await download(distribution.url, `sha256-${distribution.archiveSha256}`, signal));
      // The entire official distribution is pinned before passing it to the system extractor.
      // Extract into an empty, private directory using tar's default path and link protections.
      const tar = systemRoot ? join(systemRoot, "System32", "tar.exe") : "/usr/bin/tar";
      await execute(tar, ["-xf", archive], { cwd: work, signal, timeout: 120_000, windowsHide: true,
        env: systemRoot ? { SystemRoot: systemRoot } : { PATH: "/usr/bin:/bin" } });
      renameSync(join(work, distribution.directory), join(work, "node"));
    }
    if (!lstatSync(node).isFile() || digest(readFileSync(node)) !== distribution.executableSha256) throw new Error("Node executable integrity mismatch");
    chmodSync(node, 0o700);
    signal?.throwIfAborted();
    if (!reuse) onProgress?.("dependencies");
    const home = join(work, "home");
    const env = { HOME: home, ...(systemRoot ? { SystemRoot: systemRoot, USERPROFILE: home, TEMP: work, TMP: work } : {}),
      PATH: dirname(node) };
    const result = await execute(node, [join(work, "installer.ts"), work, root, sha, reuse ? "reuse-only" : "online", artifact.build.contentId, "--caller-cleans"],
      { cwd: work, env, windowsHide: true, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    signal?.throwIfAborted();
    const runtime = validateStaged(JSON.parse(result.stdout));
    if (runtime.root !== finalRoot) throw new Error("Runtime staging: unexpected published identity");
    onProgress?.("staged");
    return runtime;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}
