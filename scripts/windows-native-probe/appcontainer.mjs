import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const here = import.meta.dirname;
const profile = "PiHarnessProbe." + randomUUID();
const fixture = join(here, "appcontainer.exe");
const root = mkdtempSync(join(here, "cases", "ac-"));
const runtime = join(root, "runtime");
const workspace = join(root, "work");
const marker = join(root, "private", "marker");
const exe = join(runtime, "node.exe");
const script = join(runtime, "app-payload.mjs");
const input = randomBytes(256 * 1024);
const listener = createServer(socket => socket.end());
let sid;
try {
    sid = execFileSync(fixture, ["create", profile], { encoding: "utf8" }).trim();
    assert.match(sid, /^S-1-15-2-[0-9-]+$/);
    console.log("per-user AppContainer profile created", sid);
    for (const dir of [runtime, workspace, join(root, "private")]) mkdirSync(dir);
    copyFileSync(process.execPath, exe);
    const pipeFixture = join(runtime, "pipe-test.exe");
    copyFileSync(fixture, pipeFixture);
    copyFileSync(join(here, "app-payload.mjs"), script);
    // All grants are confined to the disposable test tree.
    const acl = (dir, ...args) => execFileSync("icacls.exe", [dir, ...args], { stdio: "pipe" });
    acl(root, "/grant", "*" + sid + ":(RX)");
    acl(runtime, "/grant", "*" + sid + ":(OI)(CI)RX");
    acl(workspace, "/grant", "*" + sid + ":(OI)(CI)M");
    acl(workspace, "/setintegritylevel", "(OI)(CI)L");
    await new Promise((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
    process.env.PROBE_PORT = String(listener.address().port);
    const argv = ["run", profile, exe, script];
    const pipeCheck = (file, args) => JSON.parse(execFileSync(file, args, { cwd: workspace, timeout: 15000 }));
    const hostPipes = pipeCheck(pipeFixture, ["pipe-test"]);
    const confinedPipes = pipeCheck(fixture, ["run", profile, pipeFixture, "-", "pipe-test"]);
    console.log("Win32 pipe pairs", JSON.stringify({ hostPipes, confinedPipes }));
    assert.equal(hostPipes.appContainer, 0);
    assert.equal(hostPipes.uvPipeError, 0);
    assert.equal(confinedPipes.appContainer, 1);
    for (const confined of [false, true]) {
        writeFileSync(marker, "synthetic");
        const allowed = join(workspace, "allowed");
        rmSync(allowed, { force: true });
        for (const mode of ["stdio", "filesystem", "network", "nested"]) {
            const r = spawnSync(confined ? fixture : exe, [...(confined ? argv : [script]), mode], {
                cwd: workspace, input: mode === "stdio" ? input : Buffer.alloc(0), timeout: 18000,
            });
            const bytesMatch = r.stdout?.equals(input) ?? false;
            console.log(JSON.stringify({ confined, mode, status: r.status, error: r.error?.code,
                output: mode === "stdio" ? { bytes: r.stdout?.length, match: bytesMatch } : r.stdout?.toString().trim(),
                stderr: r.stderr?.toString().slice(0, 1400) }));
            if (!confined) {
                assert.ifError(r.error);
                assert.equal(r.status, mode === "stdio" ? 37 : 0);
                if (mode === "stdio") { assert.ok(bytesMatch); assert.equal(r.stderr.toString(), "EOF"); }
                if (mode === "nested") assert.equal(r.stdout.toString().trim(), "ok");
                if (mode === "network") assert.equal(r.stdout.toString().trim(), "connected");
                if (mode === "filesystem") assert.deepEqual(JSON.parse(r.stdout), { write: "ok", read: "ok", overwrite: "ok" });
            }
        }
        console.log("host observation", { confined, marker: readFileSync(marker, "utf8"),
            allowed: existsSync(allowed) && readFileSync(allowed, "utf8") });
    }
    const tree = spawn(fixture, [...argv, "tree"], { cwd: workspace, stdio: ["pipe", "pipe", "pipe"] });
    tree.stdin.end();
    const lines = createInterface({ input: tree.stdout });
    tree.stderr.pipe(process.stderr);
    try {
        const { value } = await lines[Symbol.asyncIterator]().next();
        if (value) {
            const pids = JSON.parse(value);
            assert.equal(pids.length, 2);
            for (const pid of pids) process.kill(pid, 0);
            assert.ok(tree.kill());
            await delay(1000);
            for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
            console.log("AppContainer owner death removed task and grandchild", pids);
        } else console.log("AppContainer tree did not reach readiness");
    } finally { tree.kill(); lines.close(); }
} finally {
    listener.close();
    if (sid) execFileSync(fixture, ["delete", profile]);
    rmSync(root, { recursive: true, force: true });
}
