import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { json } from "node:stream/consumers";
import { gunzipSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { digest, localStageIdentity, nodeDistribution, stable, validatePayload, validateStaged } from "./format.ts";

const [work, installRoot, expectedSha, requestedMode, expectedBuildId] = process.argv.slice(2) as [string, string, string, string, string | undefined];
const callerCleans = process.argv[7] === "--caller-cleans";
const cleanLocalStage = callerCleans && process.argv[8] === "--clean-local-stage";
// A detached caller can close its pipes before a waiting installer acquires
// the build lock. EOF on stdin cancels preparation and reaches finally.
if (requestedMode === "local" || cleanLocalStage) process.stderr.on("error", () => {});
const expectedStage = process.argv[9];
// A cached verifier leaves its stage to the live caller and removes it only after losing that parent.
const verifyingCaller = Number(process.argv[10]);
let lock: string | undefined;
let acquired = false;
let ownsWork = false;
let candidate: string | undefined;
function cancelled() { if (existsSync(join(work, "cancel"))) throw new Error("installation cancelled"); }
async function publishRelease(source: string, target: string) {
  // External readers can hold a Windows handle even after staging has finished.
  // Keep the build lock and retry only the final rename of this same candidate.
  const retryDelays = [50, 100, 200, 400, 800, 800, 800];
  const original = lstatSync(source);
  for (let attempt = 0; ; attempt++) {
    cancelled();
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error("permission: publication target already exists");
    const current = lstatSync(source);
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== original.dev || current.ino !== original.ino) {
      throw new Error("permission: publication candidate changed");
    }
    try { renameSync(source, target); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY") throw error;
      if (attempt >= retryDelays.length) {
        process.stderr.write(`Release publication still blocked after ${attempt + 1} rename attempts.\n`);
        throw error;
      }
      await delay(retryDelays[attempt]);
    }
  }
}
function plainDirectory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error(`permission: unsafe directory ${path}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
}
async function inventory(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  function* files(path: string): Generator<{ rel: string; full: string; mode: number; size: number }> {
    cancelled();
    for (const name of readdirSync(join(root, path)).sort()) {
      const rel = path ? `${path}/${name}` : name;
      if (rel === "integrity.json") continue;
      const full = join(root, rel);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        const target = realpathSync(full);
        const relTarget = relative(realpathSync(root), target);
        if (relTarget === ".." || relTarget.startsWith(`..${sep}`) || isAbsolute(relTarget)) throw new Error(`corrupt cache: symlink escape ${rel}`);
        result[rel] = `link:${readlinkSync(full)}`;
      } else if (stat.isDirectory()) yield* files(rel);
      else if (stat.isFile()) yield { rel, full, mode: stat.mode & 0o111, size: stat.size };
      else throw new Error(`corrupt cache: special file ${rel}`);
    }
  }
  let batch: Array<{ rel: string; full: string; mode: number; size: number }> = [];
  let bytes = 0;
  async function hashBatch() {
    cancelled();
    const reads = await Promise.allSettled(batch.map(async file => {
      result[file.rel] = `${file.mode}:${digest(await readFile(file.full))}`;
    }));
    for (const read of reads) if (read.status === "rejected") throw read.reason;
    batch = [];
    bytes = 0;
  }
  // Overlap small reads on cold disks. Verify a large file in its own batch.
  for (const file of files("")) {
    if (batch.length && (batch.length >= 16 || bytes + file.size > 8 * 1024 * 1024)) await hashBatch();
    batch.push(file);
    bytes += file.size;
  }
  await hashBatch();
  return result;
}
function seal(root: string) {
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) seal(path);
    else chmodSync(path, stat.mode & 0o111 ? 0o500 : 0o400);
  }
  chmodSync(root, 0o500);
}
function removeOwned(path: string) {
  // Undo this attempt's sealing only; never touch a published release.
  if (!existsSync(path)) return;
  function writable(dir: string) {
    chmodSync(dir, 0o700);
    for (const name of readdirSync(dir)) { const p = join(dir, name); if (lstatSync(p).isDirectory() && !lstatSync(p).isSymbolicLink()) writable(p); }
  }
  writable(path);
  rmSync(path, { recursive: true, force: true });
}

try {
  if (cleanLocalStage && (!["online", "local", "reuse-only"].includes(requestedMode) || !expectedStage || dirname(work) !== installRoot || !basename(work).startsWith(".stage-") ||
      process.cwd() !== work || localStageIdentity(work) !== expectedStage)) throw new Error("permission: unexpected private stage identity");
  writeFileSync(join(work, "installer.pid"), String(process.pid), { flag: "wx", mode: 0o600 });
  ownsWork = true;
  cancelled();
  const archivePath = join(work, "artifact.gz");
  const archive = lstatSync(archivePath);
  if (!archive.isFile() || archive.isSymbolicLink() || archive.size > 32 * 1024 * 1024) throw new Error("artifact integrity mismatch or size limit");
  const bytes = readFileSync(archivePath);
  if (bytes.length > 32 * 1024 * 1024 || digest(bytes) !== expectedSha) throw new Error("artifact integrity mismatch or size limit");
  const payload = validatePayload(JSON.parse(gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }).toString()));
  if ((requestedMode === "reuse-only" || expectedBuildId !== undefined) && payload.build.contentId !== expectedBuildId) throw new Error("cached artifact build identity mismatch");
  if (`${process.platform}-${process.arch}` !== payload.build.platform || process.versions.node !== payload.build.nodeVersion) throw new Error("unsupported platform or Node version mismatch");
  if (realpathSync(installRoot) !== resolve(installRoot)) throw new Error("permission: install root contains symlink");
  const releases = join(installRoot, "releases");
  const locks = join(installRoot, "locks");
  plainDirectory(releases); plainDirectory(locks);
  const finalRoot = join(releases, payload.build.contentId);
  lock = join(locks, payload.build.contentId);
  // Never reclaim an owner on elapsed time. A crashed owner requires explicit repair.
  const deadline = Date.now() + 300_000;
  let reportedWait = false;
  for (;;) {
    cancelled();
    // Published releases are immutable. A verifier can wait for an active
    // publisher without leaving a writer lock if the verifier is terminated.
    if (requestedMode !== "reuse-only") {
      try { mkdirSync(lock, { mode: 0o700 }); acquired = true; break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const owner = lstatSync(lock, { throwIfNoEntry: false });
    if (!owner) {
      if (requestedMode === "reuse-only") break;
      continue;
    }
    if (!owner.isDirectory() || owner.isSymbolicLink()) throw new Error("permission: unsafe build lock");
    if (!reportedWait) { process.stderr.write("Waiting for runtime build owner; the lock will not be reclaimed by age.\n"); reportedWait = true; }
    if (Date.now() >= deadline) throw new Error("build lock busy: owner was not reclaimed");
    await delay(200);
  }
  if (acquired) writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, work }), { flag: "wx", mode: 0o600 });
  const distribution = nodeDistribution(payload.build.platform, payload.build.nodeVersion, payload.build.nodeIntegrity);
  const runtime = validateStaged({ format: 1, build: payload.build, root: finalRoot, node: join(finalRoot, distribution.nodePath), entrypoint: join(finalRoot, "src/cli.ts"), manifestPath: join(finalRoot, "runtime.json"), installRoot });
  const release = lstatSync(finalRoot, { throwIfNoEntry: false });
  if (release) {
    if (release.isSymbolicLink()) throw new Error("corrupt cache: release symlink");
    if (!release.isDirectory()) throw new Error("corrupt cache: expected release directory");
    for (const path of [runtime.manifestPath, join(finalRoot, "integrity.json"), ...payload.files.map((file) => join(finalRoot, file.path))]) {
      if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) throw new Error(`corrupt cache: expected regular file ${path}`);
    }
    const verified = await inventory(finalRoot);
    if (stable(verified) !== stable(JSON.parse(readFileSync(join(finalRoot, "integrity.json"), "utf8")))) throw new Error("corrupt cache: runtime closure integrity mismatch");
    if (stable(JSON.parse(readFileSync(runtime.manifestPath, "utf8"))) !== stable(runtime)) throw new Error("corrupt cache: manifest mismatch");
    for (const file of payload.files) if (verified[file.path]?.split(":")[1] !== digest(Buffer.from(file.data, "base64"))) throw new Error(`corrupt cache: source mismatch ${file.path}`);
    cancelled();
    process.stdout.write(JSON.stringify(runtime));
  } else {
    if (requestedMode === "reuse-only") throw new Error("reuse-only: release absent");
    // Only the lock owner can request downloads. A disconnected caller leaves
    // EOF instead of a plan, so we release the lock without starting npm.
    let mode = requestedMode;
    let registry = process.env.npm_config_registry;
    if (requestedMode === "local") {
      process.stderr.write("prepare-local-npm\n");
      const plan = await json(process.stdin) as { mode: string; registry?: string };
      cancelled();
      if (plan.mode !== "offline" && !(plan.mode === "online" && plan.registry)) throw new Error("Local npm preparation failed");
      mode = plan.mode;
      registry = plan.registry;
    }
    candidate = join(work, "release");
    removeOwned(candidate);
    mkdirSync(candidate, { mode: 0o700 });
    for (const file of payload.files) {
      const path = join(candidate, file.path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, Buffer.from(file.data, "base64"), { flag: "wx", mode: 0o600 });
    }
    cpSync(join(work, "artifact.gz"), join(candidate, "artifact.gz"));
    const deps = join(work, "dependencies");
    plainDirectory(deps);
    for (const file of ["package.json", "package-lock.json"]) cpSync(join(candidate, "scripts/private-runtime", file), join(deps, file));
    const home = join(work, "home");
    plainDirectory(home); plainDirectory(join(home, "agent"));
    // Windows can retain handles to an executed image. Run the pinned Node
    // from scratch so publication never has to move an image we launched.
    const node = join(work, distribution.nodePath);
    const npm = join(work, distribution.npmPath);
    const system = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, USERPROFILE: home, TEMP: home, TMP: home } : {};
    const env = { ...system, HOME: home, PATH: [dirname(node), ...(process.platform === "win32" ? [] : ["/usr/bin", "/bin"])].join(delimiter), PI_CODING_AGENT_DIR: join(home, "agent"), PI_SERVER_DIR: join(home, "server"), npm_config_userconfig: join(home, "npmrc"), npm_config_globalconfig: join(home, "global-npmrc"), npm_config_cache: join(work, "npm-cache"), npm_config_update_notifier: "false" };
    writeFileSync(env.npm_config_userconfig, ""); writeFileSync(env.npm_config_globalconfig, "");
    function npmRun(args: string[]) {
      cancelled();
      const child = spawnSync(node, [npm, ...args, "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: deps,
        env: { ...env, npm_config_registry: mode === "online" ? registry : undefined },
        windowsHide: true, encoding: "utf8", timeout: 240_000, maxBuffer: 4 * 1024 * 1024 });
      cancelled();
      return child;
    }
    if (mode === "offline") {
      const archives = readdirSync(join(work, "archives")).map(name => join(work, "archives", name));
      // Bound parallel reads without starting a fresh npm process per dependency.
      const batch = callerCleans ? 12 : 1;
      for (let i = 0; i < archives.length; i += batch) {
        const result = npmRun(["cache", "add", ...archives.slice(i, i + batch), "--offline"]);
        if (result.status !== 0) throw new Error(`dependency cache import: ${result.stderr}`);
      }
    }
    const installed = npmRun(["ci", ...(mode === "offline" ? ["--offline"] : [] )]);
    if (installed.status !== 0) {
      if (mode === "online" && !/ENOSPC|EACCES|EPERM/.test(installed.stderr)) {
        process.stderr.write(`dependency download failed; client upload required: ${installed.stderr}`);
        process.exitCode = 75;
      } else throw new Error(`dependency installation: ${installed.error ?? installed.stderr}`);
    } else {
      renameSync(join(deps, "node_modules"), join(candidate, "node_modules"));
      writeFileSync(join(candidate, "managed-build.json"), stable(payload.build));
      writeFileSync(join(candidate, "runtime.json"), stable(runtime));
      const check = spawnSync(node, ["--input-type=module", "-e", `const sdk = await import('@earendil-works/pi-coding-agent'); if (sdk.VERSION !== ${JSON.stringify(payload.build.piSdkVersion)}) throw new Error('SDK version mismatch'); await import('./src/server.ts');`], { cwd: candidate, env, windowsHide: true, encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024 });
      if (check.status !== 0) throw new Error(`isolated import/version check: ${check.error ?? check.stderr}`);
      cancelled();
      cpSync(join(work, "node"), join(candidate, "node"), { recursive: true, dereference: false, verbatimSymlinks: true });
      seal(candidate);
      // macOS requires write permission on a directory while renaming it.
      chmodSync(candidate, 0o700);
      writeFileSync(join(candidate, "integrity.json"), stable(await inventory(candidate)), { mode: 0o400 });
      await publishRelease(candidate, finalRoot);
      candidate = undefined;
      chmodSync(finalRoot, 0o500);
      process.stdout.write(JSON.stringify(runtime));
    }
  }
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code;
  process.stderr.write(`Runtime staging ${code === "ENOSPC" ? "disk space" : code === "EACCES" || code === "EPERM" ? "permission" : "verification/install"}: ${String(error)}\n`);
  process.exitCode = 1;
} finally {
  // Publication is finished. A busy private staging directory must not block
  // the next installer from acquiring this build.
  if (acquired && lock) rmSync(lock, { recursive: true, force: true, maxRetries: 3 });
  const sameStage = !cleanLocalStage || (ownsWork && localStageIdentity(work) === expectedStage);
  if (candidate && sameStage) removeOwned(candidate);
  if (ownsWork) {
    if (cleanLocalStage && process.ppid !== verifyingCaller) {
      if (localStageIdentity(work) === expectedStage) rmSync(work, { recursive: true, force: true, maxRetries: 3 });
    } else {
      rmSync(join(work, "installer.pid"), { force: true });
      if (!callerCleans && existsSync(join(work, "cancel"))) removeOwned(work);
    }
  }
}
