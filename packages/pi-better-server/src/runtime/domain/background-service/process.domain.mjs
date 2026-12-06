// Generated fixed launch domain from packages/pi-better-background-tasks/src/process.ts. Do not edit directly.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
/** Known Git for Windows locations; `bash -lc` needs a real bash, not the WSL shim. */
const WINDOWS_BASH_CANDIDATES = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
];
/**
 * Resolve the shell used for `command` specs.
 *
 * POSIX keeps `/bin/bash`. Windows has no `/bin/bash`, and the `bash.exe` found
 * on PATH is usually the WSL launcher in System32 or the WindowsApps alias,
 * either of which would run the command inside WSL instead of Windows. Prefer
 * an explicit override, then Pi's shellPath, Git for Windows, and a non-WSL
 * `bash.exe` on PATH.
 *
 * Resolved lazily at spawn time, not module load: env-injection extensions
 * (e.g. pi-env) may apply settings.json `env` values after this module is
 * evaluated, and those overrides must still take effect.
 *
 * Exposed for tests and reuse.
 */
export function resolveDefaultShell(shellPath) {
    const fromEnv = process.env.PI_BETTER_BACKGROUND_TASKS_SHELL;
    if (fromEnv)
        return fromEnv;
    if (process.platform !== "win32")
        return "/bin/bash";
    const configured = shellPath ?? readWindowsShellSetting();
    const tried = [];
    if (configured?.trim()) {
        const candidate = /^~[\\/]/.test(configured) ? win32.join(homedir(), configured.slice(2)) : configured;
        tried.push(candidate);
        try {
            accessSync(candidate, constants.F_OK);
            return candidate;
        }
        catch { /* An unavailable setting leaves standard Windows discovery enabled. */ }
    }
    const gitCandidates = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
        .filter((directory) => Boolean(directory))
        .map(directory => win32.join(directory, "Git", "bin", "bash.exe"));
    for (const candidate of new Set([...gitCandidates, ...WINDOWS_BASH_CANDIDATES])) {
        tried.push(candidate);
        if (existsSync(candidate))
            return candidate;
    }
    for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(";")) {
        const trimmed = dir.trim();
        if (!trimmed || /(^|[\\/])(system32|windowsapps)([\\/]|$)/i.test(trimmed))
            continue;
        const candidate = win32.join(trimmed, "bash.exe");
        tried.push(candidate);
        if (existsSync(candidate))
            return candidate;
    }
    throw new Error("No Bash executable found for Windows Background tasks. Set Pi's shellPath in settings.json or "
        + "PI_BETTER_BACKGROUND_TASKS_SHELL to a working bash.exe. Searched:\n  " + [...new Set(tried)].join("\n  "));
}
function readWindowsShellSetting() {
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
    try {
        const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
        return typeof settings?.shellPath === "string" ? settings.shellPath : undefined;
    }
    catch {
        return undefined;
    }
}
/** Capture effective session settings before dispatching a Windows launch. */
export function resolveWindowsLaunchShell(pi) {
    if (process.platform !== "win32")
        return undefined;
    const override = process.env.PI_BETTER_BACKGROUND_TASKS_SHELL;
    if (override)
        return override;
    const settings = pi.getSettings?.();
    return resolveDefaultShell(typeof settings?.shellPath === "string" ? settings.shellPath : undefined);
}
/** How long a timed-out process group has to exit on SIGTERM before SIGKILL. */
const TERMINATION_GRACE_MS = 2_000;
export function validateCommandSpec(spec) {
    if (spec.shell === false) {
        if (!spec.argv || spec.argv.length === 0 || !spec.argv[0]) {
            throw new Error("argv with at least one element is required when shell:false");
        }
        return;
    }
    if (!spec.command || spec.command.trim().length === 0) {
        throw new Error("command is required unless shell:false with argv is provided");
    }
}
/** Convert a Windows path to the `/c/...` form MSYS bash resolves in redirections. Exposed for tests and reuse. */
export function toMsysPath(path) {
    const forward = path.replace(/\\/g, "/");
    const [, drive, rest] = /^([A-Za-z]):(\/.+)$/.exec(forward) ?? [];
    return drive && rest ? `/${drive.toLowerCase()}${rest}` : forward;
}
/** Single-quote a value for safe literal use in a bash script line. Exposed for tests and reuse. */
export function bashSingleQuote(value) {
    return `'${value.replace(/'/g, "'\\''")}'`;
}
/**
 * Env var carrying the operator's own command into a gated launch (#619).
 *
 * The gate script `eval`s this value instead of concatenating it, so a command
 * containing quotes, heredocs, or multiple lines is parsed exactly as bash would
 * parse it alone. The value is also kept out of the spawned argv.
 */
