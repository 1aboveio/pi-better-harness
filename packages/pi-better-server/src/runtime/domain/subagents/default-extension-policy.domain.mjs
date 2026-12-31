// Generated fixed launch domain from packages/pi-better-subagents/default-extension-policy.ts. Do not edit directly.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writableRuntimeAlias } from "./shared-task-sandbox.domain.mjs";
function inside(root, path) {
    const rest = relative(root, path);
    return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}
function projectRoot(path) {
    const cwd = realpathSync(path);
    for (let dir = cwd; dirname(dir) !== dir; dir = dirname(dir)) {
        if (existsSync(join(dir, ".git")))
            return dir;
    }
    return cwd;
}
function refuse(path, reason) {
    throw new Error(`defaultExtensions: ${reason}: ${path}`);
}
export function createDefaultExtensionPolicy(options) {
    const { settings, workspace, cwd, source, sandboxRoot, confined, permissions } = options;
    if (!isAbsolute(settings))
        refuse(settings, "use an absolute Pi agent directory");
    const agent = realpathSync(dirname(settings));
    const foreground = projectRoot(workspace);
    const projects = new Set([foreground, cwd === workspace ? foreground : projectRoot(cwd)]);
    if (source)
        projects.add(projectRoot(source));
    if (sandboxRoot)
        projects.add(realpathSync(sandboxRoot));
    const temporary = [tmpdir(), "/tmp", "/var/tmp"].filter(path => isAbsolute(path) && existsSync(path)).map(path => realpathSync(path));
    const modules = join(agent, "npm", "node_modules");
    function checked(path, boundary) {
        if (!existsSync(path))
            refuse(path, "missing file or package");
        const actual = realpathSync(path);
        if (boundary && !inside(boundary, actual))
            refuse(path, "outside its declared package");
        for (const project of projects) {
            if (project === homedir() && inside(agent, actual))
                continue;
            if (inside(project, actual) && (path === settings || confined || !options.projectTrusted || project !== foreground)) {
                refuse(path, "project code is not authorized for this launch");
            }
        }
        if (!inside(agent, actual) && temporary.some(root => inside(root, actual)))
            refuse(path, "temporary runtime source");
        if (confined && writableRuntimeAlias(path, sandboxRoot ?? cwd, permissions, true))
            refuse(path, "task-writable symlink");
        const stat = statSync(actual);
        if (process.getuid && ((stat.uid !== process.getuid() && stat.uid !== 0) || (stat.mode & 0o022) !== 0)) {
            refuse(path, "expected a user-owned or system-owned source without group or public writes");
        }
        return actual;
    }
    if (existsSync(settings) && !statSync(checked(settings)).isFile())
        refuse(settings, "expected user settings file");
    function packageFile(root, entry) {
        if (typeof entry !== "string" || !entry || isAbsolute(entry) || /^[!+-]/.test(entry) || /[*?{}[\]]/.test(entry)) {
            refuse(root, "expected an explicit package-relative file");
        }
        const path = checked(resolve(root, entry), root);
        if (!statSync(path).isFile())
            refuse(path, "expected a regular file");
        return path;
    }
    function resolveDefault(spec, from) {
        let path;
        if (spec.startsWith("npm:")) {
            const name = spec.slice(4);
            if (!/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name))
                refuse(spec, "invalid npm package name");
            const nested = from && join(from, "node_modules", name);
            const installed = nested && existsSync(nested) ? nested : join(modules, name);
            path = checked(installed, installed);
        }
        else if (from) {
            path = checked(resolve(from, spec), from);
        }
        else {
            if (!isAbsolute(spec))
                refuse(spec, "expected npm:<package> or an absolute path");
            path = checked(spec);
        }
        const stat = statSync(path);
        if (stat.isFile() && !spec.startsWith("npm:"))
            return { path, root: undefined };
        if (!stat.isDirectory())
            refuse(path, "expected an extension file or package");
        const manifest = JSON.parse(readFileSync(packageFile(path, "package.json"), "utf8"));
        if (spec.startsWith("npm:") && manifest.name !== spec.slice(4))
            refuse(path, "npm package name mismatch");
        const entries = manifest.pi?.extensions;
        if (!Array.isArray(entries) || !entries.length)
            refuse(path, "specify a file or a package with pi.extensions");
        for (const entry of entries)
            packageFile(path, entry);
        return { path, root: path };
    }
    return { resolve: resolveDefault, packageFile };
}
