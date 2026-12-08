// Generated from packages/operation-coordinator/src/compatibility.ts. Do not edit directly.
import { StoreError } from "./errors.ts";
import { getRow, getRows, run, type StoreContext } from "./sqlite.ts";

export const COORDINATION_PROTOCOL = 2;
export const OPERATION_RECORD_VERSION = 1;
export const OPERATION_REVISIONS = "operation-revisions-v1";

export interface CoordinationRequirements {
    protocol?: number;
    operationRecordVersion?: number;
    capabilities?: readonly string[];
}

export interface CoordinationAdmission {
    /** Explicitly create a private store that has never admitted pre-protocol consumers. */
    enrolled?: { role: "owner" | "worker"; buildId: string };
    requires?: CoordinationRequirements;
}

export interface CoordinationStatus {
    storageSchema: number;
    minimumProtocol: number;
    protocol: number;
    operationRecordVersion: number;
    capabilities: readonly string[];
}

export const ENROLLED_SCHEMA = 5;
export const CONTRACTED_SCHEMA = 6;
const LAYOUT = "coordination_layout";
const PROTOCOL_FLOOR = "coordination_protocol_min";
const RECORD_VERSION = "operation_record_version";

export function requestedProtocol(requirements: CoordinationRequirements | undefined): number {
    const { protocol = COORDINATION_PROTOCOL, operationRecordVersion = OPERATION_RECORD_VERSION, capabilities = [] } = requirements ?? {};
    if (protocol !== 1 && protocol !== COORDINATION_PROTOCOL) {
        throw new StoreError("coordination-compatibility", `Unsupported coordination protocol ${protocol}. This build supports protocols 1–${COORDINATION_PROTOCOL}.`);
    }
    if (operationRecordVersion !== OPERATION_RECORD_VERSION) {
        throw new StoreError("coordination-compatibility", `Unsupported operation record version ${operationRecordVersion}. This build supports version ${OPERATION_RECORD_VERSION}.`);
    }
    if (!Array.isArray(capabilities) || capabilities.some(value => value !== OPERATION_REVISIONS)) {
        throw new StoreError("coordination-compatibility", `Unsupported required coordination capability. This build offers ${OPERATION_REVISIONS}.`);
    }
    return protocol;
}

export function verifyCoordination(ctx: StoreContext, protocol: number): CoordinationStatus {
    const row = getRow(ctx, `SELECT value AS schema,
        (SELECT value FROM schema_meta WHERE key=?) AS layout,
        (SELECT value FROM schema_meta WHERE key=?) AS floor,
        (SELECT value FROM schema_meta WHERE key=?) AS record_version
        FROM schema_meta WHERE key='schema_version'`, LAYOUT, PROTOCOL_FLOOR, RECORD_VERSION);
    const schema = Number(row?.schema);
    const floor = schema === CONTRACTED_SCHEMA ? 2 : 1;
    if (row?.layout !== (schema === CONTRACTED_SCHEMA ? "2" : "1")
        || row.floor !== String(floor) || row.record_version !== String(OPERATION_RECORD_VERSION)) {
        throw new StoreError("coordination-compatibility", "Unknown or missing coordinator layout, protocol floor or operation record version. Reopen with a compatible build. Records are left in place.");
    }
    if (protocol < floor) {
        throw new StoreError("coordination-compatibility", `Coordination protocol ${protocol} is below this store's minimum ${floor}. Start a compatible build.`);
    }
    return { storageSchema: schema, minimumProtocol: floor, protocol, operationRecordVersion: OPERATION_RECORD_VERSION, capabilities: [OPERATION_REVISIONS] };
}

export function revisionTable(schema: number): string {
    return schema === CONTRACTED_SCHEMA ? "operation_record_revisions" : "operation_record_revisions_v1";
}

// Read and write paths use the same state vocabulary. In layout 1 the SQL
// guards also apply to already-open legacy connections, which know no protocol.
export const RECORD_STATES = {
    owner: ["parent-session", "worker-conversation"],
    operation: ["running", "terminal"],
    health: ["active", "unmonitored", "lost"],
    outcome: ["succeeded", "failed", "cancelled", "lost"],
    wait: ["registering", "parking", "waiting", "ready", "resuming", "held", "consumed", "cancelled"],
    claim: ["claimed", "published", "released", "invalidated"],
    outbox: ["pending", "claimed", "delivered", "acknowledged", "voided"],
    outboxType: ["dependency-ready", "assignment-outcome"],
} as const;

function unknownStates(row: "OLD" | "NEW", columns: Record<string, readonly string[]>): string[] {
    return Object.entries(columns).map(([column, values]) =>
        `${row}.${column} NOT IN (${values.map(value => `'${value}'`).join(",")})`);
}

