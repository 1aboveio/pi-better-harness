/**
 * #312/#315 state across a real `/reload`, with background work running over SSH (#324).
 *
 * A real Pi AgentSession loads the subagent and background-task extensions from
 * their package entry files, the way `pi -e` does, and `session.reload()` is the
 * same call Pi's `/reload` command makes: session_shutdown, a fresh extension
 * load (jiti with no module cache, so no in-memory state survives), then
 * session_start. What must survive is only what the extensions persisted:
 *
 * - a pending subagent completion callback is delivered exactly once, after the
 *   reload, and its receipt (plus the incident delivery receipt) stops a second
 *   reload from delivering it again;
 * - the incident journal keeps its active incidents and counts: delivery is not
 *   recovery, and an SSH watch incident keeps growing the same record across the
 *   reload until a later successful poll resolves it;
 * - result/log cursors issued before the reload continue after it.
 *
 * Background tasks run through the product's SSH preset: ssh-core builds the ssh
 * argv and the process runner spawns an `ssh` binary from PATH. By default that
 * binary is a local fake that records its argv and runs the remote command with
 * /bin/sh, so the transport is real except for the network hop. Set
 * PI_LIVE_SSH_HOST (and optionally PI_LIVE_SSH_USER) to repeat the SSH scenario
 * against a real host with the system ssh; `npm run test:live-ssh` requires it.
 *
 * An offline provider answers callback-triggered turns; sendCustomMessage is
 * recorded and forwarded so Pi's real agent lifecycle gates later batches.
 *
 * // @covers subagent.completion-callback
 * // @covers subagent.result
 * // @covers background-task.ssh-status
 * // @level integration
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { inspectDaemonOwner } from "../packages/pi-better-server/src/daemon-owner.ts";
import { prepareOwnedRuntime, removeOwnedFixture, stopOwnedRuntime } from "./test-support/remove-owned-fixture.mjs";

// `npm run test:live-ssh` sets PI_LIVE_SSH_REQUIRED so a missing host fails instead of skipping.
const liveHost = process.env.PI_LIVE_SSH_HOST;
if (process.env.PI_LIVE_SSH_REQUIRED === "1" && !liveHost) {
  throw new Error("PI_LIVE_SSH_REQUIRED=1 but PI_LIVE_SSH_HOST is not set");
}

const repoRoot = resolve(import.meta.dirname, "..");
// Stay outside the preload's exit-swept directory so failed cleanup can retain markers.
const fixtureRoot = realpathSync("/tmp");
const fixtures = realpathSync(mkdtempSync(join(fixtureRoot, "pi-reload-ssh-")));
const dir = (name) => { const path = join(fixtures, name); mkdirSync(path, { recursive: true }); return path; };
const tmp = dir("tmp");
const agentDir = dir("agent");
const serverDir = join(agentDir, "server");
let runtimeOwner;
const fakeBin = dir("fake-bin");
const sshLog = join(fixtures, "ssh-argv.log");

// Everything the extensions persist lives under TMPDIR; set it before any product
// module computes a registry path.
process.env.TMPDIR = tmp;
process.env.TMP = tmp;
process.env.TEMP = tmp;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_BG_OBSERVED_WAITS_DEBUG = "1";

const systemSsh = execFileSync("which", ["ssh"], { encoding: "utf8" }).trim();
writeFileSync(join(fakeBin, "ssh"), [
  "#!/bin/sh",
  `case "$*" in *fake-remote.test*) ;; *) exec '${systemSsh.replaceAll("'", "'\\''")}' "$@" ;; esac`,
  `printf '%s\\n' "$*" >> '${sshLog}'`,
  'while [ $# -gt 0 ]; do if [ "$1" = "--" ]; then shift; break; fi; shift; done',
  "shift # target",
  'exec /bin/sh -c "$1"',
  "",
].join("\n"));
chmodSync(join(fakeBin, "ssh"), 0o755);

const originalPath = process.env.PATH ?? "";
const originalWindow = process.env.PI_BETTER_CALLBACK_BATCH_MS;
// The fixed server inherits transport configuration only at startup. The shim
// handles the explicit fixture host and delegates real hosts to system SSH.
process.env.PATH = `${fakeBin}:${originalPath}`;
const originalObservedDebug = process.env.PI_BG_OBSERVED_WAITS_DEBUG;
let retainFixtures = false;
after(async () => {
  process.env.PATH = originalPath;
  if (originalWindow === undefined) delete process.env.PI_BETTER_CALLBACK_BATCH_MS;
  else process.env.PI_BETTER_CALLBACK_BATCH_MS = originalWindow;
  if (originalObservedDebug === undefined) delete process.env.PI_BG_OBSERVED_WAITS_DEBUG;
  else process.env.PI_BG_OBSERVED_WAITS_DEBUG = originalObservedDebug;
  await stopOwnedRuntime(serverDir, runtimeOwner);
  if (!retainFixtures) removeOwnedFixture(fixtures);
});

const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await import("@earendil-works/pi-coding-agent");
const { createAssistantMessageEventStream, InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
// The test's own view of the persisted state: separate module instances from the
// ones the session loads, sharing only the disk.
const subagentRegistry = await import("../packages/pi-better-subagents/registry.ts");
const subagentFailures = await import("../packages/pi-better-subagents/failures.ts");
const observations = await import("../packages/pi-better-subagents/shared-failure-observations.ts");
const bgRegistry = await import("../packages/pi-better-background-tasks/src/registry.ts");
const { defaultSupervisorDirectory, supervisorPaths } = await import("../packages/pi-better-background-tasks/src/supervisor/index.ts");
const { openStore } = await import("../packages/pi-better-background-tasks/src/shared-operation-coordinator/index.ts");
const { stopProcessGroup } = await import("../packages/pi-better-background-tasks/src/process.ts");
const bgFailures = await import("../packages/pi-better-background-tasks/src/failures.ts");
const bgObservations = await import("../packages/pi-better-background-tasks/src/shared-failure-observations.ts");
const { MULTI_PAGE_ANSWER } = await import("./issue-312-payload-baseline/fixtures.mjs");
const { answerPageBody } = await import("./issue-312-payload-baseline/run.mjs");

const EXTENSIONS = [
  join(repoRoot, "packages/pi-better-subagents/index.ts"),
  join(repoRoot, "packages/pi-better-background-tasks/src/index.ts"),
];
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitFor(what, fn, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

/** A real Pi session over the two extensions; `reload()` is what `/reload` runs. */
async function openSession(project) {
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
      stream.push({ type: "done", reason: "stop", message: response });
      stream.end(response);
      return stream;
    },
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd: project, agentDir, settingsManager, additionalExtensionPaths: EXTENSIONS,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [{ name: "reload-test-provider", factory(pi) {
      pi.registerProvider("reload-test", provider);
    } }],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    modelsPath: join(agentDir, "models.json"),
    modelsStorePath: join(agentDir, "models-store.json"),
  });
  modelRuntime.registerProvider("reload-test", provider);
  const { session } = await createAgentSession({
    cwd: project, agentDir, resourceLoader, modelRuntime, settingsManager,
    model: modelRuntime.getModel("reload-test", "offline"),
    sessionManager: SessionManager.inMemory(project), noTools: "builtin",
  });
  const sent = [];
  const errors = [];
  const taskStatusProof = new Map();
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
    taskStatusProof,
    sessionId: session.sessionManager.getSessionId(),
    start: async () => {
      runtimeOwner ??= await prepareOwnedRuntime(agentDir);
      await session.bindExtensions({ onError: (error) => errors.push(error) });
      const owner = inspectDaemonOwner(serverDir);
      assert.equal(owner.status, "live", "fixture runtime must have a verified owner");
      runtimeOwner ??= owner.owner;
      assert.deepEqual(owner.owner, runtimeOwner, "fixture runtime must not be replaced between sessions");
    },
    // Tools are looked up per call: after a reload they belong to the new extension instances.
    async call(name, params) {
      const tool = session.agent.state.tools.find((candidate) => candidate.name === name);
      assert.ok(tool, `${name} is registered`);
      const result = await tool.execute(randomUUID(), params, new AbortController().signal);
      const text = result.content.map((part) => part.text ?? "").join("\n");
      if (name === "bg_task_status" && typeof params.id === "string") {
        taskStatusProof.set(params.id, { terminal: isTerminalStatusText(text),
          returnedTaskIdentity: text.includes(params.id), nativeError: result.isError === true });
      }
      return text;
    },
    completions: (id) => sent.filter((m) => m.customType === "background-completion-batch" && String(m.content).includes(id)),
  };
}

