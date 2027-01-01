import { closeSync, copyFileSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const localServer = join(root, "packages/pi-better-server");
const work = join(root, ".work/runtime-sync-pending");
const marker = join(root, ".work/runtime-build.lock");
const candidate = join(work, "candidate");
const seal = join(work, "prepared");
const scratch = join(work, "scratch");
const destinations = [
  ["installed-build.ts", join(root, "packages/pi-better-harness/extensions/runtime-generation/installed-build.ts")],
  ["pi-better-subagents", join(root, "packages/pi-better-subagents/runtime-client")],
  ["pi-better-background-tasks", join(root, "packages/pi-better-background-tasks/runtime-client")],
  ["runtime-artifacts", join(localServer, "runtime-artifacts")],
  ["generated", join(localServer, "src/runtime")],
  ["shared-windows-directory.ts", join(root, "packages/pi-better-subagents/shared-windows-directory.ts")],
  ...["pi-better-subagents", "pi-better-background-tasks/src"].flatMap(dir =>
    ["shared-work-client.mjs", "shared-windows-native.mjs", "shared-windows-native.d.mts"]
      .map(name => [name, join(root, "packages", dir, name)])),
];

// A process kill can interrupt any rename, including rollback. Keep an immutable
// candidate until the commit (or a complete rollback) has removed the marker.
// Only fixed workspace paths are destinations. Never replay paths from a log.
function fingerprint(directory = candidate) {
  const hash = createHash("sha256");
  function visit(path) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      const names = readdirSync(path).sort();
      hash.update(JSON.stringify(names));
      for (const name of names) visit(join(path, name));
    } else if (stat.isFile()) {
      hash.update(String(stat.size) + ":").update(readFileSync(path));
    } else throw new Error("Unexpected runtime staging entry: " + path);
  }
  visit(directory);
  return hash.digest("hex");
}

// lstat on a leaf alone follows junctions in its parent directories.
export function checkPublicationPaths() {
  const checked = new Set([root]);
  function check(path) {
    if (checked.has(path)) return;
    check(dirname(path));
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("Refusing redirected runtime publication path: " + path);
    checked.add(path);
  }
  for (const path of [work, marker, seal, candidate, join(root, ".work/runtime-build.sqlite")]) check(path);
  for (const [, target] of destinations) check(dirname(target));
  check(join(localServer, "src/runtime"));
}

// Persist file data as well as names. POSIX rename does not make either
// durable. Windows cannot fsync a directory via Node, so flush writable file
// handles (FlushFileBuffers) again under the installed names on NTFS.
function flush(path, directory = false) {
  if (directory && process.platform === "win32") return;
  const fd = openSync(path, process.platform === "win32" ? "r+" : "r");
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

function flushTree(path) {
  const info = lstatSync(path);
  if (info.isDirectory()) {
    for (const name of readdirSync(path)) flushTree(join(path, name));
    flush(path, true);
  } else if (info.isFile()) flush(path);
  else throw new Error("Unexpected runtime staging entry: " + path);
}

function flushParents(paths, includeDirectories = false) {
  if (process.platform === "win32") return;
  const dirs = new Set();
  for (const path of paths) {
    const start = includeDirectories && lstatSync(path).isDirectory() ? path : dirname(path);
    for (let dir = start; !dirs.has(dir); dir = dirname(dir)) {
      dirs.add(dir);
      if (dir === root) break;
    }
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) flush(dir, true);
}

function record(path, digest) {
  const tmp = join(work, "ready");
  rmSync(tmp, { force: true });
  writeFileSync(tmp, digest, { flag: "wx", flush: true });
  renameRecord(tmp, path);
  if (process.platform === "win32") flush(path);
  flushParents([path]);
}

export function publicationPending() {
  return existsSync(marker) || existsSync(seal);
}

// Keep a second digest beside the candidate. A missing marker must not let
// a package-specific sync silently discard a partially published generation.
function recordedDigest() {
  for (const path of [seal, marker]) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) continue;
    if (!info.isFile()) throw new Error("Unexpected publication record: " + path);
    const value = readFileSync(path, "utf8");
    if (/^[0-9a-f]{64}$/.test(value)) return value;
  }
}

