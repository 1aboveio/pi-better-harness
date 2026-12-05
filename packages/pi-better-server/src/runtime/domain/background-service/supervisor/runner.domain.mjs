// Generated fixed launch domain from packages/pi-better-background-tasks/src/supervisor/runner.ts. Do not edit directly.
/**
 * Detached local runner: one process or one command-watch loop, owned outside
 * the caller's process group.
 *
 * This module is the source of the emitted executable. Node refuses to strip
 * types for files under `node_modules`, so the shipped entrypoint is the
 * JavaScript closure under `generated/` (see `emit-runner.mjs`); this file is
 * what that closure is generated from and what tests and typechecking read.
 *
 * The runner:
 *
 * 1. re-reads and re-validates the immutable launch record,
 * 2. durably claims the launch token under the cross-process state fence, so a
 *    claim and a `lost` attestation cannot interleave (a lost launch can never
 *    be executed late),
 * 3. spawns the command in its own process group,
 * 4. owns the per-command cap, the watch cadence and the whole-task deadline, and
 * 5. publishes terminal evidence to `result.json` independently of the caller's
 *    lifetime.
 *
 * Signal authority is deliberately narrow:
 * - the direct child is signalled through the retained `ChildProcess` handle
 *   while it has not exited (the handle is the identity), and only if a recorded
 *   start token that is still readable agrees;
 * - the process group is signalled only inside a termination window, and the
 *   delayed escalation rechecks identity first;
 * - a stop or timeout is not published until the group is proven empty (or the
 *   cleanup deadline discloses it as unproven).
 */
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
import { readProcessStartToken } from "../process-identity.domain.mjs";
import { processGroupAlive } from "./identity.domain.mjs";
import { appendEvent, appendStreamBytes, claimLaunch, ensureSupervisorTaskDir, readLaunchRecord, readStopRequest, writeCommandRecord, writeTerminalRecord, writeTextAtomic, } from "./store.domain.mjs";
import { DEFAULT_TERMINAL_TAIL_BYTES, DEFAULT_WATCH_INTERVAL_MS, SUPERVISOR_GROUP_CLEANUP_DEADLINE_MS, SUPERVISOR_POLL_MS, SUPERVISOR_RECORD_VERSION, SUPERVISOR_RUNNER_VERSION, SUPERVISOR_TERMINATION_GRACE_MS, } from "./types.domain.mjs";
/** How long the runner waits for `close` after the child reported `exit`. */
const PIPE_CLOSE_GRACE_MS = 1_000;
function createCapture() {
    return { chunks: [], stored: 0, discarded: 0, truncated: false };
}
/** Same bounded-capture rule as `runCommandOnce`: store a cap, count what was dropped. */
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
/** Last `maxBytes` bytes without starting mid-codepoint. */
function utf8Tail(buffer, maxBytes) {
    if (buffer.length <= maxBytes)
        return buffer;
    let start = buffer.length - maxBytes;
    while (start < buffer.length && (buffer[start] & 0xc0) === 0x80)
        start += 1;
    return buffer.subarray(start);
}
/** Last `maxBytes` bytes of a stream, as text. */
function sinkTailText(sink, maxBytes = DEFAULT_TERMINAL_TAIL_BYTES) {
    return utf8Tail(Buffer.concat(sink.tail, sink.tailBytes), maxBytes).toString("utf8");
}
/** Last `maxBytes` bytes of captured text, so the durable record stays bounded. */
function tailText(text, maxBytes = DEFAULT_TERMINAL_TAIL_BYTES) {
    const buffer = Buffer.from(text, "utf8");
    return buffer.length <= maxBytes ? text : utf8Tail(buffer, maxBytes).toString("utf8");
}
/** Stream one chunk to its own log, capped per stream, keeping a bounded tail for evidence. */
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
    // Trim lazily so a chatty process does not recopy the tail on every chunk.
    if (sink.tailBytes > DEFAULT_TERMINAL_TAIL_BYTES * 2) {
        const keep = utf8Tail(Buffer.concat(sink.tail, sink.tailBytes), DEFAULT_TERMINAL_TAIL_BYTES);
        sink.tail = [keep];
        sink.tailBytes = keep.length;
    }
}
/** Coalesce stream bursts while retaining the timestamp of the last byte, including discarded output. */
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
    // Create the evidence files up front: a consumer that sees a terminal record
    // may read them, and a command that wrote nothing still has empty logs.
    for (const path of [paths.stdout, paths.stderr, paths.events]) {
        try {
            closeSync(openSync(path, "a", 0o600));
        }
        catch {
            // An unwritable log is reported through the terminal record, not a crash.
        }
    }
    return {
        paths,
        stdout: createStreamSink(paths.stdout),
        stderr: createStreamSink(paths.stderr),
    };
}
/** True when a stop was requested, by the durable request file or by a signal to this runner. */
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
/**
 * Run one command under termination and cleanup control.
 *
 * The resolved outcome always carries the cleanup verdict, so a caller can only
 * publish a stop/timeout after the process group was killed and proven empty
 * (or the cleanup deadline disclosed it as unproven).
 */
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
        /** First time the group looked empty; two spaced observations are required. */
        let firstEmptyAt;
        /**
         * Set once the runner can no longer prove the numeric pgid still names its
         * group. A pgid is addressable evidence only while the group's leader is
         * owned and verified; after that a recycled id is indistinguishable, so the
         * cleanup is reported unproven and no further group signal is sent.
         */
        let identityUnproven = false;
        const arm = (ms, fn) => {
            // Kept referenced: after the child exits, these timers are what keep the
            // runner alive long enough to finish group cleanup and publish evidence.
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
        /** The handle is the identity: only a child that has not exited is ours to signal. */
        const ownsDirect = () => child.exitCode === null && child.signalCode === null;
        /** A recorded token must not disagree with the live process. */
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
        /** Stop addressing the numeric pgid; the cleanup will be reported unproven. */
        const markGroupUnproven = () => {
            identityUnproven = true;
            if (termination !== undefined && cleanup === "pending") {
                cleanup = "unproven";
                tryPublish();
            }
        };
        /**
         * A group signal is authorized only while the leader is still owned by the
         * retained handle and its recorded start token agrees. The leader is then a
         * live member of the group, so the pgid cannot have been recycled. Once it
         * exits, no surviving member's identity can be proven from here, so the
         * runner refuses the group signal instead of risking a foreign group.
         */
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
                // The wrapper owns the sole job handle. Its exit closes the job and stops the tree.
                if (!exited)
                    return;
                cleanup = identityUnproven ? "unproven" : "empty";
                tryPublish();
                return;
            }
            const observedAt = Date.now();
            const alive = pid !== undefined && processGroupAlive(pid);
            if (!alive) {
                // One empty observation can be a transient (the group is reserved while a
                // member is alive, so a single miss is not proof). Require it to hold
                // across a short window before reporting the group empty.
                firstEmptyAt ??= observedAt;
                if (observedAt - firstEmptyAt < 50) {
                    groupPoll = setTimeout(pollGroupUntilEmpty, 25);
                    return;
                }
                // Empty is only "cleanup proven" when identity was never lost; after the
                // leader exited the emptiness was not established by a proven cleanup.
                cleanup = identityUnproven ? "unproven" : "empty";
                tryPublish();
                return;
            }
            firstEmptyAt = undefined;
            if (!(ownsDirect() && tokenAgrees())) {
                // The leader is gone and the group still has members. Do not signal a
                // pgid we cannot prove, and do not claim the cleanup.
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
            // Watch for an early, cooperative exit from the first millisecond; the
            // group is only reported empty once it truly is.
            pollGroupUntilEmpty();
            // Keep the escalation independent of the child's own exit: a TERM-resistant
            // descendant must still be killed after the direct child is gone.
            arm(SUPERVISOR_TERMINATION_GRACE_MS, () => {
                // Direct-child signals are authorized by the retained handle. The group
                // signal is authorized only while that leader is still owned.
                // Signal the verified group before killing its identity anchor. Killing
                // the leader first lets the kernel reap it before group authorization.
                signalGroup("SIGKILL");
                signalDirect("SIGKILL");
            });
            // Hard bound: never leave the caller waiting on a process the kernel keeps
            // alive; disclose cleanup as unproven instead.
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
            // `close` waits for the pipes; a surviving grandchild can hold them past the exit.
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
    // The event line goes first: a reader that sees a terminal record can rely on
    // the lifecycle trace already being present.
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
/** Wait out the cadence, staying responsive to a stop request. True means stop. */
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
                    // Recording the live identity is best effort; the check itself must still run.
                }
            },
        });
        if (ctx.finalized)
            return;
        ctx.checks += 1;
        ctx.progress(outcome.endedAt, watchOutcomeFingerprint({ ...asCommandResult(outcome), ...(outcome.spawnError ? { error: outcome.spawnError } : {}) }));
        // Per-check output keeps the streams apart: stdout bytes in stdout.log, stderr in stderr.log.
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
        // Production ordering: validate both conditions, evaluate both, then let
        // failure win before success. A JSON-path parse error keeps the watch
        // running (the condition itself was valid at launch).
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
                // Identity is best effort; execution and terminal evidence are not.
            }
        },
    });
    if (ctx.finalized)
        return;
    appendEvent(ctx.paths.events, `spawn pid=${ctx.command?.pid ?? "unknown"} pgid=${ctx.command?.pgid ?? "unknown"} cwd=${cwd} argv=${JSON.stringify(argv)}`);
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
        claimedAt: Date.now(),
    });
    if (claim.status !== "claimed") {
        // Neither a lost launch, an existing claim, nor a terminal record may ever
        // execute again. This is the durable refusal, not a heuristic.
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
    // The command's own child handle and timers keep this process alive after main
    // returns; finalize() writes the terminal record and exits.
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
    // The runner's exit code reports runner health, not the command verdict: a
    // recorded failure still exits 0 because the evidence was durably written.
    process.exitCode = main();
}
