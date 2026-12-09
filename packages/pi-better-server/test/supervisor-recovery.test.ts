import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { readOwnerBranch } from "../src/runtime/supervisor-delivery-verifier.ts";
import { createSupervisorRecovery } from "../src/runtime/supervisor-recovery.ts";
import { matchesSupervisorScope, supervisorSubject } from "../src/runtime/supervisor-scope.ts";

test("recovery lists and schedules only the current Assignment attempt's commitment", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "supervisor-assigned-recovery-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: { supervisorMode: { enabled: true, scenarios: ["commitment-followup"] } } }));
  const owner = { workspace: root, sessionId: "worker" };
  const scopedOwner = { ...owner, agentDir: root };
  const other = { ...owner, sessionId: "different-worker" };
  const timestamp = new Date(1_000).toISOString();
  const user = { type: "message", id: "task", parentId: null, timestamp,
    message: { role: "user", content: "Review checklist", timestamp: 1_000 } } satisfies SessionEntry;
  const first = { assignmentId: "delegated-task", attemptId: "first" };
  const retry = { ...first, attemptId: "retry" };
  let assignment = first;
  let attached = true;
  const recovery = createSupervisorRecovery(root, {
    allowed: () => true, branch: (owner, path) => readOwnerBranch(path, owner), now: () => 1_000,
    current(current, branchId, outcomeId) {
      if (!attached) return;
      return readOwnerBranch(join(root, `${current.sessionId}.jsonl`), current).then(branch =>
        !!branch && matchesSupervisorScope({ ...current, agentDir: root }, branch, { branchId, outcomeId }, assignment));
    },
  });
  const commitment = (id: string, outcome: string, parentId: string) => ({ type: "custom", id, parentId, timestamp,
    customType: "pi-better-harness:supervisor-commitment",
    data: { id, outcome, action: "Check staging", verification: "Read checklist", status: "accepted" } });
  const original = commitment("first-commitment", supervisorSubject(scopedOwner, [user], first)!.revision, user.id);
  const replacement = commitment("retry-commitment", supervisorSubject(scopedOwner, [user], retry)!.revision, original.id);
  const selection = (id: string) => ({ commitmentId: id, commitmentEntry: id, minutes: 1 });
  for (const current of [owner, other]) {
    const file = join(root, `${current.sessionId}.jsonl`);
    const header = { type: "session", version: 3, id: current.sessionId, timestamp, cwd: root };
    writeFileSync(file, [header, user, original, replacement].map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
    recovery.attach(current, file);
  }
  assert.deepEqual((await recovery.list(owner)).commitments.map(item => item.id), [original.id]);
  assert.deepEqual((await recovery.list(other)).commitments, []);
  await assert.rejects(recovery.schedule(other, selection(original.id)), /commitment changed/);
  attached = false;
  assert.deepEqual((await recovery.list(owner)).commitments, []);
  await assert.rejects(recovery.schedule(owner, selection(original.id)), /commitment changed/);
  attached = true;
  assignment = retry;
  assert.deepEqual((await recovery.list(owner)).commitments.map(item => item.id), [replacement.id]);
  const history = { branch: user.id, outcome: original.data.outcome, outcomeRevision: original.data.outcome };
  const originalHistory = await recovery.list(owner, history);
  assert.deepEqual(originalHistory.commitments.map(item => [item.id, item.canRemind]), [[original.id, false]]);
  assert.deepEqual(await recovery.list(owner, { ...history, branch: "foreign-branch" }), { available: false, commitments: [] });
  await assert.rejects(recovery.schedule(owner, selection(original.id)), /commitment changed/);
  assert.deepEqual(await recovery.schedule(owner, selection(replacement.id)), { due: 61_000 });
  assert.deepEqual((await recovery.list(owner)).commitments[0]?.reminder, { due: 61_000, status: "scheduled" });
});

