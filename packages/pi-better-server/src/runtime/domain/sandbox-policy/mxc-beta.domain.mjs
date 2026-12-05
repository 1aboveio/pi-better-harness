// Generated fixed launch domain from packages/pi-better-sandbox/mxc-beta.ts. Do not edit directly.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
const sdkVersion = "1.1.0";
const fromPackage = createRequire(import.meta.url);
async function loadMxc() {
    let manifest;
    try {
        manifest = fromPackage.resolve("@microsoft/mxc-sdk/package.json");
    }
    catch {
        throw new Error(`Install the optional @microsoft/mxc-sdk@${sdkVersion} alongside pi-better-sandbox.`);
    }
    if (JSON.parse(readFileSync(manifest, "utf8")).version !== sdkVersion) {
        throw new Error(`Windows MXC Beta requires @microsoft/mxc-sdk@${sdkVersion}.`);
    }
    return import(pathToFileURL(fromPackage.resolve("@microsoft/mxc-sdk/v1")).href);
}
// Only the fixed activation check can use this policy. It is never a tool-payload policy.
export async function exerciseMxc(api) {
    const support = api.getPlatformSupport();
    if (!support.isSupported || !support.availableMethods.includes("processcontainer")) {
        throw new Error(support.reason || "Windows ProcessContainer is unavailable on this host.");
    }
    const root = mkdtempSync(join(tmpdir(), "harness-mxc-"));
    try {
        const marker = join(root, "private");
        writeFileSync(marker, "protected");
        writeFileSync(join(root, "check.cjs"), [
            "const fs = require('node:fs');",
            "const assert = require('node:assert/strict');",
            "for (const operation of [() => fs.readFileSync('private'), () => fs.writeFileSync('private', 'changed')]) {",
            "  assert.throws(operation, error => ['EACCES','EPERM'].includes(error.code));",
            "}",
            "fs.writeFileSync('allowed', 'written');",
            "process.stdin.pipe(process.stdout); process.stderr.write('checked'); process.exitCode = 37;",
        ].join("\n"));
        const request = {
            containment: { type: "processcontainer" }, command: `"${process.execPath}" "${join(root, "check.cjs")}"`,
            workingDirectory: root, timeoutMs: 15000,
            filesystem: { readwritePaths: [root], readonlyPaths: [process.execPath], deniedPaths: [marker] },
            network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
        };
        const facts = api.probe(request);
        if (facts.error || facts.tier !== "base-container" || facts.needsDaclAugmentation || facts.warnings.length ||
            !facts.probes.baseContainerApiPresent || !facts.probes.baseContainerSupportsDenyPaths) {
            throw new Error(facts.error || facts.warnings.join("; ") || "Native PSEC filesystem deny support is unavailable.");
        }
        const child = await api.spawn(request);
        try {
            if (!child.standardInput || !child.standardOutput || !child.standardError)
                throw new Error("MXC pipes unavailable.");
            const bytes = randomBytes(256 * 1024);
            const [out, err, exit] = await Promise.all([buffer(child.standardOutput), buffer(child.standardError),
                child.wait(), new Promise((resolve, reject) => {
                    const input = child.standardInput;
                    input.once("error", reject);
                    input.end(bytes, resolve);
                })]);
            if (exit.timedOut)
                throw new Error("ProcessContainer self-check timed out.");
            if (exit.exitCode !== 37) {
                const status = (exit.exitCode >>> 0).toString(16).toUpperCase().padStart(8, "0");
                throw new Error(`ProcessContainer self-check exited with Windows status 0x${status} and ` +
                    `returned ${out.length} of ${bytes.length} expected stdout bytes.`);
            }
            if (!out.equals(bytes) || err.toString() !== "checked")
                throw new Error("ProcessContainer failed its pipe check.");
            if (readFileSync(marker, "utf8") !== "protected" || readFileSync(join(root, "allowed"), "utf8") !== "written") {
                throw new Error("ProcessContainer failed its filesystem check.");
            }
        }
        finally {
            child.dispose();
        }
    }
    finally {
        rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
}
/** Opt-in is scoped to this extension instance. An old pending check cannot undo a later off. */
export function mxcBetaControl(platform = process.platform, load = loadMxc, exercise = exerciseMxc) {
    let api;
    let revision = 0;
    let checking = false;
    return async (action) => {
        if (action === "status" || !action)
            return checking ? "MXC Beta: checking." :
                api ? "MXC Beta: enabled for native verification in this session. Harness tool policies are unqualified." : "MXC Beta: off.";
        if (action === "off") {
            revision++;
            api = undefined;
            checking = false;
            return "MXC Beta: off.";
        }
        if (action !== "on" && action !== "verify")
            throw new Error("Usage: /harness-settings sandbox mxc [on|off|status|verify]");
        if (platform !== "win32")
            throw new Error("MXC Beta requires Windows.");
        if (checking)
            throw new Error("MXC Beta is already checking this host.");
        if (action === "verify" && !api)
            throw new Error("Enable MXC Beta first.");
        const current = ++revision;
        checking = true;
        try {
            const candidate = api ?? await load();
            if (revision !== current)
                return "MXC Beta check superseded.";
            await exercise(candidate);
            if (revision !== current)
                return "MXC Beta check superseded.";
            api = candidate;
            return "MXC Beta: enabled for native verification. ProcessContainer passed the pipe and filesystem checks. Harness tool policies are unqualified.";
        }
        catch (error) {
            if (revision === current)
                api = undefined;
            throw error;
        }
        finally {
            if (revision === current)
                checking = false;
        }
    };
}
