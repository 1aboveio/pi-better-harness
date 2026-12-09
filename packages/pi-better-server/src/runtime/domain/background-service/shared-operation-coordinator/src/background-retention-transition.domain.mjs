// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/background-retention-transition.ts. Do not edit directly.
// Generated from packages/operation-coordinator/src/background-retention-transition.ts. Do not edit directly.
import { BACKGROUND_RETENTION_TABLE } from "./background-retention-evidence.domain.mjs";
import { getRow, RETENTION_WRITER_FUNCTION, run } from "./sqlite.domain.mjs";
import { SCHEMA_VERSION } from "./types.domain.mjs";
const OPT_IN = "background-retention-writer-capability";
const guardedTables = ["operations", "operation_evidence", "waits", "wait_dependencies", "resume_claims", "evidence_reads",
    "evidence_pins", "outbox_events", "assignment_bindings", "assignment_attempts", "assignment_outcomes", "assignment_outcome_waits",
    "assignment_cleanup_pending", "background_parent_callbacks", "task_cancellation_requests", "task_cancellation_authorities",
    "coordinator_state", "subagent_management", "subagent_launch_intents"];
const events = ["INSERT", "UPDATE", "DELETE"];
export function backgroundRetentionEnabled(ctx) {
    return getRow(ctx, "SELECT value FROM schema_meta WHERE key=?", OPT_IN)?.value === "1";
}
export function requireBackgroundRetentionOptIn(ctx) {
    if (!backgroundRetentionEnabled(ctx)) {
        throw new Error("background-history-retention: explicit opt-in required");
    }
    const gates = getRow(ctx, "SELECT count(*) AS count FROM sqlite_master WHERE type='trigger' AND name GLOB 'background_retention_writer_gate_*'");
    if (Number(gates?.count) !== guardedTables.length * events.length || getRow(ctx, `SELECT ${RETENTION_WRITER_FUNCTION}() AS capable`)?.capable !== 1) {
        throw new Error("background-history-retention: unverified writer gate");
    }
}
/** Fence previously open connections before admitting the first removal. */
export function enableBackgroundRetention(ctx, installFence) {
    if (ctx.transactionDepth)
        throw new Error("Background history opt-in requires an independent commit");
    return ctx.transaction(() => {
        if (getRow(ctx, "SELECT 1 FROM schema_meta WHERE key=?", OPT_IN)) {
            requireBackgroundRetentionOptIn(ctx);
            installFence(ctx);
            return { enabled: true };
        }
        if (getRow(ctx, "SELECT value FROM schema_meta WHERE key='schema_version'")?.value !== String(SCHEMA_VERSION)
            || getRow(ctx, "SELECT 1 FROM schema_meta WHERE key='shared_background_layout'")
            || getRow(ctx, "SELECT 1 FROM sqlite_master WHERE name=?", BACKGROUND_RETENTION_TABLE)) {
            throw new Error("background-history-retention: unqualified store or pre-existing retention reservation state");
        }
        for (const table of guardedTables) {
            if (!getRow(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)) {
                throw new Error("background-history-retention: unqualified coordinator writer layout");
            }
        }
        if (getRow(ctx, `SELECT 1 WHERE
            EXISTS (SELECT 1 FROM operations WHERE phase <> 'terminal' OR terminal_revision = 0 OR terminal_outcome IS NULL
                OR terminal_outcome = 'lost' OR terminal_detail_lost <> 0)
            OR EXISTS (SELECT 1 FROM waits WHERE phase NOT IN ('consumed','cancelled'))
            OR EXISTS (SELECT 1 FROM resume_claims WHERE state IN ('claimed','published'))
            OR EXISTS (SELECT 1 FROM evidence_pins WHERE released_at IS NULL)
            OR EXISTS (SELECT 1 FROM outbox_events WHERE state NOT IN ('acknowledged','voided'))
            OR EXISTS (SELECT 1 FROM assignment_cleanup_pending)
            OR EXISTS (SELECT 1 FROM assignment_bindings b WHERE NOT EXISTS (SELECT 1 FROM assignment_outcomes o WHERE o.assignment_id=b.assignment_id))
            OR EXISTS (SELECT 1 FROM background_parent_callbacks)
            OR EXISTS (SELECT 1 FROM background_parent_callback_migration WHERE done <> 1)
            OR EXISTS (SELECT 1 FROM task_cancellation_requests WHERE result_json IS NULL)
            OR EXISTS (SELECT 1 FROM subagent_launch_intents WHERE state <> 'returned' OR attempts <> '[]')
            OR EXISTS (SELECT 1 FROM coordinator_state WHERE
                (key GLOB 'background-request-v1:*' AND CASE WHEN json_valid(value) THEN json_extract(value,'$.state') IS NOT 'returned' ELSE 1 END)
                OR (key GLOB 'shared-background-callback-v1:*' AND CASE WHEN json_valid(value) THEN json_extract(value,'$.state') IS NOT 'delivered' ELSE 1 END))`)) {
            throw new Error("background-history-retention: protected-work prevents opt-in");
        }
        for (const table of guardedTables)
            for (const event of events) {
                ctx.db.exec(`CREATE TRIGGER background_retention_writer_gate_${table}_${event.toLowerCase()}
                BEFORE ${event} ON ${table} WHEN ${RETENTION_WRITER_FUNCTION}() IS NOT 1
                BEGIN SELECT RAISE(ABORT, 'background-history-retention: unqualified writer'); END`);
            }
        run(ctx, "INSERT INTO schema_meta VALUES (?, '1')", OPT_IN);
        requireBackgroundRetentionOptIn(ctx);
        installFence(ctx);
        return { enabled: true };
    });
}
