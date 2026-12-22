import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";

import { collectActivitySnapshot, planBackgroundDrainWake } from "../src/activity.js";
import { reconstructGoalSnapshot } from "../src/goal-state.js";
import type { ActivitySnapshot, BackgroundWorkItem, GoalSnapshot } from "../src/types.js";
import {
  collectSubagentActivity,
  effectiveSubagentStatus,
  type SubagentRunMeta,
} from "../src/subagents.js";

function meta(overrides: Partial<SubagentRunMeta>): SubagentRunMeta {
  return {
    id: "sa_1",
    status: "running",
    pid: 123,
    spawnPid: 999,
    cwd: "/tmp",
    promptPreview: "task",
    startedAt: 10,
    ...overrides,
  };
}

function goal(id: string, status: GoalSnapshot["status"] = "active"): GoalSnapshot {
  return {
    goalId: id,
    objective: "do work",
    status,
    tokenBudget: null,
    usage: { tokensUsed: 0, activeSeconds: 0 },
    createdAt: 1,
    updatedAt: 1,
    activeStartedAt: status === "active" ? 1 : null,
    completedAt: status === "complete" ? 1 : null,
  };
}

function activitySnapshot(active: boolean): ActivitySnapshot {
  return {
    version: 1,
    category: active ? "background-running" : "idle-waiting",
    foregroundRunning: false,
    backgroundRunning: active,
    activeBackgroundCount: active ? 1 : 0,
    unhealthyBackgroundCount: 0,
    terminalAttentionCount: 0,
    providers: [
      {
        providerId: "test",
        items: active
          ? [{ id: "work", status: "running", active: true }]
          : [{ id: "work", status: "completed", active: false, terminal: true }],
      },
    ],
    generatedAt: 1,
  };
}

test("running subagent with dead pid is reported as exited", () => {
  assert.equal(effectiveSubagentStatus(meta({ status: "running" }), () => false), "exited");
});

test("running and orphaned subagents are active background work", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-better-goal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runsDir = join(dir, "runs");
  const metas = [
    meta({ id: "running", status: "running", pid: 1, spawnPid: 42, startedAt: 3 }),
    meta({ id: "orphaned", status: "orphaned", pid: 2, spawnPid: 42, startedAt: 2 }),
    meta({ id: "completed", status: "completed", pid: 3, spawnPid: 42, startedAt: 1 }),
    meta({ id: "other-parent", status: "running", pid: 4, spawnPid: 7, startedAt: 4 }),
  ];

  for (const run of metas) {
    mkdirSync(join(runsDir, run.id), { recursive: true });
    writeFileSync(join(runsDir, run.id, "meta.json"), JSON.stringify(run));
  }

  const snapshot = collectSubagentActivity({
    baseDir: dir,
    parentPid: 42,
    processExists: () => true,
  });

  const byId = new Map(snapshot.items.map((item) => [item.id, item]));
  assert.equal(snapshot.items.length, 3);
  assert.equal(byId.get("running")?.active, true);
  assert.equal(byId.get("orphaned")?.active, true);
  assert.equal(byId.get("orphaned")?.unhealthy, true);
  assert.equal(byId.get("completed")?.active, false);
  assert.equal(byId.has("other-parent"), false);
});

test("activity category prefers foreground over background", async () => {
  const snapshot = await collectActivitySnapshot(
    {} as never,
    [
      {
        id: "test",
        getActivity: () => ({
          providerId: "test",
          items: [{ id: "work", status: "running", active: true }],
        }),
      },
    ],
    true,
    100,
  );

  assert.equal(snapshot.category, "foreground-running");
  assert.equal(snapshot.backgroundRunning, true);
  assert.equal(snapshot.activeBackgroundCount, 1);
});

test("drain wakes for a verified Goal result once, including when the running snapshot was missed", () => {
  const observed = planBackgroundDrainWake(null, goal("g1"), activitySnapshot(true));
  assert.deepEqual(observed, {
    nextTracker: { goalId: "g1", activeSignature: "work:running" },
    wakeSignature: null,
  });

  const settled = activitySnapshot(false);
  settled.providers[0]!.items[0]!.terminalResult = { id: "result-1", goalId: "g1", callback: false };
  const differentGoal = planBackgroundDrainWake(observed.nextTracker, goal("g2"), settled);
  assert.deepEqual(differentGoal, { nextTracker: null, wakeSignature: null });

  const expected = JSON.stringify(["g1", "test", "result-1"]);
  const drained = planBackgroundDrainWake(observed.nextTracker, goal("g1"), settled);
  assert.equal(drained.wakeSignature, expected);
  assert.deepEqual(drained.wakeSignatures, [expected]);
  assert.equal(planBackgroundDrainWake(null, goal("g1"), settled).wakeSignature, expected);

  const runningAgain = planBackgroundDrainWake(drained.nextTracker, goal("g1"), activitySnapshot(true));
  settled.providers[0]!.items[0]!.status = "failed";
  settled.generatedAt = 50;
  assert.equal(planBackgroundDrainWake(runningAgain.nextTracker, goal("g1"), settled).wakeSignature, null);
  const completed = planBackgroundDrainWake(observed.nextTracker, goal("g1", "complete"), settled);
  assert.deepEqual(completed, { nextTracker: null, wakeSignature: null });
});

