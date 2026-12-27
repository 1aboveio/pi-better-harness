import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from './shared-operation-coordinator/index.ts';
import { requestBackgroundTool } from './managed-client.ts';

const mocks = vi.hoisted(() => ({
    root: '', verifyOwner: vi.fn(), connect: vi.fn(), request: vi.fn(), publishGrant: vi.fn(),
}));
vi.mock('@earendil-works/pi-coding-agent', () => ({ getAgentDir: () => mocks.root }));
vi.mock('./shared-runtime-profile.ts', async importOriginal => ({
    ...await importOriginal<typeof import('./shared-runtime-profile.ts')>(),
    isHostedRuntime: () => false,
    observedProfile: () => ({ restartRequired: () => false, embedded: () => ({ hasBackgroundTask: () => false }) }),
    waitForProfile: async () => ({ managed: { status: 'not-requested' }, backends: { backgroundTasks: 'embedded' } }),
    verifyRuntimeOwner: (owner: { instanceId: string } | undefined, _dir: string, instance: string) => {
        if (owner && owner.instanceId !== instance) throw new Error('Owner changed');
    },
}));
vi.mock('./shared-runtime-fallback-state.ts', () => ({ verifyExistingManagedOwner: mocks.verifyOwner }));
vi.mock('./shared-work-client.mjs', () => ({ socketPathFor: () => 'inert', connectWorkClient: mocks.connect }));
vi.mock('./sandbox.js', () => ({ FOREGROUND_SANDBOX_POLICY_CHANNEL: 'policy', currentForegroundSandboxPolicy: () => undefined }));
vi.mock('node:fs', async importOriginal => {
    const fs = await importOriginal<typeof import('node:fs')>();
    return { ...fs, renameSync: (from: string, to: string) => { mocks.publishGrant(to); fs.renameSync(from, to); } };
});

const original = '8617a6c9-c6aa-449b-8fce-9dc0b6e9c86c';
const replacement = 'bf14d723-3c36-415d-adcd-9b797fe9acc5';
const taskId = 'bgs_01234567890123456789', operationId = 'op_fixture', sessionId = 'owned-session', key = 'launch-call';
const pi = { events: { on() {} } } as any;
const context = (owned = true) => ({
    cwd: mocks.root, isProjectTrusted: () => false,
    sessionManager: { getSessionId: () => sessionId, getBranch: () => owned ? [{ type: 'message', id: 'launch-result',
        message: { role: 'toolResult', toolName: 'bg_task_spawn', toolCallId: key, isError: false, details: { id: taskId, operationId } } }] : [] },
}) as any;

beforeEach(() => {
    vi.clearAllMocks();
    mocks.root = realpathSync(mkdtempSync(join(tmpdir(), 'bg-owner-contract-')));
    chmodSync(mocks.root, 0o700);
    const path = join(mocks.root, 'operation-coordinator.sqlite');
    const store = openStore({ path });
    chmodSync(path, 0o600);
    const journal = store.backgroundRequests(), owner = JSON.stringify([mocks.root, sessionId]);
    journal.accept(owner, key, 'fixture', { instance: original, pid: process.pid, start: 'fixture' });
    journal.dispatch(owner, key);
    journal.operation(owner, key, { operationId, taskId, token: 'fixture' });
    journal.finish(owner, key, { details: { id: taskId, operationId } });
    store.close();
    mocks.verifyOwner.mockResolvedValue({ agentDir: mocks.root, serverDir: mocks.root, instanceId: original });
    mocks.connect.mockImplementation(async () => ({ ready: Promise.resolve(await mocks.verifyOwner()), request: mocks.request, close() {} }));
    mocks.request.mockResolvedValue({ content: [], details: {} });
});
afterEach(() => rmSync(mocks.root, { recursive: true, force: true }));

const exact = (tool: string, action?: string, ctx = context()) => requestBackgroundTool(pi, ctx, 'inspect', tool,
    { id: taskId, ...(action && { action }) }, undefined, undefined, true);

it.each([
    ['bg_task_status', undefined], ['bg_task_log', undefined], ['bg_task_stop', undefined],
    ['bg_task', 'status'], ['bg_task', 'log'], ['bg_task', 'stop'],
    ['bg_status', 'status'], ['bg_status', 'log'], ['bg_status', 'stop'],
])('refuses replacement before grant and dispatch for %s %s', async (tool, action) => {
    const ctx = context();
    await expect(exact(tool, action, ctx)).resolves.toMatchObject({ details: { executionMode: 'managed' } });
    mocks.verifyOwner.mockRejectedValueOnce(new Error('Original owner absent'));
    await expect(exact(tool, action, ctx)).rejects.toThrow('Original owner absent');
    expect(mocks.publishGrant).toHaveBeenCalledTimes(1);
    expect(mocks.request).toHaveBeenCalledTimes(1);
    mocks.verifyOwner.mockResolvedValue({ agentDir: mocks.root, serverDir: mocks.root, instanceId: replacement });
    await expect(exact(tool, action, ctx)).rejects.toThrow(/owner/i);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.publishGrant).toHaveBeenCalledTimes(1);
    expect(mocks.request).toHaveBeenCalledTimes(1);
});

it('refuses a cold exact request without a launch receipt before grant and dispatch', async () => {
    await expect(exact('bg_task_status', undefined, context(false))).rejects.toThrow(/owner/i);
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.publishGrant).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
});

it('refuses a different registered owner on the first request after resume', async () => {
    mocks.verifyOwner.mockResolvedValue({ agentDir: mocks.root, serverDir: mocks.root, instanceId: replacement });
    await expect(exact('bg_task_status')).rejects.toThrow('original Managed Background owner is unavailable');
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.publishGrant).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(existsSync(join(mocks.root, 'background-tool-admission'))).toBe(false);
});

it('refuses a changed hello or branch before exposing a grant', async () => {
    const ctx = context();
    const close = vi.fn();
    mocks.connect.mockResolvedValueOnce({ ready: Promise.resolve({ instanceId: replacement }), request: mocks.request, close });
    await expect(exact('bg_task_stop', undefined, ctx)).rejects.toThrow('owner changed before submission');
    expect(close).toHaveBeenCalledOnce();
    mocks.connect.mockImplementationOnce(async () => {
        ctx.sessionManager.getBranch = () => [];
        return { ready: Promise.resolve({ instanceId: original }), request: mocks.request, close };
    });
    await expect(exact('bg_task_log', undefined, ctx)).rejects.toThrow('branch changed before submission');
    expect(close).toHaveBeenCalledTimes(2);
    expect(mocks.publishGrant).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(existsSync(join(mocks.root, 'background-tool-admission'))).toBe(false);
});

it('refuses an unsupported coordinator without writing it or issuing a grant', async () => {
    const path = join(mocks.root, 'operation-coordinator.sqlite');
    const db = new DatabaseSync(path);
    try { db.exec("UPDATE schema_meta SET value='99' WHERE key='schema_version'"); }
    finally { db.close(); }
    const before = readFileSync(path);
    await expect(exact('bg_task_log')).rejects.toThrow('original Managed Background owner cannot be verified');
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.publishGrant).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(readFileSync(path)).toEqual(before);
});
