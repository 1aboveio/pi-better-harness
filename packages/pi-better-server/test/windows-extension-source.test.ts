import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertWindowsExtensionSource, checkWindowsFile } from "../src/runtime/windows-directory.ts";

test("Windows extension ACLs allow readers but reject writers and redirected paths", { skip: process.platform !== "win32" }, t => {
  const root = mkdtempSync(join(userInfo().homedir, "pi extension ACL "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "hooks"), file = join(directory, "queue.js");
  mkdirSync(directory);
  writeFileSync(file, "export default () => {};");
  const grant = (path: string, rights: string) => execFileSync("icacls.exe", [path, "/grant:r", `*S-1-1-0:${rights}`]);
  grant(file, "R");
  assertWindowsExtensionSource(file);
  assertWindowsExtensionSource(file.replaceAll("\\", "/"));
  assert.throws(() => checkWindowsFile(file), /untrusted Allow/);
  const link = join(root, "alias");
  symlinkSync(directory, link, "junction");
  assert.throws(() => assertWindowsExtensionSource(join(link, "queue.js")), /reparse point/);
  grant(file, "M");
  assert.throws(() => assertWindowsExtensionSource(file), /untrusted Allow/);
  grant(file, "R");
  grant(directory, "M");
  assert.throws(() => assertWindowsExtensionSource(file), /untrusted Allow/);
});