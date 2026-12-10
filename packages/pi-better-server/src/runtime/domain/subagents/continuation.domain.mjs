// Generated fixed launch domain from packages/pi-better-subagents/continuation.ts. Do not edit directly.
import { hasWorkspaceCheckpoint } from "./isolated-workspace.domain.mjs";
import { randomBytes } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { baseDir, listMetas, processStartToken, readMeta, } from "./registry.domain.mjs";
import { processExists } from "./spawn.domain.mjs";
import { durableSubagentRoot } from "./session-store.domain.mjs";
const nodeRequire = createRequire(import.meta.url);
export class ContinuationError extends Error {
    constructor(message) {
        super(message);
        this.name = "ContinuationError";
    }
}
const SESSION_HEADER_BYTES = 256 * 1024;
function canonicalPath(path) {
    try {
        return realpathSync.native(path);
    }
    catch {
        return path;
    }
}
export function readSessionHeader(path) {
    let fd;
    try {
        fd = openSync(path, "r");
        const buffer = Buffer.alloc(SESSION_HEADER_BYTES);
        const read = readSync(fd, buffer, 0, buffer.length, 0);
        if (read <= 0)
            return undefined;
        const text = buffer.subarray(0, read).toString("utf-8");
        const newline = text.indexOf("\n");
        const line = (newline === -1 ? text : text.slice(0, newline)).trim();
        if (!line)
            return undefined;
        const parsed = JSON.parse(line);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : undefined;
    }
    catch {
        return undefined;
    }
    finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch { }
        }
    }
}
export function findSavedConversation(options) {
    const { sessionDir, sessionId, expectedCwd } = options;
    if (!isSafeRunId(sessionId))
        return { kind: "invalid", detail: `session id ${JSON.stringify(sessionId)} is not a valid run id` };
    let names;
    try {
        names = readdirSync(sessionDir);
    }
    catch {
        return { kind: "missing" };
    }
    const matches = [];
    let headerCwd;
    const direct = names.filter((name) => name.endsWith(`_${sessionId}.jsonl`));
    if (direct.length > 1)
        return { kind: "ambiguous", paths: direct.map((name) => join(sessionDir, name)).sort() };
    const candidates = direct.length === 1 ? direct : names.filter((name) => name.endsWith(".jsonl"));
    for (const name of candidates) {
        const path = join(sessionDir, name);
        const header = readSessionHeader(path);
        if (!header || header.type !== "session") {
            if (direct.length === 1)
                return { kind: "invalid", detail: `${path} is not a saved Pi session` };
            continue;
        }
        if (header.id !== sessionId) {
            if (direct.length === 1)
                return { kind: "invalid", detail: `${path} names session ${JSON.stringify(header.id)}` };
            continue;
        }
        matches.push(path);
        if (headerCwd === undefined && typeof header.cwd === "string")
            headerCwd = header.cwd;
    }
    if (matches.length === 0)
        return { kind: "missing" };
    if (matches.length > 1)
        return { kind: "ambiguous", paths: matches.sort() };
    const path = matches[0];
    const expected = canonicalPath(expectedCwd);
    if (headerCwd === undefined || headerCwd.trim() === "") {
        return { kind: "mismatch", detail: `saved conversation ${path} records no workspace` };
    }
    const recorded = canonicalPath(headerCwd);
    if (recorded !== expected) {
        return { kind: "mismatch", detail: `saved conversation ${path} belongs to workspace ${recorded}, not ${expected}` };
    }
    return { kind: "ok", conversation: { sessionId, path, cwd: recorded } };
}
export function buildLaunchRecipe(input) {
    const recipe = { version: 1, ...input };
    if (input.excludeTools === "")
        delete recipe.excludeTools;
    if (input.sandboxDir === "")
        delete recipe.sandboxDir;
    if (input.skills === undefined)
        delete recipe.skills;
    return recipe;
}
export function assertContinuationExtensions(priorId, recipe, baseArgs, trusted) {
    const expected = recipe.baseExtensionArgs ?? recipe.extensionArgs;
    if (expected && JSON.stringify(baseArgs) !== JSON.stringify(expected)) {
        throw new ContinuationError(`Cannot continue ${priorId}: resolved extension implementations changed; launch a new run rather than changing this conversation's runtime silently.`);
    }
    if (!recipe.trustedExtensions)
        return;
    for (const current of trusted) {
        const original = recipe.trustedExtensions.find((tool) => tool.name === current.name);
        if (!original || original.package !== current.package
            || canonicalPath(original.loadPath) !== canonicalPath(current.loadPath)) {
            throw new ContinuationError(`Cannot continue ${priorId}: resolved extension implementation changed for ${current.name}; launch a new run instead.`);
        }
    }
}
export function retentionDir() {
    return join(baseDir(), "retained");
}
function retentionPath(sessionId) {
    if (!isSafeRunId(sessionId))
        throw new Error("Invalid session id.");
    return join(retentionDir(), `${sessionId}.json`);
}
function isSafeRunId(id) {
    return typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);
}
function parseRetention(raw, sessionId) {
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
    if (record.version !== 1 || record.sessionId !== sessionId)
        return undefined;
    if (typeof record.ownerRunId !== "string" || typeof record.workspace !== "string")
        return undefined;
    if (typeof record.retainedAt !== "number" || typeof record.lastAttemptId !== "string")
        return undefined;
    const origin = record.ownerOrigin;
    if (!origin || typeof origin.cwd !== "string")
        return undefined;
    return record;
}
export function readRetention(sessionId) {
    if (!isSafeRunId(sessionId))
        return undefined;
    try {
        return parseRetention(readFileSync(retentionPath(sessionId), "utf-8"), sessionId);
    }
    catch {
        return undefined;
    }
}
function writeRetention(record) {
    const path = retentionPath(record.sessionId);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temp = join(dirname(path), `.${randomBytes(8).toString("hex")}.tmp`);
    try {
        writeFileSync(temp, JSON.stringify(record, null, 2), { mode: 0o600, flag: "wx" });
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
export function listRetentionRecords() {
    let names;
    try {
        names = readdirSync(retentionDir());
    }
    catch {
        return [];
    }
    const records = [];
    for (const name of names) {
        if (!name.endsWith(".json"))
            continue;
        const sessionId = name.slice(0, -5);
        if (!isSafeRunId(sessionId))
            continue;
        const record = readRetention(sessionId);
        if (record)
            records.push(record);
    }
    return records;
}
export function retainedSessionIds() {
    const ids = new Set();
    for (const record of listRetentionRecords()) {
        if (record.releasedAt === undefined)
            ids.add(record.sessionId);
    }
    return ids;
}
export function retainedRunIds(metas = listMetas()) {
    const sessions = retainedSessionIds();
    const ids = new Set();
    if (sessions.size === 0)
        return ids;
    for (const meta of metas) {
        if (sessions.has(meta.sessionId))
            ids.add(meta.id);
    }
    return ids;
}
export function retainConversation(options) {
    return withConversationMutation(options.sessionId, () => {
        const existing = readRetention(options.sessionId);
        const record = existing
            ? { ...existing, lastAttemptId: options.attemptId }
            : {
                version: 1,
                sessionId: options.sessionId,
                ownerRunId: options.ownerRunId,
                workspace: canonicalPath(options.workspace),
                ownerOrigin: { cwd: options.ownerOrigin.cwd, sessionId: options.ownerOrigin.sessionId },
                retainedAt: options.now ?? Date.now(),
                lastAttemptId: options.attemptId,
            };
        writeRetention(record);
        return record;
    }, { waitMs: RETENTION_LOCK_WAIT_MS });
}
export function refreshRetentionForAttempt(options) {
    return withConversationMutation(options.sessionId, () => {
        const existing = readRetention(options.sessionId);
        if (!existing || existing.releasedAt !== undefined)
            return undefined;
        const record = { ...existing, lastAttemptId: options.attemptId };
        writeRetention(record);
        return record;
    }, { waitMs: RETENTION_LOCK_WAIT_MS });
}
export function markRetentionReleased(record, origin, now = Date.now()) {
    return withConversationMutation(record.sessionId, () => {
        const current = readRetention(record.sessionId) ?? record;
        if (current.releasedAt !== undefined)
            return current;
        const released = {
            ...current,
            releasedAt: now,
            releasedBy: { cwd: origin.cwd, sessionId: origin.sessionId },
        };
        writeRetention(released);
        return released;
    }, { waitMs: RETENTION_LOCK_WAIT_MS });
}
export function ownedByOrigin(meta, origin) {
    const recorded = meta.callbackOrigin;
    if (!origin?.sessionId || typeof origin.cwd !== "string")
        return false;
    if (!recorded?.sessionId)
        return false;
    return recorded.cwd === origin.cwd && recorded.sessionId === origin.sessionId;
}
function refusal(id, reason) {
    return new ContinuationError(`Cannot continue ${id}: ${reason}`);
}
function effectiveAttemptStatus(meta) {
    if (meta.status !== "running")
        return meta.status;
    return processExists(meta.pid) ? "running" : "exited";
}
function isActiveAttempt(meta) {
    const status = effectiveAttemptStatus(meta);
    return status === "running" || status === "orphaned";
}
const CONTINUABLE_STATUSES = new Set(["completed", "killed"]);
function findLiveConversationWriter(prior, others, probe) {
    const candidates = [
        prior,
        ...others.filter((meta) => meta.sessionId === prior.sessionId
            && meta.id !== prior.id
            && meta.status !== "completed"
            && meta.status !== "failed"),
    ];
    return candidates.find((meta) => recordedWriterLive(meta, probe));
}
export function planContinuation(options) {
    const { id, prior, origin, others } = options;
    if (!prior)
        throw refusal(id, "no such run id.");
    if (!origin?.sessionId)
        throw refusal(id, "the active foreground session identity is unavailable.");
    if (!CONTINUABLE_STATUSES.has(prior.status)) {
        throw refusal(id, `its status is ${prior.status}; only a completed or stopped run can be continued. Stop a running attempt or launch a new run instead.`);
    }
    const recipe = prior.recipe;
    if (!recipe || recipe.version !== 1)
        throw refusal(id, "it was launched before continuation support, so no launch recipe was saved.");
    if (recipe.sessionId !== prior.sessionId)
        throw refusal(id, "its launch recipe and metadata disagree about the conversation identity.");
    if (canonicalPath(recipe.cwd) !== canonicalPath(prior.cwd))
        throw refusal(id, "its launch recipe and metadata disagree about the workspace.");
    const active = others.find((meta) => meta.sessionId === prior.sessionId && meta.id !== prior.id && isActiveAttempt(meta));
    if (active)
        throw refusal(id, `attempt ${active.id} is still active in the same conversation; stop it first.`);
    const writer = findLiveConversationWriter(prior, others, options.probe);
    if (writer) {
        throw refusal(id, `attempt ${writer.id} is still active and may still be writing the conversation (pid ${writer.pid}); wait for it to exit before continuing.`);
    }
    let workspaceIsDir = false;
    try {
        workspaceIsDir = statSync(recipe.cwd).isDirectory();
    }
    catch {
        workspaceIsDir = false;
    }
    const recoverable = !workspaceIsDir && recipe.workspace && hasWorkspaceCheckpoint(recipe.workspace);
    if (!workspaceIsDir && !recoverable)
        throw refusal(id, `its workspace ${recipe.cwd} is missing.`);
    if (recipe.sandboxDir !== undefined) {
        let sandboxIsDir = false;
        try {
            sandboxIsDir = statSync(recipe.sandboxDir).isDirectory();
        }
        catch {
            sandboxIsDir = false;
        }
        if (!sandboxIsDir && !recoverable)
            throw refusal(id, `its sandbox workspace ${recipe.sandboxDir} is missing.`);
    }
    const lookup = findSavedConversation({
        sessionDir: recipe.sessionDir,
        sessionId: recipe.sessionId,
        expectedCwd: recipe.cwd,
    });
    switch (lookup.kind) {
        case "ok":
            return { prior, recipe, conversation: lookup.conversation, rootRunId: prior.rootRunId ?? prior.id };
        case "missing":
            throw refusal(id, `its saved conversation is gone (session ${recipe.sessionId} under ${recipe.sessionDir}). Retained history lives in temporary storage and can be removed; launch a new run instead.`);
        case "ambiguous":
            throw refusal(id, `its saved conversation is ambiguous (${lookup.paths.length} files name session ${recipe.sessionId}); refusing to guess which history to continue.`);
        case "invalid":
        case "mismatch":
            throw refusal(id, `its saved conversation cannot be verified: ${lookup.detail}.`);
    }
}
export function planRetentionRelease(options) {
    const { id, prior, origin, others } = options;
    if (!prior)
        throw new ContinuationError(`Cannot release ${id}: no such run id.`);
    if (!origin?.sessionId)
        throw new ContinuationError(`Cannot release ${id}: the active foreground session identity is unavailable.`);
    const record = readRetention(prior.sessionId);
    if (!record)
        throw new ContinuationError(`Cannot release ${id}: it was not launched with retain_session, so it has no retained conversation.`);
    if (record.releasedAt !== undefined) {
        throw new ContinuationError(`Cannot release ${id}: its retention was already released at ${new Date(record.releasedAt).toISOString()}.`);
    }
    const active = others.find((meta) => meta.sessionId === prior.sessionId && isActiveAttempt(meta));
    if (active)
        throw new ContinuationError(`Cannot release ${id}: attempt ${active.id} is still active in the same conversation. Stop it first.`);
    return record;
}
export class ConversationBusyError extends Error {
    constructor(message) {
        super(message);
        this.name = "ConversationBusyError";
    }
}
const TERMINAL_ATTEMPT_RECLAIM_MS = 5_000;
const UNPARSABLE_LEASE_GRACE_MS = 1_000;
const ADMISSION_LOCK_WAIT_MS = 0;
const RELEASE_LOCK_WAIT_MS = 1_000;
const RETENTION_LOCK_WAIT_MS = 1_000;
export function conversationLeaseDir() {
    return join(durableSubagentRoot(), "conversation-leases");
}
function leasePathFor(sessionId) {
    return join(conversationLeaseDir(), `${sessionId}.lock`);
}
function errnoOf(error) {
    return error.code;
}
export class ConversationLockUnavailableError extends Error {
    constructor(message) {
        super(message);
        this.name = "ConversationLockUnavailableError";
    }
}
const sqliteWarningFilter = Symbol.for("pi-better-subagents.continuation-sqlite-warning-filter");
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
function isSqliteBusy(error) {
    const message = error instanceof Error ? error.message : String(error);
    return /database is locked|SQLITE_BUSY/i.test(message);
}
function conversationMutationPath(sessionId) {
    return join(conversationLeaseDir(), `${sessionId}.mutations.sqlite`);
}
export function withConversationMutation(sessionId, body, options = {}) {
    if (!isSafeRunId(sessionId))
        throw new Error("Invalid session id for a conversation mutation.");
    const Ctor = databaseSync();
    if (!Ctor) {
        throw new ConversationLockUnavailableError(`Cannot update conversation ${sessionId}: this Pi runtime does not provide node:sqlite, so the cross-process conversation lock required for one-writer continuation is unavailable. Upgrade to Node 24 or newer.`);
    }
    const directory = conversationLeaseDir();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new Ctor(conversationMutationPath(sessionId));
    const requestedWait = options.waitMs ?? 0;
    const waitMs = Number.isFinite(requestedWait)
        ? Math.min(60_000, Math.max(0, Math.floor(requestedWait)))
        : 0;
    try {
        db.exec(`PRAGMA busy_timeout = ${waitMs}`);
        try {
            db.exec("BEGIN IMMEDIATE");
        }
        catch (error) {
            if (isSqliteBusy(error)) {
                throw new ConversationBusyError(`Cannot update conversation ${sessionId}: another foreground process is inside a conversation mutation.`);
            }
            throw error;
        }
    }
    catch (error) {
        try {
            db.close();
        }
        catch { }
        throw error;
    }
    let result;
    try {
        result = body();
    }
    catch (error) {
        try {
            db.exec("ROLLBACK");
        }
        catch { }
        try {
            db.close();
        }
        catch { }
        throw error;
    }
    try {
        db.exec("ROLLBACK");
    }
    finally {
        db.close();
    }
    return result;
}
function parseLeasePayload(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return undefined;
    const payload = parsed;
    if (typeof payload.pid !== "number" || !Number.isInteger(payload.pid) || payload.pid <= 0)
        return undefined;
    if (typeof payload.token !== "string" || typeof payload.sessionId !== "string")
        return undefined;
    if (typeof payload.attemptId !== "string" || typeof payload.at !== "number")
        return undefined;
    return payload;
}
function readAttemptMeta(attemptId) {
    if (!isSafeRunId(attemptId))
        return undefined;
    try {
        return readMeta(attemptId);
    }
    catch {
        return undefined;
    }
}
function recordedWriterLive(meta, probe) {
    const pid = meta.pid;
    if (typeof pid !== "number" || pid <= 0 || !processExists(pid))
        return false;
    if (meta.pidStartTime === undefined)
        return true;
    const current = (probe?.startToken ?? processStartToken)(pid);
    if (current === undefined)
        return true;
    return current === meta.pidStartTime;
}
function holderRecycled(payload, probe) {
    if (payload.start === undefined)
        return false;
    const current = (probe?.startToken ?? processStartToken)(payload.pid);
    return current !== undefined && current !== payload.start;
}
function leaseReclaimable(leasePath, raw, now, probe, explicitRecovery = false) {
    const payload = parseLeasePayload(raw);
    if (!payload) {
        try {
            return now - statSync(leasePath).mtimeMs > UNPARSABLE_LEASE_GRACE_MS;
        }
        catch (error) {
            if (errnoOf(error) === "ENOENT")
                return true;
            return false;
        }
    }
    const own = payload.pid === process.pid;
    if (!own && processExists(payload.pid) && !holderRecycled(payload, probe))
        return false;
    const meta = readAttemptMeta(payload.attemptId);
    if (!meta) {
        if (!explicitRecovery)
            return false;
        if (own && now - payload.at < TERMINAL_ATTEMPT_RECLAIM_MS)
            return false;
        return true;
    }
    if (recordedWriterLive(meta, probe))
        return false;
    if (!own)
        return true;
    if (now - payload.at < TERMINAL_ATTEMPT_RECLAIM_MS)
        return false;
    return isTerminalStatus(meta.status);
}
function isTerminalStatus(status) {
    return status === "completed" || status === "failed" || status === "killed" || status === "lost";
}
function conversationBusy(sessionId, attemptId) {
    return new ConversationBusyError(`Cannot continue ${attemptId}: conversation ${sessionId} is already being written by another attempt.`);
}
function readLeaseRaw(leasePath) {
    try {
        return readFileSync(leasePath, "utf-8");
    }
    catch (error) {
        if (errnoOf(error) === "ENOENT")
            return undefined;
        throw error;
    }
}
function publishLeaseUnlocked(leasePath, serialized, replace) {
    const creating = join(dirname(leasePath), `.${randomBytes(8).toString("hex")}.creating`);
    writeFileSync(creating, serialized, { mode: 0o600, flag: "wx" });
    try {
        if (replace)
            renameSync(creating, leasePath);
        else
            linkSync(creating, leasePath);
    }
    catch (error) {
        try {
            unlinkSync(creating);
        }
        catch { }
        if (errnoOf(error) === "EEXIST") {
            throw new ConversationBusyError("Conversation lease changed during a serialized admission.");
        }
        throw error;
    }
    if (!replace) {
        try {
            unlinkSync(creating);
        }
        catch { }
    }
}
function releaseLeaseUnlocked(leasePath, serialized) {
    const observed = readLeaseRaw(leasePath);
    if (observed === undefined || observed !== serialized)
        return;
    try {
        unlinkSync(leasePath);
    }
    catch (error) {
        if (errnoOf(error) !== "ENOENT")
            throw error;
    }
}
export function acquireConversationLease(options) {
    const { sessionId, attemptId } = options;
    if (!isSafeRunId(sessionId))
        throw new Error("Invalid session id for a conversation lease.");
    const now = options.now ?? Date.now;
    try {
        return withConversationMutation(sessionId, () => {
            const leasePath = leasePathFor(sessionId);
            const payload = {
                pid: process.pid,
                start: processStartToken(process.pid),
                token: randomBytes(16).toString("hex"),
                sessionId,
                attemptId,
                at: now(),
            };
            if (payload.start === undefined)
                delete payload.start;
            const serialized = JSON.stringify(payload);
            const existing = readLeaseRaw(leasePath);
            let replace = false;
            if (existing !== undefined) {
                if (!leaseReclaimable(leasePath, existing, now(), options.probe, options.explicitRecovery)) {
                    throw conversationBusy(sessionId, attemptId);
                }
                replace = true;
            }
            publishLeaseUnlocked(leasePath, serialized, replace);
            let released = false;
            return {
                sessionId,
                attemptId,
                token: payload.token,
                path: leasePath,
                release() {
                    if (released)
                        return;
                    withConversationMutation(sessionId, () => releaseLeaseUnlocked(leasePath, serialized), { waitMs: RELEASE_LOCK_WAIT_MS });
                    released = true;
                },
            };
        }, { waitMs: Math.max(0, options.waitMs ?? ADMISSION_LOCK_WAIT_MS) });
    }
    catch (error) {
        if (error instanceof ConversationBusyError)
            throw conversationBusy(sessionId, attemptId);
        throw error;
    }
}
export function readConversationLease(sessionId) {
    if (!isSafeRunId(sessionId))
        return undefined;
    try {
        const raw = readFileSync(leasePathFor(sessionId), "utf-8");
        const payload = parseLeasePayload(raw);
        return payload ? { ...payload, raw } : undefined;
    }
    catch {
        return undefined;
    }
}
export function releaseUnspawnedConversationLease(input) {
    return withConversationMutation(input.sessionId, () => {
        const lease = readConversationLease(input.sessionId);
        if (!lease)
            return true;
        if (lease.attemptId !== input.attemptId || lease.pid !== input.managerPid || !lease.start
            || Buffer.from(lease.start).toString("base64url") !== input.managerStart)
            return false;
        if (processExists(lease.pid)) {
            const start = processStartToken(lease.pid);
            if (!start || start === lease.start)
                return false;
        }
        if (!input.canProveUnspawned())
            return false;
        releaseLeaseUnlocked(leasePathFor(input.sessionId), lease.raw);
        return readConversationLease(input.sessionId) === undefined;
    }, { waitMs: RELEASE_LOCK_WAIT_MS });
}
