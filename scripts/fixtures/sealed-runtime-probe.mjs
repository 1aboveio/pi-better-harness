import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.versions.node, "24.14.1", "Use the managed runtime's pinned Node");

// Run from the fixture's package scope in a fresh Node process for each mode.
// The only files in that scope and its ancestor package are JSON data.
const trial = String.raw`
import assert from "node:assert/strict";
import { createRequire, findPackageJSON, registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const mode = process.argv[2];
const marker = "pi-1066-marker";
const outsideDir = join(process.cwd(), "..", "node_modules", marker);
const outsideMarker = join(outsideDir, "marker.json");
const insideMarker = new URL("./inside.json", import.meta.url).href;
const require = createRequire(import.meta.url);
const block = () => { throw new Error("fixture-blocked"); };
const comparable = path => process.platform === "win32" ? path.toLowerCase() : path;

if (mode === "load-only") {
  registerHooks({ load(url, context, next) {
    if (url.startsWith("file:") && comparable(fileURLToPath(url)) === comparable(outsideMarker)) block();
    return next(url, context);
  } });
}
if (mode === "resolve-allowlist") {
  registerHooks({ resolve(specifier, context, next) {
    if (specifier === "#marker") return { url: insideMarker, format: "json", shortCircuit: true };
    if (specifier.startsWith("node:")) return next(specifier, context);
    return block();
  } });
}

const outsideLoadBlocked = mode !== "baseline";
const assertBlocked = { message: "fixture-blocked" };
const metadata = () => findPackageJSON(marker, import.meta.url);
const cjsResolve = () => require.resolve(marker);
const esmResolve = () => fileURLToPath(import.meta.resolve(marker));
const cjsRead = () => require(marker).fixture;
const esmRead = async () => (await import(marker, { with: { type: "json" } })).default.fixture;

assert.equal(comparable(cjsResolve()), comparable(outsideMarker));
assert.equal(comparable(metadata()), comparable(join(outsideDir, "package.json")));
if (mode === "resolve-allowlist") assert.throws(esmResolve, assertBlocked);
else assert.equal(comparable(esmResolve()), comparable(outsideMarker));
if (outsideLoadBlocked) {
  assert.throws(cjsRead, assertBlocked);
  await assert.rejects(esmRead, assertBlocked);
} else {
  assert.equal(cjsRead(), "outside-data");
  assert.equal(await esmRead(), "outside-data");
}
assert.equal(require("#marker").fixture, "inside-data");
assert.equal((await import("#marker", { with: { type: "json" } })).default.fixture, "inside-data");
assert.equal(typeof require("node:fs").readFile, "function");
console.log(JSON.stringify({ mode, cjsResolve: "outside", metadata: "outside",
  esmResolve: mode === "resolve-allowlist" ? "blocked" : "outside",
  outsideLoad: outsideLoadBlocked ? "blocked" : "outside-data", insideLoad: "inside-data" }));
`;

const [runtimeRoot] = process.argv.slice(2);
if (runtimeRoot !== undefined) {
  assert.equal(`${process.platform}-${process.arch}`, "win32-x64", "Native observation requires Windows x64");
}

const temp = mkdtempSync(join(tmpdir(), "pi-sealed-runtime-"));
try {
  const root = realpathSync(temp);
  const inside = join(root, "private");
  const outside = join(root, "node_modules", "pi-1066-marker");
  mkdirSync(inside);
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "package.json"), JSON.stringify({ name: "pi-1066-marker", exports: "./marker.json" }));
  writeFileSync(join(outside, "marker.json"), '{"fixture":"outside-data"}');
  writeFileSync(join(inside, "package.json"), JSON.stringify({ type: "module", imports: { "#marker": "./inside.json" } }));
  writeFileSync(join(inside, "inside.json"), '{"fixture":"inside-data"}');

  for (const mode of ["baseline", "load-only", "resolve-allowlist"]) {
    execFileSync(process.execPath, ["--no-global-search-paths", "--no-compilation-cache", "--input-type=module", "-", mode], {
      cwd: inside,
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
      input: trial,
      stdio: ["pipe", "inherit", "inherit"],
      timeout: 10_000,
      windowsHide: true,
    });
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}

if (runtimeRoot !== undefined) {
  // The corporate verifier supplies a staged runtime after checking its Node hash.
  const { windowsProcessStart, windowsSystemRoot } = await import(pathToFileURL(join(runtimeRoot, "src/runtime/windows-native.ts")));
  const koffiDir = join(runtimeRoot, "node_modules/@koromix/koffi-win32-x64");
  const { version: koffiVersion } = JSON.parse(readFileSync(join(koffiDir, "package.json"), "utf8"));
  assert.equal(koffiVersion, "3.4.0");
  assert.match(windowsProcessStart(process.pid), /^\d+$/, "Read the current process creation time via staged Koffi");

  const sharedObjects = process.report.getReport().sharedObjects;
  const observedImage = (expected) => {
    const canonical = realpathSync.native(expected).toLowerCase();
    const matches = sharedObjects.filter(path => basename(path).toLowerCase() === basename(canonical));
    assert.deepEqual(matches.map(path => realpathSync.native(path).toLowerCase()), [canonical], `Loaded image ${basename(expected)}`);
    return matches[0];
  };
  const system = join(windowsSystemRoot(), "System32");
  console.log(JSON.stringify({ probe: "windows-loaded-images", nodeVersion: process.versions.node, koffiVersion, images: [
    observedImage(process.execPath),
    observedImage(join(koffiDir, "win32_x64/koffi.node")),
    ...["kernel32.dll", "advapi32.dll", "ntdll.dll"].map(name => observedImage(join(system, name))),
  ] }));
}
