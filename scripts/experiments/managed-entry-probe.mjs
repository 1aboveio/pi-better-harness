import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync } from "node:fs";
import { createRequire, isBuiltin, registerHooks } from "node:module";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

// The native C1 fixture verifies the tree and controls the ACLs and marker.
// Nothing here publishes a release or turns the C1 tree into a StagedRuntime.
const nodeVersion = "24.14.1";
const nodeSha256 = "58e74bf02fc5bbacc41dcb8bef089961cd5bddd37830b87784e4fc624d145d1f";
const sdkVersion = "1.7.0";
const koffiVersion = "3.4.0";
const cases = ["strict", "volume-0x4", "profile-0x1201bf"];
const canonical = path => realpathSync.native(path);
const samePath = (a, b) => typeof a === "string" && isAbsolute(a) && relative(b, a) === "";
const json = path => JSON.parse(readFileSync(path, "utf8"));
const errorRecord = error => ({ code: error.code, message: error.message });
const sha256 = path => createHash("sha256").update(readFileSync(path)).digest("hex");

function inside(root, path) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function exactFile(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.nlink === 1 && samePath(canonical(path), path), `Expected an exact regular file: ${path}`);
  return path;
}

function importFile(root, path) {
  return import(pathToFileURL(exactFile(join(root, path))).href);
}

export function exactDependencyPaths(root) {
  const sdk = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  const koffi = join(root, "node_modules", "@koromix", "koffi-win32-x64");
  const sdkMetadata = exactFile(join(sdk, "package.json"));
  const koffiMetadata = exactFile(join(koffi, "package.json"));
  const sdkPackage = json(sdkMetadata), koffiPackage = json(koffiMetadata);
  assert.equal(sdkPackage.version, sdkVersion, "SDK package pin");
  assert.equal(sdkPackage.exports?.["."]?.import, "./dist/index.js", "SDK entry pin");
  assert.equal(koffiPackage.version, koffiVersion, "Koffi package pin");
  assert.equal(koffiPackage.main, "./index.js", "Koffi entry pin");
  return {
    sdkMetadata, koffiMetadata,
    sdkEntry: exactFile(join(sdk, "dist", "index.js")),
    koffiEntry: exactFile(join(koffi, "index.js")),
    addon: exactFile(join(koffi, "win32_x64", "koffi.node")),
  };
}

export function registerLoadGuard(root, evidence) {
  return registerHooks({ load(url, context, next) {
    if (isBuiltin(url)) return next(url, context);
    if (url.startsWith("file:") && inside(root, canonical(fileURLToPath(url)))) {
      evidence.inTreeLoads++;
      return next(url, context);
    }
    evidence.blocked.push(url);
    throw Object.assign(new Error(`Load outside the verified C1 tree: ${url}`), { code: "PI_C1_OUTSIDE_LOAD" });
  } });
}

function observedImages(paths) {
  const images = process.report.getReport().sharedObjects;
  return paths.map(expected => {
    const matches = images.filter(path => basename(path).toLowerCase() === basename(expected).toLowerCase());
    assert.equal(matches.length, 1, `Expected one loaded Windows image named ${basename(expected)}`);
    assert.ok(samePath(canonical(matches[0]), canonical(expected)), `Unexpected Windows image: ${matches[0]}`);
    return matches[0];
  });
}

