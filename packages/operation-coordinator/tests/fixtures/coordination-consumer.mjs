import { pathToFileURL } from "node:url";

let store;
const candidate = new URL("../../index.ts", import.meta.url).href;
const owner = { kind: "parent-session", workspace: "/coordination-fixture", sessionId: "foreground" };

process.on("message", async ({ action, path, protocol, role, buildId, legacy, id, announceAttempt }) => {
    try {
        let result;
        if (action === "open") {
            const { openStore } = await import(legacy ? pathToFileURL(legacy).href : candidate);
            if (announceAttempt) process.send({ attempting: true });
            store = openStore({ path, coordination: { requires: { protocol }, ...(role && { enrolled: { role, buildId } }) } });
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
        } else if (action === "epoch") {
            result = store.cancellationRuntimeEpoch(id);
        } else if (action === "journal") {
            const journal = store.subagentLaunchJournal();
            const epoch = journal.epoch("legacy-manager");
            result = { epoch, state: journal.accept("owner", id, "digest", epoch).state };
        } else if (action === "finish-journal") {
            store.subagentLaunchJournal().finish("owner", id, 1, { status: "complete" });
        } else if (action === "abandon-workers") {
            // Model an unclean process exit with actual enrollments from the public API.
            const { openStore } = await import(candidate);
            const opened = Array.from({ length: 257 }, () => openStore({ path,
                coordination: { requires: { protocol: 1 }, enrolled: { role: "worker", buildId: "abandoned" } } }));
            process.send({ ok: true, result: opened.length }, () => process.exit(0));
            return;
        } else if (action === "close") {
            store.close();
            store = undefined;
        }
        process.send({ ok: true, result });
    } catch (error) {
        process.send({ ok: false, code: error.code, message: error.message });
    }
});
