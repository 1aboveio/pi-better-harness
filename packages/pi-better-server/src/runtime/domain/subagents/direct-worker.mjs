// Generated fixed launch domain from packages/pi-better-subagents/direct-worker.mjs. Do not edit directly.
// Only the foreground holds the other end of this inherited channel. The CLI
// never inherits it and cannot impersonate the owner or report an exit code.
import { spawn } from "node:child_process";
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
const [file, ...args] = process.argv.slice(2);
const child = spawn(file, args, { stdio: "inherit", windowsHide: true });
child.on("error", error => process.stderr.write(`Direct worker failed: ${error.message}\n`));
child.on("close", code => {
    if (!process.connected)
        return stopTree();
    process.send({ exitCode: code }, stopTree);
});
