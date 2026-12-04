import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runtimeRoot } from "../src/runtime/root.ts";
import { checkWindowsContents, ensureWindowsCodeDirectory, ensureWindowsDirectory } from "../src/runtime/windows-directory.ts";

test("private managed state under corporate ancestor ACEs", { skip: process.platform !== "win32" }, () => {
  const ancestor = mkdtempSync(join(userInfo().homedir, "pi-acl-"));
  function acl(path: string, rights?: string, inherit = false) {
    const script = `
      $ErrorActionPreference = 'Stop'
      $item = if ([IO.Directory]::Exists($env:ACL_FIXTURE)) { [IO.DirectoryInfo]::new($env:ACL_FIXTURE) } else { [IO.FileInfo]::new($env:ACL_FIXTURE) }
      $acl = $item.GetAccessControl()
      if ($env:ACL_RIGHTS) {
        $sid = [Security.Principal.SecurityIdentifier]::new('S-1-5-21-111111111-222222222-333333333-5555')
        $acl.PurgeAccessRules($sid)
        if ($env:ACL_RIGHTS -ne 'remove') {
          $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid,$env:ACL_RIGHTS,$env:ACL_INHERIT,'None','Allow')
          $acl.AddAccessRule($rule)
        }
        $item.SetAccessControl($acl)
      }
      $acl.Sddl
    `;
    return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", env: { ...process.env, ACL_FIXTURE: path, ACL_RIGHTS: rights ?? "",
        ACL_INHERIT: inherit ? "ObjectInherit,ContainerInherit" : "None" },
    });
  }
  try {
    acl(ancestor, "Write,ReadAndExecute");
    const before = acl(ancestor);
    assert.throws(() => ensureWindowsCodeDirectory(join(ancestor, "code")), /untrusted Allow access mask/);
    const agent = join(ancestor, "agent");
    const root = runtimeRoot(agent, join(agent, "server"));
    assert.deepEqual(runtimeRoot(agent, join(ancestor, "other-server")), root);
    assert.equal(acl(ancestor), before);
    const db = join(agent, "operation-coordinator.sqlite-wal");
    writeFileSync(db, "");
    acl(db, "Read");
    assert.throws(() => checkWindowsContents(agent), /sqlite-wal.*untrusted Allow/);
    acl(db, "remove");
    const deep = join(agent, "cache".repeat(30), "nested".repeat(20));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "dependency.js"), "");
    checkWindowsContents(agent);
    const registration = join(agent, "server-registration-v1.json");
    acl(registration, "Write");
    assert.throws(() => runtimeRoot(agent, root.serverDir), /registration-v1.json.*untrusted Allow/);
    acl(registration, "remove");
    for (const right of ["DeleteSubdirectoriesAndFiles", "Delete", "ChangePermissions", "TakeOwnership"]) {
      acl(ancestor, right);
      assert.throws(() => ensureWindowsDirectory(agent), /untrusted Allow access mask/);
    }
    acl(ancestor, "Write", true);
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
