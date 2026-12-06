import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { decodeServerArchive } from "../../packages/pi-better-server/src/startup/artifact.ts";
import { digest, nodeDistribution, PINNED_NODE_VERSION, stable, validateBuild } from "../../packages/pi-better-server/scripts/private-runtime/format.ts";

// Build input is the strict installer's verified runtime.root, after its pinned
// npm ci --ignore-scripts and import check. The Node distribution may be removed.
// Both output paths must be new, with existing caller-controlled parents. The
// fixture supplies the trusted manifest pin, verifies Node separately, and owns
// Windows ACL admission. These commands expect stable, caller-controlled inputs.
// For a relocated verifier, preserve the paths of the two imports above, the
// Server package.json, and the private-runtime package.json and package-lock.json.
const platform = "win32-x64";
const nodePin = { version: PINNED_NODE_VERSION, executableSha256: nodeDistribution(platform).executableSha256 };
const server = new URL("../../packages/pi-better-server/", import.meta.url);
const privateRuntime = "scripts/private-runtime";
const lockfile = `${privateRuntime}/package-lock.json`;
const manifestFile = "manifest.json";
const strictOnly = new Set(["node", "artifact.gz", "runtime.json", "integrity.json"]);
const closureRoots = ["managed-build.json", "node_modules", "package.json", "scripts", "src"];
const nativeFiles = [
  "node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node",
  "node_modules/@earendil-works/pi-tui/native/win32/prebuilds/win32-x64/win32-platform.node",
];
const sha256 = /^[a-f0-9]{64}$/;
const json = path => JSON.parse(readFileSync(path, "utf8"));
const windows = process.platform === "win32";

function plain(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile()) || (stat.isFile() && stat.nlink !== 1)) {
    throw new Error(`Unsafe file type, link, or reparse point: ${path}`);
  }
  return stat;
}

