import { describe, it, expect, vi, beforeEach } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const fixture = vi.hoisted(() => ({ request: vi.fn(), history: vi.fn(), enqueue: vi.fn(), urgent: vi.fn(), observe: undefined as undefined | (() => void) }));
vi.mock('./managed-client.js', () => ({ requestBackgroundTool: fixture.request }));
vi.mock('./work-observation.js', () => ({ backgroundObservation: fixture.history, onBackgroundObservation: (_pi: unknown, callback: () => void) => { fixture.observe = callback; return () => { }; } }));
vi.mock('./shared-callback-batcher.js', () => ({ getCallbackBatcher: () => ({ enqueue: fixture.enqueue,deliverUrgent:fixture.urgent }) }));
import { createManagedBackgroundFrontend } from './managed-frontend.js';
import { createBackgroundTasksNavigator } from './navigator-provider.js';
import { NAVIGATOR_PANEL_WIDGET_KEY, setNavigatorPanel } from './shared-navigator-panels.ts';
import { rowCursorKey } from './shared-log-utils.js';
const context = (branch: any[] = []) => ({ cwd: '/workspace', isIdle: () => true, sessionManager: { getSessionId: () => 'native', getBranch: () => branch } } as any);
beforeEach(() => { fixture.request.mockReset(); fixture.history.mockReset(); fixture.enqueue.mockReset();fixture.urgent.mockReset(); fixture.observe = undefined; });

