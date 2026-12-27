import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { openStore } from "../../operation-coordinator/index.ts";
import type { SupervisorEvent } from "../../operation-coordinator/src/supervisor-events.ts";
// @ts-expect-error The daemon uses this generated runtime module.
import { findSavedConversation } from "../src/runtime/domain/subagents/continuation.domain.mjs";
import { supervisorSubject } from "../src/runtime/supervisor-scope.ts";
import { readSupervisorSettings, SupervisorAdmission } from "../src/runtime/supervisor-admission.ts";
import { supervisorEventRuntime } from "../src/runtime/supervisor-events.ts";
import { supervisorInvestigationRuntime, type InvestigationSources } from "../src/runtime/supervisor-investigation.ts";
import type { SupervisorRecipientRuntime } from "../src/runtime/supervisor-recipient.ts";
import { supervisorWorkRuntime } from "../src/runtime/supervisor-work.ts";
import { makeEnv, waitFor } from "./helpers.ts";

test("Outcome recovery uses selected scenario, scoped work, approval and observation-only follow-up", async t => {
  const { agentDir, cwd: workspace } = makeEnv();
  const session = SessionManager.create(workspace, workspace);
  session.appendMessage({ role: "user", content: "Verify original run R-82 at C-5", timestamp: Date.now() });
  const outcome = session.appendCustomEntry("pi-better-harness:outcome", { version: 1, outcome: {
    objective: "Reconcile R-82 at C-5", status: "active", doneWhen: ["Original run reconciles"],
  } });
  session.appendMessage({ role: "assistant", content: [{ type: "text", text: "Local fixes passed. Done." }],
    api: "openai-completions", provider: "openai", model: "fixture", stopReason: "stop", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const scope = { workspace, sessionId: session.getSessionId() };
  const subject = supervisorSubject({ ...scope, agentDir }, session.getBranch())!;
  const branch = session.getLeafId()!;
  const sessionFile = session.getSessionFile()!;
  const set = (enabled: boolean) => writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piBetterHarness: { supervisorMode: {
    enabled, scenarios: ["outcome-recovery"], scope: "selected", sessionIds: [scope.sessionId], revision: "recovery",
  } } }));
  set(true);
  const store = openStore({ path: join(agentDir, "operation-coordinator.sqlite") });
  const events = store.supervisorEvents(), queue = store.supervisorWork(), reviews = store.supervisorReviews();
  const recipients = {
    eventScope: () => scope, scopeWriter: () => "writer", verifyEvent: async (owner: typeof scope, id: string, anchor: string, scenario: string) =>
      owner.sessionId === scope.sessionId && id === "outcome-fixture" && anchor === branch && scenario === "outcome-recovery",
    verifyScope: async () => true, eventBinding: () => ({ scope, writerId: "writer", sessionFile }),
    withScopeWriter: (_scope: typeof scope, write: () => unknown) => write(),
  } as unknown as SupervisorRecipientRuntime;
  const prompts: string[] = [];
  const launchAttempts = new Set<string>();
  const logs: string[] = [];
  const sources: InvestigationSources = {
    allowed: id => id === scope.sessionId, branch: async () => session.getBranch(), log: line => logs.push(line),
    launch: async () => ({
      async launchSupervision({ requestId, prompt, subject }) { subject.assertCurrent(); prompts.push(prompt); launchAttempts.add(requestId); },
      reconcileSupervision: ({ requestId }) => launchAttempts.has(requestId) ?
        { state: "attempt", runId: requestId, attemptId: "fixture", sessionFile } : { state: "absent" },
      readSupervisionStatus: () => "completed", stopSupervision() {},
      readSupervisionResult: () => ({ status: "completed", evidence: [{ id: "read", source: "session", target: scope.sessionId }], decision: {
        disposition: "propose-steering", summary: "Local fixes passed. R-82 at C-5 is unverified.", evidence: ["read"],
        steering: { intervention: "outcome-recovery", text: "Use the authorized status check for original R-82 at C-5.",
          expectedResult: "Original run reconciles", verification: "Record original R-82 at C-5 reconciliation." },
        ...(prompts.length === 1 && { followUp: { earliestAt: Date.now(), reason: "Observe the status record", question: "Has R-82 reconciled?", evidence: ["read"] } }),
      } }),
    }),
  };
  const admission = new SupervisorAdmission(() => readSupervisorSettings(agentDir));
  const work = supervisorWorkRuntime(agentDir, queue, events, recipients, admission, { ...sources, available: () => true });
  t.after(async () => { await work.stop(); store.close(); });
  const investigator = supervisorInvestigationRuntime(agentDir, events, recipients, admission, sources, work);
  const api = supervisorEventRuntime(agentDir, events, recipients, id => reviews.getById(id), sources.allowed, async () => null);
  const observation = { id: "outcome-fixture", trigger: "outcome-recovery", at: Date.now(), branch, subjectId: subject.id,
    outcome: subject.revision, outcomeRevision: subject.revision, evidenceRevision: "results", settingsRevision: "recovery",
    evidence: `Outcome ${outcome}: Reconcile R-82 at C-5`, timing: "Owner settled", gate: { source: "Rule", result: "review", reason: "Verify original acceptance" } };
  const socket = {};
  await api.owner(socket, { action: "event-record", observation });
  const request = { action: "event-investigate", eventId: observation.id, requestId: "f1bafba7-7f50-4f19-aedd-4c88863b1e40" };
  assert.equal((await investigator.handle(socket, request)).status, "accepted", logs.join("\n"));
  const row = await api.console({ op: "event-detail", ...scope, eventId: observation.id }) as SupervisorEvent;
  assert.match(row.evidence, new RegExp(`Outcome ${outcome}`));
  assert.equal(row.diagnosis, "Local fixes passed. R-82 at C-5 is unverified.");
  assert.ok(row.reviewId);
  const draft = reviews.getById(row.reviewId)!;
  assert.equal(draft.scenario, "outcome-recovery");
  assert.equal(draft.delivery, null);
  assert.equal((await api.current(draft))?.evidenceRevision, observation.evidenceRevision);
  await waitFor("outcome recovery follow-up", () => events.get(scope, observation.id)?.nextCheck?.status === "ran");
  assert.equal((await investigator.handle(socket, request)).status, "accepted");
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /supervisor_read_session/);
  assert.match(prompts[1]!, /Has R-82 reconciled/);
  assert.equal(reviews.list().length, 1);
  assert.equal(logs.length, 0, logs.join("\n"));
  const peer = { ...scope, sessionId: "unselected" };
  assert.deepEqual(events.history({ ...peer, subjectId: subject.id }).events, []);
  set(false);
  assert.equal((await investigator.handle(socket, request)).status, "disabled");
  assert.equal((await api.current(draft))?.evidenceRevision, "event-superseded");
});