async function recoverCandidate() {
  const expected = recordedDigest();
  if (expected && existsSync(candidate) && fingerprint() === expected) return expected;
  // Never promote partial bytes. This is a checkout-only operation under
  // the existing writer lock. Generate the entire local set, even on prepack.
  // Leave recovery discoverable if regeneration fails or is itself interrupted.
  mkdirSync(work, { recursive: true });
  if (!existsSync(marker)) record(marker, "rebuild");
  const fresh = join(work, "rebuilt");
  rmSync(fresh, { recursive: true, force: true, maxRetries: 5 });
  mkdirSync(fresh);
  const saved = join(work, "package-copy");
  if (existsSync(saved)) {
    // A prepack may pin an external Server. Never substitute the checkout
    // Server for it or follow a source path supplied by the journal.
    if (!expected || fingerprint(saved) !== expected) throw new Error("Damaged runtime package recovery copy");
    cpSync(saved, fresh, { recursive: true });
  } else {
    const { generateRuntime } = await import("./runtime-generation.mjs");
    await generateRuntime(fresh);
  }
  rmSync(candidate, { recursive: true, force: true, maxRetries: 5 });
  renameSync(fresh, candidate);
}

function retire() {
  // An interrupted cleanup may replay the already installed candidate. It
  // must never make the last complete copy disappear before the commit.
  renameRecord(seal, join(work, "retired-seal"));
  flush(work, true);
  renameRecord(marker, join(work, "retired-marker"));
  flush(dirname(marker), true);
}

function discardStage() {
  if (!existsSync(work)) return;
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  flush(dirname(work), true);
}

