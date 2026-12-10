import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { openStore } from "../../operation-coordinator/index.ts";
// @ts-expect-error The daemon uses this generated runtime module.
import { findSavedConversation } from "../src/runtime/domain/subagents/continuation.domain.mjs";
import { supervisorSubject } from "../src/runtime/supervisor-scope.ts";
import { makeEnv, waitFor } from "./helpers.ts";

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
      env: { ...childEnv, PI_SUBAGENT_DURABLE_DIR: investigationStore, PI_TEST_SUPERVISOR_WORK_CRASH: crash,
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
