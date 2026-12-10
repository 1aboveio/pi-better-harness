// Generated fixed launch domain from packages/pi-better-subagents/session-store.ts. Do not edit directly.
import { createHash, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
const DURABLE_ROOT_ENV = "PI_SUBAGENT_DURABLE_DIR";
export const directStorage = new AsyncLocalStorage();
export const sharedSubagentStorage = new AsyncLocalStorage();
export function sharedTaskWorkspaceRoot(root) {
    const namespace = createHash("sha256").update(root).digest("hex");
    return join(realpathSync(tmpdir()), `pi-embedded-subagent-workspaces-${namespace}`);
}
const ARCHIVE_VERSION = 1;
const ARCHIVE_STATUS_VERSION = 1;
const NON_RESUMABLE_STATUSES = new Set(["failed", "killed", "lost"]);
const ARCHIVE_META_KEYS = [
    "id", "name", "status", "pid", "startedAt", "endedAt", "exitCode", "failureReason",
    "lifecycleClassification", "cwd", "promptPreview", "logPath", "sessionId",
    "rootRunId", "resumedFrom", "recipe", "sandbox", "taskRuntime", "callback",
    "batchId", "batchName", "model", "effort", "spawnPid", "spawnPidStartTime",
    "dismissedAt", "purpose", "supervision",
    "park", "operations", "assignment", "pidStartTime",
];
function isSafeRunId(id) {
    return typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);
}
export function durableSubagentRoot(env = process.env, home = homedir()) {
    const direct = directStorage.getStore();
    if (direct)
        return join(direct, "state");
    const shared = sharedSubagentStorage.getStore();
    if (shared)
        return join(shared, "durable");
    const override = env[DURABLE_ROOT_ENV]?.trim();
    if (override) {
        if (!isAbsolute(override))
            throw new Error(`${DURABLE_ROOT_ENV} must be an absolute path.`);
        return override;
    }
    const agentDir = env.PI_CODING_AGENT_DIR?.trim();
    return join(agentDir || join(home, ".pi", "agent"), "subagents");
}
export function resultDir(id) {
    return /^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id) ? join(durableSubagentRoot(), "results", id) : undefined;
}
export function retainedLogPath(id) {
    const dir = resultDir(id);
    return dir && join(dir, "output.log");
}
export function durableSessionsDir() {
    return join(durableSubagentRoot(), "sessions");
}
export function durableAttemptsDir() {
    return join(durableSubagentRoot(), "attempts");
}
export function durableSessionStateDir() {
    return join(durableSubagentRoot(), "session-state");
}
export function isDurableSessionsPath(path) {
    const root = durableSessionsDir();
    return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}
