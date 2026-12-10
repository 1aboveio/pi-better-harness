// Generated fixed launch domain from packages/pi-better-subagents/git-remotes.ts. Do not edit directly.
import { execFileSync } from "node:child_process";
function runGit(cwd, args) {
    try {
        return execFileSync("git", args, {
            cwd,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"],
        }).trim();
    }
    catch (err) {
        const message = err.message ?? String(err);
        throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${message}`);
    }
}
function assertGitRepository(dir) {
    try {
        execFileSync("git", ["rev-parse", "--git-dir"], {
            cwd: dir,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"],
        });
    }
    catch (err) {
        const message = err.message ?? String(err);
        throw new Error(`cannot read Git remotes from ${dir}: not a readable Git repository (${message})`);
    }
}
export function readGitRemotes(dir) {
    assertGitRepository(dir);
    let raw;
    try {
        raw = execFileSync("git", ["config", "--null", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"], {
            cwd: dir,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"],
        });
    }
    catch (err) {
        const status = err.status;
        if (status === 1) {
            return [];
        }
        const message = err.message ?? String(err);
        throw new Error(`cannot read Git remote config from ${dir}: ${message}`);
    }
    if (!raw)
        return [];
    const byName = new Map();
    for (const record of raw.split("\0")) {
        if (!record)
            continue;
        const nl = record.indexOf("\n");
        if (nl < 0)
            continue;
        const key = record.slice(0, nl);
        const value = record.slice(nl + 1);
        if (value === "")
            continue;
        const match = key.match(/^remote\.(.+)\.(url|pushurl)$/);
        if (!match)
            continue;
        const [, name, kind] = match;
        const entry = byName.get(name) ?? { fetch: [], push: [] };
        if (kind === "url") {
            entry.fetch.push(value);
        }
        else {
            entry.push.push(value);
        }
        byName.set(name, entry);
    }
    const remotes = [];
    for (const [name, urls] of byName.entries()) {
        if (urls.fetch.length === 0 && urls.push.length === 0)
            continue;
        remotes.push({
            name,
            urls: [...urls.fetch],
            pushUrls: [...urls.push],
        });
    }
    remotes.sort((a, b) => a.name.localeCompare(b.name));
    return remotes;
}
export function syncGitRemotes(sourceDir, targetDir) {
    const sourceRemotes = readGitRemotes(sourceDir);
    const targetRemotes = readGitRemotes(targetDir);
    const sourceNames = new Set(sourceRemotes.map((remote) => remote.name));
    for (const remote of targetRemotes) {
        if (!sourceNames.has(remote.name)) {
            runGit(targetDir, ["remote", "remove", remote.name]);
        }
    }
    for (const remote of sourceRemotes) {
        const existing = targetRemotes.find((entry) => entry.name === remote.name);
        if (!existing) {
            ensureRemoteExists(targetDir, remote);
        }
        applyFetchUrls(targetDir, remote.name, remote.urls, existing?.urls ?? (remote.urls.length > 0 ? [remote.urls[0]] : []));
        applyPushUrls(targetDir, remote.name, remote.pushUrls, existing?.pushUrls ?? []);
    }
}
function ensureRemoteExists(dir, remote) {
    if (remote.urls.length > 0) {
        runGit(dir, ["remote", "add", remote.name, remote.urls[0]]);
        return;
    }
    try {
        runGit(dir, ["config", "--get", `remote.${remote.name}.fetch`]);
    }
    catch {
        runGit(dir, [
            "config",
            `remote.${remote.name}.fetch`,
            `+refs/heads/*:refs/remotes/${remote.name}/*`,
        ]);
    }
}
function applyFetchUrls(dir, name, desired, existing) {
    if (existing.length === desired.length &&
        existing.every((url, i) => url === desired[i])) {
        return;
    }
    clearAllFetchUrls(dir, name);
    if (desired.length === 0) {
        return;
    }
    runGit(dir, ["remote", "set-url", name, desired[0]]);
    for (let i = 1; i < desired.length; i++) {
        runGit(dir, ["remote", "set-url", "--add", name, desired[i]]);
    }
}
function applyPushUrls(dir, name, desired, existing) {
    if (existing.length === desired.length &&
        existing.every((url, i) => url === desired[i])) {
        return;
    }
    clearAllPushUrls(dir, name);
    if (desired.length === 0) {
        const remaining = safePushUrlsAll(dir, name);
        const fetchUrls = safeFetchUrlsAll(dir, name);
        const isDefaultOnly = remaining.length === 0 ||
            (remaining.length === fetchUrls.length &&
                remaining.every((url, i) => url === fetchUrls[i]));
        if (isDefaultOnly)
            return;
        clearAllPushUrls(dir, name);
        const still = safePushUrlsAll(dir, name);
        const stillDefaultOnly = still.length === 0 ||
            (still.length === fetchUrls.length &&
                still.every((url, i) => url === fetchUrls[i]));
        if (!stillDefaultOnly) {
            throw new Error(`unable to clear multi-valued remote.${name}.pushurl in ${dir}`);
        }
        return;
    }
    for (const url of desired) {
        runGit(dir, ["config", "--add", `remote.${name}.pushurl`, url]);
    }
}
function clearAllFetchUrls(dir, name) {
    try {
        runGit(dir, ["config", "--unset-all", `remote.${name}.url`]);
    }
    catch {
    }
}
function clearAllPushUrls(dir, name) {
    try {
        runGit(dir, ["config", "--unset-all", `remote.${name}.pushurl`]);
    }
    catch {
    }
}
function safePushUrlsAll(dir, name) {
    try {
        const out = runGit(dir, ["remote", "get-url", "--push", "--all", name]);
        return out
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
    }
    catch {
        return [];
    }
}
function safeFetchUrlsAll(dir, name) {
    try {
        const out = runGit(dir, ["remote", "get-url", "--all", name]);
        return out
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
    }
    catch {
        return [];
    }
}
