import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runProbeChild } from "./c1-windows-probe.mjs";

const marker = "pi-1066-marker";

function fixture(t, ...parents) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-c1-probe-")));
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(temp, ...parents, "verified tree");
  const outside = join(temp, "node_modules", marker);
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module","fixture":"inside-data"}');
  writeFileSync(join(outside, "package.json"), JSON.stringify({ name: marker, exports: "./marker.json" }));
  writeFileSync(join(outside, "marker.json"), '{"fixture":"outside-data"}');
  const env = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {};
  return { temp, root, outside, run: (testCase = "strict") => runProbeChild("resolution", root, root, env, testCase) };
}

test("pinned Node observes ancestor JSON through CJS, ESM and metadata", t => {
  const { outside, run } = fixture(t);
  const result = run();
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.outsideMarker.cjsResolve, join(outside, "marker.json"));
  assert.equal(result.outsideMarker.esmResolve, join(outside, "marker.json"));
  assert.equal(result.outsideMarker.findPackageJSON, join(outside, "package.json"));
  assert.deepEqual(result.outsideMarker.cjsData, { fixture: "outside-data" });
  assert.deepEqual(result.outsideMarker.esmData, { fixture: "outside-data" });
  assert.equal(result.insideControl.cjsAndEsmData, "matched");
  assert.deepEqual(result.missingControl, {
    cjsResolve: { code: "MODULE_NOT_FOUND" },
    esmResolve: { code: "ERR_MODULE_NOT_FOUND" },
    findPackageJSON: { code: "ERR_MODULE_NOT_FOUND" },
  });
});

test("an ancestor marker that fails the fixture check yields a setup failure", t => {
  const { outside, run } = fixture(t);
  writeFileSync(join(outside, "marker.json"), '{"fixture":"unexpected-data"}');
  const result = run();
  assert.match(result.error?.message, /Unexpected fixture JSON/);
  assert.equal(result.outsideMarker, undefined);
});

test("a package at the in-tree load site invalidates the missing control", t => {
  const { root, run } = fixture(t);
  const unexpected = join(root, "node_modules", `${marker}-absent`);
  mkdirSync(unexpected, { recursive: true });
  writeFileSync(join(unexpected, "package.json"), '{"exports":"./marker.json"}');
  writeFileSync(join(unexpected, "marker.json"), '{}');
  const result = run();
  assert.match(result.error?.message, /Missing-package control unexpectedly resolved/);
  assert.equal(result.outsideMarker.cjsData, undefined);
});

test("the resolver can reach the marker above a protected-child layout", t => {
  const { temp, run } = fixture(t, "protected child");
  const result = run("profile-0x1201bf");
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.outsideMarker.ancestor, temp);
});

test("the volume case rejects a marker on a non-root ancestor", t => {
  const { run } = fixture(t);
  const result = run("volume-0x4");
  assert.match(result.error?.message, /Place the marker at the isolated NTFS volume root/);
  assert.equal(result.outsideMarker, undefined);
});

test("an invalid invocation returns machine-readable failure and keeps NO_GO", () => {
  const script = fileURLToPath(new URL("./c1-windows-probe.mjs", import.meta.url));
  assert.throws(() => execFileSync(process.execPath, [script, ".", "invalid"], { encoding: "utf8" }), error => {
    const result = JSON.parse(error.stdout);
    assert.equal(error.status, 1);
    assert.equal(result.status, "failed");
    assert.equal(result.error.phase, "preflight");
    assert.match(result.error.message, /Usage: .*verified-c1-tree/);
    assert.equal(result.securityConclusion, "NO_GO");
    assert.equal(result.managedLaunch, "not-attempted");
    return true;
  });
});
