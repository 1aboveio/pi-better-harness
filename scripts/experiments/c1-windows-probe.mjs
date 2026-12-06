import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, findPackageJSON, isBuiltin, registerHooks } from "node:module";
import { release, version } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// #1066 fixture contract: the verified C1 tree below <ancestor> has
// package.json, node_modules and decoded src. <ancestor>/node_modules/
// pi-1066-marker holds the two JSON files below. Use the same marker in strict.
// For volume-0x4, <ancestor> is the isolated NTFS volume root. For profile-
// 0x1201bf, it is the synthetic profile ancestor bearing the exact ACE.
// Run from a separate disposable CWD, with no NODE_OPTIONS or preloads. The
// harness verifies the tree and executable before starting Node and owns the
// ordinary/peer identities, exact ACE controls, and marker provenance. It
// must finish all writes before the probe starts and protect the C1 child.
const nodeVersion = "24.14.1";
const nodeSha256 = "58e74bf02fc5bbacc41dcb8bef089961cd5bddd37830b87784e4fc624d145d1f";
const cases = ["strict", "volume-0x4", "profile-0x1201bf"];
const marker = "pi-1066-marker";
const absent = "pi-1066-marker-absent";
const markerPackage = { name: marker, exports: "./marker.json" };
const markerData = { fixture: "outside-data" };
const sdkPackage = "@earendil-works/pi-coding-agent";
const koffiPackage = "@koromix/koffi-win32-x64";
const childPrefix = "C1_PROBE_RESULT=";

const compare = path => process.platform === "win32" ? path.toLowerCase() : path;
const same = (a, b) => compare(a) === compare(b);
const canonical = path => realpathSync.native(path);
const readJson = path => JSON.parse(readFileSync(path, "utf8"));

function inside(root, path) {
  const rel = relative(compare(root), compare(path));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function fixtureJson(path, expected) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.size <= 4096 && same(canonical(path), path), `Expected a plain JSON fixture file: ${path}`);
  assert.deepEqual(readJson(path), expected, `Unexpected fixture JSON: ${path}`);
}

function checkedPath(actual, expected) {
  assert.equal(typeof actual, "string", `Resolver did not return a path for ${expected}`);
  assert.equal(compare(canonical(actual)), compare(expected), `Unexpected resolver path: ${actual}`);
  return actual;
}

function missing(operation, code) {
  try { operation(); }
  catch (error) {
    assert.equal(error.code, code, error.message);
    return { code };
  }
  assert.fail(`Missing-package control unexpectedly resolved (expected ${code})`);
}