export async function guardedImports(root, marker, system) {
  const evidence = { status: "failed", inTreeLoads: 0, blocked: [] };
  const hooks = registerLoadGuard(root, evidence);
  try {
    const paths = evidence.paths = exactDependencyPaths(root);
    const markerUrl = pathToFileURL(exactFile(marker)).href;
    assert.deepEqual(json(marker), { fixture: "outside-data" }, "Expected the inert C1 negative control");
    await assert.rejects(import(markerUrl, { with: { type: "json" } }), { code: "PI_C1_OUTSIDE_LOAD" });
    evidence.negativeControl = { url: markerUrl, code: "PI_C1_OUTSIDE_LOAD" };

    const sdk = await import(pathToFileURL(paths.sdkEntry).href);
    assert.equal(sdk.VERSION, sdkVersion, "SDK runtime version");
    evidence.sdkVersion = sdk.VERSION;
    const require = createRequire(import.meta.url);
    const koffi = require(paths.koffiEntry);
    assert.equal(typeof koffi.load, "function", "Koffi native API");
    assert.strictEqual(koffi, require(paths.addon), "Koffi wrapper must export the verified addon");
    evidence.koffiVersion = koffiVersion;

    const { readOwnBuild } = await importFile(root, "src/startup/artifact.ts");
    const build = evidence.build = readOwnBuild();
    assert.deepEqual(build, json(exactFile(join(root, "managed-build.json"))));
    assert.equal(build.platform, "win32-x64");
    assert.equal(build.nodeVersion, process.versions.node);
    assert.equal(build.piSdkVersion, sdk.VERSION);
    assert.equal(typeof (await importFile(root, "src/server.ts")).startDaemon, "function");
    const { windowsProcessStart } = await importFile(root, "src/runtime/windows-native.ts");
    const start = windowsProcessStart(process.pid);
    assert.match(start, /^\d+$/, "Native query must return the process creation time");
    evidence.processIdentity = { pid: process.pid, start };
    evidence.loadedImages = observedImages([process.execPath, paths.addon,
      ...["kernel32.dll", "advapi32.dll", "ntdll.dll"].map(name => join(system, "System32", name))]);
    assert.deepEqual(evidence.blocked, [markerUrl], "Unexpected out-of-tree load requests");
    evidence.status = "passed";
  } catch (error) {
    evidence.error = errorRecord(error);
  } finally {
    hooks.deregister();
  }
  return evidence;
}

function runGuardedImports(root, marker, system, cwd, env) {
  const prefix = "MANAGED_ENTRY_IMPORTS=";
  const source = `import { guardedImports } from ${JSON.stringify(import.meta.url)};
    console.log(${JSON.stringify(prefix)} + JSON.stringify(await guardedImports(...process.argv.slice(1))));`;
  const result = spawnSync(process.execPath, ["--no-global-search-paths", "--no-compilation-cache", "--input-type=module", "-e", source, root, marker, system], {
    cwd, env, encoding: "utf8", timeout: 45_000, maxBuffer: 1024 * 1024, windowsHide: true,
  });
  const line = result.stdout?.split(/\r?\n/).findLast(line => line.startsWith(prefix));
  if (result.status === 0 && line) return JSON.parse(line.slice(prefix.length));
  return { status: "failed", exitCode: result.status, signal: result.signal,
    error: result.error ? errorRecord(result.error) : { message: "Guarded import child returned no successful observation" },
    stdoutTail: result.stdout?.slice(-4096), stderrTail: result.stderr?.slice(-4096) };
}

export function observeCacheAdmission(root, testCase, anchor, checkLocalRuntimeRoot) {
  const evidence = { path: root, check: "checkLocalRuntimeRoot(create=false)" };
  try {
    assert.ok(samePath(checkLocalRuntimeRoot(root, false), root), "Production cache check did not return the C1 path");
  } catch (error) {
    const refusal = { ...errorRecord(error), path: error.path, reason: error.reason, ace: error.ace, ntstatus: error.ntstatus };
    const mask = testCase === "volume-0x4" ? 0x4 : 0x1201bf;
    const flags = testCase === "volume-0x4" ? 0 : 3;
    const expected = testCase !== "strict" && samePath(refusal.path, anchor)
      && refusal.reason === `untrusted Allow access mask 0x${mask.toString(16)}`
      && refusal.ace?.scope === "code-ancestor" && refusal.ace?.mask === mask && refusal.ace?.flags === flags;
    return { ...evidence, status: expected ? "refused" : "failed", refusal };
  }
  if (testCase !== "strict") return { ...evidence, status: "failed", error: { message: "Production cache check unexpectedly admitted the negative ACL control" } };
  return { ...evidence, status: "admitted" };
}

function logTail(path) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size, 8192));
    const bytes = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8", 0, bytes).trim();
  } finally { closeSync(fd); }
}

