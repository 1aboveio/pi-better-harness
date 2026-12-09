import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

export function privateDirectory(path: string, sharedRead = false) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & (sharedRead ? 0o022 : 0o077))) {
    throw new Error(`Unsafe runtime directory ${path}`);
  }
}

export function ensurePrivateDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  privateDirectory(path);
}

function within(root: string, path: string) {
  const subpath = relative(root, path);
  return subpath !== ".." && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath);
}

type PackageEntry = { version?: string; optional?: boolean; os?: string[]; cpu?: string[]; link?: boolean };
export type Generation = { root: string; leaseFd: number; bytes: number; reclaimed: string[] };
type CheckWindowsPath = (path: string, directory: boolean) => void;

export function isInstalledForegroundGeneration(agent: string, installed: string) {
  const windows = process.platform === "win32" && process.arch === "x64";
  if (!windows && process.platform !== "darwin" && process.platform !== "linux") return false;
  const expected = join(agent, "npm", "node_modules", "pi-better-harness");
  // Match the lexical path first so a linked or otherwise unsafe agent path
  // reaches native admission and is classified as a refusal on Windows.
  if (windows && installed.toLowerCase() === expected.toLowerCase()) return true;
  const canonical = join(realpathSync(agent), "npm", "node_modules", "pi-better-harness");
  return windows ? installed.toLowerCase() === canonical.toLowerCase() : installed === canonical;
}

const windowsSelections = new Map<string, Promise<Generation>>();

export function retainForegroundGeneration(agent: string, installed: string) {
  if (process.platform !== "win32") return retainInstalledGeneration(agent, installed);
  const key = agent.toLowerCase();
  let pending = windowsSelections.get(key);
  if (!pending) {
    pending = retainWindowsInstalledGeneration(agent, installed);
    windowsSelections.set(key, pending);
  }
  return pending;
}

function safeFile(path: string, checkWindowsPath?: CheckWindowsPath) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || (checkWindowsPath ? stat.nlink !== 1n : stat.uid !== BigInt(process.getuid!()) || Boolean(stat.mode & 0o022n))) {
    throw new Error(`Unsafe npm metadata ${path}`);
  }
  checkWindowsPath?.(path, false);
  return stat;
}

function readLock(path: string, checkWindowsPath?: CheckWindowsPath) {
  const stat = safeFile(path, checkWindowsPath);
  const content = readFileSync(path, "utf8");
  const { lockfileVersion, packages } = JSON.parse(content);
  if (lockfileVersion !== 3 || !packages || typeof packages !== "object" || Array.isArray(packages)) {
    throw new Error(`Expected npm lockfile version 3 at ${path}`);
  }
  return { stat, content, packages: packages as Record<string, PackageEntry> };
}

function supports(values: string[] | undefined, value: string) {
  if (!values?.length) return true;
  if (values.includes(`!${value}`)) return false;
  return values.every(item => item.startsWith("!")) || values.includes(value) || values.includes("any");
}