const nextCursor = (content) => String(content).match(/\bnextCursor=(\S+)/)?.[1];
/** The continuation cursor while a page says more retained bytes follow (a final page's cursor only tails later appends). */
const continuation = (content) => (/\bhasMore=true\b/.test(String(content)) ? nextCursor(content) : undefined);
/**
 * Legacy local/SSH launches print `name (bg_…)`; durable local launches print
 * `Started durable background process bgs_…` and have no legacy meta.
 */
const taskId = (content) => String(content).match(/\((bg_[^)]+)\)/)?.[1]
  ?? String(content).match(/Started durable background (?:process|watch) (bgs_[0-9a-f]{20})/)?.[1]
  ?? String(content).match(/\b(bgs_[0-9a-f]{20})\b/)?.[1];

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

function supervisorDirectory(id) {
  const store = openStore({ path: join(agentDir, "operation-coordinator.sqlite") });
  try {
    const operation = store.listOperations({ taskId: id })[0];
    const grant = operation && store.resultSupervision(operation.operationId);
    assert.ok(grant?.directory, `${id} must retain its captured supervisor directory`);
    return grant.directory;
  } finally { store.close(); }
}

function supervisorCommand(id) {
  if (!String(id).startsWith("bgs_")) return undefined;
  const command = readJson(supervisorPaths(supervisorDirectory(id), id).command);
  return command && typeof command.pid === "number" ? { pid: command.pid, pgid: command.pgid } : undefined;
}

