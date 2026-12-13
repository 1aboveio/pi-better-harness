import { createHash } from "node:crypto";
import { constants, cpSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";

type PackageEntry = {
  version?: string;
  integrity?: string;
  link?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};
export type CheckWindowsPath = (path: string, directory: boolean) => void;

export function safeFile(path: string, checkWindowsPath?: CheckWindowsPath) {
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
  return { path, stat, content, packages: packages as Record<string, PackageEntry> };
}

const harness = "node_modules/pi-better-harness";
const components = ["pi-better-server", "pi-better-background-tasks", "pi-better-subagents"];

// Follow npm's nested and hoisted packages. Pi supplies the SDK peers to its
// loader. Pulling them from the agent would also retain a second copy of Pi.
export function installedBuild(npm: string, check?: CheckWindowsPath) {
  const publicLock = readLock(join(npm, "package-lock.json"), check);
  const hiddenLock = readLock(join(npm, "node_modules", ".package-lock.json"), check);
  const selected = new Map<string, PackageEntry>();
  const children = new Map<string, Set<string>>();
  function select(key: string) {
    if (selected.has(key)) return;
    const entry = hiddenLock.packages[key];
    if (!entry?.version || entry.link || !isDeepStrictEqual(entry, publicLock.packages[key])) {
      throw new Error(`npm lockfiles disagree at ${key}`);
    }
    selected.set(key, entry);
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent)!.add(parts[i]!);
    }
    const dependencies = key === harness
      ? components.filter(name => entry.dependencies?.[name])
      : Object.keys({ ...entry.dependencies, ...entry.optionalDependencies });
    for (const name of dependencies) {
      if (!/^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/.test(name)) throw new Error(`Invalid npm dependency ${name}`);
      let parent = key;
      for (;;) {
        const path = `${parent ? parent + "/" : ""}node_modules/${name}`;
        if (hiddenLock.packages[path]) { select(path); break; }
        if (!parent) {
          if (!entry.optionalDependencies?.[name]) throw new Error(`npm installed lock is missing ${name} for ${key}`);
          break;
        }
        parent = parent.slice(0, Math.max(0, parent.lastIndexOf("/node_modules/")));
      }
    }
  }
  select(harness);
  const paths = [...selected.keys()].sort();
  const platform = `${process.platform}-${process.arch}`;
  const hash = createHash("sha256").update(JSON.stringify(["foreground-v1", platform, process.versions.modules]));
  // A cache hit reads metadata only. Check every path component before
  // following it and reject a partially reified package even on rollback.
  for (const key of new Set([...children.keys(), ...paths])) {
    const path = join(npm, key);
    const stat = lstatSync(path, { bigint: true });
    if (selected.has(key) && stat.ctimeNs > hiddenLock.stat.ctimeNs) throw new Error(`Installed path changed after npm committed ${path}`);
    if (!stat.isDirectory() || (!check && (stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o022n)))) {
      throw new Error(`Unsafe installed runtime path ${path}`);
    }
    check?.(path, true);
  }
  for (const key of paths) {
    const entry = selected.get(key)!;
    const path = join(npm, key);
    const manifest = join(path, "package.json");
    const stat = safeFile(manifest, check);
    const metadata = JSON.parse(readFileSync(manifest, "utf8"));
    if (stat.ctimeNs > hiddenLock.stat.ctimeNs || metadata.version !== entry.version ||
        (key === harness && components.some(name => metadata.dependencies?.[name] !== entry.dependencies?.[name]))) {
      throw new Error(`Installed package differs from the npm lock at ${path}`);
    }
    hash.update(JSON.stringify([key, entry.version, entry.integrity ?? String(stat.ctimeNs)]));
    if (key.endsWith("/pi-better-server")) {
      const directory = join(path, "runtime-artifacts");
      const archive = lstatSync(directory, { throwIfNoEntry: false });
      if (!archive) continue;
      if (!archive.isDirectory()) throw new Error("Invalid Server artifact directory");
      check?.(directory, true);
      const header = join(directory, platform + ".build.gz");
      // Earlier Server packages can be identified by their npm integrity alone.
      if (lstatSync(header, { throwIfNoEntry: false })) {
        if (safeFile(header, check).ctimeNs > hiddenLock.stat.ctimeNs) throw new Error("Server build changed after npm committed");
        // The first gzip member ends just before the files field.
        const { build } = JSON.parse(gunzipSync(readFileSync(header), { maxOutputLength: 4096 }).toString() + "}");
        if (build.platform !== platform || !/^[a-f0-9]{64}$/.test(build.contentId)) throw new Error("Invalid Server build header");
        hash.update(build.contentId);
      }
    }
  }
  return { id: hash.digest("hex"), publicLock, hiddenLock, paths, selected, children };
}

export type InstalledBuild = ReturnType<typeof installedBuild>;

export function checkCommit(build: InstalledBuild, check?: CheckWindowsPath) {
  for (const { path, stat } of [build.publicLock, build.hiddenLock]) {
    const now = safeFile(path, check);
    if (now.dev !== stat.dev || now.ino !== stat.ino || now.ctimeNs !== stat.ctimeNs || now.size !== stat.size) {
      throw new Error("npm lock changed during runtime selection");
    }
  }
}

export function copyBuild(npm: string, stage: string, build: InstalledBuild) {
  for (const key of build.paths) {
    const source = join(npm, key), target = join(stage, key);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    // Nested dependencies have their own lock entries and are copied separately.
    const nested = join(source, "node_modules");
    cpSync(source, target, {
      filter: path => path !== nested, recursive: true, verbatimSymlinks: true,
      force: false, errorOnExist: true, mode: constants.COPYFILE_FICLONE,
    });
  }
}

// Serialize first publication, opening a new lease and reclaiming a retired
// build. SQLite drops the writer lock on process death, including on Windows.
export function lockBuildStore(state: string, check?: CheckWindowsPath) {
  const file = join(state, "publication.sqlite");
  if (lstatSync(file, { throwIfNoEntry: false })) safeFile(file, check);
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 30000; BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
