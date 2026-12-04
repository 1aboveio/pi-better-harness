import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

if (process.argv[2] === "tree") {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
    process.stdout.write(JSON.stringify([process.pid, child.pid]) + "\n");
} else {
    writeFileSync("started", "yes");
    assert.equal(readFileSync("allow", "utf8"), "public");
    writeFileSync("allow", "updated");
    for (const op of [() => readFileSync("private"), () => writeFileSync("private", "bad")]) {
        assert.throws(op, { code: "EACCES" });
    }
    for await (const chunk of process.stdin) {
        await new Promise((resolve, reject) => process.stdout.write(chunk, err => err ? reject(err) : resolve()));
    }
    process.stderr.write("EOF");
    process.exitCode = 37;
}
