// Generated fixed launch domain from packages/pi-better-subagents/workspace-scope.ts. Do not edit directly.
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
export function normalizeWorkspacePath(path) {
    const absolute = resolve(path);
    try {
        return realpathSync(absolute);
    }
    catch {
        return absolute;
    }
}
export function isWithinWorkspace(candidateCwd, scopeCwd) {
    if (typeof candidateCwd !== "string" || candidateCwd === "")
        return false;
    if (typeof scopeCwd !== "string" || scopeCwd === "")
        return false;
    const candidate = normalizeWorkspacePath(candidateCwd);
    const scope = normalizeWorkspacePath(scopeCwd);
    const rel = relative(scope, candidate);
    if (rel === "")
        return true;
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
export function discoveryWorkspace(meta) {
    const workspace = meta.recipe?.workspace;
    return workspace ? resolve(workspace.source, workspace.subdir) : meta.cwd;
}