function safeName(name) {
  if (/[<>:"/\\|?*\x00-\x1f\x7f]|[ .]$/.test(name)
    || /^(?:con|prn|aux|nul|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(name)) {
    throw new Error(`Ambiguous Windows name: ${name}`);
  }
}

function checkDirectory(path, scanTree = false, strictInput = false) {
  if (!plain(path).isDirectory()) throw new Error(`Expected a directory: ${path}`);
  const canonical = realpathSync.native(path);
  if (windows ? canonical.toLowerCase() !== path.toLowerCase() : canonical !== path) {
    throw new Error(`Expected a canonical directory without reparse points: ${path}`);
  }
  if (!windows) return;
  if (!/^[a-z]:\\/i.test(path)) throw new Error(`Expected a local drive path: ${path}`);

  // libuv lstat identifies symlinks and junctions. Inspect the raw Windows
  // ReparsePoint attribute as well, before descending into any directory.
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    function Check($item) {
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Reparse point: $($item.FullName)"
      }
    }
    function Walk($dir, $skipNode) {
      foreach ($item in $dir.EnumerateFileSystemInfos()) {
        Check $item
        if ($item -is [IO.DirectoryInfo]) {
          if ($skipNode -and $item.Name -ceq 'node') {
            Check ([IO.FileInfo]::new([IO.Path]::Combine($item.FullName, 'node.exe')))
          } else { Walk $item $false }
        }
      }
    }
    try {
      $root = [IO.DirectoryInfo]::new($env:PI_C1_ROOT)
      $chain = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
      for ($dir = $root; $null -ne $dir; $dir = $dir.Parent) { $chain.Push($dir) }
      foreach ($dir in $chain) { Check $dir }
      if ($env:PI_C1_SCAN -eq '1') { Walk $root ($env:PI_C1_STRICT -eq '1') }
    } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
  `;
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error("C1 requires Windows SystemRoot");
  const scan = spawnSync(join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], { env: { SystemRoot: systemRoot, PI_C1_ROOT: path, PI_C1_SCAN: scanTree ? "1" : "0", PI_C1_STRICT: strictInput ? "1" : "0" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 120_000 });
  if (scan.status !== 0) {
    throw new Error(`Windows attribute check failed for ${path}: ${scan.error?.message || scan.stderr.trim() || scan.signal || scan.status}`);
  }
}

function fileBytes(path, stat = plain(path)) {
  if (!stat.isFile() || stat.size > 128 * 1024 * 1024) throw new Error(`Expected a bounded regular file: ${path}`);
  return readFileSync(path);
}

function inventory(root, excluded) {
  const entries = new Map();
  function walk(dir) {
    const names = new Set();
    for (const name of readdirSync(join(root, dir)).sort()) {
      safeName(name);
      const key = name.toUpperCase();
      if (names.has(key)) throw new Error(`Case collision: ${join(dir, name)}`);
      names.add(key);
      if (!dir && excluded.has(name)) continue;
      const path = dir ? `${dir}/${name}` : name;
      const full = join(root, path);
      const stat = plain(full);
      if (stat.isDirectory()) {
        entries.set(path, null);
        walk(path);
      } else {
        entries.set(path, digest(fileBytes(full, stat)));
      }
    }
  }
  walk("");
  return entries;
}

function describe(root, entries) {
  if (stable([...entries.keys()].filter(path => !path.includes("/"))) !== stable(closureRoots)) {
    throw new Error("Unexpected C1 closure root entries");
  }
  function requireFile(path) {
    if (!entries.get(path)) throw new Error(`Missing C1 closure file: ${path}`);
    return join(root, path);
  }
  const build = validateBuild(json(requireFile("managed-build.json")));
  const pkg = json(requireFile("package.json"));
  const lock = json(requireFile(lockfile));
  if (build.platform !== platform || pkg.name !== "pi-better-server" || pkg.version !== build.serverVersion
    || build.serverVersion !== json(new URL("package.json", server)).version || pkg.type !== "module"
    || digest(stable(lock)) !== build.dependencyLockDigest
    || stable(lock) !== stable(json(new URL(lockfile, server)))
    || build.piSdkVersion !== lock.packages[""].dependencies["@earendil-works/pi-coding-agent"]
    || stable(json(requireFile(`${privateRuntime}/package.json`))) !== stable(json(new URL(`${privateRuntime}/package.json`, server)))) {
    throw new Error("C1 build, Server, or dependency pin mismatch");
  }
  requireFile("src/cli.ts");
  requireFile("src/server.ts");

  const installed = json(requireFile("node_modules/.package-lock.json"));
  const applicable = Object.entries(lock.packages).filter(([path, pin]) => path
    && (!pin.os || pin.os.includes("win32")) && (!pin.cpu || pin.cpu.includes("x64")));
  if (installed.lockfileVersion !== 3 || stable(Object.keys(installed.packages).sort()) !== stable(applicable.map(([path]) => path).sort())) {
    throw new Error("C1 installed lock does not match the Windows x64 dependency set");
  }
  for (const [path, pin] of applicable) {
    const receipt = installed.packages[path];
    if (receipt.version !== pin.version || receipt.integrity !== pin.integrity || receipt.resolved !== pin.resolved
      || json(requireFile(`${path}/package.json`)).version !== pin.version) throw new Error(`C1 dependency pin mismatch: ${path}`);
  }
  for (const path of nativeFiles) {
    const bytes = fileBytes(requireFile(path));
    const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : 0;
    if (bytes[0] !== 0x4d || bytes[1] !== 0x5a || pe < 64 || pe + 6 > bytes.length
      || bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664) {
      throw new Error(`Expected a Windows x64 PE native resource: ${path}`);
    }
  }
  return Buffer.from(`${stable({ format: 1, build, node: nodePin, entries: Object.fromEntries(entries) })}\n`);
}

function publish(source, destination, entries, manifest) {
  const parent = dirname(destination);
  const within = relative(source, parent);
  if (!within || (!isAbsolute(within) && within !== ".." && !within.startsWith(`..${sep}`))) {
    throw new Error("C1 destination must be outside the input tree");
  }
  safeName(basename(destination));
  checkDirectory(parent);
  function requireAbsent() {
    if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error(`C1 destination already exists: ${destination}`);
  }
  requireAbsent();
  const scratch = mkdtempSync(join(parent, ".c1-"));
  try {
    for (const [path, expected] of entries) {
      const out = join(scratch, path);
      if (expected === null) {
        mkdirSync(out);
      } else {
        // Authenticate the bytes that are actually written into scratch.
        const bytes = fileBytes(join(source, path));
        if (digest(bytes) !== expected) throw new Error(`C1 input changed during copy: ${path}`);
        writeFileSync(out, bytes, { flag: "wx" });
      }
    }
    if (manifest) writeFileSync(join(scratch, manifestFile), manifest, { flag: "wx" });
    requireAbsent();
    renameSync(scratch, destination);
  } catch (error) {
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }); }
    catch (cleanup) { console.error(`C1 scratch cleanup failed at ${scratch}: ${cleanup.message}`); }
    throw error;
  }
}

// Export the file operations for inert tests on other platforms. The build CLI
// enforces native Windows x64 for real artifacts.
export function buildArtifact(input, output) {
  const root = resolve(input);
  checkDirectory(root, true, true);
  const entries = inventory(root, strictOnly);
  const { build, files } = decodeServerArchive(fileBytes(join(root, "artifact.gz")));
  if (stable(build) !== stable(JSON.parse(fileBytes(join(root, "managed-build.json"))))
    || stable(build) !== stable(JSON.parse(fileBytes(join(root, "runtime.json"))).build)) throw new Error("Strict runtime build identity mismatch");
  const sourceFiles = new Map(files.map(({ path, data }) => [path, digest(Buffer.from(data, "base64"))]));
  const sourceDirs = new Set();
  for (const path of sourceFiles.keys()) {
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) sourceDirs.add(parent);
  }
  for (const [path, hash] of entries) {
    if (path === "managed-build.json" || path === "node_modules" || path.startsWith("node_modules/")) continue;
    if (hash === null && sourceDirs.has(path)) continue;
    if (sourceFiles.get(path) !== hash) throw new Error(`Strict runtime source mismatch: ${path}`);
    sourceFiles.delete(path);
  }
  if (sourceFiles.size) throw new Error(`Strict runtime source missing: ${sourceFiles.keys().next().value}`);

  const recorded = JSON.parse(fileBytes(join(root, "integrity.json")));
  const expectedFiles = new Set();
  for (const [path, hash] of Object.entries(recorded)) {
    if (strictOnly.has(path) || path.startsWith("node/")) continue;
    if (typeof hash !== "string" || !/^\d+:[a-f0-9]{64}$/.test(hash) || entries.get(path) !== hash.split(":")[1]) {
      throw new Error(`Strict runtime integrity mismatch: ${path}`);
    }
    expectedFiles.add(path);
  }
  for (const [path, hash] of entries) {
    if (hash !== null && !expectedFiles.has(path)) throw new Error(`Extra strict runtime file: ${path}`);
  }
  const nodeDir = join(root, "node");
  if (lstatSync(nodeDir, { throwIfNoEntry: false })) {
    if (!plain(nodeDir).isDirectory() || digest(fileBytes(join(root, nodeDistribution(platform).nodePath))) !== nodePin.executableSha256) {
      throw new Error("Strict runtime Node executable pin mismatch");
    }
  }

  const manifest = describe(root, entries);
  publish(root, resolve(output), entries, manifest);
  return digest(manifest);
}

export function stageArtifact(input, expectedSha, output) {
  if (!sha256.test(expectedSha)) throw new Error("Expected a lowercase manifest SHA-256 pin");
  const root = resolve(input);
  checkDirectory(root, true);
  const manifest = fileBytes(join(root, manifestFile));
  if (digest(manifest) !== expectedSha) throw new Error("C1 manifest SHA-256 mismatch");
  const entries = inventory(root, new Set([manifestFile]));
  if (!describe(root, entries).equals(manifest)) throw new Error("C1 tree differs from the pinned manifest");
  const destination = resolve(output);
  publish(root, destination, entries);
  return destination;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === "build" && args.length === 2) {
      if (`${process.platform}-${process.arch}` !== platform) throw new Error("C1 build requires native Windows x64");
      console.log(buildArtifact(...args));
    } else if (command === "stage" && args.length === 3) {
      console.log(stageArtifact(...args));
    } else {
      throw new Error("Usage: c1-artifact.mjs build <input-staged-runtime> <artifact-directory> | stage <artifact-directory> <expected-manifest-sha256> <new-destination>");
    }
  } catch (error) {
    console.error(`C1 artifact: ${error.message}`);
    process.exitCode = 1;
  }
}
