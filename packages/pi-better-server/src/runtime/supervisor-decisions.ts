import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { reviewRevision } from "./supervisor-admission.ts";
import { openSupervisorDatabase } from "./supervisor-database.ts";

const fields = ["reference", "operation", "host", "resource", "effect"] as const;
type Scope = Record<typeof fields[number], string>;
const questionMs = 120_000;
export const decisionDurationMs = 60 * 60_000;

function exactScope(raw: unknown): Scope {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Missing decision scope");
  const scope = {} as Scope;
  for (const key of fields) {
    const text = (raw as Scope)[key];
    if (typeof text !== "string" || !text.trim() || text !== text.trim() || text.length > 200 || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text)) throw new Error("Invalid decision scope");
    scope[key] = text;
  }
  if (Object.keys(raw).length !== fields.length) throw new Error("Unsupported decision scope field");
  return scope;
}

function withDecisions<T>(root: string, run: (db: DatabaseSync) => T): T {
  const db = openSupervisorDatabase(root, "decisions");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY, state TEXT NOT NULL, expires INTEGER NOT NULL, owner TEXT NOT NULL, token TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS decisions_expiry ON decisions(expires);
      CREATE TABLE IF NOT EXISTS web_requests(
        id TEXT PRIMARY KEY REFERENCES decisions(id) ON DELETE CASCADE, request TEXT UNIQUE NOT NULL,
        revision TEXT NOT NULL, workspace TEXT NOT NULL, scope TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS web_owners(
        request TEXT NOT NULL REFERENCES web_requests(request) ON DELETE CASCADE, session TEXT NOT NULL,
        PRIMARY KEY(request, session)
      );
      CREATE INDEX IF NOT EXISTS decisions_pending ON decisions(state, expires);
      CREATE INDEX IF NOT EXISTS web_requests_revision ON web_requests(revision);
    `);
    return run(db);
  } finally { db.close(); }
}

/** Execution still requires normal tool authorization. Owner RPCs can request and read decisions only. */
export function supervisorDecision(root: string, owner: { cwd: string; sessionId: string; projectTrusted: boolean },
  command: Record<string, unknown>, now = Date.now()) {
  if (!owner.projectTrusted) throw new Error("Supervisor decisions require a trusted workspace");
  const revision = reviewRevision(root, "shared-decisions");
  if (!revision) return { status: "disabled" };
  const scope = exactScope(command.scope);
  const key = createHash("sha256").update(JSON.stringify([owner.cwd, scope])).digest("hex");
  const requesting = command.action === "decision-request";
  if (!requesting && command.action !== "decision-query") throw new Error("Unsupported decision action");
  return withDecisions(root, db => {
    if (requesting) db.exec("BEGIN IMMEDIATE");
    const row = db.prepare(`SELECT state, expires, request FROM decisions LEFT JOIN web_requests USING(id)
      WHERE id=? AND expires>? AND (revision=? OR (revision IS NULL AND state IN ('approved', 'denied')))`).get(key, now, revision);
    if (!requesting) {
      if (command.token !== undefined && row?.request !== command.token) return { status: row ? "stale" : "expired" };
      return { status: row?.state ?? "missing", expires: row?.expires };
    }
    let request = typeof row?.request === "string" ? row.request : undefined;
    if (!row) {
      request = randomUUID();
      db.prepare("DELETE FROM decisions WHERE id=? OR id IN (SELECT id FROM decisions WHERE expires<=? ORDER BY expires LIMIT 64)").run(key, now);
      db.prepare("INSERT INTO decisions VALUES(?, 'pending', ?, ?, '')").run(key, now + questionMs, owner.sessionId);
      db.prepare("INSERT INTO web_requests VALUES(?, ?, ?, ?, ?)").run(key, request, revision, owner.cwd, JSON.stringify(scope));
    }
    if (request && (!row || row.state === "pending")) db.prepare("INSERT OR IGNORE INTO web_owners VALUES(?, ?)").run(request, owner.sessionId);
    db.exec("COMMIT");
    return { status: row?.state ?? "pending", expires: row?.expires ?? now + questionMs, token: request };
  });
}

/** The daemon calls this only after consuming the authenticated Console request grant. */
export function answerSupervisorDecision(root: string, command: Record<string, unknown>, now = Date.now()) {
  const revision = reviewRevision(root, "shared-decisions");
  if (!revision || typeof command.requestId !== "string" || !/^[0-9a-f-]{36}$/.test(command.requestId) ||
      (command.answer !== "approved" && command.answer !== "denied")) throw new Error("Invalid operation authorization.");
  const { requestId, answer } = command;
  return withDecisions(root, db => {
    const expires = now + decisionDurationMs;
    const update = db.prepare(`UPDATE decisions SET state=?, expires=? WHERE state='pending' AND expires>?
      AND id=(SELECT id FROM web_requests WHERE request=? AND revision=?)`).run(answer, expires, now, requestId, revision);
    if (!update.changes) throw new Error("This authorization was already answered or expired. Refresh Pending.");
    return { status: answer, expires };
  });
}

export function pendingSupervisorDecisions(root: string, list: boolean, now = Date.now()) {
  const revision = reviewRevision(root, "shared-decisions");
  if (!revision) return { count: 0, authorizations: [] };
  return withDecisions(root, db => {
    const count = db.prepare(`SELECT count(*) AS count FROM decisions JOIN web_requests USING(id)
      WHERE state='pending' AND expires>? AND revision=?`).get(now, revision)?.count as number;
    if (!list) return { count, authorizations: [] };
    const rows = db.prepare(`SELECT request, workspace, scope, expires FROM decisions JOIN web_requests USING(id)
      WHERE state='pending' AND expires>? AND revision=? ORDER BY expires, request LIMIT 32`).all(now, revision);
    const owners = db.prepare("SELECT session FROM web_owners WHERE request=? ORDER BY session");
    return { count, authorizations: rows.map(row => ({ id: row.request, workspace: row.workspace,
      scope: JSON.parse(row.scope as string) as Scope, expires: row.expires, durationMinutes: decisionDurationMs / 60_000,
      owners: owners.all(row.request!).map(owner => owner.session) })) };
  });
}