async function apply(recovering, verifiedDigest) {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  mkdirSync(scratch);
  const { plan, operations } = planPublication(scratch);
  for (const [index, [name, target]] of destinations.entries()) {
    const input = join(candidate, name);
    if (!existsSync(input)) continue;
    const staged = join(scratch, String(index));
    cpSync(input, staged, { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    plan(staged, target, name === "pi-better-subagents" || name === "pi-better-background-tasks");
  }
  const ops = operations();
  if (!recovering && !ops.length) return;
  const digest = verifiedDigest ?? fingerprint();
  flushTree(candidate);
  if (!recovering && !existsSync(join(candidate, "runtime-artifacts"))) {
    const saved = join(work, "package-copy");
    cpSync(candidate, saved, { recursive: true });
    flushTree(saved);
  }
  record(seal, digest);
  record(marker, digest);
  // Rename consumes scratch copies, not the immutable recovery files.
  // Flush replacements and rollback copies before exposing the first change.
  flushTree(scratch);
  try {
    await commit(ops, scratch);
  } catch (error) {
    // A failed recovery rolled back only to the interrupted state. Keep the
    // records in that case, so the next reader or writer can retry.
    if (!recovering && !(error instanceof AggregateError)) {
      flushParents(ops.flatMap(op => [op.from, op.to]));
      retire();
    }
    throw error;
  }
  // Include paths that were already installed by a previous, interrupted
  // attempt. A no-op replay must still make those directory entries durable.
  const installed = [];
  for (const [name, target] of destinations) {
    if (!existsSync(join(candidate, name))) continue;
    installed.push(target);
    if (lstatSync(target).isDirectory()) {
      for (const entry of readdirSync(join(candidate, name), { recursive: true }))
        installed.push(join(target, entry));
    }
  }
  if (process.platform === "win32") {
    for (const path of installed) if (lstatSync(path).isFile()) flush(path);
  }
  flushParents(installed, true);
  retire();
}

// Both entry points require the same workspace build lock.
export async function recoverPublication() {
  if (publicationPending()) {
    const digest = await recoverCandidate();
    await apply(true, digest);
  }
  discardStage();
}

export async function publishRuntime(generate) {
  mkdirSync(candidate, { recursive: true });
  try {
    await generate(candidate);
    await apply(false);
  } finally {
    if (!publicationPending()) discardStage();
  }
}

// MoveFileEx (Node's rename) can reject a destination still open for reading.
// NTFS supports replacing that directory entry while existing handles keep the
// old bytes. Only use this for regular files, without overriding read-only ACLs.
let windowsRename;
function getWindowsRename() {
  if (!windowsRename) {
    const require = createRequire(join(localServer, "package.json"));
    let ffi;
    try { ffi = require("@koromix/koffi-win32-x64"); }
    catch (error) {
      if (error.code === "MODULE_NOT_FOUND") return false; // Optional native dependency.
      throw error;
    }
    const kernel = ffi.load(join(process.env.SystemRoot, "System32", "kernel32.dll"));
    windowsRename = {
      move: kernel.func("int MoveFileExW(str16 from, str16 to, uint32_t flags)"),
      open: kernel.func("void *CreateFileW(str16 name, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)"),
      set: kernel.func("int SetFileInformationByHandle(void *handle, int kind, void *data, uint32_t size)"),
      close: kernel.func("int CloseHandle(void *handle)"),
    };
  }
  return windowsRename;
}

// Bound both phases by write-through metadata moves on the supported NTFS
// host. A missing optional native dependency still uses flushed file handles.
function renameRecord(from, to) {
  const native = process.platform === "win32" && process.arch === "x64" && getWindowsRename();
  if (!native) return renameSync(from, to);
  if (!native.move(from, to, 0x1 | 0x8 /* REPLACE_EXISTING | WRITE_THROUGH */))
    throw new Error("Failed to persist runtime publication record: " + to);
}

function replaceOpenFile(from, to) {
  const native = getWindowsRename();
  if (!native) return false;
  const { open, set, close } = native;
  const handle = open(from, 0x10000 /* DELETE */, 7, null, 3 /* OPEN_EXISTING */, 0x200000 /* OPEN_REPARSE_POINT */, null);
  if (!handle || BigInt.asIntN(64, handle) === -1n) return false;
  try {
    // x64 FILE_RENAME_INFO: flags, padding, null RootDirectory, byte count, WCHAR[].
    const name = Buffer.from(to, "utf16le");
    const info = Buffer.alloc(24 + name.length);
    info.writeUInt32LE(3, 0); // REPLACE_IF_EXISTS | POSIX_SEMANTICS
    info.writeUInt32LE(name.length, 16);
    name.copy(info, 20);
    return Boolean(set(handle, 22 /* FileRenameInfoEx */, info, info.length));
  } finally { close(handle); }
}

async function publishRename(from, to, previous) {
  const candidate = lstatSync(from);
  const delays = [50, 100, 200, 400, 800, 800, 800];
  for (let attempt = 0; ; attempt++) {
    try { renameSync(from, to); return; }
    catch (error) {
      if (error.code !== "EPERM" && error.code !== "EBUSY") throw error;
      if (attempt === delays.length) throw error;
      if (process.platform === "win32" && process.arch === "x64" && error.code === "EPERM" &&
          previous?.isFile() && replaceOpenFile(from, to)) return;
      // Keep the build lock and yield while a scanner or reader finishes.
      await delay(delays[attempt]);
      const source = lstatSync(from), target = lstatSync(to, { throwIfNoEntry: false });
      if (source.dev !== candidate.dev || source.ino !== candidate.ino ||
          target?.dev !== previous?.dev || target?.ino !== previous?.ino) {
        throw new Error(`Runtime client publication path changed: ${to}`, { cause: error });
      }
    }
  }
}

// Plan all three trees before changing any live file. Keep a private copy of
// every overwritten file; newly added paths and obsolete entries are reversible
// moves. Readers may still have the old files open during rollback.
function planPublication(work) {
  const changes = [], removals = [];
  const backup = () => join(work, "previous-" + (changes.length + removals.length));
  function plan(from, to, prune = true) {
    const previous = lstatSync(to, { throwIfNoEntry: false });
    if (!previous) {
      changes.push({ from, to, undo: from });
      return;
    }
    if (lstatSync(from).isFile()) {
      if (!previous.isFile()) throw new Error(`Expected generated file: ${to}`);
      if (readFileSync(from).equals(readFileSync(to))) return;
      const undo = backup();
      copyFileSync(to, undo);
      changes.push({ from, to, previous, undo });
      return;
    }
    if (!previous.isDirectory()) throw new Error(`Expected generated directory: ${to}`);
    const obsolete = new Set(readdirSync(to));
    for (const name of readdirSync(from)) {
      const dest = join(to, name);
      if (!obsolete.delete(name)) {
        // Resolve the requested spelling on the live filesystem. On a
        // case-sensitive volume a differently spelled sibling stays obsolete.
        const actual = lstatSync(dest, { throwIfNoEntry: false });
        if (actual) {
          const alias = [...obsolete].find(other => {
            const stat = lstatSync(join(to, other));
            return stat.dev === actual.dev && stat.ino === actual.ino;
          });
          if (!alias) throw new Error(`Ambiguous generated path: ${dest}`);
          obsolete.delete(alias);
          const original = join(to, alias);
          changes.push({ from: original, to: dest, previous: actual, undo: original });
        }
      }
      plan(join(from, name), dest, prune);
    }
    if (prune) for (const name of obsolete) {
      const original = join(to, name);
      removals.push({ from: original, to: backup(), undo: original });
    }
  }
  return { plan, operations: () => [...changes, ...removals] };
}

async function commit(operations, work) {
  const applied = [];
  try {
    for (const op of operations) {
      await publishRename(op.from, op.to, op.previous);
      applied.push(op);
    }
  } catch (failure) {
    const errors = [];
    for (const op of applied.reverse()) {
      try {
        if (op.from === op.undo) {
          await publishRename(op.to, op.from, lstatSync(op.from, { throwIfNoEntry: false }));
        } else {
          await publishRename(op.undo, op.to, lstatSync(op.to));
        }
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError([failure, ...errors], `Runtime rollback incomplete; retained backups in ${work}`);
    throw failure;
  }
}