export const STEP_GATE_COMMAND_ENV = "PI_BG_STEP_GATE_COMMAND";
/** Longest failing-step text recorded in task metadata; the log keeps it whole. */
export const STEP_GATE_COMMAND_CHARS = 160;
/**
 * Bash script that runs an opt-in step gate around the operator's command (#619).
 *
 * The gate is a bash `errexit` contract, not shell parsing: `set -e` ends the
 * command at the first unhandled failing step with that step's exit code, so a
 * later command — in the same list, a function, a subshell, or a command
 * substitution — can no longer turn a red gate green. A failure the command
 * handles itself (`|| true`, `if`/`while`/`until` conditions, `!`, `&&`/`||`
 * lists) is not a gate failure, and a discarded process-substitution status is
 * not one either. `set -E` lets the ERR trap name a failure inside a shell
 * function (functions run in the main shell); the trap records only main-shell
 * failures (`BASH_SUBSHELL` 0), so a status bash itself discards is never claimed
 * as the verdict — an unhandled command substitution still fails its assignment
 * in the main shell. The EXIT trap writes the verdict to stderr, where the
 * harness reads it back, and forces a failing step's code when the command
 * disabled errexit and would have exited 0.
 *
 * Exposed for tests and reuse.
 */
export function stepGateScript(id) {
    return [
        "# Step gate (#619) from pi-better-background-tasks: bash errexit ends the command at its first unhandled failing step.",
        "set -E",
        "set -e",
        `__pi_step_gate_id=${bashSingleQuote(id)}`,
        "__pi_step_gate_first=0",
        "__pi_step_gate_command=",
        "__pi_step_gate_record() {",
        "  __pi_step_gate_status=$?",
        "  if [ \"${BASH_SUBSHELL:-0}\" -eq 0 ] && [ \"${__pi_step_gate_first:-0}\" -eq 0 ] && [ \"$__pi_step_gate_status\" -ne 0 ]; then",
        "    __pi_step_gate_first=$__pi_step_gate_status",
        "    __pi_step_gate_command=${BASH_COMMAND:-}",
        "  fi",
        "  return 0",
        "}",
        "__pi_step_gate_finish() {",
        "  __pi_step_gate_status=$?",
        "  if [ \"${__pi_step_gate_first:-0}\" -ne 0 ]; then",
        "    __pi_step_gate_text=${__pi_step_gate_command//$'\\n'/ }",
        "    printf '\\n--- step gate [%s]: first failing step exit=%s; shell exit=%s: %s ---\\n' \"$__pi_step_gate_id\" \"$__pi_step_gate_first\" \"$__pi_step_gate_status\" \"$__pi_step_gate_text\" >&2",
        "    if [ \"$__pi_step_gate_status\" -eq 0 ]; then exit \"$__pi_step_gate_first\"; fi",
        "  fi",
        "  exit \"$__pi_step_gate_status\"",
        "}",
        "trap '__pi_step_gate_record' ERR",
        "trap '__pi_step_gate_finish' EXIT",
        `if [ -z "\${${STEP_GATE_COMMAND_ENV}:-}" ]; then`,
        "  printf '\\n--- step gate [%s]: the gated command was not provided; nothing ran ---\\n' \"$__pi_step_gate_id\" >&2",
        "  exit 125",
        "fi",
        `eval "\${${STEP_GATE_COMMAND_ENV}}"`,
    ].join("\n");
}
/**
 * Read the gate's verdict marker from a task log (#619). Bash writes it as the last
 * line of stderr, so log retention cannot turn a red gate green; a missing marker
 * only costs the failing command's name, never the verdict carried by the exit code.
 *
 * Exposed for tests and reuse.
 */
