import { EventEmitter, once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestBackgroundTool } from './managed-client.ts';
import { socketPathFor } from './shared-work-client.mjs';
import { closeBackgroundObservation } from './work-observation.ts';
import { FOREGROUND_SANDBOX_POLICY_CHANNEL, FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL, observeForegroundSandboxPolicy } from './sandbox.js';

const mocks = vi.hoisted(() => ({ root: '' }));

vi.mock('@earendil-works/pi-coding-agent', () => ({ getAgentDir: () => mocks.root }));
vi.mock('./shared-runtime-profile.ts', async importOriginal => ({
    ...await importOriginal<typeof import('./shared-runtime-profile.ts')>(),
    isHostedRuntime: () => false,
    observedProfile: () => undefined,
    waitForProfile: async () => undefined,
}));

beforeEach(() => {
    // The isolated macOS TMPDIR can exceed the Unix socket path limit.
    mocks.root = realpathSync(mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'bg-policy-watch-')));
    chmodSync(mocks.root, 0o700);
    vi.stubEnv('PI_CODING_AGENT_DIR', mocks.root);
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(mocks.root, { recursive: true, force: true });
});

function createPolicyBus(root: string, asynchronous: boolean) {
    const bus = new EventEmitter();
    let state: 'disabled' | 'enabled' = 'disabled';
    let publishes = 0;
    const makePayload = () => Object.freeze({
        state,
        writableRoot: root,
        denyWrite: Object.freeze([]),
        background: Object.freeze({ state, writableRoot: root, denyWrite: Object.freeze([]) }),
    });
    const publish = (channel: string, data: unknown) => {
        if (asynchronous) queueMicrotask(() => bus.emit(channel, data));
        else bus.emit(channel, data);
    };
    bus.on(FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL, () => {
        publishes++;
        publish(FOREGROUND_SANDBOX_POLICY_CHANNEL, makePayload());
    });
    const events = {
        on(channel: string, handler: (data: unknown) => void) {
            bus.on(channel, handler);
            return () => { bus.off(channel, handler); };
        },
        emit(channel: string, data: unknown) {
            publish(channel, data);
        },
        listenerCount(channel: string) {
            return bus.listenerCount(channel);
        },
    };
    return {
        bus: events,
        get publishes() { return publishes; },
        resetPublishes() { publishes = 0; },
        changePolicy(next: 'disabled' | 'enabled') {
            state = next;
            publishes++;
            publish(FOREGROUND_SANDBOX_POLICY_CHANNEL, makePayload());
        },
    };
}

