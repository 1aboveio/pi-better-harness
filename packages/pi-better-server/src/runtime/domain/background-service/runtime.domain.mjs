// Generated fixed launch domain from packages/pi-better-background-tasks/src/runtime.ts. Do not edit directly.
import { taskDeadline } from "./shared-operation-coordinator/src/task-lifetime.domain.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { WATCH_FINGERPRINT_VERSION, watchOutcomeFingerprint } from "./watch-fingerprint.domain.mjs";
import { readFileSync, statSync, truncateSync } from "node:fs";
import { managedPreset, resolveManagedChannel } from "./managed-ssh.domain.mjs";
import { appendLine, appendTaskOutput, appendWatchResult, retainLogTail, resolveMaxLogBytes } from "./logs.domain.mjs";
import { evaluateCondition, validateCondition } from "./conditions.domain.mjs";
import { commandExecution, inspectOwnedCommandCleanup, parseStepGateFailure, processExists, resolveWindowsLaunchShell, runCommandOnce, runOwnedCommandOnce, spawnCommand, STEP_GATE_COMMAND_ENV, stepGateScript, stopOwnedCommand, stopProcessGroup, validateCommandSpec } from "./process.domain.mjs";
import { currentProcessStartToken, readProcessStartToken } from "./process-identity.domain.mjs";
import { DEFAULT_TMUX_BOOTSTRAP_TIMEOUT_MS, expandSshRemoteTaskPreset } from "./remote-task-preset.domain.mjs";
import { checkpointSshMeta, ensureTaskDir, logPathFor, nextTaskId, readMeta, sandboxProfilePathFor, writeMeta } from "./registry.domain.mjs";
import { assertBackgroundExecutionAllowed, backgroundExecutionLimits, confineCommandSpec, formatSandboxNotice, isCommandTimeoutSeconds, resolveForegroundSandboxPlan, sandboxProvenance } from "./sandbox.domain.mjs";
import { takeRecoverySnapshot } from "./shared-sandbox-core.domain.mjs";
import { failurePath, readTaskIntent, recordExitFailure, recordFailure, recoverDeclaredOperation, recoverFailure, createFailureAttention, defaultAttention, terminalFailureAttention } from "./failures.domain.mjs";
import { markFailureAttentionDelivered } from "./shared-failure-observations.domain.mjs";
import { getCallbackBatcher } from "./shared-callback-batcher.domain.mjs";
import { formatCallbackFacts } from "./output.domain.mjs";
import { observeTaskStallAttention } from "./stall-attention.domain.mjs";
import { FIRST_WATCH_CHECK_WAIT_MS, isTerminalStatus } from "./types.domain.mjs";
export const DEFAULT_WATCH_TIMEOUT_SECONDS = 15 * 60;
export const DEFAULT_BLIND_CHECKS = 3;
export { FIRST_WATCH_CHECK_WAIT_MS } from "./types.domain.mjs";
export const BLIND_CHECK_HINT = "If the stderr is expected (progress or warnings), redirect it (2>/dev/null) or set blind_checks:0.";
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
    const rebinding = new Set();
    function activateRemoteTask(meta, task) {
        const releaseConnection = task.retainConnection?.();
        try {
            writeMeta(meta);
        }
        catch (error) {
            releaseConnection?.();
            throw error;
        }
        activeRemoteTasks.set(meta.id, Object.assign(task, { releaseConnection }));
    }
    function forgetRemoteTask(id) {
        activeRemoteTasks.get(id)?.releaseConnection?.();
        activeRemoteTasks.delete(id);
    }
    function remoteForLaunch(pi, id, operation, params, cwd, origin, dependencies) {
        const { ssh, command, env, remote } = params;
        if (!ssh)
            return;
        const intent = { operation, taskId: id, command, cwd, env, remote };
        if (!("session_id" in ssh))
            return expandSshRemoteTaskPreset({ ...intent, ssh }, dependencies.remoteRunner);
        const channel = resolveManagedChannel(pi, origin, ssh);
        const task = managedPreset(pi, channel, intent, () => !scheduledWorkSuspended && activeRemoteTasks.get(id) === task);
        return task;
    }
    const remoteSessionStarts = new Map();
    const remoteStopsAwaitingStart = new Set();
    const activePolls = new Set();
    const logRetentionTimers = new Map();
    const LOG_RETENTION_CHECK_MS = 1000;
    const handoffTimers = new Map();
    const HANDOFF_CHECK_MS = 250;
    const HANDOFF_MAX_CHECK_MS = 4_000;
    const HANDOFF_LOST_GRACE_MS = 5_000;
    let scheduledWorkSuspended = false;
    const REMOTE_SESSION_POLL_MS = 100;
    const REMOTE_SESSION_IDLE_MAX_MS = 1_000;
    const REMOTE_SESSION_HEARTBEAT_MS = 10_000;
    const BLIND_OPERATION = "watch-blind";
    const firstCheckWaiters = new Map();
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
        for (const [id, task] of activeRemoteTasks) {
            if (task.metadata.remote.managed)
                forgetRemoteTask(id);
        }
        remoteSessionTimers.clear();
        processTimeoutTimers.clear();
        logRetentionTimers.clear();
        for (const id of [...firstCheckWaiters.keys()])
            settleFirstCheck(id, "suspended");
        suspendFailureAttention();
    }
    function resumeScheduledWork() {
        scheduledWorkSuspended = false;
        resumeFailureAttention();
    }
    function withCommandPolicy(meta, seconds) {
        return seconds === undefined ? meta : { ...meta, commandTimeoutSeconds: seconds };
    }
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
    function readStepGateFailure(meta) {
        try {
            return parseStepGateFailure(readFileSync(meta.logPath, "utf8"), meta.id);
        }
        catch {
            return undefined;
        }
    }
    function withStepGate(spec, id, gated) {
        if (!gated)
            return spec;
        return { ...spec, command: stepGateScript(id), env: { ...spec.env, [STEP_GATE_COMMAND_ENV]: spec.command } };
    }
    function persistedCommandCapSeconds(meta) {
        const value = meta.commandTimeoutSeconds;
        return isCommandTimeoutSeconds(value) ? value : undefined;
    }
    function invalidPersistedCommandCap(meta) {
        if (meta.commandTimeoutSeconds === undefined || isCommandTimeoutSeconds(meta.commandTimeoutSeconds))
            return undefined;
        return `Persisted command time limit ${JSON.stringify(meta.commandTimeoutSeconds)} is invalid; the task was not resumed with an unlimited command.`;
    }
    function spawnTask(pi, params, defaultCwd, callbackOrigin, getActiveSession, dependencies = {}) {
        admission?.assert();
        const intent = readTaskIntent(params);
        const stepGateRefused = stepGateRefusal(params);
        if (stepGateRefused)
            throw new Error(stepGateRefused);
        const stepGated = params.require_successful_steps === true;
        const cwd = params.cwd ?? defaultCwd;
        const sandboxPlan = resolveForegroundSandboxPlan(pi, !!params.ssh, params);
        assertBackgroundExecutionAllowed(params, sandboxPlan, { remote: Boolean(params.ssh), cwd });
        const commandLimits = backgroundExecutionLimits(sandboxPlan);
        const resolvedWindowsShell = params.ssh || (owned && params.shell === false) ? undefined : resolveWindowsLaunchShell(pi);
        if (owned && !params.ssh)
            validateCommandSpec(params);
        const id = nextTaskId();
        admission?.prepared?.(id);
        const logPath = logPathFor(id);
        const remoteTask = remoteForLaunch(pi, id, "spawn", params, cwd, callbackOrigin, dependencies);
        ensureTaskDir(id);
        const operatorSpec = remoteTask?.commandSpec ?? { ...params, cwd, shell: params.shell ?? true, resolvedWindowsShell };
        const commandSpec = withStepGate(operatorSpec, id, stepGated);
        const sandboxNotices = [];
        const launchSpec = remoteTask
            ? commandSpec
            : confineCommandSpec(commandSpec, sandboxPlan, sandboxProfilePathFor(id), {}, (line) => sandboxNotices.push(line));
        const tmuxBacked = remoteTask?.metadata.remote.session === "tmux";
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
            catch { }
        }
        if (snapshot?.started) {
            void snapshot.done.then((outcome) => {
                if (!outcome.ok) {
                    try {
                        appendLine(logPath, `--- recovery snapshot failed (task continues): ${outcome.detail} ---`);
                    }
                    catch { }
                }
            });
        }
        const now = Date.now();
        const sandboxNotice = remoteTask ? undefined : formatSandboxNotice(sandboxPlan, cwd);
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
            ...(sandboxNotice ? { sandboxNotice } : {}),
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
            if (tmuxBacked && remoteTask)
                activateRemoteTask(meta, remoteTask);
            else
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
            try {
                appendLine(logPath, `--- remote tmux bootstrap ${new Date(now).toISOString()} target=${remoteTask.metadata.ssh.target} session=${remoteTask.metadata.remote.sessionName} ---`);
            }
            catch (error) {
                forgetRemoteTask(id);
                throw error;
            }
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
            if (remoteTask.metadata.remote.managed && activeRemoteTasks.get(id) !== remoteTask)
                return;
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
            if (latest.remote.managed) {
                latest.remote.managed.startSubmitted = true;
                writeMeta(latest);
            }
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
            if (remoteTask.metadata.remote.managed && activeRemoteTasks.get(id) !== remoteTask)
                return;
            const afterStart = readMeta(id);
            if (!afterStart)
                return;
            if (afterStart.remote?.managed && (afterStart.stopRequestedAt || started.timedOut)) {
                if (!afterStart.stopRequestedAt)
                    pauseManaged(pi, getActiveSession, afterStart, "Start acknowledgement timed out");
                return;
            }
            if (afterStart.status !== "running" || afterStart.stopRequestedAt) {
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
            if (!remoteTask.metadata.remote.managed || activeRemoteTasks.get(id) === remoteTask)
                failRemoteTask(pi, id, error, getActiveSession);
        }
    }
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
        const timer = setTimeout(() => void sourceWork("remote-poll", id, () => scheduledWorkSuspended ? undefined : pollRemoteSession(pi, id, getActiveSession, delayMs), dueAt), delayMs);
        timer.unref();
        remoteSessionTimers.set(id, timer);
    }
    function clearRemoteSessionTimer(id) {
        const timer = remoteSessionTimers.get(id);
        if (timer)
            clearTimeout(timer);
        remoteSessionTimers.delete(id);
    }
    function rollbackPendingLog(meta) {
        const binding = meta.remote?.managed;
        if (binding?.pendingLogStart === undefined)
            return;
        if (statSync(meta.logPath).size > binding.pendingLogStart)
            truncateSync(meta.logPath, binding.pendingLogStart);
        delete binding.pendingLogStart;
        checkpointSshMeta(meta);
    }
    async function pollRemoteSession(pi, id, getActiveSession, previousDelayMs = 0) {
        if (activePolls.has(id))
            return;
        activePolls.add(id);
        const remoteTask = activeRemoteTasks.get(id);
        try {
            const meta = readMeta(id);
            if (!meta || meta.status !== "running" || meta.remote?.session !== "tmux" || !remoteTask)
                return;
            const poll = await remoteTask.pollTmuxSession(meta.remote.logOffset ?? 0, meta.remote.managed ? 15_000 : remainingDeadlineMs(processKillDeadlineMs(meta)));
            if (scheduledWorkSuspended || activeRemoteTasks.get(id) !== remoteTask)
                return;
            if (!meta.remote.managed)
                appendTaskOutput(meta.logPath, poll.output);
            if (poll.status === "timed_out") {
                if (meta.remote.managed) {
                    const current = readMeta(id);
                    if (current)
                        pauseManaged(pi, getActiveSession, current, "SSH log read timed out");
                    return;
                }
                clearProcessTimeout(id);
                await timeoutProcess(pi, id, getActiveSession);
                return;
            }
            const latest = readMeta(id);
            if (!latest || latest.status !== "running")
                return;
            if (poll.status === "running" && !poll.output && !poll.moreOutput &&
                poll.logSize === latest.remote?.logOffset && !latest.stopRequestedAt && !latest.remote?.managed?.pendingStop) {
                if (latest.lastCheckedAt === undefined || poll.commandResult.endedAt - latest.lastCheckedAt >= REMOTE_SESSION_HEARTBEAT_MS) {
                    latest.lastCheckedAt = poll.commandResult.endedAt;
                    writeMeta(latest);
                }
                const nextDelay = Math.min(REMOTE_SESSION_IDLE_MAX_MS, Math.max(REMOTE_SESSION_POLL_MS, previousDelayMs * 2));
                scheduleRemoteSessionPoll(pi, id, nextDelay, getActiveSession);
                return;
            }
            if (latest.remote?.managed && poll.output) {
                latest.remote.managed.pendingLogStart = statSync(latest.logPath).size;
                checkpointSshMeta(latest);
                appendTaskOutput(latest.logPath, poll.output);
                delete latest.remote.managed.pendingLogStart;
                latest.remote.logOffset = poll.logSize;
                checkpointSshMeta(latest);
            }
            latest.remote = { ...latest.remote, logOffset: poll.logSize };
            latest.lastCheckedAt = poll.commandResult.endedAt;
            if (poll.output)
                latest.lastProgressAt = poll.commandResult.endedAt;
            enforceLogRetention(latest);
            if (latest.remote.managed && poll.status === "missing") {
                pauseManaged(pi, getActiveSession, latest, "Original remote execution could not be verified");
                return;
            }
            if (latest.remote.managed && poll.status === "running" && latest.remote.managed.pendingStop) {
                writeMeta(latest);
                if (poll.moreOutput) {
                    scheduleRemoteSessionPoll(pi, id, 0, getActiveSession);
                    return;
                }
                await stopManaged(pi, latest, remoteTask, getActiveSession);
                return;
            }
            if (latest.stopRequestedAt && !latest.remote.managed) {
                writeMeta(latest);
                return;
            }
            if (poll.status === "running") {
                writeMeta(latest);
                scheduleRemoteSessionPoll(pi, id, poll.moreOutput ? 0 : REMOTE_SESSION_POLL_MS, getActiveSession);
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
            if (latest.remote.managed) {
                delete latest.remote.managed.pendingStop;
                delete latest.stopRequestedAt;
            }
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
            if (latest?.remote?.managed) {
                if (activeRemoteTasks.get(id) === remoteTask)
                    pauseManaged(pi, getActiveSession, latest, readableError(error));
            }
            else if (latest?.status === "running" && latest.deadlineAt !== undefined && Date.now() >= latest.deadlineAt) {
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
        if (meta.remote?.managed?.startSubmitted)
            return pauseManaged(pi, getActiveSession, meta, reason);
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
        const remoteTask = remoteForLaunch(pi, id, "watch", params, cwd, callbackOrigin, dependencies);
        const commandSpec = remoteTask?.commandSpec ?? { ...params, cwd, shell: params.shell ?? true, resolvedWindowsShell };
        const sandboxNotices = [];
        const launchSpec = remoteTask
            ? commandSpec
            : confineCommandSpec(commandSpec, sandboxPlan, sandboxProfilePathFor(id), {}, (line) => sandboxNotices.push(line), "bg_task_watch");
        const invocation = resolvedWindowsShell ? commandExecution(launchSpec) : undefined;
        const sandboxNotice = remoteTask ? undefined : formatSandboxNotice(sandboxPlan, cwd);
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
            ...(sandboxNotice ? { sandboxNotice } : {}),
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
        if (remoteTask?.metadata.remote.managed)
            activateRemoteTask(meta, remoteTask);
        else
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
        const invalidCap = invalidPersistedCommandCap(meta);
        if (invalidCap) {
            finalize(meta, { status: "failed", reason: invalidCap }, pi, getActiveSession);
            return meta;
        }
        if (meta.remote?.managed) {
            rollbackPendingLog(meta);
            if (!activeRemoteTasks.has(meta.id) && !meta.remote.managed.disconnected) {
                if (!meta.remote.managed.identity || (meta.kind === "process" && !meta.remote.managed.startSubmitted)) {
                    finalize(meta, { status: "failed", reason: "SSH connection closed before command submission" }, pi, getActiveSession);
                }
                else
                    pauseManaged(pi, getActiveSession, meta, "SSH connection closed on session change");
            }
            else if (meta.remote.managed.disconnected)
                scheduleOfflineDeadline(pi, meta, getActiveSession);
            return meta;
        }
        scheduleFailureAttention(pi, meta.id, getActiveSession);
        const ownedByThisProcess = meta.spawnPid === process.pid && meta.spawnPidStartTime === currentProcessStartToken();
        if (meta.spawnPid !== process.pid || meta.spawnPidStartTime !== currentProcessStartToken()) {
            meta.spawnPid = process.pid;
            meta.spawnPidStartTime = currentProcessStartToken();
            writeMeta(meta);
        }
        scheduleLogRetention(pi, meta.id, getActiveSession);
        const remoteTask = resolvePersistedRemoteTask(meta, dependencies.remoteRunner);
        if (meta.kind === "command_watch") {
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
            if (ownedByThisProcess)
                scheduleHandoff(pi, meta.id, getActiveSession);
            return meta;
        }
        if (ownedByThisProcess) {
            scheduleHandoff(pi, meta.id, getActiveSession, remoteTask);
        }
        else if (meta.pid && !processExists(meta.pid)) {
            markProcessLost(pi, meta, getActiveSession);
            return meta;
        }
        scheduleProcessKill(pi, meta, getActiveSession);
        return meta;
    }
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
        if (!meta.ssh || !meta.remote?.session || meta.remote.managed)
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
    function scheduleOfflineDeadline(pi, meta, getActiveSession) {
        if (scheduledWorkSuspended || meta.remote?.managed?.pendingStop || meta.status !== "running")
            return;
        const deadline = meta.kind === "command_watch" ? meta.deadlineAt : processKillDeadlineMs(meta);
        if (deadline === undefined)
            return;
        if (deadline <= Date.now())
            void timeoutProcess(pi, meta.id, getActiveSession);
        else
            scheduleProcessTimeout(pi, meta.id, deadline, getActiveSession);
    }
    function pauseManaged(pi, getActiveSession, meta, reason) {
        const binding = meta.remote?.managed;
        if (!binding || meta.status !== "running")
            return;
        rollbackPendingLog(meta);
        const { id } = meta;
        forgetRemoteTask(id);
        clearWatchTimer(id);
        clearRemoteSessionTimer(id);
        stopLogRetention(id);
        binding.disconnected = true;
        meta.error = `${reason}. Observation paused. Reconnect to ${meta.ssh?.target} and use bg_task rebind with this task ID and ssh.session_id.`;
        if (binding.pendingStop)
            meta.stopError = "Remote stop unconfirmed. The job may still be running.";
        appendLine(meta.logPath, `--- ${meta.error} ---`);
        writeMeta(meta);
        settleFirstCheck(id, { exitCode: null, signal: null, durationMs: 0, stdout: "", stderr: "", error: meta.error });
        scheduleOfflineDeadline(pi, meta, getActiveSession);
    }
    async function rebindTask(pi, id, sessionId, ctx, getActiveSession) {
        const meta = readMeta(id);
        const binding = meta?.remote?.managed;
        const owner = meta?.callbackOrigin;
        if (!meta?.ssh || !binding || !owner?.sessionId || owner.sessionId !== ctx.sessionManager.getSessionId() || owner.cwd !== ctx.cwd) {
            throw new Error("Only the original Pi session and workspace can rebind a managed SSH task.");
        }
        if (meta.status !== "running" || !binding.disconnected || rebinding.has(id) || scheduledWorkSuspended) {
            throw new Error("Rebind requires a disconnected, unfinished SSH task.");
        }
        if (!binding.identity || !binding.executionId)
            throw new Error("Original SSH identity unavailable. No command was replayed.");
        const operation = meta.kind === "command_watch" ? "watch" : "spawn";
        const plan = resolveForegroundSandboxPlan(pi, true, meta, operation === "watch" ? "bg_task_watch" : "bg_task_spawn");
        assertBackgroundExecutionAllowed(meta, plan, { remote: true, cwd: meta.cwd });
        const channel = resolveManagedChannel(pi, owner, { session_id: sessionId });
        if (channel.target !== meta.ssh.target)
            throw new Error("SSH target differs from the original task.");
        rebinding.add(id);
        try {
            const identity = await channel.identity();
            if (identity.hostname !== binding.identity.hostname || identity.account !== binding.identity.account)
                throw new Error("SSH hostname or account changed.");
            const task = managedPreset(pi, channel, {
                operation, taskId: id, command: meta.command, cwd: meta.cwd, env: meta.env,
                remote: meta.remote, sessionName: meta.remote.sessionName,
            }, () => !scheduledWorkSuspended && (rebinding.has(id) || activeRemoteTasks.get(id) === task), binding);
            if (operation === "spawn" && (!binding.startSubmitted || !await task.verifyTmuxSession?.())) {
                throw new Error("Cannot verify the original remote execution. No command was replayed.");
            }
            const latest = readMeta(id);
            if (scheduledWorkSuspended || latest?.status !== "running" || !latest.remote?.managed?.disconnected ||
                latest.remote.managed.executionId !== binding.executionId)
                throw new Error("SSH task changed while reconnecting.");
            latest.remote.managed.disconnected = false;
            delete latest.error;
            delete latest.stopError;
            if (operation === "spawn")
                latest.remote.sessionStarted = true;
            activateRemoteTask(latest, task);
            scheduleLogRetention(pi, id, getActiveSession);
            if (operation === "watch") {
                clearProcessTimeout(id);
                const due = (latest.lastCheckedAt ?? latest.startedAt) + (latest.intervalMs ?? 30_000);
                const delay = Math.max(0, Math.min(due, latest.deadlineAt ?? Infinity) - Date.now());
                scheduleWatch(pi, id, delay, getActiveSession, ms => task.runOnce(undefined, ms));
            }
            else {
                scheduleProcessKill(pi, latest, getActiveSession);
                scheduleRemoteSessionPoll(pi, id, 0, getActiveSession);
            }
            return latest;
        }
        finally {
            rebinding.delete(id);
        }
    }
    async function stopManaged(pi, meta, task, getActiveSession) {
        const stopped = await task.killTmuxSession();
        if (activeRemoteTasks.get(meta.id) !== task)
            return;
        if (stopped.exitCode !== 0)
            throw new Error("Remote stop could not be confirmed");
        const status = meta.remote.managed.pendingStop;
        delete meta.remote.managed.pendingStop;
        meta.remote.stopMessage = "Stopped verified remote tmux job.";
        finalize(meta, { status, reason: status === "timed_out" ? "Remote job exceeded its deadline" : "Remote job stopped" }, pi, getActiveSession);
    }
    async function requestManagedStop(pi, meta, status, getActiveSession) {
        const { id } = meta;
        const binding = meta.remote.managed;
        clearProcessTimeout(id);
        clearRemoteSessionTimer(id);
        if (!binding.startSubmitted) {
            finalize(meta, { status, reason: "Stopped before remote launch" }, pi, getActiveSession);
            return meta;
        }
        binding.pendingStop ??= status;
        meta.stopRequestedAt ??= Date.now();
        writeMeta(meta);
        if (!activeRemoteTasks.has(id)) {
            pauseManaged(pi, getActiveSession, meta, "Stop pending while SSH is disconnected");
            return meta;
        }
        const starting = remoteSessionStarts.get(id);
        if (starting) {
            try {
                await starting;
            }
            catch { }
        }
        await pollRemoteSession(pi, id, getActiveSession);
        return readMeta(id) ?? meta;
    }
    async function stopTask(pi, id, getActiveSession) {
        const meta = readMeta(id);
        if (!meta)
            return undefined;
        if (isTerminalStatus(meta.status) || ownedStops.has(id))
            return meta;
        if (meta.remote?.managed && meta.kind === "process")
            return requestManagedStop(pi, meta, "cancelled", getActiveSession);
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
            catch { }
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
        forgetRemoteTask(id);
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
                if (meta.remote?.managed) {
                    if (!scheduledWorkSuspended && activeRemoteTasks.has(id)) {
                        if (meta.remote.managed.identity)
                            pauseManaged(pi, getActiveSession, meta, detail);
                        else
                            failRemoteTask(pi, id, error, getActiveSession);
                    }
                    return;
                }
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
        forgetRemoteTask(meta.id);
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
    function commandCapMs(meta) {
        const seconds = persistedCommandCapSeconds(meta);
        if (seconds === undefined)
            return undefined;
        return Math.max(1, Math.round(seconds * 1000));
    }
    function commandCapDeadlineMs(meta) {
        const capMs = commandCapMs(meta);
        return capMs === undefined ? undefined : meta.startedAt + capMs;
    }
    function processKillDeadlineMs(meta) {
        const capDeadlineAt = commandCapDeadlineMs(meta);
        if (capDeadlineAt === undefined)
            return meta.deadlineAt;
        if (meta.deadlineAt === undefined)
            return capDeadlineAt;
        return Math.min(capDeadlineAt, meta.deadlineAt);
    }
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
        if (!meta || meta.status !== "running")
            return;
        if (meta.kind === "command_watch") {
            if (meta.remote?.managed?.disconnected && meta.deadlineAt !== undefined && Date.now() >= meta.deadlineAt) {
                delete meta.error;
                finalize(meta, { status: "timed_out", reason: watchTimeoutReason(meta) }, pi, getActiveSession);
            }
            return;
        }
        if (meta.remote?.managed) {
            await requestManagedStop(pi, meta, "timed_out", getActiveSession);
            return;
        }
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
        if (scheduledWorkSuspended)
            return;
        if (meta.callback === false || meta.callbackSentAt || meta.callbackSuppressedAt)
            return;
        const latest = readMeta(meta.id) ?? meta;
        if (latest.callback === false || latest.callbackSentAt || latest.callbackSuppressedAt)
            return;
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
            if (meta.kind !== "command_watch" && !maintenance && mtimeMs > (meta.lastProgressAt ?? meta.startedAt)) {
                meta.lastProgressAt = mtimeMs;
                writeMeta(meta);
            }
        }
        catch {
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
        catch { }
        writeMeta(meta);
    }
    const countedCaptureResults = new WeakSet();
    function applyCaptureOverflow(meta, result) {
        const stdout = result.stdoutDiscardedBytes ?? 0;
        const stderr = result.stderrDiscardedBytes ?? 0;
        if (!result.captureTruncated && stdout === 0 && stderr === 0)
            return;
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
    return { awaitFirstWatchCheck, suspendScheduledWork, resumeScheduledWork, spawnTask, startWatchTask, resumeRunningTask, stopTask, rebindTask };
}
const defaultRuntime = createBackgroundTaskRuntime(defaultAttention);
export const { awaitFirstWatchCheck, suspendScheduledWork, resumeScheduledWork, spawnTask, startWatchTask, resumeRunningTask, stopTask, rebindTask } = defaultRuntime;
