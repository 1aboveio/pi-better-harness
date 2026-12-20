import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, read, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync, type BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { checkCommit, copyBuild, installedBuild, lockBuildStore, safeFile, type CheckWindowsPath, type InstalledBuild } from "./installed-build.ts";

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

export type Generation = { root: string; buildId: string; leaseFd: number; bytes: number; reclaimed: string[] };
type ContentEntry = { path: string; stamp: string; stat: BigIntStats; changedAfterCommit?: boolean };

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

export type ForegroundGeneration = Generation | { root: string; release: string; buildId: string; leaseFd?: undefined };
const foregroundKey = Symbol.for("pi-better-harness:foreground-build-v1");
const foregrounds: Map<string, Promise<ForegroundGeneration>> = (globalThis as any)[foregroundKey] ??= new Map();

export function retainForegroundGeneration(agent: string, installed: string) {
  const key = process.platform === "win32" ? agent.toLowerCase() : agent;
  let pending = foregrounds.get(key);
  if (!pending) {
    pending = selectForeground(agent, installed);
    foregrounds.set(key, pending);
    pending.catch(() => foregrounds.delete(key));
  }
  return pending;
}

async function selectForeground(agentPath: string, installed: string): Promise<ForegroundGeneration> {
  const windows = process.platform === "win32";
  try {
    const native = windows ? await import("pi-better-server/src/runtime/windows-directory.ts") : undefined;
    if (native) native.ensureWindowsCodeDirectory(agentPath, false);
    else privateDirectory(agentPath, true);
    const { agent, npm } = installedLocation(agentPath, installed, windows);
    if (native) native.ensureWindowsCodeDirectory(npm, false);
    else privateDirectory(npm, true);
    const check = native?.checkWindowsPrivateChild;
    const build = installedBuild(npm, check);
    const server = dirname(resolveRetainedDependency(installed, "pi-better-server/package.json"));
    const key = relative(npm, server).split(sep).join("/");
    const version = build.selected.get(key)?.version;
    if (!version) throw new Error("Server is missing from the committed runtime dependencies");
    const installer = join(server, "dist/install.mjs");
    if (lstatSync(installer, { throwIfNoEntry: false })) {
      safeFile(installer, check);
      const { preparedServerRoot } = await import(pathToFileURL(installer).href);
      const release = preparedServerRoot?.(server, agent, version);
      checkCommit(build, check);
      if (release) return { root: installed, release, buildId: build.id };
    }
  } catch (error) { throw selectionError(error); }
  // npm may skip scripts or the detached prewarm may still be running.
  // Keep the offline selection pinned through updates for this process.
  return windows ? retainWindowsInstalledGeneration(agentPath, installed) : retainInstalledGeneration(agentPath, installed);
}

export function embeddedEntry(generation: ForegroundGeneration) {
  return "release" in generation ? join(generation.release, "src/runtime/embedded.ts")
    : resolveRetainedDependency(generation.root, "pi-better-server/src/runtime/embedded.ts");
}

export function resolveRetainedDependency(root: string, specifier: string): string {
  const resolved = realpathSync(createRequire(join(root, "package.json")).resolve(specifier));
  if (!within(realpathSync(dirname(root)), resolved)) {
    throw new Error(`Runtime dependency escapes the retained npm tree: ${specifier}`);
  }
  return resolved;
}

