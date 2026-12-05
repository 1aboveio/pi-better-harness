import { describe, it, expect, vi, beforeEach } from 'vitest';
const fixture = vi.hoisted(() => ({ request: vi.fn(), history: vi.fn(), enqueue: vi.fn(), urgent: vi.fn(), observe: undefined as undefined | (() => void) }));
vi.mock('./managed-client.js', () => ({ requestBackgroundTool: fixture.request }));
vi.mock('./work-observation.js', () => ({ backgroundObservation: fixture.history, onBackgroundObservation: (_pi: unknown, callback: () => void) => { fixture.observe = callback; return () => { }; } }));
vi.mock('./shared-callback-batcher.js', () => ({ getCallbackBatcher: () => ({ enqueue: fixture.enqueue,deliverUrgent:fixture.urgent }) }));
import { createManagedBackgroundFrontend } from './managed-frontend.js';
import { ManagedStartupFailure } from './execution-mode.js';
import { DirectPreflightFailure } from './direct-frontend.js';
import { resolveRuntimeMode, RUNTIME_MODE_STATUS_REQUEST, type RuntimeModeStatus } from './shared-runtime-mode.ts';
import { createBackgroundTasksNavigator } from './navigator-provider.js';
import { NAVIGATOR_PANEL_WIDGET_KEY, setNavigatorPanel } from './shared-navigator-panels.ts';
import { rowCursorKey } from './shared-log-utils.js';
const context = (branch: any[] = []) => ({ cwd: '/workspace', isIdle: () => true, sessionManager: { getSessionId: () => 'native', getBranch: () => branch } } as any);
beforeEach(() => { fixture.request.mockReset(); fixture.history.mockReset(); fixture.enqueue.mockReset();fixture.urgent.mockReset(); fixture.observe = undefined; });

