/**
 * Detached child-process spawn with file-backed output.
 *
 * Self-contained (adapted from the pi-patty-bg-tasks process model): the kernel
 * writes the child's stdout+stderr straight to a log file with zero JS in the
 * data path, and the child is `detached` + `unref`'d so it is fully isolated
 * from the foreground pi turn. Progress is read back later by tailing the file.
 */

import { execFileSync, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

let posixPi: string | undefined;

export function windowsPiLauncher(getPackageDir: () => string) {
    const root = realpathSync(getPackageDir());
    const manifest = join(root, "package.json");
    const { bin } = JSON.parse(readFileSync(manifest, "utf8"));
    const entry = typeof bin === "string" ? bin : bin?.pi;
    if (typeof entry !== "string" || !entry.trim()) throw new Error(`Missing Pi CLI bin in ${manifest}`);
    const launcher = realpathSync(resolve(root, entry));
    const local = relative(root, launcher);
    if (local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)
        || !/^(?:\.[cm]?js|\.exe)$/i.test(extname(launcher)) || !statSync(launcher).isFile()) {
        throw new Error(`Invalid Pi CLI bin ${entry} in ${manifest}: expected a JavaScript file or executable inside the package`);
    }
    return launcher;
}

/** The active SDK owns its Windows npm bin. POSIX launchers keep their own interpreter. */
export function childRuntimeCommand(directory: string, args: string[], getPackageDir: () => string, retained = false) {
    let launcher: string;
    if (process.platform === "win32") {
        launcher = windowsPiLauncher(getPackageDir);
    } else {
        if (posixPi === undefined) {
            try { posixPi = execFileSync("which", ["pi"], { encoding: "utf8", timeout: 3000 }).trim(); }
            catch { posixPi = "pi"; }
        }
        launcher = posixPi;
    }
    return { file: process.execPath, fileArgs: [join(directory, "child-runtime.mjs"), ...(retained ? ["--runtime-generation-lease"] : []), launcher, ...args] };
}

export interface SpawnResult {
    pid: number;
    stopOwnedChild?: () => void;
    /** Resolves with the child's exit code (null on signal exit). Never rejects. */
    exit: Promise<number | null>;
}

/** Spawn `file fileArgs`, streaming stdout+stderr to `logPath`. Detached. */
export function spawnDetached(args: {
    file: string;
    fileArgs: string[];
    cwd: string;
    logPath: string;
    /** Extra environment for the child, layered over this process's environment. */
    env?: Record<string, string>;
    foregroundOwned?: boolean;
    windowsShared?: boolean;
    generationFd?: number;
}): SpawnResult {
    mkdirSync(dirname(args.logPath), { recursive: true });
    const outFd = openSync(args.logPath, "w");

    let proc;
    try {
        const direct = args.foregroundOwned;
        const windowsShared = args.windowsShared;
        const lease = args.generationFd === undefined ? [] : [args.generationFd];
        proc = spawn(direct ? process.execPath : args.file,
            direct ? [fileURLToPath(new URL("./direct-worker.mjs", import.meta.url)), ...(lease.length ? ["--runtime-generation-lease"] : []), args.file, ...args.fileArgs] : args.fileArgs, {
            stdio: direct || windowsShared ? ["ignore", outFd, outFd, "ipc", ...lease] : ["ignore", outFd, outFd, ...(lease.length ? ["ignore", ...lease] as const : [])],
            cwd: args.cwd,
            detached: true,
            windowsHide: true,
            env: { ...process.env, ...(args.env ?? {}) },
        });
    } finally {
        // Once spawn returns a PID, transfer the child handle to the caller
        // even if closing our copy of its inherited log descriptor fails.
        try { closeSync(outFd); }
        catch (error) { if (proc?.pid) console.error("Cannot close Subagent log descriptor", error); }
    }

    // Build the exit promise and attach the 'error' listener BEFORE any throw,
    // so an async spawn failure (ENOENT / EMFILE / EAGAIN) can never surface as
    // an uncaught exception that takes the foreground pi down.
    const exit = new Promise<number | null>((resolve) => {
        let workerExit: number | null = null;
        if (args.foregroundOwned) proc.once("message", message => {
            const code = (message as { exitCode?: unknown })?.exitCode;
            if (typeof code === "number" && Number.isInteger(code)) workerExit = code;
        });
        proc.on(args.foregroundOwned || args.windowsShared ? "exit" : "close", (code) => resolve(args.foregroundOwned ? workerExit ?? 1 : code));
        proc.on("error", () => resolve(1));
    });

    if (!proc.pid) {
        try { unlinkSync(args.logPath); } catch { /* best-effort */ }
        throw new Error("Failed to spawn subagent process");
    }
    const pid = proc.pid;
    proc.unref();
    if (args.foregroundOwned) {
        proc.channel?.unref();
        return { pid, exit, stopOwnedChild: () => { if (proc.connected) proc.disconnect(); } };
    }
    if (args.windowsShared) proc.channel?.unref();
    return { pid, exit, ...(process.platform === "win32" ? { stopOwnedChild: () => { proc.kill("SIGKILL"); } } : {}) };
}

/** Kill an entire process group via negative-PID signal; fall back to the PID. */
export function killProcessTree(pid: number | undefined, signal: NodeJS.Signals = "SIGTERM"): void {
    if (typeof pid !== "number" || pid <= 0) return;
    try {
        process.kill(-pid, signal);
    } catch {
        try { process.kill(pid, signal); } catch { /* already dead */ }
    }
}

/** Cheap liveness probe via signal 0. */
export function processExists(pid: number | undefined): boolean {
    if (typeof pid !== "number" || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
    }
}
