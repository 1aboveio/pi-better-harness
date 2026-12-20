import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { EmbeddedSubagentRecipient } from "../../harness-settings/runtime-profile.ts";
import { createContext } from "../../operation-coordinator/src/sqlite.ts";
import { SharedSubagentLaunchJournal, installSharedSubagentJournal, sharedSubagentOwnerKey } from "../../operation-coordinator/src/shared-subagent-launch.ts";
import { observeSubagentRecipient } from "../src/runtime/subagent-recipient.ts";
import { embeddedRecipientTranscript, savedSubagentReceiptReader } from "../../pi-better-subagents/embedded-recipient.ts";
// @ts-expect-error Generated Embedded runtime module.
import { embeddedRecipientTranscript as generatedTranscript, savedSubagentReceiptReader as generatedReader } from "../src/runtime/domain/subagents/embedded-recipient.domain.mjs";
import { createCallbackBatcher } from "../../pi-better-subagents/shared-callback-batcher.ts";

const origin = { workspace: "/workspace", sessionId: "parent" };
const owner = (branchId: string) => sharedSubagentOwnerKey({ ...origin, branchId });
type Event = Parameters<EmbeddedSubagentRecipient["enqueue"]>[0];
type Receipt = Parameters<EmbeddedSubagentRecipient["reconcile"]>[0];

function fixture(t: TestContext, branchIds = ["launch"]) {
  const dir = mkdtempSync(join(tmpdir(), "subagent-recipient-"));
  const path = join(dir, "coordinator.sqlite");
  const older = new DatabaseSync(path); // Already connected when the observer installs its triggers.
  older.exec("PRAGMA journal_mode=WAL");
  const db = new DatabaseSync(path);
  const context = createContext(db);
  installSharedSubagentJournal(context);
  const journal = new SharedSubagentLaunchJournal(context, () => {}, () => true);
  const observer = observeSubagentRecipient(journal, () => {});
  t.after(() => { observer.close(); db.close(); older.close(); rmSync(dir, { recursive: true }); });
  const insert = older.prepare("INSERT INTO shared_subagent_notifications_v1 VALUES (?,?,?,?,?,NULL)");
  const add = (id: string, branch: string, claimed = 0) => insert.run(id, owner(branch), id, "completed", claimed);
  const events = new Map<string, Event>();
  let scope = { ...origin, branchIds, branchEpoch: {} };
  let receipt!: Receipt;
  const recipient: EmbeddedSubagentRecipient = {
    scope: () => scope,
    reconcile(confirm) { receipt = confirm; },
    enqueue(event) {
      events.set(event.id, event);
      return () => { if (events.get(event.id) === event) events.delete(event.id); };
    },
  };
  return { older, db, journal, observer, recipient, events, add, receipt: () => receipt,
    navigate(ids: string[]) { scope = { ...origin, branchIds: ids, branchEpoch: {} }; },
    append(id: string) { scope.branchIds.push(id); } };
}

test("local completion wakes coalesce before the next periodic poll and keep claims atomic", async t => {
  const f = fixture(t);
  f.observer.attach(f.recipient);
  const feed = t.mock.method(f.journal, "changePage");
  for (const id of ["first", "second"]) {
    f.add(id, "launch");
    f.observer.wake();
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(feed.mock.callCount(), 1);
  assert.deepEqual([...f.events.keys()], ["first", "second"]);
  for (const event of f.events.values()) {
    assert.equal(event.claim(), true);
    assert.equal(event.claim(), false);
  }
  f.observer.tick();
  assert.equal(f.events.size, 0);
});

test("a failed wake leaves the notification available for periodic recovery", async t => {
  const f = fixture(t);
  f.observer.attach(f.recipient);
  f.add("retry", "launch");
  const feed = t.mock.method(f.journal, "changePage", () => { throw new Error("store-busy"); }, { times: 1 });
  f.observer.wake();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(feed.mock.callCount(), 1);
  assert.equal(f.events.size, 0);
  f.observer.tick();
  assert.equal(f.events.get("retry")?.claim(), true);
});

test("a queued wake respects branch changes and does not follow a detached recipient", async t => {
  const f = fixture(t);
  const detach = f.observer.attach(f.recipient);
  f.add("completed", "launch");
  f.observer.wake();
  f.navigate(["sibling"]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.events.size, 0);
  f.observer.wake();
  detach();
  f.navigate(["launch"]);
  f.observer.attach(f.recipient);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.events.size, 0);
  f.observer.tick();
  assert.equal(f.events.get("completed")?.claim(), true);
});

