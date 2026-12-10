// Generated fixed launch domain from packages/pi-better-subagents/launch-abort.ts. Do not edit directly.
import { discardFailedLaunch } from "./registry.domain.mjs";
import { killProcessTree } from "./spawn.domain.mjs";
export async function abortUncommittedLaunch(id, options) {
    if (options.child) {
        if (options.child.stopOwnedChild)
            options.child.stopOwnedChild();
        else
            killProcessTree(options.child.pid, "SIGKILL");
        await options.child.exit;
    }
    options.lease?.release();
    discardFailedLaunch(id, options.artifacts);
}
