import { taskDeadline } from "./shared-operation-coordinator/src/task-lifetime.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTerminalStatus } from "./types.mjs";
let seq = 0;
const metaCache = new Map();
// Owned snapshots are process-resident. A cheap directory signature catches
// cross-process index changes before any cached IDs are reused.
const indexIdsCache = new Map();
const initializedIndexes = new Set();
const metaChangedListeners = new Set();
const sshListeners = new Map();
/** Managed SSH storage is private to a foreground owner, including across reloads. */
export function onSshMetaChanged(storage, listener) {
    const listeners = sshListeners.get(storage) ?? new Set();
    sshListeners.set(storage, listeners);
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
        if (!listeners.size && sshListeners.get(storage) === listeners)
            sshListeners.delete(storage);
    };
}
const registryIo = { fullDirectoryReads: 0, indexDirectoryReads: 0, metadataFileReads: 0, terminalMetadataFileReads: 0, indexRevisionChecks: 0 };
export const directRegistry = new AsyncLocalStorage();
export const isDirectTaskId = (id) => typeof id === "string" && id.startsWith("bg_direct_");
export function getRegistryIoMetrics() {
    return { ...registryIo };
}
export function resetRegistryIoMetrics() {
    registryIo.fullDirectoryReads = 0;
    registryIo.indexDirectoryReads = 0;
    registryIo.metadataFileReads = 0;
    registryIo.terminalMetadataFileReads = 0;
    registryIo.indexRevisionChecks = 0;
}
export function baseDir() {
    const direct = directRegistry.getStore();
    if (direct)
        return direct;
    const vitestPoolId = process.env.VITEST_POOL_ID;
    const directory = vitestPoolId && /^\d+$/.test(vitestPoolId)
        ? `pi-better-background-tasks-vitest-${vitestPoolId}`
        : "pi-better-background-tasks";
    return join(tmpdir(), directory);
}
export function tasksDir() {
    return join(baseDir(), "tasks");
}
export function taskDir(id) {
    return join(tasksDir(), id);
}
export function metaPathFor(id) {
    return join(taskDir(id), "meta.json");
}
export function logPathFor(id) {
    return join(taskDir(id), "output.log");
}
/**
 * Where a task keeps the generated sandbox profile it launched under.
 *
 * It lives beside the task's own log and metadata so it survives exactly as long
 * as the task does: a watch resumed in a later Pi session re-reads the profile it
 * started with instead of a profile some other session has since rewritten.
 */
export function sandboxProfilePathFor(id) {
    return join(taskDir(id), "sandbox.sb");
}
export function nextTaskId() {
    seq += 1;
    const prefix = directRegistry.getStore() ? "bg_direct" : "bg";
    return `${prefix}_${process.pid.toString(36)}_${Date.now().toString(36)}_${seq}`;
}
export function ensureTaskDir(id) {
    mkdirSync(taskDir(id), { recursive: true });
}
function replaceMetaFile(meta) {
    const path = metaPathFor(meta.id);
    const pending = `${path}.${randomUUID()}.tmp`;
    // A foreground can read this record while the daemon persists a receipt.
    try {
        writeFileSync(pending, JSON.stringify(meta, null, 2), { mode: 0o600, flag: "wx" });
        renameSync(pending, path);
    }
    catch (error) {
        try {
            rmSync(pending, { force: true });
        }
        catch { /* Preserve the write or rename error. */ }
        throw error;
    }
}
// A killed foreground must leave either the rollback point or the committed remote offset intact.
export function checkpointSshMeta(meta) {
    replaceMetaFile(meta);
    metaCache.delete(meta.id);
}
export function writeMeta(meta) {
    ensureTaskDir(meta.id);
    replaceMetaFile(meta);
    metaCache.set(meta.id, meta);
    indexMeta(meta);
    const storage = meta.remote?.managed && directRegistry.getStore();
    for (const listener of storage ? sshListeners.get(storage) ?? [] : metaChangedListeners) {
        try {
            listener(meta);
        }
        catch { /* best effort */ }
    }
}
export function onMetaChanged(listener) {
    metaChangedListeners.add(listener);
    return () => metaChangedListeners.delete(listener);
}
export function readMeta(id) {
    return inspectMeta(id).meta;
}
function errorText(error) {
    return error instanceof Error ? error.message : String(error);
}
/** Parsed JSON that lacks the identifying fields is corrupt, not a task. */
function metaShapeProblem(meta, id) {
    if (!meta || typeof meta !== "object" || Array.isArray(meta))
        return "not an object";
    const value = meta;
    if (value.id !== id)
        return `id ${JSON.stringify(value.id ?? null)} does not match ${JSON.stringify(id)}`;
    if (typeof value.status !== "string" || !value.status)
        return "missing status";
    if (typeof value.logPath !== "string" || !value.logPath)
        return "missing logPath";
    if (typeof value.startedAt !== "number" || !Number.isFinite(value.startedAt))
        return "missing startedAt";
    return undefined;
}
/**
 * Distinguish missing, unreadable, and healthy metadata. Callers must not treat
 * an unreadable file as proof that a task does not exist.
 */