function attemptPath(id) {
    if (!isSafeRunId(id))
        throw new Error("Invalid run ID.");
    return join(durableAttemptsDir(), `${id}.json`);
}
function compactAttempt(meta) {
    const compact = {};
    for (const key of ARCHIVE_META_KEYS) {
        const value = meta[key];
        if (value !== undefined)
            compact[key] = value;
    }
    return compact;
}
function durableCompletion(meta) {
    if (meta.status !== "completed")
        return false;
    const recipe = meta.recipe;
    if (!recipe || recipe.version !== 1)
        return false;
    if (recipe.sessionId !== meta.sessionId)
        return false;
    return isDurableSessionsPath(recipe.sessionDir);
}
export function archivePublicationPending(meta) {
    return durableCompletion(meta) && isSafeRunId(meta.id) && !publishedAttemptIds().has(meta.id);
}
export function archiveCompletedAttempt(meta) {
    if (!durableCompletion(meta))
        return false;
    if (!isSafeRunId(meta.id))
        throw new Error("Invalid run ID.");
    const directory = durableAttemptsDir();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = attemptPath(meta.id);
    const record = { version: ARCHIVE_VERSION, meta: compactAttempt(meta) };
    const payload = JSON.stringify(record);
    let previous;
    try {
        previous = readFileSync(path, "utf8");
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
    }
    let identical = false;
    if (previous !== undefined) {
        try {
            identical = isDeepStrictEqual(JSON.parse(previous), JSON.parse(payload));
        }
        catch { }
    }
    if (!identical) {
        const temp = join(directory, `.${randomBytes(8).toString("hex")}.tmp`);
        try {
            writeFileSync(temp, payload, { mode: 0o600, flag: "wx" });
            renameSync(temp, path);
        }
        catch (error) {
            try {
                unlinkSync(temp);
            }
            catch { }
            throw error;
        }
    }
    clearSupersededArchiveStatus(meta);
    return true;
}
export function parseArchivedAttempt(raw, id, sessionRoot = durableSessionsDir()) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return undefined;
    const record = parsed;
    if (record.version !== ARCHIVE_VERSION)
        return undefined;
    const meta = record.meta;
    if (!meta || typeof meta !== "object" || Array.isArray(meta))
        return undefined;
    if (meta.id !== id)
        return undefined;
    if (meta.status !== "completed")
        return undefined;
    if (typeof meta.startedAt !== "number" || !Number.isFinite(meta.startedAt))
        return undefined;
    if (typeof meta.sessionId !== "string" || !isSafeRunId(meta.sessionId))
        return undefined;
    if (typeof meta.cwd !== "string" || meta.cwd === "")
        return undefined;
    const recipe = meta.recipe;
    if (!recipe || typeof recipe !== "object" || recipe.version !== 1)
        return undefined;
    if (recipe.sessionId !== meta.sessionId)
        return undefined;
    if (typeof recipe.sessionDir !== "string" || !(recipe.sessionDir === sessionRoot || recipe.sessionDir.startsWith(sessionRoot.endsWith(sep) ? sessionRoot : `${sessionRoot}${sep}`)))
        return undefined;
    if (typeof recipe.cwd !== "string" || recipe.cwd === "")
        return undefined;
    return meta;
}
function readPublishedAttempt(id, requireReadable = false) {
    if (!isSafeRunId(id))
        return undefined;
    let raw;
    try {
        raw = readFileSync(attemptPath(id), "utf-8");
    }
    catch (error) {
        if (requireReadable)
            throw error;
        return undefined;
    }
    return parseArchivedAttempt(raw, id);
}
export function readArchivedAttempt(id) {
    const meta = readPublishedAttempt(id);
    return meta && !archiveSuperseded(meta) ? meta : undefined;
}
let archiveListCache;
let archiveFiles = new Map();
function attemptsSignature() {
    try {
        const stat = statSync(durableAttemptsDir());
        return `${durableAttemptsDir()}:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`;
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
        return `${durableAttemptsDir()}:missing`;
    }
}
function archivedAttempts() {
    const signature = attemptsSignature();
    if (archiveListCache?.signature === signature)
        return archiveListCache.metas;
    let names = [];
    try {
        names = readdirSync(durableAttemptsDir());
    }
    catch (error) {
        const code = error.code;
        if (code !== "ENOENT" && code !== "ENOTDIR")
            throw error;
        names = [];
    }
    const metas = [];
    const files = new Map();
    for (const name of names) {
        if (!name.endsWith(".json"))
            continue;
        const path = join(durableAttemptsDir(), name);
        const fileSignature = stateSignature(path);
        const cached = archiveFiles.get(path);
        const entry = cached?.signature === fileSignature ? cached : {
            signature: fileSignature,
            meta: readPublishedAttempt(name.slice(0, -".json".length), true),
        };
        archiveFiles.set(path, entry);
        files.set(path, entry);
        if (entry.meta)
            metas.push(entry.meta);
    }
    archiveFiles = files;
    archiveListCache = { signature, metas, ids: new Set(metas.map((meta) => meta.id)) };
    return metas;
}
function publishedAttemptIds() {
    archivedAttempts();
    return archiveListCache.ids;
}
let visibleArchiveCache;
export function listArchivedAttempts() {
    const metas = archivedAttempts();
    const directory = durableSessionStateDir();
    const signature = `${directory}:${stateSignature(directory)}`;
    if (visibleArchiveCache?.metas === metas && visibleArchiveCache.signature === signature) {
        return visibleArchiveCache.visible;
    }
    let names;
    try {
        names = readdirSync(directory);
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
        names = [];
    }
    const sessions = new Set(names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)));
    const visible = metas.filter((meta) => !sessions.has(meta.sessionId) || !archiveSuperseded(meta));
    visibleArchiveCache = { metas, signature, visible };
    return visible;
}
export function hasArchivedAttemptForSession(sessionId) {
    return archivedAttempts().some((meta) => meta.sessionId === sessionId);
}
function statePath(sessionId) {
    if (!isSafeRunId(sessionId))
        throw new Error("Invalid session ID.");
    return join(durableSessionStateDir(), `${sessionId}.json`);
}
function stateSignature(path) {
    try {
        const stat = statSync(path);
        return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
        return "missing";
    }
}
export function parseArchivedSessionState(raw, sessionId) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return undefined;
    const record = parsed;
    if (record.version !== ARCHIVE_STATUS_VERSION)
        return undefined;
    if (record.sessionId !== sessionId)
        return undefined;
    if (!isSafeRunId(record.attemptId))
        return undefined;
    if (typeof record.status !== "string" || !NON_RESUMABLE_STATUSES.has(record.status))
        return undefined;
    if (typeof record.startedAt !== "number" || !Number.isFinite(record.startedAt))
        return undefined;
    return record;
}
const stateCache = new Map();
function readArchivedSessionState(sessionId) {
    if (!isSafeRunId(sessionId))
        return undefined;
    const path = statePath(sessionId);
    const signature = stateSignature(path);
    const cached = stateCache.get(path);
    if (cached && cached.signature === signature)
        return cached.state;
    let state;
    try {
        state = parseArchivedSessionState(readFileSync(path, "utf-8"), sessionId);
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
        state = undefined;
    }
    stateCache.set(path, { signature, state });
    return state;
}
function archiveSuperseded(meta) {
    const state = readArchivedSessionState(meta.sessionId);
    if (!state)
        return false;
    return state.attemptId !== meta.id && state.startedAt >= meta.startedAt;
}
export function recordArchiveStatusTombstone(meta) {
    if (!NON_RESUMABLE_STATUSES.has(meta.status))
        return false;
    if (!isSafeRunId(meta.sessionId) || !isSafeRunId(meta.id))
        return false;
    if (typeof meta.startedAt !== "number" || !Number.isFinite(meta.startedAt))
        return false;
    if (!hasArchivedAttemptForSession(meta.sessionId))
        return false;
    const existing = readArchivedSessionState(meta.sessionId);
    if (existing && existing.startedAt >= meta.startedAt)
        return true;
    const directory = durableSessionStateDir();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = statePath(meta.sessionId);
    const temp = join(directory, `.${randomBytes(8).toString("hex")}.tmp`);
    const record = {
        version: ARCHIVE_STATUS_VERSION,
        sessionId: meta.sessionId,
        attemptId: meta.id,
        status: meta.status,
        startedAt: meta.startedAt,
        at: Date.now(),
    };
    try {
        writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
        renameSync(temp, path);
    }
    catch (error) {
        try {
            unlinkSync(temp);
        }
        catch { }
        throw error;
    }
    return true;
}
function clearSupersededArchiveStatus(meta) {
    const state = readArchivedSessionState(meta.sessionId);
    if (!state)
        return;
    if (state.attemptId !== meta.id && state.startedAt > meta.startedAt)
        return;
    try {
        unlinkSync(statePath(meta.sessionId));
    }
    catch { }
}
