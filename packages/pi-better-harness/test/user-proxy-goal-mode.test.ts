import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventBus, SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createGoalSnapshot, goalClearEntry, goalSetEntry, goalWithStatus } from "pi-better-goal/src/goal-state.ts";
import { EXTENSION_NAME as goalEntryType } from "pi-better-goal/src/types.ts";
import { ENTRY } from "../extensions/user-proxy/evidence.ts";
import { createProxyModeReader, goalModeSnapshot, setGoalMode } from "../extensions/user-proxy/goal-mode.ts";
import { readAutoMode } from "../extensions/user-proxy/settings.ts";

function session() {
  const manager = SessionManager.inMemory();
  const ctx = { cwd: manager.getCwd(), sessionManager: manager } as ExtensionContext;
  const pi = { events: createEventBus(), appendEntry: (type, data) => manager.appendCustomEntry(type, data) } as ExtensionAPI;
  return { manager, ctx, pi };
}

test("Goal mode stays on its branch and follows only the current unfinished Goal", t => {
  const { manager, ctx, pi } = session();
  const sibling = session();
  const goal = createGoalSnapshot("Paginate the report");
  const siblingGoal = createGoalSnapshot("Update help text");
  const base = readAutoMode(ctx);
  const override = base.mode === "auto" ? "off" : "auto";
  const read = createProxyModeReader();
  const branchReads = t.mock.method(manager, "getBranch");
  assert.equal(read(ctx).mode, base.mode);

  const root = manager.appendCustomEntry(goalEntryType, goalSetEntry(goal, "command"));
  assert.equal(read(ctx).mode, base.mode);
  assert.throws(() => setGoalMode(pi, ctx, siblingGoal.goalId, override), /current unfinished Goal/);
  assert.equal(manager.getLeafId(), root);
  setGoalMode(pi, ctx, goal.goalId, override);
  const overridden = manager.getLeafId()!;
  const readsBeforeLookup = branchReads.mock.callCount();
  assert.equal(read(ctx).mode, override);
  assert.equal(read(ctx).scope, "goal");
  assert.equal(branchReads.mock.callCount(), readsBeforeLookup, "same-branch reads use Pi's entry lookup");
  setGoalMode(pi, ctx, goal.goalId, override);
  assert.equal(manager.getLeafId(), overridden);

  manager.appendCustomEntry(goalEntryType, goalSetEntry(siblingGoal, "command"));
  assert.equal(read(ctx).mode, base.mode);
  sibling.manager.appendCustomEntry(goalEntryType, goalSetEntry(goal, "command"));
  assert.equal(read(sibling.ctx).mode, readAutoMode(sibling.ctx).mode);
  manager.branch(overridden);
  assert.equal(read(ctx).mode, override);
  manager.branch(root);
  assert.deepEqual(goalModeSnapshot(manager.getBranch(), goal.goalId), { decisions: [] });
  assert.equal(read(ctx).mode, base.mode);

  manager.branch(overridden);
  const completed = manager.appendCustomEntry(goalEntryType, goalSetEntry(goalWithStatus(goal, "complete"), "command"));
  assert.equal(read(ctx).mode, base.mode);
  assert.throws(() => setGoalMode(pi, ctx, goal.goalId, base.mode), /current unfinished Goal/);
  assert.equal(manager.getLeafId(), completed);
  manager.appendCustomEntry(goalEntryType, goalClearEntry(goal.goalId, "command"));
  assert.deepEqual(read(ctx), base);
});

test("Goal history projects safe text from delivered receipts for the requested Goal", () => {
  const { manager } = session();
  const row = {
    goalId: "report", requestId: "receipt-1", source: "User Proxy", mode: "auto", receipt: "delivered",
    questions: [{ question: "How should we sort\nreport rows?", options: [{ label: "\x1b[31m\u202eStable sort\x1b[0m" }] }],
    decision: { rationale: "Keeps\trows with equal keys in order.", answers: [{ questionIndex: 0, optionIndexes: [0] }] },
  };
  for (const receipt of [
    row, { ...row, goalId: "another-goal" }, { ...row, goalId: undefined }, { ...row, receipt: "manual" },
    { ...row, receipt: "uncertain" }, { ...row, questions: [null] },
    { ...row, decision: { ...row.decision, rationale: "api_key: receipt-private" } },
  ]) manager.appendCustomEntry(ENTRY, receipt);
  assert.deepEqual(goalModeSnapshot(manager.getBranch(), row.goalId), {
    decisions: ["Question: How should we sort report rows? · Choice: Stable sort · Reason: Keeps rows with equal keys in order."],
  });
});
