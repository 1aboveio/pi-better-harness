// Generated fixed launch domain from packages/pi-better-subagents/git-workspace.ts. Do not edit directly.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { readGitRemotes, syncGitRemotes } from "./git-remotes.domain.mjs";
export { readGitRemotes, syncGitRemotes };
const GIT_WORKSPACE_COMMAND_TIMEOUT_MS = 60_000;
function runGit(cwd, args, env) {
    try {
        return execFileSync("git", args, {
            cwd,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...(env ?? process.env), GIT_TERMINAL_PROMPT: "0" },
            timeout: GIT_WORKSPACE_COMMAND_TIMEOUT_MS,
            killSignal: "SIGKILL",
        }).trim();
    }
    catch (err) {
        if (err.code === "ETIMEDOUT") {
            throw new Error(`git ${args[0]} timed out after ${GIT_WORKSPACE_COMMAND_TIMEOUT_MS / 1_000} seconds in ${cwd}`, { cause: err });
        }
        const message = err.message ?? String(err);
        throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${message}`, { cause: err });
    }
}
function realPath(path) {
    try {
        return realpathSync(path);
    }
    catch {
        return resolve(path);
    }
}
export function inspectGitWorkspace(dir) {
    const repoRoot = runGit(dir, ["rev-parse", "--show-toplevel"]);
    const gitDir = runGit(dir, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const commonGitDir = runGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const gitDot = resolve(repoRoot, ".git");
    const isLinkedWorktree = existsSync(gitDot) && !lstatSync(gitDot).isDirectory();
    return {
        repoRoot: realPath(repoRoot),
        gitDir: realPath(gitDir),
        commonGitDir: realPath(commonGitDir),
        isLinkedWorktree,
    };
}
export function isGitMetadataOutsideSandbox(info, sandboxRoot) {
    const root = realPath(sandboxRoot);
    const gitDir = info.gitDir;
    if (gitDir === root)
        return false;
    const prefix = root.endsWith("/") ? root : `${root}/`;
    return !gitDir.startsWith(prefix);
}
function readCurrentCommit(dir) {
    return runGit(dir, ["rev-parse", "HEAD"]);
}
function readCurrentBranch(dir) {
    try {
        const branch = runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
        if (branch && branch !== "HEAD")
            return branch;
    }
    catch {
    }
    return undefined;
}
function readCurrentBranchOrCommit(dir) {
    return readCurrentBranch(dir) ?? readCurrentCommit(dir);
}
export function buildGitCloneArgs(options) {
    return [
        "clone",
        "--reference-if-able", options.referenceRepo,
        "--dissociate",
        options.cloneUrl,
        options.targetDir,
    ];
}
export function resolveCloneUrl(sourceDir, info) {
    const remotes = readGitRemotes(sourceDir);
    const origin = remotes.find((remote) => remote.name === "origin");
    if (origin?.urls[0])
        return origin.urls[0];
    if (remotes[0]?.urls[0])
        return remotes[0].urls[0];
    return info.repoRoot;
}
function isLocalBranchName(dir, ref) {
    if (!ref || ref === "HEAD" || ref.startsWith("refs/"))
        return false;
    try {
        runGit(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${ref}`]);
        return true;
    }
    catch {
        return false;
    }
}
function checkoutSourceRef(options) {
    const { sourceDir, targetDir, info, checkout } = options;
    const sourceCommit = runGit(sourceDir, ["rev-parse", `${checkout}^{commit}`]);
    const sourceBranch = readCurrentBranch(sourceDir);
    let branchName;
    if (checkout === "HEAD") {
        branchName = sourceBranch;
    }
    else if (isLocalBranchName(sourceDir, checkout)) {
        branchName = checkout;
    }
    try {
        if (branchName) {
            runGit(targetDir, ["checkout", "-B", branchName, sourceCommit]);
            return;
        }
        runGit(targetDir, ["checkout", "--detach", sourceCommit]);
        return;
    }
    catch {
    }
    runGit(targetDir, ["fetch", "--no-tags", info.repoRoot, sourceCommit]);
    const fetched = runGit(targetDir, ["rev-parse", "FETCH_HEAD"]);
    if (branchName) {
        runGit(targetDir, ["checkout", "-B", branchName, fetched]);
        return;
    }
    runGit(targetDir, ["checkout", "--detach", fetched]);
}
export function resolveSubagentWorkspace(options) {
    let cwd = options.sandboxDir ?? options.cwd ?? options.ctxCwd;
    let requestedSandboxDir = options.sandboxEnabled
        ? (options.sandboxDir ?? cwd)
        : undefined;
    if (options.gitCloneWorkspace) {
        const sourceDir = options.cwd ?? options.ctxCwd;
        const cloneTarget = options.sandboxDir ?? join(options.runDirPath, "workspace");
        mkdirSync(cloneTarget, { recursive: true });
        cwd = prepareGitCloneWorkspace({ sourceDir, targetDir: cloneTarget });
        if (options.sandboxEnabled) {
            requestedSandboxDir = cwd;
        }
    }
    return { cwd, requestedSandboxDir };
}
function hasLinkedWorktreePointer(dir) {
    const gitDot = resolve(dir, ".git");
    try {
        return existsSync(gitDot) && !lstatSync(gitDot).isDirectory();
    }
    catch {
        return false;
    }
}
export function isIgnoredGitSubdirectory(root, subdir) {
    if (!subdir)
        return false;
    try {
        runGit(root, ["-c", "core.fsmonitor=false", "check-ignore", "--quiet", "--", subdir], Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))));
        return true;
    }
    catch (error) {
        if (error.cause?.status === 1)
            return false;
        throw error;
    }
}
export function linkedWorktreeGitDir(cwd) {
    const workspace = realPath(cwd);
    let directory = workspace;
    for (;;) {
        const gitMarker = join(directory, ".git");
        if (existsSync(gitMarker)) {
            if (!hasLinkedWorktreePointer(directory))
                return undefined;
            try {
                const info = inspectGitWorkspace(directory);
                if (isIgnoredGitSubdirectory(info.repoRoot, relative(info.repoRoot, workspace)))
                    return undefined;
                return info.gitDir;
            }
            catch {
                throw linkedWorktreeError(directory);
            }
        }
        const parent = dirname(directory);
        if (parent === directory)
            return undefined;
        directory = parent;
    }
}
export function prepareGitCloneWorkspace(options) {
    const sourceDir = realPath(options.sourceDir);
    const targetDir = realPath(options.targetDir);
    const linkedPointer = hasLinkedWorktreePointer(sourceDir);
    let info;
    try {
        info = inspectGitWorkspace(sourceDir);
    }
    catch (err) {
        if (linkedPointer) {
            throw linkedWorktreeError(sourceDir);
        }
        throw new Error(`git_clone_workspace requires a Git repository. ${err.message}`);
    }
    if (info.isLinkedWorktree && isGitMetadataOutsideSandbox(info, sourceDir)) {
        if (!existsSync(info.commonGitDir) || !lstatSync(info.commonGitDir).isDirectory()) {
            throw linkedWorktreeError(sourceDir);
        }
    }
    mkdirSync(targetDir, { recursive: true });
    const referenceRepo = options.referenceRepo ?? info.commonGitDir;
    const checkout = options.checkout ?? readCurrentBranchOrCommit(sourceDir);
    const cloneUrl = resolveCloneUrl(sourceDir, info);
    const cloneArgs = buildGitCloneArgs({ referenceRepo, cloneUrl, targetDir });
    try {
        runGit(dirname(targetDir), cloneArgs);
    }
    catch (err) {
        if (info.isLinkedWorktree) {
            throw new Error(`${linkedWorktreeError(sourceDir).message} Clone preparation failed: ${err.message}`);
        }
        throw err;
    }
    try {
        checkoutSourceRef({ sourceDir, targetDir, info, checkout });
    }
    catch (err) {
        throw new Error(`git_clone_workspace could not checkout ${checkout}: ${err.message}`);
    }
    const cloneDotGit = resolve(targetDir, ".git");
    if (!existsSync(cloneDotGit) || !lstatSync(cloneDotGit).isDirectory()) {
        throw new Error(`git_clone_workspace produced a workspace without a real .git directory at ${cloneDotGit}`);
    }
    const alternates = resolve(cloneDotGit, "objects", "info", "alternates");
    if (existsSync(alternates)) {
        throw new Error(`git_clone_workspace left a live alternates link at ${alternates}; clone is not self-contained`);
    }
    syncGitRemotes(sourceDir, targetDir);
    copyRepoLocalGitIdentity(sourceDir, targetDir);
    return targetDir;
}
const REPO_LOCAL_GIT_IDENTITY_KEYS = ["user.name", "user.email", "user.signingkey"];
function copyRepoLocalGitIdentity(sourceDir, targetDir) {
    for (const key of REPO_LOCAL_GIT_IDENTITY_KEYS) {
        let value;
        try {
            value = runGit(sourceDir, ["config", "--local", "--get", key]);
        }
        catch {
            continue;
        }
        if (!value)
            continue;
        runGit(targetDir, ["config", "--local", key, value]);
    }
}
function linkedWorktreeError(sourceDir) {
    return new Error(`Linked worktree at ${sourceDir} has Git metadata outside the sandbox. ` +
        `Use git_clone_workspace:true to request a disposable clone workspace ` +
        `so the subagent can mutate Git safely.`);
}
export function assertSafeGitWorkspace(workspaceDir, sandboxRoot) {
    const info = inspectGitWorkspace(workspaceDir);
    if (info.isLinkedWorktree && isGitMetadataOutsideSandbox(info, sandboxRoot)) {
        throw linkedWorktreeError(workspaceDir);
    }
}