/** npm writes its hidden lock after reification. Reject a stable but unfinished tree too. */
function* inspectInstalledTree(npm: string, build: InstalledBuild, checkWindowsPath?: CheckWindowsPath, copy?: string, links?: string[]): Generator<ContentEntry, { fingerprint: string; bytes: number }> {
  const root = join(copy ?? npm, "node_modules");
  const { publicLock, hiddenLock } = build;
  const packages = new Map(build.selected);
  const hash = createHash("sha256");
  let bytes = 0;
  const stamp = (stat: typeof hiddenLock.stat) => [stat.dev, stat.ino, stat.ctimeNs, stat.size, stat.mode].map(String);
  hash.update(JSON.stringify([stamp(publicLock.stat), stamp(hiddenLock.stat)]));
  hash.update(publicLock.content).update(hiddenLock.content);
  function* visit(path: string, key: string, layout: "modules" | "scope" | "package" | "files"): Generator<ContentEntry> {
    const stat = lstatSync(path, { bigint: true });
    const readWindowsContent = checkWindowsPath && layout === "files" && stat.isFile();
    if (checkWindowsPath) {
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1n)) throw new Error(`Linked installed runtime path ${path}`);
      // Files get the same ACL check on the descriptor used for the content read.
      if (!readWindowsContent) checkWindowsPath(path, stat.isDirectory());
    } else if (stat.uid !== BigInt(process.getuid!()) || (!stat.isSymbolicLink() && (stat.mode & 0o022n))) {
      throw new Error(`Unsafe installed runtime path ${path}`);
    }
    // Rewriting the hidden lock can advance node_modules' ctime. All package
    // entries, including files changed in place, must predate that commit.
    const changedAfterCommit = !copy && path !== root && stat.ctimeNs > hiddenLock.stat.ctimeNs;
    if (changedAfterCommit && !readWindowsContent) throw new Error(`Installed path changed after npm committed ${path}`);
    hash.update(JSON.stringify([key, stamp(stat)]));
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
      links?.push(relative(root, path));
      hash.update(target);
    } else if (stat.isDirectory()) {
      if (checkWindowsPath) yield { path, stamp: JSON.stringify([key, "directory"]), stat };
      const children = build.children.get(key);
      const names = layout === "modules" || layout === "scope" ? [...children ?? []] : readdirSync(path);
      for (const name of names.sort()) {
        let child: typeof layout = "files";
        if (layout === "modules") child = name.startsWith("@") ? "scope" : "package";
        else if (layout === "scope") child = "package";
        else if (layout === "package" && name === "node_modules") {
          if (!children?.has(name)) continue;
          child = "modules";
        }
        yield* visit(join(path, name), `${key}/${name}`, child);
      }
    } else if (!stat.isFile() || layout !== "files") throw new Error(`Unsupported runtime file ${path}`);
    else {
      bytes += Number(stat.size);
      if (readWindowsContent) yield { path, stamp: JSON.stringify([key, String(stat.size)]), stat, changedAfterCommit };
    }
  }
  yield* visit(root, "node_modules", "modules");
  if (packages.size) throw new Error(`Installed npm package is missing at ${packages.keys().next().value}`);
  return { fingerprint: hash.digest("hex"), bytes };
}

function installedTree(npm: string, build: InstalledBuild, links?: string[]) {
  const result = inspectInstalledTree(npm, build, undefined, undefined, links).next();
  if (!result.done) throw new Error("Unexpected POSIX content read");
  return result.value;
}

const readChunk = promisify(read);
const readConcurrency = 4;
const readChunkSize = 64 * 1024;

function sameFile(expected: BigIntStats, current: BigIntStats) {
  return current.isFile() && current.nlink === 1n && current.dev === expected.dev && current.ino === expected.ino &&
    current.ctimeNs === expected.ctimeNs && current.size === expected.size && current.mode === expected.mode;
}

