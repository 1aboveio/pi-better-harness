import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { supervisorDecision, answerSupervisorDecision, pendingSupervisorDecisions, decisionDurationMs } from "../src/runtime/supervisor-decisions.ts";
import { SharedReadDiagnosis } from "../src/runtime/shared-read-diagnosis.ts";

test("three affected owners get one shared read-plane diagnosis; a verified recovery separates recurrences", () => {
  const diagnosis = new SharedReadDiagnosis();
  const first = diagnosis.inspect("degraded", 3, "a")!;
  assert.deepEqual(diagnosis.inspect("degraded", 3, "b"), first);
  assert.deepEqual(diagnosis.inspect("degraded", 3, "c"), first);
  assert.equal(diagnosis.verified("stranger", first.id), false);
  assert.equal(diagnosis.verified("a", first.id), true);
  assert.match(diagnosis.inspect("degraded", 3, "b")!.recommendation, /affected read has recovered/);
  assert.equal(diagnosis.inspect("ready", 3, "a"), undefined);
  assert.notEqual(diagnosis.inspect("degraded", 3, "a")?.id, first.id);
  assert.notEqual(diagnosis.inspect("rebuilding", 4, "a")?.id, first.id);
});

test("one answer survives reopen and is valid only for the exact proposal and trusted workspace", t => {
  const root = mkdtempSync(join(tmpdir(), "pi-decisions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = (revision: string, sessionIds?: string[]) => writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: {
    supervisorMode: { enabled: true, revision, scenarios: ["shared-decisions"], ...(sessionIds && { scope: "selected", sessionIds }) },
  } }));
  settings("one");
  const scope = { reference: "deployment-123", operation: "stop observer", host: "r5", resource: "observer-12", effect: "interrupt local watcher" };
  const owner = { sessionId: "a", cwd: root, projectTrusted: true };
  const ask = (sessionId: string, action: string, extra: object = {}, now = 0) =>
    supervisorDecision(root, { ...owner, sessionId }, { scope, action, ...extra }, now);
  const leader = ask("a", "decision-request");
  assert.equal(leader.status, "pending");
  const token = leader.token;
  assert.ok(token);
  assert.equal(ask("b", "decision-request").token, token);
  assert.throws(() => ask("a", "decision-answer", { token, answer: "approved" }), /Unsupported decision action/);
  const [pending] = pendingSupervisorDecisions(root, true, 0).authorizations;
  assert.deepEqual(pending?.owners, ["a", "b"]);
  assert.deepEqual(pending?.scope, scope);
  assert.equal(pending?.workspace, root);
  assert.equal(pending?.expires, 120_000);
  const answer = (requestId: string, decision: string, now = 0) => answerSupervisorDecision(root, { requestId, answer: decision }, now);
  assert.equal(answer(token, "approved").status, "approved");
  assert.throws(() => answer(token, "denied"), /already answered or expired/);
  assert.equal(ask("b", "decision-query", { token }).status, "approved");
  for (const field of ["reference", "host", "resource", "effect", "operation"]) {
    assert.equal(ask("a", "decision-query", { scope: { ...scope, [field]: "different" } }).status, "missing");
  }
  assert.equal(supervisorDecision(root, { ...owner, cwd: root + "/different" }, { action: "decision-query", scope }, 0).status, "missing");
  assert.throws(() => supervisorDecision(root, { ...owner, projectTrusted: false }, { action: "decision-query", scope }));
  assert.equal(ask("b", "decision-query", {}, decisionDurationMs + 1).status, "missing");
  const expired = ask("a", "decision-request", {}, decisionDurationMs).token!;
  assert.throws(() => answer(expired, "approved", decisionDurationMs + 120_000), /expired/);
  const replacement = ask("a", "decision-request", {}, decisionDurationMs + 120_000).token!;
  assert.notEqual(expired, replacement);
  assert.equal(ask("a", "decision-query", { token: expired }, decisionDurationMs + 120_000).status, "stale");
  settings("two");
  assert.throws(() => answer(replacement, "approved", decisionDurationMs + 120_000), /expired/);
  assert.equal(pendingSupervisorDecisions(root, false, decisionDurationMs + 120_000).count, 0);
  const afterSettingsChange = ask("a", "decision-request", {}, decisionDurationMs + 120_000).token!;
  assert.equal(answer(afterSettingsChange, "denied", decisionDurationMs + 120_000).status, "denied");

  settings("three", ["a"]);
  const selectedToken = ask("a", "decision-request").token!;
  assert.equal(ask("b", "decision-request").status, "disabled");
  assert.deepEqual(pendingSupervisorDecisions(root, true, 0).authorizations.map(row => row.owners), [["a"]]);
  assert.equal(answer(selectedToken, "approved").status, "approved");
  assert.equal(ask("b", "decision-query", { token: selectedToken }).status, "disabled");
  const expiringToken = ask("a", "decision-request", {}, decisionDurationMs + 1).token!;
  settings("four", ["b"]);
  assert.equal(pendingSupervisorDecisions(root, false, decisionDurationMs + 1).count, 0);
  assert.throws(() => answer(expiringToken, "approved", decisionDurationMs + 1), /expired/);
});
