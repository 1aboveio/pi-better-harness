// Generated fixed launch domain from packages/pi-better-subagents/shared-worktree-context.ts. Do not edit directly.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
function canonicalizePath(path) {
    try {
        return realpathSync(path);
    }
    catch {
        return path;
    }
}
function comparisonKey(path) {
    const resolved = resolve(path);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function isPathWithin(parent, child) {
    const parentKey = comparisonKey(parent);
    const childKey = comparisonKey(child);
    if (childKey === parentKey)
        return true;
    return childKey.startsWith(parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`);
}
function findGitPaths(startDir) {
    let dir = resolve(startDir);
    while (true) {
        const gitPath = join(dir, ".git");
        if (existsSync(gitPath)) {
            try {
                const stat = statSync(gitPath);
                if (stat.isFile()) {
                    const content = readFileSync(gitPath, "utf8").trim();
                    if (!content.startsWith("gitdir: "))
                        return undefined;
                    const gitDir = resolve(dir, content.slice(8).trim());
                    if (!existsSync(join(gitDir, "HEAD")))
                        return undefined;
                    const commonDirPath = join(gitDir, "commondir");
                    const commonGitDir = existsSync(commonDirPath)
                        ? resolve(gitDir, readFileSync(commonDirPath, "utf8").trim())
                        : gitDir;
                    return { repoDir: dir, gitDir, commonGitDir };
                }
                if (stat.isDirectory()) {
                    if (!existsSync(join(gitPath, "HEAD")))
                        return undefined;
                    return { repoDir: dir, gitDir: gitPath, commonGitDir: gitPath };
                }
            }
            catch {
                return undefined;
            }
        }
        const parent = dirname(dir);
        if (parent === dir)
            return undefined;
        dir = parent;
    }
}
export function findLinkedWorktreeRoot(cwd) {
    const gitPaths = findGitPaths(canonicalizePath(cwd));
    if (!gitPaths || gitPaths.gitDir === gitPaths.commonGitDir)
        return undefined;
    return canonicalizePath(gitPaths.repoDir);
}
function selectedContextPath(filePath) {
    return join(canonicalizePath(dirname(filePath)), basename(filePath));
}
export function restrictContextFilesToWorktree(options, agentDir) {
    if (!options)
        return;
    const files = options.contextFiles;
    if (!files || files.length === 0)
        return;
    const worktreeRoot = findLinkedWorktreeRoot(options.cwd ?? process.cwd());
    if (!worktreeRoot)
        return;
    const allowedRoots = [worktreeRoot, canonicalizePath(agentDir)];
    const kept = files.filter((file) => {
        const path = selectedContextPath(file.path);
        return allowedRoots.some((root) => isPathWithin(root, path));
    });
    if (kept.length === files.length)
        return;
    options.contextFiles = kept;
}
