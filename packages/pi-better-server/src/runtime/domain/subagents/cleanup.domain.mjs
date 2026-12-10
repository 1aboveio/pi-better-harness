// Generated fixed launch domain from packages/pi-better-subagents/cleanup.ts. Do not edit directly.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, } from "node:fs";
import { join, relative, sep } from "node:path";
import { ABANDONED_LAUNCH_GRACE_MS, abandonedLaunchRecord, baseDir, launchAttemptInProgress, listMetas, observeArchivePublication, ownedByThisParent, orphanedTaskRuntimeProvenance, processStartToken, purgeAbandonedLaunch, readMeta, removeMetaArtifacts, removeRunDirectory, removeTaskRuntimeProvenance, runDir, listPendingParkedRuns, } from "./registry.domain.mjs";
import { ConversationBusyError, ConversationLockUnavailableError, conversationLeaseDir, readConversationLease, readRetention, retainedRunIds, retainedSessionIds, withConversationMutation, } from "./continuation.domain.mjs";
import { processExists } from "./spawn.domain.mjs";
import { archiveCompletedAttempt, archivePublicationPending, listArchivedAttempts } from "./session-store.domain.mjs";
import { assignmentRetainsEvidence } from "./assignment-outcomes.domain.mjs";
function outcomeProtected(meta) {
    try {
        return assignmentRetainsEvidence(meta);
    }
    catch {
        return true;
    }
}
export const DEFAULT_CLEANUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_REGISTRY_BYTES = 2 * 1024 * 1024 * 1024;
export const SIZE_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const CLEANUP_LOCK_WAIT_MS = 250;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const TERMINAL_CLEANUP_STATUSES = new Set(["completed", "failed", "killed", "lost"]);
export function planRegistrySizeCap(entries, limits) {
    let kept = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    const remove = [];
    if (kept <= limits.maxBytes) {
        return { remove, reclaimedBytes: 0, keptBytes: kept, overBudget: false };
    }
    const candidates = entries
        .filter((entry) => entry.status !== undefined
        && TERMINAL_CLEANUP_STATUSES.has(entry.status)
        && !limits.protectedIds?.has(entry.id))
        .sort((a, b) => (a.endedAt ?? a.dirMtimeMs) - (b.endedAt ?? b.dirMtimeMs));
    let reclaimed = 0;
    for (const candidate of candidates) {
        if (kept <= limits.maxBytes)
            break;
        remove.push(candidate.id);
        kept -= candidate.bytes;
        reclaimed += candidate.bytes;
    }
    return { remove, reclaimedBytes: reclaimed, keptBytes: kept, overBudget: kept > limits.maxBytes };
}
export function cleanupStatePath() {
    return join(baseDir(), "cleanup-state.json");
}
export function localDateKey(now = Date.now()) {
    const d = new Date(now);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}
