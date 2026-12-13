import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { provider, storagePolicy } from "./winvm/cloud.mjs";
import { config, down, instanceRequest, poll, tool, ttlMinutes, up } from "./winvm/session.mjs";
import { safePath, snapshot, sourceFiles } from "./winvm/source.mjs";
import { commandScript, run } from "./winvm/tat.mjs";
import { transfer } from "./winvm/transfer.mjs";

const c = config({ account: "123", region: "ap-hongkong", vpc: "vpc-test", subnet: "subnet-test", securityGroup: "sg-test", bucket: "test-123" });
const subnet = { CidrBlock: "10.5.0.16/28", Zone: "ap-hongkong-2" };
const approved = { minutes: 120, budget: 5 };
const wait = async (label, ms, probe) => { const result = await probe(); if (!result) throw new Error(label); return result; };
const quiet = () => {};
function fixture() {
  let vm, journal, terminations = 0, creates = 0, cleanups = 0;
  const save = value => { journal = structuredClone(value); };
  const cloud = {
    preflight: async () => subnet, quote: async () => 1.44,
    create: async req => {
      assert.equal(req.ActionTimer.TimerAction, "TerminateInstances");
      assert.equal(req.TagSpecification[0].Tags[1].Value, journal.id);
      assert.equal(req.ActionTimer.ActionTime, journal.expires);
      creates++;
      vm = { InstanceId: "ins-owned", InstanceState: "RUNNING", VirtualPrivateCloud: req.VirtualPrivateCloud, Tags: req.TagSpecification[0].Tags, SystemDisk: { DiskId: "disk-test" } };
      return vm.InstanceId;
    },
    find: async () => vm, timer: async () => true, online: async () => true, bootstrap: async () => {},
    terminate: async id => { assert.equal(id, vm.InstanceId); vm = null; terminations++; },
    disksGone: async () => true, cleanStorage: async () => { cleanups++; },
  };
  return { cloud, save, up: (args = approved) => up(cloud, c, journal, args, save, quiet, wait),
    down: () => down(cloud, journal, save, wait), get journal() { return journal; }, get vm() { return vm; },
    counts: () => [creates, terminations, cleanups] };
}

test("region, TTL, approval and fixed per-subnet IP bound the allocation across independent starters", async () => {
  assert.equal(ttlMinutes(), 120);
  assert.equal(ttlMinutes("30m"), 30);
  assert.equal(ttlMinutes("8h"), 480);
  assert.equal(ttlMinutes("480m"), 480);
  for (const invalid of ["29m", "481m", "9h", "0h", "1.5h"]) assert.throws(() => ttlMinutes(invalid));
  for (const invalid of [{ region: "ap-beijing" }, { instanceType: "GPU.LARGE" }, { account: 123 }]) assert.throws(() => config({ ...c, ...invalid }));
  const requests = ["first", "second"].map(id => instanceRequest(c, subnet, { id, expires: "expiry" }));
  for (const r of requests) {
    assert.deepEqual(r.SystemDisk, { DiskType: "CLOUD_BSSD", DiskSize: 80 });
    assert.equal(r.InstanceCount, 1);
    assert.deepEqual(r.VirtualPrivateCloud.PrivateIpAddresses, ["10.5.0.22"]);
    assert.equal(r.InternetAccessible.PublicIpAssigned, false);
    assert.equal(r.InstanceChargeType, "POSTPAID_BY_HOUR");
  }
  const f = fixture();
  await f.up({ minutes: 120 });
  await assert.rejects(f.up({ minutes: 120, budget: 2 }), /budget/);
  assert.deepEqual(f.counts(), [0, 0, 0]);
});

test("reuse keeps the original expiry and explicit teardown is idempotent", async () => {
  const f = fixture(), first = await f.up(), second = await f.up();
  assert.deepEqual(second, first);
  f.vm.InstanceState = "STOPPED";
  await assert.rejects(f.up(), /not running/);
  await f.down(); await f.down();
  assert.deepEqual(f.counts(), [1, 1, 1]);
  assert.equal(f.journal, null);
});

test("timer mismatch and bootstrap failure clean up the owned allocation", async () => {
  for (const stage of ["timer", "bootstrap"]) {
    const f = fixture();
    f.cloud[stage] = async () => { throw new Error(stage); };
    await assert.rejects(f.up(), new RegExp(stage));
    assert.deepEqual(f.counts(), [1, 1, 1]);
    assert.equal(f.journal, null);
  }
});

