/**
 * #625 — a real `/reload` must not destroy in-flight subagent work.
 *
 * A real Pi AgentSession loads the subagents extension from its package entry
 * file, the way `pi -e` does, and `session.reload()` is the same call Pi's
 * `/reload` command makes: session_shutdown, a fresh extension load (jiti with
 * no module cache, so no in-memory state survives), then session_start. Before
 * this fix the shutdown handler SIGTERM'd every current-session child, so a
 * reload silently killed delegated work and recorded `killed`.
 *
 * The two journeys here prove the replacement contract end to end:
 * 1. a child that is alive across the reload keeps running and keeps its
 *    durable record, then finishes and delivers exactly one completion to the
 *    reloaded session (the old instance's late exit observer is not a second
 *    authority);
 * 2. a run whose exit observer is gone is finalized from the child's own
 *    coherent log. A new Pi process delivers the result after owner replacement.
 *
 * The fixed managed runtime uses an explicitly configured offline provider for
 * actual SDK workers. Native foreground reload never becomes their supervisor.
 *
 * // @covers subagent.run-finalization
 * // @covers subagent.completion-callback
 * // @level integration
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { promisify } from "node:util";
import { inspectDaemonOwner } from "../packages/pi-better-server/src/daemon-owner.ts";
import { prepareOwnedRuntime, removeOwnedFixture, stopOwnedRuntime } from "./test-support/remove-owned-fixture.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
/** @typedef {import("../packages/pi-better-server/src/daemon-owner.ts").DaemonOwnerIdentity} DaemonOwnerIdentity */
/** @typedef {{ fixtures: string, project: string, id: string, sessionFile: string, owner: DaemonOwnerIdentity }} RecoveryRecipient */
/** @type {RecoveryRecipient | undefined} */
const recoveredRecipient = process.env.PI_625_RECOVERY_RECIPIENT === undefined
  ? undefined : JSON.parse(process.env.PI_625_RECOVERY_RECIPIENT);
// Stay outside the preload's exit-swept directory so failed cleanup can retain fixtures.
const fixtures = recoveredRecipient?.fixtures ?? realpathSync(mkdtempSync("/tmp/p625-"));
const dir = (name) => { const path = join(fixtures, name); mkdirSync(path, { recursive: true }); return path; };
const tmp = dir("tmp");
const agentDir = dir("agent");
const serverDir = join(agentDir, "server");
let runtimeOwner = recoveredRecipient?.owner;
const release = join(fixtures, "child-release");
const runtimeTemplate = process.env.PI_TEST_RUNTIME_TEMPLATE;

// The daemon, its workers, and the replacement recipient share only these fixture paths.
process.env.TMPDIR = tmp;
process.env.TMP = tmp;
process.env.TEMP = tmp;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_SUBAGENT_DURABLE_DIR = join(agentDir, "subagents");
delete process.env.PI_SERVER_DIR;
if (runtimeTemplate !== undefined) process.env.PI_OFFLINE = "1";

// The fixed worker loads only the provider captured by normal launch settings.
process.env.PI_744_REPORT_RELEASE = release;
if (!recoveredRecipient) {
  /** @type {import("../packages/pi-better-subagents/config.ts").SubagentConfig} */
  const subagents = {
    executionMode: "managed",
    providerExtensions: { "reload-subagent": join(repoRoot, "scripts/fixtures/assignment-report-model.ts") },
  };
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piBetterHarness: { subagents } }));
}

after(async () => {
  if (recoveredRecipient) return;
  await stopOwnedRuntime(serverDir, runtimeOwner);
  removeOwnedFixture(fixtures);
});

