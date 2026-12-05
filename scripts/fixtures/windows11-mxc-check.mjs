import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { getPlatformSupport, spawn } from "@microsoft/mxc-sdk/v1";
import { buffer } from "node:stream/consumers";
import { join } from "node:path";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { mxcBetaControl } from "./mxc-beta.ts";

assert.equal(userInfo().username.toLowerCase(), "pimxcuser");
const groups = execFileSync("whoami", ["/groups", "/fo", "csv"], { encoding: "utf8" });
assert.doesNotMatch(groups, /S-1-5-32-544\b/);
console.log("Ordinary Windows user", userInfo().username, process.arch, process.version);
const control = mxcBetaControl();
assert.equal(await control("status"), "MXC Beta: off.");
const support = getPlatformSupport();
console.log("SDK support", JSON.stringify(support));
if (support.availableMethods.includes("processcontainer")) {
    const root = mkdtempSync(join(tmpdir(), "mxc-control-"));
    try {
        const privatePath = join(root, "private");
        writeFileSync(privatePath, "reserved");
        for (const [label, exe, args, options, runtime] of [
            ["system command", process.env.ComSpec, "/d /c echo ready", {}, []],
            ["node version", process.execPath, "--version", {}, []],
            ["node with read-only system runtime", process.execPath, "--version", {}, [join(process.env.SystemRoot, "System32")]],
            ["system command with Win32k permitted, diagnostic only", process.env.ComSpec, "/d /c echo ready", {ui: {disable: false}}, []],
            ["node with Win32k permitted, diagnostic only", process.execPath, "--version", {ui: {disable: false}}, []],
        ]) {
            try {
                const child = await spawn({containment: {type: "processcontainer"}, command: `"${exe}" ${args}`, workingDirectory: root,
                    filesystem: {readwritePaths: [root], readonlyPaths: [exe, ...runtime], deniedPaths: [privatePath]},
                    network: {egress: {default: "deny"}, ingress: {default: "deny", hostLoopback: "deny"}}, timeoutMs: 8000, ...options});
                try {
                    const [stdout, stderr, exit] = await Promise.all([buffer(child.standardOutput), buffer(child.standardError), child.wait()]);
                    console.log("Native control", label, JSON.stringify({exit, stdout: stdout.toString().slice(0, 160), stderr: stderr.toString().slice(0, 160)}));
                } finally { child.dispose(); }
            } catch (error) { console.log("Native control", label, String(error)); }
        }
    } finally { rmSync(root, { force: true, recursive: true }); }
    console.log(await control("on"));
    console.log(await control("off"));
} else {
    await assert.rejects(() => control("on"));
    assert.equal(await control("status"), "MXC Beta: off.");
    console.log("ProcessContainer absent; activation refused.");
}