async function digestFile(entry: ContentEntry, openFile: (path: string) => number, readBytes: typeof readChunk) {
  const { path, stat } = entry;
  const fd = openFile(path);
  try {
    // ACL edits can advance ctime. Preserve the ACL refusal before the lock cutoff.
    if (entry.changedAfterCommit) throw new Error(`Installed path changed after npm committed ${path}`);
    if (!sameFile(stat, fstatSync(fd, { bigint: true }))) throw new Error(`Installed file changed before reading ${path}`);
    const hash = createHash("sha256");
    let remaining = stat.size;
    const buffer = Buffer.allocUnsafe(Number(remaining < BigInt(readChunkSize) ? remaining : BigInt(readChunkSize)));
    while (remaining > 0n) {
      const length = remaining < BigInt(buffer.length) ? Number(remaining) : buffer.length;
      const { bytesRead } = await readBytes(fd, buffer, 0, length, null);
      if (!bytesRead) throw new Error(`Installed file shortened during reading ${path}`);
      hash.update(buffer.subarray(0, bytesRead));
      remaining -= BigInt(bytesRead);
    }
    if (!sameFile(stat, fstatSync(fd, { bigint: true })) || !sameFile(stat, lstatSync(path, { bigint: true }))) {
      throw new Error(`Installed file changed during reading ${path}`);
    }
    return hash.digest();
  } finally { closeSync(fd); }
}

/** Verify and read bounded groups, then publish digests in the original walk order. */
export async function readWindowsInstalledTree(npm: string, checkPath: CheckWindowsPath, openFile: (path: string) => number,
  copy?: string, readBytes = readChunk, build = installedBuild(npm, checkPath)) {
  const entries = inspectInstalledTree(npm, build, checkPath, copy);
  const hash = createHash("sha256");
  const batch: ContentEntry[] = [];
  let files = 0;
  async function flush() {
    const current = batch.splice(0);
    files = 0;
    const results = await Promise.allSettled(current.map(entry => entry.stat.isFile() ? digestFile(entry, openFile, readBytes) : undefined));
    // Wait for every opened descriptor to close before propagating the first failure.
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") throw result.reason;
      hash.update(current[index]!.stamp);
      if (result.value) hash.update(result.value);
    }
  }
  // Iterator failures can follow earlier files already collected in this group.
  // Complete that group so a file failure retains its original precedence.
  for (;;) {
    let next;
    try { next = entries.next(); }
    catch (error) {
      if (batch.length) await flush();
      throw error;
    }
    if (next.done) {
      if (batch.length) await flush();
      return { ...next.value, contents: hash.digest("hex") };
    }
    batch.push(next.value);
    if (next.value.stat.isFile()) files++;
    if (files === readConcurrency || batch.length === 32) await flush();
  }
}

const key = Symbol.for("pi-better-harness:wave-0-generation-v2");
const selections: Map<string, Generation> = (globalThis as any)[key] ??= new Map();
const pendingKey = Symbol.for("pi-better-harness:windows-retention-pending-v1");
const windowsRetentions: Map<string, Promise<Generation>> = (globalThis as any)[pendingKey] ??= new Map();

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