/** npm writes its hidden lock after reification. Reject a stable but unfinished tree too. */
function installedTree(npm: string, checkWindowsPath?: CheckWindowsPath, copy?: string) {
  const root = join(copy ?? npm, "node_modules");
  const publicLock = readLock(join(npm, "package-lock.json"), checkWindowsPath);
  const hiddenLock = readLock(join(root, ".package-lock.json"), checkWindowsPath);
  const packages = new Map(Object.entries(hiddenLock.packages));
  if (!packages.has("node_modules/pi-better-harness")) throw new Error("Harness is missing from the npm installed lock");
  const hash = createHash("sha256");
  const contentHash = checkWindowsPath ? createHash("sha256") : undefined;
  let bytes = 0;
  const stamp = (stat: typeof hiddenLock.stat) => [stat.dev, stat.ino, stat.ctimeNs, stat.size, stat.mode].map(String);
  hash.update(JSON.stringify([stamp(publicLock.stat), stamp(hiddenLock.stat)]));
  hash.update(publicLock.content).update(hiddenLock.content);
  for (const [path, entry] of packages) {
    if (!entry?.version || entry.link || !isDeepStrictEqual(entry, publicLock.packages[path])) {
      throw new Error(`npm lockfiles disagree at ${path}`);
    }
  }
  for (const [path, entry] of Object.entries(publicLock.packages)) {
    if (!path || packages.has(path)) continue;
    if (!entry.optional || (supports(entry.os, process.platform) && supports(entry.cpu, process.arch))) {
      throw new Error(`npm installed lock is missing ${path}`);
    }
  }
  function visit(path: string, layout: "modules" | "scope" | "package" | "files") {
    const stat = lstatSync(path, { bigint: true });
    if (checkWindowsPath) {
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1n)) throw new Error(`Linked installed runtime path ${path}`);
      checkWindowsPath(path, stat.isDirectory());
    } else if (stat.uid !== BigInt(process.getuid!()) || (!stat.isSymbolicLink() && (stat.mode & 0o022n))) {
      throw new Error(`Unsafe installed runtime path ${path}`);
    }
    // Rewriting the hidden lock can advance node_modules' ctime. All package
    // entries, including files changed in place, must predate that commit.
    if (!copy && path !== root && stat.ctimeNs > hiddenLock.stat.ctimeNs) throw new Error(`Installed path changed after npm committed ${path}`);
    const key = relative(copy ?? npm, path).split(sep).join("/");
    hash.update(JSON.stringify([key, stamp(stat)]));
    contentHash?.update(JSON.stringify([key, stat.isDirectory() ? "directory" : String(stat.size)]));
    if (layout === "package") {
      const entry = packages.get(key);
      const manifest = join(path, "package.json");
      if (!stat.isDirectory() || !entry) throw new Error(`Uncommitted npm package directory ${path}`);
      safeFile(manifest, checkWindowsPath);
      if (JSON.parse(readFileSync(manifest, "utf8")).version !== entry.version) throw new Error(`Installed package differs from the npm lock at ${path}`);
      packages.delete(key);
    }
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(path);
      if (isAbsolute(target) || !within(root, resolve(dirname(path), target)) || !within(root, realpathSync(path))) {
        throw new Error(`Runtime dependency escapes the npm tree at ${path}`);
      }
      if (layout !== "files") throw new Error(`Unsupported linked npm path ${path}`);
      hash.update(target);
    } else if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        let child: typeof layout = "files";
        if (layout === "modules") {
          if (name.startsWith(".") && name !== ".bin" && name !== ".package-lock.json") throw new Error(`Unexpected npm entry ${join(path, name)}`);
          if (!name.startsWith(".")) child = name.startsWith("@") ? "scope" : "package";
        } else if (layout === "scope") child = "package";
        else if (name === "node_modules") child = "modules";
        visit(join(path, name), child);
      }
    } else if (!stat.isFile() || layout !== "files") throw new Error(`Unsupported runtime file ${path}`);
    else {
      bytes += Number(stat.size);
      contentHash?.update(createHash("sha256").update(readFileSync(path)).digest());
    }
  }
  visit(root, "modules");
  if (packages.size) throw new Error(`Installed npm package is missing at ${packages.keys().next().value}`);
  return { fingerprint: hash.digest("hex"), contents: contentHash?.digest("hex"), bytes };
}

const key = Symbol.for("pi-better-harness:wave-0-generation-v2");
const selections: Map<string, Generation> = (globalThis as any)[key] ??= new Map();

export async function loadRetainedForeground(generation: Generation, component: string, source: string) {
  const entry = join(generation.root, "node_modules", component, source);
  const prebuilt = join(dirname(entry), "foreground-entry.ts");
  if (existsSync(prebuilt)) {
    const { default: activate } = await import(pathToFileURL(prebuilt).href);
    if (activate) return activate;
  }
  const { default: activate } = await import(pathToFileURL(entry).href);
  return activate;
}

function installedLocation(agentPath: string, packagePath: string, windows = false) {
  const agent = realpathSync(agentPath);
  const npm = join(agent, "npm"), installed = join(npm, "node_modules");
  const expected = join(installed, "pi-better-harness");
  if (windows ? packagePath.toLowerCase() !== expected.toLowerCase() : packagePath !== expected) {
    throw new Error("Runtime generation requires the Harness package installed in this Pi agent's npm directory");
  }
  return { agent, npm, installed };
}

function selectionError(cause: unknown) {
  return new Error(`Cannot select a committed Runtime generation. Complete or reinstall the Pi npm package and restart Pi. ${String(cause)}`, { cause });
}

/** A published directory is selected by one foreground only. Readers of its
 * FIFO are inherited across spawn and give the kernel the last-reference check.
 * No new reader can appear after all readers have closed their descriptors. */