test("disappearance, provider-owned results and missing proof cannot wake a Goal", () => {
  const running = planBackgroundDrainWake(null, goal("g1"), activitySnapshot(true));
  const settled = activitySnapshot(false);
  const item = settled.providers[0]!.items[0]!;
  const result = { id: "stable", goalId: "g1", callback: false } as const;
  for (const items of [
    [], [item], [{ ...item, terminalResult: { ...result, callback: true } as unknown as BackgroundWorkItem["terminalResult"] }],
    [{ ...item, terminalResult: { ...result, id: " " } }], [{ ...item, terminalResult: { ...result, goalId: "g2" } }],
    [{ ...item, terminalResult: result, terminal: false }],
  ]) {
    settled.providers[0]!.items = items as BackgroundWorkItem[];
    assert.equal(planBackgroundDrainWake(running.nextTracker, goal("g1"), settled).wakeSignature, null);
  }
});

test("simultaneous results retain separate durable keys across changes in the visible batch", () => {
  const snapshot = activitySnapshot(false);
  const item = snapshot.providers[0]!.items[0]!;
  snapshot.providers[0]!.items = [
    { ...item, terminalResult: { id: "first", goalId: "g1", callback: false } },
    { ...item, terminalResult: { id: "second", goalId: "g1", callback: false } },
  ];
  const batch = planBackgroundDrainWake(null, goal("g1"), snapshot);
  assert.deepEqual(batch.wakeSignatures, [JSON.stringify(["g1", "test", "first"]), JSON.stringify(["g1", "test", "second"])]);
  snapshot.providers[0]!.items.shift();
  assert.equal(planBackgroundDrainWake(null, goal("g1"), snapshot).wakeSignature, batch.wakeSignatures?.[1]);
  assert.equal(planBackgroundDrainWake(batch.nextTracker, goal("g1"), snapshot).wakeSignature, null);
});

test("the captured launch entry resolves against its historic Goal in one branch read", async () => {
  let branchReads = 0;
  const ctx = { sessionManager: { getBranch() {
    branchReads++;
    return [
      { id: "before", type: "message" },
      { id: "goal", type: "custom", customType: "pi-better-goal", data: { kind: "set", goal: { goalId: "g1" } } },
      { id: "launch", type: "message" },
      { id: "clear", type: "custom", customType: "pi-better-goal", data: { kind: "clear" } },
      { id: "after", type: "message" },
      { id: "new", type: "custom", customType: "pi-better-goal", data: { kind: "set", goal: { goalId: "g2" } } },
    ];
  } } } as never;
  const cache = new Map<string, string | undefined>();
  const snapshot = await collectActivitySnapshot(ctx, [
    { id: "test", getActivity: () => ({ providerId: "test", items: ["before", "launch", "after", "missing"].map(id => ({
      id, status: "completed", active: false, terminal: true,
      terminalResult: { id, callback: false, launchBranchId: id },
    })) }) },
  ], false, 0, cache);
  const repeated = await collectActivitySnapshot(ctx, [{ id: "test", getActivity: () => ({ providerId: "test", items: [{
    id: "launch", status: "completed", active: false, terminal: true,
    terminalResult: { id: "launch", callback: false, launchBranchId: "launch" },
  }, {
    id: "missing", status: "completed", active: false, terminal: true,
    terminalResult: { id: "missing", callback: false, launchBranchId: "missing" },
  }] }) }], false, 1, cache);
  assert.equal(repeated.providers[0]!.items[0]!.terminalResult?.goalId, "g1");
  assert.equal(branchReads, 1);
  assert.deepEqual(snapshot.providers[0]!.items.map(item => item.terminalResult?.goalId), [undefined, "g1", undefined, undefined]);
  assert.equal(planBackgroundDrainWake(null, goal("g1"), snapshot).wakeSignature, JSON.stringify(["g1", "test", "launch"]));
  assert.equal(planBackgroundDrainWake(null, goal("g2"), snapshot).wakeSignature, null);
});

test("goal reconstruction follows set, usage, and clear entries", () => {
  const entries = [
    {
      type: "custom",
      customType: "pi-better-goal",
      data: {
        kind: "set",
        goal: {
          goalId: "g1",
          objective: "do work",
          status: "active",
          tokenBudget: null,
          usage: { tokensUsed: 0, activeSeconds: 0 },
          createdAt: 1,
          updatedAt: 1,
        },
      },
    },
    {
      type: "custom",
      customType: "pi-better-goal",
      data: { kind: "usage", status: "budgetLimited" },
    },
  ];

  assert.deepEqual(reconstructGoalSnapshot(entries), {
    goalId: "g1",
    objective: "do work",
    status: "budgetLimited",
    tokenBudget: null,
    usage: { tokensUsed: 0, activeSeconds: 0 },
    createdAt: 1,
    updatedAt: 1,
    activeStartedAt: null,
    completedAt: null,
  });

  assert.equal(reconstructGoalSnapshot([...entries, { type: "custom", customType: "pi-better-goal", data: { kind: "clear" } }]), null);
});

test("partial unverified coverage retains only the current goal's verified drain tracker", async () => {
  const snapshot = await collectActivitySnapshot({} as never, [
    { id: "unknown", getActivity: () => { throw new Error("scope rebuilding"); } },
    { id: "known", getActivity: () => ({ providerId: "known", items: [
      { id: "settled", status: "completed", active: false, terminal: true, terminalResult: { id: "stable", goalId: "g1", callback: false } },
    ] }) },
  ], false);
  const tracker = { goalId: "g1", activeSignature: "previous:running" };
  assert.equal(snapshot.coverage, "unverified");
  assert.equal(snapshot.providers[1]!.items.length, 1, "verified rows remain observable without authorizing drain");
  assert.deepEqual(planBackgroundDrainWake(tracker, goal("g1"), snapshot), { nextTracker: tracker, wakeSignature: null });
  assert.deepEqual(planBackgroundDrainWake(tracker, goal("g2"), snapshot), { nextTracker: null, wakeSignature: null });
  assert.deepEqual(planBackgroundDrainWake(tracker, goal("g1", "paused"), snapshot), { nextTracker: null, wakeSignature: null });
});