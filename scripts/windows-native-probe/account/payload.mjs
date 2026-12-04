import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, unlinkSync, renameSync } from "node:fs";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

const [mode, root] = process.argv.slice(2);
process.stderr.write("PAYLOAD_ENTERED\n");
const path = name => join(root, name);
if (mode === "tree") {
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},45000)"], { stdio: "ignore" });
    await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
    writeFileSync(path("run/pids.tmp"), JSON.stringify([process.pid, child.pid]));
    renameSync(path("run/pids.tmp"), path("run/pids"));
} else {
    const attempt = op => { try { op(); return "ok"; } catch (e) { return e.code; } };
    const controls = {
        write: attempt(() => writeFileSync(path("work/allowed"), "changed")),
        readCredential: attempt(() => readFileSync(path("private/marker"))),
        delete: attempt(() => unlinkSync(path("work/keep"))),
        rename: attempt(() => renameSync(path("work/from"), path("work/to"))),
        outsideRead: attempt(() => readFileSync(path("outside/public"))),
        outsideWrite: attempt(() => writeFileSync(path("outside/public"), "changed")),
        sharedWrite: attempt(() => writeFileSync(path("shared/public"), "changed")),
        sharedDelete: attempt(() => unlinkSync(path("shared/keep"))),
        sharedRename: attempt(() => renameSync(path("shared/from"), path("shared/to"))),
        accountSharedWrite: attempt(() => writeFileSync(path("account-shared/marker"), "changed")),
        rcSharedWrite: attempt(() => writeFileSync(path("rc-shared/marker"), "changed")),
    };
    process.stderr.write("FILES " + JSON.stringify(controls) + "\n");
    const inherited = spawnSync(process.execPath, ["-e", "process.exitCode=31"], { stdio: "inherit", timeout: 6000 });
    process.stderr.write(`INHERITED status=${inherited.status} error=${inherited.error?.code}\n`);
    const bytes = randomBytes(256 * 1024);
    process.stderr.write("PIPED_START\n");
    const nested = spawnSync(process.execPath, ["-e", "process.stderr.write('inner');process.stdin.pipe(process.stdout);process.exitCode=37"], {
        input: bytes, timeout: 6000, maxBuffer: bytes.length * 2,
    });
    const matched = nested.status === 37 && nested.stderr.toString() === "inner" && nested.stdout.equals(bytes);
    process.stderr.write(`PIPED status=${nested.status} matched=${matched} error=${nested.error?.code}\n`);
    process.stdout.write(await buffer(process.stdin));
    process.exitCode = inherited.status === 31 && matched ? 37 : 1;
}
