// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/supervisor-review-schema.ts. Do not edit directly.
// Generated from packages/operation-coordinator/src/supervisor-review-schema.ts. Do not edit directly.
export const SUPERVISOR_RECIPIENT_INDEX = `CREATE INDEX IF NOT EXISTS supervisor_recipient ON supervisor_reviews(
    json_extract(owner_json, '$.workspace'), json_extract(owner_json, '$.sessionId'), seq)
    WHERE decision = 'confirmed' AND json_extract(owner_json, '$.kind') = 'parent-session'
    AND json_extract(owner_json, '$.assignmentId') IS NULL`;
export const SUPERVISOR_DELIVERY_CLAIMS_DDL = `CREATE TABLE IF NOT EXISTS supervisor_delivery_claims (
    review_seq INTEGER PRIMARY KEY REFERENCES supervisor_review_deliveries(review_seq),
    claim_id TEXT NOT NULL,
    writer_id TEXT NOT NULL
)`;
// Install additively so a compatible older writer still advances the new recipient's cursor.
export const SUPERVISOR_RECIPIENT_REVISION_DDL = `CREATE TRIGGER IF NOT EXISTS supervisor_recipient_enqueue
    AFTER INSERT ON supervisor_review_deliveries WHEN NEW.status = 'pending' BEGIN
    INSERT INTO coordinator_state(key, value)
    SELECT 'supervisor-recipient:' || json_array(json_extract(owner_json, '$.workspace'), json_extract(owner_json, '$.sessionId')), '1'
    FROM supervisor_reviews WHERE seq = NEW.review_seq AND decision = 'confirmed'
        AND json_extract(owner_json, '$.kind') = 'parent-session' AND json_extract(owner_json, '$.assignmentId') IS NULL
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
END`;
export const SUPERVISOR_REVIEW_DDL = [
    `CREATE TABLE IF NOT EXISTS supervisor_reviews (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK(kind IN ('review', 'missed-trigger')),
        owner_json TEXT NOT NULL,
        scenario TEXT NOT NULL,
        subject TEXT NOT NULL,
        outcome_revision TEXT NOT NULL,
        evidence_revision TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        original_text TEXT,
        verification TEXT,
        decision TEXT CHECK(decision IN ('pending', 'confirmed', 'dismissed', 'stale')),
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        opened_at INTEGER,
        decided_at INTEGER,
        timing_rating TEXT,
        advice_rating TEXT,
        timing_rated_at INTEGER,
        advice_rated_at INTEGER,
        UNIQUE(owner_json, kind, scenario, subject, outcome_revision, evidence_revision),
        CHECK((kind = 'review') = (original_text IS NOT NULL AND verification IS NOT NULL AND decision IS NOT NULL))
    )`,
    `CREATE INDEX IF NOT EXISTS supervisor_pending_owner ON supervisor_reviews(owner_json, seq) WHERE decision = 'pending'`,
    `CREATE INDEX IF NOT EXISTS supervisor_pending ON supervisor_reviews(seq) WHERE decision = 'pending'`,
    `CREATE INDEX IF NOT EXISTS supervisor_history_owner ON supervisor_reviews(owner_json, seq)`,
    SUPERVISOR_RECIPIENT_INDEX,
    `CREATE TABLE IF NOT EXISTS supervisor_review_deliveries (
        review_seq INTEGER PRIMARY KEY REFERENCES supervisor_reviews(seq),
        delivery_id TEXT NOT NULL UNIQUE,
        approved_text TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'stale', 'delivered')),
        queued_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_attempt_at INTEGER,
        stale_at INTEGER,
        entry_id TEXT,
        delivered_at INTEGER,
        receipted_at INTEGER,
        CHECK((status = 'delivered') = (entry_id IS NOT NULL AND delivered_at IS NOT NULL AND receipted_at IS NOT NULL))
    )`,
    `CREATE INDEX IF NOT EXISTS supervisor_pending_deliveries ON supervisor_review_deliveries(review_seq) WHERE status = 'pending'`,
    `CREATE TABLE IF NOT EXISTS supervisor_review_attempts (
        review_seq INTEGER NOT NULL REFERENCES supervisor_review_deliveries(review_seq),
        attempt_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        PRIMARY KEY (review_seq, attempt_id)
    ) WITHOUT ROWID`,
    SUPERVISOR_DELIVERY_CLAIMS_DDL,
    SUPERVISOR_RECIPIENT_REVISION_DDL,
];
export const SUPERVISOR_HANDOFF_CHANGES = {
    supervisor_owner_review_change: `CREATE TRIGGER IF NOT EXISTS supervisor_owner_review_change AFTER UPDATE ON supervisor_reviews
    WHEN NEW.scenario IN ('scope-review', 'commitment-followup') BEGIN
    INSERT INTO supervisor_event_changes(event_seq, workspace, session_id, trigger_type, result)
    SELECT seq, workspace, session_id, trigger_type, result FROM supervisor_events WHERE id = NEW.subject;
END`,
    supervisor_owner_delivery_change: `CREATE TRIGGER IF NOT EXISTS supervisor_owner_delivery_change AFTER UPDATE ON supervisor_review_deliveries
    BEGIN
    INSERT INTO supervisor_event_changes(event_seq, workspace, session_id, trigger_type, result)
    SELECT e.seq, e.workspace, e.session_id, e.trigger_type, e.result FROM supervisor_reviews r
    JOIN supervisor_events e ON e.id = r.subject WHERE r.seq = NEW.review_seq AND r.scenario IN ('scope-review', 'commitment-followup');
END`,
    supervisor_handoff_review_change: `CREATE TRIGGER IF NOT EXISTS supervisor_handoff_review_change AFTER UPDATE ON supervisor_reviews
    WHEN NEW.scenario = 'unverified-handoff' BEGIN
    INSERT INTO supervisor_event_changes(event_seq, workspace, session_id, trigger_type, result)
    SELECT seq, workspace, session_id, trigger_type, result FROM supervisor_events WHERE id = NEW.subject;
END`,
    supervisor_handoff_delivery_change: `CREATE TRIGGER IF NOT EXISTS supervisor_handoff_delivery_change AFTER UPDATE ON supervisor_review_deliveries
    WHEN EXISTS (SELECT 1 FROM supervisor_reviews WHERE seq = NEW.review_seq AND scenario = 'unverified-handoff') BEGIN
    INSERT INTO supervisor_event_changes(event_seq, workspace, session_id, trigger_type, result)
    SELECT e.seq, e.workspace, e.session_id, e.trigger_type, e.result FROM supervisor_reviews r
    JOIN supervisor_events e ON e.id = r.subject WHERE r.seq = NEW.review_seq;
END`,
};
export const SUPERVISOR_EVENT_SUBJECT = `COALESCE(json_extract(observation_json, '$.subjectId'), json_extract(observation_json, '$.outcomeRevision'))`;
export const SUPERVISOR_EVENT_BRANCH = `json_extract(observation_json, '$.branch')`;
export const SUPERVISOR_EVENT_SCOPE_REVISION = `json_extract(observation_json, '$.outcomeRevision')`;
export const SUPERVISOR_ACCEPTED_FINDING = `json_extract(observation_json, '$.investigation.status') = 'accepted'`;
export const SUPERVISOR_PENDING_PUBLICATION = `json_extract(observation_json, '$.publishReview') = 1 AND review_id IS NULL`;
export const SUPERVISOR_MEMORY_DDL = [
    `CREATE INDEX IF NOT EXISTS supervisor_events_subject ON supervisor_events(workspace, session_id, ${SUPERVISOR_EVENT_SUBJECT}, seq)`,
    `CREATE INDEX IF NOT EXISTS supervisor_events_subject_branch ON supervisor_events(workspace, session_id, ${SUPERVISOR_EVENT_SUBJECT}, ${SUPERVISOR_EVENT_BRANCH}, seq)`,
    `CREATE INDEX IF NOT EXISTS supervisor_events_pending_publication ON supervisor_events(seq) WHERE ${SUPERVISOR_PENDING_PUBLICATION}`,
    `CREATE INDEX IF NOT EXISTS supervisor_events_accepted_scope ON supervisor_events(workspace, session_id,
        ${SUPERVISOR_EVENT_SUBJECT}, ${SUPERVISOR_EVENT_SCOPE_REVISION}, seq) WHERE ${SUPERVISOR_ACCEPTED_FINDING}`,
];
export const SUPERVISOR_EVENT_DDL = [
    `CREATE TABLE IF NOT EXISTS supervisor_events (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        workspace TEXT NOT NULL,
        session_id TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        result TEXT NOT NULL,
        observation_json TEXT NOT NULL,
        diagnosis TEXT,
        requested INTEGER NOT NULL DEFAULT 0,
        review_id TEXT REFERENCES supervisor_reviews(id),
        missed_id TEXT REFERENCES supervisor_reviews(id)
    )`,
    ...["workspace", "session_id", "workspace, session_id"].flatMap(scope => ["", "trigger_type, ", "result, ", "trigger_type, result, "].map((filters, i) => `CREATE INDEX IF NOT EXISTS supervisor_events_${scope.replace(/, /g, "_")}_${i}
             ON supervisor_events(${scope}, ${filters}seq)`)),
    `CREATE INDEX IF NOT EXISTS supervisor_events_requested
     ON supervisor_events(workspace, session_id, seq) WHERE requested = 1`,
    ...SUPERVISOR_MEMORY_DDL,
    `CREATE TABLE IF NOT EXISTS supervisor_event_changes (
        seq INTEGER PRIMARY KEY,
        event_seq INTEGER NOT NULL REFERENCES supervisor_events(seq),
        workspace TEXT NOT NULL,
        session_id TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        result TEXT NOT NULL
    )`,
    ...["workspace", "session_id", "workspace, session_id"].flatMap(scope => ["", "trigger_type, ", "result, ", "trigger_type, result, "].map((filters, i) => `CREATE INDEX IF NOT EXISTS supervisor_event_changes_${scope.replace(/, /g, "_")}_${i}
             ON supervisor_event_changes(${scope}, ${filters}seq)`)),
    ...["INSERT", "UPDATE"].map(action => `CREATE TRIGGER IF NOT EXISTS supervisor_events_${action.toLowerCase()}_change
        AFTER ${action} ON supervisor_events BEGIN
        INSERT INTO supervisor_event_changes(event_seq, workspace, session_id, trigger_type, result)
        VALUES(NEW.seq, NEW.workspace, NEW.session_id, NEW.trigger_type, NEW.result);
        END`),
    `CREATE TRIGGER IF NOT EXISTS supervisor_events_review_change AFTER UPDATE ON supervisor_reviews
        WHEN NEW.scenario = 'stall-diagnosis' BEGIN
        INSERT INTO supervisor_event_changes(event_seq, workspace, session_id, trigger_type, result)
        SELECT seq, workspace, session_id, trigger_type, result FROM supervisor_events WHERE id = NEW.subject;
        END`,
    `CREATE TRIGGER IF NOT EXISTS supervisor_events_delivery_change AFTER UPDATE ON supervisor_review_deliveries BEGIN
        INSERT INTO supervisor_event_changes(event_seq, workspace, session_id, trigger_type, result)
        SELECT e.seq, e.workspace, e.session_id, e.trigger_type, e.result FROM supervisor_reviews r
        JOIN supervisor_events e ON e.id = r.subject WHERE r.seq = NEW.review_seq AND r.scenario = 'stall-diagnosis';
    END`,
    ...Object.values(SUPERVISOR_HANDOFF_CHANGES),
];