function reclaim(state: string, current: string) {
  const reclaimed: string[] = [];
  for (const name of readdirSync(state)) {
    if (!/^(?:discard-)?(?:live|stage)-[1-9]\d*-[A-Za-z0-9]{6}$/.test(name)) continue;
    const path = join(state, name);
    if (path === current) continue;
    try {
      privateDirectory(path);
      if (name.startsWith("live-")) {
        const lease = join(path, "lease");
        const stat = lstatSync(lease);
        if (!stat.isFIFO() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) continue;
        try { closeSync(openSync(lease, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENXIO") continue; }
      } else if (name.startsWith("stage-")) {
        // Stages cannot have workers. A reused PID conservatively delays cleanup.
        try { process.kill(Number(name.split("-")[1]), 0); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      }
      const discard = name.startsWith("discard-") ? path : join(state, `discard-${name}`);
      if (discard !== path) renameSync(path, discard);
      rmSync(discard, { recursive: true, force: true });
      reclaimed.push(name.replace(/^discard-/, ""));
    } catch (error) {
      // Another startup may have won the cleanup race. Ambiguous evidence is kept.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Runtime generation cleanup: ${String(error)}`);
    }
  }
  return reclaimed;
}

/** Select once and keep the copy for workers and session reloads. */
export function retainInstalledGeneration(agentPath: string, packagePath: string) {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("Runtime generation retention supports macOS, Linux and Windows x64 installations");
  }
  privateDirectory(agentPath, true);
  const { agent, npm, installed } = installedLocation(agentPath, packagePath);
  const previous = selections.get(agent);
  if (previous) return previous;
  const state = join(agent, "runtime-generations-wave0");
  ensurePrivateDirectory(state);
  let stage: string | undefined, leaseFd: number | undefined;
  try {
    privateDirectory(npm, true);
    privateDirectory(installed, true);
    const before = installedTree(npm);
    stage = mkdtempSync(join(state, `stage-${process.pid}-`));
    cpSync(installed, join(stage, "node_modules"), {
      recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true, mode: constants.COPYFILE_FICLONE,
    });
    if (before.fingerprint !== installedTree(npm).fingerprint) throw new Error("Installed runtime changed during retention");
    const lease = join(stage, "lease");
    execFileSync("/usr/bin/mkfifo", ["-m", "600", lease], { stdio: "ignore" });
    leaseFd = openSync(lease, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const published = join(state, stage.slice(state.length + 1).replace(/^stage-/, "live-"));
    renameSync(stage, published);
    const generation = { root: join(published, "node_modules", "pi-better-harness"), leaseFd, bytes: before.bytes, reclaimed: reclaim(state, published) };
    selections.set(agent, generation);
    return generation;
  } catch (error) {
    if (leaseFd !== undefined) closeSync(leaseFd);
    if (stage) rmSync(stage, { recursive: true, force: true });
    throw selectionError(error);
  }
}

export async function retainWindowsInstalledGeneration(agentPath: string, packagePath: string): Promise<Generation> {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Runtime generation retention requires Windows x64");
  let leaseFd: number | undefined;
  try {
    // These helpers live in the npm tree being replaced. POSIX must be able
    // to classify an unfinished install without resolving either module.
    const { ensureWindowsCodeDirectory, checkWindowsPrivateChild } = await import("pi-better-server/src/runtime/windows-directory.ts");
    const { createWindowsGenerationLease, reclaimWindowsGenerations } = await import("./windows-lease.ts");
    ensureWindowsCodeDirectory(agentPath, false);
    const { agent, npm, installed } = installedLocation(agentPath, packagePath, true);
    const previous = selections.get(agent);
    if (previous) return previous;
    const state = join(agent, "runtime-generations-windows-v1");
    ensureWindowsCodeDirectory(state);
    ensureWindowsCodeDirectory(npm, false);
    ensureWindowsCodeDirectory(installed, false);
    const before = installedTree(npm, checkWindowsPrivateChild);
    const published = mkdtempSync(join(state, `live-${process.pid}-`));
    checkWindowsPrivateChild(published, true);
    // A Windows directory with an open child handle may not be renameable.
    // Create the lease before copying. Only this owner can select the copy.
    leaseFd = createWindowsGenerationLease(published);
    cpSync(installed, join(published, "node_modules"), { recursive: true, force: false, errorOnExist: true });
    const snapshot = installedTree(npm, checkWindowsPrivateChild, published);
    const after = installedTree(npm, checkWindowsPrivateChild);
    if (before.fingerprint !== after.fingerprint || before.contents !== after.contents || before.contents !== snapshot.contents) {
      throw new Error("Installed runtime changed during retention");
    }
    const generation = { root: join(published, "node_modules", "pi-better-harness"), leaseFd, bytes: before.bytes,
      reclaimed: reclaimWindowsGenerations(state, published) };
    selections.set(agent, generation);
    return generation;
  } catch (error) {
    if (leaseFd !== undefined) closeSync(leaseFd);
    throw selectionError(error);
  }
}
