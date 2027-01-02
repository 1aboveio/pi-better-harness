// Generated fixed launch domain from packages/pi-better-background-tasks/src/goal-provider.ts. Do not edit directly.
import { listMetas, onMetaChanged } from "./registry.domain.mjs";
import { getObservedWaitHost } from "./observed-wait-client.domain.mjs";
import { isTerminalStatus } from "./types.domain.mjs";
import { backgroundTaskProgressAt, observeBackgroundTaskStall } from "./stall.domain.mjs";
import { backgroundGoalObservation, onBackgroundObservation } from "./work-observation.domain.mjs";
const GOAL_READY_EVENT = "pi-better-goal:ready";
const GOAL_REGISTER_PROVIDER_EVENT = "pi-better-goal:register-provider";
const readySubscriptions = new WeakSet();
export function collectBackgroundTaskGoalActivity(metas = listMetas(), ctx, now = Date.now(), durable = []) {
    const items = [
        ...metas.filter((meta) => isVisibleGoalActivity(meta, ctx, now)).map(meta => backgroundTaskToGoalItem(meta, ctx)),
        ...durable.filter((task) => isVisibleDurableGoalActivity(task, ctx, now)).map(durableTaskToGoalItem),
    ];
    const deadlines = items.filter(item => item.terminal && typeof item.endedAt === "number")
        .map(item => item.endedAt + TERMINAL_GOAL_ACTIVITY_RETENTION_MS).filter(deadline => deadline > now);
    return {
        providerId: "background-tasks",
        label: "Background Tasks",
        items,
        nextDeadline: deadlines.length ? Math.min(...deadlines) : null,
    };
}
export function registerBackgroundTasksGoalProvider(pi, directActivity, ssh, supportsWaitWake = () => false) {
    const emitProvider = () => {
        pi.events?.emit(GOAL_REGISTER_PROVIDER_EVENT, {
            id: "background-tasks",
            label: "Background Tasks",
            scope: "session",
            activityVersion: 1,
            getActivity: async (ctx, options) => {
                const direct = directActivity?.();
                if (direct)
                    return collectBackgroundTaskGoalActivity(direct, ctx);
                const snapshot = await backgroundGoalObservation(pi, ctx, options?.cachedOnly);
                if (!snapshot && options?.cachedOnly)
                    return { providerId: "background-tasks", coverage: "unverified", items: [], nextDeadline: null };
                if (snapshot.status !== "ready")
                    throw new Error(snapshot.reason ?? "Background activity is unverified");
                const durable = snapshot.rows.filter((row) => row.meta.durable).map((row) => row.meta);
                const legacy = snapshot.rows.filter((row) => !row.meta.durable).map((row) => row.meta);
                if (ssh)
                    for (const meta of ssh.records())
                        if (meta.remote?.managed)
                            legacy.push(meta);
                const now = Date.now();
                const activity = collectBackgroundTaskGoalActivity(legacy, ctx, now, durable);
                const branchIds = snapshot.backgroundWaits?.length ? new Set(ctx.sessionManager.getBranch().map(entry => entry.id)) : undefined;
                const tasks = branchIds && new Map(durable.map(task => [task.id, task]));
                const waits = snapshot.backgroundWaits?.filter(wait => wait.owner.sessionId === ctx.sessionManager.getSessionId() && (!wait.owner.branchId || branchIds?.has(wait.owner.branchId)) &&
                    (!wait.goalAnchor || branchIds?.has(wait.goalAnchor)))
                    .map(wait => ({ ...wait, observer: "Background Tasks", automatic: supportsWaitWake(),
                    dependencies: wait.dependencies.map(dep => ({ ...dep, label: tasks?.get(dep.id)?.name,
                        running: tasks?.get(dep.id)?.active === true })) }));
                const deadlines = [activity.nextDeadline, snapshot.nextDeadline].filter((value) => typeof value === "number" && value > Date.now());
                return { ...activity, ...(waits?.length ? { waits } : {}), nextDeadline: deadlines.length ? Math.min(...deadlines) : null };
            },
            onActivityChanged: (notify, ctx) => {
                const offRuntime = onBackgroundObservation(pi, notify);
                const offSsh = ssh?.onSshChange(notify);
                const offMeta = onMetaChanged(meta => {
                    if (ctx && meta && !belongsToGoalActivitySession(meta, ctx))
                        return;
                    notify();
                });
                const offDurable = getObservedWaitHost(pi)?.onDurableTaskChange(change => {
                    if (ctx && (change.workspace !== ctx.cwd || change.sessionId !== ctx.sessionManager.getSessionId()))
                        return;
                    if (ctx && change.branchId && !ctx.sessionManager.getBranch().some(entry => entry.id === change.branchId))
                        return;
                    notify();
                });
                return () => {
                    offRuntime();
                    offSsh?.();
                    offMeta();
                    offDurable?.();
                };
            },
        });
    };
    if (!readySubscriptions.has(pi)) {
        pi.events?.on?.(GOAL_READY_EVENT, emitProvider);
        readySubscriptions.add(pi);
    }
    emitProvider();
}
const TERMINAL_GOAL_ACTIVITY_RETENTION_MS = 30_000;
function isVisibleGoalActivity(meta, ctx, now) {
    if (meta.dismissedAt !== undefined)
        return false;
    if (ctx && !belongsToGoalActivitySession(meta, ctx))
        return false;
    if (meta.status === "running")
        return true;
    if (!ctx)
        return true;
    if (typeof meta.endedAt !== "number")
        return true;
    return now - meta.endedAt < TERMINAL_GOAL_ACTIVITY_RETENTION_MS;
}
function belongsToGoalActivitySession(meta, ctx) {
    const active = getGoalActivityOrigin(ctx);
    const origin = meta.callbackOrigin;
    if (origin) {
        if (origin.cwd !== active.cwd)
            return false;
        if (origin.branchId && !ctx.sessionManager.getBranch().some(entry => entry.id === origin.branchId))
            return false;
        if (origin.sessionId || active.sessionId)
            return origin.sessionId === active.sessionId;
        return true;
    }
    if (active.sessionId)
        return false;
    return meta.cwd === active.cwd;
}
function getGoalActivityOrigin(ctx) {
    let sessionId;
    try {
        sessionId = ctx.sessionManager?.getSessionId();
    }
    catch {
        sessionId = undefined;
    }
    return { cwd: ctx.cwd, sessionId };
}
function isVisibleDurableGoalActivity(task, ctx, now) {
    if (task.dismissedAt !== undefined)
        return false;
    if (ctx) {
        const active = getGoalActivityOrigin(ctx);
        if (task.owner.workspace !== active.cwd)
            return false;
        if (task.owner.branchId && !ctx.sessionManager.getBranch().some(entry => entry.id === task.owner.branchId))
            return false;
        if (active.sessionId || task.owner.sessionId) {
            if (task.owner.sessionId !== active.sessionId)
                return false;
        }
    }
    if (!task.terminal)
        return true;
    if (!ctx)
        return true;
    if (task.endedAt === undefined)
        return true;
    return now - task.endedAt < TERMINAL_GOAL_ACTIVITY_RETENTION_MS;
}
function durableTaskToGoalItem(task) {
    const item = {
        id: task.id,
        status: task.status,
        active: task.active,
        terminal: task.terminal,
        attention: task.attention,
        startedAt: task.startedAt,
        details: {
            durable: true,
            operationId: task.operationId,
            kind: task.kind,
            cwd: task.cwd,
            command: task.command,
            argv: task.argv,
            logPath: task.logPaths.stdout,
            lastProgressAt: task.endedAt ?? task.startedAt,
            waits: task.waits.map((wait) => `${wait.waitId}:${wait.phase}`),
            ...(task.reason ? { reason: task.reason } : {}),
        },
    };
    if (task.name !== undefined)
        item.label = task.name;
    if (task.endedAt !== undefined)
        item.endedAt = task.endedAt;
    const { goalId } = task.owner;
    if (!task.grouped && task.terminal && !task.active && task.owner.kind === "parent-session" && (goalId || task.goalLaunchBranchId) &&
        task.callbackDisabled === true && task.operationId && Number.isSafeInteger(task.terminalRevision) &&
        task.terminalRevision > 0 && task.terminalOutcome) {
        item.terminalResult = {
            id: JSON.stringify(["operation", task.operationId, task.terminalRevision]),
            callback: false,
            ...(goalId ? { goalId } : { launchBranchId: task.goalLaunchBranchId }),
        };
    }
    return item;
}
function backgroundTaskToGoalItem(meta, ctx) {
    const active = meta.status === "running";
    const terminal = isTerminalStatus(meta.status);
    const stall = observeBackgroundTaskStall(meta);
    const unhealthy = active && stall.state === "stalled";
    const attention = (terminal && meta.status !== "succeeded") || unhealthy;
    const item = {
        id: meta.id,
        status: meta.status,
        active,
        unhealthy,
        terminal,
        attention,
        startedAt: meta.startedAt,
        details: {
            kind: meta.kind,
            callback: meta.callback !== false,
            cwd: meta.cwd,
            command: meta.command,
            argv: meta.argv,
            logPath: meta.logPath,
            spawnPid: meta.spawnPid,
            lastProgressAt: backgroundTaskProgressAt(meta),
            stall: stall.state,
        },
    };
    if (meta.name !== undefined)
        item.label = meta.name;
    if (meta.endedAt !== undefined)
        item.endedAt = meta.endedAt;
    const origin = meta.callbackOrigin;
    if (ctx && terminal && meta.callback === false && origin?.sessionId && origin.branchId &&
        typeof meta.endedAt === "number" && Number.isFinite(meta.endedAt)) {
        item.terminalResult = {
            id: JSON.stringify(["task", meta.id, meta.endedAt]),
            callback: false,
            launchBranchId: origin.branchId,
        };
    }
    return item;
}
