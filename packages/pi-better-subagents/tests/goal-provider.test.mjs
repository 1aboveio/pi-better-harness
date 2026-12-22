import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { registerSubagentsGoalProvider } from "../goal-provider.ts";
import { logPathFor, removeMetaArtifacts, writeMeta } from "../registry.ts";
import { configureDirectObservation } from "../work-observation.ts";
import { assignmentFor } from "../assignment-projection.mjs";
import { commitAssignmentTerminal, registerAssignmentAttempt } from "../assignment-outcomes.ts";

const metas = [];
afterEach(() => {
    configureDirectObservation(undefined);
    for (const meta of metas.splice(0)) removeMetaArtifacts(meta);
});

function seed(id, callbackOrigin, extra = {}) {
    const meta = {
        id, status: "running", pid: process.pid, spawnPid: process.pid,
        cwd: "/child/worktree", callbackOrigin, promptPreview: id,
        startedAt: 0, logPath: logPathFor(id), sessionId: `child-${id}`, ...extra,
    };
    metas.push(meta);
    writeMeta(meta);
    return meta;
}

function provider() {
    const events = createEventBus();
    let current;
    events.on("pi-better-goal:register-provider", (value) => { current = value; });
    registerSubagentsGoalProvider({ events });
    return { events, get current() { return current; } };
}

function context(cwd, id) {
    return { cwd, sessionManager: SessionManager.inMemory(cwd, { id }) };
}

it("notifies only the captured workspace, session and branch owner", () => {
    const p = provider();
    const ctx = { cwd: "/project", sessionManager: { getSessionId: () => "parent-a", getBranch: () => [{ id: "branch-a" }] } };
    let changes = 0;
    const off = p.current.onActivityChanged(() => { changes++; }, ctx);
    seed("sa_goal_foreign_session", { cwd: "/project", sessionId: "parent-b", branchId: "branch-a" });
    seed("sa_goal_foreign_workspace", { cwd: "/other", sessionId: "parent-a", branchId: "branch-a" });
    seed("sa_goal_foreign_branch", { cwd: "/project", sessionId: "parent-a", branchId: "branch-b" });
    assert.equal(changes, 0);
    seed("sa_goal_exact_branch", { cwd: "/project", sessionId: "parent-a", branchId: "branch-a" });
    assert.equal(changes, 1);
    assert.deepEqual(p.current.getActivity(ctx).items.map(item => item.id), ["sa_goal_exact_branch"]);
    off(); p.events.clear();
});

it("scopes by stable callback origin, not child cwd, child session id or just the parent PID", () => {
    const own = seed("sa_goal_own", { cwd: "/project", sessionId: "parent-a" });
    seed("sa_goal_sibling", { cwd: "/project", sessionId: "parent-b" });
    seed("sa_goal_othercwd", { cwd: "/elsewhere", sessionId: "parent-a" });
    seed("sa_goal_unknown", undefined, { cwd: "/project" });
    seed("sa_goal_nosession", { cwd: "/project" });
    seed("sa_goal_otherparent", own.callbackOrigin, { spawnPid: process.pid + 1 });
    const p = provider();
    assert.equal(p.current.scope, "session");
    assert.deepEqual(p.current.getActivity(context("/project", "parent-a")).items.map((item) => item.id), [own.id]);
    p.events.clear();
});

it("retains foreground snapshots without context and cwd-only legacy origins without a session id", () => {
    const legacy = seed("sa_goal_legacy", undefined, { cwd: "/project" });
    const cwdOnly = seed("sa_goal_cwdonly", { cwd: "/project" });
    const identified = seed("sa_goal_identified", { cwd: "/project", sessionId: "known" });
    const elsewhere = seed("sa_goal_elsewhere", { cwd: "/elsewhere" });
    const p = provider();
    assert.deepEqual(new Set(p.current.getActivity().items.map((item) => item.id)), new Set([legacy.id, cwdOnly.id, identified.id, elsewhere.id]));
    for (const ctx of [{ cwd: "/project" }, { cwd: "/project", sessionManager: { getSessionId() { throw new Error("unavailable"); } } }]) {
        assert.deepEqual(new Set(p.current.getActivity(ctx).items.map((item) => item.id)), new Set([legacy.id, cwdOnly.id]));
    }
    p.events.clear();
});

