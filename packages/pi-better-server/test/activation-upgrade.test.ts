import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { acquireMutationStore } from "../src/runtime/mutation-store.ts";
import { DaemonClient } from "../src/client.ts";
import { inspectDaemonOwner } from "../src/daemon-owner.ts";
import { RemoteClientSession } from "../src/remote-client/session.ts";
import { openUpgradeTransport } from "../src/remote-client/upgrade-transport.ts";
import { resolveTarget } from "../src/remote/target.ts";
import { restartLocalServer } from "../src/runtime/restart.ts";
import { hasActivationReservations, readActivationJournal } from "../src/startup/activation.ts";
import { activationArgs } from "../src/startup/commands.ts";
import type { Readiness } from "../src/startup/ensure.ts";
import type { StagedRuntime } from "../src/startup/managed-types.ts";
import { digest, stable } from "../scripts/private-runtime/format.ts";
import { gate, makeEnv, waitFor, type Env } from "./helpers.ts";
import { stageDependencies } from "./support/staged-dependencies.ts";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
function staged(env: Env, seed: string, backgroundResultRecovery?: 1): StagedRuntime {
  const identity = { format: 1 as const, sourceDigest: digest(seed), dependencyLockDigest: digest("test SDK symlink"), piSdkVersion: PI_VERSION,
    nodeVersion: "24.14.1", platform: `${process.platform}-${process.arch}` as "darwin-arm64", protocolVersion: 1, serverVersion: "0.1.0",
    ...(backgroundResultRecovery && { backgroundResultRecovery }) };
  const build = { ...identity, contentId: digest(stable(identity)) };
  const installRoot = join(env.root, "managed");
  const root = join(installRoot, "releases", build.contentId);
  mkdirSync(root, { recursive: true });
  cpSync(join(packageDir, "src"), join(root, "src"), { recursive: true });
  mkdirSync(join(root, "scripts", "private-runtime"), { recursive: true });
  cpSync(join(packageDir, "scripts", "private-runtime", "format.ts"), join(root, "scripts", "private-runtime", "format.ts"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(root, "managed-build.json"), JSON.stringify(build));
  stageDependencies(root);
  mkdirSync(join(root, "node", "bin"), { recursive: true });
  symlinkSync(process.execPath, join(root, "node", "bin", "node"));
  const runtime = { format: 1 as const, root, installRoot, build, node: join(root, "node", "bin", "node"), entrypoint: join(root, "src", "cli.ts"), manifestPath: join(root, "runtime.json") };
  writeFileSync(runtime.manifestPath, JSON.stringify(runtime));
  return runtime;
}
function run(env: Env, runtime: StagedRuntime, args: string[], expectedExit = 0) {
  const childEnv = { ...process.env, ...env.vars, HOME: env.root, PI_SERVER_AGENT: "pi", PI_SERVER_DAEMON_IDLE_MS: "0", PI_SERVER_SESSION_IDLE_MS: "0" };
  delete (childEnv as NodeJS.ProcessEnv).PI_SERVER_COMMAND;
  delete (childEnv as NodeJS.ProcessEnv).PI_SERVER_LAUNCHER;
  const child = spawn(process.execPath, [runtime.entrypoint, ...args], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  return { child, result: once(child, "close").then(([code]) => {
    assert.equal(code, expectedExit, stderr);
    return expectedExit === 0 ? JSON.parse(stdout) : stderr;
  }) };
}
function fixture(t: TestContext) {
  const env = makeEnv();
  t.after(async () => {
    for (const name of ["gated", "create", "observe", "background", "shutdown", "resume"]) gate(env, name).release();
    // Only private test namespace owners are stopped. No production/SSH operation is involved.
    for (const name of ["activation-owner", "daemon-owner"]) {
      const owner = inspectDaemonOwner(env.serverDir, name);
      if (owner.status !== "live") continue;
      try { process.kill(owner.owner.pid, name === "activation-owner" ? "SIGKILL" : "SIGTERM"); } catch { /* exited already */ }
      if (name === "daemon-owner") await waitFor("test daemon release", () => inspectDaemonOwner(env.serverDir).status !== "live");
    }
  });
  return env;
}
async function activate(env: Env, runtime: StagedRuntime, id: string) {
  return run(env, runtime, activationArgs(runtime, env.agentDir, env.serverDir, id)).result;
}

test("real managed CLI activates an empty namespace and ensure reuses exact build identity", { timeout: 30_000 }, async t => {
  const env = fixture(t);
  const runtime = staged(env, "fresh");
  const outcome = await activate(env, runtime, "initial");
  assert.equal(outcome.status, "ready", JSON.stringify(outcome));
  assert.equal(outcome.readiness.hello.build.contentId, runtime.build.contentId);
  const owner = inspectDaemonOwner(env.serverDir);
  assert.equal(owner.status, "live");
  if (owner.status !== "live") throw new Error("missing test daemon");
  assert.equal(outcome.readiness.hello.instanceId, owner.owner.token);
  const ensured = await run(env, runtime, ["ensure", "--desired-runtime", runtime.manifestPath, "--operation-id", "second"]).result;
  assert.equal(ensured.hello.instanceId, owner.owner.token);
  assert.equal(readActivationJournal(env.serverDir)?.phase, "ready");
  assert.equal(existsSync(join(env.root, ".pi", "remote-server.json")), false, "explicit nondefault state does not become the global default");
});

test("installed activation and ordinary restart keep user Node options after an installer preload disappears", { timeout: 30_000 }, async t => {
  const env = fixture(t);
  const runtime = staged(env, "temporary-installer-preload");
  const scratch = join(env.root, ".tmp");
  mkdirSync(scratch);
  const userPreload = join(scratch, "user hook.mjs");
  const loadedLog = join(env.root, "user-hook.log");
  writeFileSync(userPreload, `
    import { appendFileSync } from "node:fs";
    if (process.env.PI_SERVER_INSTALLER_PRELOAD === undefined) {
      appendFileSync(${JSON.stringify(loadedLog)}, String(process.pid) + "\\n");
    }
  `);
  const installPreload = (path: string) => {
    writeFileSync(path, 'import { unlinkSync } from "node:fs"; unlinkSync(new URL(import.meta.url));');
    env.vars.NODE_OPTIONS = `--import=${pathToFileURL(path).href} --no-warnings --import "${userPreload}"`;
  };
  const reserved = join(scratch, "pi-update-use-cached-node-20261207.mjs");
  installPreload(reserved);
  const initial = await run(env, runtime, [...activationArgs(runtime, env.agentDir, env.serverDir, "local-install"), "--installed"]).result;
  assert.equal(initial.status, "ready", existsSync(join(env.serverDir, "activation.log")) ? readFileSync(join(env.serverDir, "activation.log"), "utf8").slice(-2000) : "");
  assert.equal(existsSync(reserved), false);
  const owner = inspectDaemonOwner(env.serverDir);
  assert.ok(owner.status === "live");
  assert.ok(readFileSync(loadedLog, "utf8").split("\n").includes(String(owner.owner.pid)));
  process.kill(owner.owner.pid, "SIGTERM");
  await waitFor("installed guardian to release ownership", () => inspectDaemonOwner(env.serverDir, "guardian-owner").status === "missing");

  const designated = join(env.root, "temporary restart.mjs");
  installPreload(designated);
  env.vars.PI_SERVER_INSTALLER_PRELOAD = pathToFileURL(designated).href;
  const restarted = await run(env, runtime, ["ensure"]).result;
  assert.equal(existsSync(designated), false);
  assert.notEqual(restarted.hello.instanceId, initial.readiness.hello.instanceId);
  const next = inspectDaemonOwner(env.serverDir);
  assert.ok(next.status === "live");
  assert.ok(readFileSync(loadedLog, "utf8").split("\n").includes(String(next.owner.pid)));
});

test("managed connect restarts its proven exited ready owner without losing session history", { timeout: 30_000 }, async t => {
  const env = fixture(t);
  const runtime = staged(env, "restart-ready");
  const initial = await activate(env, runtime, "initial");
  assert.equal(initial.status, "ready");
  const client = await DaemonClient.connect(initial.readiness.socketPath);
  t.after(() => client.close());
  const created = await client.call({ type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
  await client.call({ type: "set_session_name", sessionId: created.sessionId, name: "retained after idle stop" });
  await client.call({ type: "prompt", sessionId: created.sessionId, message: "persist before ordinary recovery" });
  const owner = inspectDaemonOwner(env.serverDir);
  assert.equal(owner.status, "live");
  if (owner.status !== "live") throw new Error("missing isolated daemon owner");
  process.kill(owner.owner.pid, "SIGTERM");
  await waitFor("isolated owner cleanly releases its claim", () => inspectDaemonOwner(env.serverDir).status === "missing");
  const resumed = await run(env, runtime, ["ensure"]).result;
  assert.notEqual(resumed.hello.instanceId, initial.readiness.hello.instanceId);
  assert.equal(resumed.hello.build.contentId, runtime.build.contentId);
  const next = await DaemonClient.connect(resumed.socketPath);
  t.after(() => next.close());
  const listed = (await next.call({ type: "list_sessions" })).data.sessions;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionId, created.sessionId);
  assert.equal(listed[0].name, "retained after idle stop");
  const snapshot = await next.call({ type: "client_snapshot", sessionId: created.sessionId });
  assert.match(JSON.stringify(snapshot.data.messages), /echo:persist before ordinary recovery/);
});

test("explicit restart of an activated server keeps its build and completes under ordinary startup admission", { timeout: 30_000 }, async t => {
  const env = fixture(t);
  const runtime = staged(env, "explicit-restart");
  const initial = await activate(env, runtime, "initial");
  assert.equal(initial.status, "ready", JSON.stringify(initial));
  await restartLocalServer({ serverDir: env.serverDir, agentDir: env.agentDir });
  const next = await DaemonClient.connect(initial.readiness.socketPath);
  t.after(() => next.close());
  assert.notEqual(next.server?.instanceId, initial.readiness.hello.instanceId);
  assert.equal(next.server?.build?.contentId, runtime.build.contentId);
  assert.equal(readActivationJournal(env.serverDir)?.phase, "ready");
});

test("activate waits for coordinator release before reporting ready to restart", { timeout: 30_000 }, async t => {
  const env = fixture(t);
  const runtime = staged(env, "activation-release");
  const live = gate(env, "activation-live"), ambiguous = gate(env, "activation-ambiguous");
  env.vars.NODE_OPTIONS = `--import=${new URL("./fixtures/activation-release-race.mjs", import.meta.url).href}`;
  const activation = run(env, runtime, activationArgs(runtime, env.agentDir, env.serverDir, "initial"));
  void activation.result.catch(() => {});
  const restart = () => restartLocalServer({ serverDir: env.serverDir, agentDir: env.agentDir });
  try {
    for (const [status, boundary] of [["live", live], ["ambiguous", ambiguous]] as const) {
      await waitFor(`${status} coordinator during release`, boundary.started);
      assert.equal(readActivationJournal(env.serverDir)?.phase, "ready");
      assert.equal(inspectDaemonOwner(env.serverDir, "activation-owner").status, status);
      const owner = inspectDaemonOwner(env.serverDir);
      await assert.rejects(restart(), /A server upgrade is in progress/);
      assert.deepEqual(inspectDaemonOwner(env.serverDir), owner);
      const observer = await run(env, runtime, [...activationArgs(runtime, env.agentDir, env.serverDir, "observer"), "--timeout-ms", "100"]).result;
      assert.equal(observer.status, "deferred", `${status} coordinator still owns the release boundary`);
      assert.equal(activation.child.exitCode, null, "the activating CLI must keep waiting for release");
      boundary.release();
    }
  } finally {
    live.release();
    ambiguous.release();
    await activation.result.catch(() => {});
  }
  const initial = await activation.result;
  assert.equal(initial.status, "ready", JSON.stringify(initial));
  assert.equal(inspectDaemonOwner(env.serverDir, "activation-owner").status, "missing");
  const guardian = inspectDaemonOwner(env.serverDir, "guardian-owner");
  assert.equal(guardian.status, "live");
  await restart();
  const next = await DaemonClient.connect(initial.readiness.socketPath);
  t.after(() => next.close());
  const owner = inspectDaemonOwner(env.serverDir);
  assert.ok(owner.status === "live");
  assert.equal(next.server?.instanceId, owner.owner.token);
  assert.notEqual(next.server?.instanceId, initial.readiness.hello.instanceId);
  assert.equal(next.server?.build?.contentId, runtime.build.contentId);
  assert.deepEqual(inspectDaemonOwner(env.serverDir, "guardian-owner"), guardian);
  assert.equal(readActivationJournal(env.serverDir)?.operationId, "initial");
});

test("managed CLI retires a stale legacy activation after owner exit and preserves sessions", { timeout: 30_000 }, async t => {
  const env = fixture(t);
  const before = staged(env, "stale-legacy");
  const after = staged(env, "stale-successor");
  const initial = await activate(env, before, "initial");
  assert.equal(initial.status, "ready");
  const client = await connected(t, env, initial.readiness);
  const created = await client.call({ type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
  const owner = inspectDaemonOwner(env.serverDir);
  assert.equal(owner.status, "live");
  if (owner.status !== "live") throw new Error("missing isolated owner");
  process.kill(owner.owner.pid, "SIGTERM");
  await waitFor("previous owner release", () => inspectDaemonOwner(env.serverDir).status === "missing");
  // Reproduce the durable pre-upgrade format left by an older client on r5.
  writeFileSync(join(env.serverDir, "activation.json"), JSON.stringify({
    version: 1, runtime: before, desiredBuild: before.build, serverDir: env.serverDir, agentDir: env.agentDir,
    operationId: "abandoned", phase: "staged", emptyNamespace: false, previousOwner: owner.owner,
    previousCompatibility: { piSdkVersion: PI_VERSION, protocolVersion: 1 },
    reason: "Legacy or unverified live daemon; staged runtime is pending verified owner exit",
  }));
  writeFileSync(join(env.serverDir, "activation-reservations", "a".repeat(64)), JSON.stringify({
    buildId: before.build.contentId, operationId: "abandoned", baseOperationId: null,
  }));
  const [outcome, coalesced] = await Promise.all([
    activate(env, after, "fresh-request"), activate(env, after, "coalesced-request"),
  ]);
  assert.equal(outcome.status, "ready", JSON.stringify(outcome));
  assert.equal(coalesced.status, "ready", JSON.stringify(coalesced));
  assert.equal(coalesced.readiness.hello.instanceId, outcome.readiness.hello.instanceId);
  assert.equal(outcome.readiness.hello.build.contentId, after.build.contentId);
  const next = await connected(t, env, outcome.readiness);
  assert.deepEqual((await next.call({ type: "list_sessions" })).data.sessions.map((s: any) => s.sessionId), [created.sessionId]);
  assert.equal(reservations(env).length, 0);
});

test("installed candidate supersedes an unreserved cancelled preparation on a verified live daemon", { timeout: 45_000 }, async t => {
  const env = fixture(t);
  const serving = staged(env, "serving"), cancelled = staged(env, "cancelled"), installed = staged(env, "installed");
  const initial = await activate(env, serving, "initial");
  const previous = inspectDaemonOwner(env.serverDir);
  assert.ok(previous.status === "live");
  const path = join(env.serverDir, "activation.json");
  writeFileSync(path, JSON.stringify({ version: 1, phase: "prepared", operationId: "cancelled", serverDir: env.serverDir,
    agentDir: env.agentDir, previousOwner: previous.owner, previousBuild: serving.build, previousRuntime: serving,
    runtime: cancelled, desiredBuild: cancelled.build, emptyNamespace: false, reason: "Activation cancelled before stop commitment" }));
  const outcome = await activate(env, installed, "replace-cancelled");
  assert.notEqual(outcome.code, "activation-conflict");
  const next = await successor(t, env, installed);
  assert.equal(next.client.server!.build!.contentId, installed.build.contentId);
  assert.notEqual(next.client.server!.instanceId, initial.readiness.hello.instanceId);
});

test("local package installs queue behind a busy legacy activation and only the latest queued build activates", { timeout: 60_000 }, async t => {
  const env = fixture(t);
  const serving = staged(env, "serving");
  const pending = staged(env, "pending");
  const skipped = staged(env, "skipped");
  const latest = staged(env, "latest");
  const initial = await run(env, serving, [...activationArgs(serving, env.agentDir, env.serverDir, "initial"), "--installed"]).result;
  const client = await connected(t, env, initial.readiness);
  const { sessionId } = await client.call({ type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
  await client.call({ type: "acquire_control", sessionId });
  const prompt = client.call({ type: "prompt", sessionId, message: "tool gated" });
  await waitFor("active tool", gate(env, "gated").started);
  assert.equal((await activate(env, pending, "legacy-upgrade")).status, "deferred");
  for (const [runtime, id] of [[skipped, "earlier-install"], [latest, "latest-install"]] as const) {
    const queued = await run(env, runtime, [...activationArgs(runtime, env.agentDir, env.serverDir, id), "--installed"]).result;
    assert.equal(queued.status, "deferred");
    assert.equal(queued.operationId, id);
    assert.match(queued.reason, /queued/i);
    assert.equal(readActivationJournal(env.serverDir)?.operationId, "legacy-upgrade");
    assert.equal((await client.call({ type: "client_snapshot", sessionId })).success, true);
  }
  gate(env, "gated").release();
  await prompt;
  const next = await successor(t, env, latest);
  assert.equal(next.journal.previousBuild?.contentId, pending.build.contentId);
  assert.equal(next.journal.operationId, "latest-install");
  assert.equal(reservations(env).length, 0);
});

test("local install reports an abandoned conflict or recovery requirement without claiming it queued", { timeout: 30_000 }, async t => {
  const env = fixture(t);
  const serving = staged(env, "attention");
  const installed = staged(env, "requested");
  await activate(env, serving, "initial");
  const journal = readActivationJournal(env.serverDir)!;
  for (const phase of ["prepared", "recovery-required"] as const) {
    writeFileSync(join(env.serverDir, "activation.json"), JSON.stringify({ ...journal, phase, reason: "existing operation needs attention" }));
    const result = await run(env, installed, [...activationArgs(installed, env.agentDir, env.serverDir, "install"), "--installed"]).result;
    if (phase === "prepared") assert.equal(result.code, "activation-conflict");
    else assert.equal(result.status, "recovery-required");
    assert.equal(readActivationJournal(env.serverDir)?.desiredBuild.contentId, serving.build.contentId);
    assert.equal(reservations(env).length, 0);
  }
});

test("ready activation updates registration atomically while preserving registered directories", { timeout: 30_000 }, async t => {
  const env = fixture(t);
  const runtime = staged(env, "registered-default");
  mkdirSync(join(env.root, ".pi"));
  const registrationPath = join(env.root, ".pi", "remote-server.json");
  const original = { version: 1, agent: "pi", launcher: join(env.root, "old-launcher"), agentDir: env.agentDir, defaultServerDir: env.serverDir };
  writeFileSync(registrationPath, JSON.stringify(original));
  assert.equal((await activate(env, runtime, "registered")).status, "ready");
  const updated = JSON.parse(readFileSync(registrationPath, "utf8"));
  assert.equal(updated.agentDir, original.agentDir);
  assert.equal(updated.defaultServerDir, original.defaultServerDir);
  assert.notEqual(updated.launcher, original.launcher);
  assert.equal(existsSync(updated.launcher), true);
  const child = spawn(updated.launcher, ["runtime", "--agent", "pi"], { env: { ...process.env, HOME: env.root, PI_SERVER_DIR: "", PI_CODING_AGENT_DIR: "", PI_SERVER_COMMAND: "", PI_SERVER_LAUNCHER: "" }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), updated, "published launcher retains the registered agent and default state");
});

test("busy daemon keeps both views usable, then sends restarting events and resumes on one successor", { timeout: 45_000 }, async t => {
  const env = fixture(t);
  const before = staged(env, "before");
  const after = staged(env, "after");
  const initial = await activate(env, before, "initial");
  assert.equal(initial.status, "ready");
  assert.ok(initial.readiness.hello.capabilities.includes("safe-upgrade-v1"), "shared maintenance must be integrated before promising safe restart");
  const a = await DaemonClient.connect(initial.readiness.socketPath);
  const b = await DaemonClient.connect(initial.readiness.socketPath);
  t.after(() => { a.close(); b.close(); });
  const noticesA: any[] = [], noticesB: any[] = [];
  a.onEvent(event => { if ((event.event as { type?: string } | undefined)?.type === "runtime_upgrade") noticesA.push(event); });
  b.onEvent(event => { if ((event.event as { type?: string } | undefined)?.type === "runtime_upgrade") noticesB.push(event); });
  for (const client of [a, b]) await client.call({ type: "hello", protocolVersion: 1, piVersion: PI_VERSION, capabilities: ["runtime-reconnect-v1"] });
  const created = await a.call({ type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
  const sessionId = created.sessionId!;
  await b.call({ type: "subscribe", sessionId });
  await a.call({ type: "acquire_control", sessionId });
  const prompt = a.call({ type: "prompt", sessionId, message: "tool gated" });
  await waitFor("active tool", gate(env, "gated").started);
  const pending = await activate(env, after, "upgrade");
  assert.equal(pending.status, "deferred");
  assert.equal(pending.operationId, "upgrade");
  const { openStore } = await import(new URL("../../operation-coordinator/index.ts", import.meta.url).href);
  const foreground = openStore({ path: join(env.agentDir, "operation-coordinator.sqlite") });
  try {
    foreground.registerOperation({ operationId: "new-during-upgrade", taskId: "new-task",
      launchToken: "new-launch", owner: { kind: "parent-session", sessionId, workspace: env.cwd },
      observer: { kind: "local-supervisor", version: "1" } });
    foreground.recordTerminalOutcome({ operationId: "new-during-upgrade", eventId: "done", outcome: "succeeded",
      owner: { kind: "parent-session", sessionId, workspace: env.cwd }, reason: "fixture work finished" });
  } finally { foreground.close(); }

  assert.equal(hasActivationReservations(readActivationJournal(env.serverDir)!), true, "a deferred caller leaves its request reserved");
  assert.equal((await b.call({ type: "list_sessions" })).data.sessions.length, 1);
  assert.equal((await b.call({ type: "runtime_upgrade_status" })).data.phase, "prepared");
  assert.equal((await b.call({ type: "client_snapshot", sessionId })).success, true);
  assert.equal(inspectDaemonOwner(env.serverDir).status, "live");
  assert.equal(noticesA.length + noticesB.length, 0);
  gate(env, "gated").release();
  await prompt;
  const ready = await waitFor("successor readiness", () => {
    const journal = readActivationJournal(env.serverDir);
    return journal?.phase === "ready" && journal.desiredBuild.contentId === after.build.contentId ? journal : undefined;
  }, 30_000);
  await waitFor("both subscribed views receive restart notice", () => noticesA.length === 1 && noticesB.length === 1);
  assert.equal(noticesA[0].event.operationId, "upgrade");
  assert.equal(noticesB[0].event.buildId, after.build.contentId);
  assert.equal(typeof noticesA[0].generation, "string");
  assert.ok(noticesA[0].seq > 0);
  assert.notEqual(ready.readiness!.hello.instanceId, initial.readiness.hello.instanceId);
  const reconnected = await DaemonClient.connect(ready.readiness!.socketPath);
  t.after(() => reconnected.close());
  assert.deepEqual((await reconnected.call({ type: "list_sessions" })).data.sessions.map((s: any) => s.sessionId), [sessionId]);
  const history = readFileSync(created.data.sessionFile, "utf8");
  assert.match(history, /tool gated/);
  assert.match(history, /toolResult/);
});

async function connected(t: TestContext, env: Env, readiness: Readiness, reconnect = true) {
  const client = await DaemonClient.connect(readiness.socketPath, { hello: { capabilities: reconnect ? ["runtime-reconnect-v1"] : [] } });
  t.after(() => client.close());
  return client;
}

async function successor(t: TestContext, env: Env, runtime: StagedRuntime) {
  const journal = await waitFor("verified successor", () => {
    const journal = readActivationJournal(env.serverDir);
    return journal?.phase === "ready" && journal.desiredBuild.contentId === runtime.build.contentId ? journal : undefined;
  }, 30_000).catch(error => { throw new Error(`${error}\n${readFileSync(join(env.serverDir, "activation.log"), "utf8")}\n${JSON.stringify(readActivationJournal(env.serverDir))}`); });
  const client = await connected(t, env, journal.readiness!);
  const owner = inspectDaemonOwner(env.serverDir);
  assert.equal(owner.status, "live");
  if (owner.status !== "live") throw new Error("successor has no owner");
  assert.equal(client.server!.instanceId, owner.owner.token);
  assert.equal(client.server!.build!.contentId, runtime.build.contentId);
  return { journal, client };
}

async function waiting(env: Env, reason: RegExp) {
  await waitFor(`maintenance deferral ${reason}`, () => reason.test(readFileSync(join(env.serverDir, "activation.log"), "utf8")));
  assert.equal(readActivationJournal(env.serverDir)?.phase, "prepared");
}

function reservations(env: Env) {
  const path = join(env.serverDir, "activation-reservations");
  return existsSync(path) ? readdirSync(path).filter(name => /^[a-f0-9]{64}$/.test(name)) : [];
}

// These are real extension hooks and activity providers in the private agent directory.
// Gates expose the preflight and shutdown awaits without replacing server/SDK code.
function installGates(env: Env) {
  writeFileSync(join(env.agentDir, "extensions", "activation-gates.ts"), `
    import { existsSync, writeFileSync, renameSync } from "node:fs";
    import { join } from "node:path";
    const dir = process.env.PI_FAKE_GATE_DIR;
    const path = name => join(dir, name);
    async function hold(name) {
      // Publish the complete PID before the parent's existence probe can pass.
      const marker = path(name + ".started");
      const next = marker + "." + process.pid + ".next";
      writeFileSync(next, String(process.pid));
      renameSync(next, marker);
      while (!existsSync(path(name + ".release"))) await new Promise(resolve => setTimeout(resolve, 15));
      writeFileSync(path(name + ".finished"), String(process.pid));
    }
    export default function(pi) {
      pi.on("session_start", async () => {
        if (existsSync(path("create.hold"))) await hold("create");
        if (process.env.PI_SERVER_ACTIVATION_ID !== "initial" && existsSync(path("resume.hold"))) await hold("resume");
      });
      pi.registerCommand("observe", { description: "Register a gated activity provider", handler: async args => {
        let samples = 0;
        const delayedSample = Number(args.trim()) || 0;
        pi.events.emit("pi-better-goal:register-provider", {
          id: "activation-test", scope: "session",
          getActivity: async () => {
            samples++;
            if (existsSync(path("observe.hold")) && (!delayedSample || samples === delayedSample)) await hold("observe");
            writeFileSync(path("observe.sampled"), "1");
            return { items: [{ active: !existsSync(path("background.release")) }] };
          }
        });
      }});
    }
  `);
}

async function session(client: DaemonClient, env: Env) {
  const created = await client.call({ type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
  assert.equal(created.success, true);
  await client.call({ type: "acquire_control", sessionId: created.sessionId! });
  await client.call({ type: "prompt", sessionId: created.sessionId!, message: "persist before activation" });
  return created.sessionId!;
}

test("legacy controller defers activation without fencing work, then detaching permits automatic upgrade", { timeout: 45_000 }, async t => {
  const env = fixture(t);
  const before = staged(env, "legacy-before"), after = staged(env, "legacy-after");
  const initial = await activate(env, before, "initial");
  const client = await connected(t, env, initial.readiness, false);
  const sessionId = await session(client, env);
  assert.equal((await activate(env, after, "legacy-upgrade")).status, "deferred");
  await waiting(env, /Waiting for legacy controllers to detach/);
  assert.equal((await client.call({ type: "prompt", sessionId, message: "work while deferred" })).success, true);
  assert.equal(client.server!.instanceId, initial.readiness.hello.instanceId);
  await client.call({ type: "release_control", sessionId });
  const ready = await successor(t, env, after);
  assert.deepEqual((await ready.client.call({ type: "list_sessions" })).data.sessions.map((item: any) => item.sessionId), [sessionId]);
});

test("pending session creation defers activation and finishes before successor adoption", { timeout: 45_000 }, async t => {
  const env = fixture(t);
  installGates(env);
  const before = staged(env, "create-before"), after = staged(env, "create-after");
  const initial = await activate(env, before, "initial");
  const client = await connected(t, env, initial.readiness);
  writeFileSync(join(env.gateDir, "create.hold"), "1");
  const creation = client.call({ type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
  assert.equal((await activate(env, after, "create-upgrade")).status, "deferred");
  await waitFor("pending startup hook", gate(env, "create").started);
  await waiting(env, /Remote session operations are already in progress/);
  assert.equal((await client.call({ type: "list_sessions" })).success, true);
  assert.equal(gate(env, "create").finished(), false);
  gate(env, "create").release();
  const created = await creation;
  assert.equal(created.success, true);
  const ready = await successor(t, env, after);
  assert.deepEqual((await ready.client.call({ type: "list_sessions" })).data.sessions.map((item: any) => item.sessionId), [created.sessionId]);
});

for (const publicationRace of [false, true]) {
  test(`pending dialog stays answerable and its result persists through automatic activation${publicationRace ? " with a concurrent stop publication" : ""}`, { timeout: 45_000 }, async t => {
    const env = fixture(t);
    if (publicationRace) env.vars.NODE_OPTIONS = `--import=${new URL("./fixtures/activation-publication-race.mjs", import.meta.url).href}`;
    const before = staged(env, "dialog-before"), after = staged(env, "dialog-after");
    const client = await connected(t, env, (await activate(env, before, "initial")).readiness);
    const sessionId = await session(client, env);
    const prompt = client.call({ type: "prompt", sessionId, message: "ask upgrade answer" });
    const dialog = await waitFor("pending dialog", async () => (await client.call({ type: "get_state", sessionId })).data.needsInput[0]);
    assert.equal((await activate(env, after, "dialog-upgrade")).status, "deferred");
    await waiting(env, /Wait for remote dialogs to finish/);
    if (publicationRace) await waitFor("worker observes prepared activation", gate(env, "publication").started);
    assert.equal((await client.call({ type: "extension_ui_response", sessionId, requestId: dialog.id, value: "keep this answer" })).success, true);
    assert.equal((await prompt).success, true);
    const ready = await successor(t, env, after);
    const snapshot = await ready.client.call({ type: "client_snapshot", sessionId });
    assert.match(JSON.stringify(snapshot.data.messages), /answer:keep this answer/);
  });
}

for (const legacy of [false, true]) test(`local install replaces a ${legacy ? "legacy" : "current"} daemon during a pending dialog`, { timeout: 45000, skip: legacy && process.platform === "win32" }, async t => {
  const env = fixture(t);
  const before = staged(env, "installed-dialog-before"), after = staged(env, "installed-dialog-after");
  if (legacy) {
    const handshake = join(before.root, "src", "handshake.ts");
    writeFileSync(handshake, readFileSync(handshake, "utf8").replace('"installed-replacement-v1"', '"legacy-test-daemon"'));
  }
  const old = await connected(t, env, (await activate(env, before, "initial")).readiness);
  assert.equal(old.server?.capabilities?.includes("installed-replacement-v1"), !legacy);
  const sessionId = await session(old, env);
  const observation = await import('../../pi-better-subagents/work-observation.ts');
  const originalOwner = { agentDir: env.agentDir, serverDir: env.serverDir, instanceId: old.server!.instanceId! };
  writeFileSync(join(env.agentDir, 'server-registration-v1.json'), JSON.stringify({ version: 1, ...originalOwner }));
  observation.configureWorkObservation(env.agentDir, { cwd: env.cwd, sessionId }, () => {}, originalOwner);
  t.after(() => observation.stopWorkObservation());
  const scope = { cwd: env.cwd, sessionId, limit: 1 };
  assert.equal((await observation.observedList(scope)).instanceId, originalOwner.instanceId);
  const prompt = old.call({ type: "prompt", sessionId, message: "ask upgrade answer" }).catch(() => undefined);
  await waitFor("pending dialog", async () => (await old.call({ type: "get_state", sessionId })).data.needsInput[0]);
  // A previous installer exited before it scheduled the prepared build.
  const prepared = readActivationJournal(env.serverDir)!;
  writeFileSync(join(env.serverDir, "activation.json"), JSON.stringify({ version: 1, phase: "prepared", emptyNamespace: false,
    agentDir: env.agentDir, serverDir: env.serverDir, reservationVersion: 2,
    operationId: "previous-install", desiredBuild: after.build, runtime: after,
    previousBuild: before.build, previousRuntime: before, previousOwner: prepared.candidateOwner }));
  const result = await run(env, after, [...activationArgs(after, env.agentDir, env.serverDir, "replace-dialog"), "--installed"]).result;
  assert.equal(result.status, "ready", JSON.stringify(result));
  const ready = await successor(t, env, after);
  assert.notEqual(ready.client.server?.instanceId, old.server?.instanceId);
  assert.equal((await observation.observedList(scope)).instanceId, ready.client.server!.instanceId);
  const listed = await ready.client.call({ type: "list_sessions" });
  assert.ok(listed.data.sessions.some((item: { sessionId: string }) => item.sessionId === sessionId));
  await prompt;
});

test("missing runner evidence survives activation without blocking it indefinitely", { timeout: 45000 }, async t => {
  const env = fixture(t);
  const before = staged(env, "cleanup-before"), after = staged(env, "cleanup-after");
  const lease = acquireMutationStore(env.agentDir);
  t.after(() => lease.release());
  const owner = { kind: "worker-conversation", sessionId: "worker", workspace: env.cwd };
  const recipient = { kind: "parent-session", sessionId: "parent", workspace: env.cwd };
  // Cross one full shutdown page so a tail of unverified work cannot cause a restart loop.
  for (let i = 0; i < 33; i++) {
    const operationId = `lost-operation-${i}`, launchToken = `lost-token-${i}`;
    const assignmentId = `assignment-${i}`, attemptId = `attempt-${i}`;
    lease.store.registerAssignment({ assignmentId, attemptId, owner, recipient });
    lease.store.registerOperation({ operationId, taskId: `bgs_${String(i).padStart(20, "0")}`, launchToken, owner,
      assignmentAttemptId: attemptId, observer: { kind: "local-supervisor", version: "1" }, supervision: { hostId: "original" } });
    lease.store.handoffResultSupervision({ operationId, expectedHostId: "original", directory: join(env.root, "supervisor"),
      hostId: "server:previous", epoch: "previous",
      capability: { adapter: "background-results-v1", captured: { authorized: true }, current: { authorized: true } } });
    lease.store.publishSupervisedResult({ operationId, epoch: "previous", publication: {
      operationId, eventId: `terminal-${i}`, owner, outcome: "lost", reason: "Runner exited without terminal evidence", evidence: [],
    } });
    lease.store.recordAssignmentOutcome({ assignmentId, revision: 1, owner, recipient, outcome: "succeeded",
      reason: "Done", processUncertain: false, evidence: [], waits: [] });
  }

  await activate(env, before, "initial");
  assert.equal((await activate(env, after, "cleanup-upgrade")).status, "deferred");
  await successor(t, env, after);
  const pending = lease.store.serverAssignmentCleanup(34);
  assert.equal(pending.length, 33);
  for (const { operation } of pending) assert.equal(operation.terminalOutcome, "lost");
});

test("pending background observation and active background work protect the owner without holding admission", { timeout: 45_000 }, async t => {
  const env = fixture(t);
  installGates(env);
  const before = staged(env, "activity-before"), after = staged(env, "activity-after");
  const client = await connected(t, env, (await activate(env, before, "initial")).readiness);
  const sessionId = await session(client, env);
  writeFileSync(join(env.gateDir, "observe.hold"), "1");
  assert.equal((await client.call({ type: "prompt", sessionId, message: "/observe" })).success, true);
  await waitFor("activity observation", gate(env, "observe").started);
  assert.equal((await activate(env, after, "activity-upgrade")).status, "deferred");
  await waiting(env, /Wait for remote activity observation to finish/);
  assert.equal((await client.call({ type: "prompt", sessionId, message: "swallow during observation" })).success, true);
  gate(env, "observe").release();
  await waiting(env, /Wait for remote model, tool, bash, compaction, background work and dialogs/);
  assert.equal((await client.call({ type: "prompt", sessionId, message: "swallow during background work" })).success, true);
  gate(env, "background").release();
  await successor(t, env, after);
});

test("installed compatible upgrade reconnects a session while its durable background task is running", { timeout: 60_000 }, async t => {
  const env = fixture(t);
  env.vars.PI_FAKE_BACKGROUND_TOOLS = "1";
  const settingsPath = join(env.agentDir, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({
    ...JSON.parse(readFileSync(settingsPath, "utf8")),
    extensions: [fileURLToPath(new URL("../../pi-better-background-tasks/src/index.ts", import.meta.url))],
  }));
  const before = staged(env, "durable-task-before", 1), after = staged(env, "durable-task-after", 1);
  const installed = (runtime: StagedRuntime, id: string) =>
    run(env, runtime, [...activationArgs(runtime, env.agentDir, env.serverDir, id), "--installed"]).result;
  const initial = await installed(before, "initial");
  assert.equal(initial.status, "ready", JSON.stringify(initial));
  const old = await connected(t, env, initial.readiness);
  assert.equal(old.server?.build?.contentId, before.build.contentId);
  const created = await old.call({ type: "create_session", cwd: env.cwd, model: { provider: "fake", modelId: "fake-1" } });
  const sessionId = created.sessionId!;
  let replacement: DaemonClient | undefined;
  let disconnected = false;
  const remote = await RemoteClientSession.connect(old, sessionId, {
    reconnectAfterUpgrade: (notice, signal, previousInstanceId) => {
      assert.deepEqual(notice, { operationId: "upgrade-with-task", buildId: after.build.contentId });
      return openUpgradeTransport({ socket: initial.readiness.socketPath, agent: "pi", managedRuntime: true },
        { resolveTarget }, signal, notice.buildId, previousInstanceId);
    },
    onReconnected: client => { replacement = client; },
    onDisconnect: () => { disconnected = true; },
  });
  t.after(() => remote.dispose());

  async function tool(name: string, params: Record<string, unknown>) {
    const prompt = `background fixture ${JSON.stringify({ name, params })}`;
    await remote.prompt(prompt);
    let recentMessages: unknown;
    const result = await waitFor(`settled ${name} result`, async () => {
      const snapshot = (await (replacement ?? old).call({ type: "client_snapshot", sessionId })).data;
      recentMessages = snapshot.messages.slice(-3);
      const input = snapshot.messages.findLastIndex((message: any) => message.role === "user" && message.content?.[0]?.text === prompt);
      const call = snapshot.messages[input + 1]?.content?.find((part: any) => part.type === "toolCall" && part.name === name);
      if (input < 0 || !call || snapshot.state.isStreaming || snapshot.messages.at(-1)?.stopReason !== "stop") return;
      return snapshot.messages.slice(input + 2).find((message: any) => message.role === "toolResult" && message.toolCallId === call.id);
    }, 5_000).catch(error => { throw new Error(`${String(error)}\n${JSON.stringify(recentMessages)}`); });
    assert.equal(result.isError, false, `${name}: ${JSON.stringify(result)}`);
    return result;
  }

  const started = join(env.gateDir, "background.started");
  const released = join(env.gateDir, "background.release");
  const job = `const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(started)}, process.pid + '\\n');
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(released)})) return;
      clearInterval(timer);
      console.log('durable upgrade task completed');
    }, 20);`;
  const launch = await tool("bg_task_spawn", { shell: false, callback: true, timeout_seconds: 45, argv: [process.execPath, "-e", job] });
  const { id: taskId, operationId } = launch.details;
  assert.ok(taskId && operationId, JSON.stringify(launch));
  await waitFor("durable task to start", gate(env, "background").started);
  const execution = readFileSync(started, "utf8");
  assert.match(execution, /^\d+\n$/);
  const { store, release } = acquireMutationStore(env.agentDir);
  t.after(release);
  const operation = store.getOperation(operationId);
  assert.ok(operation, `missing durable operation ${operationId}`);
  assert.equal(operation.taskId, taskId);
  assert.equal(operation.owner.sessionId, sessionId);
  const grant = store.resultSupervision(operationId);
  assert.ok(grant, `missing result supervision grant for ${operationId}`);
  assert.equal(grant.epoch, old.server?.instanceId, "the original daemon supervises the accepted task");
  const taskDir = join(grant.directory, "tasks", taskId);
  const resultPath = join(taskDir, "result.json");
  t.after(async () => {
    await waitFor("fixture runner to finish after gate release", () => existsSync(resultPath), 5_000);
  });
  const waitResult = await tool("wait_for_operations", { task_ids: [taskId], continuation_note: "Interpret the task result after upgrade" });
  const { waitId, generation } = waitResult.details;
  assert.ok(waitId && generation, JSON.stringify(waitResult));
  const waitRef = { waitId, generation };
  assert.equal(store.getWait(waitRef)?.phase, "waiting");

  const previousGeneration = remote.generation;
  // A different assignment has ended, but its published claim must still fence a late writer.
  const worker = { kind: "worker-conversation" as const, sessionId: "prior-worker", workspace: env.cwd };
  const assignmentId = "prior-assignment";
  store.registerAssignment({ assignmentId, owner: worker, recipient: operation.owner });
  store.registerOperation({ operationId: "prior-operation", taskId: "bgs_0123456789abcdef0123", launchToken: "prior-token", owner: worker,
    observer: { kind: "local-supervisor", version: "1" } });
  store.recordTerminalOutcome({ operationId: "prior-operation", eventId: "prior-exit", owner: worker, outcome: "failed", reason: "Exited", evidence: [] });
  const prior = store.registerWait({ owner: worker, origin: { assignmentRef: assignmentId },
    dependencies: [{ operationId: "prior-operation" }], continuationNote: "Inspect result" }).wait;
  const claim = store.claimResume({ waitId: prior.waitId, generation: prior.generation, expectedCancelEpoch: 0,
    lease: { ownerId: "previous-manager" }, reservedCheckpointId: "prior-checkpoint" }).claim;
  store.publishResumeAttempt({ waitId: prior.waitId, generation: prior.generation, claimId: claim.claimId,
    claimToken: claim.claimToken, attemptId: "prior-attempt", launchToken: "prior-launch" });
  store.recordAssignmentOutcome({ assignmentId, owner: worker, recipient: operation.owner, revision: 1, outcome: "failed",
    reason: "Terminal with retained writer fence", processUncertain: true, evidence: [],
    waits: [{ waitId: prior.waitId, generation: prior.generation, cancelEpoch: 0 }] });
  const outcome = await installed(after, "upgrade-with-task");
  assert.ok(["ready", "deferred"].includes(outcome.status), JSON.stringify(outcome));
  const next = await waitFor("automatic reconnection while the task is held", () => {
    assert.equal(disconnected, false, "the client lost the session during activation");
    return replacement;
  }).catch(async error => {
    const status = await old.call({ type: "runtime_upgrade_status" }).then(response => response.data, () => undefined);
    const log = readFileSync(join(env.serverDir, "activation.log"), "utf8");
    const blockers = status?.blockers?.slice(0, 8);
    throw new Error(`${String(error)}\n${JSON.stringify(outcome)}\n${JSON.stringify(blockers)}\n${log.trimEnd().split("\n").slice(-8).join("\n")}`);
  });
  assert.equal(next.server?.build?.contentId, after.build.contentId);
  assert.notEqual(next.server?.instanceId, old.server?.instanceId);
  assert.notEqual(remote.generation, previousGeneration);
  assert.equal(remote.sessionId, sessionId);
  await assert.rejects(old.call({ type: "list_sessions" }), /closed/);
  await waitFor("installed activation to publish the replacement as ready", () => {
    const journal = readActivationJournal(env.serverDir);
    return journal?.phase === "ready" && journal.readiness?.hello.instanceId === next.server?.instanceId;
  });
  const owner = inspectDaemonOwner(env.serverDir);
  assert.equal(owner.status === "live" && owner.owner.token, next.server?.instanceId);
  const stillRunning = store.getOperation(operationId);
  assert.equal(stillRunning?.taskId, taskId);
  assert.equal(stillRunning?.launchToken, operation.launchToken);
  assert.equal(stillRunning?.terminalRevision, 0);
  assert.equal(store.getWait(waitRef)?.phase, "waiting");
  assert.equal(existsSync(resultPath), false);
  assert.equal(existsSync(released), false);
  process.kill(Number(execution.trim()), 0);
  const running = await tool("bg_task_status", { id: taskId });
  assert.match(JSON.stringify(running.content), new RegExp(`${taskId}.*running`, "i"));

  gate(env, "background").release();
  await waitFor("the registered wait to settle", () => store.getWait(waitRef)?.phase === "ready");
  const terminal = store.getOperation(operationId);
  assert.equal(terminal?.terminalOutcome, "succeeded");
  assert.equal(terminal?.terminalRevision, 1);
  const outbox = () => store.listOutbox({ ...waitRef, recipient: operation.owner });
  const delivery = await waitFor("the native session's durable completion receipt", () =>
    outbox().find((event: any) => event.deliveredAt !== null));
  assert.equal(delivery.operationId, operationId);
  assert.equal(delivery.terminalRevision, terminal.terminalRevision);
  const completions = () => remote.sessionManager.getBranch().filter((entry: any) =>
    entry.type === "custom_message" && entry.customType === "background-completion-batch"
    && entry.details?.completionEventIds?.includes(delivery.eventId));
  await waitFor("completion in the reconnected session transcript", () => completions().length);
  const log = await tool("bg_task_log", { id: taskId });
  assert.match(JSON.stringify(log.content), /durable upgrade task completed/);
  const acknowledged = await tool("acknowledge_operation_result", { wait_id: waitId, generation,
    terminal_revisions: { [operationId]: terminal.terminalRevision }, disposition: "continue", note: "Observed successful result after the upgrade" });
  assert.equal(acknowledged.details?.phase, "consumed", JSON.stringify(acknowledged));
  assert.equal(store.getWait(waitRef)?.phase, "consumed");
  assert.equal(outbox().length, 1);
  assert.equal(completions().length, 1);
  const persisted = readFileSync(created.data.sessionFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(persisted.filter(entry => entry.type === "custom_message" && entry.details?.completionEventIds?.includes(delivery.eventId)).length, 1);
  assert.equal(readFileSync(started, "utf8"), execution, "the held command executed once across both daemon builds");
});

test("an upgrade's fresh observation leaves admission open and rechecks work started during that await", { timeout: 45_000 }, async t => {
  const env = fixture(t);
  installGates(env);
  const before = staged(env, "observe-before"), after = staged(env, "observe-after");
  const client = await connected(t, env, (await activate(env, before, "initial")).readiness);
  const sessionId = await session(client, env);
  gate(env, "background").release();
  await client.call({ type: "prompt", sessionId, message: "/observe" });
  await waitFor("initial idle sample", () => existsSync(join(env.gateDir, "observe.sampled")));
  writeFileSync(join(env.gateDir, "observe.hold"), "1");
  assert.equal((await activate(env, after, "observe-upgrade")).status, "deferred");
  await waitFor("fresh upgrade observation", gate(env, "observe").started);
  const work = client.call({ type: "prompt", sessionId, message: "tool gated" });
  await waitFor("work admitted during observation", gate(env, "gated").started);
  gate(env, "observe").release();
  await waiting(env, /Wait for remote model, tool, bash, compaction, background work and dialogs/);
  assert.equal(gate(env, "gated").finished(), false, "the final idle check must preserve newly admitted work");
  gate(env, "gated").release();
  assert.equal((await work).success, true);
  const ready = await successor(t, env, after);
  assert.match(JSON.stringify((await ready.client.call({ type: "client_snapshot", sessionId })).data.messages), /gate:gated/);
});

test("a repeated activity observation during upgrade also leaves admission open", { timeout: 45_000 }, async t => {
  const env = fixture(t);
  installGates(env);
  const before = staged(env, "repeat-observe-before"), after = staged(env, "repeat-observe-after");
  const client = await connected(t, env, (await activate(env, before, "initial")).readiness);
  const sessionId = await session(client, env);
  gate(env, "background").release();
  // The provider can return quickly, then stall on a later sample. Fewer samples
  // are also valid: successful activation need not query it three times.
  await client.call({ type: "prompt", sessionId, message: "/observe 3" });
  await waitFor("initial idle sample", () => existsSync(join(env.gateDir, "observe.sampled")));
  writeFileSync(join(env.gateDir, "observe.hold"), "1");
  const activation = activate(env, after, "repeat-observe-upgrade");
  await waitFor("repeated sample or activation", () => gate(env, "observe").started() || readActivationJournal(env.serverDir)?.desiredBuild.contentId === after.build.contentId && readActivationJournal(env.serverDir)?.phase === "ready");
  if (gate(env, "observe").started()) {
    assert.equal((await client.call({ type: "prompt", sessionId, message: "swallow during repeated observation" })).success, true,
      "an asynchronous activity provider must not hold the idle admission fence");
    gate(env, "observe").release();
  }
  await activation;
  const ready = await successor(t, env, after);
  assert.match(JSON.stringify((await ready.client.call({ type: "client_snapshot", sessionId })).data.messages), /persist before activation/);
});

async function holdCoordinator(t: TestContext, env: Env) {
  mkdirSync(env.serverDir, { recursive: true });
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { claimDaemonOwner } from ${JSON.stringify(new URL("../src/daemon-owner.ts", import.meta.url).href)};
    const release = claimDaemonOwner(${JSON.stringify(env.serverDir)}, "activation-owner");
    process.on("message", () => { release(); process.exit(0); });
    process.send("ready");
  `], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child, "message");
  return async () => { const closed = once(child, "close"); child.send("release"); await closed; };
}

for (const otherCaller of [false, true]) {
  test(`precommit cancellation ${otherCaller ? "preserves a coalesced timeout reservation" : "removes the last reservation without launching"}`, { timeout: 30_000 }, async t => {
    const env = fixture(t);
    const runtime = staged(env, `cancel-${otherCaller}`);
    if (otherCaller) env.vars.NODE_OPTIONS = `--import=${new URL("./fixtures/activation-claim-race.mjs", import.meta.url).href}`;
    const release = await holdCoordinator(t, env);
    if (otherCaller) {
      const timeout = await run(env, runtime, [...activationArgs(runtime, env.agentDir, env.serverDir, "same-operation"), "--timeout-ms", "1"]).result;
      assert.equal(timeout.status, "deferred");
      assert.equal(reservations(env).length, 1);
      await waitFor("timed-out worker retains its contended scratch claim", gate(env, "claim").started);
    }
    const caller = run(env, runtime, activationArgs(runtime, env.agentDir, env.serverDir, "same-operation"), 1);
    await waitFor("observer reservation", () => reservations(env).length === (otherCaller ? 2 : 1));
    caller.child.kill("SIGTERM");
    assert.match(await caller.result, /aborted/);
    assert.equal(reservations(env).length, otherCaller ? 1 : 0);
    await release();
    const worker = await run(env, runtime, ["activation-worker", "--runtime", runtime.manifestPath, "--server-dir", env.serverDir, "--agent-dir", env.agentDir, "--operation-id", "same-operation"]).result;
    if (otherCaller) {
      assert.ok(["ready", "deferred"].includes(worker.status), JSON.stringify(worker));
      await successor(t, env, runtime);
      assert.equal(reservations(env).length, 0);
    } else {
      assert.equal(worker.status, "deferred");
      assert.match(worker.reason, /reservation is no longer present|Activation coordinator already owns this directory/);
      await waitFor("cancelled activation coordinators finish without launching", () => inspectDaemonOwner(env.serverDir, "activation-owner").status !== "live");
      assert.equal(inspectDaemonOwner(env.serverDir).status, "missing");
      assert.equal(readActivationJournal(env.serverDir), undefined);
    }
  });
}

test("caller timeout retains a reservation across the previous ready journal and automatically activates", { timeout: 45_000 }, async t => {
  const env = fixture(t);
  const before = staged(env, "timeout-before"), after = staged(env, "timeout-after");
  const initial = await activate(env, before, "initial");
  const timedOut = await run(env, after, [...activationArgs(after, env.agentDir, env.serverDir, "timeout-upgrade"), "--timeout-ms", "1"]).result;
  assert.equal(timedOut.status, "deferred");
  assert.equal(timedOut.operationId, "timeout-upgrade", "a timeout must identify the requested activation, not the previous ready journal");
  const ready = await successor(t, env, after);
  assert.notEqual(ready.journal.readiness!.hello.instanceId, initial.readiness.hello.instanceId);
});

test("committed activation survives observer cancellation and waits for shutdown owner release before adoption", { timeout: 45_000 }, async t => {
  const env = fixture(t);
  installGates(env);
  const before = staged(env, "shutdown-before"), after = staged(env, "shutdown-after");
  // Delay return from the real shutdown boundary after its work finishes. Owner release
  // is server-owned and must remain later, even when shutdown takes another async turn.
  const preload = join(env.root, "shutdown-gate.mjs");
  writeFileSync(preload, `
    if (process.env.PI_SERVER_RUNTIME_MANIFEST === ${JSON.stringify(before.manifestPath)}) {
      const { SessionRegistry } = await import(${JSON.stringify(pathToFileURL(join(before.root, "src/registry.ts")).href)});
      const { existsSync, writeFileSync } = await import("node:fs");
      const shutdown = SessionRegistry.prototype.shutdown;
      SessionRegistry.prototype.shutdown = async function() {
        writeFileSync(${JSON.stringify(join(env.gateDir, "shutdown.entered"))}, String(process.pid));
        await shutdown.call(this);
        writeFileSync(${JSON.stringify(join(env.gateDir, "shutdown.started"))}, String(process.pid));
        while (!existsSync(${JSON.stringify(join(env.gateDir, "shutdown.release"))})) await new Promise(resolve => setTimeout(resolve, 15));
      };
    }
  `);
  env.vars.NODE_OPTIONS = `--import=${preload}`;
  const initial = await activate(env, before, "initial");
  const client = await connected(t, env, initial.readiness);
  await session(client, env);
  const pending = activate(env, after, "shutdown-upgrade");
  let activationOutcome: unknown;
  void pending.then(value => { activationOutcome = value; }, error => { activationOutcome = String(error); });
  try { await waitFor("old owner shutdown hook", gate(env, "shutdown").started); }
  catch (error) {
    const journal = readActivationJournal(env.serverDir);
    let upgradeBlockers: unknown;
    try {
      const status = await client.call({ type: "runtime_upgrade_status" });
      upgradeBlockers = JSON.stringify(status.data?.blockers?.slice(0, 8) ?? null).slice(0, 4096);
    } catch (capture) { upgradeBlockers = { captureError: String(capture).slice(0, 512) }; }
    throw new Error(`${String(error)}; ${JSON.stringify({ enteredShutdown: existsSync(join(env.gateDir, "shutdown.entered")),
      owner: inspectDaemonOwner(env.serverDir), phase: journal?.phase, reason: journal?.reason, activationOutcome, upgradeBlockers })}`);
  }
  const old = inspectDaemonOwner(env.serverDir);
  assert.equal(old.status, "live");
  if (old.status !== "live") throw new Error("old owner released too early");
  assert.equal(old.owner.token, initial.readiness.hello.instanceId);
  assert.equal(readActivationJournal(env.serverDir)?.phase, "stopping");
  const count = reservations(env).length;
  const observer = run(env, after, activationArgs(after, env.agentDir, env.serverDir, "cancel-after-commit"), 1);
  await waitFor("committed observer reservation", () => reservations(env).length === count + 1);
  observer.child.kill("SIGTERM");
  assert.match(await observer.result, /aborted/);
  assert.equal(readActivationJournal(env.serverDir)?.phase, "stopping");
  assert.deepEqual(inspectDaemonOwner(env.serverDir), old);
  gate(env, "shutdown").release();
  await pending;
  const ready = await successor(t, env, after);
  assert.notEqual(ready.journal.candidateOwner!.token, old.owner.token);
});

test("coordinator recovery preserves the adopted candidate during startup work and reconciles that exact owner", { timeout: 45_000 }, async t => {
  const env = fixture(t);
  installGates(env);
  const before = staged(env, "recovery-before"), after = staged(env, "recovery-after");
  const client = await connected(t, env, (await activate(env, before, "initial")).readiness);
  const sessionId = await session(client, env);
  writeFileSync(join(env.gateDir, "resume.hold"), "1");
  const pending = activate(env, after, "recovery-upgrade");
  await waitFor("adopted startup hook", gate(env, "resume").started);
  const adopted = readActivationJournal(env.serverDir)!;
  assert.equal(adopted.phase, "adopted");
  assert.equal(adopted.candidateOwner!.pid, Number(readFileSync(join(env.gateDir, "resume.started"), "utf8")));
  const coordinator = inspectDaemonOwner(env.serverDir, "activation-owner");
  assert.equal(coordinator.status, "live");
  if (coordinator.status !== "live") throw new Error("coordinator missing");
  process.kill(coordinator.owner.pid, "SIGKILL");
  await waitFor("coordinator exit", () => inspectDaemonOwner(env.serverDir, "activation-owner").status === "dead");
  const args = ["activation-worker", "--runtime", after.manifestPath, "--server-dir", env.serverDir, "--agent-dir", env.agentDir, "--operation-id", "recovery-upgrade"];
  assert.equal((await run(env, after, args).result).status, "recovery-required");
  assert.deepEqual(inspectDaemonOwner(env.serverDir), { status: "live", owner: adopted.candidateOwner });
  assert.equal(gate(env, "resume").finished(), false);
  gate(env, "resume").release();
  await waitFor("candidate listener", () => existsSync(join(env.serverDir, "pi-server.sock")));
  assert.equal((await run(env, after, args).result).status, "ready");
  await pending;
  const ready = await successor(t, env, after);
  assert.deepEqual(ready.journal.candidateOwner, adopted.candidateOwner);
  assert.deepEqual((await ready.client.call({ type: "list_sessions" })).data.sessions.map((item: any) => item.sessionId), [sessionId]);
});
