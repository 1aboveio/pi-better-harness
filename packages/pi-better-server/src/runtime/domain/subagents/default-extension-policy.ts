import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { insideExtensionRoot as inside, isLocalExtensionPath } from "./extension-paths.mjs";
import { createPrivateGroupCheck } from "./linux-private-group.ts";
import { assertWindowsExtensionSource } from "./shared-windows-directory.ts";
import { writableRuntimeAlias } from "./shared-task-sandbox.ts";

type Options = {
    settings: string;
    workspace: string;
    cwd: string;
    source?: string;
    sandboxRoot?: string;
    confined: boolean;
    projectTrusted: boolean;
    permissions: Parameters<typeof writableRuntimeAlias>[2];
};

// On Windows the JS resolver can retain 8.3 names. Compare every boundary
// with the same long spelling returned by the verified source handle.
const boundaryPath = process.platform === "win32" ? realpathSync.native : realpathSync;

function projectRoot(path: string) {
    const cwd = boundaryPath(path);
    for (let dir = cwd; dirname(dir) !== dir; dir = dirname(dir)) {
        if (existsSync(join(dir, ".git"))) return dir;
    }
    return cwd;
}

function refuse(path: string, reason: string): never {
    throw new Error(`defaultExtensions: ${reason}: ${path}`);
}

// An explicit user setting authorizes runtime code, never additional task tools.
// Resolve only this graph here. Other providers retain their existing lookup rules.
export function createDefaultExtensionPolicy(options: Options) {
    const { settings, workspace, cwd, source, sandboxRoot, confined, permissions } = options;
    if (!isLocalExtensionPath(settings)) refuse(settings, "use an absolute local Pi agent directory");
    const windows = process.platform === "win32";
    function verifyWindowsSource(path: string) {
        try { return assertWindowsExtensionSource(path); }
        catch (error) { refuse(path, error instanceof Error ? error.message : "cannot verify Windows source"); }
    }
    const agent = windows ? verifyWindowsSource(dirname(settings)) : realpathSync(dirname(settings));
    const foreground = projectRoot(workspace);
    const home = windows ? boundaryPath(userInfo().homedir) : homedir();
    const projects = new Set([foreground, cwd === workspace ? foreground : projectRoot(cwd)]);
    if (source) projects.add(projectRoot(source));
    if (sandboxRoot) projects.add(boundaryPath(sandboxRoot));
    const temporary = (windows ? [tmpdir()] : [tmpdir(), "/tmp", "/var/tmp"])
        .filter(path => isLocalExtensionPath(path) && existsSync(path)).map(path => boundaryPath(path));
    const modules = join(agent, "npm", "node_modules");
    let privateGroup: ReturnType<typeof createPrivateGroupCheck> | undefined;

    function checked(path: string, boundary?: string) {
        if (!windows && !existsSync(path)) refuse(path, "missing file or package");
        const actual = windows ? verifyWindowsSource(path) : realpathSync(path);
        if (boundary && !inside(boundary, actual)) refuse(path, "outside its declared package");
        for (const project of projects) {
            if (project === home && inside(agent, actual)) continue;
            if (inside(project, actual) && (path === settings || confined || !options.projectTrusted || project !== foreground)) {
                refuse(path, "project code is not authorized for this launch");
            }
        }
        // A private Pi profile may itself be temporary (e.g. an isolated SDK session).
        if (!inside(agent, actual) && temporary.some(root => inside(root, actual))) refuse(path, "temporary runtime source");
        if (confined && writableRuntimeAlias(path, sandboxRoot ?? cwd, permissions, true)) refuse(path, "task-writable symlink");
        const stat = statSync(actual);
        if (!windows) {
            const uid = process.getuid?.();
            if (uid === undefined || (stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o002)) {
                refuse(path, "expected a user-owned or system-owned source without public writes");
            }
            if (stat.mode & 0o020) {
                const privateWrite = process.platform === "linux" && stat.uid === uid
                    && (privateGroup ??= createPrivateGroupCheck())(stat.gid);
                if (!privateWrite) refuse(path, "cannot verify a private group, remove group write permission (chmod g-w)");
            }
        }
        return actual;
    }

    // Managed dotfiles links are supported, but the target cannot grant a project control of the profile.
    if (existsSync(settings) && !statSync(checked(settings)).isFile()) refuse(settings, "expected user settings file");

    function packageFile(root: string, entry: string) {
        if (typeof entry !== "string" || !entry || isAbsolute(entry) || (windows && entry.includes(":")) || /^[!+-]/.test(entry) || /[*?{}[\]]/.test(entry)) {
            refuse(root, "expected an explicit package-relative file");
        }
        const path = checked(resolve(root, entry), root);
        if (!statSync(path).isFile()) refuse(path, "expected a regular file");
        return path;
    }

    function resolveDefault(spec: string, from?: string) {
        let path: string;
        if (spec.startsWith("npm:")) {
            const name = spec.slice(4);
            if (!/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name)) refuse(spec, "invalid npm package name");
            const nested = from && join(from, "node_modules", name);
            const installed = nested && existsSync(nested) ? nested : join(modules, name);
            path = checked(installed, installed);
        } else if (from) {
            if (windows && !isLocalExtensionPath(spec) && (isAbsolute(spec) || spec.includes(":"))) refuse(spec, "invalid local dependency path");
            path = checked(resolve(from, spec), from);
        } else {
            if (!isLocalExtensionPath(spec)) refuse(spec, "expected npm:<package> or an absolute local path");
            path = checked(spec);
        }
        const stat = statSync(path);
        if (stat.isFile() && !spec.startsWith("npm:")) return { path, root: undefined };
        if (!stat.isDirectory()) refuse(path, "expected an extension file or package");
        const manifest = JSON.parse(readFileSync(packageFile(path, "package.json"), "utf8"));
        if (spec.startsWith("npm:") && manifest.name !== spec.slice(4)) refuse(path, "npm package name mismatch");
        // Never let SDK directory discovery expand an authorized root into arbitrary files.
        const entries = manifest.pi?.extensions;
        if (!Array.isArray(entries) || !entries.length) refuse(path, "specify a file or a package with pi.extensions");
        for (const entry of entries) packageFile(path, entry);
        return { path, root: path };
    }
    return { resolve: resolveDefault, packageFile };
}