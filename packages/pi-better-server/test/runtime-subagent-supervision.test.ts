import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createSubagentLaunch } from "../src/runtime/subagent-launch.ts";
import { processMatchesStart } from "../src/daemon-owner.ts";

const { findSavedConversation } = await import(String("../src/runtime/domain/subagents/continuation.domain.mjs"));
const { evidenceLogPath, processStartToken, readMeta, removeMetaArtifacts, runDir } = await import(String("../src/runtime/domain/subagents/registry.domain.mjs"));

test("managed runtime launches parentless Supervisor and recovers scoped evidence by run ID", { timeout: 35000 }, async t => {
  const agent = process.env.PI_CODING_AGENT_DIR!;
  const workspace = join(realpathSync(process.env.TMPDIR!), "subject");
  const fixture = new URL("./support/supervision-fixture.ts", import.meta.url).pathname;
  mkdirSync(workspace);
  mkdirSync(join(agent, "agents"), { recursive: true });
  writeFileSync(join(workspace, "observation.txt"), "The synthetic job is healthy.");
  writeFileSync(join(workspace, "..", "foreign.txt"), "Foreign synthetic evidence");
  writeFileSync(join(agent, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "offline-fixture" } }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ piBetterHarness: { subagents: {
    providerExtensions: { openai: fixture }, maxConcurrent: 1,
  } } }));
  writeFileSync(join(agent, "agents", "settings.json"), JSON.stringify({ version: 1,
    defaults: { "role.supervisor": { model: "openai/gpt-4.1", effort: "off" } } }));
  const host = await createSubagentLaunch(agent, "supervision-fixture", undefined);
  const live = new Map<string, Parameters<typeof host.stopSupervision>[0]>();
  t.after(async () => {
    try {
      for (const [id, scope] of live) if (readMeta(id)?.status === "running") host.stopSupervision(scope, id);
    } finally { await host.close(); }
  });
  const sessionFile = join(workspace, "subject.jsonl");
  const subject = { workspace, sessionId: "unattached-subject", branchId: "instruction-anchor", sessionFile };
  const timestamp = "2026-01-01T00:00:00Z";
  writeFileSync(sessionFile, [
    { type: "session", version: 3, id: subject.sessionId, cwd: workspace, timestamp },
    { type: "message", id: subject.branchId, parentId: null, timestamp, message: { role: "user", content: "Inspect the synthetic job.", timestamp: 0 } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const scope = { subject, requestId: "decision" };
  const launch = async (request: typeof scope, prompt: string, maxMinutes?: number) => {
    const receipt = await host.launchSupervision({ ...request, prompt, maxMinutes });
    assert.equal(receipt.details.launched, true);
    const id: string = receipt.details.runId;
    live.set(id, request);
    return id;
  };
  async function until(predicate: () => boolean, message: string) {
    const deadline = Date.now() + 12000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, message);
      await delay(25, undefined, { signal: t.signal });
    }
  }
  const terminal = async (id: string) => {
    await until(() => {
      const meta = readMeta(id);
      return Boolean(meta && meta.status !== "running" && meta.status !== "orphaned" && !processMatchesStart(meta.pid, meta.pidStartTime));
    }, `Managed writer ${id} did not settle`);
  };

  const held = { subject, requestId: "cancel" };
  const heldId = await launch(held, "fixture: hold");
  await until(() => existsSync(join(workspace, `entered-${readMeta(heldId)?.pid}`)), "Held worker never entered the provider");
  await assert.rejects(host.launchSupervision({ ...scope, requestId: "over-capacity", prompt: "fixture: investigate" }), /Max concurrent subagents \(1\)/);
  const wrongBranch = { ...held, subject: { ...subject, branchId: "other-branch" } };
  assert.throws(() => host.stopSupervision(wrongBranch, heldId), /attempt unavailable for this subject/);
  const stopped = host.stopSupervision(held, heldId);
  assert.equal(stopped.action, "stopped");
  await terminal(heldId);
  const cancelled = host.readSupervisionResult(held, heldId);
  assert.equal(cancelled.status, "killed");
  assert.equal(cancelled.timingStop, undefined);
  assert.equal(cancelled.answer, undefined);

  const id = await launch(scope, "fixture: investigate");
  const replay = await host.launchSupervision({ ...scope, prompt: "fixture: investigate" });
  assert.equal(replay.details.runId, id);
  await assert.rejects(host.launchSupervision({ ...scope, prompt: "different request" }), /different|digest|changed/i);
  await terminal(id);
  const result = host.readSupervisionResult(scope, id);
  assert.equal(result.status, "completed", result.log.text.slice(-4000));
  const decision = JSON.parse(result.answer);
  assert.deepEqual(decision, { disposition: "no-action", summary: "The synthetic job is healthy.", evidence: ["observation"] });
  assert.match(result.log.text, /supervisor-path-refused/);
  assert.doesNotMatch(result.log.text, /Foreign synthetic evidence/);
  assert.throws(() => host.readSupervisionResult(held, id), /attempt unavailable for this subject/);

  const timeout = { subject, requestId: "timeout" };
  const timeoutId = await launch(timeout, "fixture: hold", 0.06);
  await terminal(timeoutId);
  const timeoutResult = host.readSupervisionResult(timeout, timeoutId);
  assert.equal(timeoutResult.status, "killed");
  assert.equal(timeoutResult.timingStop, "ceiling");
  assert.equal(timeoutResult.answer, undefined);

  const meta = readMeta(id)!;
  assert.equal(meta.catalog?.id, "role.supervisor");
  assert.equal(meta.model, "openai/gpt-4.1");
  assert.equal(meta.effort, "off");
  assert.equal(meta.recipe?.tools, "supervisor_read_session,supervisor_read_file");
  for (const runId of [heldId, id, timeoutId]) {
    const run = readMeta(runId)!;
    assert.equal(run.spawnPid, process.pid);
    assert.equal(run.spawnPidStartTime, processStartToken(process.pid));
    assert.equal(run.assignment, undefined);
    assert.equal(run.operations, undefined);
    assert.equal(run.callbackOrigin, undefined);
    assert.equal(run.callback, false);
    assert.equal(run.completionCallbackPendingAt, undefined);
  }
  const saved = findSavedConversation({ sessionId: id, sessionDir: meta.recipe!.sessionDir, expectedCwd: workspace });
  assert.equal(saved.kind, "ok");
  const session = SessionManager.open(saved.conversation.path);
  assert.equal(session.getSessionId(), id);
  const messages = session.getBranch().flatMap(entry => entry.type === "message" ? [entry.message] : []);
  assert.deepEqual(messages.filter(message => message.role === "toolResult").map(message => [message.toolName, message.isError]).sort(),
    [["supervisor_read_file", false], ["supervisor_read_file", true]]);
  assert.ok(messages.some(message => message.role === "user" && JSON.stringify(message).includes("original run ID")), "bundled catalog instructions reached the worker");
  assert.doesNotMatch(JSON.stringify(session.getBranch()), /pi-better-goal|Foreign synthetic evidence/);

  const db = new DatabaseSync(join(agent, "operation-coordinator.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT request_key, attempts FROM subagent_launch_intents").all();
    assert.deepEqual(rows.flatMap(row => JSON.parse(String(row.attempts)).map((attempt: { id: string }) => attempt.id)).sort(), [id, heldId, timeoutId].sort());
    assert.ok(rows.flatMap(row => JSON.parse(String(row.attempts))).every(attempt => attempt.bootstrapped && attempt.state === "spawned"));
    for (const table of ["assignment_bindings", "assignment_attempts", "assignment_outcomes", "outbox_events", "waits"]) {
      assert.equal(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0, table);
    }
  } finally { db.close(); }

  for (const [request, runId, before] of [
    [timeout, timeoutId, timeoutResult],
    [held, heldId, cancelled],
    [scope, id, result],
  ] as const) {
    assert.equal(before.log.error, undefined, request.requestId);
    assert.ok(before.log.text.length > 0, `${request.requestId} has worker log evidence`);
    const errors: string[] = [];
    assert.equal(removeMetaArtifacts(readMeta(runId), { errors }), true, `${request.requestId}: ${errors.join("; ")}`);
    assert.equal(existsSync(runDir(runId)), false, `${request.requestId} volatile run directory retired`);
    assert.deepEqual(host.readSupervisionResult(request, runId), before, `${request.requestId} result after retirement`);
  }
  assert.throws(() => host.readSupervisionResult(held, id), /attempt unavailable for this subject/);

  const evidence = process.env.PI_TEST_SUPERVISION_EVIDENCE;
  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    copyFileSync(saved.conversation.path, join(evidence, `${id}-session.jsonl`));
    for (const runId of [heldId, id, timeoutId]) copyFileSync(evidenceLogPath(runId), join(evidence, `${runId}-worker.jsonl`));
    writeFileSync(join(evidence, `${id}-result.json`), JSON.stringify({ id, heldId, timeoutId, decision, model: meta.model, effort: meta.effort }));
  }
  t.diagnostic(JSON.stringify({ id, heldId, timeoutId, decision, model: meta.model, effort: meta.effort }));
});
