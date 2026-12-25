// Generated fixed launch domain from packages/pi-better-background-tasks/src/supervisor/runner.ts. Do not edit directly.
import { taskDeadline } from "../shared-operation-coordinator/src/task-lifetime.domain.mjs";
import { spawn } from "node:child_process";
import { closeSync, openSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { watchOutcomeFingerprint } from "../watch-fingerprint.domain.mjs";
import { evaluateCondition, validateCondition } from "../conditions.domain.mjs";
import { completeUtf8Length, stopProcessGroup, utf8PrefixLength } from "../process.domain.mjs";
import { ownWindowsWorkerTree } from "../shared-windows-native.mjs";
import { readLinuxStartToken, readProcessStartToken } from "../process-identity.domain.mjs";
import { processGroupAlive } from "./identity.domain.mjs";
import { appendEvent, appendStreamBytes, claimLaunch, ensureSupervisorTaskDir, readLaunchRecord, readStopRequest, writeCommandRecord, writeTerminalRecord, writeTextAtomic, } from "./store.domain.mjs";
import { DEFAULT_TERMINAL_TAIL_BYTES, DEFAULT_WATCH_INTERVAL_MS, SUPERVISOR_GROUP_CLEANUP_DEADLINE_MS, SUPERVISOR_POLL_MS, SUPERVISOR_RECORD_VERSION, SUPERVISOR_RUNNER_VERSION, SUPERVISOR_TERMINATION_GRACE_MS, } from "./types.domain.mjs";
const PIPE_CLOSE_GRACE_MS = 1_000;
function createCapture() {
    return { chunks: [], stored: 0, discarded: 0, truncated: false };
}
function captureChunk(target, chunk, maxBytes) {
    if (target.truncated) {
        target.discarded += chunk.length;
        return;
    }
    const room = maxBytes - target.stored;
    if (chunk.length <= room) {
        target.chunks.push(chunk);
        target.stored += chunk.length;
        return;
    }
    const take = utf8PrefixLength(chunk, room);
    if (take > 0) {
        target.chunks.push(chunk.subarray(0, take));
        target.stored += take;
    }
    target.discarded += chunk.length - take;
    target.truncated = true;
}
function finishCapture(target) {
    const stored = Buffer.concat(target.chunks, target.stored);
    const keep = target.truncated ? completeUtf8Length(stored) : stored.length;
    return {
        text: stored.subarray(0, keep).toString("utf8"),
        discardedBytes: target.discarded + (stored.length - keep),
    };
}
function createStreamSink(path) {
    return { path, bytes: 0, discardedBytes: 0, tail: [], tailBytes: 0 };
}
function utf8Tail(buffer, maxBytes) {
    if (buffer.length <= maxBytes)
        return buffer;
    let start = buffer.length - maxBytes;
    while (start < buffer.length && (buffer[start] & 0xc0) === 0x80)
        start += 1;
    return buffer.subarray(start);
}
function sinkTailText(sink, maxBytes = DEFAULT_TERMINAL_TAIL_BYTES) {
    return utf8Tail(Buffer.concat(sink.tail, sink.tailBytes), maxBytes).toString("utf8");
}
function tailText(text, maxBytes = DEFAULT_TERMINAL_TAIL_BYTES) {
    const buffer = Buffer.from(text, "utf8");
    return buffer.length <= maxBytes ? text : utf8Tail(buffer, maxBytes).toString("utf8");
}
function streamChunk(sink, chunk, maxBytes) {
    if (chunk.length === 0)
        return;
    const room = maxBytes - sink.bytes;
    const take = room <= 0 ? 0 : chunk.length <= room ? chunk.length : utf8PrefixLength(chunk, room);
    if (take > 0) {
        appendStreamBytes(sink.path, chunk.subarray(0, take));
        sink.bytes += take;
    }
    sink.discardedBytes += chunk.length - take;
    if (take === 0)
        return;
    sink.tail.push(chunk.subarray(0, take));
    sink.tailBytes += take;
    if (sink.tailBytes > DEFAULT_TERMINAL_TAIL_BYTES * 2) {
        const keep = utf8Tail(Buffer.concat(sink.tail, sink.tailBytes), DEFAULT_TERMINAL_TAIL_BYTES);
        sink.tail = [keep];
        sink.tailBytes = keep.length;
    }
}
function progressRecorder(directory) {
    const path = join(directory, "progress.json");
    let pending;
    let timer;
    let lastWrite = 0;
    const flush = () => {
        timer = undefined;
        if (!pending)
            return;
        try {
            writeTextAtomic(path, JSON.stringify(pending));
        }
        catch (error) {
            process.stderr.write(`Could not record Background progress: ${String(error)}\n`);
        }
        lastWrite = Date.now();
    };
    return (observedAt, fingerprint) => {
        if (fingerprint !== undefined && pending?.fingerprint === fingerprint)
            return;
        pending = { observedAt, fingerprint };
        if (timer)
            return;
        const remaining = lastWrite + 1000 - Date.now();
        if (remaining <= 0)
            flush();
        else {
            timer = setTimeout(flush, remaining);
            timer.unref();
        }
    };
}
function startToken(pid) {
    return pid === undefined ? undefined : readProcessStartToken(pid);
}
function capReason(seconds) {
    return `timeout: the Background tasks command time limit of ${seconds}s was reached`;
}
function oneLine(text) {
    return text.replace(/\s+/g, " ").trim();
}
function openStreams(directory, taskId) {
    const paths = ensureSupervisorTaskDir(directory, taskId);
    for (const path of [paths.stdout, paths.stderr, paths.events]) {
        try {
            closeSync(openSync(path, "a", 0o600));
        }
        catch {
        }
    }
    return {
        paths,
        stdout: createStreamSink(paths.stdout),
        stderr: createStreamSink(paths.stderr),
    };
}
function observeStop(ctx) {
    if (ctx.stopRequested)
        return true;
    const request = readStopRequest(ctx.directory, ctx.taskId);
    if (!request)
        return false;
    ctx.stopRequested = true;
    appendEvent(ctx.paths.events, `stop request observed requested_at=${request.requestedAt}${request.reason ? ` reason=${oneLine(request.reason)}` : ""}`);
    return true;
}
function runChild(ctx, plan) {
    return new Promise((resolveOutcome) => {
        const stdoutCapture = createCapture();
        const stderrCapture = createCapture();
        const startedAt = Date.now();
        let child;
        try {
            const job = process.platform === "win32";
            const executable = job ? process.execPath : plan.argv[0];
            const args = job ? [fileURLToPath(import.meta.url), "--windows-command", ...plan.argv] : plan.argv.slice(1);
            child = spawn(executable, args, {
                cwd: plan.cwd,
                env: process.env,
                detached: true,
                stdio: job ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
                windowsHide: process.platform === "win32",
            });
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            resolveOutcome({
                startedAt,
                endedAt: Date.now(),
                exitCode: null,
                exitSignal: null,
                timedOut: false,
                cancelled: false,
                cleanup: "none",
                spawnError: message,
                stdout: "",
                stderr: message,
                stdoutDiscardedBytes: 0,
                stderrDiscardedBytes: 0,
            });
            return;
        }
        const pid = child.pid;
        const pgid = pid;
        const ownedStartToken = startToken(pid);
        if (pid !== undefined) {
            plan.onSpawn?.({ pid, pgid, pidStartTime: ownedStartToken });
        }
        let termination;
        let cleanup = "none";
        let exited = false;
        let captureClosed = false;
        let exitCode = null;
        let exitSignal = null;
        let spawnError;
        let settled = false;
        const timers = [];
        let groupPoll;
        let stopPoll;
        let firstEmptyAt;
        let identityUnproven = false;
        const arm = (ms, fn) => {
            const timer = setTimeout(fn, Math.max(1, ms));
            timers.push(timer);
            return timer;
        };
        const clearTimers = () => {
            for (const timer of timers)
                clearTimeout(timer);
            if (groupPoll)
                clearTimeout(groupPoll);
            if (stopPoll)
                clearInterval(stopPoll);
        };
        const ownsDirect = () => child.exitCode === null && child.signalCode === null;
        const tokenAgrees = () => {
            if (pid === undefined || ownedStartToken === undefined)
                return true;
            const current = readProcessStartToken(pid);
            return current === undefined || current === ownedStartToken;
        };
        const signalDirect = (signal) => {
            if (!ownsDirect() || !tokenAgrees())
                return false;
            try {
                child.kill(signal);
                return true;
            }
            catch {
                return false;
            }
        };
        const markGroupUnproven = () => {
            identityUnproven = true;
            if (termination !== undefined && cleanup === "pending") {
                cleanup = "unproven";
                tryPublish();
            }
        };
        const signalGroup = (signal) => {
            if (pid === undefined || !ownsDirect() || !tokenAgrees()) {
                markGroupUnproven();
                return false;
            }
            if (!processGroupAlive(pid))
                return false;
            try {
                stopProcessGroup(pid, pid, signal);
                return true;
            }
            catch {
                return false;
            }
        };
        const pollGroupUntilEmpty = () => {
            if (settled || cleanup !== "pending")
                return;
            if (process.platform === "win32") {
                if (!exited)
                    return;
                cleanup = identityUnproven ? "unproven" : "empty";
                tryPublish();
                return;
            }
            const observedAt = Date.now();
            const alive = pid !== undefined && processGroupAlive(pid);
            if (!alive) {
                firstEmptyAt ??= observedAt;
                if (observedAt - firstEmptyAt < 50) {
                    groupPoll = setTimeout(pollGroupUntilEmpty, 25);
                    return;
                }
                cleanup = identityUnproven ? "unproven" : "empty";
                tryPublish();
                return;
            }
            firstEmptyAt = undefined;
            if (!(ownsDirect() && tokenAgrees())) {
                markGroupUnproven();
                return;
            }
            if (observedAt >= (termination?.startedAt ?? 0) + SUPERVISOR_GROUP_CLEANUP_DEADLINE_MS) {
                cleanup = "unproven";
                tryPublish();
                return;
            }
            groupPoll = setTimeout(pollGroupUntilEmpty, 25);
        };
        const requestTermination = (reason, kind) => {
            if (termination !== undefined || settled)
                return;
            termination = { reason, kind, startedAt: Date.now() };
            cleanup = "pending";
            const direct = signalDirect("SIGTERM");
            if (process.platform === "win32")
                identityUnproven = !direct;
            else
                signalGroup("SIGTERM");
            pollGroupUntilEmpty();
            arm(SUPERVISOR_TERMINATION_GRACE_MS, () => {
                signalGroup("SIGKILL");
                signalDirect("SIGKILL");
            });
            arm(SUPERVISOR_GROUP_CLEANUP_DEADLINE_MS + PIPE_CLOSE_GRACE_MS, () => {
                if (cleanup === "pending")
                    cleanup = "unproven";
                if (!exited) {
                    exited = true;
                    captureClosed = true;
                }
                tryPublish();
            });
        };
        const tryPublish = () => {
            if (settled)
                return;
            if (!exited || !captureClosed)
                return;
            if (termination !== undefined && cleanup === "pending")
                return;
            settled = true;
            clearTimers();
            ctx.cancelActive = undefined;
            const stdout = finishCapture(stdoutCapture);
            const stderr = finishCapture(stderrCapture);
            resolveOutcome({
                startedAt,
                endedAt: Date.now(),
                exitCode,
                exitSignal,
                timedOut: termination?.reason === "timeout",
                cancelled: termination?.reason === "stop",
                cleanup: cleanup,
                ...(spawnError === undefined ? {} : { spawnError }),
                stdout: stdout.text,
                stderr: stderr.text,
                stdoutDiscardedBytes: stdout.discardedBytes,
                stderrDiscardedBytes: stderr.discardedBytes,
            });
        };
        child.stdout?.on("data", (chunk) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (plan.mode === "stream") {
                streamChunk(ctx.stdout, buffer, plan.maxBytes);
                if (buffer.length)
                    ctx.progress(Date.now());
            }
            else
                captureChunk(stdoutCapture, buffer, plan.maxBytes);
        });
        child.stderr?.on("data", (chunk) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (plan.mode === "stream") {
                streamChunk(ctx.stderr, buffer, plan.maxBytes);
                if (buffer.length)
                    ctx.progress(Date.now());
            }
            else
                captureChunk(stderrCapture, buffer, plan.maxBytes);
        });
        child.on("message", message => {
            const result = message;
            if (typeof result?.windowsSpawnError === "string")
                spawnError = result.windowsSpawnError;
        });
        child.on("error", (error) => {
            spawnError = error.message;
            if (plan.mode !== "stream") {
                captureChunk(stderrCapture, Buffer.from(`\n--- spawn error: ${error.message} ---\n`), plan.maxBytes);
            }
            else {
                appendEvent(ctx.paths.events, `spawn error: ${oneLine(error.message)}`);
            }
            exited = true;
            captureClosed = true;
            tryPublish();
        });
        child.on("exit", (code, signal) => {
            exited = true;
            exitCode = code;
            exitSignal = signal;
            if (process.platform === "win32" && cleanup === "pending")
                pollGroupUntilEmpty();
            arm(PIPE_CLOSE_GRACE_MS, () => {
                captureClosed = true;
                tryPublish();
            });
            tryPublish();
        });
        child.on("close", (code, signal) => {
            exited = true;
            captureClosed = true;
            exitCode ??= code;
            exitSignal ??= signal;
            tryPublish();
        });
        stopPoll = setInterval(() => {
            if (!observeStop(ctx))
                return;
            requestTermination("stop", "task");
        }, SUPERVISOR_POLL_MS);
        ctx.cancelActive = () => requestTermination("stop", "task");
        if (plan.killAt !== undefined) {
            arm(plan.killAt - Date.now(), () => {
                appendEvent(ctx.paths.events, plan.killKind === "cap" ? "command time limit reached" : "task deadline reached");
                requestTermination("timeout", plan.killKind);
            });
        }
    });
}
function finalize(ctx, terminal) {
    if (ctx.finalized)
        return;
    ctx.finalized = true;
    ctx.cancelActive = undefined;
    const record = {
        version: SUPERVISOR_RECORD_VERSION,
        taskId: ctx.taskId,
        token: ctx.launch.token,
        kind: ctx.launch.kind,
        status: terminal.status,
        attestedBy: "runner",
        reason: terminal.reason,
        exitCode: terminal.exitCode,
        signal: terminal.signal,
        timedOut: terminal.timedOut,
        startedAt: ctx.startedAt,
        endedAt: Date.now(),
        ...(ctx.launch.kind === "watch" ? { checks: ctx.checks } : {}),
        ...(terminal.matchedCondition === undefined ? {} : { matchedCondition: terminal.matchedCondition }),
        ...(terminal.matchedValue === undefined ? {} : { matchedValue: terminal.matchedValue }),
        ...(terminal.lastCheck === undefined ? {} : { lastCheck: terminal.lastCheck }),
        ...(terminal.lastOutput === undefined ? {} : { lastOutput: terminal.lastOutput }),
        ...(terminal.groupCleanup === undefined ? {} : { groupCleanup: terminal.groupCleanup }),
        stdoutBytes: ctx.stdout.bytes,
        stderrBytes: ctx.stderr.bytes,
        stdoutDiscardedBytes: ctx.stdout.discardedBytes,
        stderrDiscardedBytes: ctx.stderr.discardedBytes,
        logs: { stdout: ctx.paths.stdout, stderr: ctx.paths.stderr, events: ctx.paths.events },
        runner: { pid: ctx.runnerPid, pidStartTime: ctx.runnerPidStartTime },
        ...(ctx.command === undefined
            ? {}
            : { command: { pid: ctx.command.pid, pgid: ctx.command.pgid, pidStartTime: ctx.command.pidStartTime } }),
        ...(terminal.error === undefined ? {} : { error: terminal.error }),
    };
    appendEvent(ctx.paths.events, `terminal status=${record.status} attested_by=runner reason=${oneLine(record.reason)} exit=${record.exitCode ?? "null"} `
        + `signal=${record.signal ?? "null"} timed_out=${record.timedOut}`
        + `${record.groupCleanup === undefined ? "" : ` group_cleanup=${record.groupCleanup}`}`
        + `${ctx.launch.kind === "watch" ? ` checks=${ctx.checks}` : ""}`);
    const written = writeTerminalRecord(ctx.directory, record);
    if (!written) {
        appendEvent(ctx.paths.events, "a terminal record already existed; it was not overwritten");
    }
    process.exit(0);
}
function cancelledTerminal(reason, cleanup, lastCheck) {
    return {
        status: "cancelled",
        reason,
        exitCode: lastCheck?.exitCode ?? null,
        signal: lastCheck?.signal ?? null,
        timedOut: false,
        groupCleanup: cleanup,
        ...(lastCheck ? { lastCheck } : {}),
    };
}
function asCommandResult(outcome) {
    return {
        exitCode: outcome.exitCode,
        signal: outcome.exitSignal,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        startedAt: outcome.startedAt,
        endedAt: outcome.endedAt,
        ...(outcome.timedOut ? { timedOut: true } : {}),
    };
}
function evidenceOf(outcome, matched) {
    return {
        startedAt: outcome.startedAt,
        endedAt: outcome.endedAt,
        durationMs: Math.max(0, outcome.endedAt - outcome.startedAt),
        exitCode: outcome.exitCode,
        signal: outcome.exitSignal === null ? null : String(outcome.exitSignal),
        ...(outcome.timedOut ? { timedOut: true } : {}),
        stdout: tailText(outcome.stdout),
        stderr: tailText(outcome.stderr),
        ...(outcome.stdoutDiscardedBytes > 0 ? { stdoutDiscardedBytes: outcome.stdoutDiscardedBytes } : {}),
        ...(outcome.stderrDiscardedBytes > 0 ? { stderrDiscardedBytes: outcome.stderrDiscardedBytes } : {}),
        ...(matched?.condition === undefined ? {} : { matchedCondition: matched.condition }),
        ...(matched?.value === undefined ? {} : { matchedValue: matched.value }),
    };
}
function nextCheckDelay(intervalMs, deadlineAt) {
    if (deadlineAt === undefined)
        return intervalMs;
    return Math.max(0, Math.min(intervalMs, deadlineAt - Date.now()));
}
async function waitForNextCheck(ctx, delayMs) {
    const until = Date.now() + delayMs;
    while (!ctx.finalized) {
        if (observeStop(ctx))
            return true;
        const remaining = until - Date.now();
        if (remaining <= 0)
            return false;
        await delay(Math.min(SUPERVISOR_POLL_MS, remaining));
    }
    return true;
}
async function runWatch(ctx) {
    const intervalMs = ctx.launch.intervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
    const deadlineAt = taskDeadline(ctx.launch.createdAt, ctx.launch.taskTimeoutMs === undefined ? undefined : ctx.startedAt + ctx.launch.taskTimeoutMs);
    while (!ctx.finalized) {
        if (observeStop(ctx)) {
            finalize(ctx, cancelledTerminal("stopped by request", "none"));
            return;
        }
        if (Date.now() >= deadlineAt) {
            finalize(ctx, { status: "timed_out", reason: "timeout", exitCode: null, signal: null, timedOut: true, groupCleanup: "none" });
            return;
        }
        const remaining = Math.max(1, deadlineAt - Date.now());
        const capMs = ctx.launch.commandTimeoutMs;
        const pollTimeoutMs = capMs === undefined ? remaining : Math.min(remaining, capMs);
        const capBound = capMs !== undefined && capMs < remaining;
        const checkStartedAt = Date.now();
        const outcome = await runChild(ctx, {
            argv: ctx.launch.command.argv,
            cwd: ctx.launch.command.cwd,
            ...(pollTimeoutMs === undefined ? {} : { killAt: checkStartedAt + pollTimeoutMs }),
            killKind: capBound ? "cap" : "task",
            mode: "buffer",
            maxBytes: ctx.launch.maxLogBytes,
            attempt: ctx.checks + 1,
            onSpawn: (identity) => {
                ctx.command = { ...identity, startedAt: checkStartedAt, attempt: ctx.checks + 1 };
                try {
                    writeCommandRecord(ctx.directory, {
                        version: SUPERVISOR_RECORD_VERSION,
                        taskId: ctx.taskId,
                        token: ctx.launch.token,
                        runnerPid: ctx.runnerPid,
                        pid: identity.pid,
                        pgid: identity.pgid,
                        pidStartTime: identity.pidStartTime,
                        startedAt: checkStartedAt,
                        attempt: ctx.checks + 1,
                    });
                }
                catch {
                }
            },
        });
        if (ctx.finalized)
            return;
        ctx.checks += 1;
        ctx.progress(outcome.endedAt, watchOutcomeFingerprint({ ...asCommandResult(outcome), ...(outcome.spawnError ? { error: outcome.spawnError } : {}) }));
        streamChunk(ctx.stdout, Buffer.from(outcome.stdout), ctx.launch.maxLogBytes);
        streamChunk(ctx.stderr, Buffer.from(outcome.stderr), ctx.launch.maxLogBytes);
        appendEvent(ctx.paths.events, `check #${ctx.checks} exit=${outcome.exitCode ?? "null"} signal=${outcome.exitSignal ?? "null"} `
            + `duration_ms=${Math.max(0, outcome.endedAt - outcome.startedAt)} timed_out=${outcome.timedOut}`
            + `${outcome.cancelled ? " cancelled=true" : ""}`
            + `${capBound ? " cap_bound=true" : ""}`
            + `${outcome.cleanup === "none" ? "" : ` group_cleanup=${outcome.cleanup}`}`);
        if (outcome.cancelled || observeStop(ctx)) {
            finalize(ctx, cancelledTerminal("stopped by request", outcome.cleanup, evidenceOf(outcome)));
            return;
        }
        if (outcome.timedOut) {
            const reason = capBound ? capReason(ctx.launch.commandTimeoutMs / 1000) : "timeout";
            finalize(ctx, {
                status: "timed_out",
                reason,
                exitCode: outcome.exitCode,
                signal: outcome.exitSignal === null ? null : String(outcome.exitSignal),
                timedOut: true,
                groupCleanup: outcome.cleanup,
                lastCheck: evidenceOf(outcome),
            });
            return;
        }
        if (outcome.spawnError !== undefined) {
            finalize(ctx, {
                status: "failed",
                reason: `the watch check could not run: ${outcome.spawnError}`,
                exitCode: outcome.exitCode,
                signal: null,
                timedOut: false,
                lastCheck: evidenceOf(outcome),
                error: outcome.spawnError,
            });
            return;
        }
        const conditionErrors = [];
        for (const [name, condition] of [["success_when", ctx.launch.successWhen], ["failure_when", ctx.launch.failureWhen]]) {
            const invalid = condition ? validateCondition(condition) : undefined;
            if (invalid) {
                finalize(ctx, {
                    status: "failed",
                    reason: `${name}: ${invalid}`,
                    exitCode: outcome.exitCode,
                    signal: outcome.exitSignal === null ? null : String(outcome.exitSignal),
                    timedOut: false,
                    lastCheck: evidenceOf(outcome),
                });
                return;
            }
        }
        const failure = ctx.launch.failureWhen ? evaluateCondition(ctx.launch.failureWhen, asCommandResult(outcome)) : undefined;
        const success = ctx.launch.successWhen ? evaluateCondition(ctx.launch.successWhen, asCommandResult(outcome)) : undefined;
        for (const [name, match] of [["failure_when", failure], ["success_when", success]]) {
            if (match?.error)
                conditionErrors.push(`${name}: ${match.error}`);
        }
        if (failure?.matched) {
            finalize(ctx, {
                status: "failed",
                reason: "failure condition matched",
                exitCode: outcome.exitCode,
                signal: outcome.exitSignal === null ? null : String(outcome.exitSignal),
                timedOut: false,
                matchedCondition: ctx.launch.failureWhen,
                matchedValue: failure.value,
                lastCheck: evidenceOf(outcome, { condition: ctx.launch.failureWhen, value: failure.value }),
            });
            return;
        }
        if (conditionErrors.length > 0) {
            appendEvent(ctx.paths.events, `condition error (the watch keeps running): ${oneLine(conditionErrors.join("; "))}`);
        }
        else if (success?.matched) {
            finalize(ctx, {
                status: "succeeded",
                reason: "success condition matched",
                exitCode: outcome.exitCode,
                signal: outcome.exitSignal === null ? null : String(outcome.exitSignal),
                timedOut: false,
                matchedCondition: ctx.launch.successWhen,
                matchedValue: success.value,
                lastCheck: evidenceOf(outcome, { condition: ctx.launch.successWhen, value: success.value }),
            });
            return;
        }
        if (await waitForNextCheck(ctx, nextCheckDelay(intervalMs, deadlineAt))) {
            finalize(ctx, cancelledTerminal("stopped by request", "none"));
            return;
        }
    }
}
async function runProcess(ctx) {
    const { argv, cwd } = ctx.launch.command;
    const deadlineAt = taskDeadline(ctx.launch.createdAt, ctx.launch.taskTimeoutMs === undefined ? undefined : ctx.startedAt + ctx.launch.taskTimeoutMs);
    if (Date.now() >= deadlineAt) {
        finalize(ctx, { status: "timed_out", reason: "timeout", exitCode: null, signal: null, timedOut: true, groupCleanup: "none" });
        return;
    }
    const capAt = ctx.launch.commandTimeoutMs === undefined ? undefined : ctx.startedAt + ctx.launch.commandTimeoutMs;
    const capBound = capAt !== undefined && capAt <= deadlineAt;
    const killAt = capBound ? capAt : deadlineAt;
    const outcome = await runChild(ctx, {
        argv,
        cwd,
        ...(killAt === undefined ? {} : { killAt }),
        killKind: capBound ? "cap" : "task",
        mode: "stream",
        maxBytes: ctx.launch.maxLogBytes,
        attempt: 1,
        onSpawn: (identity) => {
            ctx.command = { ...identity, startedAt: Date.now(), attempt: 1 };
            appendEvent(ctx.paths.events, `spawn pid=${identity.pid} pgid=${identity.pgid ?? "unknown"} cwd=${cwd} argv=${JSON.stringify(argv)}`);
            try {
                writeCommandRecord(ctx.directory, {
                    version: SUPERVISOR_RECORD_VERSION,
                    taskId: ctx.taskId,
                    token: ctx.launch.token,
                    runnerPid: ctx.runnerPid,
                    pid: identity.pid,
                    pgid: identity.pgid,
                    pidStartTime: identity.pidStartTime,
                    startedAt: ctx.command.startedAt,
                    attempt: 1,
                });
            }
            catch {
            }
        },
    });
    if (ctx.finalized)
        return;
    const lastOutput = { stdout: sinkTailText(ctx.stdout), stderr: sinkTailText(ctx.stderr) };
    if (outcome.spawnError !== undefined) {
        finalize(ctx, {
            status: "failed",
            reason: `could not start the command: ${outcome.spawnError}`,
            exitCode: null,
            signal: null,
            timedOut: false,
            lastOutput,
            error: outcome.spawnError,
        });
        return;
    }
    if (outcome.cancelled) {
        finalize(ctx, {
            status: "cancelled",
            reason: "stopped by request",
            exitCode: outcome.exitCode,
            signal: outcome.exitSignal === null ? null : String(outcome.exitSignal),
            timedOut: false,
            groupCleanup: outcome.cleanup,
            lastOutput,
        });
        return;
    }
    if (outcome.timedOut) {
        finalize(ctx, {
            status: "timed_out",
            reason: capBound ? capReason(ctx.launch.commandTimeoutMs / 1000) : "timeout",
            exitCode: outcome.exitCode,
            signal: outcome.exitSignal === null ? null : String(outcome.exitSignal),
            timedOut: true,
            groupCleanup: outcome.cleanup,
            lastOutput,
        });
        return;
    }
    const ok = outcome.exitCode === 0;
    finalize(ctx, {
        status: ok ? "succeeded" : "failed",
        reason: ok
            ? "process exited with code 0"
            : `process exited with code ${outcome.exitCode ?? "unknown"}${outcome.exitSignal ? ` (${outcome.exitSignal})` : ""}`,
        exitCode: outcome.exitCode,
        signal: outcome.exitSignal === null ? null : String(outcome.exitSignal),
        timedOut: false,
        groupCleanup: outcome.cleanup,
        lastOutput,
    });
}
function main() {
    const [directory, taskId] = process.argv.slice(2);
    if (!directory || !taskId) {
        process.stderr.write("usage: runner.mjs <supervisor-directory> <taskId>\n");
        return 2;
    }
    const launchRead = readLaunchRecord(directory, taskId);
    if (!launchRead.value) {
        process.stderr.write(`supervisor runner: ${launchRead.missing ? "no launch record" : launchRead.error} for ${taskId}\n`);
        return 2;
    }
    const launch = launchRead.value;
    const { paths, stdout, stderr } = openStreams(directory, taskId);
    const runnerPidStartTime = startToken(process.pid);
    const claim = claimLaunch(directory, taskId, {
        version: SUPERVISOR_RECORD_VERSION,
        taskId,
        token: launch.token,
        pid: process.pid,
        pidStartTime: runnerPidStartTime,
        linuxStartToken: readLinuxStartToken(process.pid),
        claimedAt: Date.now(),
    });
    if (claim.status !== "claimed") {
        const detail = claim.status === "lost"
            ? "the launch is recorded lost; a late execution is refused"
            : claim.status === "terminal"
                ? "a terminal record already exists"
                : `the token is already claimed by pid ${claim.claim.pid}`;
        appendEvent(paths.events, `runner ${process.pid} refused the launch: ${detail}; no command was executed`);
        return 0;
    }
    const ctx = {
        directory,
        taskId,
        launch,
        paths,
        runnerPid: process.pid,
        runnerPidStartTime,
        startedAt: Date.now(),
        checks: 0,
        stdout,
        stderr,
        progress: progressRecorder(paths.dir),
        stopRequested: false,
        finalized: false,
    };
    ctx.progress(ctx.startedAt);
    appendEvent(paths.events, `claimed runner_pid=${process.pid} runner_version=${SUPERVISOR_RUNNER_VERSION} kind=${launch.kind} cwd=${launch.command.cwd}`);
    const onSignal = (signal) => {
        appendEvent(paths.events, `runner received ${signal}`);
        ctx.stopRequested = true;
        if (ctx.cancelActive)
            ctx.cancelActive();
        else
            finalize(ctx, cancelledTerminal("stopped by request", "none"));
    };
    process.on("SIGTERM", () => onSignal("SIGTERM"));
    process.on("SIGINT", () => onSignal("SIGINT"));
    if (observeStop(ctx)) {
        finalize(ctx, cancelledTerminal("stopped before the command started", "none"));
        return 0;
    }
    const run = launch.kind === "watch" ? runWatch(ctx) : runProcess(ctx);
    void run.catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        appendEvent(paths.events, `runner error: ${oneLine(message)}`);
        finalize(ctx, { status: "failed", reason: `supervisor runner error: ${message}`, exitCode: null, signal: null, timedOut: false, error: message });
    });
    return 0;
}
function invokedAsEntrypoint() {
    const invoked = process.argv[1];
    if (!invoked)
        return false;
    const resolveReal = (path) => {
        try {
            return realpathSync(path);
        }
        catch {
            return resolve(path);
        }
    };
    return resolveReal(invoked) === resolveReal(fileURLToPath(import.meta.url));
}
if (invokedAsEntrypoint() && process.platform === "win32" && process.argv[2] === "--windows-command") {
    try {
        ownWindowsWorkerTree();
        const child = spawn(process.argv[3], process.argv.slice(4), { stdio: "inherit", windowsHide: true });
        child.on("error", error => {
            process.send?.({ windowsSpawnError: error.message });
            process.exitCode = 1;
        });
        child.on("exit", code => { process.exitCode = code ?? 1; });
    }
    catch (error) {
        process.send?.({ windowsSpawnError: String(error) });
        process.exitCode = 1;
    }
}
else if (invokedAsEntrypoint()) {
    process.exitCode = main();
}