export function parseStepGateFailure(logText, id) {
    const marker = `--- step gate [${id}]: first failing step exit=`;
    let found;
    for (const rawLine of logText.split("\n")) {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line.startsWith(marker) || !line.endsWith(" ---"))
            continue;
        const match = /^--- step gate \[[^\]]+\]: first failing step exit=(-?\d+); shell exit=(-?\d+): (.*) ---$/.exec(line);
        if (!match || match[3] === undefined)
            continue;
        const stepExitCode = Number(match[1]);
        const shellExitCode = Number(match[2]);
        if (!Number.isInteger(stepExitCode) || stepExitCode === 0)
            continue;
        // The marker is the newest evidence, and the shell writes only the first failing step.
        found = {
            stepExitCode,
            shellExitCode: Number.isInteger(shellExitCode) ? shellExitCode : null,
            command: boundedStepCommand(match[3]),
        };
    }
    return found;
}
function boundedStepCommand(value) {
    const oneLine = value.replace(/\s+/g, " ").trim();
    return oneLine.length > STEP_GATE_COMMAND_CHARS ? `${oneLine.slice(0, STEP_GATE_COMMAND_CHARS - 1)}…` : oneLine;
}
/**
 * On Windows, numeric fds above 2 are unusable as child stdio: Node spawns the
 * process, but its output handles end up broken, every write fails, and shell
 * tasks exit 1 having produced nothing. (POSIX inherits the fd normally.)
 *
 * Instead of handing the child a log fd, the shell opens and redirects into the
 * log itself. Output stays durable — written by the detached task directly, so
 * logging continues after pi exits — and the child runs with no inherited
 * stdio. Raw argv specs get a bash trampoline (`exec`) that performs the same
 * redirect before replacing itself with the target program.
 *
 * Exposed for tests and reuse.
 */
export function withWindowsLogRedirect(spec, logPath) {
    const redirectLine = `exec >> ${bashSingleQuote(toMsysPath(logPath))} 2>&1`;
    if (spec.shell === false) {
        const argvText = spec.argv.map((arg) => bashSingleQuote(String(arg))).join(" ");
        return {
            ...spec,
            shell: true,
            // The trampoline only redirects and execs an absolute program; sourcing
            // the login profile (/etc/profile and friends) adds seconds of cold-start
            // cost on a Windows runner and nothing the exec needs.
            loginShell: false,
            // The MSYS2 runtime rewrites POSIX-looking argv (e.g. `/c`, `/opt/x.sh`)
            // when exec'ing native Windows binaries. Node spawn passed argv verbatim,
            // so conversion is disabled to keep raw-argv semantics unchanged. The
            // redirect target is unaffected: bash resolves it itself, already in
            // `/c/...` form.
            command: `${redirectLine}\nexport MSYS2_ARG_CONV_EXCL='*'\nexec ${argvText}`,
        };
    }
    return { ...spec, command: `${redirectLine}\n${spec.command}` };
}
export function spawnCommand(spec, logPath, detached, owned = false) {
    validateCommandSpec(spec);
    mkdirSync(dirname(logPath), { recursive: true });
    const windows = process.platform === "win32";
    const launchSpec = windows && !owned ? withWindowsLogRedirect(spec, logPath) : spec;
    let fd;
    let stdio;
    if (windows) {
        stdio = owned ? ["ignore", "pipe", "pipe"] : ["ignore", "ignore", "ignore"];
    }
    else {
        fd = openSync(logPath, "a");
        stdio = ["ignore", fd, fd];
    }
    let child;
    try {
        child = spawnArgs(launchSpec, detached, stdio, owned);
    }
    catch (error) {
        if (fd !== undefined)
            closeSync(fd);
        throw error;
    }
    if (windows && owned) {
        const append = (chunk) => { try {
            appendFileSync(logPath, chunk);
        }
        catch { /* log unavailable */ } };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
    }
    const marker = `\n--- spawn ${new Date().toISOString()} pid=${child.pid ?? "unknown"} ---\n`;
    try {
        if (fd !== undefined) {
            writeSync(fd, marker);
        }
        else {
            // The detached child is already running; a throw here would orphan it
            // with no task metadata, so the marker write is best effort.
            appendFileSync(logPath, marker);
        }
    }
    catch {
        // Log unavailable; the runtime close handler still records the failure.
    }
    finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch { /* best effort */ }
        }
    }
    // Spawn failures (ENOENT, bad cwd, permission denied) surface as an 'error'
    // event. With no listener Node turns it into an uncaughtException that takes
    // down the whole host process; log it here and let the runtime's 'close'
    // handler finalize the task as failed.
    child.on("error", (error) => {
        try {
            const code = error.code ?? "unknown";
            appendFileSync(logPath, `\n--- spawn error ${new Date().toISOString()} code=${code} message=${error.message} ---\n`);
        }
        catch {
            // Log unavailable; the runtime close handler still records the failure.
        }
    });
    child.on("close", (code, signal) => {
        try {
            appendFileSync(logPath, `\n--- exit ${new Date().toISOString()} code=${code ?? "null"} signal=${signal ?? "null"} ---\n`);
        }
        catch {
            // Log unavailable (swept tmp dir, ACL change): a throw here would crash
            // the host; the runtime already finalized the task from meta.
        }
    });
    return { child, pgid: detached && child.pid ? child.pid : undefined };
}
/**
 * Run one command to completion and collect its output.
 *
 * A timeout has to reach the whole process tree, not just the process spawned
 * here. Two things make that necessary rather than tidy:
 *
 * - The command may not be what runs. Under the Linux write sandbox the spawned
 *   process is `bwrap`, which forks the real command instead of exec'ing it, so
 *   a signal to the spawned pid never reaches the command at all. (macOS
 *   `sandbox-exec` execs its target, which is why the same signal works there.)
 * - `close` fires when the output pipes close, not when the child exits. A
 *   surviving grandchild keeps holding them, so signalling only the direct child
 *   leaves this promise pending indefinitely and the caller's deadline unenforced.
 *
 * So the child leads its own process group, and a timeout signals that group.
 */
