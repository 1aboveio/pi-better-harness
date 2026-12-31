import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
import { socketPathFor } from "./shared-work-client.mjs";
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { backgroundDigest, backgroundParametersDigest, canonicalSupervisorSessionFile } from './managed-authority.js';
import { readAdmissionStartToken, readProcessStartTokenFresh } from './process-identity.js';
import { currentForegroundSandboxPolicy, FOREGROUND_SANDBOX_POLICY_CHANNEL, readMirroredForegroundSandboxPolicy } from './sandbox.js';
import { backgroundListNeedsHistory, backgroundObservation, subscribeBackgroundObservation } from './work-observation.js';
import { supervisorConsultTool, supervisorOutcome } from './ci-observation.js';
import type { RuntimeFailure } from './shared-runtime-mode.ts';
import { isHostedRuntime, observedProfile, supervisorFeatureEnabled, verifyRuntimeOwner, waitForProfile } from './shared-runtime-profile.ts';
import { verifyExistingManagedOwner } from './shared-runtime-fallback-state.ts';
import { readManagedTaskOwner } from './managed-task-owner.ts';
import { isDefaultBackgroundList } from './list-schema.js';
import { formatObservedList } from './output.js';
const policyWatchers = new WeakMap<object, { listeners: Set<() => void>; off: unknown }>();
function watchForegroundSandboxPolicy(events: ExtensionAPI['events'], listener: () => void): () => void {
    let entry = policyWatchers.get(events);
    if (!entry) {
        const listeners = new Set<() => void>();
        const off = events.on(FOREGROUND_SANDBOX_POLICY_CHANNEL, () => {
            for (const notify of [...listeners]) notify();
        });
        entry = { listeners, off };
        policyWatchers.set(events, entry);
    }
    entry.listeners.add(listener);
    return () => {
        const current = policyWatchers.get(events);
        if (!current) return;
        current.listeners.delete(listener);
        if (current.listeners.size === 0) {
            policyWatchers.delete(events);
            if (typeof current.off === 'function') current.off();
        }
    };
}
/** Native host proof carries scope and captured policy. Watch evidence can reference the native session file. */
export async function requestBackgroundTool(pi: ExtensionAPI, ctx: ExtensionContext, key: string, tool: string, params: unknown, parameters?: unknown, signal?: AbortSignal, existingTask = false): Promise<any> {
    if (signal?.aborted)
        throw new Error('Background request cancelled before admission');
    const input = params && typeof params === 'object' ? params as Record<string, unknown> : {};
    const spawning = ['bg_task_spawn', 'bg_task_spawn_batch', 'bg_task_watch'].includes(tool)
        || tool === 'bg_task' && (input.action === 'spawn' || input.action === 'watch');
    const list = tool === 'bg_task_list' || (['bg_task', 'bg_status'].includes(tool) && input.action === 'list');
    const agentDir = getAgentDir();
    const profile = isHostedRuntime(pi.events) ? undefined : observedProfile(agentDir);
    if (profile?.restartRequired('backgroundTasks')) throw profile.componentUnavailable('backgroundTasks');
    const startup = profile && await waitForProfile(profile, signal);
    const selectedEmbedded = startup?.backends.backgroundTasks === 'embedded' ? profile?.embedded() : undefined;
    if (startup && !selectedEmbedded && !existingTask && (startup.managed.status !== 'available' || startup.backends.backgroundTasks !== 'managed')) {
        throw startup.backends.backgroundTasks === 'direct' ? new Error('Background Tasks use Direct in this process.') : profile!.componentUnavailable('backgroundTasks');
    }
    const hostedRead = !existingTask && selectedEmbedded && isDefaultBackgroundList(tool, params);
    if (!existingTask && list && backgroundListNeedsHistory(input)) {
        // The root history index is shared. Wait on its read plane before acquiring
        // a grant or entering the serialized tool queue, even for an all-session list.
        const snapshot = await backgroundObservation(pi, ctx, true, false, { limit: 1 }, { timeoutMs: 60000, signal });
        if (snapshot.status !== 'ready')
            throw new Error(snapshot.reason ?? `Background history is ${snapshot.status}`);
    } else if (!existingTask && !hostedRead) {
        await backgroundObservation(pi, ctx);
    }
    signal?.throwIfAborted();
    const frozenOwner = startup?.managed.status === 'available' ? startup.managed.owner : undefined;
    const exactAction = ['bg_task', 'bg_status'].includes(tool) ? input.action : tool.replace(/^bg_task_/, '');
    const taskId = typeof input.id === 'string' && input.id.length > 0 &&
        (['status', 'log', 'stop'].includes(String(exactAction)) || ['__background_stop', '__background_log'].includes(tool)) ? input.id : undefined;
    const exact = existingTask && taskId !== undefined;
    // Resolve an exact ID before writing a grant. An unavailable or denied
    // request never selects another backend, and no request is replayed there.
    const legacyExact = selectedEmbedded && exact && !selectedEmbedded.hasBackgroundTask(input.id as string);
    let embedded = legacyExact || !selectedEmbedded ? undefined : profile!.embeddedRoute('background', { taskId, admission: spawning });
    const existingOwner = legacyExact || existingTask && !embedded && !frozenOwner
        ? await verifyExistingManagedOwner(agentDir, new URL('../runtime-client/src/runtime/', import.meta.url)) : undefined;
    signal?.throwIfAborted();
    const expectedSession = ctx.sessionManager.getSessionId();
    if (!expectedSession) throw new Error('Background tools require a native session identity');
    const expectedWorkspace = realpathSync(ctx.cwd);
    // An exact cross-backend request must match the task's launch receipt even
    // when this foreground has never seen the original daemon or its absence.
    const originalOwner = exact && existingOwner
        ? readManagedTaskOwner(existingOwner.agentDir, expectedWorkspace, expectedSession, ctx.sessionManager.getBranch(), input.id as string) : undefined;
    if (originalOwner && originalOwner.instanceId !== existingOwner?.instanceId)
        throw new Error('not_accepted: original Managed Background owner is unavailable');
    const root = embedded?.root ?? existingOwner?.agentDir ?? realpathSync(agentDir);
    const registration = embedded ? undefined : existingOwner ?? JSON.parse(readFileSync(join(root, 'server-registration-v1.json'), 'utf8'));
    if (!embedded && !existingOwner && (registration.version !== 1 || registration.agentDir !== root))
        throw new Error('Invalid runtime registration');
    const module = new URL('./shared-work-client.mjs', import.meta.url).href;
    const { connectWorkClient } = await import(module);
    if (embedded) embedded = profile!.embeddedRoute('background', { taskId, admission: spawning });
    const directory = join(root, 'background-tool-admission');
    const client = embedded?.connect() ?? await connectWorkClient(socketPathFor(registration.serverDir), root, ['runtime-background-execution-v1'], { signal, timeoutMs: 2500 });
    const id = randomUUID(), secret = randomBytes(32).toString('hex'), path = join(directory, `${id}.json`);
    let off: unknown;
    let requestError: unknown;
    const abort = () => client.close();
    signal?.addEventListener('abort', abort, { once: true });
    try {
        const hello = await client.ready;
        if (originalOwner && hello.instanceId !== originalOwner.instanceId)
            throw new Error('Managed Background owner changed before submission');
        if (!embedded) verifyRuntimeOwner(existingOwner ?? frozenOwner, registration.serverDir, hello.instanceId, hello.build?.contentId);
        else if (hello.instanceId !== embedded.instanceId || !hello.capabilities?.includes('runtime-shared-background-v1'))
            throw new Error('Unverified Embedded Background connection');
        const projectedList = hostedRead && hello.capabilities?.includes('runtime-background-list-projection-v1');
        const implicitProjection = hostedRead && hello.capabilities?.includes('runtime-shared-background-read-v1');
        if (hostedRead && !projectedList && !implicitProjection) await backgroundObservation(pi, ctx);
        // Register the existing scoped read subscription before taking the native
        // poll snapshot. Its future publications wake delivery and view updates.
        if (tool === '__background_poll') await subscribeBackgroundObservation(pi, ctx).catch(() => undefined);
        signal?.throwIfAborted();
        if (embedded && profile!.embeddedRoute('background', { taskId, admission: spawning }) !== embedded)
            throw new Error('not_accepted: Embedded route changed before submission');
        const branch = ctx.sessionManager.getBranch();
        const branchIds = branch.map(entry => entry.id).filter((value): value is string => typeof value === 'string');
        const sessionId = ctx.sessionManager.getSessionId(), workspace = realpathSync(ctx.cwd);
        if (sessionId !== expectedSession || workspace !== expectedWorkspace || originalOwner && !branchIds.includes(originalOwner.entryId))
            throw new Error('not_accepted: Background owner session or branch changed before submission');
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || !isPrivateRuntimePath(directory, stat))
            throw new Error('Unsafe Background admission directory');
        const policy = currentForegroundSandboxPolicy(pi);
        const version = hello.capabilities?.includes("runtime-background-admission-v2") ? 2 : 1;
        const start = version === 2 ? readAdmissionStartToken(process.pid) : readProcessStartTokenFresh(process.pid);
        const supervisorEnabled = supervisorFeatureEnabled();
        const outcome = supervisorEnabled && ['bg_task_spawn', 'bg_task_watch', 'bg_task', '__background_poll', '__background_receipt', 'watch_delivery', supervisorConsultTool].includes(tool)
            ? supervisorOutcome(branch) : undefined;
        const projectTrusted = ctx.isProjectTrusted();
        const record = { version, id, secretHash: createHash('sha256').update(secret).digest('hex'), instanceId: hello.instanceId,
            owner: { kind: 'parent-session', sessionId, workspace }, branchIds, projectTrusted,
            pid: process.pid, start, key, tool, params, parametersDigest: parameters === undefined ? undefined : backgroundParametersDigest(parameters), policy,
            supervisorOutcome: outcome, supervisorOutcomeAt: tool === 'watch_delivery' && outcome
                ? branch.find(entry => entry.id === outcome.id)?.timestamp : undefined,
            supervisorSessionFile: supervisorEnabled && tool === 'watch_delivery' && projectTrusted
                ? canonicalSupervisorSessionFile(ctx.sessionManager.getSessionFile()) : undefined };
        const staged = `${path}.tmp`;
        writeFileSync(staged, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
        renameSync(staged, path);
        const policyDigest = backgroundDigest(policy ?? null);
        off = watchForegroundSandboxPolicy(pi.events, () => {
            try {
                if (backgroundDigest(readMirroredForegroundSandboxPolicy(pi) ?? null) !== policyDigest)
                    rmSync(path, { force: true });
            }
            catch {
                rmSync(path, { force: true });
            }
        });
        signal?.throwIfAborted();
        const result = await client.request('runtime_background_tool', {
            authority: { id, secret }, ...(projectedList && { projection: 'background-list-v1' }),
        }, { trackLaunchOutcome: spawning });
        if (projectedList || implicitProjection) {
            if (!Array.isArray(result.backgroundList?.rows)) throw new Error('Invalid Embedded Background list response');
            if (ctx.sessionManager.getSessionId() !== sessionId || realpathSync(ctx.cwd) !== workspace) throw new Error('Background list cancelled because its session changed');
            const text = formatObservedList({ origin: { cwd: workspace, sessionId } }, result.backgroundList);
            return { content: [{ type: 'text', text }] };
        }
        return legacyExact ? { ...result, details: { ...result.details, executionMode: 'managed' } } : result;
    }
    catch (error) {
        requestError = error;
        if ((error as NodeJS.ErrnoException)?.code !== 'LAUNCH_OUTCOME_UNKNOWN') throw error;
        const failure: RuntimeFailure = { reason: 'outcome-unknown', stage: 'launch-receipt', admission: 'unknown', message: (error as Error).message };
        return { isError: true, details: { status: 'outcome_unknown', failure }, content: [{ type: 'text',
            text: 'Background launch receipt unavailable. Inspect this session’s tasks before retrying. The command may already be running.' }] };
    }
    finally {
        if (typeof off === 'function')
            off();
        signal?.removeEventListener('abort', abort);
        client.close();
        try { rmSync(path, { force: true }); }
        catch (cleanupError) {
            if (requestError) throw new AggregateError([requestError, cleanupError], 'Cannot remove the Background launch grant. Inspect task status before retrying.', { cause: requestError });
            throw cleanupError;
        }
    }
}
