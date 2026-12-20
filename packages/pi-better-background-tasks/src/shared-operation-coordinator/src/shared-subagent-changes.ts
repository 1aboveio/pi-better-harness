// Generated from packages/operation-coordinator/src/shared-subagent-changes.ts. Do not edit directly.
import type { StoreContext } from "./sqlite.ts";

export const SHARED_SUBAGENT_CHANGE_RETENTION = 4096;
export const SHARED_SUBAGENT_CHANGE_PAGE = 128;
export const SHARED_SUBAGENT_NOTIFICATION_PAGE = 32;

export function installSharedSubagentChanges(context: StoreContext) {
    context.db.exec(`CREATE TABLE IF NOT EXISTS shared_subagent_change_source_v1 (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation TEXT NOT NULL);
        INSERT OR IGNORE INTO shared_subagent_change_source_v1 VALUES(1, lower(hex(randomblob(16))));
        CREATE TABLE IF NOT EXISTS shared_subagent_changes_v1 (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, owner TEXT NOT NULL, id TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS shared_subagent_bound_owner_v1
            ON shared_subagent_slots_v1(owner,id) WHERE id IS NOT NULL;
        CREATE TRIGGER IF NOT EXISTS shared_subagent_changes_retention_v1 AFTER INSERT ON shared_subagent_changes_v1
        BEGIN DELETE FROM shared_subagent_changes_v1 WHERE seq <= NEW.seq - ${SHARED_SUBAGENT_CHANGE_RETENTION}; END;`);
    for (const [kind, table] of [["slot", "slots"], ["notification", "notifications"]]) {
        for (const [event, action, rows, condition] of [
            ["added", "INSERT", ["NEW"], "1"],
            ["removed", "DELETE", ["OLD"], "1"],
            ["changed", "UPDATE", ["OLD", "NEW"], "OLD.owner IS NOT NEW.owner OR OLD.id IS NOT NEW.id" +
                (kind === "notification" ? " OR OLD.claimed IS NOT NEW.claimed OR OLD.label IS NOT NEW.label OR OLD.outcome IS NOT NEW.outcome" : "")],
        ] as const) {
            const insert = (row: string, when = "1") => `INSERT INTO shared_subagent_changes_v1(kind,owner,id)
                SELECT '${kind}',${row}.owner,${row}.id WHERE ${row}.id IS NOT NULL AND (${when});`;
            context.db.exec(`CREATE TRIGGER IF NOT EXISTS shared_subagent_${kind}_${event}_v1
                AFTER ${action} ON shared_subagent_${table}_v1 WHEN ${condition} BEGIN
                ${rows.length === 2 ? insert("OLD", "OLD.owner IS NOT NEW.owner OR OLD.id IS NOT NEW.id") : ""}
                ${insert(rows.at(-1)!)} END;`);
        }
    }
}

export type SharedSubagentChange = { seq: number; kind: "slot" | "notification"; owner: string; id: string };
export type SharedSubagentNotification = { id: string; owner: string; label: string; outcome: string };
export type SharedSubagentReceipt = "recorded" | "already-recorded" | "unconfirmed";