const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import("@earendil-works/pi-coding-agent");
const { createAssistantMessageEventStream, InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
// The test's own view of the persisted state: separate module instances from the
// ones the session loads, sharing only the disk.
const registry = await import("../packages/pi-better-subagents/registry.ts");
const { readOutcome, outcomeTranscriptReceipt } = await import("../packages/pi-better-subagents/assignment-outcomes.ts");
const { openStore } = await import("../packages/pi-better-subagents/shared-operation-coordinator/index.ts");
const { coordinatorPath } = await import("../packages/pi-better-subagents/assignment-outcomes.ts");

const EXTENSIONS = [process.env.PI_744_EXTENSION ?? join(repoRoot, "packages/pi-better-subagents/index.ts")];
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitFor(what, fn, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

function childAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** A real Pi session over the subagents extension; `reload()` is what `/reload` runs. */
async function openSession(project, manager = SessionManager.inMemory(project)) {
  let releaseParent;
  let heldParent = false;
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: { enabled: false },
  });
  const requests = [];
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const provider = {
    baseUrl: "https://example.invalid", apiKey: "offline-fixture", api: "openai-completions",
    models: [{ id: "offline", name: "Offline fixture", input: ["text"], reasoning: false,
      contextWindow: 128_000, maxTokens: 1024, cost }],
    streamSimple(model, context) {
      requests.push(JSON.stringify(context.messages));
      const stream = createAssistantMessageEventStream();
      const response = { role: "assistant", content: [{ type: "text", text: "Completion received." }],
        api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...cost, total: 0 } } };
      const finish = () => { stream.push({ type: "done", reason: "stop", message: response }); stream.end(response); };
      if (!heldParent && JSON.stringify(context.messages).includes("hold-parent")) { heldParent = true; releaseParent = finish; }
      else finish();
      return stream;
    },
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd: project, agentDir, settingsManager, additionalExtensionPaths: EXTENSIONS,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [{ name: "reload-subagent-provider", factory(pi) {
      pi.registerProvider("reload-subagent", provider);
    } }],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    modelsPath: join(agentDir, "models.json"),
    modelsStorePath: join(agentDir, "models-store.json"),
  });
  modelRuntime.registerProvider("reload-subagent", provider);
  const { session } = await createAgentSession({
    cwd: project, agentDir, resourceLoader, modelRuntime, settingsManager,
    model: modelRuntime.getModel("reload-subagent", "offline"),
    sessionManager: manager, noTools: "builtin",
  });
  const sent = [];
  const errors = [];
  const sendCustomMessage = session.sendCustomMessage.bind(session);
  session.sendCustomMessage = (message, options) => {
    sent.push({ ...message, options });
    return sendCustomMessage(message, options);
  };
  return {
    session,
    sent,
    requests,
    errors,
    releaseParent: () => releaseParent?.(),
    sessionId: session.sessionManager.getSessionId(),
    start: async () => {
      // The recovery recipient already has a live owner to attach to through the extension.
      runtimeOwner ??= await prepareOwnedRuntime(agentDir);
      await session.bindExtensions({ onError: (error) => errors.push(error) });
      const owner = inspectDaemonOwner(serverDir);
      assert.equal(owner.status, "live", "fixture runtime must have a verified owner");
      assert.deepEqual(owner.owner, runtimeOwner, "fixture runtime must not be replaced between sessions");
      if (runtimeTemplate !== undefined) {
        assert.equal(existsSync(join(agentDir, "managed-runtime")), false, "startup must reuse the staged release");
      }
    },
    // Tools are looked up per call: after a reload they belong to the new extension instances.
    async call(name, params) {
      const tool = session.agent.state.tools.find((candidate) => candidate.name === name);
      assert.ok(tool, `${name} is registered`);
      const result = await tool.execute(`call-${name}-${Date.now()}`, params, new AbortController().signal);
      return result.content.map((part) => part.text ?? "").join("\n");
    },
    completions: (id) => sent.filter((m) => m.customType === "background-completion-batch" && String(m.content).includes(id)),
  };
}