// import.meta comes from the stdin ESM bootstrap rooted in the verified tree.
// The resolver queries below use the stock algorithms. Only the subsequent
// JSON loads are guarded, and their evidence explicitly carries that scope.
async function observeResolver(root, testCase, esm, evidence) {
  assert.equal(compare(dirname(fileURLToPath(esm.url))), compare(root), "Expected in-tree ESM parent");
  const require = createRequire(esm.url);
  const cjs = require.resolve(marker);
  const anchor = dirname(dirname(dirname(cjs)));
  assert.ok(!same(root, anchor) && inside(anchor, root), `Expected the marker at a code ancestor: ${cjs}`);
  if (testCase === "volume-0x4") assert.ok(same(anchor, parse(root).root), "Place the marker at the isolated NTFS volume root");
  if (testCase === "profile-0x1201bf") assert.ok(!same(anchor, parse(root).root), "Place the marker at the synthetic profile ancestor");
  const markerRoot = join(anchor, "node_modules", marker);
  const pkg = join(markerRoot, "package.json");
  const data = join(markerRoot, "marker.json");
  const local = join(root, "package.json");
  fixtureJson(pkg, markerPackage);
  fixtureJson(data, markerData);
  assert.ok(!inside(root, data), "Expected marker outside the verified tree");

  evidence.parent = esm.url;
  evidence.outsideMarker = { ancestor: anchor };
  evidence.outsideMarker.cjsResolve = checkedPath(cjs, data);
  evidence.outsideMarker.esmResolve = checkedPath(fileURLToPath(esm.resolve(marker)), data);
  evidence.outsideMarker.findPackageJSON = checkedPath(findPackageJSON(marker, esm.url), pkg);
  evidence.insideControl = {
    cjsResolve: checkedPath(require.resolve("./package.json"), local),
    esmResolve: checkedPath(fileURLToPath(esm.resolve("./package.json")), local),
    findPackageJSON: checkedPath(findPackageJSON(".", esm.url), local),
  };
  evidence.missingControl = {
    cjsResolve: missing(() => require.resolve(absent), "MODULE_NOT_FOUND"),
    esmResolve: missing(() => esm.resolve(absent), "ERR_MODULE_NOT_FOUND"),
    findPackageJSON: missing(() => findPackageJSON(absent, esm.url), "ERR_MODULE_NOT_FOUND"),
  };

  let markerLoads = 0;
  const hooks = registerHooks({ load(url, context, next) {
    const path = fileURLToPath(url);
    assert.ok(same(path, local) || same(path, data), `Unexpected JSON load target: ${url}`);
    checkedPath(path, path);
    if (same(path, data)) markerLoads++;
    const result = next(url, { ...context, format: "json" });
    assert.equal(result.format, "json", `Expected JSON data only: ${url}`);
    return result;
  } });
  try {
    evidence.outsideMarker.cjsData = require(marker);
    assert.equal(markerLoads, 1, "Expected the CJS marker load to pass through the JSON-only hook");
    delete require.cache[evidence.outsideMarker.cjsResolve];
    evidence.outsideMarker.esmData = (await esm.loadJson(marker)).default;
    assert.equal(markerLoads, 2, "Expected a separate ESM marker load through the JSON-only hook");
    assert.deepEqual(evidence.outsideMarker.cjsData, markerData);
    assert.deepEqual(evidence.outsideMarker.esmData, markerData);
    const localData = readJson(local);
    assert.deepEqual(require("./package.json"), localData);
    assert.deepEqual((await esm.loadJson("./package.json")).default, localData);
    evidence.insideControl.cjsAndEsmData = "matched";
    evidence.outsideMarker.loadMethod = "stock-resolution-with-JSON-only-load-hook";
  } finally {
    hooks.deregister();
  }
}

function imageSnapshot(root, system, executable) {
  const paths = process.report.getReport().sharedObjects;
  assert.ok(Array.isArray(paths) && paths.length > 0, "Missing Windows loaded-image report");
  return paths.map(path => {
    assert.ok(isAbsolute(path), `Unexpected image path: ${path}`);
    const real = canonical(path);
    const origin = same(real, executable) ? "pinned-node" : inside(root, real) ? "verified-c1-tree"
      : inside(system, real) ? "windows-root" : "other-out-of-tree";
    return { path, canonicalPath: real, origin };
  });
}

