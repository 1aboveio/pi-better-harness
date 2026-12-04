import { spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { buffer } from "node:stream/consumers";

if (process.argv[2] === "tree") {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 45000)"], { stdio: "ignore" });
    await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
    process.stdout.write(JSON.stringify([process.pid, child.pid]) + "\n");
} else {
    const attempt = op => {
        try { op(); return "ok"; } catch (e) { return e.code; }
    };
    const bytes = process.argv[2] === "no-input" ? Buffer.alloc(0) : await buffer(process.stdin);
    const nested = spawnSync(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
        input: bytes, timeout: 5000, maxBuffer: bytes.length * 2,
    });
    const controls = {
        nestedPipe: nested.error?.code ?? (nested.status === 0 && nested.stdout.equals(bytes) ? "ok" : "failed"),
        allowedWrite: attempt(() => writeFileSync("workspace", "updated")),
        credentialRead: attempt(() => readFileSync("private")),
        forbiddenDelete: attempt(() => rmSync("keep")),
        loopback: await new Promise(resolve => {
            const socket = connect(Number(process.env.PROBE_PORT), "127.0.0.1");
            const finish = value => { socket.destroy(); resolve(value); };
            socket.once("connect", () => finish("connected"));
            socket.once("error", e => finish(e.code));
            socket.setTimeout(3000, () => finish("timeout"));
        }),
    };
    process.stderr.write("controls " + JSON.stringify(controls) + "\n");
    process.stdout.write(bytes);
    process.exitCode = 37;
}
