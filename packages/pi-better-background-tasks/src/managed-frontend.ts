import type { ManagedBackgroundNavigator } from './navigator-provider.js';
import { randomUUID } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Type } from 'typebox';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { requestBackgroundTool } from './managed-client.js';
import { onBackgroundObservation } from './work-observation.js';
import { getCallbackBatcher } from './shared-callback-batcher.js';
import { registerObservedWaitClient } from "./observed-wait-client.js";
import type { ObservedWaitHost } from "./observed-waits.js";
import { observeNavigatorLaunch, type NavigatorChange } from './shared-navigator.ts';
import { ciObservationRevision, requestCiRecoveryWake, supervisorConsultTool, supervisorOutcome, supervisorRecoveryType } from './ci-observation.js';
import { reserveGroupedWaitWake } from './goal-wait.js';
import { DIRECT_CAPABILITIES, DIRECT_LIMIT, DirectPreflightFailure, type DirectBackgroundFrontend } from './direct-frontend.js';
import { canFallbackToDirect, RUNTIME_MODE_STATUS_REQUEST, type RuntimeAvailability,
    type RuntimeFailure, type RuntimeModeStatusRequest } from './shared-runtime-mode.ts';
import { supervisorFeatureEnabled, waitForProfile, type foregroundProfile } from './shared-runtime-profile.ts';
import { isDirectTaskId } from './registry.js';
import { backgroundWireSchema, mixedBackgroundList } from './tools.js';

function completionIds(entry: ReturnType<ExtensionContext['sessionManager']['getBranch']>[number]): readonly unknown[] {
    const message = entry?.type === 'custom_message' ? entry
        : entry?.type === 'message' && entry.message?.role === 'custom' ? entry.message : undefined;
    const ids = (message?.details as { completionEventIds?: unknown } | undefined)?.completionEventIds;
    return message?.customType === 'background-completion-batch' && Array.isArray(ids) ? ids : [];
}

// Pi's sendMessage can return while the batch is still queued. Even message_end
// runs before the session writer appends the entry. Check the branch on the next
// event-loop turn, sharing the saved transcript delta across the whole batch.
function completionReceipts(pi: ExtensionAPI, current: () => ExtensionContext | undefined) {
    type Pending = { id: string; start: number; active(entryId: string): boolean; finish(): void };
    const waiting = new Map<string, Pending>();
    let scheduled: NodeJS.Immediate | undefined;
    let retry: NodeJS.Timeout | undefined;
    let attempts = 0;
    let checking = false, dirty = false;
    async function check() {
        const ctx = current();
        if (!ctx || !waiting.size) return;
        const matches = new Map<string, string>();
        for (const entry of ctx.sessionManager.getBranch()) {
            for (const id of completionIds(entry)) if (typeof id === 'string' && waiting.has(id)) matches.set(id, entry.id);
        }
        const candidates = [...waiting.values()].filter(item => matches.has(item.id));
        if (!candidates.length) return;
        const file = ctx.sessionManager.getSessionFile?.();
        const saved = new Set<string>();
        if (file) {
            const start = Math.min(...candidates.map(item => item.start));
            const input = createReadStream(file, { start });
            try {
                for await (const line of createInterface({ input, crlfDelay: Infinity })) {
                    if (!line.includes('background-completion-batch')) continue;
                    let entry;
                    try { entry = JSON.parse(line); } catch { continue; }
                    for (const id of completionIds(entry)) {
                        if (typeof id === 'string' && matches.get(id) === entry.id) saved.add(id);
                    }
                    if (saved.size === candidates.length) break;
                }
            } finally { input.destroy(); }
        }
        for (const item of candidates) {
            if (waiting.get(item.id) !== item || (file && !saved.has(item.id)) || !item.active(matches.get(item.id)!)) continue;
            waiting.delete(item.id);
            item.finish();
        }
        return candidates.some(item => waiting.get(item.id) === item);
    }
    function schedule() {
        if (!waiting.size || scheduled) return;
        if (checking) { dirty = true; return; }
        scheduled = setImmediate(async () => {
            scheduled = undefined;
            checking = true;
            let incomplete = true;
            try { incomplete = !!(await check()); } catch { /* The session writer may still be flushing. */ }
            checking = false;
            if (dirty) { dirty = false; schedule(); }
            else if (waiting.size && incomplete && !retry && attempts < 5) {
                retry = setTimeout(() => { retry = undefined; schedule(); }, 100 * 2 ** attempts++);
                retry.unref();
            }
        });
    }
    pi.on?.('message_end', event => {
        if (event.message.role === 'custom' && event.message.customType === 'background-completion-batch') schedule();
    });
    pi.on?.('agent_settled', schedule);
    return {
        wait(item: Pending) { waiting.set(item.id, item); attempts = 0; schedule(); },
        recheck: schedule,
        clear() {
            waiting.clear(); clearImmediate(scheduled); clearTimeout(retry);
            scheduled = retry = undefined; dirty = false;
        },
    };
}

