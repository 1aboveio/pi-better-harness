import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { openStore } from "../../index.ts";
import { ensureSchema } from "../../src/schema.ts";
import { createContext } from "../../src/sqlite.ts";

let store;
let db;
const owner = { kind: "parent-session", workspace: "/coordination-fixture", sessionId: "foreground" };

// Frozen schema-4 SQL for shallow CI checkouts. The local acceptance can run
// the exact merged-base store, including through an already-open connection.
function openLegacy(path) {
    const connection = new DatabaseSync(path);
    db = connection;
    connection.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL");
    ensureSchema(createContext(connection));
    return {
        registerOperation(input) {
            connection.prepare(`INSERT INTO operations(operation_id, task_id, launch_token, owner_kind, owner_session_id,
                owner_workspace, observer_kind, observer_version, phase, health, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', 'active', 1, 1)`).run(input.operationId, input.taskId, input.launchToken,
                input.owner.kind, input.owner.sessionId, input.owner.workspace, input.observer.kind, input.observer.version);
        },
        recordSupervision({ operationId, health }) {
            connection.prepare("UPDATE operations SET health=? WHERE operation_id=?").run(health, operationId);
        },
        getOperation(id) {
            const row = connection.prepare("SELECT phase, health, terminal_outcome AS terminalOutcome FROM operations WHERE operation_id=?").get(id);
            return row ? { ...row } : null;
        },
        close() { connection.close(); db = undefined; },
    };
}

process.on("message", async ({ action, path, protocol, role, buildId, legacy, id, announceAttempt }) => {
    try {
        let result;
        if (action === "open") {
            const open = legacy === "fixture" ? ({ path }) => openLegacy(path)
                : legacy ? (await import(pathToFileURL(legacy).href)).openStore : openStore;
            if (announceAttempt) process.send({ attempting: true });
            store = open({ path, coordination: { requires: { protocol }, ...(role && { enrolled: { role, buildId } }) } });
            result = store.coordinationStatus?.() ?? null;
        } else if (action === "register") {
            store.registerOperation({ operationId: id, taskId: `task-${id}`, launchToken: `launch-${id}`, owner,
                observer: { kind: "local-supervisor", version: "1" } });
        } else if (action === "supervise") {
            store.recordSupervision({ operationId: id, owner, health: "unmonitored", reason: "fixture supervisor stopped" });
        } else if (action === "read") {
            const record = store.getOperation(id);
            result = { phase: record.phase, health: record.health, terminalOutcome: record.terminalOutcome };
        } else if (action === "contract") {
            result = store.contractCoordination();
        } else if (action === "close") {
            store.close();
            store = undefined;
        }
        process.send({ ok: true, result });
    } catch (error) {
        // A refused open can still own a fixture connection. Keep failures local.
        if (action === "open" && db) { db.close(); db = undefined; }
        process.send({ ok: false, code: error.code, message: error.message });
    }
});