export function runCommandOnce(spec, maxBufferBytes, timeoutMs) {
    return collectCommand(spec, maxBufferBytes, timeoutMs);
}
export function runOwnedCommandOnce(spec, timeoutMs, signal) {
    return collectCommand(spec, undefined, timeoutMs, signal);
}
function collectCommand(spec, maxBufferBytes = 1024 * 1024, timeoutMs, ownership) {
    validateCommandSpec(spec);
    const startedAt = Date.now();
    ownership?.throwIfAborted();
    const child = spawnArgs(spec, true, ["ignore", "pipe", "pipe"], Boolean(ownership));
    const cap = Math.max(1, Math.floor(maxBufferBytes));
    const stdoutCapture = createCaptureBuffer();
    const stderrCapture = createCaptureBuffer();
    let timedOut = false;
    child.stdout?.on("data", (chunk) => {
        captureChunk(stdoutCapture, chunk, cap);
    });
    child.stderr?.on("data", (chunk) => {
        captureChunk(stderrCapture, chunk, cap);
    });
    return new Promise((resolve, reject) => {
        // The group outlives the leader as long as any member is alive, so the
        // kernel keeps the id reserved and this stays addressable after the spawned
        // process itself has been reaped.
        let drain;
        let drainExpired = false;
        if (ownership && process.platform !== "win32")
            child.once("exit", () => {
                // Keep reading buffered output. A descendant can hold the pipes open
                // after the leader exits, so bound the drain without another signal.
                drain = setTimeout(() => {
                    drainExpired = true;
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                }, 250);
            });
        const signalGroup = (signal) => {
            if (child.pid === undefined)
                return;
            if (ownership) {
                stopOwnedCommand(child);
                return;
            }
            try {
                stopProcessGroup(child.pid, undefined, signal);
            }
            catch (error) {
                if (process.platform === "win32")
                    throw error;
                // Nothing left in the group: the tree is already gone.
            }
        };
        let escalation;
        const timeout = timeoutMs === undefined ? undefined : setTimeout(() => {
            timedOut = true;
            try {
                signalGroup("SIGTERM");
            }
            catch (error) {
                settle();
                reject(error);
                return;
            }
            // SIGTERM is a request. Whatever still holds the output pipes after the
            // grace period is exactly what would keep this promise pending, so the
            // group is killed outright rather than waited on.
            if (!ownership)
                escalation = setTimeout(() => {
                    try {
                        signalGroup("SIGKILL");
                    }
                    catch (error) {
                        settle();
                        reject(error);
                    }
                }, TERMINATION_GRACE_MS);
            escalation?.unref();
        }, Math.max(1, timeoutMs));
        timeout?.unref();
        const settle = () => {
            if (timeout)
                clearTimeout(timeout);
            if (escalation)
                clearTimeout(escalation);
            if (drain)
                clearTimeout(drain);
            ownership?.removeEventListener("abort", abort);
        };
        const abort = () => {
            try {
                stopOwnedCommand(child);
            }
            catch (error) {
                settle();
                reject(error);
            }
        };
        ownership?.addEventListener("abort", abort, { once: true });
        child.on("error", (error) => {
            settle();
            reject(error);
        });
        child.on("close", (exitCode, signal) => {
            settle();
            const cleanup = ownership && (timedOut || ownership.aborted || process.platform !== "win32")
                ? inspectOwnedCommandCleanup(child) : undefined;
            const stdout = finishCapture(stdoutCapture);
            const stderr = finishCapture(stderrCapture);
            const captureTruncated = stdout.discardedBytes > 0 || stderr.discardedBytes > 0;
            resolve({
                exitCode,
                signal,
                stdout: stdout.text,
                stderr: stderr.text,
                startedAt,
                endedAt: Date.now(),
                ...(timedOut ? { timedOut: true } : {}),
                ...(cleanup && (timedOut || drainExpired || ownership?.aborted || cleanup === "posix-group-unverified") ? { ownedProcessCleanup: cleanup } : {}),
                ...(stdout.discardedBytes > 0 ? { stdoutDiscardedBytes: stdout.discardedBytes } : {}),
                ...(stderr.discardedBytes > 0 ? { stderrDiscardedBytes: stderr.discardedBytes } : {}),
                ...(captureTruncated ? { captureTruncated: true } : {}),
            });
        });
    });
}
/** POSIX signals only while the owned group leader is still held by this child handle. */
export function stopOwnedCommand(child) {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
        return;
    if (process.platform === "win32") {
        if (!child.kill("SIGKILL")) {
            throw new Error("Could not terminate the owned Windows Job Object launcher");
        }
        return;
    }
    try {
        process.kill(-child.pid, "SIGKILL");
    }
    catch (error) {
        if (error.code !== "ESRCH")
            throw error;
    }
}
/** After close, only a signal-zero probe is safe. Group absence cannot establish whole-tree cleanup. */
export function inspectOwnedCommandCleanup(child) {
    if (child.pid === undefined)
        return undefined;
    if (process.platform === "win32")
        return "windows-job-closed";
    try {
        process.kill(-child.pid, 0);
    }
    catch (error) {
        if (error.code === "ESRCH")
            return "posix-group-gone";
    }
    return "posix-group-unverified";
}
function createCaptureBuffer() {
    return { chunks: [], storedBytes: 0, discardedBytes: 0, truncated: false };
}
function asBuffer(chunk) {
    return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}
