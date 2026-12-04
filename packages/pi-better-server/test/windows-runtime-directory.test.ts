import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runtimeRoot } from "../src/runtime/root.ts";
import { checkWindowsContents, ensureWindowsDirectory } from "../src/runtime/windows-directory.ts";

test("private managed state under corporate ancestor ACEs", { skip: process.platform !== "win32" }, () => {
  const ancestor = mkdtempSync(join(userInfo().homedir, "pi-acl-"));
  const sid = "*S-1-5-21-111111111-222222222-333333333-5555";
  const acl = (path: string, ...args: string[]) => execFileSync("icacls.exe", [path, ...args], { encoding: "utf8" });
  try {
    acl(ancestor, "/grant", sid + ":(W,RX)");
    const before = acl(ancestor);
    const agent = join(ancestor, "agent");
    const root = runtimeRoot(agent, join(agent, "server"));
    assert.deepEqual(runtimeRoot(agent, join(ancestor, "other-server")), root);
    assert.equal(acl(ancestor), before);
    const db = join(agent, "operation-coordinator.sqlite-wal");
    writeFileSync(db, "");
    acl(db, "/grant", sid + ":(R)");
    assert.throws(() => checkWindowsContents(agent), /sqlite-wal.*untrusted Allow/);
    acl(db, "/remove:g", sid);
    checkWindowsContents(agent);
    const registration = join(agent, "server-registration-v1.json");
    acl(registration, "/grant", sid + ":(W)");
    assert.throws(() => runtimeRoot(agent, root.serverDir), /registration-v1.json.*untrusted Allow/);
    acl(registration, "/remove:g", sid);
    for (const right of ["DC", "DE", "WDAC", "WO"]) {
      acl(ancestor, "/grant:r", sid + ":(" + right + ")");
      assert.throws(() => ensureWindowsDirectory(agent), /untrusted Allow access mask/);
    }
    acl(ancestor, "/grant:r", sid + ":(OI)(CI)(W)");
    const inherited = join(ancestor, "inherited");
    mkdirSync(inherited);
    assert.throws(() => ensureWindowsDirectory(inherited), /untrusted Allow/);
    const privateChild = join(ancestor, "private");
    ensureWindowsDirectory(privateChild);
    const junction = join(agent, "link");
    symlinkSync(privateChild, junction, "junction");
    assert.throws(() => ensureWindowsDirectory(join(junction, "subdirectory")), /reparse point/);
  } finally { rmSync(ancestor, { recursive: true, force: true }); }
});