function supervisorTerminal(id) {
  if (!String(id).startsWith("bgs_")) return undefined;
  const paths = supervisorPaths(supervisorDirectory(id), id);
  return readJson(paths.result) ?? readJson(paths.lost);
}

function durableCommandAlive(id) {
  const command = supervisorCommand(id);
  return !!command && processGroupAlive(command);
}

function durableGone(id) {
  if (supervisorTerminal(id)) return true;
  return !durableCommandAlive(id);
}

function isTerminalStatusText(text) {
  const head = String(text).split("\n").slice(0, 5).join(" ");
  return /\b(succeeded|failed|cancelled|timed_out|lost)\b/.test(head) && !/\brunning\b/.test(head);
}

async function taskTerminal(host, id) {
  const meta = bgRegistry.readMeta(id);
  if (meta && meta.status !== "running") return true;
  try { return isTerminalStatusText(await host.call("bg_task_status", { id })); }
  catch { return !!supervisorTerminal(id); }
}

async function dumpDurableCallbackDiagnostics(host, id, project) {
  let daemonLog;
  try {
    const fd = openSync(join(serverDir, "daemon.log"), "r");
    try {
      const size = fstatSync(fd).size, bytes = Buffer.alloc(Math.min(size, 64 * 1024));
      const read = readSync(fd, bytes, 0, bytes.length, Math.max(0, size - bytes.length));
      daemonLog = bytes.subarray(0, read).toString("utf8").split("\n")
        .filter(line => line.startsWith("[background-handoff-server]")).slice(-32);
    } finally { closeSync(fd); }
  } catch (error) { daemonLog = { unavailable: String(error) }; }
  console.error("[reload-server-handoff-tail]", JSON.stringify({ id, daemonLog }));
  if (!String(id).startsWith("bgs_")) {
    const meta = bgRegistry.readMeta(id);
    const branch = host.session.sessionManager.getBranch();
    const origin = meta?.callbackOrigin;
    console.error("[reload-legacy-callback-diagnostics]", JSON.stringify({
      id, fixtures, registry: bgRegistry.baseDir(), taskDirectoryExists: existsSync(bgRegistry.taskDir(id)),
      meta: meta && { status: meta.status, kind: meta.kind, startedAt: meta.startedAt, endedAt: meta.endedAt,
        callback: meta.callback, callbackOrigin: origin, callbackSentAt: meta.callbackSentAt,
        callbackSuppressedAt: meta.callbackSuppressedAt, callbackSuppressedReason: meta.callbackSuppressedReason },
      active: { cwd: project, sessionId: host.session.sessionManager.getSessionId(), branchIds: branch.map(entry => entry.id),
        streaming: host.session.isStreaming, pendingMessages: host.session.pendingMessageCount },
      completionBatches: host.completions(id).map(message => ({ customType: message.customType, details: message.details })),
      transcriptReceipts: branch.flatMap(entry => {
        const message = entry.type === "custom_message" ? entry : entry.message;
        return message?.customType === "background-completion-batch"
          ? [{ id: entry.id, completionEventIds: message.details?.completionEventIds }] : [];
      }),
      sent: host.sent.length, requests: host.requests.length,
      errors: host.errors.map(error => ({ message: String(error?.message ?? error), extensionPath: error?.extensionPath })),
      incidents: Object.values(readBgJournal(id).observations).map(item => ({ id: item.id, operation: item.operation,
        status: item.status, count: item.count })),
    }));
    return;
  }
  try {
    const paths = supervisorPaths(supervisorDirectory(id), id);
    let operation;
    let outbox = [];
    let waits = [];
    try {
      const store = openStore({ path: join(agentDir, "operation-coordinator.sqlite") });
      try {
        operation = store.listOperations({ taskId: id })[0];
        if (operation) {
          outbox = store.listOutbox({ operationId: operation.operationId });
          waits = store.listWaits().filter((wait) => wait.dependencies.some((dep) => dep.operationId === operation.operationId));
        }
      } finally { store.close(); }
    } catch (error) {
      operation = { storeError: error instanceof Error ? error.message : String(error) };
    }
    let status = "";
    try { status = await host.call("bg_task_status", { id, verbose: true }); } catch (error) {
      status = `status read failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    console.error("[reload-durable-diagnostics]", JSON.stringify({
      id,
      sidecar: readJson(join(supervisorDirectory(id), "observed", `${id}.json`)),
      host: readJson(join(supervisorDirectory(id), "observed", "host.json")),
      result: readJson(paths.result),
      lost: readJson(paths.lost),
      command: readJson(paths.command),
      operation,
      outbox: outbox.map((event) => ({ eventId: event.eventId, state: event.state, attempts: event.attempts, claimedBy: event.dispatchClaim?.claimedBy, reason: event.reason })),
      waits: waits.map((wait) => ({ waitId: wait.waitId, generation: wait.generation, phase: wait.phase, owner: wait.owner, cancelEpoch: wait.cancelEpoch })),
      active: {
        sessionId: host.session.sessionManager.getSessionId(),
        cwd: project,
        branchIds: host.session.sessionManager.getBranch().map((entry) => entry.id),
      },
      sent: host.sent.length,
      requests: host.requests.length,
      status,
    }, null, 2));
  } catch (error) {
    console.error("[reload-durable-diagnostics] failed", error);
  }
}

async function durableIdsFor(host, children) {
  const ids = new Set(children.map((child) => child.id).filter((id) => typeof id === "string" && id.startsWith("bgs_")));
  try {
    const list = await host.call("bg_task_list", { limit: 100 });
    for (const match of String(list).matchAll(/\b(bgs_[0-9a-f]{20})\b/g)) ids.add(match[1]);
  } catch { /* a failed reload may leave no callable tools */ }
  return [...ids];
}

test("a real /reload keeps pending callback receipts, the incident journal, and result cursors", async () => {
  const project = dir("subagent-project");
  const host = await openSession(project);
  const { sessionId } = host;
  const now = Date.now();
  const seedRun = (id, finalText, extras) => {
    mkdirSync(subagentRegistry.runDir(id), { recursive: true });
    writeFileSync(subagentRegistry.logPathFor(id), [
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: finalText }] } },
      { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: finalText }] }] },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");
    subagentRegistry.writeMeta({
      id, name: id, status: "completed", exitCode: 0, pid: 0, spawnPid: process.pid, cwd: project,
      promptPreview: "reload durability", startedAt: now - 2_000, endedAt: now - 1_000,
      logPath: subagentRegistry.logPathFor(id), sessionId: `${id}-child`,
      callbackOrigin: { cwd: project, sessionId }, ...extras,
    });
  };

  // A completed run whose completion callback is durable-pending, with one active incident.
  const pendingId = "sa_reload_pending";
  seedRun(pendingId, "reload-durability answer", { callback: true, completionCallbackPendingAt: now - 1_000 });
  observations.observeFailures(subagentFailures.failurePath(pendingId), [
    { id: "tool:npm-test", operation: "npm-test", kind: "failure", summary: "reload-durability tests failed" },
  ], now - 1_000);
  // A completed run whose answer spans several result pages.
  const pagedId = "sa_reload_paged";
  seedRun(pagedId, MULTI_PAGE_ANSWER, { callback: false });

  // A long batch window keeps the recovered callback pending across the reload.
  process.env.PI_BETTER_CALLBACK_BATCH_MS = "600000";
  await host.start();
  const activeBefore = observations.activeFailures(subagentFailures.readRunFailures(pendingId)).map((o) => o.id);
  assert.equal(activeBefore.length, 1);
  const resultBefore = await host.call("subagent_result", { id: pendingId });
  assert.match(resultBefore, /reload-durability tests failed/);

  const page1 = await host.call("subagent_result", { id: pagedId });
  const cursor = nextCursor(page1);
  assert.ok(cursor, "the answer needs more than one page");
  const page2Before = await host.call("subagent_result", { id: pagedId, cursor });
  await delay(300);
  assert.equal(host.completions(pendingId).length, 0, "nothing is delivered before the reload");
  assert.equal(subagentRegistry.readMeta(pendingId).completionCallbackSentAt, undefined);

  process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
  await host.session.reload();

  // Pending callback: delivered once by the reloaded extension, with both receipts written.
  await waitFor("the recovered completion callback", () => host.completions(pendingId).length > 0);
  assert.equal(host.completions(pendingId).length, 1);
  assert.match(host.completions(pendingId)[0].content, /reload-durability tests failed|action required/i);
  await waitFor("the completion receipt", () => subagentRegistry.readMeta(pendingId).completionCallbackSentAt > 0);
  const journal = subagentFailures.readRunFailures(pendingId);
  assert.ok(journal.delivered[activeBefore[0]] > 0, "incident delivery receipt is durable");
  assert.equal(observations.pendingFailureAttention(journal, Date.now(), { terminal: true }), undefined);

  // Incident journal: the same incident is still active after reload and delivery.
  assert.deepEqual(observations.activeFailures(journal).map((o) => o.id), activeBefore, "delivery is not recovery");
  assert.match(await host.call("subagent_result", { id: pendingId }), /reload-durability tests failed/);

  // Cursors: the pre-reload cursor replays the same page and the chain reconstructs the answer.
  assert.equal(await host.call("subagent_result", { id: pagedId, cursor }), page2Before);
  const pages = [page1];
  for (let next = cursor; next; next = continuation(pages.at(-1))) {
    pages.push(await host.call("subagent_result", { id: pagedId, cursor: next }));
    assert.ok(pages.length <= 20, "cursor chain must terminate");
  }
  assert.ok(pages.length >= 3, `expected at least three pages, got ${pages.length}`);
  assert.equal(pages.map(answerPageBody).join(""), MULTI_PAGE_ANSWER);

  // A second reload finds the receipt and delivers nothing new.
  await host.session.reload();
  await delay(400);
  assert.equal(host.completions(pendingId).length, 1, "receipts survive a second reload");
  assert.deepEqual(host.errors, []);
  await host.session._extensionRunner.emit({ type: "session_shutdown" });
  host.session.dispose();
});

function processGroupAlive(meta) {
  if (!meta.pid) return false;
  try {
    process.kill(meta.pgid ? -meta.pgid : meta.pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function legacyExitChildren(host, project, children) {
  const origin = { cwd: project, sessionId: host.sessionId };
  const captured = new Map(children.filter(child => child.id?.startsWith("bg_"))
    .map(child => [child.id, child.legacyMeta]));
  const ids = new Set([...captured.keys(), ...bgRegistry.listMetasForOrigin(origin).map(meta => meta.id)]);
  const owned = [];
  for (const id of ids) {
    const inspection = bgRegistry.inspectMeta(id);
    // Older writers can still truncate meta.json during a log-progress update.
    // Keep the verified launch identity through a concurrent incomplete read.
    const meta = inspection.meta ?? (inspection.error?.startsWith("invalid JSON:") ? captured.get(id) : undefined);
    if (meta && bgRegistry.belongsToOrigin(meta, origin)) owned.push(meta);
  }
  return owned;
}

async function cleanupExitChildren(host, project, children) {
  try {
    // A spawn can persist its task before the tool returns (or throws). Recover
    // only this session's tasks: legacy metas from the registry and durable bgs
    // ids from the public list or the captured spawn response.
    const legacyMetas = legacyExitChildren(host, project, children).filter(meta => meta.pid);
    const durableIds = await durableIdsFor(host, children);
    for (const { marker } of children) {
      try { writeFileSync(marker, ""); } catch { /* Stop still works if release fails. */ }
    }
    const gone = () => legacyMetas.every((meta) => !processGroupAlive(meta)) && durableIds.every(durableGone);
    // Keep markers and supervision alive until terminal evidence (durable runner
    // or legacy process group) confirms exit. Release must not kill an owned
    // durable command; an explicit stop is only the bounded fallback.
    if (!await waitFor("released children to exit", gone, 1_000).catch(() => false)) {
      for (const meta of legacyMetas.filter(processGroupAlive)) {
        try { await host.call("bg_task_stop", { id: meta.id }); } catch { /* Reload may have failed. */ }
      }
      for (const id of durableIds.filter((taskId) => !durableGone(taskId))) {
        try { await host.call("bg_task_stop", { id }); } catch { /* Reload may have failed. */ }
      }
      if (!await waitFor("stopped children to exit", gone, 1_000).catch(() => false)) {
        for (const meta of legacyMetas.filter(processGroupAlive)) {
          try { stopProcessGroup(meta.pid, meta.pgid, "SIGKILL"); } catch { /* Attempt both groups; verify exit below. */ }
        }
        for (const id of durableIds.filter((taskId) => !durableGone(taskId))) {
          const command = supervisorCommand(id);
          if (command && processGroupAlive(command)) {
            try { stopProcessGroup(command.pid, command.pgid, "SIGKILL"); } catch { /* Attempt both groups; verify exit below. */ }
          }
        }
        await waitFor("killed children to exit", gone, 1_000);
      }
    }
  } catch (error) {
    // Do not remove release markers if even the termination fallback failed.
    retainFixtures = true;
    throw error;
  }
}

test("local and direct-SSH processes that exit after /reload deliver their completion once", async (t) => {
  process.env.PATH = `${fakeBin}:${originalPath}`;
  process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
  const project = dir("exit-after-reload-project");
  const host = await openSession(project);
  const localDone = join(fixtures, "local-exit-release");
  const directDone = join(fixtures, "direct-exit-release");
  const children = [{ marker: localDone }, { marker: directDone }];
  // Test hooks preserve the original test failure if cleanup also fails.
  t.after(async () => {
    try { await cleanupExitChildren(host, project, children); }
    finally {
      await host.session._extensionRunner.emit({ type: "session_shutdown" });
      host.session.dispose();
      process.env.PATH = originalPath;
    }
  });
  const command = (marker, output) => `while [ ! -f '${marker}' ]; do sleep 0.05; done; echo ${output}`;
  await host.start();
  // Keep both children alive through reload, then finish them in separate batches.
  const localId = children[0].id = taskId(await host.call("bg_task_spawn", { name: "local-exit", command: command(localDone, "local-done") }));
  const directId = children[1].id = taskId(await host.call("bg_task_spawn", {
    name: "direct-exit", command: command(directDone, "direct-done"), ssh: { host: "fake-remote.test" }, remote: { session: "direct" },
  }));
  assert.ok(localId && directId);
  await host.session.reload();
  for (const [id, marker] of [[localId, localDone], [directId, directDone]]) {
    writeFileSync(marker, "");
    await waitFor(`${id} to finish`, () => taskTerminal(host, id));
    // The callback batcher only delivers when the session is idle. Let a reload
    // settle before waiting for the callback; this changes no exact-once claim.
    let idleTimer;
    try {
      await Promise.race([
        host.session.waitForIdle(),
        new Promise((_, reject) => {
          idleTimer = setTimeout(() => reject(new Error(`${id}: the reloaded session did not become idle`)), 5_000);
          idleTimer.unref?.();
        }),
      ]);
    } catch (error) {
      await dumpDurableCallbackDiagnostics(host, id, project);
      throw error;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
    }
    try {
      await waitFor(`${id} completion callback`, () => host.completions(id).length > 0);
    } catch (error) {
      await dumpDurableCallbackDiagnostics(host, id, project);
      throw error;
    }
    const inspection = bgRegistry.inspectMeta(id);
    let meta = inspection.meta;
    if (meta) {
      // Native transcript delivery precedes the asynchronous Server receipt RPC.
      // Observe its durable acknowledgment before asserting or reloading again.
      meta = await waitFor(`${id} durable completion receipt`, () => {
        const current = bgRegistry.readMeta(id);
        return current?.callbackSentAt > 0 ? current : undefined;
      });
      assert.equal(meta.callbackSuppressedAt, undefined, `${id} was suppressed: ${meta.callbackSuppressedReason}`);
      assert.ok(meta.callbackSentAt > 0);
    } else {
      if (!id.startsWith("bgs_")) console.error("[reload-task-routing-failure]", JSON.stringify({
        id, route: id === localId ? "local" : "direct-ssh", found: inspection.found, readable: inspection.readable,
        error: inspection.error,
        registryDirectory: bgRegistry.tasksDir(), workspace: project, sessionId: host.sessionId,
        callbacks: host.completions(id).length,
      }));
      // A durable local task has no legacy receipt. Its exactly-once contract is
      // the single delivered batch plus the second reload below.
      if (!/^bgs_/.test(id)) console.error("reload-exit-source", JSON.stringify({
        phase: "completion-source-lookup", launchRoute: id === localId ? "local" : "structured-ssh-direct",
        taskClass: /^bg_/.test(id) ? "legacy" : "unknown", fixtureRegistry: bgRegistry.baseDir(),
        taskDirectoryExists: existsSync(bgRegistry.taskDir(id)), canonicalStatus: host.taskStatusProof.get(id),
        runtimeOwner: inspectDaemonOwner(serverDir).status, bootstrapErrorCount: host.errors.length,
        deliveredBatches: host.completions(id).length,
      }));
      assert.match(id, /^bgs_/, `Missing legacy receipt metadata for ${id}: ${inspection.error ?? "task record not found"}`);
    }
    await host.session.waitForIdle();
  }
  assert.equal(host.sent.length, 2, "separated exits must each deliver a batch");
  assert.equal(host.requests.length, 2, "each callback must reach a real agent turn");
  assert.ok(host.requests[0].includes(localId));
  assert.ok(host.requests[1].includes(directId));
  await host.session.reload();
  await delay(600);
  assert.equal(host.completions(localId).length, 1);
  assert.equal(host.completions(directId).length, 1);
  assert.deepEqual(host.errors, []);
});

for (const mode of ["release", "partial-spawn", "stop", "failed-reload"]) {
  test(`exit-child cleanup is bounded with ${mode}`, { timeout: 15_000 }, async (t) => {
    process.env.PATH = `${fakeBin}:${originalPath}`;
    const project = dir(`cleanup-${mode}`);
    const host = await openSession(project);
    const children = ["local", "direct"].map((name) => ({ marker: join(project, `${name}-release`) }));
    const origin = { cwd: project, sessionId: host.sessionId };
    t.after(async () => {
      try { await cleanupExitChildren(host, project, children); }
      finally {
        await host.session._extensionRunner.emit({ type: "session_shutdown" });
        host.session.dispose();
        process.env.PATH = originalPath;
      }
    });
    await host.start();
    const count = mode === "partial-spawn" ? 1 : 2;
    const launchedIds = [];
    for (let i = 0; i < count; i++) {
      const loop = mode === "release" || mode === "partial-spawn"
        ? `while [ ! -f '${children[i].marker}' ]; do sleep 0.05; done`
        : "while :; do sleep 0.05; done";
      const content = await host.call("bg_task_spawn", {
        name: `cleanup-${i}`,
        command: `${mode === "failed-reload" ? "trap '' TERM; " : ""}echo cleanup-ready; ${loop}`,
        callback: false,
        ...(i === 1 ? { ssh: { host: "fake-remote.test" }, remote: { session: "direct" } } : {}),
      });
      const id = taskId(content);
      assert.ok(id);
      launchedIds.push(id);
      // Exercise registry recovery when a spawn response did not supply an id.
      if (mode !== "partial-spawn") children[i].id = id;
      // Durable local tasks log through the supervisor; the public log tool reads
      // that path, while legacy tasks use the registry log.
      await waitFor(`${id} to enter its wait loop`, async () => {
        const log = await host.call("bg_task_log", { id, lines: 20 });
        if (!log.split(/\r?\n/).includes("cleanup-ready")) return false;
        if (id.startsWith("bg_")) {
          const meta = bgRegistry.readMeta(id);
          if (!meta) return false;
          assert.ok(bgRegistry.belongsToOrigin(meta, origin), `${id} must belong to the fixture session`);
          assert.equal(meta.status, "running");
          assert.ok(meta.pgid && processGroupAlive(meta), `${id} must own a live process group`);
          if (children[i].id) children[i].legacyMeta = meta;
        }
        return true;
      });
    }
    if (mode === "partial-spawn") {
      await assert.rejects(host.call("bg_task_spawn", { shell: false, argv: [] }), /argv with at least one element/);
    } else if (mode === "failed-reload") {
      const failure = new Error("reload interrupted before session_start");
      await assert.rejects(host.session.reload({ beforeSessionStart() {
        host.session.setActiveToolsByName([]);
        throw failure;
      } }), (error) => error === failure);
    } else {
      await host.session.reload();
    }
    assert.equal(host.session.sessionManager.getSessionId(), host.sessionId);
    const legacyOwned = legacyExitChildren(host, project, children);
    const durableOwned = await durableIdsFor(host, children);
    assert.deepEqual([...legacyOwned.map(meta => meta.id), ...durableOwned].sort(), launchedIds.sort());
    for (const meta of legacyOwned) assert.ok(processGroupAlive(meta), `${meta.id} must still be waiting`);
    for (const id of durableOwned) assert.ok(durableCommandAlive(id), `${id} must still be waiting`);
    for (const child of children) assert.equal(existsSync(child.marker), false);
    const started = Date.now();
    await cleanupExitChildren(host, project, children);
    assert.ok(Date.now() - started < 5_000, "cleanup must finish within its bounded grace periods");
    for (const meta of legacyOwned) {
      assert.throws(() => process.kill(-meta.pgid, 0), { code: "ESRCH" }, `${meta.id}'s owned process group must be gone`);
      if (mode === "stop") assert.equal(bgRegistry.readMeta(meta.id).status, "cancelled", "normal fallback uses bg_task_stop");
    }
    for (const id of durableOwned) {
      // The runner writes its terminal record just after the killed command
      // exits; a failed reload has no callable stop tool, so the SIGKILL fallback
      // is the explicit termination and still needs its evidence.
      if (!supervisorTerminal(id)) await waitFor(`${id} terminal evidence`, () => supervisorTerminal(id), 5_000).catch(() => {});
      const terminal = supervisorTerminal(id);
      assert.ok(terminal, `${id} must have durable terminal evidence`);
      if (mode === "stop") assert.equal(terminal.status, "cancelled", "normal fallback uses bg_task_stop");
      else if (mode !== "failed-reload") assert.equal(terminal.status, "succeeded", "release must let the owned durable command exit");
      const command = supervisorCommand(id);
      if (command?.pgid) {
        assert.throws(() => process.kill(-command.pgid, 0), { code: "ESRCH" }, `${id}'s durable process group must be gone`);
      }
    }
    for (const child of children) assert.equal(existsSync(child.marker), true, "release markers survive cleanup until suite teardown");
  });
}

