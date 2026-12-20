// Generated from packages/operation-coordinator/src/compatibility.ts. Do not edit directly.
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { StoreError } from "./errors.ts";
import { getRow, getRows, run, type StoreContext } from "./sqlite.ts";
import { SCHEMA_VERSION } from "./types.ts";

export const COORDINATION_PROTOCOL = 2;
export const OPERATION_RECORD_VERSION = 1;
export const OPERATION_REVISIONS = "operation-revisions-v1";
export const SHARED_OBSERVATION_ADMISSION = "shared-observation-writer-admission-v1";
export const OBSERVATION_SHARED_LAYOUT = "2";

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
const WORKER_EXCLUSION = "enrolled_worker_exclusion";
const AUTHORITY_GUARDS = "coordination_authority_guards";
const SCAN_CURSOR = "coordination_contraction_cursor";
const INSPECTION_LIMIT = 256;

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

export function verifyCoordination(ctx: StoreContext, protocol: number, sharedBackground?: true): CoordinationStatus {
    const row = getRow(ctx, `SELECT value AS schema,
        (SELECT value FROM schema_meta WHERE key=?) AS layout,
        (SELECT value FROM schema_meta WHERE key=?) AS floor,
        (SELECT value FROM schema_meta WHERE key=?) AS record_version${sharedBackground
        ? ", (SELECT value FROM schema_meta WHERE key='shared_background_layout') AS shared_layout" : ""}
        FROM schema_meta WHERE key='schema_version'`,
        LAYOUT, PROTOCOL_FLOOR, RECORD_VERSION);
    const schema = Number(row?.schema);
    const floor = schema === CONTRACTED_SCHEMA ? 2 : 1;
    if (![SCHEMA_VERSION, ENROLLED_SCHEMA, CONTRACTED_SCHEMA].includes(schema) || row?.schema !== String(schema)
        || row.layout !== (schema === CONTRACTED_SCHEMA ? "2" : "1")
        || row.floor !== String(floor) || row.record_version !== String(OPERATION_RECORD_VERSION)
        || (sharedBackground && (schema !== SCHEMA_VERSION || (row.shared_layout !== "1" && row.shared_layout !== OBSERVATION_SHARED_LAYOUT)))) {
        throw new StoreError("coordination-compatibility", "Unknown or missing coordinator layout, protocol floor or operation record version. Reopen with a compatible build. Records are left in place.");
    }
    if (protocol < floor) {
        throw new StoreError("coordination-compatibility", `Coordination protocol ${protocol} is below this store's minimum ${floor}. Start a compatible build.`);
    }
    const capabilities = [OPERATION_REVISIONS];
    if (sharedBackground && row.shared_layout === OBSERVATION_SHARED_LAYOUT) capabilities.push(SHARED_OBSERVATION_ADMISSION);
    return { storageSchema: schema, minimumProtocol: floor, protocol, operationRecordVersion: OPERATION_RECORD_VERSION, capabilities };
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
    launchIntent: ["accepted", "returned"],
    launchAttempt: ["prepared", "spawned"],
} as const;

function unknownStates(row: "OLD" | "NEW", columns: Record<string, readonly string[]>): string[] {
    return Object.entries(columns).map(([column, values]) =>
        `${row}.${column} NOT IN (${values.map(value => `'${value}'`).join(",")})`);
}

const unknownLayout = `NOT EXISTS (SELECT 1 FROM schema_meta layout, schema_meta schema, schema_meta floor, schema_meta record
    WHERE layout.key='${LAYOUT}' AND schema.key='schema_version' AND floor.key='${PROTOCOL_FLOOR}'
    AND record.key='${RECORD_VERSION}' AND record.value='${OPERATION_RECORD_VERSION}'
    AND ((layout.value='1' AND schema.value IN ('4','5') AND floor.value='1')
        OR (layout.value='2' AND schema.value='6' AND floor.value='2')))`;

function unknownLaunchAttempts(row: "OLD" | "NEW" | "intent"): string {
    const attempts = `${row}.attempts`;
    const states = RECORD_STATES.launchAttempt.map(state => `'${state}'`).join(",");
    return `CASE WHEN NOT json_valid(${attempts}) THEN 1
        WHEN json_type(${attempts}) <> 'array' THEN 1
        ELSE EXISTS (SELECT 1 FROM json_each(${attempts}) AS attempt WHERE CASE
            WHEN attempt.type <> 'object' THEN 1
            ELSE json_type(attempt.value, '$.id') IS NOT 'text' OR json_extract(attempt.value, '$.id') = ''
                OR COALESCE(json_extract(attempt.value, '$.state') NOT IN (${states}), 1) END) END`;
}

