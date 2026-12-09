import { strict as assert } from "node:assert";
import { test } from "node:test";
import { SupervisorAdmission } from "../src/runtime/supervisor-admission.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { matchesSupervisorScope, supervisorSubject } from "../src/runtime/supervisor-scope.ts";

test("only the admitting session may finish a live diagnostic and disabled scenarios revoke delivery", () => {
  let revision: string | undefined = "first";
  let clock = 0;
  const service = new SupervisorAdmission(() => revision === undefined ? undefined : { revision, scenarios: ["scope-review"] }, () => clock);
  const ask = (owner: string, action: string, token?: string) =>
    service.request({ cwd: "/workspace", sessionId: owner }, { scenario: "scope-review", action, token });
  const first = ask("owner", "begin");
  assert.ok(first.token);
  assert.equal(ask("other", "finish", first.token).status, "stale");
  assert.equal(ask("other", "begin").status, "busy");
  revision = undefined;
  assert.equal(ask("owner", "finish", first.token).status, "disabled");
  revision = "second";
  assert.equal(ask("owner", "finish", first.token).status, "stale");
  const old = ask("owner", "begin");
  revision = "after-off-and-on";
  assert.equal(ask("owner", "finish", old.token).status, "stale");
  const second = ask("other", "begin");
  clock += 45_001;
  assert.equal(ask("other", "finish", second.token).status, "stale");
  const third = ask("owner", "begin");
  assert.equal(ask("owner", "finish", third.token).status, "admitted");
  assert.equal(ask("owner", "finish", third.token).status, "stale");
});

test("a diagnostic lease and an approval both bind to the current task authority", () => {
  const owner = { agentDir: "/pi", workspace: "/workspace", sessionId: "owner" };
  const append = (id: string, parentId: string | null, value: object) => ({ id, parentId, timestamp: "2026-01-01T00:00:00Z", ...value }) as SessionEntry;
  const instruction = append("user", null, { type: "message", message: { role: "user", content: "Fix the failing test." } });
  const branch = [instruction];
  const original = supervisorSubject(owner, branch)!;
  const plan = append("plan", instruction.id, { type: "custom", customType: "pi-better-harness:todo", data: { kind: "set" } });
  branch.push(plan);
  assert.equal(supervisorSubject(owner, branch)?.revision, original.revision);
  const approval = { branchId: plan.id, outcomeId: original.revision };
  assert.equal(matchesSupervisorScope(owner, branch, approval), true);
  assert.equal(matchesSupervisorScope({ ...owner, workspace: "/another-workspace" }, branch, approval), false);
  assert.equal(matchesSupervisorScope({ ...owner, sessionId: "fork" }, branch, approval), false);
  const firstAttempt = { assignmentId: "delegated-task", attemptId: "first" };
  const nextAttempt = { ...firstAttempt, attemptId: "retry" };
  const assigned = supervisorSubject(owner, branch, firstAttempt)!;
  assert.equal(supervisorSubject(owner, branch, nextAttempt)?.id, assigned.id);
  assert.equal(matchesSupervisorScope(owner, branch, { ...approval, outcomeId: assigned.revision }, nextAttempt), false);

  const service = new SupervisorAdmission(() => ({ revision: "enabled", scenarios: ["scope-review"] }));
  const ask = (action: string, scopeRevision: string, token?: string) => service.request(
    { cwd: owner.workspace, sessionId: owner.sessionId }, { action, scopeRevision, token, scenario: "scope-review" },
  );
  const lease = ask("begin", original.revision);
  assert.equal(lease.status, "admitted");
  const accepted = append("acceptance", plan.id, { type: "custom", customType: "pi-better-harness:outcome",
    data: { version: 1, outcome: { status: "active", objective: "Fix the failing test", boundaries: ["Leave production untouched"] } } });
  branch.push(accepted);
  const clarified = supervisorSubject(owner, branch)!;
  assert.equal(clarified.id, original.id);
  assert.notEqual(clarified.revision, original.revision);
  assert.equal(matchesSupervisorScope(owner, branch, approval), false);
  assert.equal(ask("finish", clarified.revision, lease.token).status, "stale");
  assert.equal(ask("release", original.revision, lease.token).status, "released");
  assert.equal(matchesSupervisorScope(owner, branch, { branchId: plan.id, outcomeId: accepted.id }), true);

  branch.push(append("new-task", accepted.id, { type: "custom", customType: "pi-better-harness:outcome",
    data: { version: 1, newTask: true, outcome: { status: "active", objective: "Verify the deployment" } } }));
  assert.notEqual(supervisorSubject(owner, branch)?.id, original.id);
  assert.equal(matchesSupervisorScope(owner, branch, { branchId: plan.id, outcomeId: accepted.id }), false);
});
