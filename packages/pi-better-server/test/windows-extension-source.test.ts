import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertWindowsExtensionSource, checkWindowsFile, WindowsDirectoryError } from "../src/runtime/windows-directory.ts";
import { windowsApi } from "../src/runtime/windows-native.ts";
import { acl } from "./support/windows-fixture-acl.ts";

test("Windows extension ACLs allow readers but reject writers and redirected paths", { skip: process.platform !== "win32" }, t => {
  const root = mkdtempSync(join(userInfo().homedir, "pi extension ACL "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "hooks"), file = join(directory, "queue.js");
  mkdirSync(directory);
  writeFileSync(file, "export default () => {};");

  acl(file, "Read");
  assertWindowsExtensionSource(file);
  assertWindowsExtensionSource(file.replaceAll("\\", "/"));
  assert.throws(() => checkWindowsFile(file), /untrusted Allow/);
  const link = join(root, "alias");
  symlinkSync(directory, link, "junction");
  assert.throws(() => assertWindowsExtensionSource(join(link, "queue.js")), /reparse point/);
  acl(file, "Modify");
  assert.throws(() => assertWindowsExtensionSource(file), /untrusted Allow/);
  acl(file, "Read");
  acl(directory, "Modify");
  assert.throws(() => assertWindowsExtensionSource(file), /untrusted Allow/);
});

test("Windows 8.3 extension names keep the same ACL and junction checks", { skip: process.platform !== "win32" }, t => {
  const root = mkdtempSync(join(userInfo().homedir, "pi short extension "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "extension directory"), file = join(directory, "worker extension.mjs");
  mkdirSync(directory);
  writeFileSync(file, "export default () => {};");
  const getShort = windowsApi().kernel.func("uint32_t GetShortPathNameW(str16 path, void *buffer, uint32_t size)");
  const buffer = Buffer.alloc(32768 * 2);
  function shortName(path: string) {
    const length = getShort(path, buffer, buffer.length / 2);
    assert.ok(length && length < buffer.length / 2);
    return buffer.toString("utf16le", 0, length * 2);
  }
  const alias = shortName(file);
  if (alias.toLowerCase() === file.toLowerCase()) return t.skip("No NTFS 8.3 alias on this volume");
  const canonical = realpathSync.native(file);
  assert.equal(assertWindowsExtensionSource(alias), canonical);
  assert.equal(assertWindowsExtensionSource(file), canonical);
  assert.throws(() => checkWindowsFile(alias), /noncanonical path|cannot resolve verified handle|untrusted Allow/);
  symlinkSync(directory, join(root, "alias"), "junction");
  assert.throws(() => assertWindowsExtensionSource(join(shortName(root), "alias", "worker extension.mjs")), /reparse point/);
  acl(file, "Modify");
  assert.throws(() => assertWindowsExtensionSource(alias), /untrusted Allow/);
  acl(file, "Read");
  acl(directory, "Modify");
  assert.throws(() => assertWindowsExtensionSource(alias), /untrusted Allow/);

  // Put the profile beside the source, so root is now above profile depth.
  // Adding a sibling is allowed on a system ancestor but never a code ancestor.
  acl(directory, "Read");
  acl(root, "CreateDirectories");
  const user = userInfo();
  const profile = t.mock.method(os, "userInfo", () => ({ ...user, homedir: join(root, "other profile") }));
  syncBuiltinESMExports();
  try {
    for (const path of [file, alias]) {
      assert.throws(() => assertWindowsExtensionSource(path), error =>
        error instanceof WindowsDirectoryError && error.ace?.scope === "code-ancestor");
    }
  } finally {
    profile.mock.restore();
    syncBuiltinESMExports();
  }
});