import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createSubagentLaunch } from "../src/runtime/subagent-launch.ts";
import { SharedCatalog } from "../src/runtime/catalog.ts";
import { processMatchesStart } from "../src/daemon-owner.ts";

const { findSavedConversation } = await import(String("../src/runtime/domain/subagents/continuation.domain.mjs"));
const { evidenceLogPath, processStartToken, readMeta, removeMetaArtifacts, runDir } = await import(String("../src/runtime/domain/subagents/registry.domain.mjs"));
const { prepareCatalogHostGrant } = await import(String("../src/runtime/domain/subagents/catalog-host-admission.domain.mjs"));
const { stopRun } = await import(String("../src/runtime/domain/subagents/stop.domain.mjs"));

test("managed runtime reconciles a lost Supervisor launch reply and reads outcomes after retirement", { timeout: 90000 }, async t => {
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
  const sessionFile = join(workspace, "subject.jsonl");
  const subject = { workspace, sessionId: "unattached-subject", branchId: "instruction-anchor", sessionFile };
  const timestamp = "2026-01-01T00:00:00Z";
  writeFileSync(sessionFile, [
    { type: "session", version: 3, id: subject.sessionId, cwd: workspace, timestamp },
    { type: "message", id: subject.branchId, parentId: null, timestamp, message: { role: "user", content: "Inspect the synthetic job.", timestamp: 0 } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const scope = { subject, requestId: "decision" };
  const input = { ...scope, prompt: "fixture: restart" };
  const original = fork(new URL("./support/supervision-launch-host.ts", import.meta.url), [], { execArgv: ["--import", "tsx"] });
  const originalExit = once(original, "exit");
  t.after(async () => { if (original.exitCode === null && original.signalCode === null) original.kill("SIGKILL"); await originalExit; });
  const committed = once(original, "message", { signal: t.signal });
  original.send(input);
  const [ack] = await Promise.race([committed, originalExit.then(() => { throw new Error("Original launch host exited without committing"); })]);
  assert.deepEqual(ack, { committed: true });

  async function until(predicate: () => boolean, message: string) {
    const deadline = Date.now() + 20000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, message);
      await delay(25, undefined, { signal: t.signal });
    }
  }
  await until(() => existsSync(join(workspace, "decision-ready")), "Original worker never collected evidence");
  original.kill("SIGKILL");
  await originalExit;
  writeFileSync(join(agent, "agents", "settings.json"), JSON.stringify({ version: 1,
    defaults: { "role.supervisor": { model: "openai/gpt-6.1-sol", effort: "medium" } } }));
  const instance = "after-restart";
  const catalog = new SharedCatalog(agent, instance);
  const host = await createSubagentLaunch(agent, instance, catalog);
  const live = new Map<string, Parameters<typeof host.stopSupervision>[0]>();
  t.after(async () => {
    try {
      for (const [id, request] of live) if (readMeta(id)?.status === "running") host.stopSupervision(request, id);
    } finally { await host.close(); }
  });
  const originalAttempt = host.reconcileSupervision(scope);
  assert.equal(originalAttempt.state, "attempt");
  const id: string = originalAttempt.runId;
  live.set(id, scope);
  assert.equal(originalAttempt.attemptId, id);
  assert.equal(originalAttempt.sessionId, id);
  assert.equal(originalAttempt.consumer, "investigative-supervisor");
  assert.deepEqual(originalAttempt.initiator, { kind: "runtime", root: agent });
  assert.deepEqual(originalAttempt.subject, { workspace, sessionId: subject.sessionId, branchId: subject.branchId });
  assert.equal(originalAttempt.catalog.id, "role.supervisor");
  assert.equal(originalAttempt.model, "openai/gpt-4.1");
  assert.equal(originalAttempt.effort, "off");
  assert.equal(originalAttempt.tools, "supervisor_read_session,supervisor_read_file");
  assert.equal(originalAttempt.bootstrapped, true);
  assert.equal(host.readSupervisionResult(scope, id).status, "running");
  writeFileSync(join(workspace, "release-decision"), "resume provider");
  writeFileSync(join(agent, "agents", "settings.json"), JSON.stringify({ version: 1,
    defaults: { "role.supervisor": { model: "openai/gpt-4.1", effort: "off" } } }));

  const launch = async (request: typeof scope, prompt: string, maxMinutes?: number) => {
    const receipt = await host.launchSupervision({ ...request, prompt, maxMinutes });
    assert.equal(receipt.details.launched, true);
    const id: string = receipt.details.runId;
    live.set(id, request);
    return id;
  };
  const terminal = async (id: string) => {
    await until(() => {
      const meta = readMeta(id);
      return Boolean(meta && meta.status !== "running" && meta.status !== "orphaned" && !processMatchesStart(meta.pid, meta.pidStartTime));
    }, `Managed writer ${id} did not settle`);
  };

  await terminal(id);
  const result = host.readSupervisionResult(scope, id);
  assert.equal(result.status, "completed", result.log.text.slice(-4000));
  assert.deepEqual(result.attempt, originalAttempt);
  const decision = result.decision;
  assert.deepEqual(decision, { disposition: "no-action", summary: "The synthetic job is healthy.", evidence: ["observation"] });
  const replay = await host.launchSupervision(input);
  assert.equal(replay.details.runId, id);
  await assert.rejects(host.launchSupervision({ ...scope, prompt: "different request" }), /different|digest|changed/i);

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
  assert.equal(cancelled.classification, "killed");
  assert.equal(cancelled.timingStop, undefined);
  assert.match(cancelled.log.text, /fixture: hold/);
  assert.equal(cancelled.answer, undefined);

  assert.match(result.log.text, /supervisor-path-refused/);
  assert.doesNotMatch(result.log.text, /Foreign synthetic evidence/);
  assert.throws(() => host.readSupervisionResult(held, id), /attempt unavailable for this subject/);

  const timeout = { subject, requestId: "timeout" };
  const timeoutId = await launch(timeout, "fixture: hold", 0.12);
  await until(() => existsSync(join(workspace, `entered-${readMeta(timeoutId)?.pid}`)), "Timeout worker never entered the provider");
  await terminal(timeoutId);
  const timeoutResult = host.readSupervisionResult(timeout, timeoutId);
  assert.equal(timeoutResult.status, "killed");
  assert.equal(timeoutResult.timingStop, "ceiling");
  assert.equal(timeoutResult.answer, undefined);
  assert.match(timeoutResult.log.text, /fixture: hold/);

  const budgetIds = [];
  for (const [limit, limits] of [["model-rounds", { modelRounds: 1 }], ["tool-calls", { toolCalls: 0 }]] as const) {
    const request = { subject, requestId: limit };
    const receipt = await host.launchSupervision({ ...request, prompt: "fixture: investigate", limits });
    const budgetId = receipt.details.runId;
    live.set(budgetId, request);
    budgetIds.push(budgetId);
    await terminal(budgetId);
    const outcome = host.readSupervisionResult(request, budgetId);
    assert.equal(outcome.status, "failed", outcome.log.text.slice(-4000));
    assert.equal(outcome.budgetStop, limit);
    assert.equal(outcome.decision, undefined);
    assert.equal(outcome.log.text.includes("The synthetic job is healthy."), limit === "model-rounds");
  }
  await assert.rejects(host.launchSupervision({ ...input, maxMinutes: 0 }), /exceed the admitted budget/);

  const meta = readMeta(id)!;
  assert.equal(meta.catalog?.id, "role.supervisor");
  assert.equal(meta.model, "openai/gpt-4.1");
  assert.equal(meta.effort, "off");
  assert.equal(meta.recipe?.tools, "supervisor_read_session,supervisor_read_file");
  for (const runId of [heldId, id, timeoutId]) {
    const run = readMeta(runId)!;
    assert.equal(run.spawnPid, runId === id ? original.pid : process.pid);
    if (runId !== id) assert.equal(run.spawnPidStartTime, processStartToken(process.pid));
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
    [["subagent_spawn", true], ["supervisor_read_file", false], ["supervisor_read_file", true], ["supervisor_review", true], ["update_goal", true]]);
  assert.ok(messages.some(message => message.role === "user" && JSON.stringify(message).includes("original run ID")), "bundled catalog instructions reached the worker");
  assert.doesNotMatch(JSON.stringify(session.getBranch()), /pi-better-goal|Foreign synthetic evidence/);

  const db = new DatabaseSync(join(agent, "operation-coordinator.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT request_key, attempts FROM subagent_launch_intents").all();
    assert.deepEqual(rows.flatMap(row => JSON.parse(String(row.attempts)).map((attempt: { id: string }) => attempt.id)).sort(), [id, heldId, timeoutId, ...budgetIds].sort());
    assert.ok(rows.flatMap(row => JSON.parse(String(row.attempts))).every(attempt => attempt.bootstrapped && attempt.state === "spawned"));
    for (const table of ["assignment_bindings", "assignment_attempts", "assignment_outcomes", "outbox_events", "waits"]) {
      assert.equal(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0, table);
    }
  } finally { db.close(); }

  // Ordinary foreground launch grants keep their distinct capacity owner. They
  // must still compete with supervision for the one available daemon slot.
  const foreground = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  const foregroundExit = once(foreground, "exit");
  t.after(async () => { foreground.stdin!.end(); await foregroundExit; });
  const parent = { workspace, sessionId: "ordinary-parent", branchId: "ordinary-branch" };
  const { authority: catalogAuthority } = prepareCatalogHostGrant(agent, instance, { cwd: workspace, isProjectTrusted: () => false,
    sessionManager: { getSessionId: () => parent.sessionId, getLeafId: () => parent.branchId } });
  const connection = {};
  catalog.admission.bind(catalogAuthority, connection);
  t.after(() => catalog.admission.close(connection));
  const admissionDir = join(agent, "subagent-launch-admission");
  mkdirSync(admissionDir, { mode: 0o700 });
  const ordinary = (key: string) => {
    const id = randomUUID(), secret = randomBytes(32).toString("hex");
    writeFileSync(join(admissionDir, `${id}.json`), JSON.stringify({ version: 1, id, instanceId: instance,
      secretHash: createHash("sha256").update(secret).digest("hex"), pid: foreground.pid, start: processStartToken(foreground.pid),
      owner: parent, catalogAuthority, key, tool: "subagent_spawn", projectTrusted: false, settings: [], permissions: {},
      params: { prompt: "fixture: ordinary hold", model: "openai/gpt-4.1", tools: "read", skills: [], callback: false, isolation: false },
    }), { mode: 0o600 });
    return host.handle({ type: "runtime_launch_subagent", authority: { id, secret } });
  };
  const first = await ordinary("ordinary-first");
  const ordinaryId: string = first.details.runId;
  t.after(() => { if (readMeta(ordinaryId)?.status === "running") stopRun(ordinaryId); });
  await until(() => existsSync(join(workspace, `entered-${readMeta(ordinaryId)?.pid}`)), "Ordinary worker never entered the provider");
  await assert.rejects(host.launchSupervision({ ...scope, requestId: "ordinary-holds-capacity", prompt: "fixture: hold" }), /Max concurrent subagents \(1\)/);
  assert.equal(stopRun(ordinaryId).action, "stopped");
  await terminal(ordinaryId);
  const mixed = { subject, requestId: "supervision-holds-capacity" };
  const mixedId = await launch(mixed, "fixture: hold");
  await assert.rejects(ordinary("ordinary-over-capacity"), /Max concurrent subagents \(1\)/);
  assert.equal(host.stopSupervision(mixed, mixedId).action, "stopped");
  await terminal(mixedId);

  const retired = [];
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
    const after = host.readSupervisionResult(request, runId);
    assert.deepEqual(after, before, `${request.requestId} result after retirement`);
    retired.push({ requestId: request.requestId, runId, status: after.status, classification: after.classification,
      timingStop: after.timingStop, decision: after.decision, logBytes: after.log.totalBytes });
  }
  assert.throws(() => host.readSupervisionResult(held, id), /attempt unavailable for this subject/);

  const evidence = process.env.PI_TEST_SUPERVISION_EVIDENCE;
  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    copyFileSync(saved.conversation.path, join(evidence, `${id}-session.jsonl`));
    for (const runId of [heldId, id, timeoutId, ...budgetIds, ordinaryId, mixedId]) copyFileSync(evidenceLogPath(runId), join(evidence, `${runId}-worker.jsonl`));
    writeFileSync(join(evidence, `${id}-result.json`), JSON.stringify({ originalAttempt, heldId, timeoutId, budgetIds, ordinaryId, mixedId, decision, retired }));
  }
  t.diagnostic(JSON.stringify({ id, heldId, timeoutId, decision, model: meta.model, effort: meta.effort }));
});
