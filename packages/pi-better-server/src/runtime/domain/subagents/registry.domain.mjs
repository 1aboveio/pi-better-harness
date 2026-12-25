// Generated fixed launch domain from packages/pi-better-subagents/registry.ts. Do not edit directly.
import { reclaimWorkspace } from "./isolated-workspace.domain.mjs";
import { retainResult } from "./retained-result.domain.mjs";
import { taskDeadline } from "./shared-operation-coordinator/src/task-lifetime.domain.mjs";
import { assignmentRetainsEvidence } from "./assignment-outcomes.domain.mjs";
import { processStartToken } from "./process-identity.mjs";
export { processStartToken } from "./process-identity.mjs";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { readFile, readdir } from "node:fs/promises";
import { setImmediate as yieldToIO } from "node:timers/promises";
import { tmpdir } from "node:os";
import { directStorage, sharedSubagentStorage, sharedTaskWorkspaceRoot } from "./session-store.domain.mjs";
import { basename, dirname, join } from "node:path";
import { processExists } from "./spawn.domain.mjs";
import { archiveCompletedAttempt, durableSessionsDir, listArchivedAttempts, readArchivedAttempt, recordArchiveStatusTombstone, retainedLogPath, } from "./session-store.domain.mjs";
import { failureIdentity, observeFailures, readFailureState } from "./shared-failure-observations.domain.mjs";
export function canExitFinalize(status) {
    return status === "running" || status === "orphaned" || status === "lost";
}
export function baseDir() {
    const direct = directStorage.getStore();
    if (direct)
        return direct;
    const shared = sharedSubagentStorage.getStore();
    if (shared)
        return join(shared, "subagents");
    return join(realpathSync(tmpdir()), "pi-better-subagents");
}
export function sessionsDir() {
    return durableSessionsDir();
}
export function taskWorkspaceDir(id) {
    if (!/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id))
        throw new Error("Invalid task workspace run ID.");
    const shared = sharedSubagentStorage.getStore();
    if (shared)
        return join(sharedTaskWorkspaceRoot(shared), id);
    return join(realpathSync(tmpdir()), "pi-better-subagent-workspaces", id);
}
export function runDir(id) {
    return join(baseDir(), "runs", id);
}
export function logPathFor(id) {
    return join(runDir(id), "output.log");
}
export function evidenceLogPath(id) {
    const live = logPathFor(id);
    if (existsSync(live) || existsSync(runDir(id)))
        return live;
    return retainedLogPath(id) ?? live;
}
export function promptPathFor(id) {
    return join(runDir(id), "prompt.md");
}
function metaPathFor(id) {
    return join(runDir(id), "meta.json");
}
export function parkRecordPath(id) {
    return join(runDir(id), "park.json");
}
function parseParkRecord(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return undefined;
    const record = value;
    if (record.version !== 1)
        return undefined;
    if (typeof record.waitId !== "string" || !record.waitId)
        return undefined;
    if (!Number.isSafeInteger(record.generation) || (record.generation ?? 0) < 1)
        return undefined;
    if (typeof record.attemptId !== "string" || !record.attemptId)
        return undefined;
    if (typeof record.parkedAt !== "number" || !Number.isFinite(record.parkedAt))
        return undefined;
    const phases = ["parking", "waiting", "ready", "resuming", "held", "consumed", "cancelled"];
    if (!phases.includes(record.phase))
        return undefined;
    return record;
}
export function writeParkRecord(id, record, options = {}) {
    if (!/^[A-Za-z0-9_-]+$/.test(id))
        throw new Error("Invalid run ID.");
    mkdirSync(runDir(id), { recursive: true });
    const path = parkRecordPath(id);
    const temp = join(dirname(path), `.park.${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    if (options.ifAbsent) {
        try {
            linkSync(temp, path);
        }
        catch (error) {
            if (error.code === "EEXIST")
                return;
            throw error;
        }
        finally {
            unlinkSync(temp);
        }
    }
    else
        renameSync(temp, path);
    const meta = readMeta(id);
    if (meta && (meta.park?.phase !== record.phase
        || meta.park?.heldReason !== record.heldReason
        || meta.park?.resumedBy !== record.resumedBy
        || meta.park?.resumeExitReconciledClaimId !== record.resumeExitReconciledClaimId)) {
        meta.park = record;
        writeMeta(meta);
    }
}
export function readParkRecord(id, listedMeta) {
    try {
        return parseParkRecord(JSON.parse(readFileSync(parkRecordPath(id), "utf-8")));
    }
    catch (error) {
        if (error.code !== "ENOENT")
            return undefined;
        return (listedMeta ?? readMeta(id))?.park;
    }
}
export function updateParkRecord(id, patch) {
    const current = readParkRecord(id);
    if (!current)
        return undefined;
    const next = { ...current, ...patch, updatedAt: Date.now() };
    writeParkRecord(id, next);
    return next;
}
export function isPendingPark(record) {
    return record.phase !== "consumed" && record.phase !== "cancelled";
}
export function listPendingParkedRuns(metas = listMetas(), purpose) {
    return listParkRecordCandidates(metas, isPendingPark, purpose);
}
export function listParkRecordCandidates(metas = listMetas(), include, purpose) {
    const runs = join(baseDir(), "runs");
    let volatileIds;
    try {
        volatileIds = new Set(readdirSync(runs));
    }
    catch (error) {
        if (error.code === "ENOENT")
            volatileIds = new Set();
    }
    const parked = [];
    for (const meta of metas) {
        let record = meta.park;
        if (!volatileIds || volatileIds.has(meta.id)) {
            if (!record && !existsSync(join(runs, meta.id, "park.json")))
                continue;
            record = readParkRecord(meta.id, meta) ?? (purpose === "cleanup" ? meta.park : undefined);
        }
        if (record && (!include || include(record)))
            parked.push({ ...meta, park: record });
    }
    return parked;
}
export async function* scanParkRecords(metas = listMetas(), include) {
    const runs = join(baseDir(), "runs");
    const volatileIds = await readdir(runs).then(ids => new Set(ids), (error) => error.code === "ENOENT" ? new Set() : undefined);
    const batchSize = 32;
    for (let offset = 0; offset < metas.length; offset += batchSize) {
        const batch = await Promise.all(metas.slice(offset, offset + batchSize).map(async (meta) => {
            let record = meta.park;
            if (!volatileIds || volatileIds.has(meta.id)) {
                try {
                    record = parseParkRecord(JSON.parse(await readFile(join(runs, meta.id, "park.json"), "utf-8")));
                }
                catch (error) {
                    if (error.code !== "ENOENT")
                        return;
                }
            }
            if (record && (!include || include(record)))
                return { meta, record };
        }));
        for (const entry of batch)
            if (entry)
                yield entry;
        if (offset + batchSize < metas.length)
            await yieldToIO();
    }
}
export const ABANDONED_LAUNCH_GRACE_MS = 60 * 60 * 1000;
export function taskRuntimeProvenancePath(id) {
    if (!/^[A-Za-z0-9_-]+$/.test(id))
        throw new Error("Invalid run ID.");
    return join(baseDir(), "task-runtime", `${id}.json`);
}
export function recordTaskRuntimeProvenance(id) {
    const path = taskRuntimeProvenancePath(id);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ version: 1, id }), { mode: 0o600 });
}
export function removeRunDirectory(id) {
    const meta = readMeta(id);
    if (meta && assignmentRetainsEvidence(meta))
        throw new Error("Assignment outcome or uncertain writer still retains this run's evidence.");
    rmSync(runDir(id), { recursive: true, force: true });
    removeTaskRuntimeProvenance(id);
}
export function discardFailedLaunch(id, prepared = {}) {
    try {
        removeRunDirectory(id);
    }
    catch { }
    const remove = (path) => { try {
        rmSync(path, { recursive: true, force: true });
    }
    catch { } };
    if (prepared.sessionDir && prepared.sessionDir === join(sessionsDir(), id))
        remove(prepared.sessionDir);
    if (prepared.workspaceDir && /^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id) && prepared.workspaceDir === taskWorkspaceDir(id))
        remove(prepared.workspaceDir);
    if (prepared.scratch)
        remove(prepared.scratch);
}
export function removeTaskRuntimeProvenance(id) {
    try {
        rmSync(taskRuntimeProvenancePath(id), { force: true });
    }
    catch { }
}
export function orphanedTaskRuntimeProvenance() {
    let names;
    try {
        names = readdirSync(join(baseDir(), "task-runtime"));
    }
    catch {
        return [];
    }
    return names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5))
        .filter((id) => { try {
        statSync(runDir(id));
        return false;
    }
    catch (error) {
        return error.code === "ENOENT";
    } });
}
export function taskRuntimeTrust(id) {
    let raw;
    try {
        raw = readFileSync(taskRuntimeProvenancePath(id), "utf-8");
    }
    catch (error) {
        return error.code === "ENOENT" ? "unconfined" : "unknown";
    }
    let record;
    try {
        record = JSON.parse(raw);
    }
    catch {
        return "unconfined";
    }
    if (!record || typeof record !== "object" || record.id !== id)
        return "unconfined";
    const inspected = inspectRunMeta(id);
    if (inspected.kind !== "ok")
        return "unknown";
    return inspected.meta.taskRuntime === true ? "trusted" : "unconfined";
}
function launchRecordPath(id) {
    return join(runDir(id), ".launch.json");
}
function launchFromSource(source) {
    const name = typeof source.name === "string" && source.name.length > 0 ? source.name : undefined;
    const catalogKnown = Object.prototype.hasOwnProperty.call(source, "catalog") && source.catalog !== undefined;
    return { name, catalogKnown, catalog: catalogKnown ? source.catalog : undefined };
}
function serializeLaunch(record) {
    const payload = {};
    if (record.name !== undefined)
        payload.name = record.name;
    if (record.catalogKnown)
        payload.catalog = record.catalog ?? null;
    return JSON.stringify(payload);
}
function parseLaunch(raw, id) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch (error) {
        if (error instanceof SyntaxError)
            throw new Error(`Unreadable launch record for ${id}`);
        throw error;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Unreadable launch record for ${id}`);
    }
    return launchFromSource(parsed);
}
function readCommittedMetaLaunch(id) {
    let raw;
    try {
        raw = readFileSync(metaPathFor(id), "utf-8");
    }
    catch (error) {
        if (errnoOf(error) === "ENOENT")
            return undefined;
        throw error;
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return undefined;
        return launchFromSource(parsed);
    }
    catch (error) {
        if (error instanceof SyntaxError)
            return undefined;
        throw error;
    }
}
function applyLaunchRecord(meta, record) {
    if (record.name !== undefined)
        meta.name = record.name;
    else
        delete meta.name;
    if (record.catalogKnown)
        meta.catalog = record.catalog;
    else
        delete meta.catalog;
}
function publishImmutable(target, contents) {
    try {
        statSync(target);
        return;
    }
    catch (error) {
        if (errnoOf(error) !== "ENOENT")
            throw error;
    }
    const temp = join(dirname(target), `.immutable.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openSync(temp, "wx");
    try {
        writeFileSync(fd, contents);
        fsyncSync(fd);
    }
    catch (error) {
        try {
            closeSync(fd);
        }
        catch (closeError) {
            if (errnoOf(closeError) !== "EBADF")
                throw closeError;
        }
        try {
            unlinkSync(temp);
        }
        catch (cleanup) {
            if (errnoOf(cleanup) !== "ENOENT")
                throw cleanup;
        }
        throw error;
    }
    closeSync(fd);
    try {
        linkSync(temp, target);
    }
    catch (error) {
        try {
            unlinkSync(temp);
        }
        catch (cleanup) {
            if (errnoOf(cleanup) !== "ENOENT")
                throw cleanup;
        }
        if (errnoOf(error) !== "EEXIST")
            throw error;
        return;
    }
    try {
        unlinkSync(temp);
    }
    catch (error) {
        if (errnoOf(error) !== "ENOENT")
            throw error;
    }
}
function readOptionalUtf8(target) {
    try {
        return readFileSync(target, "utf-8");
    }
    catch (error) {
        if (errnoOf(error) === "ENOENT")
            return undefined;
        throw error;
    }
}
function applyFrozenLaunch(meta) {
    const path = launchRecordPath(meta.id);
    let raw = readOptionalUtf8(path);
    if (raw === undefined) {
        const committed = readCommittedMetaLaunch(meta.id) ?? launchFromSource(meta);
        publishImmutable(path, serializeLaunch(committed));
        raw = readOptionalUtf8(path);
        if (raw === undefined)
            throw new Error(`Missing launch record for ${meta.id}`);
    }
    applyLaunchRecord(meta, parseLaunch(raw, meta.id));
}
const META_LOCK_WAIT_MS = 5_000;
const UNPARSABLE_LOCK_GRACE_MS = 1_000;
const nodeRequire = createRequire(import.meta.url);
const lockPause = new Int32Array(new SharedArrayBuffer(4));
const sqliteWarningFilter = Symbol.for("pi-better-subagents.sqlite-warning-filter");
class MetadataLockLost extends Error {
    constructor() {
        super("metadata lock lost");
        this.name = "MetadataLockLost";
    }
}
function errnoOf(error) {
    return error.code;
}
function sleepMs(ms) {
    Atomics.wait(lockPause, 0, 0, ms);
}
function lockTimeout(id) {
    return new Error(`Timed out writing metadata for ${id}`);
}
export function isRunStorageBusy(error) {
    return error?.code === "store-busy"
        || (error instanceof Error && error.message.startsWith("Timed out writing metadata for "))
        || isSqliteBusy(error);
}
let ownStartKnown = false;
let ownStartCache;
const foreignStartCache = new Map();
function ownStartToken() {
    if (ownStartKnown)
        return ownStartCache;
    ownStartCache = processStartToken(process.pid);
    ownStartKnown = true;
    return ownStartCache;
}
function cachedStartToken(pid) {
    const now = Date.now();
    const hit = foreignStartCache.get(pid);
    if (hit && now - hit.at < 200)
        return hit.token;
    const token = processStartToken(pid);
    foreignStartCache.set(pid, { token, at: now });
    return token;
}
function makeOwner() {
    return { pid: process.pid, token: randomBytes(16).toString("hex"), start: ownStartToken() };
}
function serializeOwner(owner) {
    return JSON.stringify({ pid: owner.pid, token: owner.token, start: owner.start ?? null });
}
function parseOwner(raw) {
    const trimmed = raw.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
        const pid = Number(trimmed);
        return Number.isSafeInteger(pid) ? { pid, token: "" } : undefined;
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object")
            return undefined;
        if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0)
            return undefined;
        if (typeof parsed.token !== "string")
            return undefined;
        const start = typeof parsed.start === "string" && parsed.start.length > 0 ? parsed.start : undefined;
        return { pid: parsed.pid, token: parsed.token, start };
    }
    catch {
        return undefined;
    }
}
function ownerIsLive(owner) {
    if (owner.pid === process.pid)
        return true;
    if (!processExists(owner.pid))
        return false;
    if (!owner.start)
        return true;
    const current = cachedStartToken(owner.pid);
    if (!current)
        return true;
    return current === owner.start;
}
function isStaleLock(lockPath, raw) {
    const owner = parseOwner(raw);
    if (!owner) {
        try {
            return Date.now() - statSync(lockPath).mtimeMs > UNPARSABLE_LOCK_GRACE_MS;
        }
        catch (error) {
            if (errnoOf(error) === "ENOENT")
                return false;
            throw error;
        }
    }
    return !ownerIsLive(owner);
}
function restoreDisplacedLock(grave, lockPath) {
    try {
        linkSync(grave, lockPath);
    }
    catch (error) {
        if (errnoOf(error) !== "EEXIST")
            throw error;
        let displaced;
        try {
            displaced = readFileSync(grave, "utf-8");
        }
        catch (readError) {
            if (errnoOf(readError) === "ENOENT")
                return;
            throw readError;
        }
        if (!isStaleLock(grave, displaced))
            return;
        try {
            unlinkSync(grave);
        }
        catch (cleanup) {
            if (errnoOf(cleanup) !== "ENOENT")
                throw cleanup;
        }
        return;
    }
    try {
        unlinkSync(grave);
    }
    catch (error) {
        if (errnoOf(error) !== "ENOENT")
            throw error;
    }
}
function removeLockIf(lockPath, predicate) {
    let observed;
    try {
        observed = readFileSync(lockPath, "utf-8");
    }
    catch (error) {
        if (errnoOf(error) === "ENOENT")
            return;
        throw error;
    }
    if (!predicate(observed, lockPath))
        return;
    const grave = join(dirname(lockPath), `.meta.lock.${randomBytes(8).toString("hex")}.displaced`);
    try {
        renameSync(lockPath, grave);
    }
    catch (error) {
        if (errnoOf(error) === "ENOENT")
            return;
        throw error;
    }
    let moved;
    try {
        moved = readFileSync(grave, "utf-8");
    }
    catch (error) {
        let restoreError;
        try {
            restoreDisplacedLock(grave, lockPath);
        }
        catch (restore) {
            restoreError = restore;
        }
        if (restoreError)
            throw restoreError;
        throw error;
    }
    if (moved === observed && predicate(moved, grave)) {
        try {
            unlinkSync(grave);
        }
        catch (error) {
            if (errnoOf(error) !== "ENOENT")
                throw error;
        }
        return;
    }
    restoreDisplacedLock(grave, lockPath);
}
function lockPayloadMatches(lockPath, payload) {
    try {
        return readFileSync(lockPath, "utf-8") === payload;
    }
    catch (error) {
        if (errnoOf(error) === "ENOENT")
            return false;
        throw error;
    }
}
let databaseSyncCtor;
function databaseSync() {
    if (databaseSyncCtor !== undefined)
        return databaseSyncCtor;
    installSqliteWarningFilter();
    try {
        const loaded = nodeRequire("node:sqlite");
        databaseSyncCtor = loaded.DatabaseSync ?? null;
    }
    catch (error) {
        const code = errnoOf(error);
        const message = error instanceof Error ? error.message : String(error);
        const missing = code === "ERR_UNKNOWN_BUILTIN_MODULE"
            || message.includes("Cannot find package")
            || message.includes("Cannot find module")
            || message.includes("No such built-in module");
        if (!missing)
            throw error;
        databaseSyncCtor = null;
    }
    return databaseSyncCtor;
}
function installSqliteWarningFilter() {
    const marked = process;
    if (marked[sqliteWarningFilter])
        return;
    marked[sqliteWarningFilter] = true;
    const emit = process.emitWarning.bind(process);
    process.emitWarning = ((warning, ...args) => {
        const message = typeof warning === "string"
            ? warning
            : warning?.message;
        if (typeof message === "string" && message.includes("SQLite is an experimental feature"))
            return;
        return emit(warning, ...args);
    });
}
function isSqliteBusy(error) {
    const message = error instanceof Error ? error.message : String(error);
    return /database is locked|SQLITE_BUSY/i.test(message);
}
function acquireProcessLock(directory) {
    const Ctor = databaseSync();
    if (!Ctor)
        return () => { };
    const db = new Ctor(join(directory, ".meta.lock.sqlite"));
    try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.exec("BEGIN IMMEDIATE");
    }
    catch (error) {
        try {
            db.close();
        }
        catch (closeError) {
            if (!isSqliteBusy(error))
                throw closeError;
        }
        if (isSqliteBusy(error))
            throw lockTimeout(directory);
        throw error;
    }
    return () => {
        let rollbackError;
        try {
            db.exec("ROLLBACK");
        }
        catch (error) {
            rollbackError = error;
        }
        try {
            db.close();
        }
        catch (error) {
            if (!rollbackError)
                throw error;
        }
        if (rollbackError)
            throw rollbackError;
    };
}
function takeToken(lockPath, payload, deadline, id) {
    for (;;) {
        const creating = join(dirname(lockPath), `.meta.lock.${randomBytes(8).toString("hex")}.creating`);
        writeFileSync(creating, payload, { flag: "wx" });
        try {
            linkSync(creating, lockPath);
        }
        catch (error) {
            const code = errnoOf(error);
            try {
                unlinkSync(creating);
            }
            catch (cleanup) {
                if (errnoOf(cleanup) !== "ENOENT")
                    throw cleanup;
            }
            if (code !== "EEXIST")
                throw error;
            removeLockIf(lockPath, (raw, path) => isStaleLock(path, raw));
            if (Date.now() > deadline)
                throw lockTimeout(id);
            sleepMs(5);
            continue;
        }
        try {
            unlinkSync(creating);
        }
        catch (error) {
            if (errnoOf(error) !== "ENOENT")
                throw error;
        }
        return;
    }
}
function withRunMetaLock(id, body) {
    const directory = runDir(id);
    let releaseProcessLock;
    try {
        releaseProcessLock = acquireProcessLock(directory);
    }
    catch (error) {
        if (isSqliteBusy(error) || (error instanceof Error && error.message === `Timed out writing metadata for ${directory}`)) {
            throw lockTimeout(id);
        }
        throw error;
    }
    try {
        const lockPath = join(directory, ".meta.lock");
        const payload = serializeOwner(makeOwner());
        const deadline = Date.now() + META_LOCK_WAIT_MS;
        for (;;) {
            let ownsLock = false;
            try {
                takeToken(lockPath, payload, deadline, id);
                ownsLock = true;
                const owns = () => {
                    if (!ownsLock)
                        return false;
                    if (!lockPayloadMatches(lockPath, payload)) {
                        ownsLock = false;
                        return false;
                    }
                    return true;
                };
                if (!owns())
                    continue;
                body(owns);
                return;
            }
            catch (error) {
                if (error instanceof MetadataLockLost) {
                    ownsLock = false;
                    if (Date.now() > deadline)
                        throw lockTimeout(id);
                    continue;
                }
                throw error;
            }
            finally {
                if (ownsLock)
                    removeLockIf(lockPath, (raw) => raw === payload);
            }
        }
    }
    finally {
        releaseProcessLock();
    }
}
function writeMetaFile(meta) {
    applyFrozenLaunch(meta);
    const target = metaPathFor(meta.id);
    const json = JSON.stringify(meta, null, 2);
    if (process.platform === "win32") {
        writeFileSync(target, json);
        return;
    }
    const temp = join(runDir(meta.id), `.meta.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openSync(temp, "wx");
    try {
        writeFileSync(fd, json);
        fsyncSync(fd);
    }
    catch (error) {
        try {
            closeSync(fd);
        }
        catch (closeError) {
            if (errnoOf(closeError) !== "EBADF")
                throw closeError;
        }
        try {
            unlinkSync(temp);
        }
        catch (cleanup) {
            if (errnoOf(cleanup) !== "ENOENT")
                throw cleanup;
        }
        throw error;
    }
    closeSync(fd);
    try {
        renameSync(temp, target);
    }
    catch (error) {
        try {
            unlinkSync(temp);
        }
        catch (cleanup) {
            if (errnoOf(cleanup) !== "ENOENT")
                throw cleanup;
        }
        throw error;
    }
}
let seq = 0;
const metaCache = new Map();
let metaWriteBarrier;
export function setMetaWriteBarrierForTests(barrier) {
    metaWriteBarrier = barrier;
}
const indexIdsCache = new Map();
const initializedIndexes = new Set();
const unindexedChildren = new Map();
const metaChangedListeners = new Set();
const registryIo = { fullDirectoryReads: 0, indexDirectoryReads: 0, metadataFileReads: 0, indexRevisionChecks: 0 };
export function getRegistryIoMetrics() {
    return { ...registryIo };
}
export function resetRegistryIoMetrics() {
    registryIo.fullDirectoryReads = 0;
    registryIo.indexDirectoryReads = 0;
    registryIo.metadataFileReads = 0;
    registryIo.indexRevisionChecks = 0;
}
export function nextRunId() {
    seq += 1;
    return `sa_${Date.now().toString(36)}_${seq}`;
}
const ARCHIVE_OPERATION = "durable-archive";
export function observeArchivePublication(id, error) {
    try {
        if (!/^[A-Za-z0-9_-]+$/.test(id))
            return;
        const path = join(runDir(id), "failures.jsonl");
        const key = failureIdentity(ARCHIVE_OPERATION);
        const open = readFailureState(path).observations[key];
        const at = Date.now();
        if (error === undefined) {
            if (!open || open.status !== "unresolved")
                return;
            observeFailures(path, [{
                    id: `archive-published:${id}:${at}`,
                    operation: ARCHIVE_OPERATION,
                    kind: "recovered",
                    at,
                    incidents: [open.id],
                    summary: "the compact durable continuation record was published",
                }]);
            return;
        }
        if (open && open.status === "unresolved")
            return;
        const detail = error instanceof Error ? error.message : String(error);
        observeFailures(path, [{
                id: `archive-failed:${id}:${at}`,
                operation: ARCHIVE_OPERATION,
                kind: "failure",
                at,
                category: "storage",
                summary: `durable continuation record could not be published (${detail}); this attempt's log and recipe are retained until it is`,
                evidence: `compact record for ${id}`,
            }]);
    }
    catch { }
}
export function writeMeta(meta, options = {}) {
    if (options.patch) {
        const current = readMeta(meta.id);
        if (!current)
            return;
        if (!existsSync(runDir(meta.id)) && !options.patch(current))
            return;
    }
    mkdirSync(runDir(meta.id), { recursive: true });
    let written = false;
    withRunMetaLock(meta.id, (owns) => {
        if (options.ifAbsent && existsSync(metaPathFor(meta.id)))
            return;
        if (options.patch) {
            const current = readMeta(meta.id);
            if (!current)
                return;
            const patch = options.patch(current);
            if (!patch)
                return;
            meta = { ...current, ...patch, id: meta.id };
        }
        metaWriteBarrier?.();
        if (!owns())
            throw new MetadataLockLost();
        writeMetaFile(meta);
        metaCache.set(meta.id, meta);
        indexMeta(meta);
        if (meta.status === "completed") {
            try {
                if (archiveCompletedAttempt(meta))
                    observeArchivePublication(meta.id);
            }
            catch (error) {
                observeArchivePublication(meta.id, error);
            }
        }
        owns();
        written = true;
    });
    if (options.patch && !written)
        return undefined;
    for (const listener of metaChangedListeners) {
        try {
            listener(meta);
        }
        catch { }
    }
    return written ? meta : undefined;
}
export function onMetaChanged(listener) {
    metaChangedListeners.add(listener);
    return () => metaChangedListeners.delete(listener);
}
export function notifyRunRemoved(id, meta = metaCache.get(id)) {
    unindexedChildren.delete(id);
    metaCache.delete(id);
    for (const listener of metaChangedListeners) {
        try {
            listener(meta);
        }
        catch { }
    }
}
function restoreTaskDeadline(meta) {
    if (meta.status !== "running" && meta.status !== "orphaned")
        return;
    meta.timing ??= { graceMs: 0 };
    meta.timing.ceilingAt = taskDeadline(meta.startedAt, meta.timing.ceilingAt);
}
export function readMeta(id) {
    try {
        registryIo.metadataFileReads += 1;
        const meta = JSON.parse(readFileSync(metaPathFor(id), "utf-8"));
        restoreTaskDeadline(meta);
        metaCache.set(id, meta);
        return meta;
    }
    catch (error) {
        metaCache.delete(id);
        if (error.code !== "ENOENT")
            return undefined;
        const archived = readArchivedAttempt(id);
        if (archived)
            metaCache.set(id, archived);
        return archived;
    }
}
export function removeMetaArtifacts(meta, options = {}) {
    try {
        if (assignmentRetainsEvidence(meta))
            throw new Error("Assignment outcome or uncertain writer still retains this run's evidence.");
        const scratch = meta.taskRuntime && meta.taskScratch && dirname(meta.taskScratch) === realpathSync(tmpdir()) &&
            /^pi-task-scratch-[a-z0-9]{6}$/i.test(basename(meta.taskScratch)) ? meta.taskScratch : undefined;
        if (meta.purpose === "supervision" || meta.timing?.stopReason || meta.recipe?.workspace || scratch) {
            retainResult(meta, logPathFor(meta.id), scratch);
        }
        const workspace = meta.recipe?.workspace;
        if (workspace)
            reclaimWorkspace(workspace, meta.id);
        recordArchiveStatusTombstone(meta);
        removeRunDirectory(meta.id);
        if (!workspace && !meta.timing?.stopReason && !options.keepWorkspace
            && meta.taskRuntime && /^sa_[a-z0-9]+_[a-z0-9]+$/i.test(meta.id) && meta.cwd === taskWorkspaceDir(meta.id)) {
            rmSync(taskWorkspaceDir(meta.id), { recursive: true, force: true });
        }
        if (scratch) {
            rmSync(scratch, { recursive: true, force: true });
        }
        removeIndexEntry(join(baseDir(), "by-parent", String(meta.spawnPid)), meta.id);
        removeIndexEntry(join(baseDir(), "by-parent-active", String(meta.spawnPid)), meta.id);
        removeIndexEntry(join(baseDir(), "by-origin", originKey(originOf(meta))), meta.id);
        notifyRunRemoved(meta.id, meta);
        return true;
    }
    catch (error) {
        options.errors?.push(meta.cwd + ": " + String(error));
        return false;
    }
}
export function listMetas(options = {}) {
    let ids = [];
    try {
        registryIo.fullDirectoryReads += 1;
        ids = readdirSync(join(baseDir(), "runs"));
    }
    catch {
        ids = [];
    }
    const seen = new Set();
    const metas = [];
    for (const id of ids) {
        seen.add(id);
        const meta = readMetaForSweep(id);
        if (!meta)
            continue;
        metas.push(meta);
    }
    for (const meta of options.includeArchived === false ? [] : listArchivedAttempts()) {
        if (seen.has(meta.id))
            continue;
        seen.add(meta.id);
        metas.push(meta);
    }
    return metas.sort((a, b) => b.startedAt - a.startedAt);
}
export function runMetaShapeProblem(meta, id) {
    if (!meta || typeof meta !== "object" || Array.isArray(meta))
        return "not an object";
    const value = meta;
    if (value.id !== id)
        return `id ${JSON.stringify(value.id ?? null)} does not match ${JSON.stringify(id)}`;
    if (typeof value.status !== "string" || !value.status)
        return "missing status";
    if (typeof value.startedAt !== "number" || !Number.isFinite(value.startedAt))
        return "missing startedAt";
    return undefined;
}
function launchAttemptClaimPath(id) {
    return join(runDir(id), ".launch-attempt.json");
}
export function recordLaunchAttempt(id) {
    const claim = { version: 1, id, pid: process.pid, at: Date.now() };
    const start = processStartToken(process.pid);
    if (start)
        claim.start = start;
    writeFileSync(launchAttemptClaimPath(id), JSON.stringify(claim), { mode: 0o600 });
}
export function clearLaunchAttempt(id) {
    try {
        unlinkSync(launchAttemptClaimPath(id));
    }
    catch { }
}
function launchAttemptClaimIsLive(id) {
    let raw;
    try {
        raw = readFileSync(launchAttemptClaimPath(id), "utf-8");
    }
    catch (error) {
        return errnoOf(error) !== "ENOENT";
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return true;
    }
    if (!parsed || typeof parsed !== "object")
        return true;
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
        return true;
    if (!processExists(pid))
        return false;
    const start = parsed.start;
    if (typeof start !== "string" || start.length === 0)
        return true;
    const current = cachedStartToken(pid);
    return current === undefined || current === start;
}
export function launchAttemptInProgress(id) {
    if (!/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id))
        return false;
    return launchAttemptClaimIsLive(id);
}
export function abandonedLaunchRecord(id) {
    if (!/^sa_[a-z0-9]+_[a-z0-9]+$/i.test(id))
        return undefined;
    let mtimeMs;
    try {
        mtimeMs = statSync(runDir(id)).mtimeMs;
    }
    catch {
        return undefined;
    }
    if (!existsSync(promptPathFor(id)) && !existsSync(join(runDir(id), "control")))
        return undefined;
    if (launchAttemptClaimIsLive(id))
        return undefined;
    try {
        statSync(metaPathFor(id));
        return undefined;
    }
    catch (error) {
        if (errnoOf(error) !== "ENOENT")
            return undefined;
    }
    try {
        statSync(logPathFor(id));
        return undefined;
    }
    catch (error) {
        if (errnoOf(error) !== "ENOENT")
            return undefined;
    }
    return { id, mtimeMs };
}
export function purgeAbandonedLaunch(id) {
    if (!abandonedLaunchRecord(id))
        return "not-debris";
    let outcome = "retained";
    try {
        withRunMetaLock(id, (owns) => {
            if (!owns())
                throw new MetadataLockLost();
            if (!abandonedLaunchRecord(id)) {
                outcome = "not-debris";
                return;
            }
            discardFailedLaunch(id, { sessionDir: join(sessionsDir(), id), workspaceDir: taskWorkspaceDir(id) });
            outcome = "purged";
        });
    }
    catch {
        return abandonedLaunchRecord(id) ? "retained" : "not-debris";
    }
    if (outcome === "purged") {
        try {
            statSync(runDir(id));
            outcome = "retained";
        }
        catch (error) {
            if (errnoOf(error) !== "ENOENT")
                outcome = "retained";
        }
    }
    return outcome;
}
export function inspectRunMeta(id) {
    let raw;
    try {
        registryIo.metadataFileReads += 1;
        raw = readFileSync(metaPathFor(id), "utf-8");
    }
    catch (error) {
        metaCache.delete(id);
        const code = error.code;
        if (code === "ENOENT") {
            try {
                statSync(runDir(id));
                return { kind: "unreadable", detail: "metadata file is missing; the run directory and its evidence are retained" };
            }
            catch {
                const archived = readArchivedAttempt(id);
                return archived ? { kind: "ok", meta: archived } : { kind: "missing" };
            }
        }
        return { kind: "unreadable", detail: error instanceof Error ? error.message : String(error) };
    }
    let meta;
    try {
        meta = JSON.parse(raw);
    }
    catch (error) {
        metaCache.delete(id);
        return { kind: "unreadable", detail: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
    }
    const invalid = runMetaShapeProblem(meta, id);
    if (invalid) {
        metaCache.delete(id);
        return { kind: "unreadable", detail: `invalid metadata: ${invalid}` };
    }
    restoreTaskDeadline(meta);
    metaCache.set(id, meta);
    return { kind: "ok", meta };
}
export function listRunRecords() {
    let ids = [];
    try {
        registryIo.fullDirectoryReads += 1;
        ids = readdirSync(join(baseDir(), "runs"));
    }
    catch (error) {
        const code = error.code;
        if (code !== "ENOENT")
            return { metas: [], unreadable: [], abandoned: [], indexError: error instanceof Error ? error.message : String(error) };
    }
    const metas = [];
    const unreadable = [];
    const abandoned = [];
    for (const id of ids) {
        const cached = metaCache.get(id);
        if (cached && cached.status !== "running" && cached.status !== "orphaned") {
            metas.push(cached);
            continue;
        }
        const inspected = inspectRunMeta(id);
        if (inspected.kind === "ok")
            metas.push(inspected.meta);
        else if (inspected.kind === "unreadable") {
            if (abandonedLaunchRecord(id))
                abandoned.push(id);
            else
                unreadable.push({ id, detail: inspected.detail });
        }
    }
    const volatileIds = new Set(ids);
    for (const archived of listArchivedAttempts()) {
        if (!volatileIds.has(archived.id))
            metas.push(archived);
    }
    metas.sort((a, b) => b.startedAt - a.startedAt);
    return { metas, unreadable, abandoned };
}
export function listMetasForParent(parentPid) {
    const directory = join(baseDir(), "by-parent", String(parentPid));
    ensureIndex(directory, (meta) => meta.spawnPid === parentPid);
    return readIndexedMetas(directory).filter((meta) => meta.spawnPid === parentPid);
}
export function shutdownChildIds() {
    const root = baseDir();
    const ids = new Set(readIndexIds(join(root, "by-parent-active", String(process.pid))));
    for (const [id, directory] of unindexedChildren) {
        if (directory === root)
            ids.add(id);
    }
    return ids;
}
export function listActiveMetasForParent(parentPid) {
    const directory = join(baseDir(), "by-parent-active", String(parentPid));
    ensureActiveParentIndex(directory, parentPid);
    return readIndexedMetas(directory)
        .filter((meta) => meta.spawnPid === parentPid && isActiveStatus(meta.status));
}
export function listMetasForOrigin(origin) {
    const directory = join(baseDir(), "by-origin", originKey(origin));
    ensureIndex(directory, (meta) => belongsToOrigin(meta, origin));
    return readIndexedMetas(directory).filter((meta) => belongsToOrigin(meta, origin));
}
function readMetaForSweep(id) {
    const cached = metaCache.get(id);
    if (cached && cached.status !== "running" && cached.status !== "orphaned")
        return cached;
    return readMeta(id);
}
function readIndexedMetas(directory) {
    return readIndexIds(directory)
        .map((id) => metaCache.get(id) ?? readMeta(id))
        .filter((meta) => meta !== undefined)
        .sort((a, b) => b.startedAt - a.startedAt);
}
function indexMeta(meta) {
    try {
        const root = baseDir();
        if (meta.spawnPid === process.pid && isActiveStatus(meta.status) && !meta.management) {
            unindexedChildren.set(meta.id, root);
        }
        else {
            unindexedChildren.delete(meta.id);
        }
        writeIndexEntry(join(root, "by-parent", String(meta.spawnPid)), meta.id);
        const activeDirectory = join(root, "by-parent-active", String(meta.spawnPid));
        if (isActiveStatus(meta.status))
            writeIndexEntry(activeDirectory, meta.id);
        else
            removeIndexEntry(activeDirectory, meta.id);
        unindexedChildren.delete(meta.id);
        writeIndexEntry(join(root, "by-origin", originKey(originOf(meta))), meta.id);
    }
    catch {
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
    catch { }
    if (cached && cacheWasCurrent) {
        cached.ids.delete(id);
        cached.signature = indexDirectorySignature(directory);
    }
    else if (cached) {
        indexIdsCache.delete(directory);
    }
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
function isActiveStatus(status) {
    return status === "running" || status === "orphaned";
}
function indexDirectorySignature(directory) {
    registryIo.indexRevisionChecks += 1;
    try {
        const stat = statSync(directory);
        return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`;
    }
    catch {
        return "missing";
    }
}
function ensureIndex(directory, matches) {
    if (initializedIndexes.has(directory))
        return;
    try {
        readFileSync(join(directory, ".initialized"));
        initializedIndexes.add(directory);
        return;
    }
    catch {
    }
    indexIdsCache.delete(directory);
    const owned = listMetas().filter(matches);
    mkdirSync(directory, { recursive: true });
    for (const meta of owned)
        writeIndexEntry(directory, meta.id);
    writeFileSync(join(directory, ".initialized"), "1");
    initializedIndexes.add(directory);
}
function ensureActiveParentIndex(directory, parentPid) {
    if (initializedIndexes.has(directory))
        return;
    try {
        readFileSync(join(directory, ".initialized"));
        initializedIndexes.add(directory);
        return;
    }
    catch {
    }
    indexIdsCache.delete(directory);
    const parentDirectory = join(baseDir(), "by-parent", String(parentPid));
    const candidates = existsSync(join(parentDirectory, ".initialized"))
        ? readIndexedMetas(parentDirectory)
        : listMetas({ includeArchived: false });
    const active = candidates.filter((meta) => meta.spawnPid === parentPid && isActiveStatus(meta.status));
    mkdirSync(directory, { recursive: true });
    for (const meta of active)
        writeIndexEntry(directory, meta.id);
    writeFileSync(join(directory, ".initialized"), "1");
    initializedIndexes.add(directory);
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
export function originKey(origin) {
    return createHash("sha256")
        .update(origin.cwd)
        .update("\0")
        .update(origin.sessionId ?? "")
        .digest("hex")
        .slice(0, 24);
}
export function effectiveStatus(meta) {
    if (meta.status !== "running")
        return meta.status;
    if (processExists(meta.pid))
        return "running";
    return "exited";
}
export function isFinalResultStatus(status) {
    return status !== "running" && status !== "orphaned";
}
export function ownedByThisParent(meta, parentPid = process.pid) {
    return meta.spawnPid === parentPid;
}
export function isDismissed(meta) {
    return typeof meta.dismissedAt === "number";
}
export function dismissRun(id, at = Date.now()) {
    const meta = readMeta(id);
    if (!meta)
        return undefined;
    return writeMeta(meta, {
        patch: current => current.dismissedAt === undefined ? { dismissedAt: at } : undefined,
    }) ?? readMeta(id);
}
export function navigatorVisibleRuns(metas, parentPid = process.pid) {
    return metas.filter((m) => ownedByThisParent(m, parentPid) && !isDismissed(m));
}
export function navigatorVisibleCount(metas, parentPid = process.pid) {
    return navigatorVisibleRuns(metas, parentPid).length;
}