it.each([
    { count: 1, asynchronous: false, outcome: 'success' },
    { count: 16, asynchronous: false, outcome: 'success' },
    { count: 16, asynchronous: true, outcome: 'success' },
    { count: 16, asynchronous: false, outcome: 'timeout' },
    { count: 16, asynchronous: true, outcome: 'timeout' },
])('shares one policy listener and detaches $count grants after $outcome (async=$asynchronous)', async ({ count, asynchronous, outcome }) => {
    const serverDir = join(mocks.root, 'server');
    mkdirSync(serverDir, { recursive: true, mode: 0o700 });
    const sock = socketPathFor(serverDir);
    const instanceId = '8617a6c9-c6aa-449b-8fce-9dc0b6e9c86c';
    const deferred: Array<() => void> = [];
    const grantPaths: string[] = [];

    const server = createServer(socket => {
        let buf = '';
        socket.setEncoding('utf8');
        socket.on('data', chunk => {
            buf += chunk;
            while (buf.includes('\n')) {
                const idx = buf.indexOf('\n');
                const line = buf.slice(0, idx);
                buf = buf.slice(idx + 1);
                const msg = JSON.parse(line);
                if (msg.type === 'hello') {
                    socket.write(JSON.stringify({
                        id: msg.id,
                        success: true,
                        data: {
                            protocolVersion: 1,
                            instanceId,
                            capabilities: [
                                'runtime-state-v1',
                                'runtime-subscriptions-v1',
                                'runtime-background-state-v1',
                                'runtime-background-execution-v1',
                                'runtime-background-admission-v2',
                            ],
                        },
                    }) + '\n');
                } else if (msg.type === 'runtime_subscribe' || msg.type === 'runtime_get_snapshot') {
                    socket.write(JSON.stringify({
                        id: msg.id,
                        success: true,
                        data: { status: 'ready', instanceId, seq: 1, rows: [], scopeRevision: 'r1' },
                    }) + '\n');
                } else if (msg.type === 'runtime_background_tool') {
                    grantPaths.push(join(mocks.root, 'background-tool-admission', `${msg.authority.id}.json`));
                    deferred.push(() => {
                        socket.write(JSON.stringify({
                            id: msg.id,
                            success: true,
                            data: { content: [{ type: 'text', text: 'ok' }] },
                        }) + '\n');
                    });
                    if (deferred.length === count) server.emit('requestsHeld');
                }
            }
        });
    });

    server.listen(sock);
    await once(server, 'listening');
    writeFileSync(
        join(mocks.root, 'server-registration-v1.json'),
        JSON.stringify({ version: 1, agentDir: mocks.root, serverDir }),
    );

    const policy = createPolicyBus(mocks.root, asynchronous);
    const pi = { events: policy.bus } as any;
    const ctx = {
        cwd: mocks.root,
        isProjectTrusted: () => true,
        sessionManager: {
            getSessionId: () => 'owned-session',
            getBranch: () => [{ id: 'entry-1' }],
            getSessionFile: () => undefined,
        },
    } as any;
    observeForegroundSandboxPolicy(pi);
    await new Promise(resolve => setImmediate(resolve));

    try {
        if (outcome === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const ready = once(server, 'requestsHeld');
        const requests = Array.from({ length: count }, (_, i) =>
            requestBackgroundTool(pi, ctx, `k/${i}`, 'bg_task_status', { id: `bgs_${i}` }, {}));
        const pending = Promise.allSettled(requests);
        await Promise.race([ready, ...requests]);
        expect(new Set(grantPaths).size).toBe(count);
        // One existing policy mirror delivers to all pending grants.
        expect(policy.bus.listenerCount(FOREGROUND_SANDBOX_POLICY_CHANNEL)).toBe(1);

        // Previously this triggered sum_{k=0}^{N} N!/k! synchronous re-publishes.
        policy.resetPublishes();
        policy.bus.emit(FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL, undefined);
        await new Promise(resolve => setImmediate(resolve));
        expect(policy.publishes).toBe(1);
        for (const grantPath of grantPaths) {
            expect(existsSync(grantPath)).toBe(true);
        }

        if (outcome === 'timeout') {
            await vi.advanceTimersByTimeAsync(5_000);
            for (const result of await pending) {
                expect(result).toMatchObject({ status: 'rejected', reason: { message: 'runtime-unhealthy: runtime_background_tool timed out' } });
            }
        } else {
            policy.resetPublishes();
            policy.changePolicy('enabled');
            policy.changePolicy('disabled');
            await new Promise(resolve => setImmediate(resolve));
            expect(policy.publishes).toBe(2);
            for (const path of grantPaths) expect(existsSync(path)).toBe(false);
            for (const resolve of deferred) resolve();
            await Promise.all(requests);
        }

        // A leaked callback would remove a new file at its old grant path.
        for (const path of grantPaths) writeFileSync(path, 'replacement', { flag: 'wx' });
        policy.bus.emit(FOREGROUND_SANDBOX_POLICY_CHANNEL, { state: 'enabled', background: null });
        await new Promise(resolve => setImmediate(resolve));
        for (const path of grantPaths) expect(existsSync(path)).toBe(true);
        expect(policy.bus.listenerCount(FOREGROUND_SANDBOX_POLICY_CHANNEL)).toBe(1);
    } finally {
        closeBackgroundObservation(pi);
        server.close();
    }
});