test("ordinary recipient polls ignore unrelated changes and discover a concurrent insert on the next tick", t => {
  const branches = Array.from({ length: 10000 }, (_, i) => `branch-${i}`);
  const f = fixture(t, branches);
  f.older.exec("BEGIN");
  for (let i = 0; i < 1845; i++) f.add(`claimed-${i}`, "branch-0", 1);
  f.older.exec("COMMIT");
  f.observer.attach(f.recipient);
  const repair = t.mock.method(f.journal, "pendingNotificationPage");
  const detail = t.mock.method(f.journal, "pendingNotification");
  for (let i = 0; i < 80; i++) f.observer.tick();
  repair.mock.resetCalls();
  f.observer.tick();
  f.add("unrelated", "sibling");
  f.observer.tick();
  const read = f.journal.changePage.bind(f.journal);
  const feed = t.mock.method(f.journal, "changePage", (after: number | null) => {
    const page = read(after);
    f.add("concurrent", "branch-9999");
    return page;
  }, { times: 1 });
  f.observer.tick();
  assert.equal(f.events.size, 0);
  f.observer.tick();
  assert.deepEqual([...f.events.keys()], ["concurrent"]);
  assert.equal(feed.mock.callCount(), 1);
  assert.equal(repair.mock.callCount(), 0);
  assert.equal(detail.mock.callCount(), 1);
  f.add("already-pending", "appended");
  f.observer.tick();
  f.append("appended");
  f.observer.tick();
  assert.deepEqual([...f.events.keys()], ["concurrent", "already-pending"]);
  assert.deepEqual(repair.mock.calls.map(call => call.arguments[0]), [[owner("appended")]]);
});

test("two rollovers preserve a late repair page and recover an insert behind the cursor", t => {
  const branches = Array.from({ length: 650 }, (_, i) => `branch-${i}`);
  const f = fixture(t, branches);
  f.add("late", "branch-649");
  const repair = t.mock.method(f.journal, "pendingNotificationPage");
  f.observer.attach(f.recipient);
  f.observer.tick();
  const depth = () => Number(f.db.prepare("SELECT COUNT(*) AS count FROM shared_subagent_changes_v1").get()?.count);
  function rollover(name: string) {
    f.older.exec("BEGIN");
    for (let i = 0; i < 4200; i++) f.add(`${name}-${i}`, "sibling");
    f.older.exec("COMMIT");
  }
  f.add("behind", "branch-1");
  rollover("first");
  f.observer.tick();
  rollover("second");
  assert.equal(depth(), 4096);
  for (let i = 0; i < 4; i++) f.observer.tick();
  assert.deepEqual([...f.events.keys()], ["late"]);
  f.observer.tick();
  assert.deepEqual([...f.events.keys()], ["late", "behind"]);
  assert.deepEqual(repair.mock.calls.map(call => call.arguments[0][0]), [0, 128, 256, 384, 512, 640, 0].map(i => owner(`branch-${i}`)));
  assert.ok(repair.mock.calls.every(call => call.arguments[0].length <= 128 && call.arguments[2] <= 32));
});