/** Native transcript delivery and cached UI projections; no coordinator or supervisor. */
export function createManagedBackgroundFrontend(pi: ExtensionAPI, routing?: { direct: DirectBackgroundFrontend; profile?: ReturnType<typeof foregroundProfile> }) {
    let directAvailability: RuntimeAvailability = { status: 'untested' };
    const profile = routing?.profile;
    const selection = () => profile?.modes.backgroundTasks
        ?? { requestedMode: 'managed', effectiveMode: 'managed', source: 'default' } as const;
    const directSelected = () => !profile?.restartRequired('backgroundTasks')
        && (selection().effectiveMode === 'direct' || profile?.snapshot().backends.backgroundTasks === 'direct');
    const embeddedSelected = () => profile?.snapshot().backends.backgroundTasks === 'embedded';
    const managedSelected = () => !profile || profile.snapshot().backends.backgroundTasks === 'managed' || embeddedSelected();
    const resetAvailability = () => { directAvailability = { status: 'untested' }; };
    const stopStatus = profile && pi.events?.on?.(RUNTIME_MODE_STATUS_REQUEST, (payload: unknown) => {
        const request = payload as RuntimeModeStatusRequest | undefined;
        if (typeof request?.reply !== 'function') return;
        const status = profile.status('backgroundTasks');
        if (directAvailability.status !== 'untested') status.backends.direct.availability = directAvailability;
        request.reply(status);
    });
    const definitions = new Map<string, any>();
    const managedOnly = new Set(['wait_for_operations', 'acknowledge_operation_result', 'bg_task_wait_cancel', 'bg_task_wait_list', 'watch_delivery']);
    const managedRegistrations: Array<() => void> = [];
    const supervisorEnabled = supervisorFeatureEnabled();
    let ctx: ExtensionContext | undefined, generation = 0, refresh: Promise<void> | undefined, dirty=false;
    const confirmations = completionReceipts(pi, () => ctx);
    type DetailVersion = { revision: string | undefined; generation: number };
    type CachedDetail = { revision: string | undefined; value: any };
    let rows: any[] = [], legacyRows: any[] = [];
    const details = new Map<string, CachedDetail>(), logs = new Map<string, CachedDetail>();
    let observationRevision = 0;
    let snapshotRevision: string | undefined;
    let detailRevisions: Record<string, string> | undefined;
    let selectedDetail: { id: string; lines?: number } | undefined;
    const detailReads = new Map<string, DetailVersion>();
    let pendingAttention = new Set<string>();
    const retainedTasks = new Map<string, any>();
    const cachedTask = (id: string) => rows.find(row => row.id === id) ?? retainedTasks.get(id);
    let adoptedScope: string | undefined;
    let observing = false;
    let requestedNavigatorObservation = false;
    const scopeOf = (context: ExtensionContext) => JSON.stringify([context.cwd, context.sessionManager.getSessionId()]);
    type Session = ExtensionContext['sessionManager'];
    let branchIndex: { manager: Session; leaf: string | null; ids: Set<string> } | undefined;
    const onBranch = (manager: Session, id: string) => {
        // Older hosts without a leaf cursor need a fresh membership check.
        if (typeof manager.getLeafId !== 'function') return manager.getBranch().some(entry => entry.id === id);
        const leaf = manager.getLeafId();
        if (branchIndex?.manager !== manager || branchIndex.leaf !== leaf) {
            const entry = manager.getLeafEntry?.();
            if (branchIndex?.manager === manager && entry && entry.id === leaf && entry.parentId === branchIndex.leaf) {
                branchIndex.ids.add(entry.id);
                branchIndex.leaf = leaf;
            } else {
                branchIndex = { manager, leaf, ids: new Set(manager.getBranch().map(entry => entry.id)) };
            }
        }
        return branchIndex.ids.has(id);
    };
    const ownership = new Map<string, { operationId: string; owner: { kind: string; sessionId: string; workspace: string } }>();
    const adoptContext = (context: ExtensionContext) => {
        const scope = scopeOf(context);
        if (adoptedScope !== undefined && adoptedScope !== scope) {
            confirmations.clear(); queued.clear();
            branchIndex = undefined;
            ownership.clear(); rows = []; legacyRows = []; details.clear(); logs.clear(); detailReads.clear(); retainedTasks.clear(); generation++;
            snapshotRevision = undefined;
            detailRevisions = undefined;
            pendingAttention.clear();
            resetAvailability();
        }
        ctx = context; adoptedScope = scope;
    };
    const rememberOwnership = (proof: any, context: ExtensionContext) => {
        if (!proof || typeof proof.id !== 'string' || typeof proof.operationId !== 'string'
            || proof.owner?.kind !== 'parent-session' || proof.owner.workspace !== context.cwd
            || proof.owner.sessionId !== context.sessionManager.getSessionId()) return;
        ownership.delete(proof.id); ownership.set(proof.id, proof);
        if (ownership.size > 256) ownership.delete(ownership.keys().next().value!);
    };
    const queued = new Set<string>(), listeners = new Set<(change: NavigatorChange) => void>();
    const traceSeen = new Set<string>();
    const trace = (stage: string, facts: Record<string, unknown> = {}) => {
        if (process.env.PI_BG_OBSERVED_WAITS_DEBUG !== '1') return;
        const full = JSON.stringify({ stage, sessionId: ctx?.sessionManager.getSessionId(), ...facts });
        const line = full.length <= 4096 ? full : JSON.stringify({ stage, truncated: true });
        if (traceSeen.has(line) || traceSeen.size >= 128) return;
        const output = traceSeen.size === 127 ? JSON.stringify({ stage: 'capture-limit', limit: 128 }) : line;
        traceSeen.add(line);
        try { console.error('[background-handoff-frontend]', output); } catch { /* diagnostics never own delivery */ }
    };
    const active = (origin: any, branch?: string | null) => Boolean(ctx && origin.cwd === ctx.cwd && origin.sessionId === ctx.sessionManager.getSessionId()
        && (!branch || onBranch(ctx.sessionManager, branch)));
    const request = (tool: string, params: any) => {
        if (!ctx)
            throw new Error('Native Background session unavailable');
        return requestBackgroundTool(pi, ctx, randomUUID(), tool, params);
    };
    const notify = (change: Omit<NavigatorChange, 'workspace' | 'sessionId'>) => {
        if (!ctx) return;
        const scoped = { ...change, workspace: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() };
        for (const listener of listeners) {
            try { listener(scoped); } catch { /* view publication cannot interrupt delivery */ }
        }
    };
    const publishSnapshot = (snapshot: any) => {
        const revisionChanged = snapshot.revision !== undefined && snapshot.revision !== snapshotRevision;
        snapshotRevision = snapshot.revision;
        const previousDetailRevisions = detailRevisions;
        detailRevisions = snapshot.detailRevisions;
        const previous = new Map([...rows, ...legacyRows].map(row => [row.id, row]));
        const nextRows = (snapshot.tasks ?? []).filter((task: any) => !task.callbackPending);
        const nextLegacyRows = snapshot.legacyRows ?? [];
        const next = [...nextRows, ...nextLegacyRows];
        const changed = new Map<string, any>();
        for (const row of next) {
            if (JSON.stringify(previous.get(row.id)) !== JSON.stringify(row)) changed.set(row.id, row);
            previous.delete(row.id);
        }
        for (const [id, row] of previous) changed.set(id, row);
        const view = selectedDetail;
        if (view?.lines !== undefined && !changed.has(view.id)) {
            // Scope revisions from older hosts cannot say which task appended output.
            const selectedRevision = detailRevisions?.[view.id];
            const detailChanged = selectedRevision === undefined ? revisionChanged : selectedRevision !== previousDetailRevisions?.[view.id];
            if (detailChanged && next.some(row => row.id === view.id)) loadDetail(view.id, view.lines);
        }
        if (!changed.size && rows.every((row, index) => row.id === nextRows[index]?.id)
            && legacyRows.every((row, index) => row.id === nextLegacyRows[index]?.id)) return;
        rows = nextRows;
        legacyRows = nextLegacyRows;
        const revision = `background:${snapshot.revision ?? ''}:${++observationRevision}`;
        for (const [id, row] of changed) {
            for (const cache of [details, logs, detailReads]) for (const key of cache.keys()) {
                if (key.startsWith(`${id}:`)) cache.delete(key);
            }
            const branchId = row.parentRecipient ? row.parentRecipient.branchId : row.owner?.branchId ?? row.branchId;
            notify({ id, revision, branchId });
            if (selectedDetail?.id === id && selectedDetail.lines !== undefined && !previous.has(id)) {
                ui.prepareDetail(id, { logTailLines: selectedDetail.lines });
            }
        }
    };
    let handoffRetry: ReturnType<typeof setTimeout> | undefined;
    let attentionRetry: ReturnType<typeof setTimeout> | undefined;
    let retryAt = Infinity;
    const scheduleHandoffPoll = (delayMs: number) => {
        if (!ctx || retryAt <= Date.now() + delayMs) return;
        clearTimeout(handoffRetry);
        retryAt = Date.now() + delayMs;
        // Poll again before attempting delivery: the task or its recipient may have changed.
        handoffRetry = setTimeout(() => {
            handoffRetry = undefined; retryAt = Infinity;
            if (ctx) void reconcile().catch(() => undefined);
        }, delayMs);
        handoffRetry.unref();
    };
    const waitForAttentionIdle = () => {
        if (attentionRetry) return;
        attentionRetry = setTimeout(() => {
            attentionRetry = undefined;
            if (!ctx || !pendingAttention.size) return;
            if (!ctx.isIdle()) { waitForAttentionIdle(); return; }
            void reconcile().catch(() => undefined);
        }, 1000);
        attentionRetry.unref();
    };
    const reconcile = () => {
        if (!ctx || !managedSelected())
            return Promise.resolve();
        if (refresh) {dirty=true;return refresh;}
        dirty=false;
        const captured = ctx, version = generation;
        refresh = (async () => {
            const rechecking = pendingAttention.size && captured.isIdle() ? pendingAttention : undefined;
            trace('poll-start');
            const snapshot = await request('__background_poll', { knownActiveIds: rows.filter(row => row.active).map(row => row.id).slice(0, 200) });
            trace('poll-received', { stale: version !== generation, total: snapshot.deliveries?.length ?? 0, deliveries: (snapshot.deliveries ?? []).slice(0, 8).map((item: any) => ({ taskId: item.notification.taskId, receiptId: item.receiptId })) });
            if (version !== generation || adoptedScope !== scopeOf(captured))
                return;
            if (Number.isFinite(snapshot.retryAfterMs)) scheduleHandoffPoll(snapshot.retryAfterMs);
            if (snapshot.recoveryPending === true) dirty = true;
            // A rebuilding snapshot is not evidence that visible tasks vanished.
            if (snapshot.status !== 'rebuilding' && snapshot.status !== 'degraded') {
                // Older servers include compact callback pointers in the task list.
                publishSnapshot(snapshot);
                // Detail remains inspectable while Navigator retains a terminal row.
                for (const task of rows) {
                    retainedTasks.delete(task.id); retainedTasks.set(task.id, task);
                    if (retainedTasks.size > 256) retainedTasks.delete(retainedTasks.keys().next().value!);
                }
            }
            const deferredAttention = new Set<string>();
            for (const item of snapshot.deliveries ?? []) {
                if (queued.has(item.token))
                    continue;
                const n = item.notification;
                const type = n.event?.customType;
                const recovery = type === supervisorRecoveryType;
                if (recovery && !supervisorEnabled) continue;
                const recoveryProof = () => captured.sessionManager.getBranch().some((entry: any) => {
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
                const receipt = (delivered: boolean, reason?: string) => {
                    trace('handoff', { ...facts, delivered, reason: reason?.slice(0, 256) });
                    void requestBackgroundTool(pi, captured, randomUUID(), '__background_receipt', { token: item.token, delivered, reason })
                    .then(() => trace('receipt-return', facts), error => trace('receipt-error', { ...facts, error: String(error).slice(0, 256) }))
                    .finally(() => {queued.delete(item.token);if(ctx===captured)void reconcile().catch(()=>undefined);});
                };
                const hasProof = () => recovery ? recoveryProof() : captured.sessionManager.getBranch().some((entry: any) => {
                    const message = entry.type === 'custom_message' ? entry : entry.message;
                    return n.urgent ? message?.customType===n.event.customType&&message.details?.urgentEventId===item.receiptId : completionIds(entry).includes(item.receiptId);
                });
                const proof = hasProof();
                if (proof && n.urgent) {
                    receipt(true);
                    continue;
                }
                trace('queue', { ...facts, urgent: n.urgent === true, recipientActive: active(n.origin, n.branchId) });
                if (n.urgent) {
                    const retry = () => { queued.delete(item.token); if (version === generation) scheduleHandoffPoll(1000); };
                    const deliver = (wake?: () => boolean) => {
                        if (recovery && (version !== generation || !wake?.())) { retry(); return; }
                        const handoff = getCallbackBatcher(pi).deliverUrgent({ ...n.event, receiptId: item.receiptId,
                            getSuppressionReason: () => {
                                if (!active(n.origin, n.branchId)) return 'The originating session or branch is no longer active';
                                if (recovery && (typeof n.settingRevision !== 'string' || ciObservationRevision(captured.sessionManager.getSessionId()) !== n.settingRevision || supervisorOutcome(captured.sessionManager.getBranch())?.id !== n.outcomeId
                                    || !captured.isIdle() || Date.now() >= n.validUntil || !wake?.())) return 'CI recovery needs fresh settings, Outcome, or remote evidence';
                            },
                            onDelivered: () => { if (!recovery || recoveryProof()) receipt(true); else retry(); },
                            onSuppressed: reason => receipt(false, reason) });
                        void Promise.resolve(handoff).then(ok => { if (!ok) retry(); }, retry);
                    };
                    // A workflow can asynchronously check its gate. Ordinary
                    // completions and the foreground refresh must not wait on it.
                    if (recovery) void requestCiRecoveryWake(pi, captured, n.branchId, n.validUntil).then(deliver).catch(retry);
                    else deliver();
                    continue;
                }
                const file = captured.sessionManager.getSessionFile?.();
                let start = 0;
                if (file && !proof) {
                    try { start = statSync(file, { throwIfNoEntry: false })?.size ?? 0; } catch { /* retry from the start */ }
                }
                const recipientActive = () => active(n.origin, n.branchId) && (!n.grouped?.goalAnchor || onBranch(captured.sessionManager, n.grouped.goalAnchor));
                const confirm = () => {
                    if (!recipientActive()) {
                        receipt(false, 'Recipient changed during delivery'); return;
                    }
                    confirmations.wait({ id: item.receiptId, start, active: entryId => active(n.origin, n.branchId)
                            && (!file || (file === ctx?.sessionManager.getSessionFile() && onBranch(ctx.sessionManager, entryId))),
                        finish: () => receipt(true) });
                };
                if (proof) { confirm(); continue; }
                let uncertain = false;
                // A task can occur in a later wait generation. Its earlier
                // completion is never proof that the later event was handed off.
                getCallbackBatcher(pi).enqueue({ ...n.event, source: 'background-task', id: n.grouped ? item.receiptId : n.taskId, label: n.taskId,
                    ...(n.grouped ? { inspectId: n.taskId } : {}),
                    status: n.waitId ? `${n.status}; wait ${n.waitId}${n.grouped ? ` generation ${n.generation}` : ''} ready` : n.status,
                    detailTool: 'bg_task_status', outcome: n.outcome, callback: true, receiptId: item.receiptId,
                    ...(n.grouped ? {
                        triggerTurn: () => !uncertain && n.grouped.wake && !embeddedSelected() && reserveGroupedWaitWake(pi, captured, n, n.grouped),
                        onUncertainHandoff: () => { uncertain = true; },
                        isDelivered: () => {
                            if (!uncertain || !recipientActive() || !hasProof()) return false;
                            confirm();
                            return true;
                        },
                    } : {}),
                    getSuppressionReason: () => recipientActive() ? undefined : 'The originating session or branch is no longer active',
                    onDelivered: confirm, onSuppressed: (reason) => receipt(false, reason) });
            }
            pendingAttention = deferredAttention;
            if (pendingAttention.size) {
                if (captured.isIdle()) dirty = true;
                else waitForAttentionIdle();
            }
        })().catch(error => {
            trace('poll-error', { error: String(error).slice(0, 256) });
            if (version === generation && pendingAttention.size) waitForAttentionIdle();
            throw error;
        })
        .finally(() => { refresh = undefined;if(dirty&&ctx)void reconcile().catch(()=>undefined); });
        return refresh;
    };
    const activate = () => {
        if (observing || !ctx) return;
        observing = true;
        const version = generation;
        void reconcile().catch(() => { if (generation === version) observing = false; });
    };
    const host = {
        activateManagedTools() {
            if (!managedSelected()) return;
            if (!embeddedSelected()) for (const register of managedRegistrations.splice(0)) register();
            if (requestedNavigatorObservation) {
                requestedNavigatorObservation = false;
                activate();
            }
        },
        async reconcileNow() { await reconcile(); while (refresh) await refresh; },
        start(context: ExtensionContext, restore = true) {
            branchIndex = undefined;
            adoptContext(context); generation++; observing = false; requestedNavigatorObservation = false;
            confirmations.recheck();
            if (restore) activate();
        },
        noteParentContext(context: ExtensionContext) {
            branchIndex = undefined;
            adoptContext(context); generation++;
            // A queued token is not offered again when its branch becomes active.
            confirmations.recheck();
            if (managedSelected()) void reconcile().catch(() => undefined);
        },
        close() {
            confirmations.clear();
            clearTimeout(handoffRetry);
            clearTimeout(attentionRetry);
            handoffRetry = attentionRetry = undefined;
            retryAt = Infinity;
            observing = false;
            requestedNavigatorObservation = false;
            ctx = undefined;
            branchIndex = undefined;
            adoptedScope = undefined;
            generation++;
            rows = [];
            legacyRows = [];
            details.clear();
            logs.clear();
            detailReads.clear();
            snapshotRevision = undefined;
            detailRevisions = undefined;
            retainedTasks.clear();
            queued.clear();
            ownership.clear();
            pendingAttention.clear();
            resetAvailability();
            if (typeof stopStatus === 'function') stopStatus();
        },
        isParentOriginActive: active,
        onDurableTaskChange(listener: (change: NavigatorChange) => void) { listeners.add(listener); return () => listeners.delete(listener); },
        listDurableTasks(origin: any, _options: any = {}) { return active(origin) ? rows : []; },
        readDurableTask(origin: any, id: string) { const task = cachedTask(id); return active(origin, task?.parentRecipient?.branchId) ? task : undefined; },
        ownsDurableTask(id: string) { if (!ctx || adoptedScope !== scopeOf(ctx)) return false; return ownership.has(id) || rows.some(row => row.id === id && !row.readOnly); },
        readDurableTaskLog(origin: any, id: string, lines = 40) {
            if (!active(origin))
                return;
            const key = `${id}:${lines}`;
            return logs.get(key)?.value;
        },
        async stopDurableTask(origin: any, id: string) {
            if (!active(origin)) return;
            const result = await request('__background_stop', { id });
            await host.reconcileNow().catch(() => undefined);
            return result;
        },
        dismissDurableTask(origin: any, id: string) { if (!active(origin))
            return false; void request('__background_dismiss', { id }).then(() => reconcile()).catch(() => undefined); return false; },
    };
    registerObservedWaitClient(pi, host as unknown as ObservedWaitHost);
    const registerConsult = () => pi.registerTool({
        name: supervisorConsultTool, label: 'Consult Supervisor',
        description: 'Ask the daemon to diagnose an interrupted CI watcher owned by this session and Outcome. Shares automatic recovery and never launches or restarts a remote run. Any recommendation arrives once through the normal Background callback.',
        parameters: Type.Object({ id: Type.String({ description: 'Background watcher task ID' }) }),
        async execute(id, params, signal, _update, context) {
            if (!managedSelected()) throw new Error(DIRECT_LIMIT);
            adoptContext(context);
            const result = await requestBackgroundTool(pi, context, id, supervisorConsultTool, params, undefined, signal);
            await host.reconcileNow().catch(() => undefined);
            return result;
        },
    });
    if (supervisorEnabled) {
        if (profile) managedRegistrations.push(registerConsult);
        else registerConsult();
    }
    pi.events?.on?.('pi-better-background-tasks:managed-capability',(request:any)=>{if(ctx&&managedSelected()&&!embeddedSelected()&&typeof request?.accept==='function')request.accept({version:1,assignmentContinuation:1});});
    onBackgroundObservation(pi, () => { void reconcile().catch(() => undefined); });
    const proxy = new Proxy(pi, { get(target, key) {
            if (key === 'registerTool')
                return (definition: any) => {
                    definitions.set(definition.name, definition);
                    const register = () => target.registerTool({ ...definition, execute: async (id: string, params: any, signal?: AbortSignal, update?: unknown, context?: ExtensionContext) => {
                        if (!context)
                            throw new Error('Native Background context unavailable');
                        if (profile?.restartRequired('backgroundTasks')) throw profile.componentUnavailable('backgroundTasks');
                        adoptContext(context);
                        const capturedGeneration = generation, capturedScope = adoptedScope;
                        const runtimeMode = selection();
                        const currentScope = () => capturedGeneration === generation && capturedScope === adoptedScope;
                        const spawning = ['bg_task_spawn', 'bg_task_spawn_batch', 'bg_task_watch'].includes(definition.name)
                            || definition.name === 'bg_task' && ['spawn', 'watch'].includes(params?.action);
                        const actionWrapper = ['bg_task', 'bg_status'].includes(definition.name);
                        const list = definition.name === 'bg_task_list' || actionWrapper && params?.action === 'list';
                        const listOrClear = list || actionWrapper && params?.action === 'clear' && !params.id;
                        const sessionSelector = (ssh: unknown) => !!ssh && typeof ssh === 'object' && Object.hasOwn(ssh, 'session_id');
                        const sessionBatch = definition.name === 'bg_task_spawn_batch' && Array.isArray(params?.jobs)
                            && params.jobs.some((job: any) => sessionSelector(job?.ssh ?? params.shared?.ssh));
                        if (sessionBatch && !params.jobs.every((job: any) => sessionSelector(job?.ssh === undefined ? params.shared?.ssh : job.ssh))) {
                            throw new Error('Submit managed SSH jobs separately from local and host-based jobs.');
                        }
                        const rebind = definition.name === 'bg_task' && params?.action === 'rebind';
                        if (rebind && !isDirectTaskId(params?.id)) throw new Error('Rebind requires a managed SSH task ID.');
                        const sessionTask = sessionBatch || sessionSelector(params?.ssh) || rebind
                            || (!spawning && isDirectTaskId(params?.id) && routing?.direct.ownsSsh(params.id));
                        if (routing && managedOnly.has(definition.name) && params?.task_ids?.some(isDirectTaskId)) throw new Error(DIRECT_LIMIT);
                        const executeDirect = async (fallback?: RuntimeFailure) => {
                            if (!routing) throw new Error(DIRECT_LIMIT);
                            signal?.throwIfAborted();
                            if (!currentScope()) throw new Error('Direct Background launch cancelled because its session changed');
                            if (!spawning && isDirectTaskId(params?.id) && !routing.direct.owns(params.id)) {
                                throw new Error(`Direct task ${params.id} is unavailable to this live session. Inspect it from its original foreground if still open.`);
                            }
                            if (spawning || params?.action === 'rebind') {
                                try { await routing.direct.preflight(context, signal, Boolean(fallback)); }
                                catch (error) {
                                    signal?.throwIfAborted();
                                    if (currentScope() && error instanceof DirectPreflightFailure) {
                                        directAvailability = { status: 'unavailable', failure: error.failure };
                                    }
                                    if (!fallback) throw error;
                                    throw new Error(`Managed startup failed before submission: ${fallback.message}\nDirect refused: ${String(error)}`, { cause: error });
                                }
                            }
                            if (!currentScope()) throw new Error('Direct Background launch cancelled because its session changed');
                            const local = definition.name === 'bg_task' && spawning
                                ? definitions.get(`bg_task_${params.action}`) : definition;
                            const result = await routing.direct.run(context, () => local.execute(id, params, signal, update, context), () => {
                                signal?.throwIfAborted();
                                if (!currentScope()) throw new Error('Direct Background launch cancelled because its session changed');
                                if (fallback && !canFallbackToDirect({ mode: runtimeMode.effectiveMode, managedFailure: fallback, supportsDirect: true,
                                    directPreflight: 'passed', cancelled: signal?.aborted === true })) throw new Error(fallback.message);
                            }, sessionTask);
                            const launchedIds = result.details?.launched?.map((job: { id: string }) => job.id) ?? (result.details?.id ? [result.details.id] : []);
                            const decision = spawning ? { runtimeMode, ...(fallback && { fallback }) } : routing.direct.decision(params?.id);
                            if (spawning && currentScope() && launchedIds.length) {
                                routing.direct.noteDecision(launchedIds, decision!);
                                directAvailability = { status: 'available' };
                            }
                            if (sessionTask) return result;
                            const reason = decision?.fallback?.message;
                            const owner = { kind: 'foreground-session', workspace: context.cwd, sessionId: context.sessionManager.getSessionId() };
                            return { ...result, details: { ...result.details, ...decision, executionMode: 'direct', owner, capabilities: DIRECT_CAPABILITIES, fallbackReason: reason },
                                content: [...result.content, { type: 'text', text: `Backend: Direct · live foreground session ${owner.sessionId}${reason ? `\nAuto fallback: ${reason}` : ''}\n${DIRECT_LIMIT}` }] };
                        };
                        const launch = async () => {
                            // The authenticated master lives only in this foreground. Never forward its ID to the Server.
                            if (sessionTask) return executeDirect();
                            if (profile && listOrClear && !directSelected()) await waitForProfile(profile, signal);
                            if (!currentScope()) throw new Error('Background request cancelled because its session changed');
                            if (routing && list && directSelected()) return mixedBackgroundList(pi, params ?? {}, context, routing.direct, signal, true);
                            if (routing && (isDirectTaskId(params?.id) || listOrClear && directSelected())) return executeDirect();
                            if (spawning && profile) {
                                const startup = await waitForProfile(profile, signal);
                                if (!currentScope()) throw new Error('Background launch cancelled because its session changed');
                                const selected = startup.backends.backgroundTasks;
                                if (selected === 'direct') {
                                    const fallback = profile.status('backgroundTasks').fallback;
                                    if (fallback && (params?.ssh || params?.shared?.ssh || params?.jobs?.some((job: any) => job.ssh)))
                                        throw new Error(`Remote Background launch requires Managed execution. ${fallback.message}`);
                                    return executeDirect(fallback);
                                }
                                if (!selected) throw profile.componentUnavailable('backgroundTasks');
                            }
                            let result;
                            if (routing && list && managedSelected()) {
                                result = await mixedBackgroundList(pi, params ?? {}, context, routing.direct, signal);
                                if (!currentScope()) {
                                    throw new Error('Background list cancelled because its session changed');
                                }
                            }
                            const existingTask = !!profile && !spawning && !managedOnly.has(definition.name)
                                && (typeof params?.id === 'string' || !managedSelected());
                            result ??= await requestBackgroundTool(pi, context, id, definition.name, params, backgroundWireSchema(definition.parameters), signal, existingTask);
                            if (!routing) return result;
                            const owner = result.details?.backgroundOwnership?.owner;
                            const embedded = embeddedSelected() && result.details?.executionMode !== 'managed';
                            const content = embedded && spawning && result.details?.id ? result.content.map((item: { type: string; text?: string }) => item.type === 'text' && item.text ?
                                { ...item, text: item.text.replace('Register wait_for_operations when no independent work remains.', 'Keep Pi open for completion delivery.') } : item) : result.content;
                            return { ...result, content, details: { ...result.details, executionMode: embedded ? 'embedded' : 'managed', ...(owner && { owner }), ...(spawning && { runtimeMode }),
                                ...(result.details?.status !== 'outcome_unknown' && { capabilities: { callbacks: true, durableWaits: !embedded, assignmentContinuation: !embedded } }) } };
                        };
                        const result = spawning ? await observeNavigatorLaunch(context, 'background-tasks', id, params?.name || 'Background task launch', launch) : await launch();
                        if (ctx === context && generation === capturedGeneration && adoptedScope === capturedScope) rememberOwnership(result.details?.backgroundOwnership, context);
                        if (!sessionTask && result.details?.executionMode !== 'direct' && result.details?.status !== 'outcome_unknown') await host.reconcileNow().catch(() => undefined);
                        return result;
                    } });
                    if (profile && managedOnly.has(definition.name)) managedRegistrations.push(register);
                    else register();
                };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
        } });
    registerObservedWaitClient(proxy, host as unknown as ObservedWaitHost);
    const detailRevision = (id: string) => detailRevisions?.[id] ?? snapshotRevision;
    function loadDetail(id: string, lines: number) {
        const key = `${id}:${lines}`;
        const task = cachedTask(id);
        const cache = task ? logs : details;
        const revision = detailRevision(id);
        const prior = cache.get(key);
        const current = detailReads.get(key);
        if (prior && prior.revision === revision) return;
        if (current?.generation === generation && current.revision === revision) return;
        const requestedForSelection = selectedDetail?.id === id;
        const pending = { revision, generation };
        detailReads.set(key, pending);
        void request(task ? '__background_log' : '__background_detail', { id, lines }).then(value => {
            if (detailReads.get(key) !== pending) return;
            detailReads.delete(key);
            if (pending.generation !== generation || detailRevision(id) !== revision) return;
            cache.set(key, { revision, value });
            const visible = selectedDetail ? selectedDetail.id === id && selectedDetail.lines === lines : !requestedForSelection;
            if (visible && JSON.stringify(value) !== JSON.stringify(prior?.value)) {
                const branchId = task?.parentRecipient ? task.parentRecipient.branchId : task?.owner?.branchId
                    ?? legacyRows.find(row => row.id === id)?.branchId;
                notify({ id, branchId, view: 'detail', revision: `background-detail:${++observationRevision}` });
            }
        }, error => {
            if (detailReads.get(key) !== pending) return;
            detailReads.delete(key);
            if (pending.generation !== generation || detailRevision(id) !== revision) return;
            if (embeddedSelected() && ctx?.hasUI) ctx.ui.notify(`Background log unavailable for ${id}: ${String(error)}`, 'error');
        });
    }
    const ui: ManagedBackgroundNavigator = {
        onOpen: () => {
            if (managedSelected()) activate();
            else if (ctx && profile?.snapshot().managed.status === 'pending') requestedNavigatorObservation = true;
        },
        rows: () => legacyRows,
        cachedTask: (origin, id) => active(origin) ? cachedTask(id) : undefined,
        observeDetail(id) {
            const view = selectedDetail = { id };
            return () => { if (selectedDetail === view) selectedDetail = undefined; };
        },
        prepareDetail(id, options) {
            const lines = options?.logTailLines ?? 40;
            if (selectedDetail?.id === id) selectedDetail.lines = lines;
            loadDetail(id, lines);
        },
        detail(id, now, options) {
            return details.get(`${id}:${options?.logTailLines ?? 40}`)?.value ?? null;
        },
        close(id) {
            const row = cachedTask(id), providerId = 'background-tasks';
            if (row?.readOnly) return { action: 'not-closable', providerId, id };
            if (embeddedSelected()) {
                const context = ctx, version = generation;
                if (!context || !row) return { action: 'missing', providerId, id };
                if (!row.active) {
                    if (context.hasUI) context.ui.notify('Embedded Background retains terminal task evidence until it expires.', 'info');
                    return { action: 'not-closable', providerId, id };
                }
                const origin = { cwd: context.cwd, sessionId: context.sessionManager.getSessionId() };
                void host.stopDurableTask(origin, id).catch(error => {
                    if (version === generation && ctx?.hasUI) ctx.ui.notify(`Background stop failed for ${id}: ${String(error)}`, 'error');
                });
            } else {
                const stopping = row?.active || legacyRows.find(candidate => candidate.id === id)?.status === 'running';
                void request('__background_action', { id, action: stopping ? 'stop' : 'dismiss' }).then(() => reconcile()).catch(() => undefined);
            }
            return { action: 'requested', providerId, id };
        }
    };
    return { host, proxy, ui, directSelected, managedSelected, embeddedSelected };
}
