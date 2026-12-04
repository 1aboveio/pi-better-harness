// Trusted fixture running as the dedicated account. A fresh job owns this process and its children.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
const rule = "S-1-5-21-19-23-29-31";
const restrictingSids = mode === "scoped-code" ? [rule, logon] : [rule, user, logon];
if (["restricted", "tree", "world-desktop"].includes(mode)) restrictingSids.push("S-1-1-0");
if (["restricted-code", "scoped-code"].includes(mode)) restrictingSids.push("S-1-5-12");
writeFileSync(cfg, JSON.stringify({ restrictingSids,
    privateDesktop: mode.endsWith("-desktop") ? { user, rule: restrictingSids[0] } : undefined,
    noWindow: mode === "no-console",
    disableSids: [], defaultDaclSids: [logon], defaultDacl: true, writeRestricted: true, cwd: root }));
const payload = join(root, "runtime", "payload.mjs");
const args = mode === "plain" ? [payload, mode, root] :
    [join(root, "runtime", "launch.mjs"), cfg, "--", `"${process.execPath}"`, `"${payload}"`, mode, `"${root}"`];
if (mode === "tree") {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.resume(); child.stderr.pipe(process.stderr);
    child.once("exit", code => { process.exitCode = code; });
} else {
    if (mode !== "plain") {
        const cmd = spawnSync(process.execPath, [join(root, "runtime", "launch.mjs"), cfg, "--",
            `"${join(process.env.SystemRoot, "System32", "cmd.exe")}"`, "/d", "/c", "exit", "29"], {
            stdio: "pipe", encoding: "utf8", timeout: 7000,
        });
        console.log("cmd control", mode, "expected=29", "actual", cmd.status, "error", cmd.error?.code, cmd.stderr);
        for (const name of ["kernel.exe", "user32.exe"]) {
            const exe = join(root, "runtime", name);
            if (!existsSync(exe)) continue;
            const r = spawnSync(process.execPath, [join(root, "runtime", "launch.mjs"), cfg, "--", `"${exe}"`],
                { encoding: "utf8", timeout: 7000 });
            console.log(name, mode, "exit", r.status, "marker", r.stdout === "entry", "error", r.error?.code, r.stderr);
        }
        const imports = join(root, "runtime", "node-imports.txt");
        if (["restricted", "without-world"].includes(mode) && existsSync(imports)) {
            for (const library of readFileSync(imports, "utf8").trim().split(/\r?\n/)) {
                assert.match(library, /^[\w.-]+\.dll$/i);
                const probe = spawnSync(process.execPath, [join(root, "runtime", "launch.mjs"), cfg, "--",
                    `"${join(root, "runtime", "kernel.exe")}"`], {
                    encoding: "utf8", timeout: 7000, env: { ...process.env, PI344_PROBE_SYSTEM_DLL: library },
                });
                console.log("system DLL", mode, library, "status", probe.status,
                    "marker", probe.stdout === "entry", "error", probe.error?.code);
            }
        }
    }
    const bytes = randomBytes(256 * 1024);
    const result = spawnSync(process.execPath, args, { input: bytes, timeout: 15000, maxBuffer: bytes.length * 2 });
    console.log("account", username, "variant", mode, "node", process.version, "outerExit", result.status,
        "outerBytesMatch", result.stdout?.equals(bytes), "error", result.error?.code, result.stderr?.toString());
    assert.equal(result.status, 37);
    assert.ok(result.stdout.equals(bytes));
}
