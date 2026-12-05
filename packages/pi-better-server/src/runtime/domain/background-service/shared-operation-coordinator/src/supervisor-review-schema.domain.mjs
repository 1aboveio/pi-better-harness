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
];