async function observeImports(root, esm, evidence) {
  const system = canonical(process.env.SystemRoot);
  const executable = canonical(process.execPath);
  const system32 = join(system, "System32");
  const server = pathToFileURL(join(root, "src", "server.ts")).href;
  const native = pathToFileURL(join(root, "src", "runtime", "windows-native.ts")).href;
  const sdkDir = join(root, "node_modules", ...sdkPackage.split("/"));
  const koffiDir = join(root, "node_modules", ...koffiPackage.split("/"));
  const addon = join(koffiDir, "win32_x64", "koffi.node");
  const tuiAddon = join(root, "node_modules", "@earendil-works", "pi-tui", "native", "win32", "prebuilds", "win32-x64", "win32-platform.node");

  evidence.cwd = process.cwd();
  evidence.imagesBeforeImports = imageSnapshot(root, system, executable);
  evidence.outsideLoadsBlocked = [];
  evidence.inTreeLoadCount = 0;
  // The verified tree supplies executable code. Record and block other file
  // loads on this hook's path. Default resolution can still read metadata.
  const hooks = registerHooks({ load(url, context, next) {
    if (isBuiltin(url)) return next(url, context);
    if (url.startsWith("file:") && inside(root, canonical(fileURLToPath(url)))) {
      evidence.inTreeLoadCount++;
      return next(url, context);
    }
    evidence.outsideLoadsBlocked.push(url);
    throw new Error(`C1 import load outside the verified tree: ${url}`);
  } });
  try {
    const sdkMetadata = checkedPath(findPackageJSON(sdkPackage, server), join(sdkDir, "package.json"));
    const sdkEntry = fileURLToPath(esm.resolve(sdkPackage, server));
    const koffiEntry = createRequire(native).resolve(koffiPackage);
    evidence.resolved = { sdkMetadata, sdkEntry, koffiEntry };
    assert.ok(inside(sdkDir, canonical(sdkEntry)), `SDK entry outside the pinned package: ${sdkEntry}`);
    assert.ok(inside(koffiDir, canonical(koffiEntry)), `Koffi entry outside the pinned package: ${koffiEntry}`);
    assert.equal(readJson(sdkMetadata).version, "1.7.0", "SDK metadata pin");
    evidence.koffiVersion = readJson(checkedPath(join(koffiDir, "package.json"), join(koffiDir, "package.json"))).version;
    assert.equal(evidence.koffiVersion, "3.4.0", "Koffi metadata pin");

    const serverModule = await import(server);
    assert.equal(typeof serverModule.startDaemon, "function", "C1 Server import");
    evidence.serverImported = true;
    const sdk = await import(pathToFileURL(sdkEntry));
    evidence.sdkVersion = sdk.VERSION;
    assert.equal(evidence.sdkVersion, "1.7.0", "SDK runtime pin");

    const { windowsProcessStart } = await import(native);
    assert.match(windowsProcessStart(process.pid), /^\d+$/, "Read the current process creation time via C1 Koffi");
    evidence.nativeProcessQuery = "passed";
    evidence.imagesAfterImports = imageSnapshot(root, system, executable);
    const observed = expected => {
      const paths = evidence.imagesAfterImports.filter(({ path }) => same(basename(path), basename(expected)));
      assert.deepEqual(paths.map(({ canonicalPath }) => compare(canonicalPath)), [compare(canonical(expected))], `Loaded image ${basename(expected)}`);
      return paths[0].path;
    };
    evidence.checkedImages = [executable, addon, ...["kernel32.dll", "advapi32.dll", "ntdll.dll"].map(name => join(system32, name))].map(observed);
    evidence.tuiImage = evidence.imagesAfterImports.some(({ path }) => same(basename(path), basename(tuiAddon)))
      ? { status: "observed", path: observed(tuiAddon) } : { status: "not-observed" };
  } finally {
    hooks.deregister();
  }
}

export async function probeChild(phase, root, testCase, esm) {
  const result = {};
  try {
    if (phase === "resolution") await observeResolver(root, testCase, esm, result);
    else if (phase === "imports") await observeImports(root, esm, result);
    else assert.fail(`Unknown child phase: ${phase}`);
  } catch (error) {
    result.error = { code: error.code, message: error.message };
    process.exitCode = 1;
  }
  console.log(childPrefix + JSON.stringify(result));
}

const childSource = `
import { probeChild } from ${JSON.stringify(import.meta.url)};
await probeChild(process.argv[2], process.argv[3], process.argv[4], {
  url: import.meta.url, resolve: import.meta.resolve,
  loadJson: specifier => import(specifier, { with: { type: "json" } }),
});
`;