/** Largest UTF-8 prefix of `buffer` that fits in `maxBytes`. */
export function utf8PrefixLength(buffer, maxBytes) {
    if (maxBytes <= 0)
        return 0;
    if (buffer.length <= maxBytes)
        return buffer.length;
    let end = maxBytes;
    while (end > 0 && (buffer[end] & 0xc0) === 0x80)
        end -= 1;
    if (end === 0 && (buffer[0] & 0xc0) === 0x80)
        return 0;
    const lead = buffer[end];
    const need = lead <= 0x7f ? 1
        : (lead & 0xe0) === 0xc0 ? 2
            : (lead & 0xf0) === 0xe0 ? 3
                : (lead & 0xf8) === 0xf0 ? 4
                    : 1;
    return end + need <= maxBytes ? end + need : end;
}
function captureChunk(target, chunk, maxBytes) {
    const buffer = asBuffer(chunk);
    if (target.truncated) {
        target.discardedBytes += buffer.length;
        return;
    }
    const room = maxBytes - target.storedBytes;
    if (buffer.length <= room) {
        target.chunks.push(buffer);
        target.storedBytes += buffer.length;
        return;
    }
    const take = utf8PrefixLength(buffer, room);
    if (take > 0) {
        target.chunks.push(buffer.subarray(0, take));
        target.storedBytes += take;
    }
    target.discardedBytes += buffer.length - take;
    target.truncated = true;
}
/**
 * Length of `buffer` without a trailing UTF-8 sequence that the cap cut short.
 * Chunk boundaries can split a code point; once capture overflows, the bytes
 * that would have completed it were discarded, so the dangling lead bytes are
 * discarded too instead of decoding to U+FFFD.
 */