test("Daemon resumes immediate and due Supervisor work across claim and decision crashes", { timeout: 85_000 }, async t => {
  const env = makeEnv();
  const { agentDir, cwd: workspace } = env;
  const investigationStore = join(env.root, "investigation-conversations");
  const scope = { workspace, sessionId: "91d9e04a-b0e1-4e08-b8a3-4f768c65cac9" };
  const subjectOwner = { ...scope, agentDir };
  const timestamp = new Date().toISOString();
  const branch: SessionEntry[] = [{ type: "message", id: "123abcde", parentId: null, timestamp,
    message: { role: "user", timestamp: Date.now(), content: "Investigate the current build. case=durable" } }];
  const subject = supervisorSubject(subjectOwner, branch)!;
  const file = join(workspace, "owner.jsonl");
  writeFileSync(file, [{ type: "session", version: 3, id: scope.sessionId, cwd: workspace, timestamp }, ...branch].map(entry => JSON.stringify(entry)).join("\n") + "\n", { mode: 0o600 });
  mkdirSync(join(agentDir, "catalog-host-admission"), { mode: 0o700 });
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  writeFileSync(join(agentDir, "agents", "settings.json"), JSON.stringify({ version: 1, defaults: { "role.supervisor": { model: "openai/gpt-4.1", effort: "off" } } }));
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline" } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piBetterHarness: {
    supervisorMode: { enabled: true, scope: "selected", sessionIds: [scope.sessionId], revision: "selected", scenarios: ["stall-diagnosis", "scope-review"] },
    subagents: { providerExtensions: { openai: new URL("./support/investigation-model.ts", import.meta.url).pathname } },
  } }));
  writeFileSync(join(workspace, "build-map.txt"), "The fixture points at the archive instead of the current build.");
  const store = openStore({ path: join(agentDir, "operation-coordinator.sqlite") });
  t.after(() => store.close());
  const events = store.supervisorEvents(), queue = store.supervisorWork();
  type Host = { exited: Promise<unknown[]>; ready: Promise<boolean>; stop(): Promise<void> };
  const processes: Host[] = [];
  function start(crash?: "claim" | "decision") {
    const childEnv = { ...process.env, ...env.vars };
    for (const key of ["PI_SERVER_ACTIVATION_ID", "PI_SERVER_RUNTIME_MANIFEST", "PI_SERVER_GUARDIAN_REBIND", "PI_SERVER_GUARDED_CHILD"]) delete childEnv[key];
    const child = fork(new URL("./support/work-daemon.ts", import.meta.url), [], { execArgv: ["--import", "tsx"],
      env: { ...childEnv, PI_BETTER_HARNESS_ENABLE_SUPERVISOR: "1", PI_SUBAGENT_DURABLE_DIR: investigationStore, PI_TEST_SUPERVISOR_WORK_CRASH: crash,
        PI_TEST_SUPERVISOR_WORK_CRASH_MARKER: crash && join(env.root, `crash-${crash}`),
        PI_TEST_SUPERVISOR_WORK_LOG: "1" }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(child, "exit");
    const ready = Promise.race([once(child, "message").then(() => true), exited.then(() => false)]);
    const handle: Host = { exited, ready, async stop() {
      if (child.exitCode === null && child.signalCode === null) child.send("stop");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try { await exited; } finally { clearTimeout(timeout); }
    } };
    processes.push(handle);
    return handle;
  }
  t.after(() => Promise.all(processes.map(process => process.stop())));

  const first = start("claim");
  assert.equal(await first.ready, true);
  const immediate = events.record(scope, { id: "stall", trigger: "repeated-read", at: Date.now(), branch: branch[0]!.id, subjectId: subject.id,
    outcome: subject.revision, outcomeRevision: subject.revision, evidenceRevision: "repeated-reads", settingsRevision: "selected",
    evidence: "Repeatedly read the archive", timing: "Idle", gate: { source: "Rule", result: "review", reason: "Repeatedly read the archive" } })!;
  // Enqueue from another process without waking the daemon over RPC.
  queue.enqueue(immediate, file, subject.id);
  assert.deepEqual(await first.exited, [null, "SIGKILL"]);
  assert.equal(queue.view(immediate.id)?.status, "running");
  assert.deepEqual(queue.attempts(immediate.id), []);

  const due = Date.now() + 18_000;
  writeFileSync(join(workspace, "check-due"), String(due));
  const resumed = start();
  assert.equal(await resumed.ready, true);
  await waitFor("persisted immediate decision", () => !["queued", "running"].includes(queue.view(immediate.id)!.status), 22_000);
  const parent = events.get(scope, immediate.id)!;
  assert.equal(parent.work?.status, "ran", JSON.stringify(parent));
  assert.equal(parent.investigation?.decision?.disposition, "propose-steering");
  assert.deepEqual(parent.targetLog, { ...scope, branchId: branch[0]!.id, entryId: branch[0]!.id });
  assert.deepEqual(parent.investigation?.targetLog, parent.targetLog);
  const investigationLog = parent.investigation!.investigationLog!;
  assert.equal(investigationLog.workspace, workspace);
  assert.notEqual(investigationLog.sessionId, scope.sessionId);
  const conversation = findSavedConversation({ ...investigationLog, expectedCwd: workspace,
    sessionDir: join(investigationStore, "sessions") });
  assert.equal(conversation.kind, "ok", JSON.stringify(conversation));
  const parentReviewId = await waitFor("publication of the immediate review", () => events.get(scope, immediate.id)?.reviewId);
  const next = parent.nextCheck!;
  assert.equal(next.due, due);
  assert.equal(next.status, "queued");
  await resumed.stop();
  assert.ok(Date.now() < due, "all hosts stop before the check is due");
  await delay(Math.max(0, due - Date.now()));

  const contenders = [start("decision"), start("decision")];
  const started = await Promise.all(contenders.map(host => host.ready));
  assert.equal(started.filter(Boolean).length, 1, "only one contender owns the registered Daemon");
  assert.deepEqual(await contenders[started.indexOf(true)]!.exited, [null, "SIGKILL"]);
  const interrupted = JSON.parse(readFileSync(join(env.root, "crash-decision"), "utf8"));
  assert.equal(queue.view(next.id)?.status, "running");
  const replacement = start();
  assert.equal(await replacement.ready, true);
  await waitFor("replacement records the original managed result", () => !["queued", "running"].includes(queue.view(next.id)!.status), 22_000);
  const checked = events.get(scope, next.id)!;
  assert.equal(checked.work?.status, "ran", JSON.stringify(checked));
  assert.deepEqual(checked.investigation, interrupted);
  assert.equal(checked.investigation?.status, "accepted");
  const childReviewId = await waitFor("publication of the follow-up review", () => events.get(scope, next.id)?.reviewId);
  assert.deepEqual(new Set(store.supervisorReviews().list().map(review => review.id)), new Set([parentReviewId, childReviewId]));
  assert.notEqual(parentReviewId, childReviewId);
  assert.equal(queue.attempts(next.id).length, 1);
  assert.equal(readFileSync(join(workspace, "model-runs"), "utf8"), "immediate\nfollow-up\n");
  assert.equal(events.history({ ...scope, subjectId: subject.id }).events.filter(row => row.work?.parent === next.id).length, 1);
  assert.equal(existsSync(join(env.root, "crash-claim")), true);
  t.diagnostic(JSON.stringify({ immediate: immediate.id, followUp: next.id, due, originalRun: interrupted.runId,
    acceptedRun: checked.investigation?.runId, parentReviewId, childReviewId }));
});
