// Generated fixed launch domain from packages/pi-better-subagents/spawn.ts. Do not edit directly.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
let posixPi;
export function windowsPiLauncher(getPackageDir) {
    const root = realpathSync(getPackageDir());
    const manifest = join(root, "package.json");
    const { bin } = JSON.parse(readFileSync(manifest, "utf8"));
    const entry = typeof bin === "string" ? bin : bin?.pi;
    if (typeof entry !== "string" || !entry.trim())
        throw new Error(`Missing Pi CLI bin in ${manifest}`);
    const launcher = realpathSync(resolve(root, entry));
    const local = relative(root, launcher);
    if (local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)
        || !/^(?:\.[cm]?js|\.exe)$/i.test(extname(launcher)) || !statSync(launcher).isFile()) {
        throw new Error(`Invalid Pi CLI bin ${entry} in ${manifest}: expected a JavaScript file or executable inside the package`);
    }
    return launcher;
}
export function childRuntimeCommand(directory, args, getPackageDir, retained = false) {
    let launcher;
    if (process.platform === "win32") {
        launcher = windowsPiLauncher(getPackageDir);
    }
    else {
        if (posixPi === undefined) {
            try {
                posixPi = execFileSync("which", ["pi"], { encoding: "utf8", timeout: 3000 }).trim();
            }
            catch {
                posixPi = "pi";
            }
        }
        launcher = posixPi;
    }
    return { file: process.execPath, fileArgs: [join(directory, "child-runtime.mjs"), ...(retained ? ["--runtime-generation-lease"] : []), launcher, ...args] };
}
export function spawnDetached(args) {
    mkdirSync(dirname(args.logPath), { recursive: true });
    const outFd = openSync(args.logPath, "w");
    let proc;
    try {
        const direct = args.foregroundOwned;
        const windowsShared = args.windowsShared;
        const lease = args.generationFd === undefined ? [] : [args.generationFd];
        proc = spawn(direct ? process.execPath : args.file, direct ? [fileURLToPath(new URL("./direct-worker.mjs", import.meta.url)), ...(lease.length ? ["--runtime-generation-lease"] : []), args.file, ...args.fileArgs] : args.fileArgs, {
            stdio: direct || windowsShared ? ["ignore", outFd, outFd, "ipc", ...lease] : ["ignore", outFd, outFd, ...(lease.length ? ["ignore", ...lease] : [])],
            cwd: args.cwd,
            detached: true,
            windowsHide: true,
            env: { ...process.env, ...(args.env ?? {}) },
        });
    }
    finally {
        try {
            closeSync(outFd);
        }
        catch (error) {
            if (proc?.pid)
                console.error("Cannot close Subagent log descriptor", error);
        }
    }
    const exit = new Promise((resolve) => {
        let workerExit = null;
        if (args.foregroundOwned)
            proc.once("message", message => {
                const code = message?.exitCode;
                if (typeof code === "number" && Number.isInteger(code))
                    workerExit = code;
            });
        proc.on(args.foregroundOwned || args.windowsShared ? "exit" : "close", (code) => resolve(args.foregroundOwned ? workerExit ?? 1 : code));
        proc.on("error", () => resolve(1));
    });
    if (!proc.pid) {
        try {
            unlinkSync(args.logPath);
        }
        catch { }
        throw new Error("Failed to spawn subagent process");
    }
    const pid = proc.pid;
    proc.unref();
    if (args.foregroundOwned) {
        proc.channel?.unref();
        return { pid, exit, stopOwnedChild: () => { if (proc.connected)
                proc.disconnect(); } };
    }
    if (args.windowsShared)
        proc.channel?.unref();
    return { pid, exit, ...(process.platform === "win32" ? { stopOwnedChild: () => { proc.kill("SIGKILL"); } } : {}) };
}
export function killProcessTree(pid, signal = "SIGTERM") {
    if (typeof pid !== "number" || pid <= 0)
        return;
    try {
        process.kill(-pid, signal);
    }
    catch {
        try {
            process.kill(pid, signal);
        }
        catch { }
    }
}
export function processExists(pid) {
    if (typeof pid !== "number" || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err.code === "EPERM";
    }
}
