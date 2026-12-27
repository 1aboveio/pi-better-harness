import type { BlockingEdge, ControlledResult, DataFailure, DataRequest, LinkedIssue, LinkedStatus } from "./result-data.ts";
import { plain, publicTable, record } from "./view.ts";

type Rows = { issues: LinkedIssue; statuses: LinkedStatus; blocks: BlockingEdge };
export type LinkedQuery = keyof Rows;
export type LinkedScope = Readonly<{ source: string; workspace: string; scope: string }>;
export type LinkedGrant = Readonly<LinkedScope & { subject: string; permission: "read"; revision: string }>;
export type LinkedPage<Q extends LinkedQuery> = Readonly<{
  version: string; rows: readonly Rows[Q][]; next: string | null; complete: boolean;
}>;
export type LinkedSource = Readonly<{
  authority: LinkedScope;
  grant(): LinkedGrant | undefined;
  read<Q extends LinkedQuery>(grant: LinkedGrant, query: Q, cursor: string | null, signal: AbortSignal): Promise<LinkedPage<Q>>;
}>;

class SnapshotError extends Error {
  constructor(readonly failure: DataFailure) { super(failure); }
}
const bounded = (value: unknown, max = 128): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && plain(value) === value;

function issue(value: unknown): LinkedIssue | undefined {
  if (!record(value) || !bounded(value.id) || !bounded(value.title, 256) || !bounded(value.statusId) ||
      !(value.estimateHours === null || (bounded(value.estimateHours, 40) && /^\d+(?:\.\d+)?$/.test(value.estimateHours)))) return;
  const { id, title, statusId, estimateHours } = value;
  return { id, title, statusId, estimateHours };
}

function status(value: unknown): LinkedStatus | undefined {
  if (!record(value) || !bounded(value.id) || !bounded(value.label)) return;
  return { id: value.id, label: value.label };
}

function edge(value: unknown): BlockingEdge | undefined {
  if (!record(value) || !bounded(value.blocker) || !bounded(value.blocked)) return;
  return { blocker: value.blocker, blocked: value.blocked };
}

/** Register one read-only scope. Only the installed adapter controls authorization and paging. */
export function linkedResult(source: LinkedSource, session: string): ControlledResult | undefined {
  const { source: name, workspace, scope } = source.authority;
  if (!bounded(name) || !bounded(workspace, 1024) || !bounded(scope)) return;
  const initial = source.grant();
  if (!initial || initial.source !== name || initial.workspace !== workspace || initial.scope !== scope ||
      initial.permission !== "read" || !initial.subject || !initial.revision) return;
  const grant = Object.freeze({ ...initial });
  const available = () => {
    const live = source.grant();
    return live?.subject === grant.subject && live.workspace === workspace && live.scope === scope && live.source === name &&
      live.permission === grant.permission && live.revision === grant.revision;
  };

  async function read(request: DataRequest) {
    if (!await request.approve() || !request.current()) {
      request.finish({ failure: "declined" });
      return;
    }
    let version: string | undefined;
    function gate() {
      if (!request.current()) throw new SnapshotError("unavailable");
    }
    async function collect<Q extends LinkedQuery, T>(query: Q, parse: (row: unknown) => T | undefined, key: (row: T) => string) {
      const items = new Map<string, T>();
      const cursors = new Set<string>();
      let cursor: string | null = null;
      for (let index = 0; index < 8; index++) {
        gate();
        const page: LinkedPage<Q> = await source.read(grant, query, cursor, request.signal);
        gate();
        if (!page || !bounded(page.version) || !Array.isArray(page.rows) || page.rows.length > 100) throw new SnapshotError("incomplete");
        if (version !== undefined && page.version !== version) throw new SnapshotError("changed");
        version = page.version;
        for (const value of page.rows) {
          const row = parse(value);
          if (!row) throw new SnapshotError("incomplete");
          const id = key(row);
          const prior = items.get(id);
          if (prior && JSON.stringify(prior) !== JSON.stringify(row)) throw new SnapshotError("incomplete");
          items.set(id, row);
        }
        if (page.next === null && page.complete === true) return items;
        if (page.complete !== false || !bounded(page.next) || cursors.has(page.next)) throw new SnapshotError("incomplete");
        cursors.add(page.next);
        cursor = page.next;
      }
      throw new SnapshotError("incomplete");
    }

    try {
      const issues = await collect("issues", issue, row => row.id);
      const statuses = await collect("statuses", status, row => row.id);
      const blocks = await collect("blocks", edge, row => JSON.stringify([row.blocker, row.blocked]));
      if (!version || [...issues.values()].some(row => !statuses.has(row.statusId)) ||
          [...blocks.values()].some(row => !issues.has(row.blocker) || !issues.has(row.blocked))) throw new SnapshotError("incomplete");
      request.finish({ data: { type: "linked-issues", source: name, version, readAt: new Date().toISOString(),
        completeness: "complete", units: { estimateHours: "h" }, issues: [...issues.values()],
        statuses: [...statuses.values()], blocks: [...blocks.values()] } });
    } catch (error) {
      request.finish({ failure: error instanceof SnapshotError ? error.failure : "unavailable" });
    }
  }

  const disclosure = [
    `${name} · ${scope}`,
    "Issues (issue ID, title, status ID, estimate in hours)",
    "Statuses (status ID, label)",
    "Blocking links (blocker issue ID, blocked issue ID)",
  ].join("\n");
  return { workspace, session, available, body: publicTable({ title: "Linked issues", publicTable: { columns: ["Scope"], rows: [] } }),
    binding: { descriptor: { action: "refresh", scope: disclosure }, read } };
}
