// Generated fixed launch domain from packages/pi-better-subagents/direct-worker.mjs. Do not edit directly.
// Only the foreground holds the other end of this inherited channel. The CLI
// never inherits it and cannot impersonate the owner or report an exit code.
import { spawn } from "node:child_process";
import { fstatSync } from "node:fs";
import { ownWindowsWorkerTree } from "./shared-windows-native.mjs";
function stopTree() {
    if (process.platform === "win32")
        process.exit(1); // closes the job handle
    process.kill(-process.pid, "SIGKILL"); // our own detached process group
}
if (!process.connected)
    process.exit(1);
process.on("disconnect", stopTree);
if (process.platform === "win32")
    ownWindowsWorkerTree();
const retained = process.argv[2] === "--runtime-generation-lease";
const [file, ...args] = process.argv.slice(retained ? 3 : 2);
if (retained && !fstatSync(4).isFIFO())
    throw new Error("Missing retained runtime generation lease");
const child = spawn(file, args, { stdio: retained ? ["inherit", "inherit", "inherit", "ignore", 4] : "inherit", windowsHide: true });
child.on("error", error => process.stderr.write(`Direct worker failed: ${error.message}\n`));
child.on("close", code => {
    if (!process.connected)
        return stopTree();
    process.send({ exitCode: code }, stopTree);
});