test("activity repair surfaces the last original owner while appends keep arriving", t => {
  const f = fixture(t, Array.from({ length: 300 }, (_, i) => `branch-${i}`));
  const insert = f.older.prepare("INSERT INTO shared_subagent_slots_v1 VALUES (?,?,?,?)");
  insert.run("original-slot", owner("branch-299"), "original-key", "late");
  const checked = t.mock.method(f.journal, "visibleSlots");
  let activity: readonly { id: string; branchId: string }[] = [];
  const revisions: string[] = [];
  f.observer.attach({ ...f.recipient, activity(rows, _complete, observation) {
    assert.ok(observation);
    assert.equal(observation.workspace, origin.workspace);
    assert.equal(observation.sessionId, origin.sessionId);
    revisions.push(observation.revision);
    activity = rows;
    return true;
  } });
  for (let i = 0; i < 100; i++) {
    const before = checked.mock.callCount();
    const next = `appended-${i}`;
    if (i === 0) {
      // Capture the slot's change before its owner becomes visible.
      insert.run("appended-slot", owner(next), "appended-key", "new");
      f.observer.tick();
    }
    f.append(next);
    f.observer.tick();
    if (i === 0) assert.ok(activity.some(row => row.id === "new" && row.branchId === next));
    else assert.ok(checked.mock.calls.slice(before).reduce((total, call) => total + call.arguments[0].length, 0) <= 128);
  }
  assert.ok(activity.some(row => row.id === "late" && row.branchId === "branch-299"));
  assert.ok(revisions.length >= 2);
  assert.equal(new Set(revisions).size, revisions.length);
});

test("overflow, rejected enqueue, navigation and a replaced source leave pending work recoverable", t => {
  const f = fixture(t);
  let reject = true;
  const enqueue = f.recipient.enqueue;
  f.recipient.enqueue = event => reject ? false : enqueue(event);
  for (let i = 0; i < 75; i++) f.add(`notice-${String(i).padStart(2, "0")}`, "launch");
  f.observer.attach(f.recipient);
  f.observer.tick();
  assert.equal(f.events.size, 0);
  reject = false;
  f.observer.tick();
  const stale = [...f.events.values()][0]!;
  f.navigate(["sibling"]);
  assert.equal(stale.claim(), false);
  assert.equal(f.events.size, 0);
  f.navigate(["launch"]);
  f.observer.tick();
  const oldSource = [...f.events.values()][0]!;
  const oldReceipt = f.receipt();
  f.older.exec("UPDATE shared_subagent_change_source_v1 SET generation='replacement'");
  assert.equal(oldSource.claim(), false);
  f.observer.tick();
  assert.equal(oldReceipt(oldSource.id, "entry"), "unconfirmed");
  const seen = new Set<string>();
  for (let i = 0; i < 10 && seen.size < 75; i++) {
    f.observer.tick();
    assert.ok(f.events.size <= 32);
    for (const item of f.events.values()) {
      assert.equal(item.claim(), true);
      assert.equal(seen.has(item.id), false);
      seen.add(item.id);
    }
  }
  assert.equal(seen.size, 75);
});

test("exact owner claims and receipt confirmation survive contention and zero-row mutations", t => {
  const f = fixture(t);
  const second = observeSubagentRecipient(f.journal, () => {});
  const peers: Event[] = [];
  second.attach({ ...f.recipient, enqueue(event) { peers.push(event); } });
  t.after(() => second.close());
  f.observer.attach(f.recipient);
  f.add("completion", "launch");
  f.observer.tick();
  second.tick();
  const event = f.events.get("completion")!;
  f.older.exec("BEGIN IMMEDIATE");
  try { assert.throws(event.claim, { code: "store-busy" }); }
  finally { f.older.exec("ROLLBACK"); }
  assert.equal(event.claim(), true);
  assert.equal(peers[0]!.claim(), false);
  f.observer.tick();
  assert.equal(f.events.size, 0);
  const receipt = f.receipt();
  assert.equal(receipt("completion", "entry", () => false), "unconfirmed");
  f.older.exec(`CREATE TRIGGER refuse_receipt BEFORE UPDATE OF entry ON shared_subagent_notifications_v1 BEGIN SELECT RAISE(IGNORE); END`);
  assert.equal(receipt("completion", "entry"), "unconfirmed");
  f.older.exec("DROP TRIGGER refuse_receipt");
  assert.equal(receipt("completion", "entry"), "recorded");
  assert.equal(receipt("completion", "entry"), "already-recorded");
  assert.equal(receipt("completion", "other-entry"), "unconfirmed");
  f.add("matching", "launch", 1);
  f.db.exec(`PRAGMA recursive_triggers=OFF;
    CREATE TRIGGER matching_receipt BEFORE UPDATE OF entry ON shared_subagent_notifications_v1
    WHEN OLD.id='matching' BEGIN
      UPDATE shared_subagent_notifications_v1 SET entry=NEW.entry WHERE id=OLD.id;
      SELECT RAISE(IGNORE);
    END`);
  assert.equal(receipt("matching", "matching-entry"), "already-recorded");
  f.navigate(["sibling"]);
  assert.equal(receipt("completion", "entry"), "unconfirmed");
});

