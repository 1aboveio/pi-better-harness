import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { getPlatformSupport, probe, spawn } from "@microsoft/mxc-sdk/v1";

const root = mkdtempSync(join(tmpdir(), "native probe "));
const file = name => join(root, name);
const request = {
    containment: { type: "processcontainer" },
    command: `"${process.execPath}" "${join(import.meta.dirname, "payload.mjs")}"`,
    workingDirectory: root,
    filesystem: { readonlyPaths: [import.meta.dirname], readwritePaths: [root], deniedPaths: [file("private")] },
    network: { egress: { default: "deny" } },
    timeoutMs: 20000,
};
async function qualify() {
    console.log("runtime", process.version, process.arch, "MXC 1.1.0", JSON.stringify(getPlatformSupport()));
    writeFileSync(file("allow"), "public");
    writeFileSync(file("private"), "protected");
    assert.equal(readFileSync(file("private"), "utf8"), "protected");
    const facts = probe(request);
    console.log("probe", JSON.stringify(facts));
    let handle;
    try {
        handle = await spawn(request);
    } catch (error) {
        console.log("launch refused", error.name, error.code, error.message);
        assert.equal(existsSync(file("started")), false);
        if (!facts.tier && facts.error && !facts.probes.baseContainerApiPresent &&
            /PSEC|ProcessContainer|BaseContainer/i.test(error.message)) {
            console.log("UNAVAILABLE: PSEC absent, confined controls could not start");
            process.exitCode = 22;
            return;
        }
        throw error;
    }
    try {
        assert.equal(facts.tier, "base-container");
        const input = randomBytes(2 * 1024 * 1024);
        const output = buffer(handle.standardOutput);
        const errors = buffer(handle.standardError);
        handle.standardInput.end(input);
        const [result, bytes, stderr] = await Promise.all([handle.wait(), output, errors]);
        assert.equal(result.exitCode, 37, String(stderr));
        assert.equal(result.timedOut, false);
        assert.ok(input.equals(bytes));
        assert.equal(String(stderr), "EOF");
        assert.equal(readFileSync(file("allow"), "utf8"), "updated");
        assert.equal(readFileSync(file("private"), "utf8"), "protected");
        console.log("PASS: binary pipes, EOF, status and filesystem controls");
    } finally { handle.dispose(); }
    const tree = await spawn({ ...request, command: request.command + " tree" });
    try {
        let line = "";
        for await (const chunk of tree.standardOutput) {
            line += chunk;
            if (line.includes("\n")) break;
        }
        const pids = JSON.parse(line);
        assert.equal(pids.length, 2);
        for (const pid of pids) process.kill(pid, 0);
        tree.kill();
        await tree.wait();
        await delay(500);
        for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        console.log("PASS: cancelled parent and child exited");
    } finally { tree.dispose(); }
}
try { await qualify(); }
finally { rmSync(root, { recursive: true, force: true }); }