test("an event recovers the prior legacy remedy from its own Outcome and branch", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "supervisor-legacy-recovery-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const owner = { workspace: root, sessionId: "owner" };
  const path = join(root, "owner.jsonl");
  const timestamp = new Date(1_000).toISOString();
  const outcome = (id: string, parentId: string | null): SessionEntry => ({ type: "custom", id, parentId, timestamp,
    customType: "pi-better-harness:outcome", data: { version: 1, outcome: { status: "active", objective: id } } });
  const remedy = (id: string, parentId: string, binding: string): SessionEntry => ({ type: "custom", id, parentId, timestamp,
    customType: "pi-better-harness:supervisor-commitment",
    data: { id, outcome: binding, action: "Check staging", verification: "Read checklist", status: "attempted" } });
  const original = outcome("original", null);
  const attempted = remedy("original-attempt", original.id, original.id);
  const ownerScope = { ...owner, agentDir: root };
  const revision = supervisorSubject(ownerScope, [original, attempted])!.revision;
  const scoped = remedy("scoped-attempt", attempted.id, revision);
  const later = remedy("later-legacy-attempt", scoped.id, original.id);
  const replacement = outcome("replacement", later.id);
  const unrelated = remedy("replacement-attempt", replacement.id, replacement.id);
  const header = { type: "session", version: 3, id: owner.sessionId, timestamp, cwd: root };
  writeFileSync(path, [header, original, attempted, scoped, later, replacement, unrelated].map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
  const recovery = createSupervisorRecovery(root, { allowed: () => true, branch: (owner, path) => readOwnerBranch(path, owner), current: () => undefined });
  recovery.attach(owner, path);
  const history = { branch: scoped.id, outcome: revision, outcomeRevision: revision };
  const result = await recovery.list(owner, history);
  assert.deepEqual(result.commitments.map(item => [item.id, item.status]), [[scoped.id, "attempted"], [attempted.id, "attempted"]]);
  const otherRevision = supervisorSubject(ownerScope, [original, attempted, scoped, later, replacement])!.revision;
  assert.deepEqual((await recovery.list(owner, { ...history, outcome: otherRevision, outcomeRevision: otherRevision })).commitments, []);
});