test("transcript receipts retry after handoff with an empty queue and reconcile on reattachment", async t => {
  const f = fixture(t);
  type Session = Parameters<typeof embeddedRecipientTranscript>[0];
  type Entry = ReturnType<Session["getBranch"]>[number];
  const branch = [{ id: "launch", parentId: null, type: "custom", customType: "launch" } as Entry];
  let reads = 0;
  const entries = new Map(branch.map(entry => [entry.id, entry]));
  const saved = new Map<string, Entry>();
  let savedRevision = "before-persistence";
  let opens = 0;
  const manager = { getSessionId: () => origin.sessionId, getLeafId: () => branch.at(-1)!.id,
    getBranch: () => { reads++; return [...branch]; }, getEntry: (id: string) => entries.get(id) } as Session;
  const transcript = () => embeddedRecipientTranscript(manager, origin, () => true,
    () => { opens++; return id => saved.get(id); }, () => savedRevision);
  const batcher = createCallbackBatcher({ sendMessage(message) {
    const entry = { ...message, id: "entry", parentId: "launch", type: "custom_message" } as Entry;
    entries.set(entry.id, entry);
    branch.push(entry);
  } });
  t.after(() => batcher.cancel());
  const attach = () => {
    const state = transcript();
    return f.observer.attach({ ...state, enqueue(event) {
      const callback = { ...event, source: "subagents" as const, detailTool: "subagent_result" as const,
        receiptId: `shared-subagent:${event.id}`, claimDelivery: event.claim };
      if (!batcher.enqueue(callback)) return false;
      return () => batcher.withdraw?.(callback);
    } });
  };
  const detach = attach();
  f.add("notification", "launch");
  f.observer.tick();
  assert.equal(branch.length, 1);
  assert.equal(batcher.pendingCount(), 1);
  await batcher.flush();
  assert.equal(branch.length, 2);
  assert.equal(batcher.pendingCount(), 0);
  const row = () => f.db.prepare("SELECT claimed,entry FROM shared_subagent_notifications_v1 WHERE id='notification'").get();
  f.observer.tick();
  assert.equal(row()?.claimed, 1);
  assert.equal(row()?.entry, null);
  assert.equal(reads, 1, "appending the completion reads only its new entry");
  assert.equal(opens, 1);
  for (let i = 0; i < 100; i++) f.observer.tick();
  assert.equal(opens, 1, "unchanged bytes cannot contain a newly persisted entry");
  saved.set("entry", branch[1]!);
  savedRevision = "after-persistence";
  f.older.exec(`CREATE TRIGGER refuse_receipt BEFORE UPDATE OF entry ON shared_subagent_notifications_v1 BEGIN SELECT RAISE(IGNORE); END`);
  f.observer.tick();
  assert.equal(row()?.entry, null);
  f.older.exec("DROP TRIGGER refuse_receipt");
  f.observer.tick();
  assert.equal(row()?.entry, "entry");
  const receipts = t.mock.method(f.journal, "receiptNotification");
  f.observer.tick();
  assert.equal(receipts.mock.callCount(), 0, "confirmed evidence has been removed from retry work");
  detach();
  attach();
  f.observer.tick();
  assert.equal(receipts.mock.calls[0]?.result, "already-recorded");
  assert.equal(branch.length, 2);
  assert.equal(batcher.pendingCount(), 0);

  // Replacing the observation source can leave durable transcript entries
  // without a matching notification. Keep retrying without reopening history.
  f.older.exec(`DELETE FROM shared_subagent_notifications_v1 WHERE id='notification';
    UPDATE shared_subagent_change_source_v1 SET generation='replacement'`);
  const beforeReplacement = opens;
  receipts.mock.resetCalls();
  for (let i = 0; i < 100; i++) f.observer.tick();
  assert.equal(opens, beforeReplacement + 1);
  assert.equal(receipts.mock.callCount(), 100);
  assert.ok(receipts.mock.calls.every(call => call.result === "unconfirmed"));
  f.add("notification", "launch", 1);
  f.observer.tick();
  assert.equal(row()?.entry, "entry");
  assert.equal(opens, beforeReplacement + 1);
});

