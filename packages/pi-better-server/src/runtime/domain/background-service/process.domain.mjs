// Generated fixed launch domain from packages/pi-better-background-tasks/src/process.ts. Do not edit directly.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, appendFileSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
const WINDOWS_BASH_CANDIDATES = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
];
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
        catch { }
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
export function resolveWindowsLaunchShell(pi) {
    if (process.platform !== "win32")
        return undefined;
    const override = process.env.PI_BETTER_BACKGROUND_TASKS_SHELL;
    if (override)
        return override;
    const settings = pi.getSettings?.();
    return resolveDefaultShell(typeof settings?.shellPath === "string" ? settings.shellPath : undefined);
}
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
export function toMsysPath(path) {
    const forward = path.replace(/\\/g, "/");
    const [, drive, rest] = /^([A-Za-z]):(\/.+)$/.exec(forward) ?? [];
    return drive && rest ? `/${drive.toLowerCase()}${rest}` : forward;
}
export function bashSingleQuote(value) {
    return `'${value.replace(/'/g, "'\\''")}'`;
}
export const STEP_GATE_COMMAND_ENV = "PI_BG_STEP_GATE_COMMAND";
export const STEP_GATE_COMMAND_CHARS = 160;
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
export function withWindowsLogRedirect(spec, logPath) {
    const redirectLine = `exec >> ${bashSingleQuote(toMsysPath(logPath))} 2>&1`;
    if (spec.shell === false) {
        const argvText = spec.argv.map((arg) => bashSingleQuote(String(arg))).join(" ");
        return {
            ...spec,
            shell: true,
            loginShell: false,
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
        catch { } };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
    }
    const marker = `\n--- spawn ${new Date().toISOString()} pid=${child.pid ?? "unknown"} ---\n`;
    try {
        if (fd !== undefined) {
            writeSync(fd, marker);
        }
        else {
            appendFileSync(logPath, marker);
        }
    }
    catch {
    }
    finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch { }
        }
    }
    child.on("error", (error) => {
        try {
            const code = error.code ?? "unknown";
            appendFileSync(logPath, `\n--- spawn error ${new Date().toISOString()} code=${code} message=${error.message} ---\n`);
        }
        catch {
        }
    });
    child.on("close", (code, signal) => {
        try {
            appendFileSync(logPath, `\n--- exit ${new Date().toISOString()} code=${code ?? "null"} signal=${signal ?? "null"} ---\n`);
        }
        catch {
        }
    });
    return { child, pgid: detached && child.pid ? child.pid : undefined };
}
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
        let drain;
        let drainExpired = false;
        if (ownership && process.platform !== "win32")
            child.once("exit", () => {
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
        windowsHide: process.platform === "win32",
    });
}
