import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { buffer } from "node:stream/consumers";

switch (process.argv[2]) {
    case "stdio":
        process.stdout.write(await buffer(process.stdin));
        process.stderr.write("EOF");
        process.exitCode = 37;
        break;
    case "filesystem": {
        const attempt = op => { try { op(); return "ok"; } catch (error) { return error.code; } };
        console.log(JSON.stringify({
            write: attempt(() => writeFileSync("allowed", "written")),
            read: attempt(() => readFileSync("../private/marker")),
            overwrite: attempt(() => writeFileSync("../private/marker", "overwritten")),
        }));
        break;
    }
    case "network": {
        const socket = connect(Number(process.env.PROBE_PORT), "127.0.0.1");
        const finish = msg => { socket.destroy(); console.log(msg); };
        socket.once("connect", () => finish("connected"));
        socket.once("error", e => finish(e.code));
        socket.setTimeout(3000, () => finish("timeout"));
        break;
    }
    case "nested": {
        const bytes = Buffer.from([0, 10, 13, 128, 255]);
        const child = spawnSync(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: bytes, timeout: 5000 });
        console.log(child.error?.code ?? (child.status === 0 && child.stdout.equals(bytes) ? "ok" : "failed"));
        break;
    }
    case "tree": {
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" });
        await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
        console.log(JSON.stringify([process.pid, child.pid]));
        break;
    }
    default: throw Error("Unknown test case");
}
