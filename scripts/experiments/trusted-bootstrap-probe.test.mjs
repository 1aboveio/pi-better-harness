import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const packageData = '{"name":"pi-better-server","type":"module","version":"0.0.0-fixture"}';
const marker = "pi-1066-marker";
const markerData = { fixture: "outside-data" };

function writeMarker(directory) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: marker, exports: "./marker.json" }));
  writeFileSync(join(directory, "marker.json"), JSON.stringify(markerData));
}

function fixture(t, testCase) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-trusted-bootstrap-")));
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const scripts = join(temp, "fixture scripts");
  const entry = join(scripts, "trusted-bootstrap-probe.mjs");
  mkdirSync(scripts);
  copyFileSync(new URL("./trusted-bootstrap-probe.mjs", import.meta.url), entry);
  const anchor = join(temp, "ancestor");
  const cache = testCase === "profile-0x1201bf" ? join(anchor, "protected child") : anchor;
  const root = join(cache, "verified tree");
  mkdirSync(root, { recursive: true });
  const source = join(root, "package.json");
  writeFileSync(source, packageData);
  const outside = join(anchor, "node_modules", marker);
  writeMarker(outside);

  function run(expectedStatus = 0, caseArg = testCase) {
    const child = spawnSync(process.execPath, [entry, root, caseArg], {
      cwd: cache, encoding: "utf8", windowsHide: true, timeout: 20_000,
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
    });
    if (child.error) throw child.error;
    assert.equal(child.status, expectedStatus, `${child.stdout}\n${child.stderr}`);
    return JSON.parse(child.stdout);
  }
  return { entry, root, source, outside, run };
}

for (const testCase of ["strict", "profile-0x1201bf"]) {
  test(`${testCase} selects verified JSON in the closed subset and ancestor data through stock resolution`, t => {
    const { entry, root, source, outside, run } = fixture(t, testCase);
    const result = run();
    assert.equal(result.case, testCase);
    assert.equal(result.phase, "complete");
    assert.equal(result.status, "observed");
    assert.equal(result.startup.entry, entry);
    assert.equal(result.startup.nodeVersion, "24.14.1");
    const { closed, stock } = result.controls;
    const markerPackage = join(outside, "package.json");
    const markerPath = join(outside, "marker.json");
    assert.equal(closed.input.path, source);
    assert.equal(closed.input.sha256, createHash("sha256").update(packageData).digest("hex"));
    assert.deepEqual(closed.applicationData, { name: "pi-better-server", version: "0.0.0-fixture" });
    assert.deepEqual(closed.refused, [marker, markerPackage, markerPath]);
    assert.equal(dirname(stock.parent), root);
    assert.equal(stock.cjsRequireResolve, markerPath);
    assert.equal(stock.esmImportMetaResolve, markerPath);
    assert.equal(stock.findPackageJSON.path, markerPackage);
    assert.equal(stock.findPackageJSON.exports, "./marker.json");
    assert.equal(stock.findPackageJSON.selectedPath, markerPath);
    assert.equal(stock.selectedJson.path, markerPath);
    assert.deepEqual(stock.selectedJson.data, markerData);
  });
}

test("changing only ancestor metadata changes stock selection and leaves the verified input identical", t => {
  const { outside, run } = fixture(t, "strict");
  const before = run().controls;
  const markerPackage = join(outside, "package.json");
  const metadata = { name: marker, exports: "./package.json" };
  writeFileSync(markerPackage, JSON.stringify(metadata));
  const after = run().controls;
  assert.deepEqual(after.closed, before.closed);
  assert.equal(after.stock.cjsRequireResolve, markerPackage);
  assert.equal(after.stock.esmImportMetaResolve, markerPackage);
  assert.equal(after.stock.findPackageJSON.path, before.stock.findPackageJSON.path);
  assert.notEqual(after.stock.findPackageJSON.sha256, before.stock.findPackageJSON.sha256);
  assert.equal(after.stock.findPackageJSON.selectedPath, markerPackage);
  assert.equal(after.stock.selectedJson.path, markerPackage);
  assert.deepEqual(after.stock.selectedJson.data, metadata);
});

test("an unlisted ancestor exports value fails the inert fixture check", t => {
  const { outside, run } = fixture(t, "strict");
  writeFileSync(join(outside, "package.json"), JSON.stringify({ name: marker, exports: "./other.json" }));
  const result = run(1);
  assert.equal(result.phase, "stock-resolution");
  assert.match(result.error.message, /Unexpected ancestor marker exports target/);
  assert.ok(result.controls.closed);
  assert.equal(result.controls.stock, undefined);
});

test("a nearer JSON package fails the stock identity check", t => {
  const { root, run } = fixture(t, "strict");
  writeMarker(join(root, "node_modules", marker));
  const result = run(1);
  assert.equal(result.phase, "stock-resolution");
  assert.match(result.error.message, /Unexpected cjs result/);
  assert.equal(result.controls.stock, undefined);
});

test("an unsupported case reports a machine-readable preflight failure", t => {
  const { run } = fixture(t, "strict");
  const result = run(1, "unknown");
  assert.equal(result.phase, "preflight");
  assert.equal(result.status, "failed");
  assert.match(result.error.message, /Usage: .*verified-c1-tree/);
  assert.deepEqual(result.controls, {});
});
