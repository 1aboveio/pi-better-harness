// Generated fixed launch domain from packages/pi-better-background-tasks/src/managed-task-owner.ts. Do not edit directly.
import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isPrivateRuntimePath } from './shared-windows-native.mjs';
import { SCHEMA_VERSION } from "./shared-operation-coordinator/src/types.domain.mjs";
import { backgroundRequestStorageKey } from "./shared-operation-coordinator/src/background-requests.domain.mjs";
const launchTools = new Set(['bg_task_spawn', 'bg_task_watch', 'bg_task_spawn_batch', 'bg_task']);
const ownerToken = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Find the original daemon in the receipt journal using the owning branch's exact launch key. */
export function readManagedTaskOwner(root, workspace, sessionId, branch, taskId) {
    const refused = () => new Error('not_accepted: task belongs to another execution owner or its original Managed Background owner cannot be verified');
    const keys = new Map();
    for (const entry of branch) {
        if (entry.type !== 'message' || entry.message.role !== 'toolResult')
            continue;
        const result = entry.message;
        if (result.isError || !launchTools.has(result.toolName))
            continue;
        const details = result.details;
        if (details?.id === taskId || Array.isArray(details?.launched) && details.launched.some(item => item?.id === taskId)) {
            keys.set(result.toolCallId, entry.id);
        }
    }
    if (keys.size !== 1 || !sessionId)
        throw refused();
    const [key, entryId] = keys.entries().next().value;
    const path = join(root, 'operation-coordinator.sqlite');
    const owner = JSON.stringify([workspace, sessionId]);
    try {
        const verifiedFile = (suffix) => {
            const file = path + suffix, stat = lstatSync(file, { throwIfNoEntry: false });
            if (!stat && suffix)
                return;
            // Legacy POSIX coordinator files can be group-readable. They must exclude other writers.
            if (!stat?.isFile() || stat.nlink !== 1 || !(process.platform === 'win32' ? isPrivateRuntimePath(file, stat)
                : stat.uid === process.getuid?.() && !(stat.mode & 0o022)))
                throw refused();
            return `${stat.dev}:${stat.ino}`;
        };
        const identity = verifiedFile('');
        for (const suffix of ['-wal', '-shm', '-journal'])
            verifiedFile(suffix);
        const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
        const db = new DatabaseSync(path, { readOnly: true });
        try {
            db.exec('BEGIN');
            const schema = db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()?.value;
            if (schema !== String(SCHEMA_VERSION) || db.prepare("SELECT 1 FROM schema_meta WHERE key='shared_background_layout'").get())
                throw refused();
            const value = db.prepare('SELECT value FROM coordinator_state WHERE key=? AND length(value)<=1048576')
                .get(backgroundRequestStorageKey(owner, key))?.value;
            const receipt = (typeof value === 'string' ? JSON.parse(value) : undefined);
            const instance = receipt?.writerFence?.instance;
            if (verifiedFile('') !== identity || receipt?.state !== 'returned' || receipt.sharedExecution !== undefined || receipt.owner !== owner
                || receipt.key !== key || !receipt.operations?.some(operation => operation.taskId === taskId)
                || typeof instance !== 'string' || !ownerToken.test(instance))
                throw refused();
            return { instanceId: instance, entryId };
        }
        finally {
            db.close();
        }
    }
    catch {
        throw refused();
    }
}