test("scheduling revalidates the selected commitment and scope after the recipient reply", async t => {
  for (const change of ["verified commitment", "replacement instruction", "replacement Outcome", "tool result"] as const) {
    await t.test(change, async t => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "supervisor-recovery-scope-race-")));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: { supervisorMode: { enabled: true, scenarios: ["commitment-followup"] } } }));
      const owner = { workspace: root, sessionId: "worker" };
      const scopedOwner = { ...owner, agentDir: root };
      const assignment = { assignmentId: "delegated-task", attemptId: "first" };
      const path = join(root, "worker.jsonl");
      const timestamp = new Date(1_000).toISOString();
      const user = { type: "message", id: "task", parentId: null, timestamp,
        message: { role: "user", content: "Review checklist", timestamp: 1_000 } } satisfies SessionEntry;
      const outcome = { type: "custom", id: "outcome", parentId: user.id, timestamp, customType: "pi-better-harness:outcome",
        data: { version: 1, outcome: { status: "active", objective: "Review checklist" } } } satisfies SessionEntry;
      const legacy = change === "replacement Outcome";
      const item = { id: "commitment", outcome: legacy ? outcome.id : supervisorSubject(scopedOwner, [user], assignment)!.revision,
        action: "Check staging", verification: "Read checklist", status: "accepted" };
      const accepted = { type: "custom", id: "accepted", parentId: legacy ? outcome.id : user.id, timestamp,
        customType: "pi-better-harness:supervisor-commitment", data: item };
      writeFileSync(path, [
        { type: "session", version: 3, id: owner.sessionId, timestamp, cwd: root }, user, ...(legacy ? [outcome] : []), accepted,
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });

      const next = { id: "next", parentId: accepted.id, timestamp };
      const updates: Record<typeof change, SessionEntry> = {
        "verified commitment": { ...accepted, ...next, type: "custom", data: { ...item, status: "verified" } },
        "replacement instruction": { ...user, ...next, message: { ...user.message, content: "Start an unrelated task: review the release notes." } },
        "replacement Outcome": { ...outcome, ...next, data: { version: 1, outcome: { status: "active", objective: "Review release notes" } } },
        "tool result": { ...next, type: "message", message: { role: "toolResult", toolCallId: "read-checklist", toolName: "read",
          content: [{ type: "text", text: "Checklist read" }], isError: false, timestamp: 1_000 } },
      };
      const append = () => appendFileSync(path, JSON.stringify(updates[change]) + "\n");
      const recovery = createSupervisorRecovery(root, {
        allowed: () => true, branch: (owner, path) => readOwnerBranch(path, owner), now: () => 1_000,
        async current(current, branchId, outcomeId) {
          const validScope = async () => {
            const branch = await readOwnerBranch(path, current);
            assert.ok(branch);
            return matchesSupervisorScope(scopedOwner, branch, { branchId, outcomeId }, legacy ? undefined : assignment);
          };
          if (change === "verified commitment") append();
          const valid = await validScope();
          assert.equal(valid, true);
          if (change !== "verified commitment") {
            // Deliver the positive reply only after the transcript has advanced.
            append();
            assert.equal(await validScope(), change === "tool result");
          }
          return valid;
        },
      });
      recovery.attach(owner, path);
      const pending = recovery.schedule(owner, { commitmentId: item.id, commitmentEntry: accepted.id, minutes: 1 });
      const shouldSchedule = change === "tool result";
      if (shouldSchedule) assert.deepEqual(await pending, { due: 61_000 });
      else await assert.rejects(pending, /commitment changed/);

      // A retired or hidden reminder can still occupy a durable row.
      const db = new DatabaseSync(join(root, "supervisor-recovery.sqlite"), { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT COUNT(*) AS count FROM reminders").get()?.count, shouldSchedule ? 1 : 0);
      } finally { db.close(); }
    });
  }
});