if (!recoveredRecipient) for (const verified of [true, false]) {
test(verified ? "a real /reload keeps a live subagent child running and delivers its completion once"
  : "a real /reload delivers unfinished exit-zero work once without a success decision", async () => {
  rmSync(release, { force: true });
  process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
  const answer = verified ? "reload-survives answer" : "Assessment unfinished";
  const project = dir(verified ? "live-project" : "unfinished-project");
  const host = await openSession(project);
  try {
    await host.start();
    const spawned = await host.call("subagent_spawn", { prompt: verified ? "reload survives" : "reload unfinished", model: "reload-subagent/offline", tools: "read,write", clean: false, sandbox: false, cwd: project });
    const id = spawned.match(/id=(\S+)/)?.[1];
    const pid = Number(spawned.match(/\(pid (\d+)\)/)?.[1]);
    assert.ok(id && pid);
    await waitFor("the child to start writing", () => {
      const meta = registry.readMeta(id);
      assert.ok(!meta || meta.status === "running", `child exited before fixture output: ${JSON.stringify(meta)}\n${readFileSync(registry.logPathFor(id), "utf8")}`);
      try { return readFileSync(registry.logPathFor(id), "utf8").includes(answer); } catch { return false; }
    });
    if (verified) await waitFor("the child's durable report before reload", () => registry.readMeta(id).assignmentReport);
    assert.equal(registry.readMeta(id).status, "running");
    const management = registry.readMeta(id).management;

    await host.session.reload();

    // Native foreground reload leaves the server-owned writer and supervision intact.
    assert.equal(childAlive(pid), true, "the detached child must survive the reload");
    const reloaded = registry.readMeta(id);
    assert.equal(reloaded.status, "running", "reload must not close in-flight delegated work");
    assert.equal(reloaded.supervisionInterruptedAt, undefined, "foreground reload does not interrupt server supervision");
    assert.deepEqual(reloaded.management, management);
    assert.equal(reloaded.pid, pid);
    assert.match(await host.call("subagent_result", { id }), /still running|running/i);

    // The child finishes after the reload: one truthful terminal record and one
    // completion handed to the reloaded session.
    writeFileSync(release, "");
    await waitFor("the child's terminal record", () => {
      const meta = registry.readMeta(id);
      return meta && meta.status !== "running" && meta.status !== "orphaned" ? meta : undefined;
    });
    await waitFor("the child process to exit", () => !childAlive(pid));
    const done = registry.readMeta(id);
    assert.equal(done.status, "completed", `reload-survives run ended ${done.status} (${done.lifecycleClassification})`);
    assert.equal(done.lifecycleClassification, "complete");
    await waitFor("the completion callback", () => host.completions(id).length > 0);
    assert.equal(host.completions(id).length, 1);
    const outcome = await waitFor("the durable assignment delivery receipt", () => {
      const record = readOutcome(registry.readMeta(id));
      return record?.deliveryReceipt ? record : undefined;
    });
    assert.equal(outcome.outcome, verified ? "succeeded" : "failed");
    const store = openStore({ path: coordinatorPath() });
    try {
      const waits = store.listWaits({ owner: done.assignment.owner }).filter((wait) => wait.origin?.assignmentRef === done.assignment.assignmentId);
      assert.equal(waits.length, 0, "ordinary reporting creates no synthetic wait");
      if (verified) assert.ok(done.assignmentReport, "actual child produced the completion report");
      else assert.match(outcome.reason, /completion is unverified.*continue unfinished work/i);
    } finally { store.close(); }
    assert.equal(outcome.recipient.sessionId, host.sessionId);
    assert.equal(outcomeTranscriptReceipt(host.session.sessionManager.getBranch(), outcome.eventId), outcome.deliveryReceipt.entryId);
    assert.equal(outcome.disposition, null, "delivery alone is not parent consumption");
    assert.ok((await host.call("subagent_result", { id })).includes(answer));
    await host.call("subagent_result", { id, outcome_revision: outcome.revision, disposition: "consumed", note: "Inspected the retained answer after reload." });
    assert.equal(readOutcome(registry.readMeta(id)).disposition.kind, "consumed");

    // A second reload finds the receipt: the completion is not delivered twice.
    await host.session.reload();
    await delay(600);
    assert.equal(host.completions(id).length, 1, "the completion receipt survives another reload");
    assert.equal(registry.readMeta(id).status, "completed");
    assert.deepEqual(readOutcome(registry.readMeta(id)).deliveryReceipt, outcome.deliveryReceipt);
    assert.deepEqual(host.errors, []);
  } finally {
    try { writeFileSync(release, ""); } catch { /* ignore */ }
    await host.session._extensionRunner.emit({ type: "session_shutdown" });
    host.session.dispose();
  }
});
}

