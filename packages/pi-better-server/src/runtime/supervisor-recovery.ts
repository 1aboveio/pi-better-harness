import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { DatabaseSync } from "node:sqlite";
import { reviewRevision } from "./supervisor-admission.ts";
import { openSupervisorDatabase } from "./supervisor-database.ts";
import { isSupervisorScopeRevision, supervisorSubject, supervisorSubjectOwner } from "./supervisor-scope.ts";
// @ts-expect-error Generated canonical native grant validation.
import { canonicalSupervisorSessionFile } from "./domain/background-service/managed-authority.domain.mjs";

type Owner = { workspace: string; sessionId: string };
type Commitment = { id: string; outcome: string; action: string; verification: string;
  status: "accepted" | "attempted" | "failed" | "verified"; observed?: string; evidence?: string };
type Update = Commitment & { entry: string; at: string };

function readCommitments(root: string, owner: Owner, branch: SessionEntry[]) {
  let outcome: string | undefined;
  let hasScopedCommitment = false;
  const records = new Map<string, Update[]>();
  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    if (entry.customType === "pi-better-harness:outcome") {
      outcome = (entry.data as { outcome?: { status?: string } } | null)?.outcome?.status === "active" ? entry.id : undefined;
    } else if (entry.customType === "pi-better-harness:supervisor-commitment") {
      const item = entry.data as Commitment | null;
      if (!item || typeof item.id !== "string" || typeof item.outcome !== "string" || typeof item.action !== "string" ||
          typeof item.verification !== "string" || !["accepted", "attempted", "failed", "verified"].includes(item.status)) continue;
      // Keep retired versioned reminders visible after the subject advances.
      if (isSupervisorScopeRevision(item.outcome)) hasScopedCommitment = true;
      else if (item.outcome !== outcome) continue;
      const history = records.get(item.id) ?? [];
      const last = history.at(-1);
      if (last?.status === item.status && last.evidence === item.evidence) continue;
      history.push({ id: item.id, outcome: item.outcome, action: item.action.slice(0, 500), verification: item.verification.slice(0, 500),
        status: item.status, observed: typeof item.observed === "string" ? item.observed.slice(0, 500) : undefined,
        evidence: typeof item.evidence === "string" ? item.evidence.slice(0, 256) : undefined, entry: entry.id, at: entry.timestamp });
      if (history.length > 16) history.splice(0, history.length - 16);
      records.delete(item.id);
      records.set(item.id, history);
    }
  }
  const scopedOwner = hasScopedCommitment ? supervisorSubjectOwner(root, owner.workspace, owner.sessionId) : undefined;
  const scopeRevision = scopedOwner && supervisorSubject(scopedOwner, branch)?.revision;
  return { records, isCurrent: (revision: string) => revision === (isSupervisorScopeRevision(revision) ? scopeRevision : outcome) };
}

export function createSupervisorRecovery(root: string, sources: {
  branch(owner: Owner, file: string): Promise<SessionEntry[] | undefined>;
  allowed(id: string): boolean;
  current(owner: Owner, branch: string, outcome: string): Promise<boolean | undefined> | undefined;
  now?: () => number;
}) {
  const setting = (owner: Owner) => reviewRevision(root, "commitment-followup", owner.sessionId);
  const now = sources.now ?? Date.now;
  function withRecovery<T>(run: (db: DatabaseSync) => T): T {
    const db = openSupervisorDatabase(root, "recovery");
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS owners(workspace TEXT, session TEXT, file TEXT NOT NULL, PRIMARY KEY(workspace, session));
        CREATE TABLE IF NOT EXISTS reminders(workspace TEXT, session TEXT, outcome TEXT, commitment TEXT, due INTEGER NOT NULL,
        PRIMARY KEY(workspace, session, outcome, commitment));`);
      return run(db);
    } finally { db.close(); }
  }
  async function load(owner: Owner) {
    if (!sources.allowed(owner.sessionId)) return;
    const file = withRecovery(db => db.prepare("SELECT file FROM owners WHERE workspace=? AND session=?").get(owner.workspace, owner.sessionId)?.file);
    if (typeof file !== "string" || canonicalSupervisorSessionFile(file) !== file) return;
    const branch = await sources.branch(owner, file);
    if (branch && sources.allowed(owner.sessionId)) return readCommitments(root, owner, branch);
  }
  return {
    attach(owner: Owner, file: unknown) {
      const path = canonicalSupervisorSessionFile(file);
      if (!path) return;
      withRecovery(db => db.prepare(`INSERT INTO owners VALUES(?, ?, ?) ON CONFLICT(workspace, session)
        DO UPDATE SET file=excluded.file WHERE file<>excluded.file`).run(owner.workspace, owner.sessionId, path));
    },
    async list(owner: Owner) {
      const view = await load(owner);
      if (!view) return { commitments: [], available: false };
      const revision = setting(owner);
      return withRecovery(db => {
        const reminder = db.prepare("SELECT due FROM reminders WHERE workspace=? AND session=? AND outcome=? AND commitment=?");
        return { available: true, commitments: [...view.records.values()].reverse().slice(0, 32).map(history => {
          const item = history.at(-1)!;
          const due = reminder.get(owner.workspace, owner.sessionId, item.outcome, item.id)?.due;
          const active = view.isCurrent(item.outcome) && item.status !== "verified";
          return { ...item, history, canRemind: !!revision && active && due === undefined,
            ...(typeof due === "number" && { reminder: { due, status: !active ? "retired" : due <= now() ? "due" : "scheduled" } }) };
        }) };
      });
    },
    async schedule(owner: Owner, command: Record<string, unknown>) {
      const stale = () => new Error("The recovery commitment changed or is unavailable. Refresh Events.");
      const revision = setting(owner);
      const { commitmentId, commitmentEntry, minutes } = command;
      if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error("Enter 1–1440 minutes.");
      if (!revision || typeof commitmentId !== "string" || commitmentId.length > 256) throw stale();
      const view = await load(owner);
      const item = view?.records.get(commitmentId)?.at(-1);
      if (!view || !item || item.status === "verified" || !view.isCurrent(item.outcome) || item.entry !== commitmentEntry) throw stale();
      const verified = sources.current(owner, item.entry, item.outcome);
      if (verified ? !await verified : isSupervisorScopeRevision(item.outcome)) throw stale();
      const current = await load(owner);
      if (!current?.isCurrent(item.outcome) || current.records.get(item.id)?.at(-1)?.entry !== item.entry || setting(owner) !== revision) throw stale();
      return withRecovery(db => {
        const due = now() + minutes * 60_000;
        const result = db.prepare("INSERT OR IGNORE INTO reminders VALUES(?, ?, ?, ?, ?)").run(owner.workspace, owner.sessionId, item.outcome, item.id, due);
        if (!result.changes) throw new Error("A reminder was already scheduled for this commitment. Refresh Events.");
        return { due };
      });
    },
  };
}
