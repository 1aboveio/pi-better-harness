import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, read, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runtimeRoot, verifyWindowsRuntimeState } from "../src/runtime/root.ts";
import { prepareLocalRuntimeRoot } from "../src/startup/stage-local.ts";
import { checkWindowsContents, ensureWindowsCodeDirectory, ensureWindowsDirectory, openWindowsPrivateFile } from "../src/runtime/windows-directory.ts";
import { collectDoctorReport } from "../src/runtime/doctor.ts";

test("private managed state under corporate ancestor ACEs", { skip: process.platform !== "win32" }, async () => {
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
    const cache = join(ancestor, "code");
    const productionMask = (error: unknown) => error instanceof Error ? /untrusted Allow access mask (0x[0-9a-f]+)/.exec(error.message)?.[1] : undefined;
    let mask: string | undefined;
    assert.throws(() => ensureWindowsCodeDirectory(cache), error => Boolean(mask = productionMask(error)));
    const agent = join(ancestor, "agent");
    const root = runtimeRoot(agent, join(agent, "managed-runtime", "transport"));
    assert.deepEqual(runtimeRoot(agent, join(ancestor, "other-server")), root);
    assert.equal(acl(ancestor), before);
    const db = join(agent, "operation-coordinator.sqlite-wal");
    writeFileSync(db, "");
    acl(db, "Read");
    assert.throws(() => verifyWindowsRuntimeState(root), /sqlite-wal.*untrusted Allow/);
    assert.throws(() => openWindowsPrivateFile(db), /sqlite-wal.*untrusted Allow/);
    const selectedCache = process.env.PI_SERVER_RUNTIME_ROOT;
    process.env.PI_SERVER_RUNTIME_ROOT = cache;
    try {
      const harnessManifest = fileURLToPath(new URL("../../pi-better-harness/package.json", import.meta.url));
      const doctor = await collectDoctorReport({ harnessManifest, agentDir: agent });
      const refusal = doctor.checks.find(check => check.id === "cache.configured-cache");
      assert.equal(refusal?.reason, "untrusted-allow");
      assert.equal(refusal?.evidence.rightsMask, mask);
      assert.equal(refusal?.evidence.scope, "code-ancestor");
      assert.equal(refusal?.evidence.object, "ancestor-up-1");
      assert.equal(doctor.checks.find(check => check.id === "state.admission")?.evidence.object, "operation-coordinator.sqlite-wal");
      assert.equal(acl(ancestor), before);
    } finally {
      if (selectedCache === undefined) delete process.env.PI_SERVER_RUNTIME_ROOT;
      else process.env.PI_SERVER_RUNTIME_ROOT = selectedCache;
    }
    acl(db, "remove");
    const data = Buffer.from([0, 0x1a, 0xff, 0x0d, 0x0a]);
    writeFileSync(db, data);
    const fd = openWindowsPrivateFile(db);
    try {
      const handle = fstatSync(fd, { bigint: true }), path = lstatSync(db, { bigint: true });
      for (const key of ["dev", "ino", "ctimeNs", "mode", "nlink", "size"] as const) assert.equal(handle[key], path[key], key);
      const result = await promisify(read)(fd, Buffer.alloc(data.length), 0, data.length, null);
      assert.equal(result.bytesRead, data.length);
      assert.deepEqual(result.buffer, data);
    } finally { closeSync(fd); }
    const journal = join(root.serverDir, "activation.json");
    writeFileSync(journal, "invalid journal");
    acl(journal, "Read");
    assert.throws(() => verifyWindowsRuntimeState(root), /activation.json.*untrusted Allow/);
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const guardian = spawnSync(process.execPath, ["--import", "tsx", cli, "--agent", "pi"], {
      env: { ...process.env, PI_SERVER_DIR: root.serverDir, PI_CODING_AGENT_DIR: agent, PI_SERVER_GUARDED_CHILD: "" },
      encoding: "utf8", timeout: 20000,
    });
    assert.equal(guardian.status, 1, guardian.stderr);
    assert.match(guardian.stderr, /activation.json.*untrusted Allow/);
    rmSync(journal);
    const previous = { TEMP: process.env.TEMP, TMP: process.env.TMP, PI_SUBAGENT_DURABLE_DIR: process.env.PI_SUBAGENT_DURABLE_DIR };
    try {
      const temp = join(ancestor, "temp");
      ensureWindowsDirectory(temp);
      process.env.TEMP = process.env.TMP = temp;
      delete process.env.PI_SUBAGENT_DURABLE_DIR;
      symlinkSync(temp, join(agent, "unrelated-archive"), "junction");
      verifyWindowsRuntimeState(root);
      rmSync(join(agent, "unrelated-archive"));
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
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

test("a verified task directory can disappear before enumeration", { skip: process.platform !== "win32" }, t => {
  const root = mkdtempSync(join(userInfo().homedir, "pi-cleanup-"));
  const task = join(root, "finished-task");
  const enumerate = fs.readdirSync;
  try {
    ensureWindowsDirectory(task);
    const hook = t.mock.method(fs, "readdirSync", (path: string) => {
      if (path === task) rmSync(task, { recursive: true });
      return enumerate(path);
    });
    syncBuiltinESMExports();
    checkWindowsContents(root);
    assert.ok(hook.mock.calls.some(call => call.arguments[0] === task));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Windows selects the runtime cache from the Pi launch environment", { skip: process.platform !== "win32" }, () => {
  const base = mkdtempSync(join(userInfo().homedir, "pi-runtime-default-"));
  const agentDir = join(base, "agent"), local = join(base, "local"), legacy = join(agentDir, "managed-runtime");
  const previous = { LOCALAPPDATA: process.env.LOCALAPPDATA, PI_SERVER_RUNTIME_ROOT: process.env.PI_SERVER_RUNTIME_ROOT };
  try {
    delete process.env.PI_SERVER_RUNTIME_ROOT;
    process.env.LOCALAPPDATA = local;
    assert.equal(prepareLocalRuntimeRoot({ agentDir }), join(local, "PiBetter", "managed-runtime"));
    mkdirSync(legacy, { recursive: true });
    assert.equal(prepareLocalRuntimeRoot({ agentDir }), legacy);
    const override = join(base, "approved");
    process.env.PI_SERVER_RUNTIME_ROOT = override;
    assert.equal(prepareLocalRuntimeRoot({ agentDir }), override);
    process.env.PI_SERVER_RUNTIME_ROOT = "relative";
    assert.equal(prepareLocalRuntimeRoot({ agentDir }), legacy);
    const unusable = join(base, "bad-layout");
    mkdirSync(unusable);
    writeFileSync(join(unusable, "locks"), "not a directory");
    process.env.PI_SERVER_RUNTIME_ROOT = unusable;
    assert.equal(prepareLocalRuntimeRoot({ agentDir }), legacy);
    assert.throws(() => prepareLocalRuntimeRoot({ installRoot: unusable }));
    delete process.env.PI_SERVER_RUNTIME_ROOT;
    const junction = join(base, "redirect");
    symlinkSync(local, junction, "junction");
    process.env.LOCALAPPDATA = junction;
    const otherAgent = join(base, "other");
    assert.equal(prepareLocalRuntimeRoot({ agentDir: otherAgent }), join(otherAgent, "managed-runtime"));
    assert.throws(() => prepareLocalRuntimeRoot({ agentDir: junction }), /no usable Windows runtime root/);
    process.env.LOCALAPPDATA = local;
    const releases = join(local, "PiBetter", "managed-runtime", "releases");
    rmSync(releases, { recursive: true });
    writeFileSync(releases, "blocked");
    const programs = join(local, "Programs", "PiBetter", "managed-runtime");
    assert.equal(prepareLocalRuntimeRoot({ agentDir: junction }), programs);
    for (const name of ["locks", "releases"]) assert.deepEqual(fs.readdirSync(join(programs, name)), []);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
});
