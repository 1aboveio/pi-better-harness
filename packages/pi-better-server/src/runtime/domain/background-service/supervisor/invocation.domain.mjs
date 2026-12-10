// Generated fixed launch domain from packages/pi-better-background-tasks/src/supervisor/invocation.ts. Do not edit directly.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
export function supervisorRunnerEntry(runnerPath) {
    if (runnerPath !== undefined)
        return runnerPath;
    const entry = fileURLToPath(new URL("./generated/runner.mjs", import.meta.url));
    if (!existsSync(entry)) {
        throw new Error(`The emitted supervisor runner is missing at ${entry}. `
            + "Run `node src/supervisor/emit-runner.mjs` in packages/pi-better-background-tasks and ship src/supervisor/generated/.");
    }
    return entry;
}
export function supervisorRunnerInvocation(directory, taskId, options = {}) {
    const entry = supervisorRunnerEntry(options.runnerPath);
    return {
        execPath: options.nodePath ?? process.execPath,
        args: [entry, directory, taskId],
        entry,
    };
}