function readCleanupState() {
    try {
        return JSON.parse(readFileSync(cleanupStatePath(), "utf8"));
    }
    catch {
        return {};
    }
}
function writeCleanupState(state) {
    mkdirSync(baseDir(), { recursive: true });
    writeFileSync(cleanupStatePath(), JSON.stringify(state, null, 2));
}
function retentionMs(explicit, configured) {
    const raw = explicit ?? configured;
    return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_CLEANUP_RETENTION_MS;
}
function terminalTimestamp(meta) {
    return meta.endedAt ?? meta.lostAt ?? meta.startedAt;
}
function safeStatMtime(path) {
    try {
        return statSync(path).mtimeMs;
    }
    catch {
        return undefined;
    }
}
function removeRun(id, errors) {
    try {
        if (launchAttemptInProgress(id) || readMeta(id))
            return false;
        removeRunDirectory(id);
        return true;
    }
    catch (err) {
        errors.push(`${runDir(id)}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
    }
}
function removePath(path, errors) {
    try {
        rmSync(path, { recursive: true, force: true });
        return true;
    }
    catch (err) {
        errors.push(`${path}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
    }
}
function pathWithin(path, root) {
    return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}
function pathOverlapsProtected(path, protectedPaths) {
    for (const protectedPath of protectedPaths) {
        if (pathWithin(path, protectedPath) || pathWithin(protectedPath, path))
            return true;
    }
    return false;
}
function recordedChildMayWrite(meta) {
    if (!TERMINAL_CLEANUP_STATUSES.has(meta.status))
        return true;
    if (meta.status !== "killed" && meta.status !== "lost")
        return false;
    const pid = meta.pid;
    if (typeof pid !== "number" || pid <= 0 || !processExists(pid))
        return false;
    if (meta.pidStartTime === undefined)
        return true;
    const current = processStartToken(pid);
    return current === undefined || current === meta.pidStartTime;
}
function leaseMayHaveWriter(sessionId) {
    const lease = readConversationLease(sessionId);
    if (!lease)
        return false;
    if (lease.pid === process.pid)
        return true;
    if (processExists(lease.pid)) {
        if (lease.start === undefined)
            return true;
        const current = processStartToken(lease.pid);
        if (current === undefined || current === lease.start)
            return true;
    }
    const writer = readMeta(lease.attemptId);
    return !writer || recordedChildMayWrite(writer);
}
function planCleanupOccupancy(metas, protect) {
    const runIds = new Set(protect?.runIds ?? []);
    const paths = [...(protect?.paths ?? [])];
    for (const meta of metas) {
        if (outcomeProtected(meta)) {
            runIds.add(meta.id);
        }
    }
    for (const meta of metas) {
        if (ownedResources(meta).some((owned) => paths.some((keep) => pathWithin(keep, owned)))) {
            runIds.add(meta.id);
        }
    }
    for (const parked of listPendingParkedRuns(metas, "cleanup")) {
        runIds.add(parked.id);
        paths.push(...ownedResources(parked));
    }
    const sessions = new Set(protect?.sessionIds ?? []);
    for (const meta of metas) {
        if (runIds.has(meta.id))
            sessions.add(meta.sessionId);
        if (recordedChildMayWrite(meta) || leaseMayHaveWriter(meta.sessionId)) {
            sessions.add(meta.sessionId);
        }
    }
    for (const meta of metas) {
        if (sessions.has(meta.sessionId))
            runIds.add(meta.id);
    }
    return { sessions, runIds, paths };
}
function persistentSessionIds(metas, archivePending) {
    const sessions = new Set(listArchivedAttempts().map((meta) => meta.sessionId));
    for (const meta of metas) {
        if (archivePending.has(meta.id))
            sessions.add(meta.sessionId);
    }
    return sessions;
}
function retryPendingArchives(metas) {
    const pending = new Set();
    for (const meta of metas) {
        if (!archivePublicationPending(meta))
            continue;
        try {
            if (archiveCompletedAttempt(meta))
                observeArchivePublication(meta.id);
        }
        catch (error) {
            observeArchivePublication(meta.id, error);
        }
        if (archivePublicationPending(meta))
            pending.add(meta.id);
    }
    return pending;
}
function runIdsBySession(metas) {
    const bySession = new Map();
    for (const meta of metas) {
        const ids = bySession.get(meta.sessionId);
        if (ids)
            ids.push(meta.id);
        else
            bySession.set(meta.sessionId, [meta.id]);
    }
    return bySession;
}
function leasedSessionIds() {
    let names;
    try {
        names = readdirSync(conversationLeaseDir());
    }
    catch {
        return [];
    }
    return names
        .filter((name) => name.endsWith(".lock"))
        .map((name) => name.slice(0, -".lock".length))
        .filter((id) => SESSION_ID_PATTERN.test(id));
}
function serializedConversations(metas) {
    const sessions = new Set();
    for (const meta of metas)
        sessions.add(meta.sessionId);
    for (const sessionId of retainedSessionIds())
        sessions.add(sessionId);
    for (const sessionId of leasedSessionIds())
        sessions.add(sessionId);
    return sessions;
}
function withConversationSerialization(sessionId, body, retained) {
    if (!sessionId || !SESSION_ID_PATTERN.test(sessionId))
        return body();
    try {
        return withConversationMutation(sessionId, body, { waitMs: CLEANUP_LOCK_WAIT_MS });
    }
    catch (error) {
        if (error instanceof ConversationBusyError || error instanceof ConversationLockUnavailableError) {
            return retained();
        }
        throw error;
    }
}
function conversationQuiescentUnderLock(sessionId, runIds) {
    if (leaseMayHaveWriter(sessionId))
        return false;
    const retention = readRetention(sessionId);
    if (retention && retention.releasedAt === undefined)
        return false;
    for (const id of runIds) {
        const meta = readMeta(id);
        if (meta && recordedChildMayWrite(meta))
            return false;
    }
    return true;
}
function ownedResources(meta) {
    return meta.taskScratch ? [meta.cwd, meta.taskScratch] : [meta.cwd];
}
function cleanRunDirs(cutoff, scope, errors) {
    let removed = 0;
    let ids;
    try {
        ids = readdirSync(join(baseDir(), "runs"));
    }
    catch {
        return 0;
    }
    const retained = retainedSessionIds();
    for (const id of ids) {
        const dir = runDir(id);
        const meta = readMeta(id);
        if (meta) {
            if (!ageSweepEligible(meta, cutoff, retained, scope))
                continue;
            if (removeAgedRunArtifacts(meta, cutoff, retained, scope, errors))
                removed += 1;
            continue;
        }
        const mtimeMs = safeStatMtime(dir);
        if (mtimeMs !== undefined && mtimeMs < cutoff && removeRun(id, errors))
            removed += 1;
    }
    for (const id of orphanedTaskRuntimeProvenance())
        removeTaskRuntimeProvenance(id);
    return removed;
}
function ageSweepEligible(meta, cutoff, retained, scope) {
    if (!TERMINAL_CLEANUP_STATUSES.has(meta.status))
        return false;
    if (outcomeProtected(meta))
        return false;
    if (retained.has(meta.sessionId))
        return false;
    if (scope.archivePending.has(meta.id))
        return false;
    if (scope.occupancy.runIds.has(meta.id))
        return false;
    return terminalTimestamp(meta) < cutoff;
}
function removeAgedRunArtifacts(meta, cutoff, retained, scope, errors) {
    const runIds = scope.runIdsBySession.get(meta.sessionId) ?? [meta.id];
    return withConversationSerialization(meta.sessionId, () => {
        if (!conversationQuiescentUnderLock(meta.sessionId, runIds))
            return false;
        const fresh = readMeta(meta.id) ?? meta;
        if (!ageSweepEligible(fresh, cutoff, retained, scope))
            return false;
        if (removeMetaArtifacts(fresh, { keepWorkspace: scope.persistent.has(fresh.sessionId), errors }))
            return true;
        errors.push(`${runDir(meta.id)}: could not remove run artifacts`);
        return false;
    }, () => false);
}
function sessionIdForPath(root, path, serialized) {
    const rel = relative(root, path);
    if (!rel || rel.startsWith(".."))
        return undefined;
    const known = [...new Set(pathNameCandidates(rel.split(sep)))].filter((candidate) => serialized.has(candidate));
    return known.length === 1 ? known[0] : undefined;
}
function* pathNameCandidates(parts) {
    yield parts[0];
    const name = parts[parts.length - 1];
    const stem = name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : name;
    yield stem;
    const separator = stem.indexOf("_");
    if (separator > 0)
        yield stem.slice(separator + 1);
}
function removeSessionPath(root, path, serialized, scope, errors) {
    const sessionId = sessionIdForPath(root, path, serialized);
    if (!sessionId)
        return removePath(path, errors);
    const runIds = scope.runIdsBySession.get(sessionId) ?? [];
    return withConversationSerialization(sessionId, () => {
        if (!conversationQuiescentUnderLock(sessionId, runIds))
            return false;
        return removePath(path, errors);
    }, () => false);
}
function activeSessionIds(metas, occupancy, persistent) {
    const active = new Set(occupancy.sessions);
    for (const meta of metas) {
        if (meta.status === "running" || meta.status === "orphaned")
            active.add(meta.sessionId);
    }
    for (const sessionId of retainedSessionIds())
        active.add(sessionId);
    for (const sessionId of persistent)
        active.add(sessionId);
    return active;
}
function pathMentionsActiveSession(root, path, active) {
    if (active.size === 0)
        return false;
    const rel = relative(root, path);
    for (const sessionId of active) {
        if (sessionId && rel.includes(sessionId))
            return true;
    }
    return false;
}
function cleanSessionTree(root, cutoff, active, protectedPaths, scope, serialized, errors) {
    if (!existsSync(root))
        return 0;
    let removed = 0;
    const visit = (dir) => {
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        }
        catch (err) {
            errors.push(`${dir}: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
        let empty = true;
        for (const entry of entries) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) {
                const childEmpty = visit(path);
                if (childEmpty
                    && !pathMentionsActiveSession(root, path, active)
                    && !pathOverlapsProtected(path, protectedPaths)) {
                    const mtimeMs = safeStatMtime(path);
                    if (mtimeMs !== undefined && mtimeMs < cutoff && removeSessionPath(root, path, serialized, scope, errors)) {
                        removed += 1;
                        continue;
                    }
                }
                empty = false;
                continue;
            }
            if (pathMentionsActiveSession(root, path, active) || pathOverlapsProtected(path, protectedPaths)) {
                empty = false;
                continue;
            }
            const mtimeMs = safeStatMtime(path);
            if (mtimeMs !== undefined && mtimeMs < cutoff && removeSessionPath(root, path, serialized, scope, errors)) {
                removed += 1;
                continue;
            }
            empty = false;
        }
        return empty;
    };
    visit(root);
    return removed;
}
export function sweepAbandonedLaunches(options = {}) {
    const now = options.now ?? Date.now();
    const grace = Number.isFinite(options.graceMs) && options.graceMs >= 0 ? options.graceMs : ABANDONED_LAUNCH_GRACE_MS;
    const cutoff = now - grace;
    let ids;
    try {
        ids = readdirSync(join(baseDir(), "runs"));
    }
    catch {
        return { removed: [], errors: [] };
    }
    const removed = [];
    const errors = [];
    for (const id of ids) {
        const attempt = abandonedLaunchRecord(id);
        if (!attempt || attempt.mtimeMs >= cutoff)
            continue;
        const purge = purgeAbandonedLaunch(id);
        if (purge === "purged")
            removed.push(id);
        else if (purge === "retained")
            errors.push(`${runDir(id)}: abandoned launch record could not be removed (in use, or its lock is unavailable)`);
    }
    return { removed, errors };
}
export function runDailyCleanupOnce(options = {}) {
    const now = options.now ?? Date.now();
    const abandoned = sweepAbandonedLaunches({ now });
    const dateKey = localDateKey(now);
    const state = readCleanupState();
    if (state.lastLocalDate === dateKey) {
        return { ran: false, dateKey, removedRunDirs: 0, removedSessionPaths: 0, removedAbandonedLaunches: abandoned.removed.length, errors: [...abandoned.errors] };
    }
    const errors = [];
    const terminalRetention = retentionMs(options.terminalRunRetentionMs, options.config?.cleanupTerminalRunRetentionMs);
    const sessionRetention = retentionMs(options.sessionRetentionMs, options.config?.cleanupSessionRetentionMs);
    const metas = listMetas();
    const archivePending = retryPendingArchives(metas);
    const persistent = persistentSessionIds(metas, archivePending);
    const scope = {
        occupancy: planCleanupOccupancy(metas, options.protect),
        runIdsBySession: runIdsBySession(metas),
        persistent,
        archivePending,
    };
    const removedRunDirs = cleanRunDirs(now - terminalRetention, scope, errors);
    const sessionRoots = [join(baseDir(), "sessions")];
    let removedSessionPaths = 0;
    for (const root of sessionRoots) {
        removedSessionPaths += cleanSessionTree(root, now - sessionRetention, activeSessionIds(metas, scope.occupancy, persistent), scope.occupancy.paths, scope, serializedConversations(metas), errors);
    }
    try {
        writeCleanupState({ lastLocalDate: dateKey, lastRunAt: now });
    }
    catch (err) {
        errors.push(`${cleanupStatePath()}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ran: true, dateKey, removedRunDirs, removedSessionPaths, removedAbandonedLaunches: abandoned.removed.length, errors: [...abandoned.errors, ...errors] };
}
function dirBytes(dir) {
    let bytes = 0;
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return 0;
    }
    for (const entry of entries) {
        const path = join(dir, entry.name);
        try {
            bytes += entry.isDirectory() ? dirBytes(path) : statSync(path).size;
        }
        catch { }
    }
    return bytes;
}
export function collectSizeCapEntries() {
    let ids;
    try {
        ids = readdirSync(join(baseDir(), "runs"));
    }
    catch {
        return [];
    }
    const entries = [];
    const workspaces = new Map();
    for (const id of ids) {
        const dir = runDir(id);
        const meta = readMeta(id);
        entries.push({
            id,
            status: meta?.status,
            endedAt: meta ? terminalTimestamp(meta) : undefined,
            dirMtimeMs: safeStatMtime(dir) ?? 0,
            bytes: dirBytes(dir),
        });
        const workspace = meta?.recipe?.workspace;
        if (workspace && meta && meta.startedAt >= (workspaces.get(workspace.owner)?.started ?? 0)) {
            workspaces.set(workspace.owner, { root: workspace.root, started: meta.startedAt, entry: entries[entries.length - 1] });
        }
    }
    for (const { root, entry } of workspaces.values())
        entry.bytes += dirBytes(root);
    return entries;
}
export function enforceRegistrySizeCapOnce(options = {}) {
    const now = options.now ?? Date.now();
    const idle = {
        ran: false,
        remove: [],
        removed: [],
        reclaimedBytes: 0,
        keptBytes: 0,
        overBudget: false,
        errors: [],
    };
    const state = readCleanupState();
    if (!options.force
        && typeof state.lastSizeSweepAt === "number"
        && now - state.lastSizeSweepAt >= 0
        && now - state.lastSizeSweepAt < SIZE_SWEEP_INTERVAL_MS) {
        return idle;
    }
    const configured = options.config?.maxRegistryBytes;
    const maxBytes = options.maxBytes
        ?? (Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_REGISTRY_BYTES);
    const errors = [];
    const metas = listMetas();
    const archivePending = retryPendingArchives(metas);
    const entries = collectSizeCapEntries();
    const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    const occupancy = totalBytes > maxBytes ? planCleanupOccupancy(metas, options.protect) : undefined;
    const protectedIds = new Set([
        ...(options.protectedIds ?? ownRunIds(metas)),
        ...retainedRunIds(metas),
        ...(occupancy?.runIds ?? []),
        ...archivePending,
    ]);
    const plan = planRegistrySizeCap(entries, { maxBytes, protectedIds });
    const scope = {
        occupancy: occupancy ?? { sessions: new Set(), runIds: new Set(), paths: [] },
        runIdsBySession: runIdsBySession(metas),
        persistent: persistentSessionIds(metas, archivePending),
        archivePending,
    };
    const bytesById = new Map(entries.map((entry) => [entry.id, entry.bytes]));
    const removed = [];
    let reclaimedBytes = 0;
    for (const id of plan.remove) {
        if (removeSizeCappedRun(id, scope, errors) !== "removed")
            continue;
        removed.push(id);
        reclaimedBytes += bytesById.get(id) ?? 0;
    }
    const keptBytes = totalBytes - reclaimedBytes;
    try {
        writeCleanupState({ ...state, lastSizeSweepAt: options.now ?? Date.now() });
    }
    catch (err) {
        errors.push(`${cleanupStatePath()}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ran: true, remove: plan.remove, removed, reclaimedBytes, keptBytes, overBudget: keptBytes > maxBytes, errors };
}
function removeSizeCappedRun(id, scope, errors) {
    const meta = readMeta(id);
    if (!meta)
        return removeRun(id, errors) ? "removed" : "failed";
    const runIds = scope.runIdsBySession.get(meta.sessionId) ?? [meta.id];
    return withConversationSerialization(meta.sessionId, () => {
        if (!conversationQuiescentUnderLock(meta.sessionId, runIds))
            return "retained";
        const fresh = readMeta(id) ?? meta;
        if (!TERMINAL_CLEANUP_STATUSES.has(fresh.status))
            return "retained";
        if (outcomeProtected(fresh))
            return "retained";
        if (scope.occupancy.runIds.has(fresh.id))
            return "retained";
        if (removeMetaArtifacts(fresh, { keepWorkspace: scope.persistent.has(fresh.sessionId), errors }))
            return "removed";
        errors.push(`${runDir(id)}: could not remove run artifacts`);
        return "failed";
    }, () => "retained");
}
function ownRunIds(metas = listMetas()) {
    const own = new Set();
    try {
        for (const meta of metas) {
            if (ownedByThisParent(meta))
                own.add(meta.id);
        }
    }
    catch { }
    return own;
}