test("a CVM timer read can recover within its original deadline without replaying allocation", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const drain = () => new Promise(resolve => setImmediate(resolve));
  const transportError = () => Object.assign(new Error("network timeout at: https://cvm.tencentcloudapi.com/"), { requestId: "" });
  for (const scenario of ["recovered", "wrong-timer", "expired", "authorization-error"]) {
    const f = fixture(), calls = [];
    const started = Date.now();
    const cvm = { request: async (action, params, { signal }) => {
      assert.equal(action, "DescribeInstancesActionTimer");
      assert.deepEqual(params, { InstanceIds: [f.journal.instance] });
      assert.ok(signal instanceof AbortSignal);
      calls.push("timer");
      if (scenario === "authorization-error") throw Object.assign(new Error("UnauthorizedOperation"), { requestId: "request" });
      if (calls.length === 1 || scenario === "expired") {
        t.mock.timers.tick(calls.length === 1 ? 30_000 : 12_000);
        throw transportError();
      }
      return { ActionTimers: [{ InstanceId: f.journal.instance, TimerAction: "TerminateInstances", Status: "UNDO",
        ActionTime: scenario === "wrong-timer" ? new Date(started).toISOString() : f.journal.expires }] };
    } };
    f.cloud.timer = provider({ cvm }, {}, c).timer;
    f.cloud.online = async () => { calls.push("agent"); return true; };
    f.cloud.bootstrap = async () => { calls.push("bootstrap"); };
    const attempt = up(f.cloud, c, null, approved, f.save, quiet, poll);
    const outcome = attempt.then(value => ({ value }), error => ({ error }));
    await drain();
    if (scenario !== "authorization-error") {
      assert.deepEqual(calls, ["timer"]);
      t.mock.timers.tick(3000);
      await drain();
    }
    if (scenario === "wrong-timer") {
      for (let i = 0; i < 4; i++) { t.mock.timers.tick(3000); await drain(); }
    }
    const { value, error } = await outcome;
    if (scenario === "recovered") {
      assert.deepEqual(calls, ["timer", "timer", "agent", "bootstrap"]);
      assert.deepEqual(f.counts(), [1, 0, 0]);
      assert.equal(value.expires, new Date(started + approved.minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z"));
    } else {
      assert.deepEqual(f.counts(), [1, 1, 1]);
      assert.equal(f.journal, null);
      assert.ok(calls.every(call => call === "timer"));
      if (scenario === "authorization-error") {
        assert.equal(error.message, "UnauthorizedOperation");
        assert.equal(calls.length, 1);
      } else {
        assert.match(error.message, /Timed out waiting for cloud termination timer/);
        assert.equal(Date.now() - started, 45_000);
        if (scenario === "expired") assert.equal(calls.length, 2);
        if (scenario === "wrong-timer") assert.ok(calls.length > 2);
      }
    }
  }
});

test("lost create response recovers by session tag, ambiguous create retains the journal", async () => {
  const f = fixture(), create = f.cloud.create;
  f.cloud.create = async req => { await create(req); throw new Error("lost response"); };
  await assert.rejects(f.up(), /lost response/);
  assert.deepEqual(f.counts(), [1, 1, 1]);

  for (const code of ["LimitExceeded.InstanceQuota", "VpcIpIsUsed"]) {
    const rejected = fixture();
    rejected.cloud.create = async () => { throw Object.assign(new Error(code), { requestId: "request", code }); };
    await assert.rejects(rejected.up(), { message: code });
    assert.equal(rejected.journal, null);
    assert.deepEqual(rejected.counts(), [0, 0, 0]);
  }

  const g = fixture();
  g.cloud.create = async () => { throw new Error("connection interrupted"); };
  await assert.rejects(g.up(), /outcome is unknown/);
  assert.ok(g.journal.id);
  g.save({ ...g.journal, expires: new Date(Date.now() - 360_000).toISOString() });
  await g.down();
  assert.equal(g.journal, null);
});

test("teardown refuses an unowned VM and retains the journal until resources are gone", async () => {
  const f = fixture();
  await f.up();
  const tags = f.vm.Tags;
  f.vm.Tags = [{ Key: "managed-by", Value: tool }];
  await assert.rejects(f.down(), /ownership/);
  assert.deepEqual(f.counts(), [1, 0, 0]);
  f.vm.Tags = tags;
  f.cloud.disksGone = async () => false;
  await assert.rejects(f.down(), /disk release/);
  assert.equal(f.journal.disk, "disk-test");
  f.cloud.disksGone = async () => true;
  await f.down();
  assert.equal(f.journal, null);
});

test("provider reads the exact pending termination timer and rejects public or unbounded storage", async () => {
  const s = { instance: "ins-a", expires: "2026-12-03T12:00:00Z" };
  const timer = { InstanceId: s.instance, ActionTime: s.expires, TimerAction: "TerminateInstances", Status: "UNDO" };
  const cloud = provider({ cvm: { DescribeInstancesActionTimer: async req => {
    assert.deepEqual(req.InstanceIds, [s.instance]); return { ActionTimers: [timer] };
  } } }, {}, c);
  assert.equal(await cloud.timer(s), timer);
  timer.Status = "DONE";
  assert.equal(await cloud.timer(s), undefined);
  const versions = { VersioningConfiguration: {} };
  const rule = { Status: "Enabled", Filter: { Prefix: "winvm/" }, Expiration: { Days: "1" } };
  const check = (r, v = versions, acl = "private") => storagePolicy({ ACL: acl }, v, { Rules: [r] });
  check(rule);
  for (const patch of [{ Filter: { Prefix: "winvm/else/" } }, { Filter: { Tag: {} } }, { Status: "Disabled" }, { Expiration: { Days: 3 } }]) {
    assert.throws(() => check({ ...rule, ...patch }));
  }
  assert.throws(() => check(rule, { VersioningConfiguration: { Status: "Suspended" } }));
  assert.throws(() => check(rule, versions, "public-read"));
});

test("TAT polls one instance and invocation with a normal user, preserves actual exit and rejects incomplete output", async () => {
  const s = { instance: "ins-a", expires: new Date(Date.now() + 600_000).toISOString() };
  const task = { InstanceId: s.instance, InvocationId: "inv-a", TaskStatus: "SUCCESS", TaskResult: { Output: Buffer.from("ok").toString("base64"), ExitCode: 0, Dropped: 0 } };
  const tat = {
    RunCommand: async req => {
      assert.deepEqual(req.InstanceIds, [s.instance]); assert.equal(req.Timeout, 60);
      assert.equal(req.CommandType, "POWERSHELL");
      const launcher = Buffer.from(req.Content, "base64").toString();
      assert.match(launcher, /PSCredential\("\$env:COMPUTERNAME\\PiWinTest"/);
      assert.match(launcher, /Register-ScheduledTask .* -RunLevel Limited /);
      assert.match(launcher, /C:\\Program Files\\PiWinVM/);
      const encoded = launcher.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)[1];
      assert.match(Buffer.from(encoded, "base64").toString(), /S-1-5-32-544/);
      return { InvocationId: "inv-a" };
    },
    DescribeInvocationTasks: async req => {
      assert.deepEqual(req, {
        Filters: [{ Name: "instance-id", Values: [s.instance] }, { Name: "invocation-id", Values: ["inv-a"] }],
        HideOutput: false,
      });
      return { InvocationTaskSet: [
        { ...task, InstanceId: "ins-b", TaskStatus: "FAILED" },
        { ...task, InvocationId: "inv-b", TaskStatus: "FAILED" },
        task,
      ] };
    },
  };
  const exec = () => run(tat, s, "node --version", { seconds: 60 }, wait);
  assert.equal(await exec(), "ok");
  task.TaskResult.Dropped = 4096;
  await assert.rejects(exec(), /dropped bytes 4096/);
  task.TaskResult.Dropped = 0; task.TaskStatus = "FAILED"; task.TaskResult.ExitCode = 37;
  await assert.rejects(exec(), err => err.exitCode === 37 && err.message.includes("ok"));
  task.TaskStatus = "TIMEOUT"; task.TaskResult.ExitCode = 0;
  await assert.rejects(exec(), /TIMEOUT/);
  task.TaskStatus = "SUCCESS"; delete task.TaskResult.ExitCode;
  await assert.rejects(exec(), /exit unknown/);
});

test("two worktree snapshots mirror local changes and deletions, preserve dependencies and pull verified bytes", async t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "winvm-test-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "repo"), work = join(temp, "vm"), dest = join(work, "source");
  mkdirSync(root); mkdirSync(dest, { recursive: true });
  const write = (name, value) => writeFileSync(join(root, name), value);
  execFileSync("git", ["init", "-q", root]);
  write(".gitignore", "ignored.js\n"); write("tracked.ts", "initial"); write("deleted.ts", "remove");
  write("auth.ts", "source"); write(".env.local", "hidden");
  execFileSync("git", ["add", "."], { cwd: root });
  write("tracked.ts", "edited"); write("new.ts", "one"); write("ignored.js", "hidden"); write("credentials.json", "{}");
  mkdirSync(join(root, ".pi")); write(".pi/state.json", "{}");
  symlinkSync(join(root, ".env.local"), join(root, "link.js"));
  assert.deepEqual(sourceFiles(root).sort(), [".gitignore", "auth.ts", "deleted.ts", "new.ts", "tracked.ts"]);
  for (const p of ["../bad", "C:/bad", "data:x", "CON.md", "."]) assert.throws(() => safePath(p));
  let archive = snapshot(root), result;
  const server = createServer(async (req, res) => {
    if (req.method === "GET") res.end(archive.body);
    else { const chunks = []; for await (const chunk of req) chunks.push(chunk); result = Buffer.concat(chunks); res.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const sync = () => transfer(work, { operation: "sync", url, hash: archive.sha256 });
  await sync();
  assert.equal(readFileSync(join(dest, "tracked.ts"), "utf8"), "edited");
  mkdirSync(join(dest, "node_modules")); writeFileSync(join(dest, "node_modules", "dep"), "installed");
  renameSync(dest, join(work, "previous")); // interruption between the two Windows renames
  rmSync(join(root, "deleted.ts")); write("new.ts", "two");
  const packs = join(temp, "release candidate");
  mkdirSync(packs);
  for (const name of ["server", "subagents", "background-tasks", "harness"]) {
    writeFileSync(join(packs, `pi-better-${name}-1.0.0-rc.1.tgz`), name);
  }
  const corePackCount = snapshot(root, packs).count;
  for (const name of ["goal", "sandbox", "ssh"]) {
    writeFileSync(join(packs, `pi-better-${name}-1.0.0-rc.1.tgz`), name);
  }
  archive = snapshot(root, packs);
  assert.equal(archive.count, corePackCount + 3);
  writeFileSync(join(packs, "pi-better-sandbox-2.0.0.tgz"), "duplicate");
  assert.throws(() => snapshot(root, packs), /one npm tarball each/);
  rmSync(join(packs, "pi-better-sandbox-2.0.0.tgz"));
  writeFileSync(join(packs, "unrelated.tgz"), "extra");
  assert.throws(() => snapshot(root, packs), /one npm tarball each/);
  await sync();
  assert.equal(readFileSync(join(dest, "node_modules", "dep"), "utf8"), "installed");
  assert.equal(existsSync(join(dest, "deleted.ts")), false);
  assert.equal(readFileSync(join(dest, "new.ts"), "utf8"), "two");
  for (const name of ["server", "goal", "sandbox", "ssh"]) {
    assert.equal(readFileSync(join(dest, "runtime-packs", `pi-better-${name}-1.0.0-rc.1.tgz`), "utf8"), name);
  }
  const hash = await transfer(work, { operation: "pull", url, file: "new.ts" });
  assert.equal(result.toString(), "two"); assert.equal(hash, createHash("sha256").update(result).digest("hex"));
  await assert.rejects(transfer(work, { operation: "pull", url, file: "../../repo/.env.local" }), /inside/);
});

test("preflight enforces official images, isolated routes, ingress and the billed instance specification", async () => {
  const network = { ...subnet, TagSet: [{ Key: "managed-by", Value: tool }], SubnetId: c.subnet, VpcId: c.vpc, RouteTableId: "rtb-test" };
  const table = { RouteTableId: "rtb-test", VpcId: c.vpc, RouteSet: [{ Enabled: true, GatewayType: "NAT" }] };
  const image = { ImageId: c.image, ImageSource: "OFFICIAL", ImageType: "PUBLIC_IMAGE", ImageState: "NORMAL", ImageSize: 40, Architecture: "x86_64", OsName: "Windows Server 2022" };
  const policy = { Ingress: [] };
  const cvm = {
    DescribeImages: async () => ({ ImageSet: [image] }),
    InquiryPriceRunInstances: async request => {
      assert.equal(request.SystemDisk.DiskSize, 80); assert.equal(request.InstanceType, c.instanceType);
      return { Price: { InstancePrice: { ChargeUnit: "HOUR", UnitPriceDiscount: 1.44 } } };
    },
  };
  const vpc = {
    DescribeVpcs: async () => ({ VpcSet: [network] }), DescribeSubnets: async () => ({ SubnetSet: [network] }),
    DescribeRouteTables: async () => ({ RouteTableSet: [table] }), DescribeSecurityGroupPolicies: async () => ({ SecurityGroupPolicySet: policy }),
  };
  const cos = {
    getBucketAcl: async () => ({ ACL: "private" }), getBucketVersioning: async () => ({ VersioningConfiguration: {} }),
    getBucketPolicy: async () => { throw Object.assign(new Error("missing"), { statusCode: 404, error: { Code: "NoSuchPolicy" } }); },
    getBucketLifecycle: async () => ({ Rules: [{ Status: "Enabled", Filter: { Prefix: "winvm/" }, Expiration: { Days: 1 } }] }),
  };
  const cloud = provider({ vpc, cvm }, cos, c);
  assert.equal(await cloud.preflight(), network);
  assert.equal(await cloud.quote(instanceRequest(c, network, { id: "id", expires: "time" })), 1.44);
  policy.Ingress.push({ Action: "ACCEPT" });
  await assert.rejects(cloud.preflight(), /inbound/); policy.Ingress.pop();
  table.RouteSet.push({ Enabled: true, GatewayType: "PEERCONNECTION" });
  await assert.rejects(cloud.preflight(), /route table/); table.RouteSet.pop();
  image.ImageSource = "CUSTOM";
  await assert.rejects(cloud.preflight(), /official Windows/);
});

test("cleanup deletes only generated objects inside the exact session prefix", async () => {
  const id = "6eabe80c-0000-4000-8000-fa9aee420001";
  const owned = `winvm/${id}/${id}.result`, other = `winvm/other/${id}.result`;
  const objects = new Set([owned, other]);
  const cos = {
    getBucket: async ({ Prefix }) => ({ Contents: [...objects].filter(k => k.startsWith(Prefix)).map(Key => ({ Key })) }),
    deleteObject: async ({ Key }) => objects.delete(Key),
  };
  const cloud = provider({}, cos, c);
  await cloud.cleanStorage({ id });
  assert.deepEqual([...objects], [other]);
  objects.add(`winvm/${id}/manual-file`);
  await assert.rejects(cloud.cleanStorage({ id }), /Unexpected COS object/);
});

test("the TAT PowerShell command form returns the original script exit and Unicode output", t => {
  const shell = process.platform === "win32" ? "powershell.exe" : "pwsh";
  if (spawnSync(shell, ["-NoProfile", "-Command", "exit 0"]).error?.code === "ENOENT") return t.skip("PowerShell is unavailable");
  const temp = mkdtempSync(join(tmpdir(), "winvm-shell-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, "outer.ps1");
  for (const [input, code] of [["Write-Output '完成'; exit 37", 37], ["Write-Output '完成'", 0], ["throw 'failure'", 1]]) {
    writeFileSync(file, "$ErrorActionPreference = 'Stop'\n" + commandScript(input));
    const result = spawnSync(shell, ["-NoProfile", "-Command", "[Console]::OutputEncoding = [Text.Encoding]::UTF8; & '" + file.replaceAll("'", "''") + "'"], { encoding: "utf8" });
    assert.equal(result.status, code, result.stderr);
    if (code !== 1) assert.match(result.stdout, /完成/);
  }
});

test("optional instance egress quotes hourly bandwidth and verifies the attached ordinary IP by ID", async () => {
  const direct = config({ ...c, egress: "instance" });
  const request = instanceRequest(direct, subnet, { id: "session", expires: "expiry" });
  assert.deepEqual(request.InternetAccessible, { PublicIpAssigned: true, InternetMaxBandwidthOut: 2, InternetChargeType: "BANDWIDTH_POSTPAID_BY_HOUR" });
  const price = { InstancePrice: { ChargeUnit: "HOUR", UnitPriceDiscount: 1.48 }, BandwidthPrice: { ChargeUnit: "HOUR", UnitPriceDiscount: 0.16 } };
  const vm = { InstanceId: "ins-owned", PublicIpAddresses: ["192.0.2.1"] };
  const address = { InstanceId: vm.InstanceId, AddressType: "WanIP", AddressId: "eip-owned" };
  const vpc = { DescribeAddresses: async ({ Filters }) => {
    assert.deepEqual(Filters[0], { Name: "address-type", Values: ["WanIP"] });
    const f = Filters[1];
    if (f.Name === "address-ip") { assert.equal(f.Values[0], vm.PublicIpAddresses[0]); return { AddressSet: [address] }; }
    assert.deepEqual(f, { Name: "address-id", Values: [address.AddressId] });
    return { AddressSet: [] };
  } };
  const cloud = provider({ cvm: { InquiryPriceRunInstances: async () => ({ Price: price }) }, vpc }, {}, direct);
  assert.equal(await cloud.quote(request), 1.64);
  price.BandwidthPrice.ChargeUnit = "GB";
  await assert.rejects(cloud.quote(request), /hourly public bandwidth/);
  assert.equal(await cloud.ordinaryAddress(vm), address.AddressId);
  address.AddressType = "EIP";
  assert.equal(await cloud.ordinaryAddress(vm), undefined);
  assert.equal(await cloud.addressGone(address.AddressId), true);
});