export function inspectMeta(id) {
    if (directRegistry.getStore() && !/^bg_direct_[a-z0-9]+_[a-z0-9]+_\d+$/.test(id)) {
        return { id, found: false, readable: false };
    }
    const path = metaPathFor(id);
    try {
        registryIo.metadataFileReads += 1;
        const raw = readFileSync(path, "utf8");
        try {
            const meta = JSON.parse(raw);
            if (isTerminalStatus(meta.status))
                registryIo.terminalMetadataFileReads++;
            const invalid = metaShapeProblem(meta, id);
            if (invalid) {
                metaCache.delete(id);
                return { id, found: true, readable: false, error: `invalid metadata: ${invalid}` };
            }
            if (meta.status === "running")
                meta.deadlineAt = taskDeadline(meta.startedAt, meta.deadlineAt);
            metaCache.set(id, meta);
            return { id, meta, found: true, readable: true };
        }
        catch (error) {
            metaCache.delete(id);
            return { id, found: true, readable: false, error: `invalid JSON: ${errorText(error)}` };
        }
    }
    catch (error) {
        metaCache.delete(id);
        const code = error.code;
        if (code === "ENOENT") {
            try {
                statSync(taskDir(id));
                return { id, found: true, readable: false, error: "metadata file is missing" };
            }
            catch {
                return { id, found: false, readable: false };
            }
        }
        return { id, found: true, readable: false, error: errorText(error) };
    }
}
/** List every task directory, including unreadable metadata. */
export function listTaskRecords() {
    let ids;
    try {
        registryIo.fullDirectoryReads += 1;
        ids = readdirSync(tasksDir());
    }
    catch (error) {
        const code = error.code;
        if (code === "ENOENT")
            return { records: [] };
        return { records: [], indexError: errorText(error) };
    }
    return {
        records: ids.map((id) => inspectMeta(id)).sort((a, b) => {
            const aTime = a.meta?.startedAt ?? 0;
            const bTime = b.meta?.startedAt ?? 0;
            return bTime - aTime;
        }),
    };
}
export function removeMeta(meta) {
    try {
        rmSync(taskDir(meta.id), { recursive: true, force: true });
        metaCache.delete(meta.id);
        removeIndexEntry(originIndexDir(originOf(meta)), meta.id);
        removeIndexEntry(originActiveIndexDir(originOf(meta)), meta.id);
        removeIndexEntry(recentPath(originOf(meta)), meta.id);
        for (const listener of metaChangedListeners) {
            try {
                listener(meta);
            }
            catch { /* best effort */ }
        }
        return true;
    }
    catch {
        return false;
    }
}
export function listMetas() {
    let ids;
    try {
        registryIo.fullDirectoryReads += 1;
        ids = readdirSync(tasksDir());
    }
    catch {
        return [];
    }
    const liveIds = new Set(ids);
    for (const cachedId of metaCache.keys()) {
        if (!liveIds.has(cachedId))
            metaCache.delete(cachedId);
    }
    return ids
        .map(readMetaForSweep)
        .filter((meta) => meta !== undefined)
        .sort((a, b) => b.startedAt - a.startedAt);
}
export function listMetasForOrigin(origin) {
    const directory = originIndexDir(origin);
    ensureOriginIndex(origin, directory);
    return readIndexIds(directory)
        .map(readOwnedMeta)
        .filter((meta) => meta !== undefined && belongsToOrigin(meta, origin))
        .sort((a, b) => b.startedAt - a.startedAt);
}
/** Durable pending callbacks are independent of the Navigator's terminal retention. */
export function listPendingCallbackMetasForOrigin(origin) {
    const directory = join(baseDir(), 'by-origin-callback', originKey(origin));
    if (!initializedIndexes.has(directory)) {
        try {
            readFileSync(join(directory, '.initialized'));
        }
        catch {
            for (const meta of listMetasForOrigin(origin))
                if (pendingCallback(meta))
                    writeIndexEntry(directory, meta.id);
            mkdirSync(directory, { recursive: true });
            writeFileSync(join(directory, '.initialized'), '1');
        }
        initializedIndexes.add(directory);
    }
    return readIndexIds(directory).map(readOwnedMeta).filter((meta) => !!meta && belongsToOrigin(meta, origin) && pendingCallback(meta));
}
function pendingCallback(meta) { return isTerminalStatus(meta.status) && meta.status !== 'cancelled' && meta.callback !== false && !meta.callbackSentAt && !meta.callbackSuppressedAt; }
export function listActiveMetasForOrigin(origin) {
    const directory = originActiveIndexDir(origin);
    ensureOriginActiveIndex(origin, directory);
    return readIndexIds(directory)
        .map(readOwnedMeta)
        .filter((meta) => meta !== undefined && meta.status === "running" && belongsToOrigin(meta, origin))
        .sort((a, b) => b.startedAt - a.startedAt);
}
/** Passive shared-runtime query: no backfill, cache repair, or completed-history scan. */
export function observeMetasForOrigin(origin, activeOnly = true) {
    const directory = activeOnly ? originActiveIndexDir(origin) : originIndexDir(origin);
    let ids;
    registryIo.indexDirectoryReads++;
    try {
        ids = readdirSync(directory).filter(id => id !== ".initialized");
    }
    catch (error) {
        if (error.code === "ENOENT")
            return [];
        throw error;
    }
    return ids.map(id => {
        const record = inspectMeta(id);
        if (record.found && !record.meta)
            throw new Error(`Unverified background task ${id}: ${record.error}`);
        return record.meta;
    }).filter((meta) => !!meta && !!meta.callbackOrigin && belongsToOrigin(meta, origin)
        && (!activeOnly || meta.status === "running")).sort((a, b) => b.startedAt - a.startedAt);
}
const RECENT_LIMIT = 256;
const RECENT_MS = 30000;
function recentPath(origin) {
    return join(baseDir(), "by-origin-recent", originKey(origin));
}
function recentEntries(origin) {
    const directory = recentPath(origin);
    try {
        registryIo.indexDirectoryReads++;
        const entries = readdirSync(directory).filter(id => !id.startsWith(".")).flatMap(id => {
            try {
                registryIo.indexRevisionChecks++;
                return [{ id, observedAt: statSync(join(directory, id)).mtimeMs }];
            }
            catch (error) {
                if (error.code === "ENOENT")
                    return [];
                throw error;
            }
        }).sort((a, b) => b.observedAt - a.observedAt || b.id.localeCompare(a.id));
        return entries.filter(entry => Date.now() - entry.observedAt < RECENT_MS).slice(0, RECENT_LIMIT);
    }
    catch (error) {
        if (error.code === "ENOENT")
            return [];
        throw error;
    }
}
export function recentMetaDeadline(origin) {
    return recentEntries(origin).map(entry => entry.observedAt + RECENT_MS);
}
/** Read each task once, even when its active and recent pointers overlap. */
export function observeOriginActivity(origin, retained = [], exactId) {
    let active;
    let recent;
    if (exactId !== undefined) {
        if (!/^[A-Za-z0-9_-]+$/.test(exactId))
            throw new Error("Invalid Background task ID");
        registryIo.indexRevisionChecks += 2;
        const marker = statSync(join(recentPath(origin), exactId), { throwIfNoEntry: false });
        recent = marker && marker.mtimeMs + RECENT_MS > Date.now() ? [{ id: exactId, observedAt: marker.mtimeMs }] : [];
        active = statSync(join(originActiveIndexDir(origin), exactId), { throwIfNoEntry: false }) ? [exactId] : [];
    }
    else {
        registryIo.indexDirectoryReads++;
        try {
            active = readdirSync(originActiveIndexDir(origin)).filter(id => id !== ".initialized");
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw error;
            active = [];
        }
        recent = recentEntries(origin);
    }
    const deadlines = recent.map(entry => entry.observedAt + RECENT_MS);
    const recentIds = new Set(recent.map(entry => entry.id));
    const activeIds = new Set(active);
    const retainedIds = new Set(retained);
    const rows = [];
    for (const id of new Set([...active, ...recentIds, ...retained])) {
        const record = inspectMeta(id);
        if (record.found && !record.meta)
            throw new Error(`Unverified background task ${id}: ${record.error}`);
        const meta = record.meta;
        if (!meta || !belongsToOrigin(meta, origin) || meta.dismissedAt !== undefined)
            continue;
        const wasRetained = retainedIds.has(id) && meta.status !== "running" && (!meta.endedAt || meta.endedAt + RECENT_MS > Date.now());
        if (wasRetained && meta.endedAt)
            deadlines.push(meta.endedAt + RECENT_MS);
        if (wasRetained || recentIds.has(id) || (activeIds.has(id) && meta.callbackOrigin && meta.status === "running"))
            rows.push(meta);
    }
    return { rows, deadline: deadlines.length ? Math.min(...deadlines) : null };
}
/** Exact cooperative source identity; no metadata or historical enumeration. */
export function observationRevisionForOrigin(origin) {
    return observedIndexRevision(originKey(origin));
}
const absentOrigin = "missing;missing";
function observedIndexRevision(key) {
    const root = baseDir();
    return [join(root, "by-origin-active", key), join(root, "by-origin-recent", key)]
        .map(path => indexDirectorySignature(path, true)).join(";");
}
/** A missing origin directory cannot appear without changing its parent. Existing directories
 * still need exact checks because writes to their children do not change the parent's stamp. */
