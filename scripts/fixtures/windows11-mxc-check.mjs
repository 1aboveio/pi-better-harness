import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { getPlatformSupport, probe, spawn } from "@microsoft/mxc-sdk/v1";
import { buffer } from "node:stream/consumers";
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { exerciseMxc, mxcBetaControl } from "./mxc-beta.ts";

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
        const win32k = request => ({...request, ui: {disable: false}});
        try {
            await exerciseMxc({getPlatformSupport, probe: request => probe(win32k(request)), spawn: request => spawn(win32k(request))});
            console.log("Win32k control: pipe, exit and filesystem checks passed");
        } catch (error) { console.log("Win32k activation control:", String(error)); }
        const inlineCommand = source => `"${process.execPath}" -e "eval(Buffer.from('${Buffer.from(source).toString("base64")}','base64').toString())"`;
        const inline = request => ({...win32k(request), command: inlineCommand(readFileSync(join(request.workingDirectory, "check.cjs"), "utf8"))});
        try {
            await exerciseMxc({getPlatformSupport, probe: request => probe(inline(request)), spawn: request => spawn(inline(request))});
            console.log("Inline Win32k control: pipe, exit and filesystem checks passed");
        } catch (error) { console.log("Inline Win32k control:", String(error)); }
        const marker = join(root, "pids");
        const tree = [
            "const { spawn } = require('node:child_process');",
            "spawn(process.execPath, ['-e', \"require('node:fs').writeFileSync('pids', JSON.stringify([process.ppid, process.pid])); setTimeout(() => {}, 16000)\"], {stdio: 'ignore'});",
            "setTimeout(() => {}, 16000);",
        ].join("\n");
        const child = await spawn(win32k({containment: {type: "processcontainer"}, command: inlineCommand(tree),
            workingDirectory: root, filesystem: {readwritePaths: [root], readonlyPaths: [process.execPath], deniedPaths: [privatePath]},
            network: {egress: {default: "deny"}, ingress: {default: "deny", hostLoopback: "deny"}}, timeoutMs: 20000}));
        try {
            for (let i = 0; i < 50 && !existsSync(marker); i++) await delay(100);
            const pids = existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) : [];
            const live = pid => { try { process.kill(pid, 0); return true; } catch (e) { if (e.code === "ESRCH") return false; throw e; } };
            const before = pids.map(live);
            child.kill();
            const exit = await child.wait();
            await delay(600);
            console.log("Win32k cancellation", JSON.stringify({pids, before, after: pids.map(live), exit}));
        } finally { child.dispose(); }
    } finally { rmSync(root, { force: true, recursive: true }); }
    try { console.log(await control("on")); console.log(await control("off")); }
    catch (error) { assert.equal(await control("status"), "MXC Beta: off."); console.log("Activation refused, verified off:", String(error)); }
} else {
    await assert.rejects(() => control("on"));
    assert.equal(await control("status"), "MXC Beta: off.");
    console.log("ProcessContainer absent; activation refused.");
}