it('checks a long branch once across repeated lookups and appends, then drops sibling membership', () => {
    const branch = Array.from({ length: 10_000 }, (_, index) => ({ id: String(index), parentId: String(index - 1) }));
    const ctx = context(branch);
    const manager = ctx.sessionManager;
    manager.getBranch = vi.fn(() => branch);
    manager.getLeafId = () => branch.at(-1)?.id;
    manager.getLeafEntry = () => branch.at(-1);
    const { host } = createManagedBackgroundFrontend({ registerTool: vi.fn() } as any);
    const origin = { cwd: ctx.cwd, sessionId: 'native' };
    host.start(ctx, false);
    try {
        for (let index = 0; index < 1_000; index++) {
            expect(host.isParentOriginActive(origin, '0')).toBe(true);
            if (index % 100 === 0) branch.push({ id: `append-${index}`, parentId: manager.getLeafId() });
        }
        expect(host.isParentOriginActive(origin, 'append-900')).toBe(true);
        expect(manager.getBranch).toHaveBeenCalledTimes(1);
        branch.splice(9_999, branch.length, { id: 'sibling', parentId: '9998' });
        expect(host.isParentOriginActive(origin, 'append-900')).toBe(false);
        expect(host.isParentOriginActive(origin, 'sibling')).toBe(true);
        expect(manager.getBranch).toHaveBeenCalledTimes(2);
    } finally { host.close(); }
});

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
    const { proxy, host } = createManagedBackgroundFrontend(pi, { direct });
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
it('preserves an ambiguous managed launch receipt without running the Direct adapter', async () => {
    const ctx = context();
    const tools = new Map<string, any>();
    const pi = { registerTool: (tool: any) => tools.set(tool.name, tool) } as any;
    const local = vi.fn();
    const { proxy, host } = createManagedBackgroundFrontend(pi, { direct: {} as any });
    proxy.registerTool({ name: 'bg_task_spawn', execute: local } as any);
    const receipt = { isError: true, content: [{ type: 'text', text: 'Inspect the original task before retrying' }], details: { status: 'outcome_unknown' } };
    fixture.request.mockResolvedValueOnce(receipt);
    try {
        const result = await tools.get('bg_task_spawn').execute('call', {}, undefined, undefined, ctx);
        expect(result).toMatchObject(receipt);
        expect(fixture.request).toHaveBeenCalledOnce();
        expect(local).not.toHaveBeenCalled();
    } finally { host.close(); }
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
    it('recovers ordinary callbacks while ignoring Supervisor suggestions from an opted-in daemon', async () => {
        vi.stubEnv('PI_BETTER_HARNESS_ENABLE_SUPERVISOR', undefined);
        const ctx = context([{ id: 'owner' }]);
        const { host } = createManagedBackgroundFrontend({ registerTool() {} } as any);
        const origin = { cwd: ctx.cwd, sessionId: 'native' };
        const notification = { taskId: 'task', branchId: 'owner', origin, status: 'succeeded', event: {} };
        const suggestion = { token: 'old', receiptId: 'suggestion', notification: {
            ...notification, urgent: true, event: { customType: 'background-ci-observation-recovery' },
        } };
        fixture.request.mockResolvedValueOnce({ tasks: [], deliveries: [], recoveryPending: true })
            .mockResolvedValue({ tasks: [], deliveries: [suggestion, { token: 'new', receiptId: 'completion', notification }] });
        try {
            host.start(ctx, false);
            await host.reconcileNow();
            expect(fixture.enqueue.mock.calls.map(([event]) => event.receiptId)).toEqual(['completion']);
            expect(fixture.urgent).not.toHaveBeenCalled();
            expect(fixture.request).toHaveBeenCalledTimes(2);
        } finally { host.close(); vi.unstubAllEnvs(); }
    });
    it.each(['managed', 'embedded', 'direct'])('%s only confirms saved completion events from the owning branch', async backend => {
        const dir = mkdtempSync(join(tmpdir(), 'callback-proof-'));
        const file = join(dir, 'session.jsonl');
        const branch: any[] = [{ id: 'owner' }];
        const ctx = context(branch);
        ctx.sessionManager.getSessionFile = () => file;
        writeFileSync(file, JSON.stringify({ type: 'session', id: 'native' }) + '\n');
        const profile = { snapshot: () => ({ backends: { backgroundTasks: backend } }) };
        const { host } = createManagedBackgroundFrontend({ registerTool() {} } as any, { profile } as any);
        const items = ['first', 'second'].map(id => ({ token: id, receiptId: `background-terminal:${id}`,
            notification: { taskId: id, branchId: 'owner', origin: { cwd: ctx.cwd, sessionId: 'native' }, status: 'succeeded', event: {} } }));
        const receipts: string[] = [];
        fixture.request.mockImplementation(async (_pi, _ctx, _key, tool, params) => {
            if (tool === '__background_receipt') { if (params.delivered) receipts.push(params.token); return { receipted: true }; }
            return { tasks: [], deliveries: items.filter(item => !receipts.includes(item.token)) };
        });
        try {
            host.start(ctx);
            await host.reconcileNow();
            if (backend === 'direct') {
                expect(fixture.request).not.toHaveBeenCalled();
                expect(fixture.enqueue).not.toHaveBeenCalled();
                return;
            }
            const entry = (i: number) => ({ id: items[i]!.token, type: 'custom_message', customType: 'background-completion-batch',
                details: { completionEventIds: [items[i]!.receiptId] } });
            branch.push(entry(0), entry(1));
            appendFileSync(file, JSON.stringify(entry(0)) + '\n');
            for (const [event] of fixture.enqueue.mock.calls) event.onDelivered();
            await vi.waitFor(() => expect(receipts).toEqual(['first']));
            appendFileSync(file, JSON.stringify(entry(1)) + '\n');
            await vi.waitFor(() => expect(receipts).toEqual(['first', 'second']));
            expect(fixture.enqueue).toHaveBeenCalledTimes(2);
        } finally { host.close(); rmSync(dir, { recursive: true, force: true }); }
    });
    it.each([false, true])('keeps a deferred completion pending until its branch records it (navigate=%s)', async navigate => {
        const handlers = new Map<string, Function>();
        const pi = { registerTool() {}, on: (name: string, handler: Function) => handlers.set(name, handler) } as any;
        const { host } = createManagedBackgroundFrontend(pi);
        const branch: any[] = [{ id: 'owner' }];
        const ctx = context(branch);
        const receipts: any[] = [];
        const item = { token: 'lease', receiptId: 'background-terminal:op', notification: { taskId: 'bgs_one',
            branchId: 'owner', origin: { cwd: ctx.cwd, sessionId: 'native' }, status: 'succeeded', event: {} } };
        fixture.request.mockImplementation(async (_pi, _ctx, _key, tool, params) => {
            if (tool === '__background_receipt') { receipts.push(params); return { receipted: true }; }
            return { tasks: [], deliveries: receipts.length ? [] : [item] };
        });
        try {
            host.start(ctx, false);
            await host.reconcileNow();
            fixture.enqueue.mock.calls[0][0].onDelivered();
            await new Promise(resolve => setImmediate(resolve));
            await host.reconcileNow();
            expect(receipts).toEqual([]);
            expect(fixture.enqueue).toHaveBeenCalledOnce();
            const message = { role: 'custom', customType: 'background-completion-batch', details: { completionEventIds: [item.receiptId] } };
            // Pi dispatches message_end before appending the entry.
            handlers.get('message_end')!({ message }, ctx);
            expect(receipts).toEqual([]);
            branch.push({ id: 'saved', type: 'custom_message', ...message });
            if (navigate) {
                host.noteParentContext(context([{ id: 'sibling' }]));
                await host.reconcileNow();
                await new Promise(resolve => setImmediate(resolve));
                expect(receipts).toEqual([]);
                host.noteParentContext(ctx);
                await host.reconcileNow();
            }
            await vi.waitFor(() => expect(receipts).toEqual([{ token: item.token, delivered: true }]));
            expect(fixture.enqueue).toHaveBeenCalledOnce();
        } finally { host.close(); }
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
        const branch: any[] = [];
        frontend.host.start(context(branch)); await frontend.host.reconcileNow();
        expect(fixture.enqueue).toHaveBeenCalledTimes(1);
        branch.push({ type: 'custom_message', customType: 'background-completion-batch', details: { completionEventIds: ['receipt'] } });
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
    it('refreshes only the selected changed detail and still offers completion after the detail closes', async () => {
        const origin = { cwd: '/workspace', sessionId: 'native' };
        let revision = 'initial';
        let output = 'initial';
        let tasks = [{ id: 'selected', active: true, status: 'running' }, { id: 'peer', active: true, status: 'running' }];
        let deliveries: any[] = [];
        fixture.request.mockImplementation(async (_pi, _ctx, _key, tool) => tool === '__background_poll'
            ? { revision, detailRevisions: { selected: output, peer: tasks[1]!.status }, tasks, deliveries }
            : { stdout: output });
        const frontend = createManagedBackgroundFrontend({ registerTool() {} } as any);
        try {
            frontend.host.start(context(), false);
            await frontend.host.reconcileNow();
            const changes: Array<{ id?: string; view?: string }> = [];
            const off = frontend.host.onDurableTaskChange(change => changes.push(change));
            const close = frontend.ui.observeDetail!('selected');
            frontend.ui.prepareDetail('selected');
            await vi.waitFor(() => expect(frontend.host.readDurableTaskLog(origin, 'selected')).toEqual({ stdout: 'initial' }));
            changes.length = 0;
            fixture.request.mockClear();

            revision = 'peer-progress';
            tasks = [tasks[0]!, { ...tasks[1]!, status: 'waiting' }];
            await frontend.host.reconcileNow();
            expect(changes.map(change => [change.id, change.view])).toEqual([['peer', undefined]]);
            expect(fixture.request.mock.calls.map(call => call[3])).toEqual(['__background_poll']);

            revision = output = 'selected-progress';
            tasks = [{ ...tasks[0]!, status: 'stopping' }, tasks[1]!];
            await frontend.host.reconcileNow();
            await vi.waitFor(() => expect(frontend.host.readDurableTaskLog(origin, 'selected')).toEqual({ stdout: 'selected-progress' }));
            expect(changes.slice(1).map(change => [change.id, change.view])).toEqual([['selected', undefined], ['selected', 'detail']]);
            expect(fixture.enqueue).not.toHaveBeenCalled();

            changes.length = 0;
            fixture.request.mockClear();
            revision = output = 'output-only';
            fixture.observe?.();
            await frontend.host.reconcileNow();
            await vi.waitFor(() => expect(frontend.host.readDurableTaskLog(origin, 'selected')).toEqual({ stdout: 'output-only' }));
            expect(changes.map(change => [change.id, change.view])).toEqual([['selected', 'detail']]);
            expect(fixture.request.mock.calls.filter(call => call[3] === '__background_log').map(call => call[4].id)).toEqual(['selected']);
            expect(fixture.enqueue).not.toHaveBeenCalled();

            changes.length = 0;
            fixture.request.mockClear();
            revision = 'mixed-progress';
            output = 'append during peer status change';
            tasks = [tasks[0]!, { ...tasks[1]!, status: 'stopping' }];
            await frontend.host.reconcileNow();
            await vi.waitFor(() => expect(frontend.host.readDurableTaskLog(origin, 'selected')).toEqual({ stdout: output }));
            expect(changes.map(change => [change.id, change.view])).toEqual([['peer', undefined], ['selected', 'detail']]);
            expect(frontend.host.listDurableTasks(origin).map(task => [task.id, task.status]))
                .toEqual([['selected', 'stopping'], ['peer', 'stopping']]);
            expect(fixture.request.mock.calls.filter(call => call[3] === '__background_log').map(call => call[4].id)).toEqual(['selected']);

            changes.length = 0;
            fixture.request.mockClear();
            await frontend.host.reconcileNow();
            expect(fixture.request.mock.calls.map(call => call[3])).toEqual(['__background_poll']);
            expect(frontend.host.readDurableTaskLog(origin, 'selected')).toEqual({ stdout: output });
            expect(changes).toEqual([]);
            expect(fixture.enqueue).not.toHaveBeenCalled();

            close(); off();
            fixture.request.mockClear();
            revision = 'terminal';
            tasks = [{ id: 'selected', active: false, status: 'succeeded' }, tasks[1]!];
            deliveries = [{ token: 'selected-token', receiptId: 'selected-completion',
                notification: { origin, taskId: 'selected', status: 'succeeded', event: {} } }];
            await frontend.host.reconcileNow();
            expect(fixture.request.mock.calls.map(call => call[3])).toEqual(['__background_poll']);
            expect(fixture.enqueue).toHaveBeenCalledTimes(1);
            expect(fixture.enqueue.mock.calls[0]![0]).toMatchObject({ receiptId: 'selected-completion', id: 'selected' });
        } finally { frontend.host.close(); }
    });
    it.each([false, true].flatMap(scoped => ['reopen', 'task switch', 'tail length'].map(action => ({ scoped, action }))))(
        'loads the latest cached tail after $action (per-task revisions: $scoped)', async ({ scoped, action }) => {
            const origin = { cwd: '/workspace', sessionId: 'native' };
            const tasks = [{ id: 'a', active: true }, { id: 'b', active: true }];
            let revision = 'first', output = 'first tail';
            fixture.request.mockImplementation(async (_pi, _ctx, _key, tool, params) => tool === '__background_poll'
                ? { revision, tasks, ...(scoped ? { detailRevisions: { a: revision, b: 'unchanged' } } : {}) }
                : { stdout: params.id === 'a' ? output : 'other task' });
            const frontend = createManagedBackgroundFrontend({ registerTool() {} } as any);
            let stop: (() => void) | undefined;
            try {
                frontend.host.start(context(), false);
                await frontend.host.reconcileNow();
                stop = frontend.ui.observeDetail!('a');
                frontend.ui.prepareDetail('a', { logTailLines: 40 });
                await vi.waitFor(() => expect(frontend.host.readDurableTaskLog(origin, 'a', 40)).toEqual({ stdout: 'first tail' }));

                if (action === 'tail length') {
                    frontend.ui.prepareDetail('a', { logTailLines: 80 });
                    await vi.waitFor(() => expect(frontend.host.readDurableTaskLog(origin, 'a', 80)).toEqual({ stdout: 'first tail' }));
                } else {
                    stop();
                    stop = action === 'task switch' ? frontend.ui.observeDetail!('b') : undefined;
                    if (stop) frontend.ui.prepareDetail('b', { logTailLines: 40 });
                }

                fixture.request.mockClear();
                revision = 'append';
                output = 'latest tail';
                await frontend.host.reconcileNow();
                if (action === 'tail length') {
                    await vi.waitFor(() => expect(frontend.host.readDurableTaskLog(origin, 'a', 80)).toEqual({ stdout: 'latest tail' }));
                } else {
                    expect(fixture.request.mock.calls.some(call => call[3] === '__background_log' && call[4].id === 'a')).toBe(false);
                    stop?.();
                    stop = frontend.ui.observeDetail!('a');
                }
                fixture.request.mockClear();
                frontend.ui.prepareDetail('a', { logTailLines: 40 });
                await vi.waitFor(() => expect(frontend.host.readDurableTaskLog(origin, 'a', 40)).toEqual({ stdout: 'latest tail' }));
                expect(fixture.request.mock.calls.filter(call => call[3] === '__background_log').map(call => call[4]))
                    .toEqual([{ id: 'a', lines: 40 }]);
            } finally { stop?.(); frontend.host.close(); }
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
