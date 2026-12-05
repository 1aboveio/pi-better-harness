// Generated fixed launch domain from packages/pi-better-background-tasks/src/runtime.ts. Do not edit directly.
import { taskDeadline } from "./shared-operation-coordinator/src/task-lifetime.domain.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { WATCH_FINGERPRINT_VERSION, watchOutcomeFingerprint } from "./watch-fingerprint.domain.mjs";
import { readFileSync, statSync } from "node:fs";
import { appendLine, appendTaskOutput, appendWatchResult, retainLogTail, resolveMaxLogBytes } from "./logs.domain.mjs";
import { evaluateCondition, validateCondition } from "./conditions.domain.mjs";
import { commandExecution, inspectOwnedCommandCleanup, parseStepGateFailure, processExists, resolveWindowsLaunchShell, runCommandOnce, runOwnedCommandOnce, spawnCommand, STEP_GATE_COMMAND_ENV, stepGateScript, stopOwnedCommand, stopProcessGroup, validateCommandSpec } from "./process.domain.mjs";
import { currentProcessStartToken, readProcessStartToken } from "./process-identity.domain.mjs";
import { DEFAULT_TMUX_BOOTSTRAP_TIMEOUT_MS, expandSshRemoteTaskPreset } from "./remote-task-preset.domain.mjs";
import { ensureTaskDir, logPathFor, nextTaskId, readMeta, sandboxProfilePathFor, writeMeta } from "./registry.domain.mjs";
import { assertBackgroundExecutionAllowed, backgroundExecutionLimits, confineCommandSpec, isCommandTimeoutSeconds, resolveForegroundSandboxPlan, sandboxProvenance } from "./sandbox.domain.mjs";
import { takeRecoverySnapshot } from "./shared-sandbox-core.domain.mjs";
import { failurePath, readTaskIntent, recordExitFailure, recordFailure, recoverDeclaredOperation, recoverFailure, createFailureAttention, defaultAttention, terminalFailureAttention } from "./failures.domain.mjs";
import { markFailureAttentionDelivered } from "./shared-failure-observations.domain.mjs";
import { getCallbackBatcher } from "./shared-callback-batcher.domain.mjs";
import { formatCallbackFacts } from "./output.domain.mjs";
import { observeTaskStallAttention } from "./stall-attention.domain.mjs";
import { FIRST_WATCH_CHECK_WAIT_MS, isTerminalStatus } from "./types.domain.mjs";
export const DEFAULT_WATCH_TIMEOUT_SECONDS = 15 * 60;
/** Consecutive blind checks (exit 0, stderr, no condition matched) before a watch is flagged (#359). */
export const DEFAULT_BLIND_CHECKS = 3;
/** How long bg_task_watch waits for the first check before returning (#359). */
export { FIRST_WATCH_CHECK_WAIT_MS } from "./types.domain.mjs";
/** How to fix a false alarm: some tools write progress or warnings to stderr on success. */
export const BLIND_CHECK_HINT = "If the stderr is expected (progress or warnings), redirect it (2>/dev/null) or set blind_checks:0.";
/** Each cached extension factory owns its scheduling and suspension state. */
export function createBackgroundTaskRuntime(attention = createFailureAttention(), deliverCompletion, admission, sourceWork = (_kind, _id, work) => work(), owned = false) {
    const { resumeFailureAttention, scheduleFailureAttention, stopFailureAttention, suspendFailureAttention } = attention;
    const ownedProcesses = new Map();
    const ownedPolls = new Map();
    const ownedStops = new Set();
    async function stopOwnedLocalTask(meta) {
        const ownedProcess = ownedProcesses.get(meta.id);
        const poll = ownedPolls.get(meta.id);
        if (ownedProcess)
            stopOwnedCommand(ownedProcess.child);
        else if (meta.kind === "process" && meta.pid)
            throw new Error("The owned process handle is unavailable");
        poll?.controller.abort();
        if (!ownedProcess && !poll)
            return undefined;
        let timer;
        try {
            const [, check] = await Promise.race([
                Promise.all([ownedProcess?.closed, poll?.settled]),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Owned process cleanup was not confirmed within 3 seconds")), 3_000); }),
            ]);
            if (check) {
                try {
                    appendWatchResult(meta.logPath, check);
                    enforceLogRetention(meta);
                }
                catch (error) {
                    meta.error = `Stopped watch output could not be retained: ${readableError(error)}`;
                }
            }
            return ownedProcess ? inspectOwnedCommandCleanup(ownedProcess.child) : check?.ownedProcessCleanup;
        }
        finally {
            clearTimeout(timer);
        }
    }
    const watcherTimers = new Map();
    const remoteSessionTimers = new Map();
    const processTimeoutTimers = new Map();
    const activeProcessTimeouts = new Set();
    const activeRemoteTasks = new Map();
    const remoteSessionStarts = new Map();
    /** Tasks whose stop in this instance is waiting on an in-flight tmux start, and kills the session itself. */
    const remoteStopsAwaitingStart = new Set();
    const activePolls = new Set();
    const logRetentionTimers = new Map();
    const LOG_RETENTION_CHECK_MS = 1000;
    const handoffTimers = new Map();
    // The handoff check backs off from 250 ms to 4 s while the task keeps running,
    // and returns to 250 ms once its process is gone so the grace period is timed closely.
    const HANDOFF_CHECK_MS = 250;
    const HANDOFF_MAX_CHECK_MS = 4_000;
    const HANDOFF_LOST_GRACE_MS = 5_000;
    let scheduledWorkSuspended = false;
    const REMOTE_SESSION_POLL_MS = 100;
    const BLIND_OPERATION = "watch-blind";
    /** In-flight first checks of watches launched by this instance, keyed by task id. */
    const firstCheckWaiters = new Map();
    /**
     * Wait for a watch's first check, bounded by `timeoutMs` and `signal` (#359). Resolves a pending
     * outcome when the wait ends first, and undefined when this instance did not launch the watch
     * or the watch ended without a check.
     */
    async function awaitFirstWatchCheck(id, timeoutMs = FIRST_WATCH_CHECK_WAIT_MS, signal) {
        const waiter = firstCheckWaiters.get(id);
        if (!waiter)
            return undefined;
        const started = Date.now();
        const pending = (reason) => ({ pending: reason, waitedMs: Date.now() - started });
        if (signal?.aborted)
            return pending("aborted");
        let timer;
        let onAbort;
        const timeout = new Promise((resolve) => {
            // Kept referenced: the launching tool call is waiting on it, and the watch timers are
            // unref'd, so an unref'd wait could let the event loop drain before the first check.
            timer = setTimeout(() => resolve("timeout"), Math.max(0, timeoutMs));
        });
        const aborted = new Promise((resolve) => {
            onAbort = () => resolve("aborted");
            signal?.addEventListener("abort", onAbort, { once: true });
        });
        try {
            const outcome = await Promise.race([waiter.promise, timeout, aborted]);
            if (outcome === "timeout" || outcome === "aborted" || outcome === "suspended")
                return pending(outcome);
            return outcome;
        }
        finally {
            if (timer)
                clearTimeout(timer);
            if (onAbort)
                signal?.removeEventListener("abort", onAbort);
        }
    }
    function settleFirstCheck(id, check) {
        const waiter = firstCheckWaiters.get(id);
        if (!waiter)
            return;
        firstCheckWaiters.delete(id);
        waiter.resolve(check);
    }
    /**
     * Stop this extension instance's scheduled work when its session shuts down (#324).
     *
     * Pi emits session_shutdown for /reload, /new, /resume, fork, session switch,
     * and quit, and the next session loads a fresh extension instance. Work left in
     * the old instance runs with no active session, so a task finishing there used to
     * have its completion callback durably suppressed ("active session identity is
     * unavailable") and the next session never heard about it.
     *
     * After suspension this instance schedules nothing and notifies nothing. Work
     * already in flight (a child's close listener, a remote tmux bootstrap/start, a
     * timeout kill) still records its result in metadata, but leaves the callback to
     * the instance that resumes the task. Processes are not stopped.
     *
     * Resume is per callback origin: session_start resumes only tasks whose origin
     * (cwd and session id) matches the new session. After /reload that is every task
     * of the session. After switching to another session, the previous session's
     * tasks keep running, but their watches do not poll, remote tmux output is not
     * collected, and their `timeout_seconds` deadlines are not enforced until that
     * session is active again; an overdue deadline is enforced immediately on resume.
     * A local process that exits meanwhile, while this Pi process is still running,
     * is recorded as terminal and its callback is delivered when its session resumes;
     * after Pi quits, a resumed task whose process is gone is marked lost instead.
     */
    function suspendScheduledWork() {
        scheduledWorkSuspended = true;
        for (const timer of watcherTimers.values())
            clearTimeout(timer);
        for (const timer of remoteSessionTimers.values())
            clearTimeout(timer);
        for (const timer of processTimeoutTimers.values())
            clearTimeout(timer);
        for (const timer of logRetentionTimers.values())
            clearInterval(timer);
        for (const timer of handoffTimers.values())
            clearTimeout(timer);
        handoffTimers.clear();
        watcherTimers.clear();
        remoteSessionTimers.clear();
        processTimeoutTimers.clear();
        logRetentionTimers.clear();
        // A launch still waiting on a first check that will not run here reports it as still running.
        for (const id of [...firstCheckWaiters.keys()])
            settleFirstCheck(id, "suspended");
        suspendFailureAttention();
    }
    /** Allow scheduling again; called at session_start before running tasks are resumed. */
    function resumeScheduledWork() {
        scheduledWorkSuspended = false;
        resumeFailureAttention();
    }
    /**
     * Persist the launch-time per-command cap with the task metadata. Reload and
     * resume go through `readMeta`, so the value travels as ordinary JSON and the
     * task keeps the cap it launched under.
     */
    function withCommandPolicy(meta, seconds) {
        return seconds === undefined ? meta : { ...meta, commandTimeoutSeconds: seconds };
    }
    /**
     * The step gate applies to a shell command only (#619). A direct argv launch already
     * reports the real exit code, and a structured SSH command runs under remote
     * semantics the local gate cannot observe, so both are refused rather than silently
     * ignored: a gate that quietly does nothing is the masking bug it exists to fix.
     */
    function stepGateRefusal(params) {
        if (params.require_successful_steps !== true)
            return undefined;
        if (params.shell === false) {
            return "Invalid step gate: require_successful_steps needs a shell command; argv with shell:false already reports the real exit code. The task was not started.";
        }
        if (!params.command || params.command.trim().length === 0) {
            return "Invalid step gate: require_successful_steps needs a non-empty shell command. The task was not started.";
        }
        if (params.ssh) {
            return "Invalid step gate: require_successful_steps is local-only and cannot observe a structured ssh command. The task was not started.";
        }
        return undefined;
    }
    /** Read the gate verdict bash wrote at the end of the task log (#619). */
    function readStepGateFailure(meta) {
        try {
            return parseStepGateFailure(readFileSync(meta.logPath, "utf8"), meta.id);
        }
        catch {
            // A swept temp dir or an unreadable log costs the reason, never the verdict.
            return undefined;
        }
    }
    /**
     * The command actually spawned for a gated task: bash runs the gate script and
     * `eval`s the operator's own command from `STEP_GATE_COMMAND_ENV`. Meta keeps the
     * operator's command verbatim, so status, log, and recovery never show the wrapper.
     */
    function withStepGate(spec, id, gated) {
        if (!gated)
            return spec;
        return { ...spec, command: stepGateScript(id), env: { ...spec.env, [STEP_GATE_COMMAND_ENV]: spec.command } };
    }
    function persistedCommandCapSeconds(meta) {
        const value = meta.commandTimeoutSeconds;
        return isCommandTimeoutSeconds(value) ? value : undefined;
    }
    /**
     * A cap that was persisted but is not a valid number of seconds.
     *
     * Metadata can be edited or written by an older build, so a present-but-invalid
     * value must not quietly mean "unlimited": the task fails closed on resume
     * instead of running without the cap the operator asked for.
     */
    function invalidPersistedCommandCap(meta) {
        if (meta.commandTimeoutSeconds === undefined || isCommandTimeoutSeconds(meta.commandTimeoutSeconds))
            return undefined;
        return `Persisted command time limit ${JSON.stringify(meta.commandTimeoutSeconds)} is invalid; the task was not resumed with an unlimited command.`;
    }
    function spawnTask(pi, params, defaultCwd, callbackOrigin, getActiveSession, dependencies = {}) {
        admission?.assert();
        // Resolved before any task directory, log, or metadata exists so a blocked
        // launch leaves nothing behind. Structured SSH must also honor launch restrictions.
        const intent = readTaskIntent(params);
        // A gate that could only be silently ignored is refused before any task state exists (#619).
        const stepGateRefused = stepGateRefusal(params);
        if (stepGateRefused)
            throw new Error(stepGateRefused);
        const stepGated = params.require_successful_steps === true;
        const cwd = params.cwd ?? defaultCwd;
        const sandboxPlan = resolveForegroundSandboxPlan(pi, !!params.ssh, params);
        // The application/shell switches apply before any task state exists, so a
        // refused launch leaves no id, directory, or metadata behind. Structured SSH
        // is checked here too, because its command is a remote shell command. The
        // launch cwd is passed so a relative alias resolves where the task will run.
        assertBackgroundExecutionAllowed(params, sandboxPlan, { remote: Boolean(params.ssh), cwd });
        const commandLimits = backgroundExecutionLimits(sandboxPlan);
        const resolvedWindowsShell = params.ssh || (owned && params.shell === false) ? undefined : resolveWindowsLaunchShell(pi);
        if (owned && !params.ssh)
            validateCommandSpec(params);
        const id = nextTaskId();
        admission?.prepared?.(id);
        const logPath = logPathFor(id);
        ensureTaskDir(id);
        const remoteTask = params.ssh
            ? expandSshRemoteTaskPreset({
                operation: "spawn",
                taskId: id,
                command: params.command,
                cwd,
                env: params.env,
                ssh: params.ssh,
                remote: params.remote,
            }, dependencies.remoteRunner)
            : undefined;
        const operatorSpec = remoteTask?.commandSpec ?? { ...params, cwd, shell: params.shell ?? true, resolvedWindowsShell };
        const commandSpec = withStepGate(operatorSpec, id, stepGated);
        const sandboxNotices = [];
        const launchSpec = remoteTask
            ? commandSpec
            : confineCommandSpec(commandSpec, sandboxPlan, sandboxProfilePathFor(id), {}, (line) => sandboxNotices.push(line));
        const tmuxBacked = remoteTask?.metadata.remote.session === "tmux";
        // Outside project = Write or Write & delete can change files outside the
        // project: start an APFS local snapshot (macOS, background, never blocks).
        const snapshot = !remoteTask && sandboxPlan.confined ? takeRecoverySnapshot(sandboxPlan.permissions) : undefined;
        const spawned = tmuxBacked
            ? undefined
            : remoteTask
                ? remoteTask.spawn(logPath, true)
                : spawnCommand(launchSpec, logPath, true, owned);
        for (const line of sandboxNotices) {
            try {
                appendLine(logPath, `--- ${line} ---`);
            }
            catch { /* log gone */ }
        }
        if (snapshot?.started) {
            void snapshot.done.then((outcome) => {
                if (!outcome.ok) {
                    try {
                        appendLine(logPath, `--- recovery snapshot failed (task continues): ${outcome.detail} ---`);
                    }
                    catch { /* log gone */ }
                }
            });
        }
        const now = Date.now();
        const meta = withCommandPolicy({
            id,
            name: params.name,
            batchId: params.batchId,
            batchName: params.batchName,
            kind: "process",
            status: "running",
            startedAt: now,
            lastProgressAt: now,
            deadlineAt: taskDeadline(now, params.timeout_seconds ? now + params.timeout_seconds * 1000 : undefined),
            logPath,
            callback: params.callback,
            callbackOrigin,
            command: params.command,
            argv: commandSpec.argv,
            shell: commandSpec.shell,
            ...(stepGated ? { requireSuccessfulSteps: true } : {}),
            cwd,
            env: params.env,
            launchArgv: launchArgvOf(commandSpec, launchSpec),
            sandbox: sandboxProvenance(sandboxPlan, !!remoteTask),
            maxLogBytes: resolveMaxLogBytes(params.max_log_bytes),
            pid: spawned?.child.pid,
            pidStartTime: spawned?.child.pid ? readProcessStartToken(spawned.child.pid) : undefined,
            pgid: spawned?.pgid,
            spawnPid: process.pid,
            spawnPidStartTime: currentProcessStartToken(),
            ssh: remoteTask?.metadata.ssh,
            remote: remoteTask?.metadata.remote,
            ...intent,
        }, commandLimits.commandTimeoutSeconds);
        const bind = owned ? AsyncLocalStorage.snapshot() : undefined;
        if (owned && spawned && !remoteTask) {
            const child = spawned.child;
            ownedProcesses.set(id, { child, closed: new Promise(resolve => child.once("close", resolve)) });
        }
        try {
            writeMeta(meta);
        }
        catch (error) {
            if (owned && spawned) {
                try {
                    if (remoteTask && spawned.child.pid)
                        stopProcessGroup(spawned.child.pid, spawned.pgid);
                    else
                        stopOwnedCommand(spawned.child);
                }
                catch (cleanup) {
                    console.error(`Direct ${id}: cleanup unconfirmed after metadata failure: ${readableError(cleanup)}`);
                }
            }
            throw error;
        }
        scheduleLogRetention(pi, id, getActiveSession);
        if (tmuxBacked && remoteTask) {
            activeRemoteTasks.set(id, remoteTask);
            appendLine(logPath, `--- remote tmux bootstrap ${new Date(now).toISOString()} target=${remoteTask.metadata.ssh.target} session=${remoteTask.metadata.remote.sessionName} ---`);
            void launchRemoteTmux(pi, id, remoteTask, getActiveSession);
        }
        else if (spawned) {
            spawned.child.unref();
            const close = (exitCode, signal) => {
                ownedProcesses.delete(id);
                if (ownedStops.has(id))
                    return;
                clearProcessTimeout(id);
                stopLogRetention(id);
                const latest = readMeta(id);
                if (!latest)
                    return;
                enforceLogRetention(latest);
                if (isTerminalStatus(latest.status))
                    return;
                // The gate's own marker names the failing step (#619). It never decides the
                // verdict: bash errexit already exits with that step's code (and the gate's EXIT
                // trap forces it when a command disabled errexit), so a missing marker loses the
                // reason, not the failure.
                const stepGateFailure = latest.requireSuccessfulSteps ? readStepGateFailure(latest) : undefined;
                const detail = `Process exited with code ${exitCode ?? "unknown"}${signal ? ` (${signal})` : ""}`;
                if (exitCode !== 0) {
                    recordExitFailure(latest, "execution", stepGateFailure
                        ? `${detail}; step gate: ${stepGateFailure.command || "a chained step"} exited ${stepGateFailure.stepExitCode}`
                        : detail, exitCode, "close", { at: Date.now() });
                }
                else {
                    recoverFailure(latest, "execution", "close");
                    recoverDeclaredOperation(latest);
                }
                latest.status = exitCode === 0 ? "succeeded" : "failed";
                latest.endedAt = Date.now();
                latest.lastExitCode = exitCode;
                latest.lastSignal = signal;
                if (owned && !remoteTask && process.platform !== "win32"
                    && inspectOwnedCommandCleanup(spawned.child) === "posix-group-unverified") {
                    latest.ownedProcessCleanup = "posix-group-unverified";
                }
                if (stepGateFailure)
                    latest.stepGateFailure = stepGateFailure;
                latest.result = { exitCode, signal };
                writeMeta(latest);
                void notifyTerminal(pi, latest, getActiveSession);
            };
            spawned.child.on("close", (exitCode, signal) => {
                if (!bind)
                    return close(exitCode, signal);
                try {
                    bind(close, exitCode, signal);
                }
                catch (error) {
                    console.error(`Direct ${id}: terminal evidence unavailable: ${readableError(error)}`);
                }
            });
        }
        scheduleProcessKill(pi, meta, getActiveSession);
        return meta;
    }
    async function launchRemoteTmux(pi, id, remoteTask, getActiveSession) {
        try {
            const beforeBootstrap = readMeta(id);
            const remainingMs = remainingDeadlineMs(beforeBootstrap?.deadlineAt);
            const bootstrap = await remoteTask.bootstrapTmux(remainingMs === undefined
                ? undefined
                : { timeoutMs: Math.min(DEFAULT_TMUX_BOOTSTRAP_TIMEOUT_MS, remainingMs) });
            const latest = readMeta(id);
            if (!latest || latest.status !== "running" || latest.stopRequestedAt)
                return;
            latest.remote = {
                ...latest.remote,
                bootstrapStatus: bootstrap.status,
                bootstrapMessage: bootstrap.message,
                tmuxInstalled: bootstrap.status === "installed",
            };
            appendLine(latest.logPath, `--- remote setup: ${bootstrap.message} ---`);
            writeMeta(latest);
            if (bootstrap.status !== "present" && bootstrap.status !== "installed") {
                recordFailure(latest, "remote-bootstrap", bootstrap.message, "bootstrap", { category: "ssh" });
                latest.error = bootstrap.message;
                finalize(latest, { status: "failed", reason: bootstrap.message }, pi, getActiveSession);
                return;
            }
            recoverFailure(latest, "remote-bootstrap", "bootstrap");
            const startAttempt = remoteTask.startTmuxSession(bootstrap.tmuxPath);
            remoteSessionStarts.set(id, startAttempt);
            let started;
            try {
                started = await startAttempt;
            }
            finally {
                if (remoteSessionStarts.get(id) === startAttempt)
                    remoteSessionStarts.delete(id);
            }
            const afterStart = readMeta(id);
            if (!afterStart)
                return;
            if (afterStart.status !== "running" || afterStart.stopRequestedAt) {
                // Stopped (or timed out) while the start was in flight. A stop in this instance awaited the
                // attempt and kills the session itself. Anything else could not see the attempt: a stop from
                // an instance loaded by /reload, or a deadline that found the session not yet started. Only
                // this launch can still reach the session it may just have created, so it kills it (#332).
                if (!remoteStopsAwaitingStart.has(id))
                    await killSessionStartedAfterStop(afterStart, remoteTask);
                return;
            }
            if (started.exitCode !== 0) {
                const detail = started.stderr.trim() || started.stdout.trim() || "remote tmux returned no diagnostic";
                const reason = `Could not create remote tmux session ${afterStart.remote?.sessionName} on ${afterStart.ssh?.target} (exit ${started.exitCode ?? "unknown"}): ${detail}`;
                afterStart.error = reason;
                recordFailure(afterStart, "remote-start", reason, "start", { category: "ssh", at: started.endedAt });
                finalize(afterStart, { status: "failed", reason, commandResult: started }, pi, getActiveSession);
                return;
            }
            recoverFailure(afterStart, "remote-start", "start");
            appendLine(afterStart.logPath, `--- remote tmux session ${afterStart.remote?.sessionName} started on ${afterStart.ssh?.target} ---`);
            afterStart.remote = { ...afterStart.remote, sessionStarted: true };
            afterStart.lastProgressAt = Date.now();
            writeMeta(afterStart);
            scheduleRemoteSessionPoll(pi, id, 0, getActiveSession);
        }
        catch (error) {
            failRemoteTask(pi, id, error, getActiveSession);
        }
    }
    /** Kill a tmux session whose start completed after its task stopped; a failed start may still have left it running. */
    async function killSessionStartedAfterStop(meta, remoteTask) {
        const session = `remote tmux session ${meta.remote?.sessionName} on ${meta.ssh?.target}`;
        try {
            const stopped = await remoteTask.killTmuxSession();
            appendLine(meta.logPath, stopped.exitCode === 0
                ? `--- Killed ${session}: it started after the task was ${meta.status === "running" ? "stopped" : meta.status} ---`
                : `--- Could not kill ${session} that started after the task stopped (exit ${stopped.exitCode ?? "unknown"}) ---`);
        }
        catch (error) {
            appendLine(meta.logPath, `--- Could not kill ${session} that started after the task stopped: ${error instanceof Error ? error.message : String(error)} ---`);
        }
    }
    function scheduleRemoteSessionPoll(pi, id, delayMs, getActiveSession) {
        clearRemoteSessionTimer(id);
        if (scheduledWorkSuspended)
            return;
        const dueAt = Date.now() + delayMs;
        const timer = setTimeout(() => void sourceWork("remote-poll", id, () => scheduledWorkSuspended ? undefined : pollRemoteSession(pi, id, getActiveSession), dueAt), delayMs);
        timer.unref();
        remoteSessionTimers.set(id, timer);
    }
    function clearRemoteSessionTimer(id) {
        const timer = remoteSessionTimers.get(id);
        if (timer)
            clearTimeout(timer);
        remoteSessionTimers.delete(id);
    }
    async function pollRemoteSession(pi, id, getActiveSession) {
        if (activePolls.has(id))
            return;
        activePolls.add(id);
        try {
            const meta = readMeta(id);
            const remoteTask = activeRemoteTasks.get(id);
            if (!meta || meta.status !== "running" || meta.remote?.session !== "tmux" || !remoteTask)
                return;
            const poll = await remoteTask.pollTmuxSession(meta.remote.logOffset ?? 0, remainingDeadlineMs(processKillDeadlineMs(meta)));
            if (scheduledWorkSuspended)
                return;
            appendTaskOutput(meta.logPath, poll.output);
            if (poll.status === "timed_out") {
                clearProcessTimeout(id);
                await timeoutProcess(pi, id, getActiveSession);
                return;
            }
            const latest = readMeta(id);
            if (!latest || latest.status !== "running")
                return;
            latest.remote = { ...latest.remote, logOffset: poll.logSize };
            latest.lastCheckedAt = poll.commandResult.endedAt;
            if (poll.output)
                latest.lastProgressAt = poll.commandResult.endedAt;
            enforceLogRetention(latest);
            if (latest.stopRequestedAt) {
                writeMeta(latest);
                return;
            }
            if (poll.status === "running") {
                writeMeta(latest);
                scheduleRemoteSessionPoll(pi, id, REMOTE_SESSION_POLL_MS, getActiveSession);
                return;
            }
            if (poll.status === "missing") {
                const reason = `Remote tmux session ${latest.remote?.sessionName} disappeared on ${latest.ssh?.target} before an exit status was captured.`;
                recordFailure(latest, "remote-session", reason, "missing", { incomplete: true });
                latest.error = reason;
                finalize(latest, { status: "failed", reason }, pi, getActiveSession);
                return;
            }
            const commandResult = { ...poll.commandResult, exitCode: poll.status, stdout: poll.output };
            latest.lastExitCode = poll.status;
            if (poll.status !== 0)
                recordExitFailure(latest, "execution", `Remote command exited with code ${poll.status}`, poll.status, "exit");
            else
                recoverFailure(latest, "execution", "exit");
            finalize(latest, {
                status: poll.status === 0 ? "succeeded" : "failed",
                reason: `remote command exited with code ${poll.status}`,
                commandResult,
            }, pi, getActiveSession);
        }
        catch (error) {
            const latest = readMeta(id);
            if (latest?.status === "running" && latest.deadlineAt !== undefined && Date.now() >= latest.deadlineAt) {
                clearProcessTimeout(id);
                await timeoutProcess(pi, id, getActiveSession);
            }
            else {
                failRemoteTask(pi, id, error, getActiveSession);
            }
        }
        finally {
            activePolls.delete(id);
        }
    }
    function failRemoteTask(pi, id, error, getActiveSession) {
        const meta = readMeta(id);
        if (!meta || meta.status !== "running" || meta.stopRequestedAt)
            return;
        const reason = error instanceof Error ? error.message : String(error);
        meta.error = reason;
        recordFailure(meta, "remote-control", reason, "error", { category: "ssh" });
        finalize(meta, { status: "failed", reason }, pi, getActiveSession);
    }
    function startWatchTask(pi, params, defaultCwd, callbackOrigin, getActiveSession, dependencies = {}) {
        admission?.assert();
        for (const [name, condition] of [["success_when", params.success_when], ["failure_when", params.failure_when]]) {
            const error = condition && validateCondition(condition);
            if (error)
                throw new Error(`${name}: ${error}`);
        }
        if (params.require_successful_steps === true) {
            throw new Error("Invalid step gate: require_successful_steps is for a spawned shell command; a watch poll reports its own exit code as the outcome. The task was not started.");
        }
        const blindChecks = readBlindChecks(params.blind_checks);
        const intent = readTaskIntent(params);
        const cwd = params.cwd ?? defaultCwd;
        const sandboxPlan = resolveForegroundSandboxPlan(pi, !!params.ssh, params, "bg_task_watch");
        assertBackgroundExecutionAllowed(params, sandboxPlan, { remote: Boolean(params.ssh), cwd });
        const commandLimits = backgroundExecutionLimits(sandboxPlan);
        const resolvedWindowsShell = params.ssh || params.shell === false ? undefined : resolveWindowsLaunchShell(pi);
        if (owned && !params.ssh)
            validateCommandSpec(params);
        const id = nextTaskId();
        admission?.prepared?.(id);
        const now = Date.now();
        const timeoutSeconds = resolveWatchTimeoutSeconds(params.timeout_seconds);
        const remoteTask = params.ssh
            ? expandSshRemoteTaskPreset({
                operation: "watch",
                command: params.command,
                cwd,
                env: params.env,
                ssh: params.ssh,
                remote: params.remote,
            }, dependencies.remoteRunner)
            : undefined;
        const commandSpec = remoteTask?.commandSpec ?? { ...params, cwd, shell: params.shell ?? true, resolvedWindowsShell };
        const sandboxNotices = [];
        const launchSpec = remoteTask
            ? commandSpec
            : confineCommandSpec(commandSpec, sandboxPlan, sandboxProfilePathFor(id), {}, (line) => sandboxNotices.push(line), "bg_task_watch");
        const invocation = resolvedWindowsShell ? commandExecution(launchSpec) : undefined;
        const meta = withCommandPolicy({
            id,
            name: params.name,
            kind: "command_watch",
            status: "running",
            startedAt: now,
            lastProgressAt: now,
            deadlineAt: taskDeadline(now, timeoutSeconds ? now + timeoutSeconds * 1000 : undefined),
            intervalMs: Math.max(1, params.interval_seconds ?? 30) * 1000,
            logPath: logPathFor(id),
            callback: params.callback,
            callbackOrigin,
            command: params.command,
            argv: commandSpec.argv,
            shell: commandSpec.shell,
            cwd,
            env: params.env,
            launchArgv: invocation ? [invocation.execPath, ...invocation.execArgs] : launchArgvOf(commandSpec, launchSpec),
            sandbox: sandboxProvenance(sandboxPlan, !!remoteTask),
            maxLogBytes: resolveMaxLogBytes(params.max_log_bytes),
            spawnPid: process.pid,
            spawnPidStartTime: currentProcessStartToken(),
            successWhen: params.success_when,
            failureWhen: params.failure_when,
            ...(blindChecks !== undefined ? { blindChecks } : {}),
            notifyOn: "terminal",
            ssh: remoteTask?.metadata.ssh,
            remote: remoteTask?.metadata.remote,
            ...intent,
        }, commandLimits.commandTimeoutSeconds);
        ensureTaskDir(id);
        appendLine(meta.logPath, `--- watch ${new Date(now).toISOString()} interval_ms=${meta.intervalMs} ---`);
        for (const line of sandboxNotices)
            appendLine(meta.logPath, `--- ${line} ---`);
        writeMeta(meta);
        scheduleLogRetention(pi, meta.id, getActiveSession);
        let resolveFirst;
        const firstCheck = new Promise((resolve) => { resolveFirst = resolve; });
        firstCheckWaiters.set(id, { promise: firstCheck, resolve: resolveFirst });
        scheduleWatch(pi, id, 0, getActiveSession, remoteTask
            ? (timeoutMs) => remoteTask.runOnce(undefined, timeoutMs)
            : dependencies.watchPollRunner);
        return meta;
    }
    function readBlindChecks(value) {
        if (value === undefined || value === null)
            return undefined;
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
            throw new Error("blind_checks must be a non-negative integer (0 turns the blind-check rule off).");
        }
        return value;
    }
    function resolveWatchTimeoutSeconds(timeoutSeconds) {
        if (timeoutSeconds === undefined)
            return DEFAULT_WATCH_TIMEOUT_SECONDS;
        if (timeoutSeconds <= 0)
            return undefined;
        return timeoutSeconds;
    }
    function resumeRunningTask(pi, meta, getActiveSession, dependencies = {}) {
        if (meta.status !== "running") {
            void notifyTerminal(pi, meta, getActiveSession);
            return meta;
        }
        // A corrupt persisted cap must never resume as an unlimited command. Fail
        // the task before any timer, poll, or launch is scheduled.
        const invalidCap = invalidPersistedCommandCap(meta);
        if (invalidCap) {
            finalize(meta, { status: "failed", reason: invalidCap }, pi, getActiveSession);
            return meta;
        }
        scheduleFailureAttention(pi, meta.id, getActiveSession);
        // Same Pi process: an earlier (reloaded or switched-away) extension instance may
        // still hold this task's child or in-flight remote work and record its result.
        const ownedByThisProcess = meta.spawnPid === process.pid && meta.spawnPidStartTime === currentProcessStartToken();
        if (meta.spawnPid !== process.pid || meta.spawnPidStartTime !== currentProcessStartToken()) {
            meta.spawnPid = process.pid;
            meta.spawnPidStartTime = currentProcessStartToken();
            writeMeta(meta);
        }
        scheduleLogRetention(pi, meta.id, getActiveSession);
        const remoteTask = resolvePersistedRemoteTask(meta, dependencies.remoteRunner);
        if (meta.kind === "command_watch") {
            // Shared display refreshes can revisit an already supervised watch. They
            // must not replace its captured interval with a new immediate poll.
            if (watcherTimers.has(meta.id) || activePolls.has(meta.id))
                return meta;
            scheduleWatch(pi, meta.id, 0, getActiveSession, remoteTask
                ? (timeoutMs) => remoteTask.runOnce(undefined, timeoutMs)
                : dependencies.watchPollRunner);
            return meta;
        }
        if (meta.remote?.session === "tmux" && meta.remote.sessionStarted !== false && remoteTask) {
            activeRemoteTasks.set(meta.id, remoteTask);
            scheduleRemoteSessionPoll(pi, meta.id, 0, getActiveSession);
            scheduleProcessKill(pi, meta, getActiveSession);
            // An earlier instance's in-flight timeout kill may still finalize it.
            if (ownedByThisProcess)
                scheduleHandoff(pi, meta.id, getActiveSession);
            return meta;
        }
        if (ownedByThisProcess) {
            // A dead pid is not yet "lost" here: the earlier instance's close listener may
            // still record the real exit. The handoff marks it lost after a grace period.
            scheduleHandoff(pi, meta.id, getActiveSession, remoteTask);
        }
        else if (meta.pid && !processExists(meta.pid)) {
            markProcessLost(pi, meta, getActiveSession);
            return meta;
        }
        scheduleProcessKill(pi, meta, getActiveSession);
        return meta;
    }
    /**
     * Watch a task whose driver may still be an earlier instance in this process: a
     * local child's close listener, or a remote tmux launch that was mid-bootstrap.
     * Deliver the completion once it is recorded terminal, and take over remote
     * polling once the tmux session is recorded as started (#324).
     */
    function scheduleHandoff(pi, id, getActiveSession, remoteTask) {
        stopHandoff(id);
        if (scheduledWorkSuspended)
            return;
        let deadSince;
        let delayMs = HANDOFF_CHECK_MS;
        const check = () => {
            handoffTimers.delete(id);
            const meta = readMeta(id);
            if (!meta) {
                stopHandoff(id);
                return;
            }
            if (meta.status !== "running") {
                stopHandoff(id);
                clearProcessTimeout(id);
                stopLogRetention(id);
                void notifyTerminal(pi, meta, getActiveSession);
                return;
            }
            if (meta.remote?.session === "tmux" && meta.remote.sessionStarted === true && remoteTask && !activeRemoteTasks.has(id)) {
                stopHandoff(id);
                activeRemoteTasks.set(id, remoteTask);
                scheduleRemoteSessionPoll(pi, id, 0, getActiveSession);
                return;
            }
            if (meta.remote?.session !== "tmux" && meta.pid && !processExists(meta.pid)) {
                deadSince ??= Date.now();
                if (Date.now() - deadSince >= HANDOFF_LOST_GRACE_MS) {
                    stopHandoff(id);
                    clearProcessTimeout(id);
                    stopLogRetention(id);
                    markProcessLost(pi, meta, getActiveSession);
                    return;
                }
                delayMs = HANDOFF_CHECK_MS;
            }
            else {
                delayMs = Math.min(HANDOFF_MAX_CHECK_MS, delayMs * 2);
            }
            arm();
        };
        const arm = () => {
            if (scheduledWorkSuspended)
                return;
            const dueAt = Date.now() + delayMs;
            const timer = setTimeout(() => sourceWork("handoff", id, () => { if (!scheduledWorkSuspended)
                check(); }, dueAt), delayMs);
            timer.unref();
            handoffTimers.set(id, timer);
        };
        arm();
    }
    function stopHandoff(id) {
        const timer = handoffTimers.get(id);
        if (timer)
            clearTimeout(timer);
        handoffTimers.delete(id);
    }
    function markProcessLost(pi, meta, getActiveSession) {
        meta.status = "failed";
        meta.endedAt = Date.now();
        meta.error = "process is no longer alive; exit result was not captured by this pi session";
        meta.result = { reason: meta.error };
        recordFailure(meta, "execution", meta.error, "lost", { incomplete: true });
        writeMeta(meta);
        void notifyTerminal(pi, meta, getActiveSession);
    }
    function resolvePersistedRemoteTask(meta, remoteRunner) {
        if (!meta.ssh || !meta.remote?.session)
            return undefined;
        return expandSshRemoteTaskPreset({
            operation: meta.kind === "command_watch" ? "watch" : "spawn",
            taskId: meta.id,
            sessionName: meta.remote.sessionName,
            command: meta.remote.command || meta.command,
            cwd: meta.cwd,
            env: meta.env,
            ssh: {
                host: meta.ssh.host,
                user: meta.ssh.user,
                port: meta.ssh.port,
                identity_file: meta.ssh.identityFile,
                jump: meta.ssh.jump,
                options: meta.ssh.options,
            },
            remote: {
                session: meta.remote.session,
                install_tmux: meta.remote.installTmux,
                workdir: meta.remote.workdir,
            },
        }, remoteRunner);
    }
    async function stopTask(pi, id, getActiveSession) {
        const meta = readMeta(id);
        if (!meta)
            return undefined;
        if (isTerminalStatus(meta.status) || ownedStops.has(id))
            return meta;
        meta.stopRequestedAt = Date.now();
        writeMeta(meta);
        clearWatchTimer(id);
        clearRemoteSessionTimer(id);
        clearProcessTimeout(id);
        if (owned && !meta.ssh) {
            ownedStops.add(id);
            try {
                const cleanup = await stopOwnedLocalTask(meta);
                if (cleanup && meta.ownedProcessCleanup !== "posix-group-unverified")
                    meta.ownedProcessCleanup = cleanup;
            }
            catch (error) {
                recordStopError(meta, readableError(error));
                return meta;
            }
            finally {
                ownedStops.delete(id);
            }
        }
        const remoteStartAttempt = remoteSessionStarts.get(id);
        const remote = meta.remote;
        const remoteSessionMayExist = remote?.session === "tmux"
            && (remote.sessionStarted !== false || remoteStartAttempt !== undefined);
        if (remoteStartAttempt) {
            remoteStopsAwaitingStart.add(id);
            try {
                await remoteStartAttempt;
            }
            catch { /* A failed SSH result can still leave the detached session running. */ }
            finally {
                remoteStopsAwaitingStart.delete(id);
            }
        }
        if (remoteSessionMayExist) {
            const remoteTask = activeRemoteTasks.get(id);
            if (!remoteTask) {
                recordStopError(meta, `Cannot stop remote tmux session ${remote.sessionName}: its active SSH controller is unavailable.`);
                scheduleRemoteSessionPoll(pi, id, REMOTE_SESSION_POLL_MS, getActiveSession);
                return meta;
            }
            try {
                const stopped = await remoteTask.killTmuxSession();
                if (stopped.exitCode !== 0) {
                    const detail = stopped.stderr.trim() || stopped.stdout.trim() || "remote tmux returned no diagnostic";
                    recordStopError(meta, `Could not kill remote tmux session ${remote.sessionName} on ${meta.ssh?.target} (exit ${stopped.exitCode ?? "unknown"}): ${detail}`);
                    scheduleRemoteSessionPoll(pi, id, REMOTE_SESSION_POLL_MS, getActiveSession);
                    return meta;
                }
                remote.stopMessage = `Killed remote tmux session ${remote.sessionName} on ${meta.ssh?.target}.`;
                appendLine(meta.logPath, `--- ${remote.stopMessage} ---`);
            }
            catch (error) {
                recordStopError(meta, error instanceof Error ? error.message : String(error));
                scheduleRemoteSessionPoll(pi, id, REMOTE_SESSION_POLL_MS, getActiveSession);
                return meta;
            }
        }
        else if ((!owned || meta.ssh) && meta.kind === "process" && meta.pid) {
            try {
                stopProcessGroup(meta.pid, meta.pgid);
            }
            catch (error) {
                recordStopError(meta, error instanceof Error ? error.message : String(error));
                const killAt = processKillDeadlineMs(meta);
                if (killAt !== undefined && killAt > Date.now()) {
                    scheduleProcessTimeout(pi, id, killAt, getActiveSession);
                }
                return meta;
            }
        }
        stopFailureAttention(id);
        meta.status = "cancelled";
        meta.stopError = undefined;
        meta.endedAt = Date.now();
        meta.result = {
            reason: meta.remote?.session === "direct"
                ? "cancelled local SSH client; the remote process may still be running"
                : "cancelled",
        };
        writeMeta(meta);
        stopLogRetention(id);
        activeRemoteTasks.delete(id);
        void notifyTerminal(pi, meta, getActiveSession);
        return meta;
    }
    function recordStopError(meta, message) {
        meta.stopRequestedAt = undefined;
        meta.stopError = message;
        meta.error = message;
        writeMeta(meta);
    }
    function scheduleWatch(pi, id, delayMs, getActiveSession, runOnce) {
        clearWatchTimer(id);
        if (scheduledWorkSuspended)
            return;
        const dueAt = Date.now() + delayMs;
        const timer = setTimeout(() => void sourceWork("watch", id, () => scheduledWorkSuspended ? undefined : pollWatch(pi, id, getActiveSession, runOnce), dueAt), delayMs);
        timer.unref();
        watcherTimers.set(id, timer);
    }
    function clearWatchTimer(id) {
        const timer = watcherTimers.get(id);
        if (timer)
            clearTimeout(timer);
        watcherTimers.delete(id);
    }
    async function pollWatch(pi, id, getActiveSession, runOnce) {
        if (activePolls.has(id))
            return;
        activePolls.add(id);
        let checked;
        try {
            const meta = readMeta(id);
            if (!meta || meta.status !== "running" || meta.kind !== "command_watch")
                return;
            const now = Date.now();
            if (meta.deadlineAt && now >= meta.deadlineAt) {
                finalize(meta, { status: "timed_out", reason: watchTimeoutReason(meta) }, pi, getActiveSession);
                return;
            }
            const timeoutMs = remainingDeadlineMs(meta.deadlineAt);
            // The policy cap bounds one check, never the watch's whole lifetime. The
            // smaller of it and the caller's remaining timeout_seconds wins, and a
            // caller's timeout_seconds:0 cannot disable the policy cap.
            const capMs = commandCapMs(meta);
            const pollTimeoutMs = capMs === undefined ? timeoutMs : timeoutMs === undefined ? capMs : Math.min(timeoutMs, capMs);
            const capBound = capMs !== undefined && (timeoutMs === undefined || capMs < timeoutMs);
            let result;
            if (owned && !runOnce) {
                const controller = new AbortController();
                const settled = runOwnedCommandOnce(commandSpecFromMeta(meta), pollTimeoutMs, controller.signal);
                ownedPolls.set(id, { controller, settled });
                try {
                    result = await settled;
                }
                finally {
                    ownedPolls.delete(id);
                }
            }
            else {
                result = runOnce ? await runOnce(pollTimeoutMs) : await runCommandOnce(commandSpecFromMeta(meta), undefined, pollTimeoutMs);
            }
            checked = {
                exitCode: result.exitCode, signal: result.signal, durationMs: Math.max(0, result.endedAt - result.startedAt),
                ...(result.timedOut ? { timedOut: true } : {}), stdout: result.stdout, stderr: result.stderr,
            };
            // A poll that was in flight when the session shut down belongs to a stale instance.
            if (scheduledWorkSuspended || ownedStops.has(id))
                return;
            appendWatchResult(meta.logPath, result);
            const latest = readMeta(id);
            if (!latest || latest.status !== "running")
                return;
            if (result.ownedProcessCleanup && latest.ownedProcessCleanup !== "posix-group-unverified") {
                latest.ownedProcessCleanup = result.ownedProcessCleanup;
            }
            applyCaptureOverflow(latest, result);
            enforceLogRetention(latest);
            latest.lastCheckedAt = Date.now();
            latest.lastExitCode = result.exitCode;
            latest.lastSignal = result.signal;
            latest.lastState = extractLastState(result);
            observeWatchOutcome(latest, result);
            const pollKey = result.startedAt;
            if (result.timedOut) {
                finalize(latest, { status: "timed_out", reason: capBound ? commandCapReason(latest) : watchTimeoutReason(latest), commandResult: result }, pi, getActiveSession);
                return;
            }
            const conditionErrors = [];
            delete latest.error;
            for (const [name, condition] of [["success_when", latest.successWhen], ["failure_when", latest.failureWhen]]) {
                const error = condition && validateCondition(condition);
                if (error) {
                    latest.error = `${name}: ${error}`;
                    if (result.exitCode !== 0)
                        recordExitFailure(latest, "watch-poll", `Watch poll exited with code ${result.exitCode ?? "unknown"}`, result.exitCode, pollKey, { at: result.endedAt });
                    recordFailure(latest, name, latest.error, pollKey, { incomplete: true, at: result.endedAt });
                    finalize(latest, { status: "failed", reason: latest.error, commandResult: result }, pi, getActiveSession);
                    return;
                }
            }
            // Evaluate both conditions before deciding whether either can terminate the watch.
            const failure = latest.failureWhen ? evaluateCondition(latest.failureWhen, result) : undefined;
            const success = latest.successWhen ? evaluateCondition(latest.successWhen, result) : undefined;
            for (const [name, match] of [["failure_when", failure], ["success_when", success]]) {
                if (match?.error) {
                    conditionErrors.push(`${name}: ${match.error}`);
                    recordFailure(latest, name, `${name}: ${match.error}`, pollKey, { incomplete: true, at: result.endedAt });
                }
                else if (match) {
                    recoverFailure(latest, name, pollKey, result.endedAt);
                }
            }
            const transportFailure = sshTransportFailure(latest, result);
            const expectedPollExit = !transportFailure && !conditionErrors.length && failure?.matched !== true &&
                success?.matched === true && latest.successWhen?.type === "exit_code";
            if (expectedPollExit)
                recoverFailure(latest, "watch-poll", pollKey, result.endedAt);
            if (transportFailure)
                recordFailure(latest, "watch-poll", transportFailure, pollKey, { category: "ssh", at: result.endedAt });
            else if (result.exitCode !== 0)
                recordExitFailure(latest, "watch-poll", `Watch poll exited with code ${result.exitCode ?? "unknown"}`, result.exitCode, pollKey, { expected: expectedPollExit, at: result.endedAt });
            else
                recoverFailure(latest, "watch-poll", pollKey, result.endedAt);
            observeBlindCheck(latest, result, pollKey, {
                clean: !transportFailure && !conditionErrors.length,
                matched: failure?.matched === true || success?.matched === true,
            });
            if (conditionErrors.length)
                latest.error = conditionErrors.join("; ");
            if (failure?.matched) {
                recordFailure(latest, "failure_when", "failure condition matched", pollKey, { category: "condition", at: result.endedAt });
                finalize(latest, {
                    status: "failed",
                    reason: "failure condition matched",
                    matchedCondition: latest.failureWhen,
                    matchedValue: failure.value,
                    commandResult: result,
                }, pi, getActiveSession);
                return;
            }
            if (transportFailure) {
                latest.error = transportFailure;
                finalize(latest, { status: "failed", reason: transportFailure, commandResult: result }, pi, getActiveSession);
                return;
            }
            if (conditionErrors.length) {
                writeMeta(latest);
                scheduleFailureAttention(pi, id, getActiveSession);
                scheduleWatch(pi, id, nextWatchDelayMs(latest), getActiveSession, runOnce);
                return;
            }
            if (success?.matched) {
                finalize(latest, {
                    status: "succeeded",
                    reason: "success condition matched",
                    matchedCondition: latest.successWhen,
                    matchedValue: success.value,
                    commandResult: result,
                }, pi, getActiveSession);
                return;
            }
            writeMeta(latest);
            scheduleFailureAttention(pi, id, getActiveSession);
            scheduleWatch(pi, id, nextWatchDelayMs(latest), getActiveSession, runOnce);
        }
        catch (error) {
            const meta = readMeta(id);
            if (meta && meta.status === "running" && !ownedStops.has(id)) {
                const detail = readableError(error);
                const reason = meta.ssh ? `SSH poll to ${meta.ssh.target} failed: ${detail}` : detail;
                if (meta.ssh) {
                    meta.error = reason;
                    appendLine(meta.logPath, `--- poll error ${new Date().toISOString()} ---\n${reason}`);
                }
                recordFailure(meta, "watch-poll", reason, `throw:${meta.lastCheckedAt ?? meta.startedAt}`, { category: meta.ssh ? "ssh" : "execution" });
                finalize(meta, { status: "failed", reason }, pi, getActiveSession);
                checked ??= { exitCode: null, signal: null, durationMs: 0, stdout: "", stderr: "", error: reason };
            }
        }
        finally {
            activePolls.delete(id);
            if (firstCheckWaiters.has(id)) {
                if (checked)
                    settleFirstCheck(id, checked);
                else if (readMeta(id)?.status !== "running")
                    settleFirstCheck(id, undefined);
            }
        }
    }
    /**
     * Blind-check rule (#359). A check that exits 0, writes stderr, and matches neither condition
     * is probably broken: it prints an error and then reports "still pending" forever (the real
     * incident was a gcloud --format error followed by `exit 0`). After `blindChecks` such checks
     * in a row, record one actionable incident; the existing attention path wakes the parent once.
     * The watch keeps running. A later check with empty stderr, whatever its exit code (including a
     * non-zero, SSH-transport-failed or condition-error check), or one matching a condition,
     * recovers it; those failures are recorded as their own incidents. Any other check (non-zero
     * with stderr) resets the count and leaves the incident open. A clean pending check (exit 0,
     * no stderr) never counts.
     */
    function observeBlindCheck(meta, result, pollKey, check) {
        const threshold = meta.blindChecks ?? DEFAULT_BLIND_CHECKS;
        const stderr = result.stderr.trim();
        const blind = threshold > 0 && check.clean && !check.matched && result.exitCode === 0 && stderr.length > 0;
        if (!blind) {
            meta.blindCheckStreak = 0;
            if (!stderr || check.matched)
                recoverFailure(meta, BLIND_OPERATION, pollKey, result.endedAt);
            return;
        }
        const streak = (meta.blindCheckStreak ?? 0) + 1;
        meta.blindCheckStreak = streak;
        if (streak !== threshold)
            return;
        const lastLine = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
        const clipped = lastLine.length > 240 ? `${lastLine.slice(0, 239)}…` : lastLine;
        // The summary is capped in compact rows; the stderr line rides as evidence, which rows show whole.
        recordFailure(meta, BLIND_OPERATION, `Blind watch check: ${streak} checks in a row exited 0 with stderr and matched no condition; the check may be broken. The watch keeps running.`, pollKey, { category: "blind-check", at: result.endedAt, evidence: `latest stderr: ${clipped} · ${BLIND_CHECK_HINT}` });
    }
    function finalize(meta, terminal, pi, getActiveSession) {
        stopFailureAttention(meta.id);
        if (terminal.status === "timed_out")
            recordFailure(meta, "timeout", terminal.reason, "deadline", { category: "timeout" });
        if (terminal.status === "succeeded")
            recoverDeclaredOperation(meta);
        meta.status = terminal.status;
        meta.endedAt = Date.now();
        meta.result = {
            reason: terminal.reason,
            matchedCondition: terminal.matchedCondition,
            matchedValue: terminal.matchedValue,
            exitCode: terminal.commandResult?.exitCode,
            signal: terminal.commandResult?.signal,
        };
        if (terminal.commandResult) {
            applyCaptureOverflow(meta, terminal.commandResult);
            meta.lastExitCode = terminal.commandResult.exitCode;
            meta.lastSignal = terminal.commandResult.signal;
            meta.lastCheckedAt = terminal.commandResult.endedAt;
            meta.lastState = extractLastState(terminal.commandResult);
        }
        writeMeta(meta);
        clearWatchTimer(meta.id);
        clearRemoteSessionTimer(meta.id);
        clearProcessTimeout(meta.id);
        activeRemoteTasks.delete(meta.id);
        stopLogRetention(meta.id);
        void notifyTerminal(pi, meta, getActiveSession);
    }
    function sshTransportFailure(meta, result) {
        if (!meta.ssh || result.exitCode !== 255)
            return undefined;
        const detail = readableError(result.stderr || result.stdout);
        return `SSH poll to ${meta.ssh.target} failed with exit 255${detail ? `: ${detail}` : ""}`;
    }
    function readableError(error) {
        const value = error instanceof Error ? error.message : String(error);
        return value.replace(/\s+/g, " ").trim().slice(0, 500);
    }
    function watchTimeoutReason(meta) {
        return meta.ssh ? `timeout waiting for SSH watch condition on ${meta.ssh.target}` : "timeout";
    }
    function nextWatchDelayMs(meta) {
        const intervalMs = meta.intervalMs ?? 30_000;
        if (!meta.deadlineAt)
            return intervalMs;
        return Math.max(0, Math.min(intervalMs, meta.deadlineAt - Date.now()));
    }
    function remainingDeadlineMs(deadlineAt) {
        if (deadlineAt === undefined)
            return undefined;
        return Math.max(1, deadlineAt - Date.now());
    }
    /** A validated persisted per-command cap, in milliseconds. */
    function commandCapMs(meta) {
        const seconds = persistedCommandCapSeconds(meta);
        if (seconds === undefined)
            return undefined;
        return Math.max(1, Math.round(seconds * 1000));
    }
    /**
     * When a spawned task's command hits the policy cap.
     *
     * A spawn task is one command, so the cap runs from the launch (`startedAt`). A
     * resumed task keeps that same snapshot, which is why the cap is measured from
     * the persisted start rather than from the moment of resume.
     */
    function commandCapDeadlineMs(meta) {
        const capMs = commandCapMs(meta);
        return capMs === undefined ? undefined : meta.startedAt + capMs;
    }
    /** The smaller of the caller's whole-task deadline and the policy cap. */
    function processKillDeadlineMs(meta) {
        const capDeadlineAt = commandCapDeadlineMs(meta);
        if (capDeadlineAt === undefined)
            return meta.deadlineAt;
        if (meta.deadlineAt === undefined)
            return capDeadlineAt;
        return Math.min(capDeadlineAt, meta.deadlineAt);
    }
    /** True when the cap, not the caller's timeout_seconds, ends this command first. */
    function capEndsFirst(meta) {
        const capDeadlineAt = commandCapDeadlineMs(meta);
        return capDeadlineAt !== undefined && (meta.deadlineAt === undefined || capDeadlineAt < meta.deadlineAt);
    }
    function commandCapReason(meta) {
        return `timeout: Background tasks command time limit of ${persistedCommandCapSeconds(meta)}s was reached`;
    }
    function scheduleProcessKill(pi, meta, getActiveSession) {
        const killAt = processKillDeadlineMs(meta);
        if (killAt !== undefined)
            scheduleProcessTimeout(pi, meta.id, killAt, getActiveSession);
    }
    function scheduleProcessTimeout(pi, id, deadlineAt, getActiveSession) {
        clearProcessTimeout(id);
        if (scheduledWorkSuspended)
            return;
        const delay = Math.max(0, deadlineAt - Date.now());
        const dueAt = deadlineAt;
        const timer = setTimeout(() => void sourceWork("process-deadline", id, () => scheduledWorkSuspended ? undefined : timeoutProcess(pi, id, getActiveSession), dueAt), delay);
        timer.unref();
        processTimeoutTimers.set(id, timer);
    }
    function clearProcessTimeout(id) {
        const timer = processTimeoutTimers.get(id);
        if (timer)
            clearTimeout(timer);
        processTimeoutTimers.delete(id);
    }
    async function timeoutProcess(pi, id, getActiveSession) {
        if (activeProcessTimeouts.has(id))
            return;
        activeProcessTimeouts.add(id);
        try {
            await finalizeProcessTimeout(pi, id, getActiveSession);
        }
        finally {
            activeProcessTimeouts.delete(id);
        }
    }
    async function finalizeProcessTimeout(pi, id, getActiveSession) {
        const meta = readMeta(id);
        if (!meta || meta.status !== "running" || meta.kind !== "process")
            return;
        let reason = capEndsFirst(meta) ? commandCapReason(meta) : "timeout";
        if (meta.remote?.session === "tmux" && meta.remote.sessionStarted !== true) {
            reason = `timeout before remote tmux session ${meta.remote.sessionName} started on ${meta.ssh?.target}`;
        }
        else if (meta.remote?.session === "tmux") {
            const remoteTask = activeRemoteTasks.get(id);
            if (!remoteTask) {
                reason = `timeout; remote tmux session ${meta.remote.sessionName} on ${meta.ssh?.target} could not be killed because its SSH controller is unavailable`;
                meta.error = reason;
            }
            else {
                try {
                    const stopped = await remoteTask.killTmuxSession();
                    if (stopped.exitCode === 0) {
                        meta.remote.stopMessage = `Killed remote tmux session ${meta.remote.sessionName} on ${meta.ssh?.target} after timeout.`;
                        appendLine(meta.logPath, `--- ${meta.remote.stopMessage} ---`);
                        reason = `timeout; killed remote tmux session ${meta.remote.sessionName} on ${meta.ssh?.target}`;
                    }
                    else {
                        const detail = stopped.stderr.trim() || stopped.stdout.trim() || "remote tmux returned no diagnostic";
                        reason = `timeout; could not kill remote tmux session ${meta.remote.sessionName} on ${meta.ssh?.target} (exit ${stopped.exitCode ?? "unknown"}): ${detail}`;
                        meta.error = reason;
                    }
                }
                catch (error) {
                    reason = `timeout; could not kill remote tmux session ${meta.remote.sessionName} on ${meta.ssh?.target}: ${readableError(error)}`;
                    meta.error = reason;
                }
            }
        }
        else {
            if (owned && !meta.ssh) {
                if (ownedStops.has(id))
                    return;
                ownedStops.add(id);
                try {
                    meta.ownedProcessCleanup = await stopOwnedLocalTask(meta);
                }
                catch (error) {
                    recordStopError(meta, `timeout; ${readableError(error)}`);
                    return;
                }
                finally {
                    ownedStops.delete(id);
                }
            }
            else if (meta.pid) {
                try {
                    stopProcessGroup(meta.pid, meta.pgid);
                }
                catch (error) {
                    reason = `timeout; could not terminate local process tree: ${readableError(error)}`;
                    // The task is still running: this is a stop failure, reported as such.
                    recordStopError(meta, reason);
                    return;
                }
            }
            if (meta.remote?.session === "direct") {
                reason = "timeout; terminated local SSH client, but the remote process may still be running";
            }
        }
        const latest = readMeta(id);
        if (!latest || latest.status !== "running")
            return;
        latest.remote = latest.remote && meta.remote
            ? { ...latest.remote, stopMessage: meta.remote.stopMessage }
            : meta.remote;
        latest.error = meta.error;
        latest.ownedProcessCleanup = meta.ownedProcessCleanup;
        finalize(latest, { status: "timed_out", reason }, pi, getActiveSession);
    }
    async function notifyTerminal(pi, meta, getActiveSession) {
        observeTaskStallAttention(readMeta(meta.id) ?? meta);
        // A suspended instance has no active session: delivering or suppressing here would
        // be wrong either way. The instance that resumes the task delivers it (#324).
        if (scheduledWorkSuspended)
            return;
        if (meta.callback === false || meta.callbackSentAt || meta.callbackSuppressedAt)
            return;
        const latest = readMeta(meta.id) ?? meta;
        if (latest.callback === false || latest.callbackSentAt || latest.callbackSuppressedAt)
            return;
        // Cancellation is an explicit action by the agent or user, so a completion
        // wakeup would be noise. Record the suppression durably so the session_start
        // replay path never fires a callback for a cancelled task either.
        if (latest.status === "cancelled") {
            latest.callbackSuppressedAt = Date.now();
            latest.callbackSuppressedReason = "task was cancelled; no completion callback is needed";
            writeMeta(latest);
            return;
        }
        const pending = terminalFailureAttention(latest.id);
        const label = latest.name ? `${latest.name} (${latest.id})` : latest.id;
        const facts = formatCallbackFacts(latest);
        const enqueue = (event) => deliverCompletion ? deliverCompletion(latest.callbackOrigin, event) : getCallbackBatcher(pi).enqueue(event);
        const scope = owned ? AsyncLocalStorage.snapshot() : undefined;
        const inScope = (work) => scope ? scope(work) : work();
        enqueue({
            receiptId: `background-legacy:${latest.id}:${latest.endedAt ?? latest.startedAt}`,
            source: "background-task",
            id: latest.id,
            label,
            // Lifecycle plus an attention count; the incident text rides failureRows
            // with exact counts, so the status field is never a clipped summary (#323).
            status: pending
                ? `${latest.status}; ${pending.incidents.length} incident${pending.incidents.length === 1 ? "" : "s"} need${pending.incidents.length === 1 ? "s" : ""} attention`
                : latest.status,
            detailTool: "bg_task_status",
            outcome: facts.outcome,
            failureRows: facts.failureRows,
            decision: facts.decision,
            incidentCount: facts.incidentCount,
            callback: true,
            isDelivered: () => inScope(() => {
                const current = readMeta(latest.id);
                return current?.callbackSentAt !== undefined || current?.callbackSuppressedAt !== undefined;
            }),
            getSuppressionReason: () => inScope(() => {
                const current = readMeta(latest.id);
                if (!current)
                    throw new Error("Background task metadata is unavailable; defer completion");
                return getCallbackSuppressionReason(current, getActiveSession?.());
            }),
            onDelivered: (at) => inScope(() => {
                const current = readMeta(latest.id);
                if (!current || current.callbackSentAt !== undefined || current.callbackSuppressedAt !== undefined)
                    return;
                current.callbackSentAt = at;
                writeMeta(current);
                if (pending)
                    markFailureAttentionDelivered(failurePath(latest.id), pending, at);
            }),
            onSuppressed: (reason, at) => inScope(() => {
                const current = readMeta(latest.id);
                if (!current || current.callbackSentAt !== undefined || current.callbackSuppressedAt !== undefined)
                    return;
                current.callbackSuppressedAt = at;
                current.callbackSuppressedReason = reason;
                writeMeta(current);
            }),
        });
    }
    function getCallbackSuppressionReason(meta, activeSession) {
        const origin = meta.callbackOrigin;
        if (origin) {
            if (!activeSession)
                return "active session identity is unavailable";
            if (origin.cwd !== activeSession.cwd)
                return `origin cwd ${origin.cwd} does not match active cwd ${activeSession.cwd}`;
            if (origin.sessionId && origin.sessionId !== activeSession.sessionId) {
                return `origin session ${origin.sessionId} does not match active session ${activeSession.sessionId ?? "unknown"}`;
            }
            return undefined;
        }
        if (activeSession && meta.cwd !== activeSession.cwd) {
            return `legacy task cwd ${meta.cwd} does not match active cwd ${activeSession.cwd}`;
        }
        return undefined;
    }
    function commandSpecFromMeta(meta) {
        // A task that launched under a sandbox re-runs the wrapper it captured then,
        // not whatever the foreground policy says now — including after a resume in a
        // later Pi session.
        if (meta.launchArgv?.length) {
            return {
                argv: meta.launchArgv,
                shell: false,
                cwd: meta.cwd,
                env: meta.env,
            };
        }
        return {
            command: meta.command,
            argv: meta.argv,
            shell: meta.shell,
            cwd: meta.cwd,
            env: meta.env,
        };
    }
    /** Record a launch vector only when confinement actually rewrote the spec. */
    function launchArgvOf(commandSpec, launchSpec) {
        return launchSpec === commandSpec ? undefined : launchSpec.argv;
    }
    function scheduleLogRetention(pi, id, getActiveSession) {
        stopLogRetention(id);
        if (scheduledWorkSuspended)
            return;
        let dueAt = Date.now() + LOG_RETENTION_CHECK_MS;
        const timer = setInterval(() => {
            const due = dueAt;
            dueAt = Date.now() + LOG_RETENTION_CHECK_MS;
            return sourceWork("log-retention", id, () => {
                if (scheduledWorkSuspended)
                    return;
                const meta = readMeta(id);
                if (!meta || meta.status !== "running") {
                    stopLogRetention(id);
                    return;
                }
                if (meta.kind === "process")
                    enforceLogRetention(meta);
                if (observeTaskStallAttention(meta))
                    scheduleFailureAttention(pi, id, getActiveSession);
            }, due);
        }, LOG_RETENTION_CHECK_MS);
        timer.unref();
        logRetentionTimers.set(id, timer);
    }
    function stopLogRetention(id) {
        const timer = logRetentionTimers.get(id);
        if (timer)
            clearInterval(timer);
        logRetentionTimers.delete(id);
    }
    function enforceLogRetention(meta) {
        try {
            const log = statSync(meta.logPath);
            const mtimeMs = Math.trunc(log.mtimeMs);
            const maintenance = meta.logMaintenance?.mtimeMs === mtimeMs && meta.logMaintenance.size === log.size;
            // A watch's log only records its own polls, so its mtime is poll activity and
            // never evidence that the watch's observed outcome moved. Spawned processes
            // keep taking real log writes as progress.
            if (meta.kind !== "command_watch" && !maintenance && mtimeMs > (meta.lastProgressAt ?? meta.startedAt)) {
                meta.lastProgressAt = mtimeMs;
                writeMeta(meta);
            }
        }
        catch {
            // Logs are optional progress evidence; retention still proceeds if absent.
        }
        const compacted = retainLogTail(meta.logPath, resolveMaxLogBytes(meta.maxLogBytes));
        if (!compacted)
            return;
        meta.logDiscardedBytes = (meta.logDiscardedBytes ?? 0) + compacted.discardedBytes;
        meta.logRetentionEvents = (meta.logRetentionEvents ?? 0) + 1;
        meta.logGeneration = (meta.logGeneration ?? 0) + 1;
        try {
            const log = statSync(meta.logPath);
            meta.logMaintenance = { mtimeMs: Math.trunc(log.mtimeMs), size: log.size };
        }
        catch { /* Missing log remains an evidence gap. */ }
        writeMeta(meta);
    }
    /** Results whose capture loss is already counted; one poll result is counted once. */
    const countedCaptureResults = new WeakSet();
    function applyCaptureOverflow(meta, result) {
        const stdout = result.stdoutDiscardedBytes ?? 0;
        const stderr = result.stderrDiscardedBytes ?? 0;
        if (!result.captureTruncated && stdout === 0 && stderr === 0)
            return;
        // pollWatch counts a result before evaluating conditions, and finalize sees
        // the same result again when that poll ends the watch.
        if (countedCaptureResults.has(result))
            return;
        countedCaptureResults.add(result);
        meta.stdoutDiscardedBytes = (meta.stdoutDiscardedBytes ?? 0) + stdout;
        meta.stderrDiscardedBytes = (meta.stderrDiscardedBytes ?? 0) + stderr;
        meta.captureDiscardedBytes = (meta.captureDiscardedBytes ?? 0) + stdout + stderr;
        meta.captureOverflowEvents = (meta.captureOverflowEvents ?? 0) + 1;
    }
    function extractLastState(result) {
        try {
            return JSON.parse(result.stdout);
        }
        catch {
            return result.stdout.slice(0, 4000);
        }
    }
    /**
     * A watch's state clock advances only when its observed outcome changes. The
     * poll itself is activity (`lastCheckedAt`), not progress, so a stationary
     * watch still becomes quiet and then a suspected stall while it keeps polling.
     * A record with no current fingerprint is adopted without moving the clock, so
     * an upgrade or reload cannot keep resetting that silence.
     */
    function observeWatchOutcome(meta, result) {
        const fingerprint = watchOutcomeFingerprint(result);
        const prior = meta.watchFingerprint;
        meta.watchFingerprint = fingerprint;
        const comparable = typeof prior === "string" && prior.startsWith(`${WATCH_FINGERPRINT_VERSION}:`);
        if (!comparable) {
            if (meta.lastProgressAt === undefined)
                meta.lastProgressAt = meta.startedAt;
            return;
        }
        if (prior !== fingerprint)
            meta.lastProgressAt = meta.lastCheckedAt ?? Date.now();
    }
    return { awaitFirstWatchCheck, suspendScheduledWork, resumeScheduledWork, spawnTask, startWatchTask, resumeRunningTask, stopTask };
}
const defaultRuntime = createBackgroundTaskRuntime(defaultAttention);
/** Compatibility for callers using the original singleton API. */
export const { awaitFirstWatchCheck, suspendScheduledWork, resumeScheduledWork, spawnTask, startWatchTask, resumeRunningTask, stopTask } = defaultRuntime;
