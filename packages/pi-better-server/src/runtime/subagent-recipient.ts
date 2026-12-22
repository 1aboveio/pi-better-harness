import type { EmbeddedSubagentGoalResult, EmbeddedSubagentRecipient, EmbeddedSubagentScope } from "../../../harness-settings/runtime-profile.ts";
import type { SharedSubagentLaunchJournal } from "../../../operation-coordinator/src/shared-subagent-launch.ts";
import type { SharedSubagentNotification } from "../../../operation-coordinator/src/shared-subagent-changes.ts";
// @ts-expect-error Generated canonical coordinator implementation.
import { sharedSubagentOwnerKey } from "./domain/coordinator/src/shared-subagent-launch.mjs";
// @ts-expect-error Generated canonical coordinator implementation.
import { SHARED_SUBAGENT_NOTIFICATION_PAGE } from "./domain/coordinator/src/shared-subagent-changes.mjs";

const OWNER_PAGE = 128;
const NOTIFICATION_LIMIT: number = SHARED_SUBAGENT_NOTIFICATION_PAGE;
const GOAL_RESULT_RETENTION_MS = 30_000;
type ActivityRepair = { activity: number; end: number };
type Repair = { owner: number; after: string; end: number };

/** Native recipient observation. Execution, recovery and adapter lifetime are independent. */
export function observeSubagentRecipient(journal: SharedSubagentLaunchJournal, verify: () => void,
    listen?: (scope: EmbeddedSubagentScope, wake: () => void) => (() => void) | undefined) {
  let attachment: ReturnType<typeof attach> | undefined;

  function attach(recipient: EmbeddedSubagentRecipient, enabled: () => boolean) {
    let scope: EmbeddedSubagentScope | undefined;
    const branches = new Map<string, string>();
    const owners: string[] = [];
    const active = new Map<string, string>();
    const goalResults = new Map<string, EmbeddedSubagentGoalResult>();
    const queued = new Map<string, () => void>();
    let generation: string | undefined;
    let cursor = 0;
    let repair: Repair | undefined;
    let activityRepair: ActivityRepair | undefined;
    let appended: (Repair & ActivityRepair) | undefined;
    let repeat = false;
    let activityGap = false;
    let appendTurn = false;
    let repairFirst = true;
    let published: { complete: boolean; rows: Map<string, string>; results: Set<string> } | undefined;
    let activityPublication = 0;
    let scopeFence = {};
    let closed = false;
    let wake: NodeJS.Immediate | undefined;
    let stopListening: (() => void) | undefined;

    const range = (start: number): Repair & ActivityRepair => ({ activity: start, owner: start, after: "", end: owners.length });
    function withdraw() {
      for (const cancel of queued.values()) cancel();
      queued.clear();
    }
    function reset() {
      withdraw();
      active.clear();
      goalResults.clear();
      generation = undefined;
      cursor = 0;
      repair = activityRepair = appended = undefined;
      repeat = activityGap = false;
      published = undefined;
      scopeFence = {};
    }
    function syncScope() {
      const next = closed ? undefined : recipient.scope();
      if (scope === next && owners.length === (next?.branchIds.length ?? 0)) return;
      const append = next?.branchEpoch && scope?.branchEpoch === next.branchEpoch && scope.workspace === next.workspace
        && scope.sessionId === next.sessionId && next.branchIds.length >= owners.length;
      if (scope?.workspace !== next?.workspace || scope?.sessionId !== next?.sessionId) {
        stopListening?.();
        stopListening = next && listen?.(next, scheduleWake);
      }
      scope = next;
      if (!append) {
        reset();
        branches.clear();
        owners.length = 0;
      }
      if (!next) return;
      const start = owners.length;
      for (let index = start; index < next.branchIds.length; index++) {
        const branchId = next.branchIds[index]!;
        const key = sharedSubagentOwnerKey({ workspace: next.workspace, sessionId: next.sessionId, branchId });
        branches.set(key, branchId);
        owners.push(key);
      }
      if (append && owners.length > start) {
        if (appended) appended.end = owners.length;
        else appended = range(start);
      }
    }
    function offer(event: SharedSubagentNotification) {
      if (queued.has(event.id)) return;
      const source = generation!;
      const invalidate = () => { queued.delete(event.id); cancel?.(); };
      let cancel: (() => void) | undefined;
      queued.set(event.id, invalidate);
      try {
        const accepted = recipient.enqueue({ id: event.id, label: event.label, status: event.outcome, claim() {
          syncScope();
          if (closed || !enabled() || generation !== source || queued.get(event.id) !== invalidate || !branches.has(event.owner)) return false;
          verify();
          const claimed = journal.claimNotification(event.id, event.owner, source);
          invalidate();
          return claimed;
        } });
        if (accepted === false) { invalidate(); repeat = true; }
        else if (typeof accepted === "function") cancel = accepted;
      } catch (error) { invalidate(); throw error; }
    }
    function addGoalResult({ owner, ...result }: ReturnType<typeof journal.recentGoalResults>[number]) {
      const branchId = branches.get(owner);
      if (branchId !== undefined) goalResults.set(result.id, { ...result, branchId });
    }
    function repairActivity(pass: ActivityRepair, budget: number, after: number) {
      if (!recipient.activity) { pass.activity = pass.end; return; }
      if (pass.activity >= pass.end) return;
      const keys = owners.slice(pass.activity, Math.min(pass.end, pass.activity + budget));
      const rows = journal.visibleSlots(keys);
      const checked = new Set(keys);
      for (const [id, owner] of active) if (checked.has(owner)) active.delete(id);
      for (const { id, owner } of rows) active.set(id, owner);
      for (const result of journal.recentGoalResults(keys, after)) addGoalResult(result);
      pass.activity += keys.length;
    }
    function repairNotifications(pass: Repair, budget: number) {
      if (!budget || pass.owner >= pass.end) return 0;
      const keys = owners.slice(pass.owner, Math.min(pass.end, pass.owner + OWNER_PAGE));
      const page = journal.pendingNotificationPage(keys, pass.after, budget);
      for (const row of page.rows) offer(row);
      pass.owner += page.ownersDone;
      pass.after = page.after;
      return page.rows.length;
    }
    function publish(complete: boolean, revision?: string) {
      if (!recipient.activity || !enabled()) return;
      const visible = new Map<string, string>();
      for (const [id, owner] of active) visible.set(id, branches.get(owner)!);
      const results = new Set(goalResults.keys());
      if (published?.complete === complete && published.rows.size === visible.size
        && [...visible].every(([id, branch]) => published?.rows.get(id) === branch)
        && published.results.size === results.size && [...results].every(id => published?.results.has(id))) return;
      if (visible.size || results.size) verify();
      // Repair pages can publish several different snapshots at one feed position.
      const observation = scope && revision !== undefined ? { workspace: scope.workspace, sessionId: scope.sessionId,
        revision: JSON.stringify([revision, ++activityPublication]) } : undefined;
      if (recipient.activity(Array.from(visible, ([id, branchId]) => ({ id, branchId })), complete, observation,
        [...goalResults.values()])) published = { complete, rows: visible, results };
      else published = undefined;
    }
    function poll(delivery: boolean) {
      delivery = delivery && enabled();
      syncScope();
      if (!owners.length) { publish(true); return; }
      const feed = journal.changePage(generation === undefined ? null : cursor);
      const replaced = generation !== feed.generation;
      if (replaced) {
        reset();
        generation = feed.generation;
        cursor = feed.latest;
        repair = range(0);
        activityRepair = range(0);
      } else if (cursor < feed.earliest - 1 || cursor > feed.latest) {
        // The current pass keeps its place. A new pass covers the missed interval,
        // including inserts behind either authoritative cursor.
        if (activityRepair) activityGap = true;
        else activityRepair = range(0);
        if (repair) repeat = true;
        else repair = range(0);
        cursor = feed.latest;
      }
      // Receipt progress does not depend on discovery, publication or capacity.
      const fence = scopeFence;
      if (delivery) recipient.reconcile((id, entry, includesBranch) => {
        const source = feed.generation;
        syncScope();
        if (closed || !enabled() || scopeFence !== fence || generation !== source || !owners.length) return "unconfirmed";
        verify();
        return journal.receiptNotification(id, owner => {
          const branch = branches.get(owner);
          return branch !== undefined && (!includesBranch || includesBranch(branch));
        }, entry, source);
      }, feed.generation);
      if (closed || scopeFence !== fence) return;
      const after = Date.now() - GOAL_RESULT_RETENTION_MS;
      for (const [id, result] of goalResults) if (result.endedAt <= after) goalResults.delete(id);
      const appendedActivity = appended && appended.activity < appended.end ? appended : undefined;
      if (activityRepair) repairActivity(activityRepair, appendedActivity ? OWNER_PAGE / 2 : OWNER_PAGE, after);
      if (appendedActivity) repairActivity(appendedActivity, activityRepair ? OWNER_PAGE / 2 : OWNER_PAGE, after);

      // Repair and the feed both get a chance when callback capacity is scarce.
      let budget = delivery ? NOTIFICATION_LIMIT - queued.size : 0;
      if (delivery) {
        const nextRepair = appended && (appendTurn || !repair || repair.owner >= repair.end) ? appended : repair;
        const repairBudget = repairFirst ? Math.ceil(budget / 2) : Math.floor(budget / 2);
        repairFirst = !repairFirst;
        if (nextRepair && repairBudget) {
          budget -= repairNotifications(nextRepair, repairBudget);
          appendTurn = nextRepair === repair;
        }
      }
      let observed = cursor;
      if (!replaced) for (const change of feed.changes) {
        if (change.seq <= cursor) continue;
        if (branches.has(change.owner)) {
          if (change.kind === "slot" && recipient.activity) {
            if (journal.visibleSlot(change.owner, change.id)) active.set(change.id, change.owner);
            else {
              if (active.get(change.id) === change.owner) active.delete(change.id);
              if (!goalResults.has(change.id)) {
                const result = journal.recentGoalResult(change.owner, change.id, after);
                if (result) addGoalResult(result);
              }
            }
          } else if (change.kind === "notification" && delivery) {
            if (budget && !queued.has(change.id)) {
              budget--;
              const row = journal.pendingNotification(change.owner, change.id);
              if (row) offer(row);
            } else if (!queued.has(change.id)) repeat = true;
          }
        }
        observed = change.seq;
        if (delivery) cursor = observed;
      }
      if (active.size > NOTIFICATION_LIMIT) {
        // Several overlapping repair snapshots can contain old IDs. Keep the
        // view bounded and mark its coverage incomplete until the next pass.
        for (const id of active.keys()) {
          active.delete(id);
          if (active.size === NOTIFICATION_LIMIT) break;
        }
        activityGap = true;
      }
      if (appended && appended.activity === appended.end && appended.owner === appended.end) appended = undefined;
      if (activityRepair && activityRepair.activity === activityRepair.end) activityRepair = undefined;
      if (activityGap && !activityRepair) { activityRepair = range(0); activityGap = false; }
      if (repair && repair.owner === repair.end) repair = undefined;
      if (repeat && !repair && queued.size < NOTIFICATION_LIMIT) {
        repair = range(0);
        repeat = false;
      }
      const complete = !activityRepair && (!appended || appended.activity === appended.end) && observed === feed.latest;
      publish(complete, JSON.stringify([feed.generation, observed]));
    }
    function cancelWake() {
      if (wake) clearImmediate(wake);
      wake = undefined;
    }
    function scheduleWake() {
      if (wake || closed) return;
      // A commit is only a hint. Recheck scope and claims through the normal delivery path.
      wake = setImmediate(() => {
        wake = undefined;
        try { poll(true); } catch { /* the ordinary tick retries failed observation */ }
      });
    }
    return {
      poll,
      wake: scheduleWake,
      tick() { cancelWake(); poll(true); },
      close() { closed = true; cancelWake(); stopListening?.(); stopListening = undefined; reset(); },
    };
  }
  return {
    attach(recipient: EmbeddedSubagentRecipient, enabled = () => true, staged = false) {
      attachment?.close();
      const current = attachment = attach(recipient, enabled);
      try { current.poll(false); }
      catch (error) {
        if (staged) { attachment = undefined; current.close(); throw error; }
        // Retry on the ordinary tick.
      }
      return () => {
        if (attachment !== current) return;
        current.close();
        attachment = undefined;
      };
    },
    refresh() { attachment?.poll(false); },
    wake() { attachment?.wake(); },
    tick() { attachment?.tick(); },
    close() { attachment?.close(); attachment = undefined; },
  };
}