/** The store lock excludes new readers while the FIFO tests for inherited ones. */
function reclaim(state: string, current: string) {
  const reclaimed: string[] = [];
  for (const name of readdirSync(state)) {
    if (!/^(?:discard-)?(?:live-[a-f0-9]{64}|(?:live|stage)-[1-9]\d*-[A-Za-z0-9]{6})$/.test(name)) continue;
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

function publish(stage: string, published: string, id: string, bytes: number) {
  writeFileSync(join(stage, "ready.json"), JSON.stringify({ id, bytes }), { flag: "wx", mode: 0o600 });
  renameSync(stage, published);
}

function ready(published: string, build: InstalledBuild, check?: CheckWindowsPath) {
  const directory = (path: string) => check ? check(path, true) : privateDirectory(path, path !== published);
  directory(published);
  const marker = join(published, "ready.json");
  safeFile(marker, check);
  const { id, bytes } = JSON.parse(readFileSync(marker, "utf8"));
  if (id !== build.id || !Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid runtime build record");
  for (const key of new Set([...build.children.keys(), ...build.paths])) directory(join(published, key));
  for (const key of build.paths) {
    const path = join(published, key, "package.json");
    safeFile(path, check);
    if (JSON.parse(readFileSync(path, "utf8")).version !== build.selected.get(key)!.version) {
      throw new Error(`Invalid runtime build package ${key}`);
    }
  }
  return bytes as number;
}

function generationAt(published: string, buildId: string, leaseFd: number, bytes: number, reclaimed: string[]): Generation {
  return { root: join(published, "node_modules", "pi-better-harness"), buildId, leaseFd, bytes, reclaimed };
}

/** Each process pins its first build for all subsequent reloads and spawns. */
export function retainInstalledGeneration(agentPath: string, packagePath: string) {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("Runtime generation retention supports macOS, Linux and Windows x64 installations");
  }
  privateDirectory(agentPath, true);
  const { agent, npm, installed } = installedLocation(agentPath, packagePath);
  const previous = selections.get(agent);
  if (previous) return previous;
  const generation = retainPosixBuild(agent, npm, installed);
  selections.set(agent, generation);
  return generation;
}

const generationStore = (agent: string) => join(agent, process.platform === "win32" ? "runtime-generations-windows-v1" : "runtime-generations-wave0");

function retainPosixBuild(agent: string, npm: string, installed: string, candidate?: InstalledBuild, underPreparationLock = false) {
  const state = generationStore(agent);
  ensurePrivateDirectory(state);
  let stage: string | undefined, leaseFd: number | undefined;
  let lock: ReturnType<typeof lockBuildStore> | undefined;
  try {
    if (!underPreparationLock) lock = lockBuildStore(state);
    privateDirectory(npm, true);
    privateDirectory(installed, true);
    const build = installedBuild(npm);
    if (candidate) checkCommit(candidate);
    const published = join(state, `live-${build.id}`);
    const missing = !lstatSync(published, { throwIfNoEntry: false });
    if (!missing && underPreparationLock) installedTree(npm, build);
    if (missing) {
      const links: string[] = [];
      const before = installedTree(npm, build, links);
      stage = mkdtempSync(join(state, `stage-${process.pid}-`));
      copyBuild(npm, stage, build);
      if (before.fingerprint !== installedTree(npm, installedBuild(npm)).fingerprint) throw new Error("Installed runtime changed during retention");
      const copied = join(stage, "node_modules");
      for (const link of links) {
        if (!within(copied, realpathSync(join(copied, link)))) throw new Error(`Runtime dependency escapes the retained npm tree at ${link}`);
      }
      execFileSync("/usr/bin/mkfifo", ["-m", "600", join(stage, "lease")], { stdio: "ignore" });
      publish(stage, published, build.id, before.bytes);
      stage = undefined;
    }
    const bytes = ready(published, build);
    leaseFd = openSync(join(published, "lease"), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(leaseFd);
    if (!stat.isFIFO() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) throw new Error("Invalid runtime build lease");
    checkCommit(build);
    return generationAt(published, build.id, leaseFd, bytes, candidate ? [] : reclaim(state, published));
  } catch (error) {
    if (leaseFd !== undefined) closeSync(leaseFd);
    throw selectionError(error);
  } finally {
    lock?.close();
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}

async function selectWindowsBuild(agent: string, npm: string, installed: string, candidate?: InstalledBuild, underPreparationLock = false) {
  const { ensureWindowsCodeDirectory, checkWindowsPrivateChild, openWindowsPrivateFile } = await import("pi-better-server/src/runtime/windows-directory.ts");
  const { createWindowsGenerationLease, openWindowsGenerationLease, reclaimWindowsGenerations } = await import("./windows-lease.ts");
  const state = generationStore(agent);
  ensureWindowsCodeDirectory(state);
  ensureWindowsCodeDirectory(npm, false);
  ensureWindowsCodeDirectory(installed, false);
  const lock = underPreparationLock ? undefined : lockBuildStore(state, checkWindowsPrivateChild);
  let leaseFd: number | undefined, stage: string | undefined;
  try {
    const build = installedBuild(npm, checkWindowsPrivateChild);
    if (candidate) checkCommit(candidate, checkWindowsPrivateChild);
    const published = join(state, `live-${build.id}`);
    const missing = !lstatSync(published, { throwIfNoEntry: false });
    if (!missing && underPreparationLock) await readWindowsInstalledTree(npm, checkWindowsPrivateChild, openWindowsPrivateFile, undefined, readChunk, build);
    if (missing) {
      const before = await readWindowsInstalledTree(npm, checkWindowsPrivateChild, openWindowsPrivateFile, undefined, readChunk, build);
      stage = mkdtempSync(join(state, `stage-${process.pid}-`));
      checkWindowsPrivateChild(stage, true);
      copyBuild(npm, stage, build);
      const snapshot = await readWindowsInstalledTree(npm, checkWindowsPrivateChild, openWindowsPrivateFile, stage, readChunk, build);
      const after = await readWindowsInstalledTree(npm, checkWindowsPrivateChild, openWindowsPrivateFile);
      if (before.fingerprint !== after.fingerprint || before.contents !== after.contents || before.contents !== snapshot.contents) {
        throw new Error("Installed runtime changed during retention");
      }
      closeSync(createWindowsGenerationLease(stage, published));
      publish(stage, published, build.id, before.bytes);
      stage = undefined;
    }
    const bytes = ready(published, build, checkWindowsPrivateChild);
    leaseFd = openWindowsGenerationLease(published);
    checkCommit(build, checkWindowsPrivateChild);
    return generationAt(published, build.id, leaseFd, bytes, candidate ? [] : reclaimWindowsGenerations(state, published));
  } catch (error) {
    if (leaseFd !== undefined) closeSync(leaseFd);
    throw error;
  } finally {
    if (stage) {
      try { rmSync(stage, { recursive: true, force: true }); }
      catch { /* A later startup can reclaim the abandoned stage. */ }
    }
    lock?.close();
  }
}

export async function retainWindowsInstalledGeneration(agentPath: string, packagePath: string): Promise<Generation> {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Runtime generation retention requires Windows x64");
  try {
    const { ensureWindowsCodeDirectory } = await import("pi-better-server/src/runtime/windows-directory.ts");
    ensureWindowsCodeDirectory(agentPath, false);
    const { agent, npm, installed } = installedLocation(agentPath, packagePath, true);
    const previous = selections.get(agent);
    if (previous) return previous;
    const key = agent.toLowerCase();
    let pending = windowsRetentions.get(key);
    if (!pending) {
      pending = selectWindowsBuild(agent, npm, installed).then(generation => {
        selections.set(agent, generation);
        return generation;
      }).finally(() => { windowsRetentions.delete(key); });
      windowsRetentions.set(key, pending);
    }
    return await pending;
  } catch (error) {
    throw selectionError(error);
  }
}

/** Select a candidate independently of the process's serving pin. The caller owns its lease. */
export function retainCandidateGeneration(agent: string, build: InstalledBuild) {
  return selectCandidate(agent, build, false);
}

async function selectCandidate(agent: string, build: InstalledBuild, underPreparationLock: boolean) {
  const npm = join(agent, "npm"), modules = join(npm, "node_modules");
  const generation = process.platform === "win32"
    ? await selectWindowsBuild(agent, npm, modules, build, underPreparationLock)
    : retainPosixBuild(agent, npm, modules, build, underPreparationLock);
  if (generation.buildId !== build.id) {
    closeSync(generation.leaseFd);
    throw new Error("Installed build changed during candidate selection");
  }
  return generation;
}

/** Serialize candidate package inspection with immutable build publication. */
export async function withCandidatePreparation<T>(agent: string, run: (retain: (build: InstalledBuild) => Promise<Generation>) => Promise<T>) {
  const state = generationStore(agent);
  const native = process.platform === "win32" ? await import("pi-better-server/src/runtime/windows-directory.ts") : undefined;
  if (native) native.ensureWindowsCodeDirectory(state);
  else ensurePrivateDirectory(state);
  const lock = lockBuildStore(state, native?.checkWindowsPrivateChild);
  try { return await run(build => selectCandidate(agent, build, true)); }
  finally { lock.close(); }
}