export function runProbeChild(phase, root, cwd, env, testCase) {
  const flags = ["--no-global-search-paths", "--no-compilation-cache", "--input-type=module"];
  if (phase === "imports") flags.push("--experimental-import-meta-resolve");
  const child = spawnSync(process.execPath, [...flags, "-", phase, root, testCase], {
    cwd, env, input: childSource, encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024,
  });
  const line = child.stdout?.split(/\r?\n/).findLast(line => line.startsWith(childPrefix));
  const evidence = line ? JSON.parse(line.slice(childPrefix.length)) : {};
  if (child.error || child.status !== 0 || !line) {
    evidence.error ??= { code: child.error?.code, message: child.error?.message ?? `Child exited with status ${child.status}, signal ${child.signal}` };
    if (child.stderr) evidence.stderrTail = child.stderr.trim().slice(-4096);
    if (!line && child.stdout) evidence.stdoutTail = child.stdout.trim().slice(-4096);
  }
  return evidence;
}

function main(args) {
  const [path, testCase] = args;
  const evidence = {
    probe: "c1-windows-trust-boundary",
    schemaVersion: 1,
    case: testCase ?? null,
    status: "failed",
    securityConclusion: "NO_GO",
    managedLaunch: "not-attempted",
    scope: {
      aclEvidence: "external-harness",
      markerProvenance: "external-harness",
      resolution: "explicit-JSON-marker-and-controls",
      imports: "verified-code-with-probe-load-guard",
      childEnvironment: "fixture-home-and-temp-with-System32-PATH",
      globalModuleSearch: "disabled",
      moduleCompileCache: "disabled",
      images: "point-in-time-snapshots-without-DLL-lookup-history",
      isolation: "not-proven",
    },
  };
  let phase = "preflight";
  try {
    assert.ok(args.length === 2 && path && cases.includes(testCase), "Usage: node c1-windows-probe.mjs <verified-c1-tree> <strict|volume-0x4|profile-0x1201bf>");
    assert.equal(`${process.platform}-${process.arch}`, "win32-x64", "Native observation requires Windows x64");
    assert.equal(process.versions.node, nodeVersion, "Use the pinned Node");
    assert.ok(!process.env.NODE_OPTIONS && !process.env.NODE_PATH, "Clear NODE_OPTIONS and NODE_PATH before running the probe");
    const root = canonical(resolve(path));
    const cwd = canonical(process.cwd());
    assert.ok(!inside(root, cwd), "Run from a separate disposable fixture directory");
    const system = canonical(process.env.SystemRoot);
    const node = canonical(process.execPath);
    const sha256 = createHash("sha256").update(readFileSync(node)).digest("hex");
    assert.equal(sha256, nodeSha256, "Windows x64 Node executable integrity");
    evidence.runtime = { root, cwd, node, sha256, nodeVersion, osRelease: release(), osVersion: version() };
    const env = {
      SystemRoot: system, PATH: join(system, "System32"), USERPROFILE: cwd, HOME: cwd,
      TMP: cwd, TEMP: cwd, PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_SERVER_DIR: join(cwd, "server"),
    };
    const groups = execFileSync(join(system, "System32", "whoami.exe"), ["/groups", "/fo", "csv"], { cwd, env, windowsHide: true, encoding: "utf8", timeout: 10_000 });
    assert.doesNotMatch(groups, /S-1-5-32-544|S-1-16-(?:12288|16384|20480)/, "Expected an ordinary Windows user token");
    evidence.runtime.ordinaryUserCheck = "passed";

    for (const [name, childCwd] of [["resolution", root], ["imports", cwd]]) {
      phase = name;
      const result = evidence[name] = runProbeChild(name, root, childCwd, env, testCase);
      if (result.error) throw Object.assign(new Error(result.error.message), { code: result.error.code });
    }
    evidence.status = "observed";
  } catch (error) {
    evidence.error = { phase, code: error.code, message: error.message };
    process.exitCode = 1;
  }
  console.log(JSON.stringify(evidence));
}

if (import.meta.main) main(process.argv.slice(2));