export function completeUtf8Length(buffer) {
    let start = buffer.length - 1;
    while (start >= 0 && buffer.length - start < 4 && (buffer[start] & 0xc0) === 0x80)
        start -= 1;
    if (start < 0)
        return buffer.length;
    const lead = buffer[start];
    const need = lead <= 0x7f ? 1
        : (lead & 0xe0) === 0xc0 ? 2
            : (lead & 0xf0) === 0xe0 ? 3
                : (lead & 0xf8) === 0xf0 ? 4
                    : 1;
    return start + need > buffer.length ? start : buffer.length;
}
function finishCapture(target) {
    const stored = Buffer.concat(target.chunks, target.storedBytes);
    const keep = target.truncated ? completeUtf8Length(stored) : stored.length;
    return {
        text: stored.subarray(0, keep).toString("utf8"),
        discardedBytes: target.discardedBytes + (stored.length - keep),
    };
}
/**
 * Stop a task's process tree.
 *
 * POSIX signals the process group (`-target`), falling back to the direct pid
 * when the group is already gone. Windows has no process groups in libuv, and
 * `process.kill(pid)` would only terminate the spawned `bash.exe` while real
 * work survives in grandchildren — so the tree is terminated with
 * `taskkill /T /F` instead. Windows has no graceful signal delivery, so the
 * requested signal is informational there.
 */
export function stopProcessGroup(pid, pgid, signal = "SIGTERM") {
    if (process.platform === "win32") {
        const result = spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
            encoding: "utf8",
            windowsHide: true,
        });
        if (result.error) {
            const code = result.error.code;
            throw new Error(`taskkill could not start for PID ${pid}${code ? ` (${code})` : ""}: ${result.error.message}`, {
                cause: result.error,
            });
        }
        if (result.status === 0)
            return;
        // A child can exit between the caller's liveness check and taskkill. That
        // race is success; any still-live PID means the tree was not terminated.
        if (!processExists(pid))
            return;
        const detail = String(result.stderr ?? result.stdout ?? "").replace(/\s+/g, " ").trim();
        throw new Error(`taskkill failed with exit ${result.status ?? "unknown"} for PID ${pid}${detail ? `: ${detail}` : ""}`);
    }
    const target = pgid ?? pid;
    try {
        process.kill(-target, signal);
        return;
    }
    catch {
        process.kill(pid, signal);
    }
}
export function processExists(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * The executable and argument vector a spec runs as.
 *
 * Shell specs become an explicit `bash -lc` invocation rather than a shell
 * string, so every caller — spawning directly, or wrapping the same launch in an
 * OS sandbox — starts from one definition of what actually executes.
 */
export function commandExecution(spec) {
    if (spec.shell === false) {
        const [command, ...args] = spec.argv;
        return { execPath: command, execArgs: args };
    }
    const resolved = process.platform === "win32" ? spec.resolvedWindowsShell : undefined;
    return { execPath: resolved ?? resolveDefaultShell(), execArgs: [spec.loginShell === false ? "-c" : "-lc", spec.command] };
}
function spawnArgs(spec, detached, stdio, owned = false) {
    const env = { ...process.env, ...spec.env };
    const { execPath, execArgs } = commandExecution(spec);
    if (owned && process.platform === "win32") {
        // Keep the helper's own startup environment separate from the command's
        // environment (including preloads). The IPC channel also detects host exit.
        const helperEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "NODE_OPTIONS"));
        const child = spawn(process.execPath, [fileURLToPath(new URL("./direct-windows-job.mjs", import.meta.url))], {
            cwd: spec.cwd, env: helperEnv, windowsHide: true,
            stdio: [...stdio, "ipc"],
        });
        child.send({ execPath, execArgs, env }, (error) => { if (error)
            child.kill(); });
        return child;
    }
    return spawn(execPath, execArgs, {
        cwd: spec.cwd,
        env,
        detached,
        stdio,
        // A detached Windows child gets its own console window unless hidden; these
        // tasks write to log files and must not flash terminals.
        windowsHide: process.platform === "win32",
    });
}