function guardTable(ctx: StoreContext, table: string, columns: Record<string, readonly string[]> = {}, managedLaunch = false): void {
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const conditions = [unknownLayout];
        if (managedLaunch) conditions.push("(SELECT value FROM schema_meta WHERE key='schema_version') <> '4'");
        if (event !== "INSERT") conditions.push(...unknownStates("OLD", columns));
        if (event !== "DELETE") conditions.push(...unknownStates("NEW", columns));
        const name = `coordination_${table}_${event.toLowerCase()}`;
        if (table === "subagent_launch_intents") {
            if (event !== "INSERT") conditions.push(unknownLaunchAttempts("OLD"));
            if (event !== "DELETE") conditions.push(unknownLaunchAttempts("NEW"));
            ctx.db.exec(`DROP TRIGGER IF EXISTS ${name}`);
        }
        ctx.db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} BEFORE ${event} ON ${table}
            WHEN ${conditions.join(" OR ")}
            BEGIN SELECT RAISE(ABORT, 'coordination-compatibility: unsupported layout or record state'); END`);
    }
}

function installManagedLaunchJournal(ctx: StoreContext): void {
    // The prior client can create these tables as soon as expansion commits.
    ctx.db.exec(`CREATE TABLE IF NOT EXISTS subagent_launch_intents (
        owner TEXT NOT NULL, request_key TEXT NOT NULL, digest TEXT NOT NULL,
        epoch INTEGER NOT NULL, state TEXT NOT NULL, attempts TEXT NOT NULL, result TEXT,
        PRIMARY KEY(owner, request_key));
        CREATE TABLE IF NOT EXISTS subagent_management (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), instance TEXT NOT NULL, epoch INTEGER NOT NULL)`);
    guardTable(ctx, "subagent_management", {}, true);
    guardTable(ctx, "subagent_launch_intents", { state: RECORD_STATES.launchIntent }, true);
}

const launchIntentStates = RECORD_STATES.launchIntent.map(state => `'${state}'`).join(",");

export function assertManagedLaunchRecoveryRecords(ctx: StoreContext): void {
    if (getRow(ctx, `SELECT 1 FROM subagent_launch_intents intent
        WHERE intent.state NOT IN (${launchIntentStates}) OR ${unknownLaunchAttempts("intent")} LIMIT 1`)) {
        throw new StoreError("coordination-compatibility", "Managed launch journal contains unsupported records. Run metadata and journal records were left in place.");
    }
}

function installManagedLaunchRecoveryGuard(ctx: StoreContext): void {
    // The pinned manager must advance the epoch before touching task files or
    // claims. It can recover an empty admission, but cannot prove task ownership.
    // The current manager admits its exact epoch inside the ownership transaction.
    ctx.db.exec(`CREATE TABLE IF NOT EXISTS subagent_recovery_admission (epoch INTEGER PRIMARY KEY, instance TEXT NOT NULL);
        CREATE TRIGGER IF NOT EXISTS coordination_subagent_recovery_insert BEFORE INSERT ON subagent_management
        WHEN NOT EXISTS (SELECT 1 FROM subagent_recovery_admission WHERE epoch=NEW.epoch AND instance=NEW.instance)
            AND (EXISTS (SELECT 1 FROM subagent_launch_intents WHERE state NOT IN (${launchIntentStates}) OR attempts <> '[]')
                OR EXISTS (SELECT 1 FROM resume_claims WHERE state IN ('claimed','published')
                    AND (json_extract(lease_json, '$.ownerId') GLOB 'managed-subagents:*'
                        OR json_extract(lease_json, '$.ownerId') GLOB 'subagents:*')))
        BEGIN SELECT RAISE(ABORT, 'coordination-compatibility: managed launch recovery requires a runtime that verifies execution ownership'); END`);
}

function managedLaunchOwnerAvailable(path: string, instance: string | undefined, journalAccess: boolean): boolean {
    if (path === ":memory:") return true;
    try {
        const root = dirname(realpathSync(path));
        const registrationPath = join(root, "server-registration-v1.json");
        const registrationStat = lstatSync(registrationPath, { throwIfNoEntry: false });
        if (!registrationStat) return true;
        if (!registrationStat.isFile()) return false;
        const registration = JSON.parse(readFileSync(registrationPath, "utf8"));
        const { serverDir } = registration;
        if (registration.version !== 1 || registration.agentDir !== root || typeof serverDir !== "string"
            || !isAbsolute(serverDir) || realpathSync(serverDir) !== serverDir) return false;
        const lock = join(serverDir, "daemon-owner");
        const stat = lstatSync(lock, { throwIfNoEntry: false });
        if (!instance) return !journalAccess && !stat;
        if (!stat?.isDirectory() || !/^[a-f0-9-]{36}$/.test(instance)) return false;
        const [name, extra] = readdirSync(lock, { withFileTypes: true });
        if (!name?.isFile() || extra || name.name !== `owner-${instance}.json`) return false;
        const owner = JSON.parse(readFileSync(join(lock, name.name), "utf8"));
        return owner.pid === process.pid && owner.token === instance;
    } catch {
        return false;
    }
}

/** Called with the SQLite write lock. The registered daemon claims its transport
 * before opening SQLite and holds it through recovery and shutdown. A daemon
 * starting after this check will see the guard before acquiring its epoch. */
export function installManagedLaunchAuthority(ctx: StoreContext, path: string, journal?: { instance?: string }): boolean {
    const installed = getRow(ctx, "SELECT value FROM schema_meta WHERE key=?", AUTHORITY_GUARDS)?.value === "5";
    if ((!installed || journal) && !managedLaunchOwnerAvailable(path, journal?.instance, journal !== undefined)) return false;
    if (!installed) {
        installManagedLaunchJournal(ctx);
        installManagedLaunchRecoveryGuard(ctx);
        run(ctx, "UPDATE schema_meta SET value='5' WHERE key=?", AUTHORITY_GUARDS);
    }
    return true;
}

function installAuthorityGuards(ctx: StoreContext): void {
    const version = getRow(ctx, "SELECT value FROM schema_meta WHERE key=?", AUTHORITY_GUARDS)?.value;
    if (version === undefined) {
        for (const table of ["coordinator_state", "discovery_claims", "task_cancellation_authorities", "task_cancellation_requests",
            "assignment_bindings", "assignment_attempts", "assignment_outcomes", "assignment_outcome_waits", "assignment_repairs",
            "operation_evidence", "evidence_reads", "evidence_pins", "background_parent_callbacks", "assignment_cleanup_pending",
            "supervisor_reviews", "supervisor_review_deliveries", "supervisor_review_attempts", "supervisor_delivery_claims", "supervisor_events"]) {
            guardTable(ctx, table);
        }
        run(ctx, "INSERT INTO schema_meta VALUES (?, '1')", AUTHORITY_GUARDS);
    } else if (!["1", "2", "3", "4", "5"].includes(String(version))) {
        throw new StoreError("coordination-compatibility", "Unknown coordinator authority guard version. Records are left in place.");
    }
}

export function installCoordination(ctx: StoreContext, schema: number, protocol: number): void {
    if (getRow(ctx, "SELECT 1 FROM schema_meta WHERE key IN (?, ?, ?)", LAYOUT, PROTOCOL_FLOOR, RECORD_VERSION)) {
        verifyCoordination(ctx, protocol);
        installAuthorityGuards(ctx);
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
    for (const [name, columns] of Object.entries(guardedRecords)) guardTable(ctx, name, columns);
    if (schema === ENROLLED_SCHEMA) {
        ctx.db.exec(`CREATE TABLE coordination_consumers (
            id TEXT PRIMARY KEY, pid INTEGER NOT NULL CHECK(pid BETWEEN 1 AND 2147483647),
            role TEXT NOT NULL CHECK(role IN ('owner','worker')), build_id TEXT NOT NULL,
            protocol INTEGER NOT NULL CHECK(protocol IN (1,2))
        ) WITHOUT ROWID;
        CREATE INDEX coordination_consumers_protocol ON coordination_consumers(protocol,id);
        CREATE VIEW subagent_management(singleton,instance,epoch) AS SELECT NULL,NULL,NULL WHERE 0;
        CREATE VIEW subagent_launch_intents(owner,request_key,digest,epoch,state,attempts,result)
            AS SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL WHERE 0`);
        // Only creation can prove the raw worker path was excluded from the beginning.
        run(ctx, "INSERT INTO schema_meta VALUES (?, '1')", WORKER_EXCLUSION);
    }
    run(ctx, "INSERT INTO schema_meta VALUES (?, '1'), (?, '1'), (?, ?)", LAYOUT, PROTOCOL_FLOOR, RECORD_VERSION, String(OPERATION_RECORD_VERSION));
    installAuthorityGuards(ctx);
}

/** Only ESRCH proves absence. Live reused PIDs and uninspectable processes defer. */
function processAbsent(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return false;
    try { process.kill(pid, 0); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    return false;
}

export function contractCoordination(ctx: StoreContext, consumerId: string | undefined): boolean {
    const result = ctx.transaction(() => {
        const schema = getRow(ctx, "SELECT value FROM schema_meta WHERE key='schema_version'")?.value;
        if (schema !== String(ENROLLED_SCHEMA) && schema !== String(CONTRACTED_SCHEMA)) {
            throw new StoreError("migration-deferred", "Legacy Direct, Daemon and worker absence cannot be verified for a store that admitted pre-protocol consumers. Keep the compatible layout.");
        }
        const caller = getRow(ctx, "SELECT protocol FROM coordination_consumers WHERE id=?", consumerId ?? null);
        if (caller?.protocol !== COORDINATION_PROTOCOL) {
            throw new StoreError("coordination-compatibility", "Contraction requires an enrolled protocol 2 consumer.");
        }
        verifyCoordination(ctx, COORDINATION_PROTOCOL);
        if (getRow(ctx, "SELECT value FROM schema_meta WHERE key=?", WORKER_EXCLUSION)?.value !== "1"
            || getRow(ctx, "SELECT count(*) AS views FROM sqlite_master WHERE type='view' AND name IN ('subagent_management','subagent_launch_intents')")?.views !== 2) {
            throw new StoreError("migration-deferred", "Legacy managed worker exclusion cannot be verified for this store. Keep the compatible layout.");
        }
        if (schema === String(CONTRACTED_SCHEMA)) return false;
        const cursor = getRow(ctx, "SELECT value FROM schema_meta WHERE key=?", SCAN_CURSOR)?.value;
        const page = (after: string) => getRows(ctx, "SELECT id, pid, role FROM coordination_consumers WHERE protocol=1 AND id>? ORDER BY id LIMIT ?", after, INSPECTION_LIMIT);
        let old = page(typeof cursor === "string" ? cursor : "");
        if (old.length === 0 && cursor) old = page("");
        let blocked: Record<string, unknown> | undefined;
        const checked = new Map<number, boolean>();
        for (const consumer of old) {
            const pid = Number(consumer.pid);
            const absent = checked.get(pid) ?? processAbsent(pid);
            checked.set(pid, absent);
            if (absent) run(ctx, "DELETE FROM coordination_consumers WHERE id=? AND protocol=1", String(consumer.id));
            else blocked ??= consumer;
        }
        if (getRow(ctx, "SELECT 1 FROM coordination_consumers WHERE protocol=1 LIMIT 1")) {
            if (old.length === INSPECTION_LIMIT) run(ctx, "INSERT OR REPLACE INTO schema_meta VALUES (?, ?)", SCAN_CURSOR, String(old.at(-1)!.id));
            else run(ctx, "DELETE FROM schema_meta WHERE key=?", SCAN_CURSOR);
            return blocked
                ? `Incompatible ${blocked.role} PID ${blocked.pid} is live or cannot be verified absent. Stop it and any incompatible workers before retrying.`
                : "More incompatible enrollments remain after this inspection batch. Retry contraction to continue.";
        }
        ctx.db.exec(`ALTER TABLE ${revisionTable(ENROLLED_SCHEMA)} RENAME TO ${revisionTable(CONTRACTED_SCHEMA)}`);
        run(ctx, "DELETE FROM schema_meta WHERE key=?", SCAN_CURSOR);
        run(ctx, "UPDATE schema_meta SET value=? WHERE key='schema_version'", String(CONTRACTED_SCHEMA));
        run(ctx, "UPDATE schema_meta SET value='2' WHERE key IN (?, ?)", LAYOUT, PROTOCOL_FLOOR);
        return true;
    });
    // Keep verified cleanup committed while leaving the layout unchanged on refusal.
    if (typeof result === "string") throw new StoreError("migration-deferred", result);
    return result;
}