async function recoverInterruptedWork() {
  process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
  rmSync(release, { force: true });
  const project = dir("adopted-project");
  const host = await openSession(project, SessionManager.create(project, dir("sessions")));
  let id;
  try {
    await host.start();
    await host.session.prompt("Prepare the recovery recipient.");
    await host.session.waitForIdle();
    host.session.sessionManager.appendCustomEntry("recovery-recipient", {});
    const spawned = await host.call("subagent_spawn", { prompt: "reload survives", model: "reload-subagent/offline",
      tools: "read,write", clean: false, sandbox: false, cwd: project });
    id = spawned.match(/id=(\S+)/)?.[1]; assert.ok(id);
    await waitFor("the worker's retained report", () => registry.readMeta(id)?.assignmentReport);
    const live = registry.readMeta(id);
    assert.ok(live, "the worker with the retained report must have a run record");
    assert.equal(live.status, "running");
    const previousOwner = runtimeOwner;
    assert.ok(previousOwner);
    assert.equal(live.management?.instance, previousOwner.token);
    if (runtimeTemplate !== undefined) {
      assert.ok(live.recipe?.runtimeRoot, "the worker recipe identifies its managed release");
      assert.equal(dirname(live.recipe.runtimeRoot), join(runtimeTemplate, "releases"));
    }
    assert.ok(childAlive(live.pid));
    await stopOwnedRuntime(serverDir, previousOwner);
    runtimeOwner = undefined;
    writeFileSync(release, "");
    await waitFor("detached child exit", () => !childAlive(live.pid));
    runtimeOwner = await prepareOwnedRuntime(agentDir);
    assert.notEqual(runtimeOwner.token, previousOwner.token, "recovery requires a replacement daemon");
    await host.session.reload();
    const done = await waitFor("the recovered terminal record", () => {
      const meta = registry.readMeta(id); return meta?.status === "completed" ? meta : undefined;
    });
    assert.equal(done.lifecycleClassification, "complete");
    assert.equal(done.exitCode, null, "no exit code is invented after the observer is gone");
    assert.equal(done.pid, live.pid, "recovery retains the original worker identity");
    assert.equal(host.completions(id).length, 0, "reload cannot attach to a replacement owner");
    const sessionFile = host.session.sessionManager.getSessionFile();
    assert.ok(sessionFile && existsSync(sessionFile), "the original recipient transcript must exist before starting a new process");
    /** @type {RecoveryRecipient} */
    const recipient = { fixtures, project, id, sessionFile, owner: runtimeOwner };
    await promisify(execFile)(process.execPath, ["--import", "tsx", "--test", import.meta.filename], {
      env: { ...process.env, PI_625_RECOVERY_RECIPIENT: JSON.stringify(recipient) }, timeout: 45_000,
    }).catch(error => { throw new Error(error.stdout + error.stderr, { cause: error }); });
    assert.ok(existsSync(registry.logPathFor(id)));
    assert.deepEqual(host.errors, []);
  } finally {
    writeFileSync(release, "");
    await host.session._extensionRunner.emit({ type: "session_shutdown" });
    host.session.dispose();
  }
}

