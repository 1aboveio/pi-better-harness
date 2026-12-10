// Generated fixed launch domain from packages/pi-better-sandbox/shell.ts. Do not edit directly.
import { createLocalBashOperations, getShellConfig } from "@earendil-works/pi-coding-agent";
import { maybeBuildSandboxCommand, sandboxUnavailableMessage, } from "./shared-sandbox-core.domain.mjs";
import { FOREGROUND_SANDBOX_REMEDY } from "./state.domain.mjs";
export function quoteForPosixShell(value) {
    return `'${value.replaceAll("'", `'\\''`)}'`;
}
export function buildSandboxedShellCommand(command, plan, seams = {}) {
    const shellConfig = getShellConfig(seams.shellPath?.());
    if (shellConfig.commandTransport === "stdin") {
        throw new Error(`Foreground sandbox cannot wrap ${shellConfig.shell}: it accepts commands on stdin only, which no supported sandbox backend can wrap. ${sandboxUnavailableMessage(seams)} ${FOREGROUND_SANDBOX_REMEDY}`);
    }
    const sandboxCommand = maybeBuildSandboxCommand({
        profilePath: plan.profilePath,
        policy: plan.policy,
        execPath: shellConfig.shell,
        execArgs: [...shellConfig.args, command],
    }, { sandboxEnabled: true, explicitSandbox: true, remedy: FOREGROUND_SANDBOX_REMEDY }, seams);
    if (!sandboxCommand) {
        throw new Error(`${sandboxUnavailableMessage(seams)} ${FOREGROUND_SANDBOX_REMEDY}`);
    }
    const argv = [sandboxCommand.file, ...sandboxCommand.fileArgs].map(quoteForPosixShell);
    const notices = (sandboxCommand.notices ?? []).map((line) => `printf '%s\\n' ${quoteForPosixShell(line)} >&2; `).join("");
    return `${notices}exec ${argv.join(" ")}`;
}
export function createSandboxedBashOperations(controller, options = {}) {
    let cachedShellPath;
    let cachedLocal;
    const localOperations = () => {
        if (options.localOperations)
            return options.localOperations;
        const shellPath = options.shellPath?.();
        if (!cachedLocal || cachedShellPath !== shellPath) {
            cachedShellPath = shellPath;
            cachedLocal = createLocalBashOperations(shellPath === undefined ? {} : { shellPath });
        }
        return cachedLocal;
    };
    return {
        async exec(command, cwd, execOptions) {
            const local = localOperations();
            const plan = controller.requireLaunchPlan();
            if (!plan.confined)
                return local.exec(command, cwd, execOptions);
            return local.exec(buildSandboxedShellCommand(command, plan, options), cwd, execOptions);
        },
    };
}
