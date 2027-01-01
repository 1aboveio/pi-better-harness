// Generated fixed launch domain from packages/pi-better-background-tasks/src/supervisor/store.ts. Do not edit directly.
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { appendFileSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync, } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { validateCondition } from "../conditions.domain.mjs";
import { SUPERVISOR_FENCE_WAIT_MS, SUPERVISOR_RECORD_VERSION, SUPERVISOR_TASK_ID_PATTERN, SUPERVISOR_TASK_ID_PREFIX, } from "./types.domain.mjs";
export function supervisorTaskIdForToken(token) {
    const digest = createHash("sha256").update(token, "utf8").digest("hex");
    return `${SUPERVISOR_TASK_ID_PREFIX}${digest.slice(0, 20)}`;
}
export function assertSupervisorTaskId(taskId) {
    if (!SUPERVISOR_TASK_ID_PATTERN.test(taskId)) {
        throw new Error(`Invalid supervisor task id ${JSON.stringify(taskId)}; expected ${SUPERVISOR_TASK_ID_PREFIX}<20 hex>.`);
    }
}
export function resolveSupervisorDirectory(directory) {
    if (typeof directory !== "string" || directory.trim().length === 0) {
        throw new Error("A supervisor directory is required.");
    }
    return resolve(directory);
}
export function supervisorPaths(directory, taskId) {
    assertSupervisorTaskId(taskId);
    const dir = join(resolveSupervisorDirectory(directory), "tasks", taskId);
    return {
        dir,
        launch: join(dir, "launch.json"),
        claim: join(dir, "claim.json"),
        command: join(dir, "command.json"),
        stop: join(dir, "stop.json"),
        result: join(dir, "result.json"),
        lost: join(dir, "lost.json"),
        cleanup: join(dir, "cleanup.json"),
        fenceDb: join(dir, "state.db"),
        stdout: join(dir, "stdout.log"),
        stderr: join(dir, "stderr.log"),
        events: join(dir, "events.log"),
    };
}
export function ensureSupervisorTaskDir(directory, taskId) {
    const paths = supervisorPaths(directory, taskId);
    mkdirSync(paths.dir, { recursive: true });
    return paths;
}
export function stableStringify(value) {
    if (value === null || typeof value !== "object")
        return JSON.stringify(value) ?? "null";
    if (Array.isArray(value))
        return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
    const entries = Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);
    return `{${entries.join(",")}}`;
}
export function launchRequestHash(request) {
    return createHash("sha256").update(stableStringify(request), "utf8").digest("hex");
}
function ensureParent(path) {
    mkdirSync(dirname(path), { recursive: true });
}
function fsyncDirectoryOf(path) {
    try {
        const fd = openSync(dirname(path), "r");
        try {
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
    }
    catch {
    }
}
function tempPathFor(path) {
    return join(dirname(path), `.${basename(path)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
}
function writeDurableTemp(path, text) {
    ensureParent(path);
    const temp = tempPathFor(path);
    const fd = openSync(temp, "wx", 0o600);
    try {
        writeSync(fd, text);
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
    return temp;
}
export function writeTextAtomic(path, text) {
    const temp = writeDurableTemp(path, text);
    try {
        renameSync(temp, path);
    }
    catch (error) {
        try {
            unlinkSync(temp);
        }
        catch { }
        throw error;
    }
    fsyncDirectoryOf(path);
}
export function writeTextExclusive(path, text) {
    const temp = writeDurableTemp(path, text);
    const cleanupTemp = () => { try {
        unlinkSync(temp);
    }
    catch { } };
    try {
        linkSync(temp, path);
    }
    catch (error) {
        cleanupTemp();
        const code = error.code;
        if (code === "EEXIST")
            return false;
        throw new Error(`Cannot publish ${path} atomically: the filesystem refused a hard link (${code ?? "unknown"}). `
            + "An exclusive record is never published partially; the write was not applied.", { cause: error });
    }
    cleanupTemp();
    fsyncDirectoryOf(path);
    return true;
}
export class SupervisorFenceBusyError extends Error {
    taskId;
    verdict;
    constructor(taskId, verdict, detail) {
        super(`The supervisor state fence for ${taskId} was not available (${verdict}); the transition was not applied. ${detail}`);
        this.name = "SupervisorFenceBusyError";
        this.taskId = taskId;
        this.verdict = verdict;
    }
}
let sqliteModule;
function loadSqlite() {
    if (sqliteModule !== undefined)
        return sqliteModule ?? undefined;
    try {
        const requireForModule = createRequire(import.meta.url);
        sqliteModule = requireForModule("node:sqlite");
    }
    catch {
        sqliteModule = null;
    }
    return sqliteModule ?? undefined;
}
function isSqliteBusy(error) {
    const candidate = error;
    if (candidate?.errcode === 5)
        return true;
    if (candidate?.code === "SQLITE_BUSY")
        return true;
    return typeof candidate?.message === "string" && /database is locked|SQLITE_BUSY/i.test(candidate.message);
}
function fenceFailure(taskId, busyMs, error) {
    if (!isSqliteBusy(error))
        return error;
    return new SupervisorFenceBusyError(taskId, "busy", `Another process held the fence for longer than ${busyMs}ms; it is still alive, so nothing was taken over.`);
}
export function withStateFence(directory, taskId, fn, options = {}) {
    const paths = supervisorPaths(directory, taskId);
    mkdirSync(paths.dir, { recursive: true });
    const sqlite = loadSqlite();
    if (!sqlite) {
        throw new SupervisorFenceBusyError(taskId, "unavailable", "Node's built-in node:sqlite (Node 22.5+) is unavailable and there is no non-atomic fallback fence.");
    }
    const busyMs = Math.max(1, Math.floor(options.waitMs ?? SUPERVISOR_FENCE_WAIT_MS));
    let db;
    try {
        db = new sqlite.DatabaseSync(paths.fenceDb);
        db.exec(`PRAGMA busy_timeout = ${busyMs}`);
        try {
            db.exec("BEGIN IMMEDIATE");
        }
        catch (error) {
            throw fenceFailure(taskId, busyMs, error);
        }
        let result;
        try {
            result = fn();
        }
        catch (error) {
            try {
                db.exec("ROLLBACK");
            }
            catch { }
            throw error;
        }
        try {
            db.exec("COMMIT");
        }
        catch (error) {
            try {
                db.exec("ROLLBACK");
            }
            catch { }
            throw fenceFailure(taskId, busyMs, error);
        }
        return result;
    }
    finally {
        try {
            db?.close();
        }
        catch { }
    }
}
export function claimLaunch(directory, taskId, claim) {
    return withStateFence(directory, taskId, () => {
        const result = readTerminalRecord(directory, taskId).value;
        if (result)
            return { status: "terminal", result };
        const lost = readLostRecord(directory, taskId).value;
        if (lost)
            return { status: "lost", lost };
        const existing = readClaimRecord(directory, taskId).value;
        if (existing)
            return { status: "already-claimed", claim: existing };
        if (!writeClaimRecord(directory, claim)) {
            const racer = readClaimRecord(directory, taskId).value;
            if (racer)
                return { status: "already-claimed", claim: racer };
            throw new Error(`Could not claim the launch token for ${taskId} under the state fence.`);
        }
        return { status: "claimed", claim };
    });
}
function readText(path) {
    try {
        return { value: readFileSync(path, "utf8"), missing: false };
    }
    catch (error) {
        if (error.code === "ENOENT")
            return { missing: true };
        return { missing: false, error: error instanceof Error ? error.message : String(error) };
    }
}
function readJsonRecord(path, problem) {
    const read = readText(path);
    if (read.value === undefined)
        return { missing: read.missing, error: read.error };
    let parsed;
    try {
        parsed = JSON.parse(read.value);
    }
    catch (error) {
        return { missing: false, error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
    }
    const invalid = problem(parsed);
    if (invalid)
        return { missing: false, error: invalid };
    return { value: parsed, missing: false };
}
export function appendEvent(eventsPath, message) {
    try {
        ensureParent(eventsPath);
        appendFileSync(eventsPath, `${new Date().toISOString()} ${message}\n`);
    }
    catch {
    }
}
export function appendStreamBytes(path, chunk) {
    if (chunk.length === 0)
        return;
    try {
        ensureParent(path);
        appendFileSync(path, chunk);
    }
    catch {
    }
}
function isObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}
function isPositiveMs(value) {
    return isFiniteNumber(value) && value > 0;
}
function nonEmptyString(value) {
    return typeof value === "string" && value.length > 0;
}
function commandProblem(value) {
    if (!isObject(value))
        return "command must be an object";
    if (!Array.isArray(value.argv) || value.argv.length === 0)
        return "command.argv must be a non-empty array";
    for (const [index, entry] of value.argv.entries()) {
        if (!nonEmptyString(entry))
            return `command.argv[${index}] must be a non-empty string`;
        if (entry.includes("\0"))
            return `command.argv[${index}] must not contain a NUL byte`;
    }
    if (!nonEmptyString(value.cwd) || !isAbsolute(value.cwd))
        return "command.cwd must be an absolute path";
    return undefined;
}
function conditionProblem(name, value, required) {
    if (value === undefined || value === null) {
        return required ? `${name} is required for a watch` : undefined;
    }
    if (!isObject(value) || !nonEmptyString(value.type))
        return `${name} must be a condition object`;
    const invalid = validateCondition(value);
    return invalid === undefined ? undefined : `${name}: ${invalid}`;
}
function launchRecordProblem(taskId) {
    return (value) => {
        if (!isObject(value))
            return "launch record must be an object";
        if (value.version !== SUPERVISOR_RECORD_VERSION) {
            return `unsupported launch record version ${JSON.stringify(value.version)}; this build reads version ${SUPERVISOR_RECORD_VERSION}`;
        }
        if (value.taskId !== taskId)
            return `launch record taskId ${JSON.stringify(value.taskId)} does not match ${JSON.stringify(taskId)}`;
        if (!nonEmptyString(value.token))
            return "launch record token is missing";
        if (supervisorTaskIdForToken(value.token) !== taskId)
            return "launch record token does not derive this task id";
        if (value.kind !== "process" && value.kind !== "watch")
            return "launch record kind must be \"process\" or \"watch\"";
        const command = commandProblem(value.command);
        if (command)
            return command;
        if (!nonEmptyString(value.requestHash))
            return "launch record requestHash is missing";
        if (!isFiniteNumber(value.createdAt))
            return "launch record createdAt is missing";
        if (!isPositiveMs(value.maxLogBytes))
            return "launch record maxLogBytes is missing";
        if (value.environment !== "inherited")
            return "launch record must declare environment: \"inherited\"";
        if (value.commandTimeoutMs !== undefined && !isPositiveMs(value.commandTimeoutMs))
            return "launch record commandTimeoutMs must be positive";
        if (value.taskTimeoutMs !== undefined && !isPositiveMs(value.taskTimeoutMs))
            return "launch record taskTimeoutMs must be positive";
        if (value.intervalMs !== undefined && !isPositiveMs(value.intervalMs))
            return "launch record intervalMs must be positive";
        if (value.kind === "watch") {
            const success = conditionProblem("successWhen", value.successWhen, true);
            if (success)
                return success;
            const failure = conditionProblem("failureWhen", value.failureWhen, false);
            if (failure)
                return failure;
        }
        else if (value.successWhen !== undefined || value.failureWhen !== undefined || value.intervalMs !== undefined) {
            return "a process launch record must not carry watch conditions or a cadence";
        }
        return undefined;
    };
}
export function readLaunchRecord(directory, taskId) {
    return readJsonRecord(supervisorPaths(directory, taskId).launch, launchRecordProblem(taskId));
}
export function writeLaunchRecord(directory, record) {
    return writeTextExclusive(supervisorPaths(directory, record.taskId).launch, `${JSON.stringify(record, null, 2)}\n`);
}
function claimRecordProblem(taskId) {
    return (value) => {
        if (!isObject(value))
            return "claim record must be an object";
        if (value.version !== SUPERVISOR_RECORD_VERSION)
            return "unsupported claim record version";
        if (value.taskId !== taskId)
            return "claim record taskId mismatch";
        if (!nonEmptyString(value.token))
            return "claim record token is missing";
        if (!Number.isInteger(value.pid) || value.pid <= 0)
            return "claim record runner pid is missing";
        if (value.linuxStartToken !== undefined && (typeof value.linuxStartToken !== "string" ||
            !/^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|\?):(?:\d+|\?)$/.test(value.linuxStartToken))) {
            return "invalid Linux runner start token";
        }
        if (!isFiniteNumber(value.claimedAt))
            return "claim record claimedAt is missing";
        return undefined;
    };
}
export function readClaimRecord(directory, taskId) {
    return readJsonRecord(supervisorPaths(directory, taskId).claim, claimRecordProblem(taskId));
}
export function writeClaimRecord(directory, record) {
    return writeTextExclusive(supervisorPaths(directory, record.taskId).claim, `${JSON.stringify(record, null, 2)}\n`);
}
function commandRecordProblem(taskId) {
    return (value) => {
        if (!isObject(value))
            return "command record must be an object";
        if (value.version !== SUPERVISOR_RECORD_VERSION)
            return "unsupported command record version";
        if (value.taskId !== taskId)
            return "command record taskId mismatch";
        if (!nonEmptyString(value.token))
            return "command record token is missing";
        if (!Number.isInteger(value.pid) || value.pid <= 0)
            return "command record pid is missing";
        if (!isFiniteNumber(value.startedAt))
            return "command record startedAt is missing";
        return undefined;
    };
}
export function readCommandRecord(directory, taskId) {
    return readJsonRecord(supervisorPaths(directory, taskId).command, commandRecordProblem(taskId));
}
export function writeCommandRecord(directory, record) {
    writeTextAtomic(supervisorPaths(directory, record.taskId).command, `${JSON.stringify(record, null, 2)}\n`);
}
function stopRequestProblem(taskId) {
    return (value) => {
        if (!isObject(value))
            return "stop request must be an object";
        if (value.version !== SUPERVISOR_RECORD_VERSION)
            return "unsupported stop request version";
        if (value.taskId !== taskId)
            return "stop request taskId mismatch";
        if (!isFiniteNumber(value.requestedAt))
            return "stop request requestedAt is missing";
        return undefined;
    };
}
export function readStopRequest(directory, taskId) {
    const path = supervisorPaths(directory, taskId).stop;
    if (!existsSync(path))
        return undefined;
    return readJsonRecord(path, stopRequestProblem(taskId)).value;
}
export function writeStopRequest(directory, request) {
    const existing = readStopRequest(directory, request.taskId);
    if (existing?.token === request.token && existing.requestedAt <= request.requestedAt
        && (existing.reason !== undefined || request.reason === undefined))
        return existing;
    const effective = existing && existing.requestedAt <= request.requestedAt
        ? { ...request, requestedAt: existing.requestedAt, reason: existing.reason ?? request.reason }
        : request;
    writeTextAtomic(supervisorPaths(directory, request.taskId).stop, `${JSON.stringify(effective, null, 2)}\n`);
    return effective;
}
function terminalRecordProblem(taskId) {
    return (value) => {
        if (!isObject(value))
            return "terminal record must be an object";
        if (value.version !== SUPERVISOR_RECORD_VERSION)
            return "unsupported terminal record version";
        if (value.taskId !== taskId)
            return "terminal record taskId mismatch";
        const status = value.status;
        if (status !== "succeeded" && status !== "failed" && status !== "timed_out" && status !== "cancelled") {
            return "terminal record status is not terminal";
        }
        if (value.attestedBy !== "runner" && value.attestedBy !== "supervisor")
            return "terminal record attestedBy is invalid";
        if (!nonEmptyString(value.reason))
            return "terminal record reason is missing";
        if (!isFiniteNumber(value.startedAt) || !isFiniteNumber(value.endedAt))
            return "terminal record timestamps are missing";
        return undefined;
    };
}
export function readTerminalRecord(directory, taskId) {
    return readJsonRecord(supervisorPaths(directory, taskId).result, terminalRecordProblem(taskId));
}
export function writeTerminalRecord(directory, record) {
    return writeTextExclusive(supervisorPaths(directory, record.taskId).result, `${JSON.stringify(record, null, 2)}\n`);
}
function lostRecordProblem(taskId) {
    return (value) => {
        if (!isObject(value))
            return "lost record must be an object";
        if (value.version !== SUPERVISOR_RECORD_VERSION)
            return "unsupported lost record version";
        if (value.taskId !== taskId)
            return "lost record taskId mismatch";
        if (value.status !== "lost")
            return "lost record status must be lost";
        if (!nonEmptyString(value.reason))
            return "lost record reason is missing";
        return undefined;
    };
}
export function readLostRecord(directory, taskId) {
    return readJsonRecord(supervisorPaths(directory, taskId).lost, lostRecordProblem(taskId));
}
export function writeLostRecord(directory, record) {
    return writeTextExclusive(supervisorPaths(directory, record.taskId).lost, `${JSON.stringify(record, null, 2)}\n`);
}
function cleanupRecordProblem(taskId) {
    return (value) => {
        if (!isObject(value))
            return "cleanup record must be an object";
        if (value.version !== SUPERVISOR_RECORD_VERSION)
            return "unsupported cleanup record version";
        if (value.taskId !== taskId)
            return "cleanup record taskId mismatch";
        if (!isFiniteNumber(value.at))
            return "cleanup record timestamp is missing";
        if (typeof value.outcome !== "string")
            return "cleanup record outcome is missing";
        return undefined;
    };
}
export function readCleanupRecord(directory, taskId) {
    return readJsonRecord(supervisorPaths(directory, taskId).cleanup, cleanupRecordProblem(taskId)).value;
}
export function writeCleanupRecord(directory, record) {
    writeTextAtomic(supervisorPaths(directory, record.taskId).cleanup, `${JSON.stringify(record, null, 2)}\n`);
}
