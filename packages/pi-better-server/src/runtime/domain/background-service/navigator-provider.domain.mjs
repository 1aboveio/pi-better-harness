// Generated fixed launch domain from packages/pi-better-background-tasks/src/navigator-provider.ts. Do not edit directly.
import { DEFAULT_LOG_TAIL_ROWS as NAVIGATOR_DETAIL_ROWS, disposeBackgroundWorkNavigator, isNavigatorUiAvailable, ensureBackgroundWorkNavigator, refreshBackgroundWorkNavigator, registerBackgroundWorkProvider, } from "./shared-navigator.domain.mjs";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { actionableFailures, failureLabel, readFailureState } from "./shared-failure-observations.domain.mjs";
import { failurePath, failureView } from "./failures.domain.mjs";
import { readLog } from "./logs.domain.mjs";
import { belongsToOrigin, isDirectTaskId, listMetasForOrigin, onMetaChanged, originOf, readMeta, writeMeta } from "./registry.domain.mjs";
import { getObservedWaitHost } from "./observed-wait-client.domain.mjs";
import { describeSupervisedProgress } from "./supervised-progress.domain.mjs";
import { formatBackgroundTaskStall, observeBackgroundTaskStall } from "./stall.domain.mjs";
const TERMINAL_NAVIGATOR_RETENTION_MS = 30_000;
const DURABLE_ROW_CACHE_MS = 1_000;
let durableRowCache;
export function createBackgroundTasksNavigator(runtime, managed, direct) {
    const owner = Symbol("background-tasks navigator factory");
    let unregister;
    let navigatorContext;
    let piRef;
    let activeNavigatorOrigin;
    let visibleScope;
    let metaRevision = 0;
    const sessionProviders = new Set();
    function registerSessionProvider(ctx, provider) {
        if (!navigatorContext || ctx.ui !== navigatorContext.ui || ctx.cwd !== activeNavigatorOrigin?.cwd ||
            ctx.sessionManager.getSessionId() !== activeNavigatorOrigin.sessionId)
            return;
        const remove = registerBackgroundWorkProvider(provider);
        const dispose = () => { sessionProviders.delete(dispose); remove(); };
        sessionProviders.add(dispose);
        return dispose;
    }
    function ensureBackgroundTasksNavigatorProvider(pi) {
        if (!navigatorContext) {
            piRef = pi;
            return;
        }
        if (piRef === pi && unregister)
            return;
        if (unregister) {
            try {
                unregister();
            }
            catch { }
            unregister = undefined;
        }
        piRef = pi;
        unregister = registerBackgroundWorkProvider(provider);
    }
    function ensureBackgroundTasksNavigator(ctx) {
        if (!isNavigatorUiAvailable(ctx))
            return;
        const origin = getNavigatorOrigin(ctx);
        if (navigatorContext?.ui !== ctx.ui || activeNavigatorOrigin?.cwd !== origin.cwd || activeNavigatorOrigin.sessionId !== origin.sessionId) {
            for (const dispose of sessionProviders)
                dispose();
        }
        navigatorContext = ctx;
        if (piRef)
            ensureBackgroundTasksNavigatorProvider(piRef);
        activeNavigatorOrigin = origin;
        ensureBackgroundWorkNavigator(ctx, {
            createDefaultEditor: (tui, theme, keybindings) => new CustomEditor(tui, theme, keybindings),
            isOpenTrigger: (data) => matchesKey(data, Key.left),
            matchKey: (data, keyId) => matchesKey(data, keyId),
            truncate: truncateToWidth,
        }, owner);
    }
    function clearBackgroundTasksNavigatorSession() {
        activeNavigatorOrigin = undefined;
        for (const dispose of sessionProviders)
            dispose();
        unregister?.();
        unregister = undefined;
        if (navigatorContext)
            disposeBackgroundWorkNavigator(navigatorContext, owner);
        navigatorContext = undefined;
    }
    function refreshBackgroundTasksNavigator(ctx) {
        const ownerCtx = navigatorContext;
        if (!ownerCtx)
            return;
        refreshBackgroundWorkNavigator(ctx && isNavigatorUiAvailable(ctx) ? ctx : ownerCtx);
    }
    const provider = {
        id: "background-tasks",
        label: "Background Tasks",
        priority: 20,
        onOpen: managed?.onOpen,
        visibleCount: () => {
            const now = Date.now();
            return (managed ? managed.rows().filter(row => row.status === "running" && includesBranch(row.branchId)).length : visibleMetas(now).filter((meta) => meta.status === "running").length)
                + directMetas(now).filter(meta => meta.status === "running").length
                + visibleDurableTasks(now).filter((task) => task.active).length;
        },
        listRows: (now) => [
            ...(managed ? managed.rows().filter(row => includesBranch(row.branchId)) : visibleMetas(now).map((meta) => rowFromMeta(meta, now))),
            ...directMetas(now).map(meta => ({
                ...rowFromMeta(meta, now, false),
                secondary: meta.remote?.managed ? (meta.remote.managed.disconnected ? "SSH disconnected" : "SSH") : direct?.decision(meta.id)?.fallback ? "Direct (Auto fallback)" : "Direct",
            })),
            ...durableRows(visibleDurableTasks(now), now),
        ],
        prepareDetail: (id, options) => { if (!isDirectTaskId(id))
            managed?.prepareDetail(id, options); },
        observeDetail: (id) => !isDirectTaskId(id) ? managed?.observeDetail?.(id) : undefined,
        detail: (id, now, options) => {
            if (direct && isDirectTaskId(id)) {
                if (!direct.owns(id))
                    return null;
                const detail = direct.read(() => detailFromMeta(visibleMeta(id), now, options), id);
                if (!detail)
                    return null;
                detail.metadata?.push({ label: "backend", value: direct.ownsSsh(id) ? "Managed SSH" : "Direct (live foreground)" }, { label: "owner", value: activeNavigatorOrigin?.sessionId ?? "unknown" }, { label: "capabilities", value: "Live callbacks and local evidence" });
                const reason = direct.decision(id)?.fallback?.message;
                if (reason)
                    detail.metadata?.push({ label: "Auto fallback", value: reason });
                return detail;
            }
            const durable = durableTask(id, true);
            if (durable)
                return detailFromDurable(durable, options);
            return managed ? managed.detail(id, now, options) : detailFromMeta(visibleMeta(id), now, options);
        },
        armCloseLabel: (row) => row.status === "running" || row.status === "starting" ? "x again to stop" : "x again to dismiss",
        close: (id) => {
            if (direct && isDirectTaskId(id)) {
                const meta = direct.owns(id) ? direct.read(() => readMeta(id), id) : undefined;
                if (!meta)
                    return { action: "missing", providerId: "background-tasks", id };
                if (meta.status === "running") {
                    const pending = direct.read(() => direct.runtime.stopTask(piRef, id), id);
                    void pending?.catch(error => navigatorContext?.ui.notify(String(error), "error"));
                    return { action: "requested", providerId: "background-tasks", id };
                }
                direct.read(() => writeMeta({ ...meta, dismissedAt: Date.now() }), id);
                return { action: "dismissed", providerId: "background-tasks", id };
            }
            if (durableTask(id)?.readOnly)
                return { action: "not-closable", providerId: "background-tasks", id };
            if (managed)
                return managed.close(id);
            const durable = durableTask(id);
            if (durable?.readOnly)
                return { action: "not-closable", providerId: "background-tasks", id };
            if (durable) {
                const host = navigatorHost();
                const origin = activeNavigatorOrigin;
                if (!host || !origin)
                    return { action: "missing", providerId: "background-tasks", id };
                if (durable.active) {
                    void host.stopDurableTask(origin, id);
                    return { action: "stopped", providerId: "background-tasks", id, status: "stopping" };
                }
                if (host.dismissDurableTask(origin, id)) {
                    return { action: "dismissed", providerId: "background-tasks", id, status: durable.status };
                }
                return { action: "denied", providerId: "background-tasks", id };
            }
            const meta = readMeta(id);
            if (!meta)
                return { action: "missing", providerId: "background-tasks", id };
            if (meta.status === "running") {
                const pi = piRef;
                if (runtime)
                    void runtime.stopTask(pi, id);
                else
                    void import("./runtime.domain.mjs").then(({ stopTask }) => stopTask(pi, id));
                return { action: "stopped", providerId: "background-tasks", id, status: "stopping" };
            }
            meta.dismissedAt = Date.now();
            writeMeta(meta);
            return { action: "dismissed", providerId: "background-tasks", id, status: meta.status };
        },
        onVisibleChanged: (notify, scope) => {
            visibleScope = scope;
            const publishMeta = (meta) => {
                if (!meta) {
                    notify();
                    return;
                }
                const { cwd: workspace, sessionId, branchId } = originOf(meta);
                if (workspace)
                    notify({ workspace, sessionId, branchId,
                        id: meta.id, revision: `meta:${++metaRevision}` });
            };
            const offMeta = onMetaChanged(publishMeta);
            const offSsh = direct?.onSshChange(publishMeta);
            const offDurable = getObservedWaitHost(piRef)?.onDurableTaskChange((change) => {
                notify({ ...change, revision: change.revision ?? `local:${++metaRevision}` });
            });
            return () => {
                if (visibleScope === scope)
                    visibleScope = undefined;
                offMeta();
                offSsh?.();
                offDurable?.();
            };
        },
    };
    function navigatorHost() {
        return piRef ? getObservedWaitHost(piRef) : undefined;
    }
    function visibleDurableTasks(now = Date.now()) {
        const active = activeNavigatorOrigin;
        const host = navigatorHost();
        if (!active || !host)
            return [];
        const listed = host.listDurableTasks(active, { retentionMs: TERMINAL_NAVIGATOR_RETENTION_MS });
        const scope = visibleScope;
        const visible = (task) => {
            const branch = task.parentRecipient ? task.parentRecipient.branchId : managed && task.owner?.branchId;
            return !branch || !scope || scope.includesBranch(branch);
        };
        return listed.every(visible) ? listed : listed.filter(visible);
    }
    function durableRows(tasks, now) {
        if (durableRowCache && durableRowCache.tasks === tasks
            && now >= durableRowCache.at && now - durableRowCache.at < DURABLE_ROW_CACHE_MS) {
            return durableRowCache.rows;
        }
        const rows = tasks.map((task) => rowFromDurable(task, now));
        durableRowCache = { tasks, at: now, rows };
        return rows;
    }
    function durableTask(id, display = false) {
        const active = activeNavigatorOrigin;
        const host = navigatorHost();
        if (!active || !host)
            return undefined;
        const task = display && managed?.cachedTask ? managed.cachedTask(active, id) : host.readDurableTask(active, id);
        const branch = task?.parentRecipient ? task.parentRecipient.branchId : managed && task?.owner?.branchId;
        return branch && visibleScope && !visibleScope.includesBranch(branch) ? undefined : task;
    }
    function rowFromDurable(task, now) {
        const command = durableCommandLabel(task);
        const elapsed = formatDuration((task.endedAt ?? now) - task.startedAt);
        const facts = [];
        const progress = task.progress && describeSupervisedProgress(task.progress, now);
        if (progress)
            facts.push(progress);
        if (task.attention && task.reason)
            facts.push(task.reason);
        else if (task.attention)
            facts.push(task.status);
        if (task.kind === "watch" && task.intervalSeconds)
            facts.push(`every ${formatDuration(task.intervalSeconds * 1000)}`);
        if (task.active && task.deadlineAt)
            facts.push(`${formatDuration(task.deadlineAt - now)} left`);
        if (task.waits.length)
            facts.push(`${task.waits.length} wait${task.waits.length === 1 ? "" : "s"}`);
        return {
            providerId: "background-tasks",
            id: task.id,
            parentAgentId: task.parentAgentId,
            readOnly: task.readOnly,
            name: task.name,
            status: task.status,
            statusTone: toneForDurableStatus(task.status),
            kind: task.kind,
            elapsed,
            primary: compactDurableLabel(task),
            command,
            tool: compactDurableLabel(task),
            secondary: [task.cwd, task.exitCode !== null ? `exit ${task.exitCode}` : undefined].filter(Boolean).join(" · ") || undefined,
            facts: facts.slice(0, 2),
            sortStartedAt: task.startedAt,
            expiresAt: task.terminal && task.endedAt !== undefined
                ? task.endedAt + TERMINAL_NAVIGATOR_RETENTION_MS
                : undefined,
        };
    }
    function detailFromDurable(task, options) {
        const active = activeNavigatorOrigin;
        const host = navigatorHost();
        const lines = options?.logTailLines ?? NAVIGATOR_DETAIL_ROWS;
        const log = active && host ? host.readDurableTaskLog(active, task.id, lines) : undefined;
        const metadata = [
            { label: "provider", value: "Background Tasks (durable)" },
            { label: "kind", value: task.kind },
            ...(task.parentAgentId ? [{ label: "agent", value: task.parentAgentId }] : []),
            { label: "operation", value: task.operationId },
            ...(task.progress ? [{ label: "last progress", value: new Date(task.progress.observedAt).toISOString() }] : []),
            { label: "status", value: `${task.status}${task.terminalOutcome ? ` (${task.terminalOutcome})` : ""}` },
            { label: "started", value: new Date(task.startedAt).toISOString() },
            ...(task.endedAt !== undefined ? [{ label: "ended", value: new Date(task.endedAt).toISOString() }] : []),
            { label: "cwd", value: task.cwd },
            ...(task.exitCode !== null || task.signal ? [{ label: "exit", value: `${task.exitCode ?? "null"}${task.signal ? ` signal ${task.signal}` : ""}` }] : []),
            ...(task.reason ? [{ label: "reason", value: task.reason }] : []),
            ...(task.stepGateFailure ? [{ label: "step gate", value: `${task.stepGateFailure.command} exited ${task.stepGateFailure.stepExitCode}` }] : []),
            { label: "stdout", value: task.logPaths.stdout },
            { label: "stderr", value: task.logPaths.stderr },
            { label: "events", value: task.logPaths.events },
            ...(task.waits.length
                ? [{ label: "waits", value: task.waits.map((wait) => `${wait.waitId} ${wait.phase}`).join(", ") }]
                : []),
        ];
        const evidenceText = log
            ? [log.stdout, log.stderr ? `stderr:\n${log.stderr}` : "", log.events ? `events:\n${log.events}` : ""]
                .filter(Boolean).join("\n") || "(log is empty)"
            : "(durable log is unavailable)";
        return {
            providerId: "background-tasks",
            id: task.id,
            title: task.name || task.id,
            status: task.status,
            statusTone: toneForDurableStatus(task.status),
            subtitle: task.stepGateFailure?.command ?? task.reason ?? compactDurableLabel(task),
            metadata,
            foldedSections: [{
                    id: "command",
                    label: "command",
                    text: task.command ?? (task.argv ? task.argv.join(" ") : "(no command recorded)"),
                    collapsedText: compactDurableLabel(task),
                    expandedByDefault: true,
                }],
            evidence: {
                label: log?.truncated ? "log tail" : "log",
                text: evidenceText,
            },
            footerActions: task.readOnly ? ["Managed by owning agent"] : [task.active ? "x stop" : "x dismiss"],
        };
    }
    function durableCommandLabel(task) {
        if (task.command)
            return task.command;
        if (task.argv?.length)
            return task.argv.join(" ");
        return task.name ?? "(no command recorded)";
    }
    function compactDurableLabel(task) {
        const value = durableCommandLabel(task).trim();
        const parts = value.split(/\s+/).filter(Boolean);
        return parts.length <= 3 ? value : parts.slice(0, 3).join(" ");
    }
    function toneForDurableStatus(status) {
        switch (status) {
            case "running":
            case "starting": return "running";
            case "succeeded": return "success";
            case "failed":
            case "timed_out":
            case "lost": return "failed";
            case "cancelled": return "warning";
            default: return "muted";
        }
    }
    function visibleMetas(now = Date.now()) {
        const active = activeNavigatorOrigin;
        if (!active)
            return [];
        return listMetasForOrigin(active).filter((meta) => meta.dismissedAt === undefined && belongsToActiveNavigatorSession(meta) && !isExpiredTerminalNavigatorRow(meta, now));
    }
    function directMetas(now) {
        return direct && activeNavigatorOrigin ? [...direct.records()].filter(meta => direct.owns(meta.id)
            && meta.dismissedAt === undefined && belongsToActiveNavigatorSession(meta) && !isExpiredTerminalNavigatorRow(meta, now)) : [];
    }
    function getNavigatorOrigin(ctx) {
        let sessionId;
        try {
            sessionId = ctx.sessionManager?.getSessionId();
        }
        catch {
            sessionId = undefined;
        }
        return { cwd: ctx.cwd, sessionId };
    }
    function belongsToActiveNavigatorSession(meta) {
        const active = activeNavigatorOrigin;
        return Boolean(active && belongsToOrigin(meta, active) && includesBranch(meta.callbackOrigin?.branchId));
    }
    function includesBranch(branch) {
        return !branch || !visibleScope || visibleScope.includesBranch(branch);
    }
    function visibleMeta(id) {
        const meta = readMeta(id);
        return meta && belongsToActiveNavigatorSession(meta) ? meta : undefined;
    }
    return { ensureBackgroundTasksNavigatorProvider, ensureBackgroundTasksNavigator, clearBackgroundTasksNavigatorSession, refreshBackgroundTasksNavigator, registerSessionProvider };
}
const defaultNavigator = createBackgroundTasksNavigator();
export const { ensureBackgroundTasksNavigatorProvider, ensureBackgroundTasksNavigator, clearBackgroundTasksNavigatorSession, refreshBackgroundTasksNavigator } = defaultNavigator;
function isExpiredTerminalNavigatorRow(meta, now) {
    if (meta.status === "running")
        return false;
    const endedAt = meta.endedAt;
    return typeof endedAt === "number" && now - endedAt >= TERMINAL_NAVIGATOR_RETENTION_MS;
}
export function rowFromMeta(meta, now, readFailures = true) {
    const view = readFailures ? failureView(meta.id) : undefined;
    const failure = view?.actionable ? view.text : "";
    const elapsed = formatDuration((meta.endedAt ?? now) - meta.startedAt);
    return {
        providerId: "background-tasks",
        id: meta.id,
        name: meta.name ?? (meta.ssh ? `${meta.ssh.target}${meta.remote?.session ? ` ${meta.remote.session}` : ""}` : undefined),
        status: meta.status,
        statusTone: toneForStatus(meta.status),
        kind: meta.kind === "command_watch" ? "watch" : "process",
        elapsed,
        primary: failure ? failure.split("\n")[0] : compactCommandLabel(meta),
        command: commandLabel(meta),
        tool: compactCommandLabel(meta),
        secondary: secondaryLabel(meta),
        facts: factsForMeta(meta, now, readFailures),
        sortStartedAt: meta.startedAt,
        expiresAt: meta.status === "running" || meta.endedAt === undefined
            ? undefined
            : meta.endedAt + TERMINAL_NAVIGATOR_RETENTION_MS,
    };
}
export function detailFromMeta(meta, now, options) {
    if (!meta)
        return null;
    const view = failureView(meta.id);
    const failure = view.text;
    const log = readLog(meta.logPath, options?.logTailLines ?? NAVIGATOR_DETAIL_ROWS);
    const command = commandLabel(meta);
    const metadata = [
        { label: "provider", value: "Background Tasks" },
        { label: "kind", value: meta.kind === "command_watch" ? "watch" : "process" },
        { label: "elapsed", value: formatDuration((meta.endedAt ?? now) - meta.startedAt) },
        { label: "cwd", value: meta.cwd },
        { label: "pid", value: meta.pid != null ? String(meta.pid) : "-" },
        { label: "pgid", value: meta.pgid != null ? String(meta.pgid) : "-" },
        { label: "log", value: meta.logPath },
    ];
    if (meta.ssh)
        metadata.push({ label: "remote", value: meta.ssh.target });
    if (meta.remote?.session)
        metadata.push({ label: "remote mode", value: meta.remote.session });
    if (meta.remote?.sessionName)
        metadata.push({ label: "remote session", value: meta.remote.sessionName });
    if (meta.remote?.bootstrapMessage)
        metadata.push({ label: "remote setup", value: meta.remote.bootstrapMessage });
    if (meta.remote?.warning)
        metadata.push({ label: "warning", value: meta.remote.warning });
    if (meta.deadlineAt)
        metadata.push({ label: "deadline", value: formatDuration(meta.deadlineAt - now) });
    if (meta.lastCheckedAt)
        metadata.push({ label: "checked", value: `${formatDuration(now - meta.lastCheckedAt)} ago` });
    if (meta.status === "running") {
        const activity = formatBackgroundTaskStall(observeBackgroundTaskStall(meta, now));
        if (activity)
            metadata.push({ label: "activity", value: activity });
    }
    if (meta.lastExitCode !== undefined)
        metadata.push({ label: "exit", value: String(meta.lastExitCode) });
    if (meta.error)
        metadata.push({ label: "error", value: meta.error });
    if (meta.logDiscardedBytes) {
        const count = meta.logRetentionEvents ?? 1;
        metadata.push({ label: "log dropped", value: `${formatBytes(meta.logDiscardedBytes)} in ${count} compaction${count === 1 ? "" : "s"}` });
    }
    return {
        providerId: "background-tasks",
        id: meta.id,
        title: meta.name || meta.id,
        status: meta.status,
        statusTone: toneForStatus(meta.status),
        subtitle: view.actionable ? failure.split("\n")[0] : compactCommandLabel(meta),
        metadata,
        foldedSections: [{
                id: "command",
                label: "command",
                text: command,
                collapsedText: compactCommandLabel(meta),
                expandedByDefault: true,
            }],
        evidence: {
            label: log.truncated ? "log tail" : "log",
            text: [failure, log.text || "(log is empty)"].filter(Boolean).join("\n"),
        },
        footerActions: [meta.status === "running" ? "x stop" : "x dismiss"],
    };
}
function toneForStatus(status) {
    switch (status) {
        case "running": return "running";
        case "succeeded": return "success";
        case "failed":
        case "timed_out": return "failed";
        case "cancelled": return "warning";
        default: return "muted";
    }
}
function commandLabel(meta) {
    if (meta.command)
        return meta.command;
    if (meta.argv?.length)
        return meta.argv.join(" ");
    return "(no command recorded)";
}
function compactCommandLabel(meta) {
    if (meta.ssh)
        return `${meta.ssh.target}${meta.remote?.session ? ` ${meta.remote.session}` : ""}`;
    const value = commandLabel(meta).trim();
    const parts = value.split(/\s+/).filter(Boolean);
    if (parts.length <= 3)
        return value;
    return parts.slice(0, 3).join(" ");
}
function secondaryLabel(meta) {
    const parts = [];
    if (meta.cwd)
        parts.push(meta.cwd);
    if (meta.remote?.session)
        parts.push(meta.remote.session);
    if (meta.pid != null)
        parts.push(`pid ${meta.pid}`);
    if (meta.lastExitCode !== undefined)
        parts.push(`exit ${meta.lastExitCode}`);
    return parts.length ? parts.join(" · ") : undefined;
}
function factsForMeta(meta, now, readFailures = true) {
    const facts = [];
    const incident = readFailures ? actionableFailures(readFailureState(failurePath(meta.id)))[0] : undefined;
    if (incident)
        facts.push(`${failureLabel(incident)}: ${incident.summary}`);
    if (meta.status === "running") {
        const activity = formatBackgroundTaskStall(observeBackgroundTaskStall(meta, now, readFailures));
        if (activity)
            facts.push(activity);
    }
    if (meta.kind === "command_watch" && meta.intervalMs)
        facts.push(`every ${formatDuration(meta.intervalMs)}`);
    if (meta.deadlineAt && meta.status === "running")
        facts.push(`${formatDuration(meta.deadlineAt - now)} left`);
    if (meta.result && meta.status !== "running") {
        const reason = typeof meta.result === "object" && meta.result && "reason" in meta.result
            ? String(meta.result.reason)
            : "result";
        facts.push(reason);
    }
    return facts.slice(0, 2);
}
function formatDuration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60)
        return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    if (minutes < 60)
        return `${minutes}m ${rest.toString().padStart(2, "0")}s`;
    const hours = Math.floor(minutes / 60);
    const min = minutes % 60;
    return `${hours}h ${min.toString().padStart(2, "0")}m`;
}
function formatBytes(bytes) {
    if (bytes < 1024)
        return `${bytes} B`;
    if (bytes < 1024 * 1024)
        return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
