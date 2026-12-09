import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { DatabaseSync } from "node:sqlite";
import { reviewRevision } from "./supervisor-admission.ts";
import { openSupervisorDatabase } from "./supervisor-database.ts";
import { isSupervisorScopeRevision, supervisorSubject, supervisorSubjectOwner } from "./supervisor-scope.ts";
// @ts-expect-error Generated canonical native grant validation.
import { canonicalSupervisorSessionFile } from "./domain/background-service/managed-authority.domain.mjs";

type Owner = { workspace: string; sessionId: string };
type HistoryBinding = { branch: string; outcome: string; outcomeRevision: string };
type CommitmentBindings = { primary: string; priorOutcome?: string; through: number };
type Commitment = { id: string; outcome: string; action: string; verification: string;
  status: "accepted" | "attempted" | "failed" | "verified"; observed?: string; evidence?: string };
type Update = Commitment & { entry: string; at: string };
const commitmentKey = (item: Commitment) => JSON.stringify([item.outcome, item.id]);

function readCommitments(root: string, owner: Owner, branch: SessionEntry[], bindings?: CommitmentBindings) {
  let outcome: string | undefined;
  let hasScopedCommitment = false;
  const records = new Map<string, Update[]>();
  for (const [index, entry] of branch.entries()) {
    if (entry.type !== "custom") continue;
    if (entry.customType === "pi-better-harness:outcome") {
      outcome = (entry.data as { outcome?: { status?: string } } | null)?.outcome?.status === "active" ? entry.id : undefined;
    } else if (entry.customType === "pi-better-harness:supervisor-commitment") {
      const item = entry.data as Commitment | null;
      if (!item || typeof item.id !== "string" || typeof item.outcome !== "string" || typeof item.action !== "string" ||
          typeof item.verification !== "string" || !["accepted", "attempted", "failed", "verified"].includes(item.status)) continue;
      if (bindings && item.outcome !== bindings.primary && !(index <= bindings.through && item.outcome === bindings.priorOutcome)) continue;
      if (isSupervisorScopeRevision(item.outcome)) hasScopedCommitment = true;
      else if (item.outcome !== outcome) continue;
      const key = commitmentKey(item);
      const history = records.get(key) ?? [];
      const last = history.at(-1);
      if (last?.status === item.status && last.evidence === item.evidence) continue;
      history.push({ id: item.id, outcome: item.outcome, action: item.action.slice(0, 500), verification: item.verification.slice(0, 500),
        status: item.status, observed: typeof item.observed === "string" ? item.observed.slice(0, 500) : undefined,
        evidence: typeof item.evidence === "string" ? item.evidence.slice(0, 256) : undefined, entry: entry.id, at: entry.timestamp });
      if (history.length > 16) history.splice(0, history.length - 16);
      records.delete(key);
      records.set(key, history);
    }
  }
  const scopedOwner = !bindings && hasScopedCommitment ? supervisorSubjectOwner(root, owner.workspace, owner.sessionId) : undefined;
  return { outcome, scopeRevision: scopedOwner && supervisorSubject(scopedOwner, branch)?.revision, records };
}

