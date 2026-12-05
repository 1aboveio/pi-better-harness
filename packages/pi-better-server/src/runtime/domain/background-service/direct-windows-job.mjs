// Generated fixed launch domain from packages/pi-better-background-tasks/src/direct-windows-job.mjs. Do not edit directly.
import { spawn } from "node:child_process";
import { ownWindowsWorkerTree } from "./shared-windows-native.mjs";
process.once("disconnect", () => process.exit(1));
process.once("message", ({ execPath, execArgs, env }) => {
    try {
        ownWindowsWorkerTree();
        const child = spawn(execPath, execArgs, { env, stdio: "inherit", windowsHide: true });
        child.once("error", fail);
        child.once("exit", code => process.exit(code ?? 1));
    }
    catch (error) {
        fail(error);
    }
});
function fail(error) {
    process.stderr.write(`Direct launch failed: ${error.message}\n`, () => process.exit(1));
}