/**
 * SSH transports for the background-task scenario. `fake` always runs; `live`
 * runs only with PI_LIVE_SSH_HOST and uses the system ssh against that host.
 */
function fakeTransport() {
  const remote = dir("fake-remote");
  const marker = join(remote, "done");
  return {
    name: "fake ssh on PATH",
    ssh: { host: "fake-remote.test" },
    path: `${fakeBin}:${originalPath}`,
    markerPath: marker,
    setDone: () => writeFileSync(marker, ""),
    cleanup() {},
    argvLines: () => readFileSync(sshLog, "utf8").trim().split("\n").filter(Boolean),
  };
}

function liveTransport() {
  const host = process.env.PI_LIVE_SSH_HOST;
  const user = process.env.PI_LIVE_SSH_USER || undefined;
  const target = user ? `${user}@${host}` : host;
  const marker = `/tmp/pi-reload-ssh-${process.pid}-${Date.now()}.done`;
  const run = (command) => execFileSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-T", "--", target, command], { encoding: "utf8" });
  return {
    name: `live ssh to ${target}`,
    ssh: { host, ...(user ? { user } : {}) },
    path: originalPath,
    markerPath: marker,
    setDone: () => run(`touch ${marker}`),
    cleanup: () => { try { run(`rm -f ${marker}`); } catch { /* best-effort */ } },
    argvLines: undefined,
  };
}