export function beginOriginIndexScan(previous) {
    const roots = observedIndexRevision("");
    const missing = new Set();
    const revisions = new Map();
    function revision(origin) {
        if (roots === absentOrigin)
            return absentOrigin;
        const key = originKey(origin);
        const cached = revisions.get(key);
        if (cached !== undefined)
            return cached;
        const stamp = previous?.roots === roots && previous.missing.has(key) ? absentOrigin : observedIndexRevision(key);
        if (stamp === absentOrigin)
            missing.add(key);
        revisions.set(key, stamp);
        return stamp;
    }
    return { state: { roots, missing }, revision };
}
/** Bounded cooperative writes, including results written before the first reader. */
export function observeRecentMetasForOrigin(origin) {
    return recentEntries(origin).map(entry => {
        const record = inspectMeta(entry.id);
        if (record.found && !record.meta)
            throw new Error(`Unverified background task ${entry.id}: ${record.error}`);
        return record.meta;
    }).filter((meta) => !!meta && belongsToOrigin(meta, origin) && meta.dismissedAt === undefined);
}
function readMetaForSweep(id) {
    const cached = metaCache.get(id);
    if (cached && isTerminalStatus(cached.status))
        return cached;
    return readMeta(id);
}
function readOwnedMeta(id) {
    return metaCache.get(id) ?? readMeta(id);
}
export function originOf(meta) {
    return meta.callbackOrigin ?? { cwd: meta.cwd };
}
export function belongsToOrigin(meta, origin) {
    const candidate = originOf(meta);
    if (candidate.cwd !== origin.cwd)
        return false;
    if (candidate.sessionId || origin.sessionId)
        return candidate.sessionId === origin.sessionId;
    return true;
}
function originIndexDir(origin) {
    return join(baseDir(), "by-origin", originKey(origin));
}
function originActiveIndexDir(origin) {
    return join(baseDir(), "by-origin-active", originKey(origin));
}
function originKey(origin) {
    return createHash("sha256")
        .update(origin.cwd)
        .update("\0")
        .update(origin.sessionId ?? "")
        .digest("hex")
        .slice(0, 24);
}
function indexMeta(meta) {
    try {
        const directory = originIndexDir(originOf(meta));
        writeIndexEntry(directory, meta.id);
        const callbackDirectory = join(baseDir(), 'by-origin-callback', originKey(originOf(meta)));
        if (pendingCallback(meta))
            writeIndexEntry(callbackDirectory, meta.id);
        else
            removeIndexEntry(callbackDirectory, meta.id);
        const activeDirectory = originActiveIndexDir(originOf(meta));
        if (meta.status === "running")
            writeIndexEntry(activeDirectory, meta.id);
        else
            removeIndexEntry(activeDirectory, meta.id);
        const origin = originOf(meta), recentDirectory = recentPath(origin);
        mkdirSync(recentDirectory, { recursive: true });
        // Independent pointers preserve concurrent writers; prune only this bounded
        // recent-write accelerator, never the authoritative metadata or history.
        const marker = join(recentDirectory, meta.id);
        // Refreshing a pointer cannot grow the directory. Keep the rename so other
        // processes still see the directory revision change on every update.
        if (!statSync(marker, { throwIfNoEntry: false })) {
            registryIo.indexDirectoryReads++;
            const candidates = readdirSync(recentDirectory).filter(id => !id.startsWith("."));
            const retained = new Set(recentEntries(origin).slice(0, RECENT_LIMIT - 1).map(entry => entry.id));
            for (const id of candidates)
                if (id !== meta.id && !retained.has(id))
                    removeIndexEntry(recentDirectory, id);
        }
        const temporary = join(recentDirectory, `.${meta.id}.${process.pid}.next`);
        writeFileSync(temporary, "");
        renameSync(temporary, marker);
    }
    catch {
        // Indexes are accelerators; meta.json remains authoritative.
    }
}
function ensureOriginIndex(origin, directory) {
    if (initializedIndexes.has(directory))
        return;
    try {
        readFileSync(join(directory, ".initialized"));
        initializedIndexes.add(directory);
        return;
    }
    catch {
        // Existing registries are backfilled once for each session origin.
    }
    indexIdsCache.delete(directory);
    const owned = listMetas().filter((meta) => belongsToOrigin(meta, origin));
    mkdirSync(directory, { recursive: true });
    for (const meta of owned)
        writeIndexEntry(directory, meta.id);
    writeFileSync(join(directory, ".initialized"), "1");
    initializedIndexes.add(directory);
}
function ensureOriginActiveIndex(origin, directory) {
    if (initializedIndexes.has(directory))
        return;
    try {
        readFileSync(join(directory, ".initialized"));
        initializedIndexes.add(directory);
        return;
    }
    catch {
        // Existing registries are backfilled once for this origin's active set.
    }
    indexIdsCache.delete(directory);
    const owned = listMetasForOrigin(origin).filter((meta) => meta.status === "running");
    mkdirSync(directory, { recursive: true });
    for (const meta of owned)
        writeIndexEntry(directory, meta.id);
    writeFileSync(join(directory, ".initialized"), "1");
    initializedIndexes.add(directory);
}
function readIndexIds(directory) {
    const signature = indexDirectorySignature(directory);
    const cached = indexIdsCache.get(directory);
    if (cached && cached.signature === signature)
        return [...cached.ids];
    try {
        registryIo.indexDirectoryReads += 1;
        const ids = new Set(readdirSync(directory).filter((id) => id !== ".initialized"));
        indexIdsCache.set(directory, { ids, signature: indexDirectorySignature(directory) });
        return [...ids];
    }
    catch {
        indexIdsCache.delete(directory);
        return [];
    }
}
function writeIndexEntry(directory, id) {
    mkdirSync(directory, { recursive: true });
    const cached = indexIdsCache.get(directory);
    const cacheWasCurrent = cached ? cached.signature === indexDirectorySignature(directory) : false;
    try {
        writeFileSync(join(directory, id), "", { flag: "wx" });
    }
    catch (error) {
        if (error.code !== "EEXIST")
            throw error;
    }
    if (cached && cacheWasCurrent) {
        cached.ids.add(id);
        cached.signature = indexDirectorySignature(directory);
    }
    else if (cached) {
        indexIdsCache.delete(directory);
    }
}
function removeIndexEntry(directory, id) {
    const cached = indexIdsCache.get(directory);
    const cacheWasCurrent = cached ? cached.signature === indexDirectorySignature(directory) : false;
    try {
        unlinkSync(join(directory, id));
    }
    catch { /* stale index entries are harmless */ }
    if (cached && cacheWasCurrent) {
        cached.ids.delete(id);
        cached.signature = indexDirectorySignature(directory);
    }
    else if (cached) {
        indexIdsCache.delete(directory);
    }
}
function indexDirectorySignature(directory, verifyAbsence = false) {
    registryIo.indexRevisionChecks += 1;
    try {
        const stat = statSync(directory, { bigint: true });
        return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(":");
    }
    catch (error) {
        if (verifyAbsence && error.code !== "ENOENT")
            throw error;
        return "missing";
    }
}