if (!recoveredRecipient) test("ordinary child reports incomplete then completes a real saved-conversation follow-up without Background", async () => {
  process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
  writeFileSync(release, "");
  const project = dir("report-followup");
  const host = await openSession(project);
  let busy;
  try {
    await host.start();
    busy = host.session.prompt("hold-parent");
    await waitFor("parent busy", () => host.session.isStreaming);
    const spawned = await host.call("subagent_spawn", { prompt: "first incomplete", model: "reload-subagent/offline", tools: "read,write", clean: false, sandbox: false, cwd: project });
    const id = spawned.match(/id=(\S+)/)[1];
    await waitFor("incomplete child exit", () => registry.readMeta(id)?.status !== "running");
    const first = registry.readMeta(id);
    assert.equal(first.status, "completed", readFileSync(registry.logPathFor(id), "utf8").slice(-8192));
    assert.ok(first.assignmentReport, "the actual injected child tool persists the incomplete report");
    const firstOutcome = await waitFor("the incomplete child's retained outcome", () => readOutcome(first));
    assert.equal(firstOutcome.outcome, "failed");
    assert.equal(host.completions(id).length, 0, "busy parent has not received an effective handoff");
    host.releaseParent();
    await busy;
    await waitFor("first retained receipt without human input", () => readOutcome(registry.readMeta(id))?.deliveryReceipt);
    await host.call("subagent_result", { id });
    await host.call("subagent_result", { id, outcome_revision: 1, disposition: "dismissed", note: "Incomplete assessment; continue saved conversation." });
    const continued = await host.call("subagent_spawn", { session_id: first.sessionId, prompt: "complete follow-up" });
    const nextId = continued.match(/id=(\S+)/)[1];
    assert.notEqual(nextId, id);
    await waitFor("follow-up completion", () => registry.readMeta(nextId)?.status === "completed");
    const next = registry.readMeta(nextId);
    assert.equal(next.sessionId, first.sessionId);
    assert.equal(next.resumedFrom, first.id);
    assert.notEqual(next.assignment.assignmentId, first.assignment.assignmentId);
    assert.notEqual(next.assignmentReport.digest, first.assignmentReport.digest);
    // Terminal metadata is published before the coordinator outcome is committed.
    const outcome = await waitFor("the follow-up's retained outcome", () => readOutcome(next));
    assert.equal(outcome.outcome, "succeeded");
    assert.equal(readOutcome(first).outcome, "failed", "later work cannot rewrite the first outcome");
    const store = openStore({ path: coordinatorPath() });
    try {
      assert.equal(store.listWaits({ owner: next.assignment.owner }).length, 0, "the producer needed no Background dependency or synthetic wait");
      assert.ok(store.listEvidencePins({ waitId: outcome.eventId, generation: 1 }).some((p) => p.kind === "artifact"));
      await waitFor("follow-up receipt", () => readOutcome(next)?.deliveryReceipt);
      await host.call("subagent_result", { id: nextId });
      await assert.rejects(() => host.call("subagent_result", { id: nextId, outcome_revision: 2, disposition: "consumed", note: "Wrong revision" }), /revision/);
      await host.call("subagent_result", { id: nextId, outcome_revision: 1, disposition: "consumed", note: "Inspected completed assessment evidence." });
      assert.equal(store.listEvidencePins({ waitId: outcome.eventId, generation: 1 }).length, 0);
    } finally { store.close(); }
    assert.equal(readOutcome(first).disposition.kind, "dismissed");
    assert.equal(readOutcome(next).disposition.kind, "consumed");
  } finally {
    host.releaseParent();
    if (busy) await busy;
    await host.session._extensionRunner.emit({ type: "session_shutdown" });
    host.session.dispose();
  }
});

if (!recoveredRecipient) test("a new foreground process receives server-interrupted work recovered from the child's log", recoverInterruptedWork);
else test("the new foreground receives exactly the retained completion", async () => {
  const { project, id, sessionFile } = recoveredRecipient;
  const host = await openSession(project, SessionManager.open(sessionFile));
  try {
    await host.start();
    await waitFor("the recovered completion", () => host.completions(id).length > 0);
    assert.equal(host.completions(id).length, 1);
    assert.match(await host.call("subagent_result", { id }), /reload-survives answer/);
    assert.deepEqual(host.errors, []);
  } finally {
    await host.session._extensionRunner.emit({ type: "session_shutdown" });
    host.session.dispose();
  }
});
