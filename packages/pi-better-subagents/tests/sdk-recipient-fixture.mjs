import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { observeFixtureChild, stopFixtureChild } from './fixture-child.mjs';
export async function decideRecipientSend(child, request, sendMessage) {
    try { await sendMessage(request.message, request.options, []); child.send({ type: 'send-decision', id: request.id }); }
    catch (error) { child.send({ type: 'send-decision', id: request.id, error: String(error) }); }
}
export async function sdkRecipient({ cwd, sessionId, sent, notes, sendMessage, batchWindowMs }) {
    const directory = mkdtempSync(join(tmpdir(), 'sdk-recipient-'));
    const child = fork(new URL('./sdk-recipient-worker.mjs', import.meta.url), [], { execArgv: ['--import', 'tsx'],
        env: { ...process.env, ...(batchWindowMs === undefined ? {} : { PI_BETTER_CALLBACK_BATCH_MS: String(batchWindowMs) }), RECIPIENT_FIXTURE: JSON.stringify({ cwd, sessionId, directory, preflight: Boolean(sendMessage) }) }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const observation = observeFixtureChild(child);
    child.on('message', message => {
        if (message.sendRequest) {
            const request = message.sendRequest;
            void decideRecipientSend(child, request, sendMessage);
        }
        if (message.delivery) sent.push(message.delivery);
        if (message.notice) notes.push(message.notice);
    });
    const ready = new Promise(resolve => child.on('message', message => { if (message.ready) resolve(); }));
    await Promise.race([ready, once(child, 'exit').then(() => { throw new Error(observation.stderr); })]);
    let sequence = 0, stopping;
    async function request(type, value) {
        if (!child.connected) return;
        const id = ++sequence;
        const done = new Promise((resolve, reject) => { const listener = message => { if (message.id === id && !message.sendRequest) { child.off('message', listener); if (message.error) reject(new Error(message.error)); else resolve(message.value); } }; child.on('message', listener); });
        child.send({ id, type, value }); return done;
    }
    return {
        knownState: () => ({ connected: child.connected, exitCode: child.exitCode, signalCode: child.signalCode }),
        async diagnostics(id) {
            let timer;
            try { return await Promise.race([request('diagnostics', id), new Promise(resolve => {
                timer = setTimeout(() => resolve({ unavailable: 'recipient diagnostics deadline', exitCode: child.exitCode, connected: child.connected, stderr: observation.stderr.slice(-2048) }), 1000);
            })]); } finally { clearTimeout(timer); }
        },
        rows: () => request('rows'), detail: id => request('detail', id), captureBranch: () => request('capture-branch'), branch: id => request('branch', id), busy: () => request('busy'), settle: () => request('settle'),
        async flush() {
            // Observation arrives over a real socket before this explicit batch-boundary check.
            const deadline = Date.now() + 1500;
            while (!await request('pending') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
            return request('flush');
        }, start: () => request('start'), pendingCount: () => request('pending'),
        async failure(value) {
            if (!child.connected) return;
            const id = ++sequence;
            const done = new Promise(resolve => { const listener = message => { if (message.id === id) { child.off('message', listener); resolve(); } }; child.on('message', listener); });
            child.send({ id, type: 'failure', value }); await done;
        },
        close() { return stopping ??= stopFixtureChild(child, { type: 'stop' }); },
    };
}
