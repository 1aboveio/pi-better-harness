// Generated fixed launch domain from packages/pi-better-background-tasks/src/managed-frontend.ts. Do not edit directly.
import { randomUUID } from 'node:crypto';
import { Type } from 'typebox';
import { requestBackgroundTool } from "./managed-client.domain.mjs";
import { onBackgroundObservation } from "./work-observation.domain.mjs";
import { getCallbackBatcher } from "./shared-callback-batcher.domain.mjs";
import { registerObservedWaitClient } from "./observed-wait-client.domain.mjs";
import { observeNavigatorLaunch } from "./shared-navigator.domain.mjs";
import { ciObservationRevision, requestCiRecoveryWake, supervisorConsultTool, supervisorOutcome, supervisorRecoveryType } from "./ci-observation.domain.mjs";
import { DIRECT_CAPABILITIES, DIRECT_LIMIT, DirectPreflightFailure } from "./direct-frontend.domain.mjs";
import { ManagedStartupFailure } from "./execution-mode.domain.mjs";
import { readRuntimeModes } from "./shared-runtime-mode-settings.domain.mjs";
import { canFallbackToDirect, RUNTIME_MODE_STATUS_REQUEST } from "./shared-runtime-mode.domain.mjs";
import { isDirectTaskId } from "./registry.domain.mjs";
import { mixedBackgroundList } from "./tools.domain.mjs";
/** Native transcript delivery and cached UI projections; no coordinator or supervisor. */
export function createManagedBackgroundFrontend(pi, routing) {
    let backend;
    let lastFallback;
    let availability = { managed: { status: 'untested' }, direct: { status: 'untested' } };
    let managedUsed = false;
    const selection = routing?.selection ?? (() => routing ? readRuntimeModes().backgroundTasks
        : { requestedMode: 'managed', effectiveMode: 'managed', source: 'default' });
    const directSelected = (mode = selection().effectiveMode) => mode === 'direct' || mode === 'auto' && backend === 'direct';
    const resetAvailability = () => {
        backend = lastFallback = undefined;
        availability = { managed: { status: 'untested' }, direct: { status: 'untested' } };
    };
    const stopStatus = routing && pi.events?.on?.(RUNTIME_MODE_STATUS_REQUEST, (payload) => {
        const request = payload;
        if (typeof request?.reply !== 'function')
            return;
        const status = { version: 1, component: 'backgroundTasks', ...selection(),
            backends: { managed: { supported: true, availability: availability.managed }, direct: { supported: true, availability: availability.direct } },
            ...(backend && { backend }), ...(lastFallback && { fallback: lastFallback }) };
        request.reply(status);
    });
    const definitions = new Map();
    const managedOnly = new Set(['wait_for_operations', 'acknowledge_operation_result', 'bg_task_wait_cancel', 'bg_task_wait_list', 'watch_delivery']);
    let ctx, generation = 0, refresh, dirty = false;
    let rows = [], legacyRows = [], details = new Map(), logs = new Map();
    let pendingAttention = new Set();
    const retainedTasks = new Map();
    const cachedTask = (id) => rows.find(row => row.id === id) ?? retainedTasks.get(id);
    let adoptedScope;
    let observing = false;
    const scopeOf = (context) => JSON.stringify([context.cwd, context.sessionManager.getSessionId()]);
    const ownership = new Map();
    const adoptContext = (context) => {
        if (adoptedScope !== undefined && adoptedScope !== scopeOf(context)) {
            ownership.clear();
            rows = [];
            legacyRows = [];
            details.clear();
            logs.clear();
            retainedTasks.clear();
            generation++;
            pendingAttention.clear();
            managedUsed = false;
            resetAvailability();
        }
        ctx = context;
        adoptedScope = scopeOf(context);
    };
    const rememberOwnership = (proof, context) => {
        if (!proof || typeof proof.id !== 'string' || typeof proof.operationId !== 'string'
            || proof.owner?.kind !== 'parent-session' || proof.owner.workspace !== context.cwd
            || proof.owner.sessionId !== context.sessionManager.getSessionId())
            return;
        ownership.delete(proof.id);
        ownership.set(proof.id, proof);
        if (ownership.size > 256)
            ownership.delete(ownership.keys().next().value);
    };
    const queued = new Set(), listeners = new Set();
    const traceSeen = new Set();
    const trace = (stage, facts = {}) => {
        if (process.env.PI_BG_OBSERVED_WAITS_DEBUG !== '1')
            return;
        const full = JSON.stringify({ stage, sessionId: ctx?.sessionManager.getSessionId(), ...facts });
        const line = full.length <= 4096 ? full : JSON.stringify({ stage, truncated: true });
        if (traceSeen.has(line) || traceSeen.size >= 128)
            return;
        const output = traceSeen.size === 127 ? JSON.stringify({ stage: 'capture-limit', limit: 128 }) : line;
        traceSeen.add(line);
        try {
            console.error('[background-handoff-frontend]', output);
        }
        catch { /* diagnostics never own delivery */ }
    };
    const active = (origin, branch) => Boolean(ctx && origin.cwd === ctx.cwd && origin.sessionId === ctx.sessionManager.getSessionId()
        && (!branch || ctx.sessionManager.getBranch().some(entry => entry.id === branch)));
    const request = (tool, params) => {
        if (!ctx)
            throw new Error('Native Background session unavailable');
        return requestBackgroundTool(pi, ctx, randomUUID(), tool, params);
    };
    const notify = () => {
        for (const listener of listeners)
            listener({ workspace: ctx?.cwd, sessionId: ctx?.sessionManager.getSessionId() });
    };
    let handoffRetry;
    let attentionRetry;
    let retryAt = Infinity;
    const scheduleHandoffPoll = (delayMs) => {
        if (!ctx || retryAt <= Date.now() + delayMs)
            return;
        clearTimeout(handoffRetry);
        retryAt = Date.now() + delayMs;
        // Poll again before attempting delivery: the task or its recipient may have changed.
        handoffRetry = setTimeout(() => {
            handoffRetry = undefined;
            retryAt = Infinity;
            if (ctx)
                void reconcile().catch(() => undefined);
        }, delayMs);
        handoffRetry.unref();
    };
    const waitForAttentionIdle = () => {
        if (attentionRetry)
            return;
        attentionRetry = setTimeout(() => {
            attentionRetry = undefined;
            if (!ctx || !pendingAttention.size)
                return;
            if (!ctx.isIdle()) {
                waitForAttentionIdle();
                return;
            }
            void reconcile().catch(() => undefined);
        }, 1000);
        attentionRetry.unref();
    };
    const reconcile = () => {
        if (!ctx)
            return Promise.resolve();
        if (refresh) {
            dirty = true;
            return refresh;
        }
        dirty = false;
        const captured = ctx, version = generation;
        refresh = (async () => {
            const rechecking = pendingAttention.size && captured.isIdle() ? pendingAttention : undefined;
            trace('poll-start');
            const snapshot = await request('__background_poll', { knownActiveIds: rows.filter(row => row.active).map(row => row.id).slice(0, 200) });
            trace('poll-received', { stale: version !== generation, total: snapshot.deliveries?.length ?? 0, deliveries: (snapshot.deliveries ?? []).slice(0, 8).map((item) => ({ taskId: item.notification.taskId, receiptId: item.receiptId })) });
            if (version !== generation)
                return;
            managedUsed = true;
            if (Number.isFinite(snapshot.retryAfterMs))
                scheduleHandoffPoll(snapshot.retryAfterMs);
            if (snapshot.recoveryPending === true)
                dirty = true;
            // A rebuilding snapshot is not evidence that visible tasks vanished.
            if (snapshot.status !== 'rebuilding' && snapshot.status !== 'degraded') {
                // Older servers include compact callback pointers in the task list.
                rows = (snapshot.tasks ?? []).filter((task) => !task.callbackPending);
                // Detail remains inspectable while Navigator retains a terminal row.
                for (const task of rows) {
                    retainedTasks.delete(task.id);
                    retainedTasks.set(task.id, task);
                    if (retainedTasks.size > 256)
                        retainedTasks.delete(retainedTasks.keys().next().value);
                }
                legacyRows = snapshot.legacyRows ?? [];
            }
            notify();
            const deferredAttention = new Set();
            for (const item of snapshot.deliveries ?? []) {
                if (queued.has(item.token))
                    continue;
                const n = item.notification;
                const type = n.event?.customType;
                const recovery = type === supervisorRecoveryType;
                const recoveryProof = () => captured.sessionManager.getBranch().some((entry) => {
                    const message = entry.type === 'custom_message' ? entry : entry.message;
                    return message?.customType === type && message.details?.urgentEventId === item.receiptId;
                });
                if (!(recovery && recoveryProof()) && (type === 'background-task-stall' || type === 'background-wait-review' || recovery)
                    && (!rechecking?.has(item.receiptId) || !captured.isIdle())) {
                    // Keep the candidate here while busy. Pi's followUp queue cannot
                    // revalidate it when the current turn eventually ends.
                    deferredAttention.add(item.receiptId);
                    continue;
                }
                queued.add(item.token);
                const facts = { taskId: item.notification.taskId, receiptId: item.receiptId };
                const receipt = (delivered, reason) => {
                    trace('handoff', { ...facts, delivered, reason: reason?.slice(0, 256) });
                    void requestBackgroundTool(pi, captured, randomUUID(), '__background_receipt', { token: item.token, delivered, reason })
                        .then(() => trace('receipt-return', facts), error => trace('receipt-error', { ...facts, error: String(error).slice(0, 256) }))
                        .finally(() => { queued.delete(item.token); if (ctx === captured)
                        void reconcile().catch(() => undefined); });
                };
                const proof = recovery ? recoveryProof() : captured.sessionManager.getBranch().some((entry) => {
                    const message = entry.type === 'custom_message' ? entry : entry.message;
                    return item.notification.urgent ? message?.customType === item.notification.event.customType && message.details?.urgentEventId === item.receiptId : message?.customType === 'background-completion-batch' && message.details?.completionEventIds?.includes(item.receiptId);
                });
                if (proof) {
                    receipt(true);
                    continue;
                }
                trace('queue', { ...facts, urgent: n.urgent === true, recipientActive: active(n.origin, n.branchId) });
                if (n.urgent) {
                    const retry = () => { queued.delete(item.token); if (version === generation)
                        scheduleHandoffPoll(1000); };
                    const deliver = (wake) => {
                        if (recovery && (version !== generation || !wake?.())) {
                            retry();
                            return;
                        }
                        const handoff = getCallbackBatcher(pi).deliverUrgent({ ...n.event, receiptId: item.receiptId,
                            getSuppressionReason: () => {
                                if (!active(n.origin, n.branchId))
                                    return 'The originating session or branch is no longer active';
                                if (recovery && (typeof n.settingRevision !== 'string' || ciObservationRevision() !== n.settingRevision || supervisorOutcome(captured.sessionManager.getBranch())?.id !== n.outcomeId
                                    || !captured.isIdle() || Date.now() >= n.validUntil || !wake?.()))
                                    return 'CI recovery needs fresh settings, Outcome, or remote evidence';
                            },
                            onDelivered: () => { if (!recovery || recoveryProof())
                                receipt(true);
                            else
                                retry(); },
                            onSuppressed: reason => receipt(false, reason) });
                        void Promise.resolve(handoff).then(ok => { if (!ok)
                            retry(); }, retry);
                    };
                    // A workflow can asynchronously check its gate. Ordinary
                    // completions and the foreground refresh must not wait on it.
                    if (recovery)
                        void requestCiRecoveryWake(pi, captured, n.branchId, n.validUntil).then(deliver).catch(retry);
                    else
                        deliver();
                    continue;
                }
                getCallbackBatcher(pi).enqueue({ ...n.event, source: 'background-task', id: n.taskId, label: n.taskId, status: n.waitId ? `${n.status}; wait ${n.waitId} ready` : n.status,
                    detailTool: 'bg_task_status', outcome: n.outcome, callback: true, receiptId: item.receiptId,
                    getSuppressionReason: () => active(n.origin, n.branchId) ? undefined : 'The originating session or branch is no longer active',
                    onDelivered: () => receipt(true), onSuppressed: (reason) => receipt(false, reason) });
            }
            pendingAttention = deferredAttention;
            if (pendingAttention.size) {
                if (captured.isIdle())
                    dirty = true;
                else
                    waitForAttentionIdle();
            }
        })().catch(error => {
            trace('poll-error', { error: String(error).slice(0, 256) });
            if (version === generation && pendingAttention.size)
                waitForAttentionIdle();
            throw error;
        })
            .finally(() => { refresh = undefined; if (dirty && ctx)
            void reconcile().catch(() => undefined); });
        return refresh;
    };
    const activate = () => {
        if (observing || !ctx)
            return;
        observing = true;
        const version = generation;
        void reconcile().catch(() => { if (generation === version)
            observing = false; });
    };
    const host = {
        async reconcileNow() { await reconcile(); while (refresh)
            await refresh; },
        start(context, restore = true) {
            adoptContext(context);
            generation++;
            observing = false;
            if (restore)
                activate();
        },
        noteParentContext(context) { adoptContext(context); generation++; if (observing || !directSelected())
            void reconcile().catch(() => undefined); },
        close() {
            clearTimeout(handoffRetry);
            clearTimeout(attentionRetry);
            handoffRetry = attentionRetry = undefined;
            retryAt = Infinity;
            observing = false;
            ctx = undefined;
            adoptedScope = undefined;
            generation++;
            rows = [];
            legacyRows = [];
            details.clear();
            logs.clear();
            retainedTasks.clear();
            queued.clear();
            ownership.clear();
            pendingAttention.clear();
            managedUsed = false;
            resetAvailability();
            if (typeof stopStatus === 'function')
                stopStatus();
        },
        isParentOriginActive: active,
        onDurableTaskChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        listDurableTasks(origin, _options = {}) { return active(origin) ? rows : []; },
        readDurableTask(origin, id) { const task = cachedTask(id); return active(origin, task?.parentRecipient?.branchId) ? task : undefined; },
        ownsDurableTask(id) { if (!ctx || adoptedScope !== scopeOf(ctx))
            return false; return ownership.has(id) || rows.some(row => row.id === id && !row.readOnly); },
        readDurableTaskLog(origin, id, lines = 40) {
            if (!active(origin))
                return;
            const key = `${id}:${lines}`;
            return logs.get(key);
        },
        async stopDurableTask(origin, id) {
            if (!active(origin))
                return;
            const result = await request('__background_stop', { id });
            await host.reconcileNow();
            return result;
        },
        dismissDurableTask(origin, id) {
            if (!active(origin))
                return false;
            void request('__background_dismiss', { id }).then(() => reconcile()).catch(() => undefined);
            return false;
        },
    };
    registerObservedWaitClient(pi, host);
    pi.registerTool({
        name: supervisorConsultTool, label: 'Consult Supervisor',
        description: 'Ask the daemon to diagnose an interrupted CI watcher owned by this session and Outcome. Shares automatic recovery and never launches or restarts a remote run. Any recommendation arrives once through the normal Background callback.',
        parameters: Type.Object({ id: Type.String({ description: 'Background watcher task ID' }) }),
        async execute(id, params, signal, _update, context) {
            if (directSelected())
                throw new Error(DIRECT_LIMIT);
            adoptContext(context);
            const result = await requestBackgroundTool(pi, context, id, supervisorConsultTool, params, undefined, signal);
            await host.reconcileNow().catch(() => undefined);
            return result;
        },
    });
    pi.events?.on?.('pi-better-background-tasks:managed-capability', (request) => { if (ctx && !directSelected() && typeof request?.accept === 'function')
        request.accept({ version: 1, assignmentContinuation: 1 }); });
    onBackgroundObservation(pi, () => { details.clear(); logs.clear(); void reconcile().catch(() => undefined); });
    const proxy = new Proxy(pi, { get(target, key) {
            if (key === 'registerTool')
                return (definition) => {
                    definitions.set(definition.name, definition);
                    return target.registerTool({ ...definition, execute: async (id, params, signal, update, context) => {
                            if (!context)
                                throw new Error('Native Background context unavailable');
                            adoptContext(context);
                            const capturedGeneration = generation, capturedScope = adoptedScope;
                            const runtimeMode = selection();
                            const selected = runtimeMode.effectiveMode;
                            const currentScope = () => capturedGeneration === generation && capturedScope === adoptedScope;
                            const spawning = ['bg_task_spawn', 'bg_task_spawn_batch', 'bg_task_watch'].includes(definition.name)
                                || definition.name === 'bg_task' && ['spawn', 'watch'].includes(params?.action);
                            const actionWrapper = ['bg_task', 'bg_status'].includes(definition.name);
                            const list = definition.name === 'bg_task_list' || actionWrapper && params?.action === 'list';
                            const listOrClear = list || actionWrapper && params?.action === 'clear' && !params.id;
                            if (routing && managedOnly.has(definition.name) && (params?.task_ids?.some(isDirectTaskId) || directSelected(selected) && (definition.name === 'watch_delivery' || !managedUsed)))
                                throw new Error(DIRECT_LIMIT);
                            const executeDirect = async (failure) => {
                                if (!routing)
                                    throw new Error(DIRECT_LIMIT);
                                signal?.throwIfAborted();
                                if (!currentScope())
                                    throw new Error('Direct Background launch cancelled because its session changed');
                                if (!spawning && isDirectTaskId(params?.id) && !routing.direct.owns(params.id)) {
                                    throw new Error(`Direct task ${params.id} is unavailable to this live session. Inspect it from its original foreground if still open.`);
                                }
                                if (spawning) {
                                    try {
                                        await routing.direct.preflight(context, signal, Boolean(failure));
                                    }
                                    catch (error) {
                                        signal?.throwIfAborted();
                                        if (currentScope() && error instanceof DirectPreflightFailure) {
                                            availability.direct = { status: 'unavailable', failure: error.failure };
                                        }
                                        if (!failure)
                                            throw error;
                                        throw new AggregateError([failure, error], `Managed startup failed before submission: ${failure.message}\nDirect refused: ${String(error)}`, { cause: failure });
                                    }
                                }
                                if (!currentScope())
                                    throw new Error('Direct Background launch cancelled because its session changed');
                                const fallback = failure?.failure;
                                const local = definition.name === 'bg_task' && spawning
                                    ? definitions.get(`bg_task_${params.action}`) : definition;
                                const result = await routing.direct.run(context, () => local.execute(id, params, signal, update, context), () => {
                                    signal?.throwIfAborted();
                                    if (!currentScope())
                                        throw new Error('Direct Background launch cancelled because its session changed');
                                    if (fallback && !canFallbackToDirect({ mode: selected, managedFailure: fallback, supportsDirect: true,
                                        directPreflight: 'passed', cancelled: signal?.aborted === true }))
                                        throw failure;
                                });
                                const launchedIds = result.details?.launched?.map((job) => job.id) ?? (result.details?.id ? [result.details.id] : []);
                                const decision = spawning ? { runtimeMode, ...(fallback && { fallback }) } : routing.direct.decision(params?.id);
                                if (spawning && currentScope() && launchedIds.length) {
                                    routing.direct.noteDecision(launchedIds, decision);
                                    backend = 'direct';
                                    lastFallback = fallback;
                                    availability.direct = { status: 'available' };
                                }
                                const reason = decision?.fallback?.message;
                                const owner = { kind: 'foreground-session', workspace: context.cwd, sessionId: context.sessionManager.getSessionId() };
                                return { ...result, details: { ...result.details, ...decision, executionMode: 'direct', owner, capabilities: DIRECT_CAPABILITIES, fallbackReason: reason },
                                    content: [...result.content, { type: 'text', text: `Backend: Direct · live foreground session ${owner.sessionId}${reason ? `\nAuto fallback: ${reason}` : ''}\n${DIRECT_LIMIT}` }] };
                            };
                            const launch = async () => {
                                if (routing && (spawning && selected === 'direct' || isDirectTaskId(params?.id) || listOrClear && directSelected(selected)))
                                    return executeDirect();
                                let result;
                                try {
                                    if (routing && list) {
                                        result = await mixedBackgroundList(pi, params ?? {}, context, routing.direct, signal);
                                        if (capturedGeneration !== generation || capturedScope !== adoptedScope) {
                                            throw new Error('Background list cancelled because its session changed');
                                        }
                                    }
                                    result ??= await requestBackgroundTool(pi, context, id, definition.name, params, definition.parameters, signal);
                                }
                                catch (error) {
                                    // The installer produces this error before any execution grant.
                                    // Results/exceptions from request/receipt handling never reach the fallback path.
                                    if (!routing || !spawning || !(error instanceof ManagedStartupFailure))
                                        throw error;
                                    if (currentScope())
                                        availability.managed = { status: 'unavailable', failure: error.failure };
                                    if (selected !== 'auto')
                                        throw error;
                                    if (params?.ssh || params?.shared?.ssh || params?.jobs?.some((job) => job.ssh))
                                        throw error;
                                    return executeDirect(error);
                                }
                                if (currentScope()) {
                                    managedUsed = true;
                                    if (spawning && result.details?.status === 'outcome_unknown') {
                                        const failure = result.details.failure ?? { reason: 'outcome-unknown', stage: 'launch-receipt', admission: 'unknown',
                                            message: result.content?.find((part) => part.type === 'text')?.text ?? 'Background launch outcome is unknown.' };
                                        availability.managed = { status: 'unavailable', failure };
                                    }
                                    else if (spawning && !result.isError) {
                                        availability.managed = { status: 'available' };
                                        if (result.details?.id || result.details?.launched?.length) {
                                            backend = 'managed';
                                            lastFallback = undefined;
                                        }
                                    }
                                }
                                if (!routing)
                                    return result;
                                const owner = result.details?.backgroundOwnership?.owner;
                                return { ...result, details: { ...result.details, executionMode: 'managed', ...(owner && { owner }), ...(spawning && { runtimeMode }),
                                        ...(result.details?.status !== 'outcome_unknown' && { capabilities: { callbacks: true, durableWaits: true, assignmentContinuation: true } }) } };
                            };
                            const result = spawning ? await observeNavigatorLaunch(context, 'background-tasks', id, params?.name || 'Background task launch', launch) : await launch();
                            if (ctx === context && generation === capturedGeneration && adoptedScope === capturedScope)
                                rememberOwnership(result.details?.backgroundOwnership, context);
                            if (result.details?.executionMode !== 'direct' && result.details?.status !== 'outcome_unknown')
                                await host.reconcileNow().catch(() => undefined);
                            return result;
                        } });
                };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
        } });
    registerObservedWaitClient(proxy, host);
    const ui = {
        onOpen: () => { if (!directSelected())
            activate(); },
        rows: () => legacyRows,
        prepareDetail(id, options) {
            const lines = options?.logTailLines ?? 40, key = `${id}:${lines}`;
            const durable = Boolean(cachedTask(id)), cache = durable ? logs : details;
            const version = generation;
            if (cache.has(key))
                return;
            cache.set(key, null);
            void request(durable ? '__background_log' : '__background_detail', { id, lines }).then(value => { if (version === generation) {
                cache.set(key, value);
                notify();
            } }, () => { if (version === generation)
                cache.delete(key); });
        },
        detail(id, now, options) { return details.get(`${id}:${options?.logTailLines ?? 40}`) ?? null; },
        close(id) { if (cachedTask(id)?.readOnly)
            return { action: 'not-closable', providerId: 'background-tasks', id }; void request('__background_action', { id, action: rows.find(row => row.id === id)?.active || legacyRows.find(row => row.id === id)?.status === 'running' ? 'stop' : 'dismiss' }).then(() => reconcile()).catch(() => undefined); return { action: 'requested', providerId: 'background-tasks', id }; }
    };
    return { host, proxy, ui, directSelected };
}