export function createSupervisorRecovery(root: string, sources: {
  branch(owner: Owner, file: string): Promise<SessionEntry[] | undefined>;
  allowed(id: string): boolean;
  current(owner: Owner, branch: string, outcome: string): Promise<boolean | undefined> | undefined;
  now?: () => number;
}, settingsRoot = root) {
  const setting = (owner: Owner) => reviewRevision(settingsRoot, "commitment-followup", owner.sessionId);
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
  async function load(owner: Owner, history?: HistoryBinding) {
    if (!sources.allowed(owner.sessionId)) return;
    const file = withRecovery(db => db.prepare("SELECT file FROM owners WHERE workspace=? AND session=?").get(owner.workspace, owner.sessionId)?.file);
    if (typeof file !== "string" || canonicalSupervisorSessionFile(file) !== file) return;
    const branch = await sources.branch(owner, file);
    if (!branch || !sources.allowed(owner.sessionId)) return;
    if (!history) return readCommitments(settingsRoot, owner, branch);
    const through = branch.findIndex(entry => entry.id === history.branch);
    if (through < 0) return;
    if (!isSupervisorScopeRevision(history.outcomeRevision)) {
      return readCommitments(settingsRoot, owner, branch, { primary: history.outcome.split("/")[0]!, through });
    }
    // A legacy Outcome ID is usable only if the recorded branch reconstructs this exact event revision.
    const scopedOwner = supervisorSubjectOwner(settingsRoot, owner.workspace, owner.sessionId);
    const prefix = through === branch.length - 1 ? branch : branch.slice(0, through + 1);
    const captured = scopedOwner && supervisorSubject(scopedOwner, prefix);
    const priorOutcome = captured?.revision === history.outcomeRevision ? captured.outcomeId : undefined;
    return readCommitments(settingsRoot, owner, branch, { primary: history.outcomeRevision, priorOutcome, through });
  }
  return {
    attach(owner: Owner, file: unknown) {
      const path = canonicalSupervisorSessionFile(file);
      if (!path) return;
      withRecovery(db => db.prepare(`INSERT INTO owners VALUES(?, ?, ?) ON CONFLICT(workspace, session)
        DO UPDATE SET file=excluded.file WHERE file<>excluded.file`).run(owner.workspace, owner.sessionId, path));
    },
    async list(owner: Owner, history?: HistoryBinding) {
      const view = await load(owner, history);
      if (!view) return { commitments: [], available: false };
      const histories = [...view.records.values()].reverse().slice(0, 32);
      // The live recipient knows the Assignment and attempt. One check of the newest
      // entry per revision also verifies earlier entries on the same persisted branch.
      const checks = new Map<string, Promise<boolean | undefined> | undefined>();
      for (const history of histories) {
        const item = history.at(-1)!;
        if (isSupervisorScopeRevision(item.outcome) && !checks.has(item.outcome) && checks.size < 16) {
          checks.set(item.outcome, sources.current(owner, item.entry, item.outcome));
        }
      }
      const verified = new Map(await Promise.all([...checks].map(async ([binding, check]) => [binding, await check] as const)));
      if (!sources.allowed(owner.sessionId)) return { commitments: [], available: false };
      const revision = setting(owner);
      return withRecovery(db => {
        const reminder = db.prepare("SELECT due FROM reminders WHERE workspace=? AND session=? AND outcome=? AND commitment=?");
        return { available: true, commitments: histories.flatMap(updates => {
          const item = updates.at(-1)!;
          const scoped = isSupervisorScopeRevision(item.outcome);
          const live = verified.get(item.outcome) === true;
          const detached = checks.has(item.outcome) && checks.get(item.outcome) === undefined;
          const due = reminder.get(owner.workspace, owner.sessionId, item.outcome, item.id)?.due;
          // A reminder already authorized for this owner stays visible when retired.
          if (scoped && !history && !live && !(detached && item.outcome === view.scopeRevision) && typeof due !== "number") return [];
          const active = (scoped ? live : item.outcome === view.outcome) && item.status !== "verified";
          return [{ ...item, history: updates, canRemind: !!revision && active && due === undefined,
            ...(typeof due === "number" && { reminder: { due, status: !active ? "retired" : due <= now() ? "due" : "scheduled" } }) }];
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
      const item = view && [...view.records.values()].map(history => history.at(-1)!).find(row => row.id === commitmentId && row.entry === commitmentEntry);
      if (!view || !item || item.status === "verified") throw stale();
      const scoped = isSupervisorScopeRevision(item.outcome);
      if (!scoped && item.outcome !== view.outcome) throw stale();
      const scopeCheck = sources.current(owner, item.entry, item.outcome);
      if (scopeCheck ? await scopeCheck !== true : scoped) throw stale();
      const current = await load(owner);
      if (!current || current.records.get(commitmentKey(item))?.at(-1)?.entry !== item.entry) throw stale();
      // The recipient verifies the live Assignment. A positive reply cannot cover a scope change between transcript reads.
      if (scoped ? !current.scopeRevision || current.scopeRevision !== view.scopeRevision : item.outcome !== current.outcome) throw stale();
      if (!sources.allowed(owner.sessionId) || setting(owner) !== revision) throw stale();
      return withRecovery(db => {
        const due = now() + minutes * 60_000;
        const result = db.prepare("INSERT OR IGNORE INTO reminders VALUES(?, ?, ?, ?, ?)").run(owner.workspace, owner.sessionId, item.outcome, item.id, due);
        if (!result.changes) throw new Error("A reminder was already scheduled for this commitment. Refresh Events.");
        return { due };
      });
    },
  };
}