async function runLifecycle(runtime, cwd, env, build, stages) {
  const { root, node } = runtime;
  const { ownWindowsWorkerTree } = await importFile(root, "src/runtime/windows-native.ts");
  const { inspectDaemonOwner, ownerIdentityVerified } = await importFile(root, "src/daemon-owner.ts");
  const { runtimeRoot } = await importFile(root, "src/runtime/root.ts");
  const { socketPathFor } = await importFile(root, "src/runtime/socket.ts");
  const { runtimeStatus } = await importFile(root, "src/runtime/client.ts");
  const agent = join(cwd, "agent");
  const { agentDir, serverDir } = runtimeRoot(agent, join(agent, "server"));
  const socket = socketPathFor(serverDir);
  const entry = exactFile(join(root, "src", "cli.ts"));
  // This probe process owns the kill-on-close job before it starts the normal
  // CLI. A deadline or an outer fixture timeout cannot orphan its descendants.
  ownWindowsWorkerTree();
  const logPath = join(cwd, "cli.log");
  const fd = openSync(logPath, "wx");
  let child, terminal;
  try {
    child = spawn(node, [entry, "--agent", "pi"], {
      cwd: serverDir, env: { ...env, PI_CODING_AGENT_DIR: agentDir, PI_SERVER_DIR: serverDir,
        PI_SERVER_RUNTIME_IDLE_MS: "12000", PI_SERVER_DAEMON_IDLE_MS: "12000" },
      windowsHide: true, stdio: ["ignore", fd, fd],
    });
  } finally { closeSync(fd); }
  const exit = new Promise(resolve => {
    child.once("error", error => resolve(terminal = { error: errorRecord(error) }));
    child.once("exit", (code, signal) => resolve(terminal = { code, signal }));
  });
  const cli = stages.cli = { status: "started", entry, pid: child.pid, logPath, admission: "ordinary-startup", containment: "kill-on-close-job" };
  const readiness = stages.readiness = { status: "failed", socket };
  let owner;
  try {
    const deadline = Date.now() + 25_000;
    let status;
    while (!terminal && Date.now() < deadline) {
      try { status = await runtimeStatus(socket, agentDir, { build }, 1000); break; }
      catch (error) {
        if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
        await delay(100);
      }
    }
    assert.ok(status, terminal?.error?.message ?? (terminal ? "Server CLI exited before readiness" : "Server readiness deadline exceeded"));
    assert.deepEqual(status.build, build, "Running Server build identity");
    assert.equal(status.nodeVersion, nodeVersion);
    assert.equal(status.agentDir, agentDir);
    assert.equal(status.serverDir, serverDir);
    const daemon = inspectDaemonOwner(serverDir), guardian = inspectDaemonOwner(serverDir, "guardian-owner");
    assert.equal(daemon.status, "live");
    assert.equal(guardian.status, "live");
    assert.equal(guardian.owner.pid, child.pid, "Readiness must come from this CLI's guardian");
    assert.equal(daemon.owner.token, status.instanceId, "Readiness must match the live daemon claim");
    assert.ok(ownerIdentityVerified(daemon.owner) && ownerIdentityVerified(guardian.owner), "Windows owner creation times must match");
    owner = daemon.owner;
    Object.assign(readiness, { status: "passed", build: status.build, nodeVersion: status.nodeVersion,
      agentDir, serverDir, instanceId: status.instanceId, daemonPid: owner.pid, daemonStart: owner.start, guardianStart: guardian.owner.start });
  } catch (error) {
    readiness.error = errorRecord(error);
  }

  const stopped = await Promise.race([exit, delay(25_000, undefined, { ref: false })]);
  cli.exit = stopped ?? { deadlineExceeded: true };
  try { cli.logTail = logTail(logPath); }
  catch (error) { cli.logReadError = errorRecord(error); }
  const idleStop = stages.idleStop = { status: "failed" };
  try {
    assert.ok(stopped, "Server CLI did not exit by the cleanup deadline");
    assert.equal(stopped.code, 0, stopped.error?.message ?? (cli.logTail || "Server CLI exited unsuccessfully"));
    const checkpoint = json(join(serverDir, "clean-stop.json"));
    assert.equal(checkpoint.reason, "clean-stop");
    assert.ok(owner, "No verified live owner to match against the clean-stop receipt");
    assert.equal(checkpoint.pid, owner.pid);
    assert.equal(checkpoint.token, owner.token);
    assert.equal(inspectDaemonOwner(serverDir).status, "missing");
    assert.equal(inspectDaemonOwner(serverDir, "guardian-owner").status, "missing");
    Object.assign(idleStop, { status: "passed", checkpoint: { pid: checkpoint.pid, token: checkpoint.token, reason: checkpoint.reason } });
  } catch (error) {
    idleStop.error = errorRecord(error);
  } finally { child.unref(); }
}