test("a one-time reminder survives reopen and reads only the changed owner's transcript", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "supervisor-recovery-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: { supervisorMode: { enabled: true, scenarios: ["commitment-followup"] } } }));
  for (const unrelated of [1, 16]) {
    let now = 1_000;
    const reads: string[] = [], checks: string[] = [];
    const service = () => createSupervisorRecovery(root, {
      allowed: () => true,
      branch(owner, path) { reads.push(owner.sessionId); return readOwnerBranch(path, owner); },
      async current(owner) { checks.push(owner.sessionId); return true; },
      now: () => now,
    });
    const recovery = service();
    const owner = { workspace: root, sessionId: `target-${unrelated}` };
    for (const sessionId of [owner.sessionId, ...Array.from({ length: unrelated }, (_, index) => `unrelated-${index}`)]) {
      const path = join(root, `${sessionId}.jsonl`);
      const timestamp = new Date(now).toISOString();
      writeFileSync(path, [
        { type: "session", version: 3, id: sessionId, timestamp, cwd: root },
        { type: "custom", id: "outcome", parentId: null, timestamp, customType: "pi-better-harness:outcome", data: { outcome: { status: "active" } } },
        { type: "custom", id: "attempt", parentId: "outcome", timestamp, customType: "pi-better-harness:supervisor-commitment",
          data: { id: "fixture-commitment", outcome: "outcome", action: "Restore the observer", verification: "Read the stage", status: "attempted", evidence: "call-1", observed: "Restart reported" } },
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
      recovery.attach({ workspace: root, sessionId }, path);
    }
    const selection = { commitmentId: "fixture-commitment", commitmentEntry: "attempt", minutes: 1 };
    const settled = await Promise.allSettled([recovery.schedule(owner, selection), recovery.schedule(owner, selection)]);
    assert.equal(settled.filter(result => result.status === "fulfilled").length, 1);
    const rejected = settled.find(result => result.status === "rejected");
    assert.match(rejected?.reason.message, /already scheduled/);
    const restarted = service();
    assert.deepEqual((await restarted.list(owner)).commitments[0]?.reminder, { due: 61_000, status: "scheduled" });
    now = 61_000;
    const commitments = (await restarted.list(owner)).commitments;
    assert.equal(commitments.length, 1);
    const [item] = commitments;
    assert.deepEqual(item?.reminder, { due: 61_000, status: "due" });
    assert.equal(item?.canRemind, false);
    assert.equal(item?.history[0]?.evidence, "call-1");
    assert.deepEqual(reads, Array(6).fill(owner.sessionId));
    assert.deepEqual(checks, Array(2).fill(owner.sessionId));
    t.diagnostic(JSON.stringify({ unrelated, transcriptReads: reads.length, ownerChecks: checks.length, persistedReminders: 1 }));
  }
});

test("a retired reminder cannot come due after verification or a scope change", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "supervisor-retired-reminder-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: { supervisorMode: { enabled: true, scenarios: ["commitment-followup"] } } }));
  for (const retirement of ["verified", "inactive Outcome", "replacement instruction"]) {
    await t.test(retirement, async () => {
      let now = 1_000;
      const owner = { workspace: root, sessionId: retirement };
      const path = join(root, `${owner.sessionId}.jsonl`);
      const customEntry = (id: string, parentId: string | null, customType: string, data: unknown) => ({
        type: "custom", id, parentId, timestamp: new Date(now).toISOString(), customType: `pi-better-harness:${customType}`, data,
      });
      const instruction = (id: string, parentId: string | null, content: string) => ({
        type: "message" as const, id, parentId, timestamp: new Date(now).toISOString(),
        message: { role: "user" as const, content, timestamp: now },
      });
      const instructionOnly = retirement === "replacement instruction";
      const anchor = instructionOnly ? instruction("instruction", null, "Restore the service") :
        customEntry("outcome", null, "outcome", { outcome: { status: "active" } });
      const scope = instructionOnly ? supervisorSubject({ ...owner, agentDir: root }, [anchor as SessionEntry])!.revision : anchor.id;
      const item = { id: "recovery", outcome: scope, action: "Restore service", verification: "Check status", status: "attempted" };
      writeFileSync(path, [
        { type: "session", version: 3, id: owner.sessionId, timestamp: new Date(now).toISOString(), cwd: root },
        anchor,
        customEntry("attempt", anchor.id, "supervisor-commitment", item),
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
      let attached = !instructionOnly;
      const service = createSupervisorRecovery(root, { allowed: () => true,
        branch: (owner, path) => readOwnerBranch(path, owner),
        current(owner, branchId, outcomeId) {
          if (!attached) return;
          if (!instructionOnly) return Promise.resolve(true);
          return readOwnerBranch(path, owner).then(branch =>
            !!branch && matchesSupervisorScope({ ...owner, agentDir: root }, branch, { branchId, outcomeId }));
        }, now: () => now });
      service.attach(owner, path);
      const selection = { commitmentId: item.id, commitmentEntry: "attempt", minutes: 1 };
      if (instructionOnly) {
        await assert.rejects(service.schedule(owner, selection), /commitment changed or is unavailable/);
        attached = true;
      }
      const { due } = await service.schedule(owner, selection);
      now = due - 1;
      const update = retirement === "verified"
        ? customEntry("verified", "attempt", "supervisor-commitment", { ...item, status: "verified", evidence: "check" })
        : instructionOnly ? instruction("replacement", "attempt", "Inspect a different service")
          : customEntry("new-outcome", "attempt", "outcome", { outcome: { status: "active" } });
      appendFileSync(path, JSON.stringify(update) + "\n");

      const reminder = async () => (await service.list(owner)).commitments[0]?.reminder;
      assert.deepEqual(await reminder(), { due, status: "retired" });
      now = due;
      assert.deepEqual(await reminder(), { due, status: "retired" });
      now = due + 1;
      assert.deepEqual(await reminder(), { due, status: "retired" });
    });
  }
});
