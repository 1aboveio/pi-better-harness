import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { exactDependencyPaths, observeCacheAdmission, registerLoadGuard } from "./managed-entry-probe.mjs";

function fixture(t) {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-managed-entry-")));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return parent;
}

function write(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  return path;
}

test("entry paths stay pinned to their exact files in the verified tree", t => {
  const parent = fixture(t);
  const root = join(parent, "verified tree");
  const sdk = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  const koffi = join(root, "node_modules", "@koromix", "koffi-win32-x64");
  const sdkMetadata = write(join(sdk, "package.json"), JSON.stringify({ version: "1.7.0", exports: { ".": { import: "./dist/index.js" } } }));
  const koffiMetadata = write(join(koffi, "package.json"), JSON.stringify({ version: "3.4.0", main: "./index.js" }));
  const sdkEntry = write(join(sdk, "dist", "index.js"), "");
  const koffiEntry = write(join(koffi, "index.js"), "");
  const addon = write(join(koffi, "win32_x64", "koffi.node"), "");
  assert.deepEqual(exactDependencyPaths(root), { sdkMetadata, sdkEntry, koffiMetadata, koffiEntry, addon });

  rmSync(koffiEntry);
  write(join(parent, "node_modules", "@koromix", "koffi-win32-x64", "index.js"), "");
  assert.throws(() => exactDependencyPaths(root), { code: "ENOENT", path: koffiEntry });
  write(sdkMetadata, JSON.stringify({ version: "1.7.0", exports: { ".": { import: "./different.js" } } }));
  assert.throws(() => exactDependencyPaths(root), /SDK entry pin/);
});

test("the load guard passes in-tree modules and reports the outside JSON control", async t => {
  const parent = fixture(t);
  const root = join(parent, "tree");
  const external = pathToFileURL(write(join(parent, "marker.json"), '{"fixture":"outside-data"}')).href;
  const entry = pathToFileURL(write(join(root, "entry.mjs"), 'export const fixture = "in-tree"')).href;
  const evidence = { inTreeLoads: 0, blocked: [] };
  const hooks = registerLoadGuard(root, evidence);
  try {
    assert.equal((await import(entry)).fixture, "in-tree");
    await assert.rejects(import(external, { with: { type: "json" } }), { code: "PI_C1_OUTSIDE_LOAD" });
    assert.deepEqual(evidence, { inTreeLoads: 1, blocked: [external] });
  } finally { hooks.deregister(); }
});

test("only the exact expected negative ACL is an observed refusal", t => {
  const anchor = fixture(t), root = join(anchor, "verified tree");
  const admits = (directory, create) => {
    assert.equal(directory, root);
    assert.equal(create, false);
    return root;
  };
  assert.equal(observeCacheAdmission(root, "strict", anchor, admits).status, "admitted");
  assert.equal(observeCacheAdmission(root, "volume-0x4", anchor, admits).status, "failed");

  for (const [name, mask, flags] of [["volume-0x4", 4, 0], ["profile-0x1201bf", 0x1201bf, 3]]) {
    const reason = `untrusted Allow access mask 0x${mask.toString(16)}`;
    const error = Object.assign(new Error(`permission: unsafe directory or file at ${anchor}: ${reason}`), {
      path: anchor, reason, ace: { mask, flags, scope: "code-ancestor" },
    });
    const check = () => { throw error; };
    assert.equal(observeCacheAdmission(root, "strict", anchor, check).status, "failed");
    const result = observeCacheAdmission(root, name, anchor, check);
    assert.equal(result.status, "refused");
    assert.equal(result.refusal.message, error.message);
    error.ace.flags = 0x10;
    assert.equal(observeCacheAdmission(root, name, anchor, check).status, "failed");
  }
});

test("invalid CLI arguments report preflight failure without claiming any stage passed", () => {
  const script = fileURLToPath(new URL("./managed-entry-probe.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [script, ".", "invalid"], { encoding: "utf8" });
  assert.equal(run.status, 1, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.status, "failed");
  assert.equal(result.error.phase, "preflight");
  assert.match(result.error.message, /Usage: .*verified-c1-tree/);
  assert.ok(Object.values(result.stages).every(stage => stage.status === "not-attempted"));
});
