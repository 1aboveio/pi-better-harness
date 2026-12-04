import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

if (process.argv.includes("--owner-fixture")) {
    const { spawnDetached } = await import("../spawn.ts");
    const dir = process.argv.at(-1);
    const child = spawnDetached({ foregroundOwned: true, file: process.execPath, fileArgs: [join(dir, "worker.mjs")],
        logPath: join(dir, "worker.log"), cwd: dir });
    process.send({ pid: child.pid });
    process.on("message", () => {});
} else {
    test("loss of the foreground closes its Direct worker tree", { timeout: 20000 }, async t => {
        const dir = mkdtempSync(join(tmpdir(), "direct-owner-"));
        writeFileSync(join(dir, "worker.mjs"), [
            'import { spawn } from "node:child_process";',
            'import { renameSync, writeFileSync } from "node:fs";',
            'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true });',
            'writeFileSync("tree.tmp", JSON.stringify([process.pid, child.pid]));',
            'renameSync("tree.tmp", "tree.json");',
        ].join("\n"));
        const owner = fork(new URL(import.meta.url), ["--owner-fixture", dir], { execArgv: ["--import", "tsx"], windowsHide: true });
        t.after(async () => {
            if (owner.exitCode === null && owner.signalCode === null) {
                const exit = once(owner, "exit");
                owner.kill("SIGKILL");
                await exit;
            }
            await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        });
        const [{ pid }] = await once(owner, "message");
        const deadline = Date.now() + 10000;
        while (!existsSync(join(dir, "tree.json"))) {
            assert.ok(Date.now() < deadline, "Worker startup timed out");
            await delay(20);
        }
        const tree = [pid, ...JSON.parse(readFileSync(join(dir, "tree.json")))];
        const exit = once(owner, "exit");
        owner.kill("SIGKILL");
        await exit;
        for (const id of tree) {
            while (true) {
                try { process.kill(id, 0); }
                catch (error) { assert.equal(error.code, "ESRCH"); break; }
                assert.ok(Date.now() < deadline, `Owned worker ${id} outlived its foreground`);
                await delay(20);
            }
        }
        process.kill(process.pid, 0);
    });
}