for (const [name, make, reader] of [["frontend", embeddedRecipientTranscript, savedSubagentReceiptReader],
  ["fixed Server domain", generatedTranscript as typeof embeddedRecipientTranscript,
    generatedReader as typeof savedSubagentReceiptReader]] as const) {
  for (const fault of ["replacement", "refused update"]) {
    test(`33 unresolved saved receipts conserve work and recover on ${name} after ${fault}`, t => {
      const f = fixture(t);
      type Session = Parameters<typeof make>[0];
      type Entry = ReturnType<Session["getBranch"]>[number];
      const entries = [{ id: "launch" }, ...Array.from({ length: 33 }, (_, i) => ({ id: `entry-${i}`,
        type: "custom_message", customType: "background-completion-batch",
        details: { completionEventIds: [`shared-subagent:notice-${i}`] } }))] as Entry[];
      const manager = { getSessionId: () => origin.sessionId, getLeafId: () => "entry-32", getBranch: () => entries } as Session;
      const saved = new Map(entries.map(entry => [entry.id, entry]));
      let opens = 0, revision = "saved";
      const state = make(manager, origin, () => true, () => { opens++; return reader(saved.values()); }, () => revision);
      if (fault === "replacement") f.older.exec("UPDATE shared_subagent_change_source_v1 SET generation='replacement'");
      else {
        for (let i = 0; i < 33; i++) f.add(`notice-${i}`, "launch", 1);
        f.older.exec(`CREATE TRIGGER refuse_receipt BEFORE UPDATE OF entry ON shared_subagent_notifications_v1 BEGIN SELECT RAISE(IGNORE); END`);
      }
      const attempts = t.mock.method(f.journal, "receiptNotification");
      f.observer.attach({ ...state, enqueue() { assert.fail("claimed receipts must not be redelivered"); } });
      const tick = () => {
        const before = attempts.mock.callCount();
        f.observer.tick();
        assert.ok(attempts.mock.callCount() - before <= 32, "retry work has a fixed budget per poll");
      };
      for (let i = 0; i < 100; i++) tick();
      assert.equal(opens, 1, "unchanged unresolved receipt overflow must not reopen the transcript");
      if (fault === "replacement") f.add("notice-32", "launch", 1);
      else f.older.exec("DROP TRIGGER refuse_receipt");
      for (let i = 0; i < 5; i++) tick();
      const read = f.db.prepare("SELECT entry FROM shared_subagent_notifications_v1 WHERE id=?");
      assert.equal(read.get("notice-32")?.entry, "entry-32");
      assert.equal(opens, 1, "database progress does not change the saved revision");

      saved.delete("entry-31");
      revision = "rewritten";
      if (fault === "replacement") f.add("notice-31", "launch", 1);
      else f.older.exec("UPDATE shared_subagent_notifications_v1 SET entry=NULL WHERE id='notice-31'; UPDATE shared_subagent_change_source_v1 SET generation='new-source'");
      for (let i = 0; i < 5; i++) tick();
      assert.equal(read.get("notice-31")?.entry, null, "a rewritten file cannot certify removed evidence");
      saved.set("entry-31", entries[32]!);
      revision = "persisted again";
      for (let i = 0; i < 5; i++) tick();
      assert.equal(read.get("notice-31")?.entry, "entry-31");
    });
  }
}