async function main([tree, testCase, ...extra]) {
  const stages = { guardedImports: { status: "not-attempted" }, cacheAdmission: { status: "not-attempted" },
    cli: { status: "not-attempted" }, readiness: { status: "not-attempted" }, idleStop: { status: "not-attempted" } };
  const result = { probe: "managed-entry", schemaVersion: 1, case: testCase ?? null, status: "failed", stages,
    scope: { provenanceAndAclControls: "native-C1-fixture", imports: "load-hook-only",
      nativeImages: "point-in-time", cli: "stock-fresh-namespace-after-production-cache-check" } };
  let phase = "preflight", scratch;
  try {
    assert.ok(tree && cases.includes(testCase) && !extra.length,
      "Usage: node managed-entry-probe.mjs <verified-c1-tree> <strict|volume-0x4|profile-0x1201bf>");
    assert.equal(`${process.platform}-${process.arch}`, "win32-x64", "Native observation requires Windows x64");
    assert.equal(process.versions.node, nodeVersion, "Use the pinned Node");
    assert.ok(!process.execArgv.length && !process.env.NODE_OPTIONS && !process.env.NODE_PATH,
      "Launch the probe directly with no Node flags, NODE_OPTIONS or NODE_PATH");
    const root = canonical(resolve(tree)), cwd = canonical(process.cwd());
    assert.ok(!inside(root, cwd), "Run from a separate C1 fixture directory");
    const parent = dirname(root);
    const anchor = testCase === "volume-0x4" ? parse(root).root : testCase === "profile-0x1201bf" ? dirname(parent) : parent;
    const marker = join(anchor, "node_modules", "pi-1066-marker", "marker.json");
    const system = canonical(process.env.SystemRoot), node = canonical(process.execPath);
    const hash = sha256(node);
    assert.equal(hash, nodeSha256, "Windows x64 Node executable integrity");
    const env = { SystemRoot: system, PATH: join(system, "System32") };
    const groups = execFileSync(join(system, "System32", "whoami.exe"), ["/groups", "/fo", "csv"], {
      cwd, env, encoding: "utf8", timeout: 10_000, windowsHide: true,
    });
    assert.doesNotMatch(groups, /S-1-5-32-544|S-1-16-(?:12288|16384|20480)/, "Expected an ordinary Windows user token");
    const runtime = result.runtime = { root, anchor, node, sha256: hash, nodeVersion, ordinaryUser: true };
    scratch = canonical(mkdtempSync(join(cwd, ".managed-entry-")));
    Object.assign(env, { HOME: scratch, USERPROFILE: scratch, TEMP: scratch, TMP: scratch, NODE_DISABLE_COMPILE_CACHE: "1" });

    phase = "guardedImports";
    stages.guardedImports = runGuardedImports(root, marker, system, scratch, env);
    if (stages.guardedImports.status !== "passed") result.error = { phase, ...stages.guardedImports.error };

    phase = "cacheAdmission";
    const { checkLocalRuntimeRoot } = await importFile(root, "src/startup/stage-local.ts");
    stages.cacheAdmission = observeCacheAdmission(root, testCase, anchor, checkLocalRuntimeRoot);
    if (stages.cacheAdmission.status === "failed") {
      result.error ??= { phase, ...(stages.cacheAdmission.refusal ?? stages.cacheAdmission.error) };
    }
    if (!result.error && stages.cacheAdmission.status === "admitted") {
      phase = "cli";
      await runLifecycle(runtime, scratch, env, stages.guardedImports.build, stages);
      if (stages.readiness.error) result.error = { phase: "readiness", ...stages.readiness.error };
      else if (stages.idleStop.error) result.error = { phase: "idleStop", ...stages.idleStop.error };
    }
  } catch (error) {
    result.error ??= { phase, ...errorRecord(error) };
  } finally {
    if (scratch) {
      try {
        if (stages.cli.status === "started" && stages.idleStop.status !== "passed") {
          throw new Error(`CLI shutdown is unverified. Its job closes at probe exit. Fixture retained at ${scratch}`);
        }
        rmSync(scratch, { recursive: true, maxRetries: 3, retryDelay: 100 });
        stages.cleanup = { status: "passed" };
      } catch (error) {
        stages.cleanup = { status: "failed", ...errorRecord(error) };
        result.error ??= { phase: "cleanup", ...errorRecord(error) };
      }
    }
  }
  if (result.error) process.exitCode = 1;
  else result.status = "observed";
  console.log(JSON.stringify(result));
}

if (import.meta.main) await main(process.argv.slice(2));
