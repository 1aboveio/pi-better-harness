import { describe, expect, it } from "vitest";
import { collectBackgroundTaskGoalActivity } from "./goal-provider.js";
import type { BackgroundTaskMeta } from "./types.js";

function meta(overrides: Partial<BackgroundTaskMeta>): BackgroundTaskMeta {
  return {
    id: "bg_test_1",
    kind: "process",
    status: "running",
    startedAt: 100,
    lastProgressAt: Date.now(),
    logPath: "/tmp/bg_test_1.log",
    cwd: "/tmp/project",
    spawnPid: 123,
    ...overrides,
  };
}

describe("goal provider", () => {
  it("retains only tasks whose captured branch is on the active branch", () => {
    const ctx = { cwd: "/tmp/project", sessionManager: { getSessionId: () => "session-a", getBranch: () => [{ id: "active" }] } } as never;
    const snapshot = collectBackgroundTaskGoalActivity([
      meta({ id: "own", callbackOrigin: { cwd: "/tmp/project", sessionId: "session-a", branchId: "active" } }),
      meta({ id: "foreign", callbackOrigin: { cwd: "/tmp/project", sessionId: "session-a", branchId: "other" } }),
    ], ctx);
    expect(snapshot.items.map(item => item.id)).toEqual(["own"]);
  });
  it("reports running background tasks as active goal activity", () => {
    const snapshot = collectBackgroundTaskGoalActivity([
      meta({ id: "running", status: "running", name: "watch pr" }),
      meta({ id: "succeeded", status: "succeeded", endedAt: 200 }),
      meta({ id: "failed", status: "failed", endedAt: 300 }),
      meta({ id: "dismissed", status: "failed", dismissedAt: 400 }),
    ]);

    expect(snapshot.providerId).toBe("background-tasks");
    expect(snapshot.items.map((item) => item.id)).toEqual(["running", "succeeded", "failed"]);
    expect(snapshot.items.find((item) => item.id === "running")).toMatchObject({
      label: "watch pr",
      status: "running",
      active: true,
      terminal: false,
      attention: false,
    });
    expect(snapshot.items.find((item) => item.id === "succeeded")).toMatchObject({
      status: "succeeded",
      active: false,
      terminal: true,
      attention: false,
    });
    expect(snapshot.items.find((item) => item.id === "failed")).toMatchObject({
      status: "failed",
      active: false,
      terminal: true,
      attention: true,
    });
  });

  it("scopes activity to the active cwd and session", () => {
    const snapshot = collectBackgroundTaskGoalActivity([
      meta({ id: "active-session", status: "running", callbackOrigin: { cwd: "/tmp/project", sessionId: "session-a" } }),
      meta({ id: "other-session", status: "running", callbackOrigin: { cwd: "/tmp/project", sessionId: "session-b" } }),
      meta({ id: "other-cwd", status: "running", callbackOrigin: { cwd: "/tmp/other", sessionId: "session-a" } }),
      meta({ id: "legacy", status: "running" }),
    ], context("/tmp/project", "session-a"));

    expect(snapshot.items.map((item) => item.id)).toEqual(["active-session"]);
  });

  it("carries terminal proof only for explicitly opted-out tasks with a captured launch entry", () => {
    const origin = { cwd: "/tmp/project", sessionId: "session-a", branchId: "launch" };
    const ctx = { cwd: origin.cwd, sessionManager: { getSessionId: () => origin.sessionId, getBranch: () => [{ id: "launch" }] } } as never;
    const settled = { callback: false, callbackOrigin: origin, status: "succeeded", endedAt: 200 } as const;
    const snapshot = collectBackgroundTaskGoalActivity([
      meta({ ...settled, id: "eligible" }),
      meta({ ...settled, id: "not-finished", status: "running" }),
      meta({ ...settled, id: "callback", callback: true }),
      meta({ ...settled, id: "default", callback: undefined }),
      meta({ ...settled, id: "missing-branch", callbackOrigin: { ...origin, branchId: null } }),
      meta({ ...settled, id: "missing-end", endedAt: undefined }),
      meta({ ...settled, id: "foreign", callbackOrigin: { ...origin, branchId: "other" } }),
    ], ctx, 300);
    expect(snapshot.items.map(({ id, terminalResult }) => [id, terminalResult])).toEqual([
      ["eligible", { id: JSON.stringify(["task", "eligible", 200]), callback: false, launchBranchId: "launch" }],
      ["not-finished", undefined], ["callback", undefined], ["default", undefined],
      ["missing-branch", undefined], ["missing-end", undefined],
    ]);
  });

  it("uses the committed operation revision and explicit parent ownership for durable rows", () => {
    const task = {
      id: "task", operationId: "operation", kind: "process", status: "succeeded",
      active: false, terminal: true, attention: false, cwd: "/tmp/project", startedAt: 100, endedAt: 200,
      exitCode: 0, signal: null, waits: [], logPaths: { stdout: "out", stderr: "err", events: "events" },
      detailLost: false, terminalRevision: 1, terminalOutcome: "succeeded", callbackDisabled: true,
      owner: { kind: "parent-session", workspace: "/tmp/project", sessionId: "session-a", goalId: "goal" },
    } as const;
    const snapshot = collectBackgroundTaskGoalActivity([], context("/tmp/project", "session-a"), 300, [
      task,
      { ...task, id: "uncommitted", terminalRevision: 0 },
      { ...task, id: "default", callbackDisabled: undefined },
      { ...task, id: "independent", owner: { ...task.owner, kind: "worker-conversation" } },
      { ...task, id: "unowned", owner: { ...task.owner, goalId: null } },
      { ...task, id: "captured-launch", goalLaunchBranchId: "launch-entry", owner: { ...task.owner, goalId: null } },
    ]);
    expect(snapshot.items.map(({ terminalResult }) => terminalResult)).toEqual([
      { id: JSON.stringify(["operation", "operation", 1]), callback: false, goalId: "goal" },
      undefined, undefined, undefined, undefined,
      { id: JSON.stringify(["operation", "operation", 1]), callback: false, launchBranchId: "launch-entry" },
    ]);
  });

  it("drops old terminal rows from goal attention", () => {
    const now = 1_000_000;
    const snapshot = collectBackgroundTaskGoalActivity([
      meta({ id: "recent-failure", status: "failed", endedAt: now - 10_000, callbackOrigin: { cwd: "/tmp/project", sessionId: "session-a" } }),
      meta({ id: "old-failure", status: "failed", endedAt: now - 31_000, callbackOrigin: { cwd: "/tmp/project", sessionId: "session-a" } }),
      meta({ id: "running", status: "running", callbackOrigin: { cwd: "/tmp/project", sessionId: "session-a" } }),
    ], context("/tmp/project", "session-a"), now);

    expect(snapshot.items.map((item) => item.id)).toEqual(["recent-failure", "running"]);
    expect(snapshot.nextDeadline).toBe(now + 20_000);
    const expired = collectBackgroundTaskGoalActivity([
      meta({ id: "recent-failure", status: "failed", endedAt: now - 10_000, callbackOrigin: { cwd: "/tmp/project", sessionId: "session-a" } }),
    ], context("/tmp/project", "session-a"), now + 20_000);
    expect(expired.items).toEqual([]);
    expect(expired.nextDeadline).toBeNull();
  });
});

function context(cwd: string, sessionId?: string) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
    },
  } as never;
}