it("publishes metadata settlement and preserves orphaned versus terminal activity after goal-ready registration", () => {
    const own = seed("sa_goal_lifecycle", { cwd: "/project", sessionId: "parent-a" }, { status: "orphaned" });
    const p = provider();
    p.events.emit("pi-better-goal:ready", {});
    const ctx = context("/project", "parent-a");
    let snapshot;
    const unsubscribe = p.current.onActivityChanged(() => { snapshot = p.current.getActivity(ctx); });
    const orphaned = p.current.getActivity(ctx).items[0];
    assert.equal(orphaned.active, true);
    assert.equal(orphaned.unhealthy, true);
    assert.equal(orphaned.terminal, false);
    writeMeta({ ...own, status: "completed", endedAt: 100 });
    assert.equal(snapshot.items[0].active, false);
    assert.equal(snapshot.items[0].terminal, true);
    assert.equal(snapshot.items[0].endedAt, 100);
    unsubscribe();
    p.events.clear();
});

it("reports the recorded attempt identity for a callback-disabled result in both activity paths", () => {
    const origin = { cwd: "/project", sessionId: "parent-a", branchId: "branch-a" };
    const ctx = { cwd: origin.cwd, sessionManager: { getSessionId: () => origin.sessionId, getBranch: () => [{ id: origin.branchId }] } };
    const ended = { status: "completed", endedAt: 100, callback: false };
    const own = seed("sa_goal_result", origin, ended);
    const callback = seed("sa_goal_callback", origin, { ...ended, callback: true });
    const defaultCallback = seed("sa_goal_default", origin, { ...ended, callback: undefined });
    const noResult = seed("sa_goal_unrecorded", origin, { ...ended, status: "running", pid: 0 });
    const parked = seed("sa_goal_parked", origin, { ...ended, park: { waitId: "wait", generation: 1, phase: "waiting" } });
    const independent = seed("sa_goal_independent", { ...origin, branchId: null }, ended);
    const p = provider();
    const expected = { id: JSON.stringify(["attempt", own.id, 100]), callback: false, launchBranchId: origin.branchId };
    const proof = () => new Map(p.current.getActivity(ctx).items.map(item => [item.id, item.terminalResult]));
    assert.equal(proof().get(own.id)?.id, expected.id);
    for (const meta of [callback, defaultCallback, noResult, parked, independent]) assert.equal(proof().get(meta.id), undefined);

    const rows = [own, callback, defaultCallback, noResult, parked, independent].map(meta => ({
        meta, assignment: { state: "completed", attemptId: meta.id, verified: true }, sourceRevision: "display-only",
    }));
    configureDirectObservation(() => ({ status: "ready", rows }));
    assert.deepEqual(proof().get(own.id), expected);
    for (const meta of [callback, defaultCallback, noResult, parked, independent]) assert.equal(proof().get(meta.id), undefined);
    rows[0].assignment.verified = false;
    assert.equal(proof().get(own.id), undefined);
    p.events.clear();
});

it("requires a verified assignment outcome event for bound workers", () => {
    const origin = { cwd: "/project", sessionId: "parent-a", branchId: "branch-a" };
    const recipient = { kind: "parent-session", workspace: origin.cwd, sessionId: origin.sessionId, branchId: origin.branchId, goalId: "goal-a" };
    const assignment = { version: 1, assignmentId: "assignment-a", recipient,
        owner: { kind: "worker-conversation", workspace: "/child/worktree", sessionId: "child-sa_goal_assignment" } };
    const meta = seed("sa_goal_assignment", origin, { status: "failed", endedAt: 100, exitCode: 1, callback: false, assignment });
    registerAssignmentAttempt(assignment, meta.id);
    const ctx = { cwd: origin.cwd, sessionManager: { getSessionId: () => origin.sessionId, getBranch: () => [{ id: origin.branchId }] } };
    const p = provider();
    const row = { meta, assignment: assignmentFor(meta) };
    configureDirectObservation(() => ({ status: "ready", rows: [row] }));
    const proof = () => p.current.getActivity(ctx).items[0].terminalResult;
    assert.equal(proof(), undefined);
    const outcome = commitAssignmentTerminal(meta);
    row.assignment = assignmentFor(meta);
    assert.deepEqual(proof(), { id: outcome.eventId, callback: false, goalId: "goal-a" });
    meta.callback = true;
    assert.equal(proof(), undefined);
    meta.callback = false;
    row.assignment.attemptId = "newer-attempt";
    assert.equal(proof(), undefined, "an earlier attempt cannot claim the final attempt's result");
    row.assignment.attemptId = meta.id;
    row.assignment.state = "waiting";
    assert.equal(proof(), undefined);
    p.events.clear();
});
