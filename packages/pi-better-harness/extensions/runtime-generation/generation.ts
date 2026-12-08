import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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

/** Spot changes during copying, including a package directory replaced by npm. */
function fingerprint(root: string) {
  const hash = createHash("sha256");
  function visit(path: string) {
    const stat = lstatSync(path, { bigint: true });
    if (stat.uid !== BigInt(process.getuid!()) || (!stat.isSymbolicLink() && (stat.mode & 0o022n))) throw new Error(`Unsafe installed runtime path ${path}`);
    hash.update(JSON.stringify([relative(root, path), stat.ino.toString(), stat.size.toString(), stat.ctimeNs.toString()]));
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(path);
      if (isAbsolute(target) || !within(root, resolve(dirname(path), target)) || !within(root, realpathSync(path))) {
        throw new Error(`Runtime dependency escapes the npm tree at ${path}`);
      }
    } else if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) visit(join(path, entry));
    } else if (!stat.isFile()) throw new Error(`Unsupported runtime file ${path}`);
  }
  visit(root);
  return hash.digest("hex");
}

const key = Symbol.for("pi-better-harness:wave-0-generation-v1");
const selections: Map<string, string> = (globalThis as any)[key] ??= new Map();

/** Explicit POSIX experiment. Select once and keep the copy for workers and session reloads. */
export function retainInstalledGeneration(agentPath: string, packagePath: string) {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Runtime generation experiment supports POSIX installations only");
  privateDirectory(agentPath, true);
  const agent = realpathSync(agentPath);
  const npm = join(agent, "npm");
  privateDirectory(npm, true);
  const installed = join(npm, "node_modules");
  privateDirectory(installed, true);
  if (packagePath !== join(installed, "pi-better-harness") || realpathSync(packagePath) !== packagePath) {
    throw new Error("Runtime generation requires the Harness package installed in this Pi agent's npm directory");
  }
  const previous = selections.get(agent);
  if (previous) return previous;
  const state = join(agent, "runtime-generations-wave0");
  ensurePrivateDirectory(state);
  const lock = join(npm, "package-lock.json");
  const beforeLock = readFileSync(lock);
  const before = fingerprint(installed);
  const retained = mkdtempSync(join(state, `${process.pid}-`));
  try {
    const snapshot = join(retained, "node_modules");
    cpSync(installed, snapshot, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
    if (!beforeLock.equals(readFileSync(lock)) || before !== fingerprint(installed)) throw new Error("Installed runtime changed during retention. Restart Pi after the package update settles.");
    const root = join(snapshot, "pi-better-harness");
    selections.set(agent, root);
    return root;
  } catch (error) {
    rmSync(retained, { recursive: true, force: true });
    throw error;
  }
}
