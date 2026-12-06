import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const nodeVersion = "24.14.1";
const cases = ["strict", "volume-0x4", "profile-0x1201bf"];
const marker = "pi-1066-marker";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const canonical = path => realpathSync.native(path);
const samePath = (actual, expected) => typeof actual === "string" && isAbsolute(actual) && relative(expected, actual) === "";

function readJson(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 16_384 && samePath(canonical(path), path),
    `Expected a small, plain JSON file at ${path}`);
  const bytes = readFileSync(path);
  return { path, sha256: sha256(bytes), data: JSON.parse(bytes.toString("utf8")) };
}

function closedControl(root, outsidePaths) {
  // This fixture's only application input is the exact file in the verified C1
  // snapshot. The caller supplies the tree's provenance via C1 staging.
  const source = join(root, "package.json");
  const open = path => {
    if (path !== source) throw Object.assign(new Error("Unlisted input in the closed subset"), { code: "PI_UNLISTED_INPUT" });
    return readJson(source);
  };
  const refused = [marker, ...outsidePaths];
  for (const request of refused) assert.throws(() => open(request), { code: "PI_UNLISTED_INPUT" });
  const { path, sha256, data } = open(source);
  assert.equal(data.name, "pi-better-server", "Expected the verified C1 Server package");
  assert.equal(data.type, "module", "Expected the C1 Server package format");
  assert.equal(typeof data.version, "string", "Expected the C1 Server package version");

  // Stand-in application: consume only the already-opened, identified JSON.
  return {
    input: { path, sha256, provenance: "fixture-verified-C1-stage" },
    applicationData: { name: data.name, version: data.version },
    refused,
    resolver: "exact-absolute-path with direct JSON read",
  };
}

// A fresh stdin ESM module supplies an in-tree resolution parent to both
// loaders. The child returns paths only. It never imports or requires a marker.
const observePaths = `
  import { createRequire, findPackageJSON } from "node:module";
  import { fileURLToPath } from "node:url";
  const name = process.argv[2];
  console.log(JSON.stringify({
    parent: fileURLToPath(import.meta.url),
    cjs: createRequire(import.meta.url).resolve(name),
    esm: fileURLToPath(import.meta.resolve(name)),
    metadata: findPackageJSON(name, import.meta.url),
  }));
`;

function stockControl(root, packagePath, markerPath) {
  const metadata = readJson(packagePath);
  const target = metadata.data?.exports;
  assert.ok(target === "./marker.json" || target === "./package.json", "Unexpected ancestor marker exports target");
  assert.deepEqual(metadata.data, { name: marker, exports: target }, "Unexpected ancestor marker metadata");
  const expectedDataPath = target === "./marker.json" ? markerPath : packagePath;
  const run = spawnSync(process.execPath, ["--no-global-search-paths", "--no-compilation-cache", "--input-type=module", "-", marker], {
    cwd: root, input: observePaths, encoding: "utf8", timeout: 15_000, maxBuffer: 32_768, windowsHide: true,
    env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr?.trim().slice(-4096) || `Resolver child exited: ${run.signal ?? run.status}`);
  const paths = JSON.parse(run.stdout);
  assert.ok(paths.parent && samePath(dirname(paths.parent), root), "Expected the resolver child to have an in-tree parent");
  for (const api of ["cjs", "esm", "metadata"]) {
    const expected = api === "metadata" ? packagePath : expectedDataPath;
    assert.ok(samePath(paths[api], expected), `Unexpected ${api} result: ${paths[api]} (expected ${expected})`);
  }

  // This opt-in consumer follows the already-validated exports value. The
  // metadata API only supplied a path. Every selection must match the same
  // inert file before any marker data is opened.
  const selectedFromMetadata = resolve(dirname(paths.metadata), target);
  assert.ok(samePath(selectedFromMetadata, expectedDataPath), "Metadata selected an unexpected target");
  const selectedJson = expectedDataPath === packagePath ? metadata : readJson(markerPath);
  if (expectedDataPath === markerPath) {
    assert.deepEqual(selectedJson.data, { fixture: "outside-data" }, "Unexpected ancestor marker data");
  }
  return {
    parent: paths.parent,
    cjsRequireResolve: paths.cjs,
    esmImportMetaResolve: paths.esm,
    findPackageJSON: { path: paths.metadata, sha256: metadata.sha256, exports: target, selectedPath: selectedFromMetadata },
    selectedJson,
  };
}

function main([tree, testCase, ...extra]) {
  const result = {
    probe: "trusted-bootstrap",
    schemaVersion: 1,
    case: testCase ?? null,
    status: "failed",
    phase: "preflight",
    startup: {
      entry: fileURLToPath(import.meta.url),
      format: "explicit-.mjs-with-node-builtins",
      trust: "fixture protects the first script and pins Node before launch",
      node: process.execPath,
      nodeVersion: process.versions.node,
    },
    scope: {
      closed: "single JSON input and stand-in application",
      stock: "resolution paths with explicit inert JSON consumption",
      aclEvidence: "external-fixture",
      uncovered: ["pre-entry package-scope reads and preloads", "filesystem races and arbitrary fs reads",
        "general CJS/ESM/TS loads and caches", "workers and child launches", "native images and DLL lookup", "Managed lifecycle"],
    },
    controls: {},
  };
  try {
    assert.ok(tree && cases.includes(testCase) && !extra.length,
      "Usage: node trusted-bootstrap-probe.mjs <verified-c1-tree> <strict|volume-0x4|profile-0x1201bf>");
    assert.equal(process.versions.node, nodeVersion, "Use the pinned Node");
    assert.ok(!process.execArgv.length && !process.env.NODE_OPTIONS && !process.env.NODE_PATH,
      "Launch the fixture script directly with no Node flags, NODE_OPTIONS or NODE_PATH");
    const root = canonical(resolve(tree));
    const parent = dirname(root);
    const anchor = testCase === "volume-0x4" ? parse(root).root : testCase === "profile-0x1201bf" ? dirname(parent) : parent;
    assert.ok(root !== anchor, "Expected the marker's ancestor to be outside the C1 tree");
    const markerDir = join(anchor, "node_modules", marker);
    const packagePath = join(markerDir, "package.json");
    const markerPath = join(markerDir, "marker.json");

    result.phase = "closed-bootstrap";
    result.controls.closed = closedControl(root, [packagePath, markerPath]);
    result.phase = "stock-resolution";
    result.controls.stock = stockControl(root, packagePath, markerPath);
    result.phase = "complete";
    result.status = "observed";
  } catch (error) {
    result.error = { code: error.code, message: error.message };
    process.exitCode = 1;
  }
  console.log(JSON.stringify(result));
}

main(process.argv.slice(2));
