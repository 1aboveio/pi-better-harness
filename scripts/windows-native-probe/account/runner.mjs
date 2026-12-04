// Trusted fixture running as the dedicated account. A fresh job owns this process and its children.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import koffi from "koffi";

const [root, mode] = process.argv.slice(2);
const k = koffi.load("kernel32.dll");
const job = k.func("void * __stdcall CreateJobObjectW(void *, void *)")(null, null);
assert.ok(job);
const limits = Buffer.alloc(144);
limits.writeUInt32LE(0x2000, 16);
assert.ok(k.func("bool __stdcall SetInformationJobObject(void *, int, void *, uint32)")(job, 9, limits, 144));
const self = k.func("void * __stdcall GetCurrentProcess()")();
assert.ok(k.func("bool __stdcall AssignProcessToJobObject(void *, void *)")(job, self));
const who = (...args) => execFileSync("whoami.exe", args, { encoding: "utf8" }).trim();
const sid = (...args) => who(...args).match(/S-1-[0-9-]+/)[0];
const username = who().split("\\").pop().toLowerCase();
assert.equal(username, "pi344" + root.slice(-8).toLowerCase());
assert.doesNotMatch(who("/groups"), /S-1-5-32-544/);
const logon = sid("/logonid"), user = sid("/user");
const cfg = join(root, "run", "token.json");
const restrictingSids = ["S-1-5-21-19-23-29-31", user, logon];
if (mode === "restricted") restrictingSids.push("S-1-1-0");
writeFileSync(cfg, JSON.stringify({ restrictingSids,
    disableSids: [], defaultDaclSids: [logon], defaultDacl: true, writeRestricted: true, cwd: root }));
const payload = join(root, "runtime", "payload.mjs");
const args = mode === "plain" ? [payload, mode, root] :
    [join(root, "runtime", "launch.mjs"), cfg, "--", `"${process.execPath}"`, `"${payload}"`, mode, `"${root}"`];
if (mode === "tree") {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.resume(); child.stderr.pipe(process.stderr);
    child.once("exit", code => { process.exitCode = code; });
} else {
    const bytes = randomBytes(256 * 1024);
    const result = spawnSync(process.execPath, args, { input: bytes, timeout: 15000, maxBuffer: bytes.length * 2 });
    console.log("account", username, "variant", mode, "node", process.version, "outerExit", result.status,
        "outerBytesMatch", result.stdout?.equals(bytes), "error", result.error?.code, result.stderr?.toString());
    assert.equal(result.status, 37);
    assert.ok(result.stdout.equals(bytes));
}
