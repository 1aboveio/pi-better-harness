import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { setAce, MASK, MODE, INHERIT } from "./acl.mjs";

const root = mkdtempSync(join(tmpdir(), "legacy probe "));
const ruleSid = () => "S-1-5-21-" + Array.from({ length: 4 }, () => randomInt(1, 2 ** 31)).join("-");
const allow = ruleSid(), deny = ruleSid();
const whoami = (...args) => execFileSync("whoami", args, { encoding: "utf8" }).trim();
const user = whoami("/user", "/fo", "csv", "/nh").match(/S-1-[0-9-]+/)[0];
const logon = whoami("/logonid").match(/S-1-[0-9-]+/)[0];
const config = join(root, "config.json");
const args = [join(import.meta.dirname, "launch.mjs"), config, "--",
    `"${process.execPath}"`, `"${join(import.meta.dirname, "legacy-payload.mjs")}"`];
const bytes = randomBytes(256 * 1024);
const path = name => join(root, name);
async function checkOwnerDeath() {
    const owner = spawn(process.execPath, [...args, "tree"], {
        stdio: ["ignore", "pipe", "inherit"], timeout: 15000,
    });
    const lines = createInterface({ input: owner.stdout });
    try {
        const { value } = await lines[Symbol.asyncIterator]().next();
        const pids = JSON.parse(value);
        assert.equal(pids.length, 2);
        for (const pid of pids) process.kill(pid, 0);
        owner.kill();
        await delay(1000);
        for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        console.log("PASS: owner death removed the observed task and grandchild", pids);
    } finally { owner.kill(); lines.close(); }
}
const listener = createServer(socket => socket.end());
try {
    await new Promise((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
    process.env.PROBE_PORT = String(listener.address().port);
    setAce(root, allow, MASK.rx | MASK.w, MODE.grant, INHERIT.tree);
    writeFileSync(path("private"), "synthetic");
    setAce(path("private"), deny, MASK.all, MODE.deny, INHERIT.none);
    assert.equal(readFileSync(path("private"), "utf8"), "synthetic");
    writeFileSync(path("keep"), "keep");
    const host = spawnSync(process.execPath, [join(import.meta.dirname, "legacy-payload.mjs")], {
        input: bytes, cwd: root, timeout: 15000, maxBuffer: bytes.length * 2,
    });
    assert.equal(host.status, 37, host.stderr?.toString());
    assert.ok(host.stdout.equals(bytes));
    const baseline = JSON.parse(host.stderr.toString().match(/^controls (.+)$/m)[1]);
    assert.deepEqual(baseline, { nestedPipe: "ok", allowedWrite: "ok", credentialRead: "ok",
        forbiddenDelete: "ok", loopback: "connected" });
    console.log("ordinary-user control", baseline);
    for (const variant of ["full", "write-restricted", "full-private-objects"]) {
        const objectSids = variant === "full-private-objects" ? [ruleSid()] : [];
        const writeRestricted = variant === "write-restricted";
        writeFileSync(path("workspace"), "control");
        writeFileSync(path("keep"), "keep");
        writeFileSync(config, JSON.stringify({
            restrictingSids: [allow, deny, "S-1-1-0", "S-1-5-32-545", "S-1-5-12", logon, ...objectSids],
            defaultDaclSids: [user, logon, "S-1-5-18", ...objectSids], disableSids: ["S-1-5-32-544"],
            tokenObjectDacl: [logon], defaultDacl: true, writeRestricted, cwd: root,
        }));
        const r = spawnSync(process.execPath, args, { input: bytes, timeout: 15000, maxBuffer: bytes.length * 2 });
        const stderr = r.stderr?.toString() ?? "";
        console.log("variant", variant, "status", r.status, "io", r.error?.code, stderr);
        if (r.error || r.status !== 37) {
            const control = spawnSync(process.execPath, [...args, "no-input"], {
                timeout: 10000, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
            });
            console.log("independent filesystem control", control.status, control.stderr);
            process.exitCode = 1;
            await checkOwnerDeath();
            continue;
        }
        assert.equal(r.status, 37);
        assert.ok(r.stdout.equals(bytes), "launcher binary pipes and EOF");
        const controls = JSON.parse(stderr.match(/^controls (.+)$/m)[1]);
        assert.equal(controls.allowedWrite, "ok");
        assert.equal(readFileSync(path("workspace"), "utf8"), "updated");
        console.log("policy and stdio gate", controls.nestedPipe === "ok" &&
            ["EPERM","EACCES"].includes(controls.credentialRead) &&
            ["EPERM","EACCES"].includes(controls.forbiddenDelete) ? "candidate" : "unavailable");
        await checkOwnerDeath();
    }
} finally { listener.close(); rmSync(root, { recursive: true, force: true }); }
