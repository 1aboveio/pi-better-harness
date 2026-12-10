// Generated fixed launch domain from packages/pi-better-subagents/sandbox.ts. Do not edit directly.
import { buildSandboxCommand as buildSharedSandboxCommand, compileWritePolicy, maybeBuildSandboxCommand as maybeBuildSharedSandboxCommand, sandboxSupported as sharedSandboxSupported, } from "./shared-sandbox-core.domain.mjs";
function sharedArgs(args) {
    return {
        profilePath: args.profilePath,
        policy: { writableRoot: args.writableDir, home: args.home,
            ...(args.permissions ? { permissions: args.permissions } : {}),
            ...(args.denyWrite ? { denyWrite: args.denyWrite } : {}),
            ...(args.runtimeDir ? { runtimeWrite: [args.runtimeDir] } : {}),
        },
        execPath: args.runtimeDir ? "/usr/bin/env" : args.piBin,
        execArgs: args.runtimeDir
            ? [`TMPDIR=${args.runtimeDir}`, `TMP=${args.runtimeDir}`, `TEMP=${args.runtimeDir}`, args.piBin, ...args.piArgs]
            : args.piArgs,
    };
}
function assertPermissionCore(args) {
    if (args.permissions && !("permissions" in compileWritePolicy(sharedArgs(args).policy))) {
        throw new Error("Permission-aware sandbox core is unavailable; update the sandbox packages before launching a subagent.");
    }
}
export function sandboxSupported() {
    return sharedSandboxSupported();
}
export function maybeBuildSandboxCommand(args, request) {
    assertPermissionCore(args);
    return maybeBuildSharedSandboxCommand(sharedArgs(args), {
        ...request,
        remedy: request.remedy ?? (args.permissions
            ? "Change the Subagents permissions in /harness-settings sandbox."
            : "Pass sandbox:false to run this subagent unconfined."),
    });
}
export function buildSandboxCommand(args) {
    assertPermissionCore(args);
    return buildSharedSandboxCommand(sharedArgs(args));
}
