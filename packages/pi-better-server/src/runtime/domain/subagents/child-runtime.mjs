// Generated fixed launch domain from packages/pi-better-subagents/child-runtime.mjs. Do not edit directly.
/** Validate preflight before CLI discovery can downgrade import errors, then
 * execute the selected launcher with its own interpreter and SDK.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, fstatSync, statSync } from 'node:fs';
import { delimiter, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import './child-preflight.mjs';
try {
    if (process.platform === "win32")
        (await import("./shared-windows-native.mjs")).ownWindowsWorkerTree();
    const retained = process.argv[2] === '--runtime-generation-lease';
    const [binary, ...args] = process.argv.slice(retained ? 3 : 2);
    if (retained && !fstatSync(4).isFIFO())
        throw new Error('Missing retained runtime generation lease');
    const launcherArgs = ['--extension', fileURLToPath(new URL('./child-preflight.mjs', import.meta.url)), ...args];
    // Node execve closes descriptors above stderr. The existing supervised
    // spawn path keeps the lease in the Pi CLI even if this wrapper dies.
    if (!retained && process.platform !== 'win32' && typeof process.execve === 'function') {
        // execve does not search PATH. Resolve only executable files; let spawn
        // report lookup errors below rather than invoking Node's fatal execve error.
        const candidates = binary.includes('/') ? [binary]
            : (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).map(dir => resolve(dir, binary));
        const executable = candidates.find(candidate => {
            try {
                accessSync(candidate, constants.X_OK);
                return statSync(candidate).isFile();
            }
            catch {
                return false;
            }
        });
        if (executable) {
            // Replace the bootstrap so the recorded launch PID is the launcher's PID.
            // The executable retains its own shebang/interpreter and exact arguments.
            process.execve(resolve(executable), [binary, ...launcherArgs], process.env);
        }
    }
    // Older Node/platforms retain supervision and signal forwarding. Stay in the
    // bootstrap's process group so group termination reaches all descendants.
    // Windows cannot execute npm's shell shims or a JS bin directly.
    const nodeCli = process.platform === 'win32' && /^\.[cm]?js$/i.test(extname(binary));
    const child = spawn(nodeCli ? process.execPath : binary, nodeCli ? [binary, ...launcherArgs] : launcherArgs, {
        stdio: retained ? ['inherit', 'inherit', 'inherit', 'ignore', 4] : 'inherit', env: process.env, detached: false, windowsHide: true,
    });
    const forwards = new Map(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'].map(signal => {
        const forward = () => child.kill(signal);
        process.on(signal, forward);
        return [signal, forward];
    }));
    const cleanup = () => {
        for (const [signal, forward] of forwards)
            process.off(signal, forward);
        process.off('exit', stopChild);
    };
    const stopChild = () => { if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL'); };
    process.on('exit', stopChild);
    child.on('error', error => {
        cleanup();
        process.stderr.write(`Subagent bootstrap failed: ${error.message}\n`);
        process.exitCode = 1;
    });
    child.on('exit', (code, signal) => {
        cleanup();
        if (signal)
            process.kill(process.pid, signal);
        else
            process.exitCode = code ?? 1;
    });
}
catch (error) {
    process.stderr.write(`Subagent bootstrap failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
}
