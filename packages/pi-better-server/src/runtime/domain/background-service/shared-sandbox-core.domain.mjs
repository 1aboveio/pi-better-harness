// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-sandbox-core.ts. Do not edit directly.
import { spawn, spawnSync } from "node:child_process";
import { platform as osPlatform } from "node:os";
import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync, } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
export function canWrite(mode) {
    return mode === "write" || mode === "read-write";
}
export const SHELL_EXECUTABLE_NAMES = Object.freeze([
    "sh", "bash", "zsh", "dash", "ksh", "ksh93", "mksh", "pdksh", "ash", "csh", "tcsh", "fish",
    "yash", "posh", "rbash", "busybox", "pwsh", "powershell", "cmd",
]);
const APPLICATION_RUNNER = `
const fs = require("node:fs");
const path = require("node:path");
const spec = JSON.parse(process.argv[1]);
function resolveExecutable(executable) {
    if (executable.includes(path.sep)) return path.resolve(executable);
    const directories = (spec.env.PATH || spec.env.Path || "").split(path.delimiter);
    const resolved = directories.map(directory => path.resolve(directory || ".", executable)).find(candidate => {
            try { fs.accessSync(candidate, fs.constants.X_OK); return fs.statSync(candidate).isFile(); }
            catch { return false; }
        });
    if (!resolved) throw new Error("Executable not found: " + executable);
    return resolved;
}
function isShellInterpreter(interpreter) {
    const canonical = fs.realpathSync(interpreter);
    if (spec.shellNames.includes(path.basename(interpreter)) || spec.shellNames.includes(path.basename(canonical))) return true;
    const target = fs.statSync(canonical, { bigint: true });
    const directories = new Set(["/bin", "/usr/bin", ...(spec.env.PATH || spec.env.Path || "").split(path.delimiter)]);
    for (const directory of directories) for (const name of spec.shellNames) {
        try {
            const known = fs.statSync(path.resolve(directory || ".", name), { bigint: true });
            if (target.dev === known.dev && target.ino === known.ino) return true;
        } catch { /* A shell need not exist in every executable directory. */ }
    }
    return false;
}
function verifyExecutable(executable, depth = 0) {
    if (depth > 4) throw new Error("Too many shebang interpreters.");
    fs.accessSync(executable, fs.constants.X_OK);
    const fd = fs.openSync(executable, "r");
    const header = Buffer.alloc(4096);
    let size;
    try { size = fs.readSync(fd, header, 0, header.length, 0); }
    finally { fs.closeSync(fd); }
    const magic = size >= 4 ? header.readUInt32BE(0) : 0;
    const binary = [0x7f454c46, 0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe,
        0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca].includes(magic);
    const script = size >= 2 && header[0] === 35 && header[1] === 33;
    if (!binary && !script) throw new Error("Executable has no supported binary format or shebang; shell fallback is disabled.");
    if (!spec.shell && script) {
        const words = header.subarray(2, size).toString("utf8").split(/\\r?\\n/, 1)[0].trim().split(/\\s+/);
        let interpreter = resolveExecutable(words[0]);
        if (path.basename(fs.realpathSync(interpreter)) === "env") {
            if (words.length !== 2 || words[1].startsWith("-") || words[1].includes("=")) {
                throw new Error("Sandbox: Shell scripts are Off; an env shebang must name one direct interpreter without options.");
            }
            interpreter = resolveExecutable(words[1]);
        }
        if (isShellInterpreter(interpreter)) {
            throw new Error("Sandbox: Shell scripts are Off; the executable uses a shell shebang.");
        }
        verifyExecutable(interpreter, depth + 1);
    }
}
try {
    if (typeof process.execve !== "function") {
        throw new Error("Direct application execution requires Node.js with process.execve (22.15+ or 24+). Update Node.js; no shell fallback was run.");
    }
    const executable = resolveExecutable(spec.executable);
    verifyExecutable(executable);
    process.execve(executable, [executable, ...spec.args], spec.env);
} catch (error) {
    console.error(error.code === "ENOEXEC" ? "Executable format is unsupported; shell fallback is disabled." : error.message);
    process.exitCode = 126;
}
`;
function applicationRunnerExecutable() {
    const host = canonicalizePath(process.execPath);
    if (!process.versions.bun)
        return host;
    const configured = process.env.PI_BETTER_SANDBOX_NODE;
    const candidates = configured ? [configured] : ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node", "/bin/node"];
    const hostFile = statSync(host, { bigint: true, throwIfNoEntry: false });
    for (const candidate of candidates) {
        if (!isAbsolute(candidate))
            continue;
        try {
            const path = realpathSync.native(candidate);
            const file = statSync(path, { bigint: true });
            if (!file.isFile() || (hostFile && file.dev === hostFile.dev && file.ino === hostFile.ino))
                continue;
            accessSync(path, constants.X_OK);
            return path;
        }
        catch { }
    }
    throw new Error("Direct application execution under standalone Pi requires Node.js with process.execve (22.15+ or 24+). " +
        "Set PI_BETTER_SANDBOX_NODE to the absolute path of your Node.js executable.");
}
export function directApplicationTarget(executable, args, env, shell) {
    return { execPath: applicationRunnerExecutable(), execArgs: ["--eval", APPLICATION_RUNNER,
            JSON.stringify({ executable, args, env, shell, shellNames: SHELL_EXECUTABLE_NAMES })] };
}
const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const CREDENTIAL_LOCATIONS = [
    ".ssh", ".aws", ".config/gh", ".config/gcloud", ".azure", ".kube",
    ".docker/config.json", ".npmrc", ".netrc", ".git-credentials", ".pi/agent/auth.json",
];
const BROAD_CREDENTIAL_LOCATIONS = [
    "Library/Keychains", ".claude/.credentials.json", ".claude.json", ".gnupg",
    ".codex/auth.json", ".cargo/credentials.toml", ".cargo/credentials", ".pgpass", ".config/rclone",
];
export const STORED_CREDENTIAL_LOCATIONS = [...CREDENTIAL_LOCATIONS, ...BROAD_CREDENTIAL_LOCATIONS];
const CODE_LATER_LOCATIONS = [
    ".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile",
    ".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout",
    ".config/fish", ".config/git", ".gitconfig", ".config/systemd/user", ".config/autostart",
    ".pi", ".claude", ".agents", "Library/LaunchAgents",
    ".local/bin", "bin", ".git-templates", ".oh-my-zsh/custom", ".gradle/init.d",
    ".cargo/config.toml", ".cargo/config",
];
const DIRECTORY_LOCATIONS = new Set([
    ".ssh", ".aws", ".config/gh", ".config/gcloud", ".azure", ".kube", "Library/Keychains",
    ".config/fish", ".config/git", ".config/systemd/user", ".config/autostart",
    ".pi", ".claude", ".agents", "Library/LaunchAgents", ".gnupg", ".config/rclone",
    ".local/bin", "bin", ".git-templates", ".oh-my-zsh/custom", ".gradle/init.d",
]);
const BROAD_TEMP_ROOTS = {
    darwin: ["/private/tmp", "/private/var/folders", "/private/var/tmp"],
    linux: ["/tmp", "/var/tmp", "/dev/shm"],
};
const RUNTIME_ROOTS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/System/Library", "/System/Cryptexes", "/Library/Apple", "/Library/Developer", "/opt/homebrew"];
const TEMP_ROOTS = ["/private/var/folders", "/private/tmp", "/tmp", "/dev"];
const READ_RUNTIME_ROOTS = [...RUNTIME_ROOTS, "/dev"];
function systemGetconf(name) {
    const result = spawnSync("/usr/bin/getconf", [name], {
        encoding: "utf8", env: { PATH: "/usr/bin:/bin", LANG: "C" }, timeout: 3000, maxBuffer: 4096,
    });
    return result.status === 0 ? result.stdout.trim() : undefined;
}
function compatibilityPaths(policy, seams) {
    if (!policy.permissions || !policy.runtimeCompatibility || policy.permissions.outsideProject === "off")
        return [];
    const platform = currentPlatform(seams);
    if (platform === "linux")
        return [canonicalizePath("/tmp", seams)];
    if (platform !== "darwin")
        return [];
    const home = canonicalizePath(policy.home, seams);
    const project = canonicalizePath(policy.writableRoot, seams);
    const paths = [canonicalizePath("/tmp", seams)];
    for (const [key, leaf] of [["DARWIN_USER_TEMP_DIR", ""], ["DARWIN_USER_CACHE_DIR", "mds"]]) {
        const raw = (seams.getconf ?? systemGetconf)(key);
        if (!raw || !raw.startsWith("/") || raw.includes("\0") ||
            raw.split("/").some((part) => part === "." || part === "..")) {
            throw new Error(`Invalid ${key} runtime directory`);
        }
        const normalized = resolve(raw.replace(/^\/var\/folders\//, "/private/var/folders/"));
        const expected = /^\/private\/var\/folders\/[^/]+\/[^/]+\/[TC]$/.test(normalized) &&
            normalized.endsWith(key === "DARWIN_USER_TEMP_DIR" ? "/T" : "/C");
        const canonical = canonicalizePath(normalized, seams);
        if (!expected || canonical !== normalized ||
            (contains(home, canonical) || contains(canonical, home) || contains(project, canonical))) {
            throw new Error(`Unsafe ${key} runtime directory`);
        }
        paths.push(leaf ? join(canonical, leaf) : canonical);
    }
    const mds = paths[2];
    if (!mds || canonicalizePath(mds, seams) !== mds || contains(mds, project) || contains(project, mds)) {
        throw new Error("Unsafe MDS runtime directory");
    }
    return [...new Set(paths)];
}
export function credentialFilePaths(home, seams = {}, { includeBroadStores = false } = {}) {
    const locations = includeBroadStores ? STORED_CREDENTIAL_LOCATIONS : CREDENTIAL_LOCATIONS;
    const paths = locations.map((name) => join(home, name));
    const configuredAgentDir = process.env.PI_CODING_AGENT_DIR;
    if (configuredAgentDir)
        paths.push(join(configuredAgentDir.startsWith("~/")
            ? join(home, configuredAgentDir.slice(2)) : configuredAgentDir, "auth.json"));
    return [...new Set(paths.map((path) => canonicalizePath(path, seams)))].sort();
}
function currentPlatform(seams) {
    return (seams.platform ?? osPlatform)();
}
export function canonicalizePath(path, seams = {}) {
    const canonicalize = seams.canonicalize ?? realpathSync.native;
    const absolute = resolve(path);
    try {
        const resolved = canonicalize(absolute);
        const dataPrefix = "/System/Volumes/Data";
        if (!seams.canonicalize && currentPlatform(seams) === "darwin" && resolved.startsWith(`${dataPrefix}/`)) {
            const candidate = resolved.slice(dataPrefix.length);
            try {
                const source = statSync(resolved);
                const alias = statSync(candidate);
                if (source.dev === alias.dev && source.ino === alias.ino)
                    return realpathSync.native(candidate);
            }
            catch { }
        }
        return resolved;
    }
    catch {
    }
    const parent = dirname(absolute);
    if (parent === absolute)
        return absolute;
    return join(canonicalizePath(parent, seams), basename(absolute));
}
function resolveLinkedWorktreeGitHooks(canonical, seams) {
    if (basename(canonical) !== "hooks" || basename(dirname(canonical)) !== ".git")
        return undefined;
    const gitFile = dirname(canonical);
    let isFile = false;
    try {
        isFile = lstatSync(gitFile).isFile();
    }
    catch {
        return undefined;
    }
    if (!isFile)
        return undefined;
    let rawGitDir;
    try {
        const firstLine = readFileSync(gitFile, "utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
        const match = /^gitdir:[ \t]+(.+)$/.exec(firstLine);
        rawGitDir = match?.[1]?.trim();
    }
    catch {
        return undefined;
    }
    if (!rawGitDir)
        return undefined;
    const exists = seams.pathExists ?? existsSync;
    const gitDir = canonicalizePath(resolve(dirname(gitFile), rawGitDir), seams);
    const paths = [gitFile];
    const gitDirHooks = join(gitDir, "hooks");
    if (exists(gitDirHooks))
        paths.push(canonicalizePath(gitDirHooks, seams));
    let rawCommonDir;
    try {
        const commonDirFile = join(gitDir, "commondir");
        if (exists(commonDirFile))
            rawCommonDir = readFileSync(commonDirFile, "utf8").trim();
    }
    catch {
    }
    if (rawCommonDir) {
        const commonDir = canonicalizePath(resolve(gitDir, rawCommonDir), seams);
        const commonDirHooks = join(commonDir, "hooks");
        if (exists(commonDirHooks))
            paths.push(canonicalizePath(commonDirHooks, seams));
    }
    return paths;
}
function compile(policy, seams, strictRoot) {
    const writableRoot = strictRoot
        ? (seams.canonicalize ?? realpathSync.native)(policy.writableRoot)
        : canonicalizePath(policy.writableRoot, seams);
    const lexicalDeny = isBroadWritePermissions(policy.permissions);
    const denyWrite = [
        ...new Set((policy.denyWrite ?? []).flatMap((entry) => {
            const canonical = canonicalizePath(entry, seams);
            const linked = resolveLinkedWorktreeGitHooks(canonical, seams);
            if (linked) {
                if (!lexicalDeny)
                    return linked;
                const lexicalGitFile = dirname(resolve(entry));
                return [
                    lexicalGitFile,
                    ...symlinkHops(lexicalGitFile),
                    ...linked.flatMap((path) => [resolve(path), ...symlinkHops(path), path]),
                ];
            }
            return lexicalDeny
                ? [resolve(entry), ...symlinkHops(entry), canonical]
                : [canonical];
        })),
    ].sort();
    const broadMode = isBroadWritePermissions(policy.permissions);
    const compatibilityWrite = broadMode ? [] : compatibilityPaths(policy, seams);
    const runtimeWrite = [...new Set([
            ...(policy.runtimeWrite ?? []).map((path) => canonicalizePath(path, seams)),
            ...compatibilityWrite,
        ])];
    return {
        writableRoot, denyWrite, home: policy.home,
        ...(policy.permissions && {
            permissions: { ...policy.permissions },
            credentialPaths: broadMode ? broadCredentialPaths(policy.home, seams) : credentialFilePaths(policy.home, seams),
            compatibilityWrite,
            runtimeWrite,
        }),
        ...(broadMode && {
            broad: compileBroadWrite(policy, writableRoot, runtimeWrite, seams),
        }),
    };
}
export function isBroadWritePermissions(permissions) {
    return permissions?.outsideProject === "write";
}
function expandHome(path, home) {
    return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}
function lexicalAndCanonical(home, name, seams) {
    const lexical = join(canonicalizePath(home, seams), name);
    return [lexical, ...symlinkHops(lexical), canonicalizePath(lexical, seams)];
}
function symlinkHops(path) {
    const { hops, unresolved } = walkSymlinks(path);
    return [...hops, ...unresolved];
}
function walkSymlinks(path) {
    const hops = [];
    const seen = new Set();
    let followed = 0;
    const absolute = resolve(path);
    let current = parse(absolute).root;
    let pending = absolute.slice(current.length).split(sep);
    while (pending.length) {
        const component = pending.shift();
        if (!component || component === ".")
            continue;
        if (component === "..") {
            current = dirname(current);
            continue;
        }
        const entry = join(current, component);
        let link;
        try {
            link = lstatSync(entry).isSymbolicLink();
        }
        catch {
            return { hops, unresolved: followed ? [...new Set([entry, resolve(entry, ...pending)])] : [] };
        }
        if (!link) {
            current = entry;
            continue;
        }
        if (++followed > 40 || seen.has(entry))
            break;
        seen.add(entry);
        try {
            accessSync(current, constants.W_OK);
            hops.push(entry);
        }
        catch { }
        let target;
        try {
            target = readlinkSync(entry);
        }
        catch {
            break;
        }
        if (isAbsolute(target)) {
            current = parse(target).root;
            pending = [...target.slice(current.length).split(sep), ...pending];
        }
        else {
            pending = [...target.split(sep), ...pending];
        }
    }
    return { hops, unresolved: [] };
}
function unresolvable(path) {
    try {
        statSync(path);
        return false;
    }
    catch {
        return true;
    }
}
function broadCredentialPaths(home, seams) {
    const configuredAgentDir = process.env.PI_CODING_AGENT_DIR;
    return [...new Set([
            ...credentialFilePaths(home, seams),
            ...STORED_CREDENTIAL_LOCATIONS.flatMap((name) => lexicalAndCanonical(home, name, seams)),
            ...(configuredAgentDir ? [resolve(expandHome(configuredAgentDir, home), "auth.json"),
                ...symlinkHops(resolve(expandHome(configuredAgentDir, home), "auth.json"))] : []),
        ])].sort();
}
function compileBroadWrite(policy, writableRoot, runtimeWrite, seams) {
    const permissions = policy.permissions;
    const home = canonicalizePath(policy.home, seams);
    if (home === sep || RUNTIME_ROOTS.some((root) => contains(canonicalizePath(root, seams), home))) {
        throw new Error("The broad-write sandbox profile needs a real home directory, not / or a system runtime root.");
    }
    if (writableRoot === home || contains(writableRoot, home)) {
        throw new Error("The broad-write sandbox profile needs a project directory inside or beside home, not home itself.");
    }
    const tempRoots = [...new Set((BROAD_TEMP_ROOTS[currentPlatform(seams)] ?? [])
            .map((path) => canonicalizePath(path, seams)))];
    const configuredAgentDir = process.env.PI_CODING_AGENT_DIR;
    const codePaths = [...new Set([
            ...CODE_LATER_LOCATIONS.flatMap((name) => lexicalAndCanonical(home, name, seams)),
            ...(configuredAgentDir ? [resolve(expandHome(configuredAgentDir, home)),
                ...symlinkHops(expandHome(configuredAgentDir, home)),
                canonicalizePath(expandHome(configuredAgentDir, home), seams)] : []),
        ])].sort();
    return {
        home,
        tempRoots,
        deleteRoots: [...new Set([
                ...(permissions.projectFiles === "read-write" ? [writableRoot] : []),
                ...runtimeWrite,
            ])].sort(),
        codePaths,
    };
}
function insideWorktreeFolder(path, root) {
    if (!contains(root, path) || path === root)
        return false;
    return path.slice(root.length + 1).split(sep).slice(0, -1)
        .some((part) => part === ".worktrees" || /^[^/]+-worktrees$/.test(part));
}
function disposableHomePath(path, home) {
    if (!contains(home, path) || path === home)
        return false;
    return path.slice(home.length + 1).startsWith(".") || insideWorktreeFolder(path, home);
}
export function compileWritePolicy(policy, seams = {}) {
    return compile(policy, seams, false);
}
function contains(root, target) {
    if (target === root)
        return true;
    return target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}
function alignCaseToPolicy(path, policy, seams) {
    if (currentPlatform(seams) !== "darwin")
        return path;
    const broad = policy.broad;
    const candidates = [policy.writableRoot, ...policy.denyWrite, ...(policy.credentialPaths ?? []),
        ...(policy.runtimeWrite ?? []), ...(policy.compatibilityWrite ?? []),
        ...(broad ? [broad.home, ...broad.tempRoots, ...broad.deleteRoots, ...broad.codePaths] : [])];
    const lower = path.toLowerCase();
    if (lower.length !== path.length)
        return path;
    let best;
    for (const candidate of candidates) {
        const folded = candidate.toLowerCase();
        if (folded.length !== candidate.length || !contains(folded, lower))
            continue;
        if (!best || candidate.length > best.length)
            best = candidate;
    }
    if (!best || path.startsWith(best))
        return path;
    return `${best}${path.slice(best.length)}`;
}
function isCredential(path, policy) {
    return (policy.credentialPaths ?? []).some((credential) => contains(credential, path));
}
function runtimeRoots(seams) {
    if (currentPlatform(seams) === "win32")
        return [];
    return [...new Set(READ_RUNTIME_ROOTS.map((path) => canonicalizePath(path, seams)))];
}
export function evaluateReadAccess(target, policy, seams = {}) {
    const path = alignCaseToPolicy(canonicalizePath(target, seams), policy, seams);
    const permissions = policy.permissions;
    if (!permissions)
        return { allowed: true, path };
    if (policy.broad) {
        const denied = (isCredential(path, policy) && permissions.storedCredentials === "off") ||
            (permissions.projectFiles === "off" && contains(policy.writableRoot, path));
        return denied ? { allowed: false, path, reason: "read-denied" } : { allowed: true, path };
    }
    const mode = isCredential(path, policy) ? permissions.storedCredentials
        : policy.runtimeWrite?.some((root) => !policy.compatibilityWrite?.includes(root) && contains(root, path)) ? "read-write"
            : contains(policy.writableRoot, path) ? permissions.projectFiles
                : policy.compatibilityWrite?.some((root) => contains(root, path)) ? "read-write"
                    : path === sep || runtimeRoots(seams).some((root) => contains(root, path)) ? "read"
                        : permissions.outsideProject;
    return mode === "off" ? { allowed: false, path, reason: "read-denied" } : { allowed: true, path };
}
export function evaluateWriteAccess(target, policy, seams = {}) {
    const path = alignCaseToPolicy(canonicalizePath(target, seams), policy, seams);
    if (policy.broad)
        return evaluateBroadWrite(path, policy, policy.broad, seams);
    if (!policy.permissions && !contains(policy.writableRoot, path)) {
        return { allowed: false, path, reason: "outside-writable-root" };
    }
    for (const denied of policy.denyWrite) {
        if (contains(denied, path)) {
            return { allowed: false, path, reason: "write-denied", deniedBy: denied };
        }
    }
    if (policy.permissions) {
        const mode = isCredential(path, policy) ? policy.permissions.storedCredentials
            : policy.runtimeWrite?.some((root) => !policy.compatibilityWrite?.includes(root) && contains(root, path)) ? "read-write"
                : contains(policy.writableRoot, path) ? policy.permissions.projectFiles
                    : policy.compatibilityWrite?.some((root) => contains(root, path)) ? "read-write"
                        : contains(canonicalizePath("/dev", seams), path) ? "read-write"
                            : policy.permissions.outsideProject;
        if (!canWrite(mode))
            return { allowed: false, path, reason: "permission-denied" };
    }
    return { allowed: true, path };
}
function evaluateBroadWrite(path, policy, broad, seams) {
    for (const denied of [...policy.denyWrite, ...broad.codePaths]) {
        if (contains(denied, path))
            return { allowed: false, path, reason: "write-denied", deniedBy: denied };
    }
    if (isCredential(path, policy))
        return canWrite(policy.permissions.storedCredentials)
            ? { allowed: true, path } : { allowed: false, path, reason: "permission-denied" };
    if (policy.runtimeWrite?.some((root) => contains(root, path)))
        return { allowed: true, path };
    if (contains(policy.writableRoot, path)) {
        return canWrite(policy.permissions.projectFiles)
            ? { allowed: true, path } : { allowed: false, path, reason: "permission-denied" };
    }
    if ([...broad.tempRoots, ...broad.deleteRoots, canonicalizePath("/dev", seams)].some((root) => contains(root, path))) {
        return { allowed: true, path };
    }
    if (contains(broad.home, path)) {
        if (currentPlatform(seams) === "linux" && !disposableHomePath(path, broad.home)) {
            return { allowed: false, path, reason: "permission-denied" };
        }
        return { allowed: true, path };
    }
    return { allowed: false, path, reason: "permission-denied" };
}
export function evaluateDeleteAccess(target, policy, seams = {}) {
    const write = evaluateWriteAccess(target, policy, seams);
    const broad = policy.broad;
    if (!write.allowed)
        return write;
    const path = write.path;
    if (!broad) {
        return policy.permissions?.projectFiles === "write" && contains(policy.writableRoot, path) &&
            !insideWorktreeFolder(path, policy.writableRoot)
            ? { allowed: false, path, reason: "delete-denied" } : write;
    }
    const anchors = broadProtectedPaths(policy, broad);
    if (anchors.some((protectedPath) => protectedPath !== path && contains(path, protectedPath))) {
        return { allowed: false, path, reason: "delete-denied" };
    }
    if (path === policy.writableRoot || contains(path, policy.writableRoot)) {
        return { allowed: false, path, reason: "delete-denied" };
    }
    if ([...broad.tempRoots, ...broad.deleteRoots].some((root) => contains(root, path)) ||
        disposableHomePath(path, broad.home)) {
        return write;
    }
    return { allowed: false, path, reason: "delete-denied" };
}
export function isRemovableUnderWrite(path, policy) {
    const broad = policy.broad;
    if (broad) {
        if (broadProtectedPaths(policy, broad).some((guard) => contains(guard, path) || contains(path, guard)))
            return false;
        return [...broad.tempRoots, ...broad.deleteRoots].some((root) => contains(root, path)) ||
            disposableHomePath(path, broad.home);
    }
    return policy.permissions?.projectFiles === "write" && insideWorktreeFolder(path, policy.writableRoot);
}
let lastRecoverySnapshot = 0;
const RECOVERY_SNAPSHOT_INTERVAL_MS = 15 * 60 * 1000;
function runLocalSnapshot() {
    return new Promise((resolveOutcome) => {
        let output = "";
        let settled = false;
        const finish = (outcome) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolveOutcome(outcome);
        };
        const child = spawn("/usr/bin/tmutil", ["localsnapshot"], {
            env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdio: ["ignore", "pipe", "pipe"],
        });
        const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ ok: false, detail: "tmutil timed out after 30 s" }); }, 30_000);
        timer.unref();
        child.unref();
        for (const stream of [child.stdout, child.stderr]) {
            stream?.on("data", (chunk) => { output = (output + chunk.toString()).slice(-2048); });
            stream?.unref?.();
        }
        child.on("error", (error) => finish({ ok: false, detail: error.message }));
        child.on("close", (code) => finish(code === 0
            ? { ok: true, detail: output.trim() }
            : { ok: false, detail: output.trim() || `tmutil exited ${code}` }));
    });
}
export function takeRecoverySnapshot(permissions, seams = {}) {
    if (!canWrite(permissions?.outsideProject) || process.env.PI_SANDBOX_RECOVERY_SNAPSHOT === "off") {
        return { started: false, reason: "not-needed" };
    }
    if ((seams.platform ?? osPlatform)() !== "darwin")
        return { started: false, reason: "unsupported" };
    const now = (seams.now ?? Date.now)();
    if (lastRecoverySnapshot && now - lastRecoverySnapshot < RECOVERY_SNAPSHOT_INTERVAL_MS) {
        return { started: false, reason: "rate-limited" };
    }
    lastRecoverySnapshot = now;
    let done;
    try {
        done = (seams.run ?? runLocalSnapshot)().catch((error) => ({ ok: false, detail: error instanceof Error ? error.message : String(error) }));
    }
    catch (error) {
        done = Promise.resolve({ ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
    return { started: true, done };
}
export function resetRecoverySnapshotClock() {
    lastRecoverySnapshot = 0;
}
function broadProtectedPaths(policy, broad) {
    return [...policy.denyWrite,
        ...(policy.permissions?.storedCredentials === "read-write" ? [] : policy.credentialPaths ?? []), ...broad.codePaths,
        ...(!canWrite(policy.permissions?.projectFiles) ? [policy.writableRoot] : [])];
}
function sbpl(path) {
    return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
function validateRuntimeHome(policy, seams) {
    if (policy.permissions?.outsideProject !== "off")
        return;
    const home = canonicalizePath(policy.home, seams);
    if (RUNTIME_ROOTS.some((root) => contains(canonicalizePath(root, seams), home))) {
        throw new Error("outsideProject=off cannot expose a home under a required system runtime root; move the home or use another permission mode.");
    }
}
function protectedAncestors(paths) {
    const parents = new Set();
    for (const path of paths) {
        for (let parent = dirname(path); dirname(parent) !== parent; parent = dirname(parent))
            parents.add(parent);
    }
    return [...parents].sort((a, b) => a.length - b.length);
}
function buildPermissionProfile(policy, seams) {
    validateRuntimeHome(policy, seams);
    const permissions = policy.permissions;
    const protectedPaths = [
        ...policy.denyWrite,
        ...(permissions.projectFiles !== "read-write" ? [policy.writableRoot] : []),
        ...(permissions.storedCredentials !== "read-write" ? policy.credentialPaths ?? [] : []),
        ...(policy.compatibilityWrite ?? []),
    ];
    if (permissions.outsideProject === "write")
        throw new Error("Outside project = Write uses the broad-write profile.");
    const rules = ["(version 1)", "(allow default)", "(deny file-write*)"];
    if (permissions.outsideProject === "off") {
        rules.push("(deny file-read*)", "(allow file-read-metadata)", '(allow file-read* (literal "/"))');
        for (const root of runtimeRoots(seams)) {
            rules.push(`(allow file-read* (subpath ${sbpl(root)}))`);
        }
    }
    if (permissions.outsideProject === "read-write")
        rules.push("(allow file-write*)");
    for (const root of TEMP_ROOTS.filter((path) => permissions.outsideProject === "read-write" || path === "/dev")
        .map((path) => canonicalizePath(path, seams))) {
        rules.push(`(allow file-write* (subpath ${sbpl(root)}))`);
    }
    const scoped = (root, mode) => {
        if (mode === "off")
            rules.push(`(deny file-read* (subpath ${sbpl(root)}))`);
        else
            rules.push(`(allow file-read* (subpath ${sbpl(root)}))`);
        if (canWrite(mode))
            rules.push(`(allow file-write* (subpath ${sbpl(root)}))`);
        else
            rules.push(`(deny file-write* (subpath ${sbpl(root)}))`);
    };
    for (const path of policy.compatibilityWrite ?? [])
        scoped(path, "read-write");
    scoped(policy.writableRoot, permissions.projectFiles);
    if (permissions.projectFiles === "write" && !TEMP_ROOTS.filter((root) => root !== "/dev")
        .some((root) => contains(canonicalizePath(root, seams), policy.writableRoot))) {
        const project = sbplRegexPath(policy.writableRoot);
        rules.push(`(deny file-write-unlink (subpath ${sbpl(policy.writableRoot)}))`, `(allow file-write-unlink (regex #"^${project}/(.+/)?[.]worktrees/."))`, `(allow file-write-unlink (regex #"^${project}/(.+/)?[^/]+-worktrees/."))`);
    }
    for (const path of (policy.runtimeWrite ?? []).filter((path) => !policy.compatibilityWrite?.includes(path)))
        scoped(path, "read-write");
    for (const path of policy.credentialPaths ?? [])
        scoped(path, permissions.storedCredentials);
    for (const path of policy.denyWrite) {
        rules.push(`(deny file-write* (subpath ${sbpl(path)}))`);
        if (permissions.projectFiles === "write")
            rules.push(`(deny file-write-unlink (subpath ${sbpl(path)}))`);
    }
    for (const path of protectedAncestors(protectedPaths))
        rules.push(`(deny file-write-unlink (literal ${sbpl(path)}))`);
    for (const path of policy.compatibilityWrite ?? [])
        rules.push(`(deny file-write-unlink (literal ${sbpl(path)}))`);
    if (!permissions.network)
        rules.push("(deny network*)");
    return [...rules, ""].join("\n");
}
function sbplRegexPath(path) {
    return path.replace(/[\\.^$|?*+()[\]{}"]/g, (char) => `\\${char}`);
}
function buildBroadProfile(policy, seams) {
    const permissions = policy.permissions;
    const broad = policy.broad;
    const rules = ["(version 1)", "(allow default)", "(deny file-write*)",
        `(allow file-write* (subpath ${sbpl(broad.home)}))`];
    const project = policy.writableRoot;
    for (const root of [...broad.tempRoots, canonicalizePath("/dev", seams), ...broad.deleteRoots,
        ...(policy.runtimeWrite ?? []), ...(canWrite(permissions.projectFiles) ? [project] : [])]) {
        rules.push(`(allow file-write* (subpath ${sbpl(root)}))`);
    }
    if (permissions.projectFiles === "off")
        rules.push(`(deny file-read* (subpath ${sbpl(project)}))`);
    rules.push("(deny file-write-unlink)");
    for (const root of [...broad.tempRoots, ...broad.deleteRoots]) {
        rules.push(`(allow file-write-unlink (subpath ${sbpl(root)}))`);
    }
    const home = sbplRegexPath(broad.home);
    rules.push(`(allow file-write-unlink (regex #"^${home}/[.][^/]+$"))`, `(allow file-write-unlink (regex #"^${home}/[.][^/]+/"))`, `(allow file-write-unlink (regex #"^${home}/(.+/)?[.]worktrees/."))`, `(allow file-write-unlink (regex #"^${home}/(.+/)?[^/]+-worktrees/."))`);
    const denyWrite = (path) => rules.push(`(deny file-write* (subpath ${sbpl(path)}))`, `(deny file-write-unlink (subpath ${sbpl(path)}))`);
    if (!canWrite(permissions.projectFiles))
        denyWrite(project);
    for (const path of broad.codePaths)
        denyWrite(path);
    for (const path of policy.credentialPaths ?? []) {
        if (permissions.storedCredentials === "off")
            rules.push(`(deny file-read* (subpath ${sbpl(path)}))`);
        if (permissions.storedCredentials !== "read-write")
            denyWrite(path);
    }
    for (const path of policy.denyWrite)
        denyWrite(path);
    const anchors = [...broadProtectedPaths(policy, broad), project];
    for (const path of [...new Set([...protectedAncestors(anchors), project])]) {
        rules.push(`(deny file-write-unlink (literal ${sbpl(path)}))`);
    }
    if (!permissions.network)
        rules.push("(deny network*)");
    return [...rules, ""].join("\n");
}
function buildMacOSSandboxCommand(args, seams) {
    const policy = compile(args.policy, seams, false);
    const profile = policy.broad ? buildBroadProfile(policy, seams)
        : policy.permissions ? buildPermissionProfile(policy, seams) : [
            "(version 1)",
            "(allow default)",
            "(deny file-write*)",
            `(allow file-write* (subpath ${sbpl(policy.writableRoot)}))`,
            `(allow file-write* (subpath ${sbpl(`${policy.home}/.pi`)}))`,
            '(allow file-write* (subpath "/private/var/folders"))',
            '(allow file-write* (subpath "/private/tmp"))',
            '(allow file-write* (subpath "/dev"))',
            ...policy.denyWrite.map((path) => `(deny file-write* (subpath ${sbpl(path)}))`),
            "",
        ].join("\n");
    (seams.writeProfile ?? writeFileSync)(args.profilePath, profile);
    return {
        file: MACOS_SANDBOX_EXEC,
        fileArgs: ["-f", args.profilePath, args.execPath, ...args.execArgs],
    };
}
const macOSSandboxBackend = {
    id: "macos-seatbelt",
    executable: MACOS_SANDBOX_EXEC,
    buildCommand: buildMacOSSandboxCommand,
};
function systemSandboxExecutable(name) {
    for (const directory of ["/usr/bin", "/bin"]) {
        const candidate = join(directory, name);
        try {
            const info = statSync(candidate);
            if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) !== 0)
                continue;
            accessSync(candidate, constants.X_OK);
            return candidate;
        }
        catch { }
    }
    return undefined;
}
export function executableFromPath(name) {
    const path = process.env.PATH;
    if (!path)
        return undefined;
    for (const entry of path.split(delimiter)) {
        const candidate = resolve(entry || ".", name);
        try {
            if (!statSync(candidate).isFile())
                continue;
            accessSync(candidate, constants.X_OK);
            return candidate;
        }
        catch {
        }
    }
    return undefined;
}
function materializeDenyPath(path) {
    if (existsSync(path))
        return true;
    try {
        mkdirSync(dirname(path), { recursive: true });
        closeSync(openSync(path, "wx"));
        return true;
    }
    catch {
        return existsSync(path);
    }
}
function writableInsideLinuxSandbox(path, writableRoot) {
    return contains(writableRoot, path) || contains("/tmp", path);
}
function buildLinuxSandboxCommand(bwrap, args, seams) {
    const policy = compile(args.policy, seams, true);
    if (policy.broad)
        return buildLinuxBroadCommand(bwrap, args, policy, seams);
    if (policy.permissions)
        return buildLinuxPermissionCommand(bwrap, args, policy, seams);
    const materialize = seams.materializeDenyPath ?? materializeDenyPath;
    const denyBinds = policy.denyWrite.flatMap((path) => {
        const writable = writableInsideLinuxSandbox(path, policy.writableRoot);
        if (writable && !materialize(path))
            throw new Error(`Cannot protect denied path: ${path}`);
        return [writable ? "--ro-bind" : "--ro-bind-try", path, path];
    });
    return {
        file: bwrap,
        fileArgs: [
            "--ro-bind", "/", "/",
            "--bind", policy.writableRoot, policy.writableRoot,
            "--bind", "/tmp", "/tmp",
            "--dev", "/dev",
            ...denyBinds,
            "--",
            args.execPath, ...args.execArgs,
        ],
    };
}
function buildLinuxPermissionCommand(bwrap, args, policy, seams) {
    const permissions = policy.permissions;
    validateRuntimeHome(policy, seams);
    if (permissions.projectFiles === "write" || permissions.outsideProject === "write") {
        throw new Error("Linux bubblewrap cannot separate removal from writing for Project files; use Write & delete or Read.");
    }
    const project = policy.writableRoot;
    const credentials = policy.credentialPaths ?? [];
    const writableProject = permissions.projectFiles === "read-write";
    const overlappingCredentials = credentials.filter((path) => contains(project, path));
    if (credentials.some((path) => contains(path, project)) &&
        permissions.projectFiles !== permissions.storedCredentials) {
        throw new Error("Linux bubblewrap cannot apply differing project and credential permissions when a credential directory contains the project.");
    }
    if (writableProject && policy.denyWrite.some((path) => contains(path, project))) {
        throw new Error("Linux bubblewrap cannot make a project writable inside a write-denied directory.");
    }
    if (permissions.outsideProject === "read-write" && (permissions.projectFiles !== "read-write" || permissions.storedCredentials !== "read-write" ||
        policy.denyWrite.length > 0)) {
        throw new Error("Linux bubblewrap cannot enforce restricted project/credential/denyWrite paths under a writable outsideProject mount.");
    }
    if (permissions.outsideProject === "read" && permissions.storedCredentials === "read-write" &&
        credentials.some((path) => !contains(project, path))) {
        throw new Error("Linux bubblewrap cannot write credential stores under a read-only outsideProject root.");
    }
    if (permissions.projectFiles === "read" && permissions.storedCredentials === "read-write" &&
        overlappingCredentials.length > 0) {
        throw new Error("Linux bubblewrap cannot write credential stores under a read-only project mount.");
    }
    if (permissions.outsideProject === "read" && permissions.storedCredentials === "off") {
        throw new Error("Linux bubblewrap cannot hide stored credentials in a read-only whole-root bind.");
    }
    if (permissions.outsideProject === "off" && permissions.storedCredentials === "off" &&
        credentials.some((path) => contains(project, path) && permissions.projectFiles !== "off")) {
        throw new Error("Linux bubblewrap cannot hide credentials inside a visible read-only project.");
    }
    if (permissions.outsideProject === "off" && permissions.projectFiles === "off" &&
        RUNTIME_ROOTS.some((root) => contains(canonicalizePath(root, seams), project))) {
        throw new Error("Linux bubblewrap cannot hide a project nested under a required system runtime bind.");
    }
    if (permissions.outsideProject === "off" && credentials.some((path) => !contains(project, path) &&
        RUNTIME_ROOTS.some((root) => contains(canonicalizePath(root, seams), path)) &&
        permissions.storedCredentials === "off")) {
        throw new Error("Linux bubblewrap cannot hide credentials under a required system runtime bind.");
    }
    if (permissions.outsideProject === "off" && permissions.storedCredentials === "read-write" &&
        credentials.some((path) => !contains(project, path))) {
        throw new Error("Linux bubblewrap cannot create or safely bind writable credential stores outside a hidden root.");
    }
    if (permissions.outsideProject === "off" && permissions.projectFiles === "off" &&
        permissions.storedCredentials !== "off" && credentials.some((path) => contains(project, path))) {
        throw new Error("Linux bubblewrap cannot expose credentials inside a hidden project without exposing the project.");
    }
    if (permissions.outsideProject !== "off" && permissions.projectFiles === "off") {
        throw new Error("Linux bubblewrap cannot hide a project inside a visible outsideProject root.");
    }
    const mounts = permissions.outsideProject === "off" ? ["--tmpfs", "/"]
        : [permissions.outsideProject === "read" ? "--ro-bind" : "--bind", "/", "/"];
    if (permissions.outsideProject === "off") {
        for (const root of RUNTIME_ROOTS) {
            if (existsSync(root))
                mounts.push("--ro-bind", root, root);
        }
        mounts.push("--tmpfs", "/tmp");
        if (args.internalHelperExecutable) {
            const executable = canonicalizePath(args.execPath, seams);
            if (!RUNTIME_ROOTS.some((root) => contains(canonicalizePath(root, seams), executable))) {
                mounts.push("--ro-bind", executable, executable);
            }
        }
    }
    else {
        mounts.push(permissions.outsideProject === "read" && !policy.compatibilityWrite?.includes(canonicalizePath("/tmp", seams)) ? "--ro-bind" : "--bind", "/tmp", "/tmp");
    }
    mounts.push("--dev", "/dev");
    const scopedMounts = [];
    const writableAncestors = new Set();
    const readOnlyGuards = new Set();
    if (permissions.outsideProject === "off" && permissions.storedCredentials === "read") {
        for (const path of credentials) {
            if (existsSync(path) && !contains(project, path))
                readOnlyGuards.add(path);
        }
    }
    const compatibility = policy.compatibilityWrite ?? [];
    if (compatibility.length) {
        const tmp = canonicalizePath("/tmp", seams);
        const protectedInTmp = [...policy.denyWrite, ...(permissions.storedCredentials !== "read-write" ? credentials : [])]
            .filter((path) => contains(tmp, path) && !contains(project, path));
        if (permissions.storedCredentials === "off" && protectedInTmp.some((path) => credentials.some((credential) => credential === path))) {
            throw new Error("Linux bubblewrap cannot hide credentials under a writable runtime directory.");
        }
        if (policy.denyWrite.some((path) => contains(path, tmp))) {
            throw new Error("Runtime directory overlaps a write-denied control path.");
        }
        const guards = new Set();
        for (const path of protectedInTmp) {
            let guard = path;
            while (!existsSync(guard) && contains(tmp, guard) && guard !== tmp)
                guard = dirname(guard);
            if (guard === tmp || !contains(tmp, guard)) {
                throw new Error("Cannot protect an absent path directly under writable runtime directory.");
            }
            guards.add(guard);
        }
        for (const guard of [...guards].sort((a, b) => a.length - b.length)) {
            if ([...guards].some((parent) => parent !== guard && contains(parent, guard)))
                continue;
            for (const parent of protectedAncestors([guard]).filter((parent) => contains(tmp, parent) && parent !== tmp)) {
                writableAncestors.add(parent);
            }
            readOnlyGuards.add(guard);
        }
        if (permissions.projectFiles !== "off" && contains(tmp, project)) {
            for (const parent of protectedAncestors([project]).filter((path) => contains(tmp, path) && path !== tmp)) {
                writableAncestors.add(parent);
            }
        }
    }
    if (permissions.projectFiles !== "off") {
        scopedMounts.push({ option: writableProject ? "--bind" : "--ro-bind", path: project });
    }
    for (const path of policy.runtimeWrite ?? []) {
        if (compatibility.includes(path))
            continue;
        if (credentials.some((protectedPath) => contains(path, protectedPath) || contains(protectedPath, path)) ||
            policy.denyWrite.some((protectedPath) => contains(protectedPath, path))) {
            throw new Error("Runtime directory overlaps protected credentials or control paths.");
        }
        scopedMounts.push({ option: "--bind", path });
    }
    const protectedPaths = [...policy.denyWrite,
        ...(permissions.storedCredentials !== "read-write" ? overlappingCredentials : [])];
    for (const writableRoot of [...(writableProject ? [project] : []),
        ...(policy.runtimeWrite ?? []).filter((path) => !compatibility.includes(path))]) {
        const materialize = seams.materializeDenyPath ?? materializeDenyPath;
        const leaves = protectedPaths.filter((path) => contains(writableRoot, path));
        for (const path of leaves) {
            if (!materialize(path))
                throw new Error(`Cannot protect denied path: ${path}`);
        }
        for (const parent of protectedAncestors(leaves).filter((path) => contains(writableRoot, path) && path !== writableRoot)) {
            writableAncestors.add(parent);
        }
        for (const path of leaves)
            readOnlyGuards.add(path);
    }
    const ancestorGuards = [...readOnlyGuards].filter((guard) => scopedMounts.some(({ option, path }) => option === "--bind" && guard !== path && contains(guard, path)));
    for (const guard of ancestorGuards) {
        scopedMounts.push({ option: "--ro-bind", path: guard });
        readOnlyGuards.delete(guard);
    }
    for (const path of writableAncestors)
        scopedMounts.push({
            option: ancestorGuards.some((guard) => contains(guard, path)) ? "--ro-bind" : "--bind", path,
        });
    scopedMounts.sort((a, b) => a.path.length - b.path.length);
    for (const { option, path } of scopedMounts)
        mounts.push(option, path, path);
    for (const path of [...readOnlyGuards].sort((a, b) => a.length - b.length)) {
        mounts.push("--ro-bind", path, path);
    }
    return {
        file: bwrap,
        fileArgs: [...mounts, ...(!permissions.network ? ["--unshare-net"] : []),
            "--", args.execPath, ...args.execArgs],
    };
}
function systemListDirectory(path) {
    try {
        return readdirSync(path, { withFileTypes: true }).map((entry) => ({
            name: entry.name, directory: entry.isDirectory(), symlink: entry.isSymbolicLink(),
        }));
    }
    catch {
        return [];
    }
}
function discoverWorktreeFolders(home, list) {
    const found = [];
    let budget = 4000;
    const walk = (directory, depth) => {
        for (const entry of list(directory)) {
            if (--budget < 0 || !entry.directory || entry.symlink)
                continue;
            const path = join(directory, entry.name);
            if (entry.name === ".worktrees" || entry.name.endsWith("-worktrees"))
                found.push(path);
            else if (!entry.name.startsWith(".") && depth < 3)
                walk(path, depth + 1);
        }
    };
    walk(home, 1);
    return found;
}
function maskSources(profilePath) {
    const base = join(dirname(profilePath), ".pi-sandbox-mask");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const directory = join(base, "directory");
    const file = join(base, "file");
    if (!existsSync(directory))
        mkdirSync(directory, { mode: 0o000 });
    if (!existsSync(file))
        closeSync(openSync(file, "wx", 0o000));
    for (const [path, isDirectory] of [[directory, true], [file, false]]) {
        const info = lstatSync(path);
        if (info.isDirectory() !== isDirectory || (info.mode & 0o777) !== 0 || (!isDirectory && info.size !== 0)) {
            throw new Error(`Unsafe sandbox mask source: ${path}`);
        }
    }
    return { directory, file };
}
function buildLinuxBroadCommand(bwrap, args, policy, seams) {
    const permissions = policy.permissions;
    const broad = policy.broad;
    const project = policy.writableRoot;
    if (permissions.projectFiles === "off") {
        throw new Error("Linux bubblewrap cannot hide a project inside the broad-write profile's visible root.");
    }
    if (permissions.projectFiles === "write") {
        throw new Error("Linux bubblewrap cannot separate removal from writing for Project files; use Write & delete or Read.");
    }
    const credentials = policy.credentialPaths ?? [];
    const protectedCredentials = permissions.storedCredentials === "read-write" ? [] : credentials;
    const writeDenied = [...broad.codePaths, ...policy.denyWrite];
    if (permissions.projectFiles === "read-write" &&
        [...protectedCredentials, ...writeDenied].some((path) => path !== project && contains(path, project))) {
        throw new Error("Linux bubblewrap cannot make a project writable inside a protected directory.");
    }
    const list = seams.listDirectory ?? systemListDirectory;
    const exists = (path) => (seams.pathExists ?? existsSync)(path);
    const protectedPaths = [...protectedCredentials, ...writeDenied];
    const insideProtected = (path) => protectedPaths.some((guard) => contains(guard, path));
    const writable = new Set();
    for (const root of broad.tempRoots)
        if (exists(root))
            writable.add(root);
    for (const entry of list(broad.home)) {
        if (entry.symlink)
            continue;
        const path = join(broad.home, entry.name);
        if (entry.name.startsWith(".") && !insideProtected(path))
            writable.add(path);
    }
    for (const path of discoverWorktreeFolders(broad.home, list))
        if (!insideProtected(path))
            writable.add(path);
    for (const path of [...broad.deleteRoots, ...(policy.runtimeWrite ?? [])]) {
        if (path === project || !exists(path))
            continue;
        if (insideProtected(path))
            throw new Error(`Writable sandbox root overlaps a protected path: ${path}`);
        writable.add(path);
    }
    if (permissions.projectFiles === "read-write")
        writable.add(project);
    const writableRoots = [...writable];
    const writableAt = (path) => writableRoots.some((root) => contains(root, path));
    const mask = (seams.maskSources ?? maskSources)(args.profilePath);
    const materialize = seams.materializeDenyPath ?? materializeDenyPath;
    const hidden = [];
    const readOnly = new Set();
    const directoryLocation = (path) => [...DIRECTORY_LOCATIONS]
        .some((name) => canonicalizePath(join(broad.home, name), seams) === path);
    const directoryEntry = (path) => directoryLocation(path) ||
        [...DIRECTORY_LOCATIONS].some((name) => join(broad.home, name) === path);
    const linkParents = new Set();
    const firstMissing = new Map();
    const belowFirstMissing = new Set();
    for (const path of protectedPaths) {
        const unresolved = walkSymlinks(path).unresolved;
        if (!unresolved.length)
            continue;
        const first = unresolved[0];
        const full = unresolved.at(-1);
        firstMissing.set(first, firstMissing.get(first) === true || first !== full || directoryEntry(path));
        if (full !== first)
            belowFirstMissing.add(full);
    }
    const created = [];
    const makeDirectory = seams.makeDirectory ?? ((target) => mkdirSync(target, { recursive: true, mode: 0o700 }));
    const guard = (path, hide) => {
        let directory;
        let link = false;
        try {
            link = lstatSync(path).isSymbolicLink();
        }
        catch { }
        if (canonicalizePath(path, seams) !== path || (link && unresolvable(path))) {
            if (link && dirname(path) !== broad.home && writableAt(dirname(path)))
                linkParents.add(dirname(path));
            return;
        }
        if (belowFirstMissing.has(path) && !firstMissing.has(path))
            return;
        if (firstMissing.has(path)) {
            if (!writableAt(path))
                return;
            const ancestor = dirname(path);
            if (ancestor === broad.home)
                return;
            const failClosed = ancestor === project || broad.tempRoots.includes(ancestor);
            const directory = firstMissing.get(path);
            if (directory || failClosed) {
                const existed = exists(path);
                let made;
                if (directory) {
                    try {
                        makeDirectory(path);
                    }
                    catch { }
                    made = exists(path);
                }
                else {
                    made = materialize(path);
                }
                if (made) {
                    if (!existed)
                        created.push(`${path}${directory ? "/" : ""}`);
                    readOnly.add(path);
                    return;
                }
                if (failClosed)
                    throw new Error(`Cannot protect denied path: ${path}`);
            }
            linkParents.add(ancestor);
            return;
        }
        if (!exists(path)) {
            if (!writableAt(path))
                return;
            let ancestor = dirname(path);
            while (!exists(ancestor) && dirname(ancestor) !== ancestor)
                ancestor = dirname(ancestor);
            if (directoryLocation(path)) {
                (seams.makeDirectory ?? ((target) => mkdirSync(target, { recursive: true, mode: 0o700 })))(path);
                directory = true;
            }
            else if (writableRoots.includes(ancestor) || contains(project, ancestor) ||
                broad.tempRoots.some((root) => contains(root, ancestor))) {
                if (!materialize(path))
                    throw new Error(`Cannot protect denied path: ${path}`);
            }
            else {
                readOnly.add(ancestor);
                return;
            }
        }
        if (hide) {
            directory ??= seams.isDirectory ? seams.isDirectory(path) : statSync(path).isDirectory();
            hidden.push({ path, source: directory ? mask.directory : mask.file });
        }
        else {
            readOnly.add(path);
        }
    };
    for (const path of credentials) {
        if (permissions.storedCredentials === "off")
            guard(path, true);
        else if (permissions.storedCredentials === "read")
            guard(path, false);
    }
    for (const path of writeDenied)
        guard(path, false);
    if (permissions.projectFiles === "read")
        readOnly.add(project);
    const rebound = new Set();
    for (const parent of linkParents)
        readOnly.add(parent);
    for (const parent of linkParents) {
        for (const entry of list(parent)) {
            if (entry.symlink)
                continue;
            const path = join(parent, entry.name);
            if (insideProtected(path) || readOnly.has(path) || writable.has(path))
                continue;
            rebound.add(path);
        }
    }
    const anchors = new Set();
    for (const target of [...writableRoots, ...readOnly, ...hidden.map((entry) => entry.path)]) {
        for (const parent of protectedAncestors([target])) {
            if (writableRoots.some((root) => root !== parent && contains(root, parent)) &&
                !readOnly.has(parent) && !writable.has(parent) && !rebound.has(parent))
                anchors.add(parent);
        }
    }
    const mounts = [
        ...[...anchors].map((path) => ({ option: "--bind", source: path, path, rank: 0 })),
        ...writableRoots.map((path) => ({ option: "--bind", source: path, path, rank: 1 })),
        ...[...rebound].map((path) => ({ option: "--bind-try", source: path, path, rank: 1 })),
        ...[...readOnly].map((path) => ({ option: "--ro-bind", source: path, path, rank: 2 })),
        ...hidden.map(({ path, source }) => ({ option: "--ro-bind", source, path, rank: 3 })),
    ].sort((a, b) => a.path.length - b.path.length || a.rank - b.rank);
    const seen = new Set();
    const fileArgs = ["--ro-bind", "/", "/", "--dev", "/dev"];
    for (const mount of mounts) {
        const key = `${mount.option}\0${mount.source}\0${mount.path}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        fileArgs.push(mount.option, mount.source, mount.path);
    }
    return {
        file: bwrap,
        fileArgs: [...fileArgs, ...(!permissions.network ? ["--unshare-net"] : []),
            "--", args.execPath, ...args.execArgs],
        ...(created.length && { notices: [
                `Sandbox: created an empty read-only placeholder where a protected symlink points at nothing, and left it in place (remove it before creating the real target): ${created.join(", ")}`,
            ] }),
    };
}
function linuxSandboxBackend(seams) {
    const bwrap = (seams.lookupExecutable ?? systemSandboxExecutable)("bwrap");
    if (!bwrap)
        return undefined;
    return {
        id: "linux-bubblewrap",
        executable: bwrap,
        buildCommand: (args, buildSeams) => buildLinuxSandboxCommand(bwrap, args, buildSeams),
    };
}
function selectedSandboxBackend(seams) {
    const platform = currentPlatform(seams);
    if (platform === "darwin")
        return macOSSandboxBackend;
    if (platform === "linux")
        return linuxSandboxBackend(seams);
    return undefined;
}
function unavailableMessage(platform) {
    if (platform === "linux") {
        return "Linux sandbox requires executable bubblewrap (bwrap) in /usr/bin or /bin. Install bubblewrap to enable it.";
    }
    if (platform === "darwin") {
        return "macOS sandbox requires /usr/bin/sandbox-exec, which is missing here.";
    }
    return `sandbox is unsupported on ${platform}.`;
}
export function describeSandboxSupport(seams = {}) {
    const platform = currentPlatform(seams);
    const backend = selectedSandboxBackend(seams);
    if (!backend) {
        return {
            supported: false,
            platform,
            backend: undefined,
            executable: undefined,
            reason: unavailableMessage(platform),
        };
    }
    return { supported: true, platform, backend: backend.id, executable: backend.executable };
}
export function sandboxUnavailableMessage(seams = {}) {
    return unavailableMessage(currentPlatform(seams));
}
export function sandboxSupported(seams = {}) {
    return selectedSandboxBackend(seams) !== undefined;
}
export function maybeBuildSandboxCommand(args, request, seams = {}) {
    if (args.policy.permissions?.commands === false) {
        throw new Error("Sandbox commands permission is off; enable commands before launching a sandboxed process (including bootstrap).");
    }
    if (!request.sandboxEnabled)
        return undefined;
    const backend = selectedSandboxBackend(seams);
    if (!backend) {
        if (args.policy.permissions) {
            throw new Error(`Cannot enforce sandbox permissions: ${sandboxUnavailableMessage(seams)}`);
        }
        if (request.explicitSandbox) {
            const reason = sandboxUnavailableMessage(seams);
            throw new Error(request.remedy ? `${reason} ${request.remedy}` : reason);
        }
        return undefined;
    }
    return backend.buildCommand(args, seams);
}
export function buildSandboxCommand(args, seams = {}) {
    if (args.policy.permissions?.commands === false) {
        throw new Error("Sandbox commands permission is off; enable commands before launching a sandboxed process (including bootstrap).");
    }
    const backend = selectedSandboxBackend(seams);
    if (!backend && (args.policy.permissions || currentPlatform(seams) === "win32")) {
        throw new Error(`Cannot enforce sandbox permissions: ${sandboxUnavailableMessage(seams)}`);
    }
    return (backend ?? macOSSandboxBackend).buildCommand(args, seams);
}