export function installCoordination(ctx: StoreContext, schema: number, protocol: number): void {
    if (getRow(ctx, "SELECT 1 FROM schema_meta WHERE key IN (?, ?, ?)", LAYOUT, PROTOCOL_FLOOR, RECORD_VERSION)) {
        verifyCoordination(ctx, protocol);
        return;
    }
    const table = revisionTable(schema);
    ctx.db.exec(`CREATE TABLE ${table} (
        operation_id TEXT PRIMARY KEY REFERENCES operations(operation_id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision > 0)
    ) WITHOUT ROWID`);
    ctx.db.exec(`CREATE VIEW coordination_operation_revisions AS SELECT operation_id, revision FROM ${table}`);
    for (const event of ["INSERT", "UPDATE"]) {
        ctx.db.exec(`CREATE TRIGGER operation_record_revision_${event.toLowerCase()} AFTER ${event} ON operations
            BEGIN INSERT INTO ${table} VALUES (NEW.operation_id,1)
                ON CONFLICT(operation_id) DO UPDATE SET revision=revision+1; END`);
    }
    const guardedRecords = {
        operations: { phase: RECORD_STATES.operation, health: RECORD_STATES.health, terminal_outcome: RECORD_STATES.outcome, owner_kind: RECORD_STATES.owner },
        waits: { phase: RECORD_STATES.wait, owner_kind: RECORD_STATES.owner },
        wait_dependencies: { terminal_outcome: RECORD_STATES.outcome },
        resume_claims: { state: RECORD_STATES.claim },
        outbox_events: { state: RECORD_STATES.outbox, event_type: RECORD_STATES.outboxType, recipient_kind: RECORD_STATES.owner },
    };
    for (const [name, columns] of Object.entries(guardedRecords)) {
        for (const event of ["INSERT", "UPDATE", "DELETE"]) {
            const conditions = [`NOT EXISTS (SELECT 1 FROM schema_meta layout, schema_meta schema, schema_meta floor, schema_meta record
                WHERE layout.key='${LAYOUT}' AND schema.key='schema_version' AND floor.key='${PROTOCOL_FLOOR}'
                AND record.key='${RECORD_VERSION}' AND record.value='${OPERATION_RECORD_VERSION}'
                AND ((layout.value='1' AND schema.value IN ('4','5') AND floor.value='1')
                    OR (layout.value='2' AND schema.value='6' AND floor.value='2')))`];
            if (event !== "INSERT") conditions.push(...unknownStates("OLD", columns));
            if (event !== "DELETE") conditions.push(...unknownStates("NEW", columns));
            ctx.db.exec(`CREATE TRIGGER coordination_${name}_${event.toLowerCase()} BEFORE ${event} ON ${name}
                WHEN ${conditions.join(" OR ")}
                BEGIN SELECT RAISE(ABORT, 'coordination-compatibility: unknown layout or record state'); END`);
        }
    }
    if (schema === ENROLLED_SCHEMA) {
        ctx.db.exec(`CREATE TABLE coordination_consumers (
            id TEXT PRIMARY KEY, pid INTEGER NOT NULL CHECK(pid BETWEEN 1 AND 2147483647),
            role TEXT NOT NULL CHECK(role IN ('owner','worker')), build_id TEXT NOT NULL,
            protocol INTEGER NOT NULL CHECK(protocol IN (1,2))
        ) WITHOUT ROWID`);
    }
    run(ctx, "INSERT INTO schema_meta VALUES (?, '1'), (?, '1'), (?, ?)", LAYOUT, PROTOCOL_FLOOR, RECORD_VERSION, String(OPERATION_RECORD_VERSION));
}

/** Only ESRCH proves absence. Live reused PIDs and uninspectable processes defer. */
function processAbsent(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return false;
    try { process.kill(pid, 0); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    return false;
}

export function contractCoordination(ctx: StoreContext, consumerId: string | undefined): boolean {
    return ctx.transaction(() => {
        const schema = getRow(ctx, "SELECT value FROM schema_meta WHERE key='schema_version'")?.value;
        if (schema !== String(ENROLLED_SCHEMA) && schema !== String(CONTRACTED_SCHEMA)) {
            throw new StoreError("migration-deferred", "Legacy Direct, Daemon and worker absence cannot be verified for a store that admitted pre-protocol consumers. Keep the compatible layout.");
        }
        const caller = getRow(ctx, "SELECT protocol FROM coordination_consumers WHERE id=?", consumerId ?? null);
        if (caller?.protocol !== COORDINATION_PROTOCOL) {
            throw new StoreError("coordination-compatibility", "Contraction requires an enrolled protocol 2 consumer.");
        }
        verifyCoordination(ctx, COORDINATION_PROTOCOL);
        if (schema === String(CONTRACTED_SCHEMA)) return false;
        const old = getRows(ctx, "SELECT id, pid, role FROM coordination_consumers WHERE protocol=1 ORDER BY id LIMIT 257");
        if (old.length > 256) {
            throw new StoreError("migration-deferred", "More than 256 incompatible consumers require inspection. Close incompatible owners and workers before retrying.");
        }
        for (const consumer of old) {
            if (!processAbsent(Number(consumer.pid))) {
                throw new StoreError("migration-deferred", `Incompatible ${consumer.role} PID ${consumer.pid} is live or cannot be verified absent. Stop it and any incompatible workers before retrying.`);
            }
        }
        ctx.db.exec(`ALTER TABLE ${revisionTable(ENROLLED_SCHEMA)} RENAME TO ${revisionTable(CONTRACTED_SCHEMA)}`);
        run(ctx, "DELETE FROM coordination_consumers WHERE protocol=1");
        run(ctx, "UPDATE schema_meta SET value='2' WHERE key IN (?, ?)", LAYOUT, PROTOCOL_FLOOR);
        run(ctx, "UPDATE schema_meta SET value=? WHERE key='schema_version'", String(CONTRACTED_SCHEMA));
        return true;
    });
}