it('shares one sorted, filtered, byte-bounded page across all three list aliases', async () => {
    const ctx = context();
    const origin = { cwd: ctx.cwd, sessionId: 'native' };
    const record = (id: string, startedAt: number, status = 'failed') => ({
        id, startedAt, status, kind: 'process', callbackOrigin: origin, name: '界'.repeat(120),
    });
    const resource = 'fixture:all:failed';
    const managedRows = [record('bgs_recent', 5), record('bgs_older', 2)];
    fixture.history.mockImplementation(async (_pi, _ctx, _history, _all, { limit, cursor }) => {
        const anchor = rowCursorKey(cursor, resource);
        const remaining = managedRows.filter(row => !anchor || row.startedAt < anchor.time);
        return { status: 'ready', backgroundIndex: {
            records: remaining.slice(0, limit).map(meta => ({ id: meta.id, found: true, readable: true, meta })),
            page: { resource, total: managedRows.length, before: managedRows.length - remaining.length,
                unreadable: 0, unknown: 0, contentRevision: 'content', failureRevision: 'failure' },
        } };
    });
    fixture.request.mockResolvedValue({ tasks: [] });
    const directRows = [record('bg_direct_middle', 4), record('bg_direct_oldest', 1),
        record('bg_direct_succeeded', 6, 'succeeded'), { ...record('bg_direct_dismissed', 7), dismissedAt: 8 },
        { ...record('bg_direct_foreign', 9), callbackOrigin: { ...origin, sessionId: 'foreign' } }];
    const direct = { records: () => directRows.values(), read: (work: () => unknown) => work() } as any;
    const tools = new Map<string, any>();
    const pi = { registerTool: (tool: any) => tools.set(tool.name, tool) } as any;
    const { proxy, host } = createManagedBackgroundFrontend(pi, { selection: () => resolveRuntimeMode('direct', 'managed'), direct });
    const aliases = ['bg_task_list', 'bg_task', 'bg_status', 'bg_task_list'];
    for (const name of new Set(aliases)) proxy.registerTool({ name } as any);
    host.start(ctx, false);
    const call = async (name: string, cursor?: string) => {
        const result = await tools.get(name).execute('list', {
            ...(name !== 'bg_task_list' && { action: 'list' }), all: true, status: ['failed'], limit: 1, max_bytes: 360, cursor,
        }, undefined, undefined, ctx);
        const text = result.content.map((part: { text: string }) => part.text).join('\n');
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(360);
        return text;
    };
    try {
        let cursor: string | undefined;
        for (const [index, id] of ['bgs_recent', 'bg_direct_middle', 'bgs_older', 'bg_direct_oldest'].entries()) {
            const page = await call(aliases[index]!, cursor);
            expect(page.match(/^(?:bgs_|bg_direct_)\S+/gm)).toEqual([id]);
            expect(page).toContain('4 background tasks');
            cursor = page.match(/\bnextCursor=(\S+)/)?.[1];
            if (index < 3) expect(cursor).toBeDefined();
        }
        expect(cursor).toBeUndefined();
        expect(fixture.history).toHaveBeenCalledTimes(4);
        expect(fixture.history.mock.calls.every(([, , history, all, page]) => history && all && page.limit === 1 && page.statuses[0] === 'failed')).toBe(true);
    } finally { host.close(); }
});
describe('Auto Background admission', () => {
    const startup = (message: string) => new ManagedStartupFailure({ reason: 'infrastructure-unavailable',
        stage: 'runtime-directory-selection', admission: 'not-submitted', message }, new Error(message));
    function setup() {
        const tools = new Map<string, any>();
        const handlers = new Map<string, (payload: any) => void>();
        const pi = { registerTool: (definition: any) => tools.set(definition.name, definition),
            events: { on(name: string, handler: (payload: any) => void) { handlers.set(name, handler); } } } as any;
        const preflight = vi.fn(async () => {});
        const local = vi.fn(async () => ({ content: [], details: { id: 'bg_direct_fixture' } }));
        const direct = { run: (_ctx: unknown, run: () => unknown, authorize: () => void) => { authorize(); return run(); },
            preflight, noteDecision: vi.fn(), decision: vi.fn() } as any;
        const { host, proxy } = createManagedBackgroundFrontend(pi, { selection: () => resolveRuntimeMode('direct', 'auto'), direct });
        proxy.registerTool({ name: 'bg_task_spawn', execute: local } as any);
        proxy.registerTool({ name: 'bg_task_spawn_batch', execute: local } as any);
        const ctx = context();
        host.start(ctx, false);
        const status = () => {
            let snapshot: RuntimeModeStatus | undefined;
            handlers.get(RUNTIME_MODE_STATUS_REQUEST)?.({ reply: (status: RuntimeModeStatus) => { snapshot = status; } });
            return snapshot;
        };
        return { preflight, local, host, status, run: (name = 'bg_task_spawn', signal?: AbortSignal) => tools.get(name).execute('fixture-call', {}, signal, undefined, ctx) };
    }

    it('tries the Direct adapter once after a confirmed startup refusal, then prefers Managed on a later launch', async () => {
        const { host, run, preflight, local, status } = setup();
        expect(status()?.backends.managed.availability.status).toBe('untested');
        expect(fixture.request).not.toHaveBeenCalled();
        fixture.request.mockRejectedValueOnce(startup('synthetic runtime ACL refusal'));
        const fallback = await run();
        expect(fallback.details).toMatchObject({ executionMode: 'direct', fallbackReason: 'synthetic runtime ACL refusal' });
        expect(preflight).toHaveBeenCalledOnce();
        expect(local).toHaveBeenCalledOnce();
        expect(status()).toMatchObject({ requestedMode: 'auto', effectiveMode: 'auto', source: 'component', backend: 'direct',
            fallback: { admission: 'not-submitted', stage: 'runtime-directory-selection' }, backends: {
                managed: { availability: { status: 'unavailable' } }, direct: { availability: { status: 'available' } },
            } });
        fixture.request.mockResolvedValueOnce({ content: [], details: { id: 'bgs_managed' } }).mockResolvedValue({ tasks: [] });
        expect((await run()).details).toMatchObject({ id: 'bgs_managed', executionMode: 'managed' });
        expect(status()).toMatchObject({ backend: 'managed', backends: { managed: { availability: { status: 'available' } } } });
        expect(status()?.fallback).toBeUndefined();
        expect(local).toHaveBeenCalledOnce();
        host.close();
    });

    it.each(['unsafe registration', 'sandbox policy refused', 'LAUNCH_OUTCOME_UNKNOWN'])('preserves the original failure %s', async reason => {
        const { host, run, preflight, local } = setup();
        fixture.request.mockRejectedValueOnce(new Error(reason));
        await expect(run()).rejects.toThrow(reason);
        expect(preflight).not.toHaveBeenCalled();
        expect(local).not.toHaveBeenCalled();
        host.close();
    });

    it('preserves partially admitted batches and refuses cancellation or unsafe Direct storage', async () => {
        const { host, run, preflight, local } = setup();
        const batch = { launched: [{ id: 'bgs_original', job: 1 }], failed: [{ job: 2, error: 'connection closed' }] };
        fixture.request.mockResolvedValueOnce({ content: [], details: batch }).mockResolvedValueOnce({ tasks: [] });
        expect((await run('bg_task_spawn_batch')).details).toMatchObject(batch);
        fixture.request.mockRejectedValue(new Error('cancelled', { cause: startup('startup unavailable') }));
        await expect(run()).rejects.toThrow(/cancelled/i);
        fixture.request.mockRejectedValue(startup('startup unavailable'));
        await expect(run('bg_task_spawn', AbortSignal.abort())).rejects.toThrow(/abort/i);
        expect(preflight).not.toHaveBeenCalled();
        preflight.mockRejectedValueOnce(new Error('Unsafe Direct storage'));
        await expect(run()).rejects.toThrow(/startup unavailable\s+Direct refused: Error: Unsafe Direct storage/);
        expect(local).not.toHaveBeenCalled();
        host.close();
    });

    it.each([false, true])('records unsafe Direct preflight in Doctor after prior launch=%s', async priorLaunch => {
        const { host, run, preflight, local, status } = setup();
        fixture.request.mockRejectedValue(startup('startup unavailable'));
        if (priorLaunch) await run();
        expect(status()?.backends.direct.availability.status).toBe(priorLaunch ? 'available' : 'untested');
        const error = new DirectPreflightFailure('unsafe-trust-boundary', 'shared-runtime-state', 'Unsafe launch admission directory');
        preflight.mockRejectedValueOnce(error);
        await expect(run()).rejects.toThrow(/Unsafe launch admission directory/);
        expect(status()?.backends.managed.availability.status).toBe('unavailable');
        expect(status()?.backends.direct.availability).toEqual({ status: 'unavailable', failure: error.failure });
        expect(local).toHaveBeenCalledTimes(priorLaunch ? 1 : 0);
        host.close();
    });
});
describe('managed native UI boundary', () => {
    it('keeps running tasks beside the todo when an older server includes a pending callback pointer', async () => {
      const pi = { registerTool() {} } as any;
      const frontend = createManagedBackgroundFrontend(pi);
      const navigator = createBackgroundTasksNavigator(undefined, frontend.ui);
      let widget: { render(width: number): string[] } | undefined;
      const theme = { fg: (_color: string, text: string) => text };
      const ctx = { ...context(), mode: 'tui', hasUI: true, ui: {
        theme, setEditorComponent() {},
        setWidget(key: string, factory: any) {
          if (key === NAVIGATOR_PANEL_WIDGET_KEY) widget = factory?.({ requestRender() {} }, theme);
        },
      } };
      const running = (name: string, kind: string) => ({
        durable: true, id: kind, name, kind, status: 'running', active: true, terminal: false,
        startedAt: Date.now(), waits: [], cwd: ctx.cwd, exitCode: null,
      });
      const pointer = { durable: true, id: 'old-failure', operationId: 'old-op', status: 'failed',
        terminal: true, active: false, endedAt: Date.now() - 60000, callbackPending: true };
      fixture.request.mockResolvedValue({
        tasks: [pointer, running('PostgreSQL check', 'process'), running('Android CI watch', 'watch')],
        deliveries: [{ token: 'lease', receiptId: 'receipt', notification: {
          taskId: pointer.id, origin: { cwd: ctx.cwd, sessionId: 'native' }, status: 'failed', event: {},
        } }],
      });
      try {
        frontend.host.start(ctx, false);
        navigator.ensureBackgroundTasksNavigatorProvider(pi);
        navigator.ensureBackgroundTasksNavigator(ctx);
        setNavigatorPanel(ctx, 'pi-better-plan', () => ({ render: () => ['todo 1/4 complete'], invalidate() {} }));
        await frontend.host.reconcileNow();
        const screen = widget?.render(120).join('\n');
        expect(screen).toContain('todo 1/4 complete');
        expect(screen).toContain('PostgreSQL check');
        expect(screen).toContain('Android CI watch');
        expect(frontend.host.readDurableTask({ cwd: ctx.cwd, sessionId: 'native' }, pointer.id)).toBeUndefined();
        expect(fixture.enqueue).toHaveBeenCalledOnce();
      } finally {
        setNavigatorPanel(ctx, 'pi-better-plan', undefined);
        navigator.clearBackgroundTasksNavigatorSession();
        frontend.host.close();
      }
    });
    it('opens observation once on demand and discards a pending poll after a session switch', async () => {
      let release!: (snapshot: unknown) => void;
      const poll = new Promise(resolve => { release = resolve; });
      fixture.request.mockReturnValue(poll);
      const frontend = createManagedBackgroundFrontend({ registerTool() {} } as any);
      frontend.host.start(context(), false);
      expect(frontend.ui.rows()).toEqual([]);
      expect(fixture.request).not.toHaveBeenCalled();
      frontend.ui.onOpen?.();
      frontend.ui.onOpen?.();
      expect(fixture.request).toHaveBeenCalledTimes(1);
      frontend.host.close();
      frontend.host.start(context(), false);
      release({ tasks: [], legacyRows: [{ id: 'old' }], deliveries: [] });
      await poll;
      expect(frontend.ui.rows()).toEqual([]);
      expect(fixture.enqueue).not.toHaveBeenCalled();
      frontend.host.close();
    });
    it('passes late terminal observations to the navigator and keeps rows through rebuilding and request failure', async () => {
      const origin = {cwd:'/workspace',sessionId:'native'};
      const terminal = {id:'finished',terminal:true,endedAt:Date.now()-60000};
      fixture.request.mockResolvedValue({tasks:[terminal],legacyRows:[{id:'legacy',status:'failed',expiresAt:1}],deliveries:[]});
      const frontend=createManagedBackgroundFrontend({registerTool(){}} as any);
      frontend.host.start(context());await frontend.host.reconcileNow();
      expect(frontend.host.listDurableTasks(origin,{retentionMs:30000})).toEqual([terminal]);
      expect(frontend.ui.rows()).toHaveLength(1);
      fixture.request.mockResolvedValue({status:'rebuilding',tasks:[],legacyRows:[]});
      await frontend.host.reconcileNow();expect(frontend.ui.rows()).toHaveLength(1);
      fixture.request.mockRejectedValue(new Error('disconnected'));
      await expect(frontend.host.reconcileNow()).rejects.toThrow('disconnected');
      expect(frontend.host.listDurableTasks(origin)).toEqual([terminal]);
      frontend.host.close();expect(frontend.ui.rows()).toHaveLength(0);
    });
    it('shows worker-owned tasks without adopting their stop authority', async () => {
      const origin={cwd:'/workspace',sessionId:'native'};
      fixture.request.mockResolvedValue({tasks:[{id:'child',active:true,readOnly:true,parentAgentId:'worker'}],legacyRows:[],deliveries:[]});
      const frontend=createManagedBackgroundFrontend({registerTool(){}} as any);
      frontend.host.start(context()); await frontend.host.reconcileNow();
      expect(frontend.host.listDurableTasks(origin)[0].parentAgentId).toBe('worker');
      expect(frontend.host.ownsDurableTask('child')).toBe(false);
      fixture.request.mockClear();
      expect(frontend.ui.close('child').action).toBe('not-closable');
      expect(fixture.request).not.toHaveBeenCalled();
      frontend.host.close();
    });
    it('captures poll, queue, handoff, receipt and failure without changing delivery', async () => {
      vi.stubEnv('PI_BG_OBSERVED_WAITS_DEBUG', '1');
      const output = vi.spyOn(console, 'error').mockImplementation(() => {});
      let delivered = false;
      fixture.request.mockImplementation(async (_pi, _ctx, _key, tool) => {
        if (tool === '__background_receipt') { delivered = true; return {}; }
        return { tasks: [], deliveries: delivered ? [] : [{ token: 'private-token', receiptId: 'receipt',
          notification: { taskId: 'watch', origin: { cwd: '/workspace', sessionId: 'native' }, status: 'succeeded', event: {} } }] };
      });
      const frontend = createManagedBackgroundFrontend({ registerTool() {} } as any);
      try {
        frontend.host.start(context()); await frontend.host.reconcileNow();
        expect(fixture.enqueue).toHaveBeenCalledTimes(1);
        fixture.enqueue.mock.calls[0][0].onDelivered();
        await vi.waitFor(() => expect(delivered).toBe(true));
        await frontend.host.reconcileNow();
        const records = () => output.mock.calls.filter(call => call[0] === '[background-handoff-frontend]').map(call => JSON.parse(call[1]));
        expect(records().map(item => item.stage)).toEqual(expect.arrayContaining(['poll-start', 'poll-received', 'queue', 'handoff', 'receipt-return']));
        expect(JSON.stringify(records())).not.toContain('private-token');
        fixture.request.mockRejectedValue(new Error('actual poll refusal'));
        await expect(frontend.host.reconcileNow()).rejects.toThrow('actual poll refusal');
        expect(records().some(item => item.stage === 'poll-error' && item.error.includes('actual poll refusal'))).toBe(true);
        for (let i = 0; i < 140; i++) {
          fixture.request.mockRejectedValue(new Error(`distinct failure ${i}`));
          await frontend.host.reconcileNow().catch(() => {});
        }
        expect(records().length).toBeLessThanOrEqual(128);
        expect(records().at(-1).stage).toBe('capture-limit');
        expect(output.mock.calls.every(call => String(call[1]).length <= 4096)).toBe(true);
      } finally { frontend.host.close(); output.mockRestore(); vi.unstubAllEnvs(); }
    });
    it('keeps 60 render reads free of provider requests and fetches evidence only on explicit selection', async () => {
        fixture.request.mockImplementation(async (_pi, _ctx, _key, tool) => tool === '__background_poll' ? { tasks: [{ id: 'durable', active: true }], legacyRows: [{ id: 'legacy', status: 'running' }], deliveries: [] } : tool === '__background_log' ? { stdout: 'evidence' } : { id: 'legacy' });
        const frontend = createManagedBackgroundFrontend({ registerTool() { } } as any), ctx = context();
        frontend.host.start(ctx);
        await vi.waitFor(() => expect(frontend.host.listDurableTasks({ cwd: '/workspace', sessionId: 'native' })).toHaveLength(1));
        fixture.request.mockClear();
        for (let i = 0; i < 60; i++) {
            frontend.ui.rows();
            frontend.ui.detail('legacy', Date.now());
            frontend.host.readDurableTaskLog({ cwd: '/workspace', sessionId: 'native' }, 'durable');
        }
        expect(fixture.request).not.toHaveBeenCalled();
        frontend.ui.prepareDetail('durable');
        frontend.ui.prepareDetail('legacy');
        await vi.waitFor(() => expect(frontend.ui.detail('legacy', Date.now())).toEqual({ id: 'legacy' }));
        expect(fixture.request).toHaveBeenCalledTimes(2);
        fixture.request.mockClear();
        for (let i = 0; i < 60; i++) {
            frontend.ui.rows();
            frontend.ui.detail('legacy', Date.now());
            expect(frontend.host.readDurableTaskLog({ cwd: '/workspace', sessionId: 'native' }, 'durable')).toEqual({ stdout: 'evidence' });
        }
        expect(fixture.request).not.toHaveBeenCalled();
        frontend.host.close();
    });
    it('uses only bounded exact-owner structured proofs while shared observations lag', async () => {
      let registered: any;
      fixture.request.mockImplementation(async (_pi, _ctx, _key, tool, params) => tool === '__background_poll'
        ? { tasks: [], legacyRows: [], deliveries: [] }
        : { content: [{ type: 'text', text: 'arbitrary caller-looking task id' }], details: { backgroundOwnership: {
          id: params.id, operationId: `operation-${params.id}`, owner: { kind: 'parent-session', workspace: '/workspace', sessionId: params.foreign ? 'foreign' : 'native' },
        } } });
      const frontend = createManagedBackgroundFrontend({ registerTool(tool: any) { registered = tool; } } as any), ctx = context();
      frontend.host.start(ctx);
      frontend.proxy.registerTool({ name: 'bg_task_status', parameters: {}, execute() {} } as any);
      await registered.execute('status', { id: 'owned' }, undefined, undefined, ctx);
      expect(frontend.host.ownsDurableTask('owned')).toBe(true);
      frontend.host.noteParentContext(context([{ id: 'policy-change' }]));
      expect(frontend.host.ownsDurableTask('owned')).toBe(true);
      await registered.execute('foreign', { id: 'foreign', foreign: true }, undefined, undefined, ctx);
      expect(frontend.host.ownsDurableTask('foreign')).toBe(false);
      for (let index = 0; index < 257; index++) await registered.execute(`status-${index}`, { id: `owned-${index}` }, undefined, undefined, ctx);
      expect(frontend.host.ownsDurableTask('owned-0')).toBe(false);
      expect(frontend.host.ownsDurableTask('owned-256')).toBe(true);
      frontend.host.noteParentContext({ ...ctx, sessionManager: { getSessionId: () => 'replacement', getBranch: () => [] } } as any);
      expect(frontend.host.ownsDurableTask('owned-256')).toBe(false);
      frontend.host.close();
    });
    it('fences a reused native session manager whose session ID changes in place', async () => {
      let sessionId = 'native', registered: any;
      const ctx = { cwd: '/workspace', sessionManager: { getSessionId: () => sessionId, getBranch: () => [] } } as any;
      fixture.request.mockImplementation(async (_pi, _ctx, _key, tool) => tool === '__background_poll' ? { tasks: [], deliveries: [] }
        : { details: { backgroundOwnership: { id: 'old', operationId: 'op-old', owner: { kind: 'parent-session', workspace: '/workspace', sessionId: 'native' } } } });
      const frontend = createManagedBackgroundFrontend({ registerTool(tool: any) { registered = tool; } } as any);
      frontend.host.start(ctx); frontend.proxy.registerTool({ name: 'bg_task_status', parameters: {}, execute() {} } as any);
      await registered.execute('old', {}, undefined, undefined, ctx);
      expect(frontend.host.ownsDurableTask('old')).toBe(true);
      sessionId = 'replacement';
      expect(frontend.host.ownsDurableTask('old')).toBe(false);
      frontend.host.noteParentContext(ctx);
      sessionId = 'native'; frontend.host.noteParentContext(ctx);
      expect(frontend.host.ownsDurableTask('old')).toBe(false);
      frontend.host.close();
    });
    it.each(['close', 'switch'])('does not restore old ownership from a late tool result after %s', async (change) => {
      let release!: (value: any) => void, registered: any;
      fixture.request.mockImplementation(async (_pi, _ctx, _key, tool) => tool === '__background_poll'
        ? { tasks: [], legacyRows: [], deliveries: [] } : new Promise(resolve => { release = resolve; }));
      const frontend = createManagedBackgroundFrontend({ registerTool(tool: any) { registered = tool; } } as any), ctx = context();
      frontend.host.start(ctx);
      frontend.proxy.registerTool({ name: 'bg_task_spawn', parameters: {}, execute() {} } as any);
      const pending = registered.execute('late', {}, undefined, undefined, ctx);
      if (change === 'close') frontend.host.close();
      else frontend.host.noteParentContext({ ...ctx, sessionManager: { getSessionId: () => 'new-owner', getBranch: () => [] } } as any);
      release({ details: { backgroundOwnership: { id: 'old', operationId: 'op-old', owner: { kind: 'parent-session', workspace: '/workspace', sessionId: 'native' } } } });
      await pending;
      expect(frontend.host.ownsDurableTask('old')).toBe(false);
      frontend.host.close();
    });
    it.each(['tool', 'stop'])('awaits the required follow-up observation before %s resolves', async (kind) => {
      let releaseOld!: (value: any) => void, releaseFresh!: (value: any) => void;
      let polls = 0, registered: any;
      fixture.request.mockImplementation(async (_pi, _ctx, _key, tool) => {
        if (tool !== '__background_poll') return { content: [{ type: 'text', text: 'accepted' }] };
        polls++;
        return new Promise(resolve => { if (polls === 1) releaseOld = resolve; else releaseFresh = resolve; });
      });
      const frontend = createManagedBackgroundFrontend({ registerTool(tool: any) { registered = tool; } } as any);
      const ctx = context(); frontend.host.start(ctx);
      frontend.proxy.registerTool({ name: 'bg_task_spawn', parameters: {}, execute() {} } as any);
      let resolved = false;
      const completed = (kind === 'tool' ? registered.execute('call', {}, undefined, undefined, ctx)
        : frontend.host.stopDurableTask({ cwd: '/workspace', sessionId: 'native' }, 'durable')).then(() => { resolved = true; });
      await Promise.resolve(); await Promise.resolve();
      releaseOld({ tasks: [], legacyRows: [], deliveries: [] });
      await vi.waitFor(() => expect(polls).toBe(2));
      expect(resolved).toBe(false);
      releaseFresh({ tasks: [{ id: 'durable', active: true }], legacyRows: [], deliveries: [] });
      await completed;
      expect(frontend.host.ownsDurableTask('durable')).toBe(true);
      frontend.host.close();
    });
    it.each([
        ["background-task-stall", "finished"],
        ["background-wait-review", "progressed"],
        ["background-task-stall", "unchanged"],
    ])("rechecks %s after the parent becomes idle (task %s)", async (customType, taskState) => {
        vi.useFakeTimers();
        const frontend = createManagedBackgroundFrontend({ registerTool() {} } as any);
        let idle = false;
        const ctx = { ...context(), isIdle: () => idle };
        const item = { token: "pending", receiptId: "episode", notification: { urgent: true, taskId: "bgs_one",
            origin: { cwd: "/workspace", sessionId: "native" }, event: { customType, content: "initial observation" } } };
        const completion = { token: "terminal", receiptId: "result", notification: { taskId: "bgs_one",
            origin: item.notification.origin, status: "succeeded", event: {} } };
        fixture.request.mockResolvedValueOnce({ tasks: [], deliveries: [item] }).mockResolvedValue({
            tasks: [],
            deliveries: taskState === "finished" ? [completion] : taskState === "progressed" ? []
                : [{ ...item, notification: { ...item.notification, event: { customType, content: "fresh observation" } } }],
        });
        fixture.urgent.mockReturnValue(true);
        try {
            frontend.host.start(ctx, false);
            await frontend.host.reconcileNow();
            await vi.advanceTimersByTimeAsync(3000);
            expect(fixture.urgent).not.toHaveBeenCalled();
            expect(fixture.request).toHaveBeenCalledOnce();
            idle = true;
            await vi.advanceTimersByTimeAsync(1000);
            expect(fixture.request).toHaveBeenCalledTimes(2);
            if (taskState === "unchanged") {
                expect(fixture.urgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ customType, content: "fresh observation" }));
            } else {
                expect(fixture.urgent).not.toHaveBeenCalled();
            }
            expect(fixture.enqueue).toHaveBeenCalledTimes(taskState === "finished" ? 1 : 0);
        } finally { frontend.host.close(); vi.useRealTimers(); }
    });
    it.each([true, false])("revalidates a deferred health handoff before retry (still eligible=%s)", async stillEligible => {
        vi.useFakeTimers();
        const frontend = createManagedBackgroundFrontend({ registerTool() {} } as any);
        const item = { token: "pending", receiptId: "episode", notification: { urgent: true, taskId: "bgs_one",
            origin: { cwd: "/workspace", sessionId: "native" }, event: { customType: "background-task-stall" } } };
        let attempt = 0;
        fixture.request.mockImplementation(async () => ({ tasks: [], deliveries: ++attempt <= 2 || stillEligible ? [item] : [] }));
        fixture.urgent.mockReturnValueOnce(false).mockReturnValue(true);
        try {
            frontend.host.start(context(), false);
            await frontend.host.reconcileNow();
            expect(attempt).toBe(2);
            expect(fixture.urgent).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(1000);
            expect(fixture.urgent).toHaveBeenCalledTimes(stillEligible ? 2 : 1);
            expect(attempt).toBe(stillEligible ? 4 : 3);
        } finally { frontend.host.close(); vi.useRealTimers(); }
    });
    it("retries a failed pre-delivery check without handing off the earlier observation", async () => {
        vi.useFakeTimers();
        const frontend = createManagedBackgroundFrontend({ registerTool() {} } as any);
        const item = { token: "pending", receiptId: "episode", notification: { urgent: true, taskId: "bgs_one",
            origin: { cwd: "/workspace", sessionId: "native" }, event: { customType: "background-task-stall" } } };
        fixture.request.mockResolvedValueOnce({ tasks: [], deliveries: [item] })
            .mockRejectedValueOnce(new Error("service temporarily unavailable"))
            .mockResolvedValue({ tasks: [], deliveries: [item] });
        fixture.urgent.mockReturnValue(true);
        try {
            frontend.host.start(context(), false);
            await frontend.host.reconcileNow();
            await vi.advanceTimersByTimeAsync(0);
            expect(fixture.request).toHaveBeenCalledTimes(2);
            expect(fixture.urgent).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1000);
            expect(fixture.request).toHaveBeenCalledTimes(3);
            expect(fixture.urgent).toHaveBeenCalledOnce();
        } finally { frontend.host.close(); vi.useRealTimers(); }
    });
    it.each([false,true])('acknowledges exact native structured transcript proof without appending again (urgent=%s)', async (urgent) => {
        let acknowledged=false;
        fixture.request.mockImplementation(async (_pi, _ctx, _key, tool) => tool === '__background_poll' ? { tasks: [], legacyRows: [], deliveries: acknowledged?[]:[{ token: 'new-lease', receiptId: 'receipt', notification: {urgent,event:{customType:'background-task-failure'}, taskId: 'task', origin: { cwd: '/workspace', sessionId: 'native' }, status: 'succeeded' } }] } : (acknowledged=true,{ receipted: true }));
        const frontend = createManagedBackgroundFrontend({ registerTool() { } } as any);
        frontend.host.start(context([{ id: 'message', type: 'custom_message', customType: urgent?'background-task-failure':'background-completion-batch', details: urgent?{urgentEventId:'receipt'}:{ completionEventIds: ['receipt'] } }]));
        await vi.waitFor(() => expect(fixture.request.mock.calls.some(call => call[3] === '__background_receipt' && call[4].delivered === true)).toBe(true));
        expect(fixture.enqueue).not.toHaveBeenCalled();expect(fixture.urgent).not.toHaveBeenCalled();
        frontend.host.close();
    });
    it('restarts a delayed observation after session switch and discards old detail responses',async()=>{
      let releaseFirst!:(value:any)=>void,releaseDetail!:(value:any)=>void;let polls=0;
      fixture.request.mockImplementation(async(_pi,_ctx,_key,tool)=>{
        if(tool==='__background_detail')return new Promise(resolve=>releaseDetail=resolve);
        if(++polls===1)return new Promise(resolve=>releaseFirst=resolve);
        return {tasks:[],legacyRows:[{id:'new',status:'running'}],deliveries:[]};
      });
      const frontend=createManagedBackgroundFrontend({registerTool(){}} as any);
      frontend.host.start(context());frontend.ui.prepareDetail('old');frontend.host.close();frontend.host.start(context([{id:'new-branch'}]));
      let settled=false;const ready=frontend.host.reconcileNow().then(()=>{settled=true;});
      await Promise.resolve();expect(settled).toBe(false);
      releaseFirst({tasks:[],legacyRows:[{id:'old'}],deliveries:[]});releaseDetail({id:'old'});
      await ready;expect(frontend.ui.rows()[0]?.id).toBe('new');
      await vi.waitFor(()=>expect(frontend.ui.rows()[0]?.id).toBe('new'));
      expect(polls).toBe(2);expect(frontend.ui.detail('old',Date.now())).toBeNull();frontend.host.close();
    });

});