async function sshScenario(transport) {
  let phase;
  const notePhase = value => {
    phase = value;
    console.error("[reload-ssh-phase]", JSON.stringify({ transport: transport.name, phase }));
  };
  process.env.PATH = transport.path;
  process.env.PI_BETTER_CALLBACK_BATCH_MS = "50";
  const project = dir(`bg-project-${transport.ssh.host}`);
  notePhase("open-session");
  const host = await openSession(project);
  try {
    notePhase("start-session");
    await host.start();
    notePhase("launch-watch");
    const watchCommand = `if [ -f ${transport.markerPath} ]; then echo '{"status":"done"}'; else echo '{"status":"pending"}'; exit 7; fi`;
    const watchId = taskId(await host.call("bg_task_watch", {
      name: "reload-watch", command: watchCommand, ssh: transport.ssh, interval_seconds: 1,
      success_when: { type: "json_path_equals", path: "$.status", value: "done" },
    }));
    notePhase("launch-task");
    const spawnId = taskId(await host.call("bg_task_spawn", {
      name: "reload-seq", command: "seq 1 3000", ssh: transport.ssh, remote: { session: "direct" }, callback: false,
    }));
    assert.ok(watchId && spawnId);
    notePhase("observe-before-reload");

    // Before reload: the failing polls journal one incident that counts retries.
    const incident = await waitFor("the watch-poll incident", () => Object.values(readBgJournal(watchId).observations)
      .find((o) => o.operation === "watch-poll" && o.status === "unresolved" && o.count >= 2));
    await waitFor("the remote process task", () => bgRegistry.readMeta(spawnId)?.status === "succeeded");
    const logPages = await followLog(host, spawnId);

    notePhase("reload");
    await host.session.reload();
    notePhase("observe-after-reload");

    // The reloaded extension resumes the same SSH watcher; the journal record keeps growing.
    const grown = await waitFor("a post-reload poll on the same incident", () => {
      const record = Object.values(readBgJournal(watchId).observations).find((o) => o.id === incident.id);
      return record && record.count > incident.count ? record : undefined;
    });
    assert.equal(grown.status, "unresolved");
    const polls = transport.argvLines ? countPolls(transport) : undefined;
    await delay(2_200);
    if (polls !== undefined) {
      // The next poll is scheduled 1 s after the previous one finishes, so one poller
      // makes at most 3 polls in 2.2 s; a second (stale) poller makes it at least 4.
      const extra = countPolls(transport) - polls;
      assert.ok(extra >= 1 && extra <= 3, `expected exactly one resumed poller, saw ${extra} polls in 2.2 s`);
    }
    transport.setDone();
    await waitFor("the watch to succeed", () => bgRegistry.readMeta(watchId)?.status === "succeeded");
    const resolved = Object.values(readBgJournal(watchId).observations).find((o) => o.id === incident.id);
    assert.equal(resolved.status, "resolved", "a later successful poll resolves the pre-reload incident");
    assert.ok(resolved.count >= grown.count);

    notePhase("completion-callback");
    try {
      await waitFor("the watch completion callback", () => host.completions(watchId).length > 0);
    } catch (error) {
      retainFixtures = true;
      try { await dumpDurableCallbackDiagnostics(host, watchId, project); }
      catch (diagnosticError) { console.error("[reload-callback-diagnostics-failed]", String(diagnosticError)); }
      throw error;
    }
    await delay(300);
    assert.equal(host.completions(watchId).length, 1, "one completion across the reload");

    // Log cursors issued before the reload replay identically after it.
    notePhase("replay-log-cursors");
    const replayed = [logPages[0]];
    for (let next = continuation(logPages[0]); next; next = continuation(replayed.at(-1))) {
      replayed.push(await host.call("bg_task_log", { id: spawnId, raw: true, max_bytes: 4096, cursor: next }));
      assert.ok(replayed.length <= 20, "log cursor chain must terminate");
    }
    assert.deepEqual(replayed, logPages);
    const numbers = logPages.flatMap((page) => page.split("\n").filter((line) => /^\d+$/.test(line))).map(Number);
    assert.deepEqual(numbers, Array.from({ length: 3000 }, (_, i) => i + 1), "raw pages carry every remote line once, in order");

    if (transport.argvLines) {
      const argv = transport.argvLines();
      assert.ok(argv.some((line) => line.includes("-o BatchMode=yes") && line.includes(`-- ${transport.ssh.host} `)),
        "tasks went through the product's ssh argv");
    }
    notePhase("verify-second-reload");
    await host.session.reload();
    await delay(300);
    assert.equal(host.completions(watchId).length, 1, "the watch receipt survives another reload");
    assert.deepEqual(host.errors, []);
  } catch (error) {
    console.error("[reload-ssh-first-failure]", JSON.stringify({ phase, error: String(error) }));
    throw error;
  } finally {
    notePhase("shutdown");
    await host.session._extensionRunner.emit({ type: "session_shutdown" });
    notePhase("dispose");
    host.session.dispose();
    notePhase("transport-cleanup");
    transport.cleanup();
    process.env.PATH = originalPath;
    notePhase("complete");
  }
}

function readBgJournal(id) {
  return bgObservations.readFailureState(bgFailures.failurePath(id));
}

function countPolls(transport) {
  return transport.argvLines().filter((line) => line.includes(transport.markerPath)).length;
}

async function followLog(host, id) {
  const pages = [await host.call("bg_task_log", { id, raw: true, max_bytes: 4096 })];
  for (let next = continuation(pages[0]); next; next = continuation(pages.at(-1))) {
    pages.push(await host.call("bg_task_log", { id, raw: true, max_bytes: 4096, cursor: next }));
    assert.ok(pages.length <= 20, "log cursor chain must terminate");
  }
  assert.ok(pages.length >= 3, `expected the 3000-line log to span pages, got ${pages.length}`);
  return pages;
}

test("an SSH watch and SSH task keep their journal, callback receipt, and log cursors across /reload", () =>
  sshScenario(fakeTransport()));

test("live SSH: the same reload scenario against PI_LIVE_SSH_HOST", {
  skip: liveHost ? false : "opt-in: set PI_LIVE_SSH_HOST (see docs/development-and-release.md)",
  timeout: 120_000,
}, () => sshScenario(liveTransport()));
