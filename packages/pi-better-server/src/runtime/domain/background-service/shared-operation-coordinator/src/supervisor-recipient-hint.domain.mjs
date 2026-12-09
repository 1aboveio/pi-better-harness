// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/supervisor-recipient-hint.ts. Do not edit directly.
// Generated from packages/operation-coordinator/src/supervisor-recipient-hint.ts. Do not edit directly.
import { createHash } from "node:crypto";
import { lstatSync, lutimesSync } from "node:fs";
import { dirname, join } from "node:path";
export function supervisorRecipientHintPath(root, { workspace, sessionId }) {
    const key = createHash("sha256").update(JSON.stringify([workspace, sessionId])).digest("hex");
    return join(root, "catalog-host-admission", `recipient-${key}.wake`);
}
/** Touch an existing listener's marker. Delivery never depends on this file. */
export function hintSupervisorRecipient(database, scope) {
    if (database === ":memory:" || process.platform === "win32")
        return;
    const path = supervisorRecipientHintPath(dirname(database), scope);
    try {
        const directory = lstatSync(dirname(path));
        const file = lstatSync(path);
        const uid = process.getuid?.();
        if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0 ||
            !file.isFile() || file.uid !== uid || (file.mode & 0o077) !== 0 || file.nlink !== 1)
            return;
        const now = new Date();
        lutimesSync(path, now, now);
    }
    catch { /* Absent markers and lost hints are recovered from the durable revision. */ }
}
