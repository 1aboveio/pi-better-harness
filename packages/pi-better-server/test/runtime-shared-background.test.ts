import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RuntimeResultSupervision } from "../src/runtime/result-supervision.ts";
import { startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";
import { executionOwnerAbsent, openSharedBackground, sharedResultSupervisionPage, RESULT_OBSERVATION_INTERVAL_MS } from "../src/runtime/shared-background.ts";
import { openStore, SHARED_BACKGROUND_DATABASE } from "../../operation-coordinator/index.ts";
import { createLocalSupervisor, supervisorPaths } from "../../pi-better-background-tasks/src/supervisor/index.ts";
// @ts-expect-error Generated admission identity implementation.
import { readAdmissionStartToken, readProcessStartTokenFresh } from "../src/runtime/domain/background-service/process-identity.domain.mjs";

test("shared ownership distinguishes a replaced PID from a live or ambiguous identity", {
  skip: !["darwin", "linux"].includes(process.platform),
}, () => {
  const start = readAdmissionStartToken(process.pid);
  assert.ok(start);
  const current = { pid: process.pid, instance: "fixture", start };
  assert.equal(executionOwnerAbsent(current), false);
  assert.equal(executionOwnerAbsent({ ...current, start: "different-start-token" }), true);
  assert.equal(executionOwnerAbsent({ ...current, start: "" }), false);
  assert.equal(executionOwnerAbsent(undefined), false);
});

test("shared Embedded requires exact Supervisor opt-in even with saved enabled settings", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 10_000,
}, async () => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-embedded-supervisor-off-")));
  const env = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_SUBAGENT_DURABLE_DIR: process.env.PI_SUBAGENT_DURABLE_DIR,
    PI_BETTER_HARNESS_ENABLE_SUPERVISOR: process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR };
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  let host: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
  try {
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ piBetterHarness: { supervisorMode: {
      enabled: true, scenarios: ["stall-diagnosis"], revision: "saved",
    } } }));
    for (const flag of [undefined, "true"]) {
      if (flag === undefined) delete process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR;
      else process.env.PI_BETTER_HARNESS_ENABLE_SUPERVISOR = flag;
      host = await startSharedEmbeddedBackground(agent, { sharedSubagents: true, ordinarySubagents: true });
      const { capabilities } = await host.client.ready;
      assert.equal(host.supervisorAvailable, false);
      assert.ok(capabilities.includes("runtime-shared-subagent-v1"));
      assert.ok(!capabilities.includes("runtime-supervisor-review-recipient-v1"));
      await assert.rejects(host.client.request("runtime_supervisor_recipient", { action: "attach", events: true }), /Supervisor is disabled/);
      await assert.rejects(host.client.request("console_supervisor_reviews", { payload: { op: "pending" } }), /Supervisor is disabled/);
      await host.stop();
      host = undefined;
    }
  } finally {
    await host?.stop();
    for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(agent, { recursive: true, force: true });
  }
});

test("a second Embedded host starts while an initialized coordinator has a live writer", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 5000,
}, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-embedded-startup-writer-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
  });

  const first = await startSharedEmbeddedBackground(agent);
  await first.client.ready;
  await first.stop();
  const writer = new DatabaseSync(join(first.root, SHARED_BACKGROUND_DATABASE));
  writer.exec("BEGIN IMMEDIATE");
  try {
    const second = await startSharedEmbeddedBackground(agent);
    try {
      const hello = await second.client.ready;
      assert.notEqual(hello.instanceId, first.instanceId);
      assert.equal(second.root, first.root);
    } finally { await second.stop(); }
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

for (const peers of [1, 16, 32]) test(`legacy discovery checks one live owner without writing task hints across ${peers} peers`, t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-recovery-hint-")));
  const durable = process.env.PI_SUBAGENT_DURABLE_DIR;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => { if (durable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = durable; });
  const admitting = openSharedBackground(agent, randomUUID());
  admitting.activate();
  const hosts = Array.from({ length: peers }, () => {
    const shared = openSharedBackground(agent, randomUUID());
    const store = openStore({ path: shared.database, sharedBackground: true });
    const journal = store.backgroundRequests();
    return { shared, store, journal, pages: t.mock.method(store, "activeResultSupervisionPage") };
  });
  t.after(() => {
    for (const host of hosts) host.store.close();
    rmSync(agent, { recursive: true, force: true });
  });
  const { store, journal } = hosts[0]!;
  const owner = { kind: "parent-session", workspace: agent, sessionId: "original" } as const;
  const taskId = "bgs_0123456789abcdefabcd", operationId = "running", token = "token";
  journal.accept(owner.sessionId, operationId, "digest", admitting.owner, { capacity: 4 });
  journal.dispatch(owner.sessionId, operationId, admitting.owner);
  journal.operation(owner.sessionId, operationId, { operationId, taskId, token }, admitting.owner);
  store.registerOperation({ operationId, taskId, launchToken: token, owner,
    observer: { kind: "local-supervisor", version: "1" }, supervision: { hostId: "admitting" } });
  store.handoffResultSupervision({ operationId, expectedHostId: "admitting", hostId: `server:${admitting.owner.instance}`,
    epoch: admitting.owner.instance, directory: admitting.supervisorDirectory,
    capability: { adapter: "background-results-v1", captured: {}, current: {} } });
  journal.finish(owner.sessionId, operationId, { taskId }, admitting.owner);
  const paths = supervisorPaths(admitting.supervisorDirectory, taskId);
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.launch, "{}");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const probes = t.mock.method(process, "kill");
  for (let i = 0; i < 8; i++) {
    for (const host of hosts) assert.deepEqual(sharedResultSupervisionPage(host.shared, host.store, host.journal, 0).eligible, []);
    t.mock.timers.tick(RESULT_OBSERVATION_INTERVAL_MS);
  }
  assert.equal(existsSync(join(paths.dir, "result-observation-v1")), false);
  assert.equal(hosts.reduce((n, host) => n + host.pages.mock.callCount(), 0), 8);
  assert.equal(probes.mock.calls.filter(call => call.arguments[0] === process.pid && call.arguments[1] === 0).length, 8);
  if (peers > 1) {
    const next = hosts[1]!;
    t.mock.timers.tick(5_000);
    sharedResultSupervisionPage(next.shared, next.store, next.journal, 0);
    assert.equal(next.pages.mock.callCount(), 1, "a surviving peer resumes discovery after expiry");
  }
});

test("an idle Embedded host leaves a live foreign result grant with its admitting owner", {
  skip: !["darwin", "linux"].includes(process.platform),
}, async () => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-foreign-result-grant-")));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  const admitting = openSharedBackground(agent, randomUUID());
  admitting.activate();
  const store = openStore({ path: admitting.database, sharedBackground: true });
  const host = await startSharedEmbeddedBackground(agent);
  try {
    const operationId = "foreign-operation", taskId = "bgs_0123456789abcdefabcd", token = "foreign-token";
    const owner = { kind: "parent-session", workspace: agent, sessionId: "foreign-session" } as const;
    const journal = store.backgroundRequests();
    journal.accept(owner.sessionId, "request", "digest", admitting.owner, { capacity: 4 });
    journal.dispatch(owner.sessionId, "request", admitting.owner);
    journal.operation(owner.sessionId, "request", { operationId, taskId, token }, admitting.owner);
    store.registerOperation({ operationId, taskId, launchToken: token, owner,
      observer: { kind: "local-supervisor", version: "1" }, supervision: { hostId: "admitting" } });
    store.handoffResultSupervision({ operationId, expectedHostId: "admitting", hostId: `server:${admitting.owner.instance}`,
      epoch: admitting.owner.instance, directory: admitting.supervisorDirectory,
      capability: { adapter: "background-results-v1", captured: {}, current: {} } });
    journal.finish(owner.sessionId, "request", { taskId }, admitting.owner);

    assert.equal(journal.hasPending(), false);
    assert.equal(journal.hasSharedRecoveryWork(), true, "a running grant still needs recovery after admission returns");
    const paths = supervisorPaths(admitting.supervisorDirectory, taskId);
    const deadline = performance.now() + 5000;
    while (!store.readDiscoveryClaim("background-result-discovery-v1") && performance.now() < deadline) await delay(20);
    assert.ok(store.readDiscoveryClaim("background-result-discovery-v1"));
    assert.equal(existsSync(paths.dir), false, "discovery must not create a missing task directory");
    assert.equal(host.capabilityActivity().resultSupervision.state, "prepared");
    assert.deepEqual(host.mutationMetrics(), { active: 1, leases: 1 });
    assert.equal(store.getOperation(operationId)?.terminalRevision, 0);
  } finally {
    await host.stop();
    store.close();
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (previousDurable === undefined) delete process.env.PI_SUBAGENT_DURABLE_DIR;
    else process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
    rmSync(agent, { recursive: true, force: true });
  }
});

test("shared result recovery respects a live owner and the task fence, then recovers a reused PID", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 15000,
}, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-result-recovery-")));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  const durableOverride = process.env.PI_SUBAGENT_DURABLE_DIR;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => { if (durableOverride !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = durableOverride; });
  const admitting = openSharedBackground(agent, randomUUID());
  admitting.activate();
  const store = openStore({ path: admitting.database, sharedBackground: true });
  const observers: RuntimeResultSupervision[] = [];
  const supervisor = createLocalSupervisor({ directory: admitting.supervisorDirectory });
  let taskId: string | undefined;
  try {
    const operationId = "pre-existing-operation", token = "pre-existing-launch";
    const launched = await supervisor.start({ token, operationId, argv: [process.execPath, "-e", "process.stdout.write('done')"], cwd: agent });
    taskId = launched.taskId;
    const paths = supervisorPaths(admitting.supervisorDirectory, taskId);
    const deadline = Date.now() + 5000;
    while (!existsSync(paths.result) && Date.now() < deadline) await delay(20);
    assert.equal(supervisor.snapshot(taskId)?.status, "succeeded");

    const owner = { kind: "parent-session", workspace: agent, sessionId: "original-session" } as const;
    const journal = store.backgroundRequests();
    journal.accept(owner.sessionId, "request", "digest", admitting.owner, { capacity: 4 });
    journal.dispatch(owner.sessionId, "request", admitting.owner);
    journal.operation(owner.sessionId, "request", { operationId, taskId, token }, admitting.owner);
    const { operation: admitted } = store.registerOperation({ operationId, taskId, launchToken: token, owner, observer: { kind: "local-supervisor", version: "1" },
      supervision: { hostId: "admitting-host" } });
    store.handoffResultSupervision({ operationId, expectedHostId: "admitting-host", hostId: `server:${admitting.owner.instance}`,
      epoch: admitting.owner.instance, directory: admitting.supervisorDirectory,
      capability: { adapter: "background-results-v1", captured: {}, current: {} } });
    journal.finish(owner.sessionId, "request", { taskId }, admitting.owner);

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    for (let index = 0; index < 2; index++) {
      const epoch = randomUUID();
      observers.push(new RuntimeResultSupervision(admitting.root, epoch, undefined, openSharedBackground(agent, epoch)));
    }
    observers[0]!.reconcile(operationId);
    assert.equal(store.getOperation(operationId)?.terminalRevision, 0, "a live admitting owner retains publication authority");

    const db = new DatabaseSync(admitting.database);
    try {
      db.prepare("UPDATE coordinator_state SET value=? WHERE key=?").run(
        JSON.stringify({ ...admitting.owner, start: "replaced-process-start" }), `shared-background-operation-v1:${operationId}`);
    } finally { db.close(); }
    const fence = new DatabaseSync(paths.fenceDb);
    try {
      fence.exec("BEGIN IMMEDIATE");
      for (const observer of observers) observer.reconcile(operationId);
      assert.equal(store.getOperation(operationId)?.terminalRevision, 0, "peers defer while the per-task fence is held");
      assert.ok(observers.every(observer => observer.metrics.inspections === 0));
    } finally { fence.close(); }

    assert.equal(existsSync(join(paths.dir, "result-observation-v1")), false);
    for (const observer of observers) observer.reconcile();
    assert.equal(store.getOperation(operationId)?.terminalRevision, 0, "maintenance respects the next in-memory deadline");
    for (const observer of observers) observer.reconcile(operationId);
    const operation = store.getOperation(operationId);
    assert.equal(operation?.terminalRevision, 1);
    assert.equal(operation.terminalOutcome, "succeeded");
    assert.deepEqual(operation.owner, admitted.owner);
    assert.deepEqual(journal.read(owner.sessionId, "request")?.writerFence, admitting.owner);
    assert.equal(observers.reduce((total, observer) => total + observer.metrics.publications, 0), 1);
  } finally {
    await Promise.all(observers.map(observer => observer.close()));
    t.mock.timers.reset();
    if (taskId) await supervisor.stop(taskId);
    store.close();
  }
});

const faults = [undefined, "before-admission", "accepted", "during-execution", "before-result-commit", "after-stop-file"] as const;

test("a surviving peer delivers a late result after a tokenless runner exceeds the verification window", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 15000,
}, async t => {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-uncertain-result-")));
  const durableOverride = process.env.PI_SUBAGENT_DURABLE_DIR;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => {
    if (durableOverride !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = durableOverride;
    rmSync(agent, { recursive: true, force: true });
  });
  const admitting = openSharedBackground(agent, randomUUID());
  admitting.activate();
  const store = openStore({ path: admitting.database, sharedBackground: true });
  const supervisor = createLocalSupervisor({ directory: admitting.supervisorDirectory });
  let observer: RuntimeResultSupervision | undefined, taskId: string | undefined;
  const release = join(agent, "release");
  const waitForRecord = async (path: string) => {
    const deadline = performance.now() + 5000;
    while (!existsSync(path) && performance.now() < deadline) await delay(20);
    assert.ok(existsSync(path), `Expected runner record ${path}`);
  };
  try {
    const operationId = "uncertain-operation", token = "uncertain-launch";
    const { taskId: launched } = await supervisor.start({ token, operationId, cwd: agent, timeoutSeconds: 10,
      argv: [process.execPath, "-e", "const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync(process.argv[1])) clearInterval(timer); }, 20)", release] });
    taskId = launched;
    const paths = supervisorPaths(admitting.supervisorDirectory, taskId);
    await waitForRecord(paths.command);
    const claim = JSON.parse(readFileSync(paths.claim, "utf8"));
    delete claim.pidStartTime;
    delete claim.linuxStartToken;
    writeFileSync(paths.claim, JSON.stringify(claim));

    const owner = { kind: "parent-session", workspace: agent, sessionId: "original-session" } as const;
    const absentWriter = { ...admitting.owner, start: "replaced-process-start" };
    assert.ok(executionOwnerAbsent(absentWriter));
    const journal = store.backgroundRequests();
    journal.accept(owner.sessionId, "request", "digest", absentWriter, { capacity: 4 });
    journal.dispatch(owner.sessionId, "request", absentWriter);
    journal.operation(owner.sessionId, "request", { operationId, taskId, token }, absentWriter);
    store.registerOperation({ operationId, taskId, launchToken: token, owner, observer: { kind: "local-supervisor", version: "1" },
      supervision: { hostId: "admitting-host" } });
    store.handoffResultSupervision({ operationId, expectedHostId: "admitting-host", hostId: `server:${absentWriter.instance}`,
      epoch: absentWriter.instance, directory: admitting.supervisorDirectory,
      capability: { adapter: "background-results-v1", captured: {}, current: {} } });
    journal.finish(owner.sessionId, "request", { taskId }, absentWriter);
    store.setParentCallbackPending(taskId, true);

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const epoch = randomUUID();
    observer = new RuntimeResultSupervision(admitting.root, epoch, undefined, openSharedBackground(agent, epoch));
    assert.match(String(observer.reason), /start identity/);
    t.mock.timers.tick(31_000);
    observer.reconcile();
    assert.equal(store.getOperation(operationId)?.terminalRevision, 0);
    assert.equal(supervisor.snapshot(taskId)?.status, "running");
    assert.equal(store.claimSharedParentCallbacks(owner, [], epoch).length, 0);

    writeFileSync(release, "");
    await waitForRecord(paths.result);
    assert.equal(supervisor.snapshot(taskId)?.status, "succeeded");
    t.mock.timers.tick(1000);
    observer.reconcile();
    assert.equal(store.getOperation(operationId)?.terminalRevision, 1);
    assert.equal(store.getOperation(operationId)?.terminalOutcome, "succeeded");
    assert.equal(store.claimSharedParentCallbacks({ ...owner, sessionId: "unrelated" }, [], epoch).length, 0);
    const callbacks = store.claimSharedParentCallbacks(owner, [], epoch);
    assert.deepEqual(callbacks.map(record => [record.operationId, record.terminalRevision]), [[operationId, 1]]);
    assert.equal(store.receiptSharedParentCallback(owner, operationId, epoch), true);
    observer.reconcile();
    assert.equal(store.claimSharedParentCallbacks(owner, [], epoch).length, 0);
  } finally {
    await observer?.close();
    t.mock.timers.reset();
    writeFileSync(release, "");
    try { if (taskId) await supervisor.stop(taskId); }
    finally { store.close(); }
  }
});

for (const fault of faults) test(fault ? `shared Background survives Pi exit at ${fault}` : "two Pi processes share one Background launch and verifiable terminal result", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 35000,
}, async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-shared-background-")));
  const agent = join(directory, "agent"), workspace = join(directory, "workspace");
  for (const path of [agent, workspace]) mkdirSync(path, { mode: 0o700 });
  if (!fault) writeFileSync(join(agent, "settings.json"), JSON.stringify({ piBetterHarness: { supervisorMode: {
    enabled: true, scenarios: ["delivery-drift"], scope: "all",
  } } }), { mode: 0o600 });
  const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");
  const extension = fileURLToPath(new URL("./support/shared-embedded-fixture.ts", import.meta.url));
  const participants = ["first", "second"];
  const processes: { child: ChildProcess; exited: Promise<string | null> }[] = [];
  const pathFor = (name: string, stage: string) => join(directory, `${name}.${stage}.json`);
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const signal = (stage: string) => writeFileSync(join(directory, stage), "", { flag: "wx" });
  const admissionTrace = (label: string) => label === "both admissions and the command"
    ? participants.map(name => {
      const path = join(directory, `${name}.admission-sqlite.jsonl`);
      return existsSync(path) ? `\n${name} SQLite transactions:\n${readFileSync(path, "utf8")}` : "";
    }).join("") : "";
  const until = async (label: string, check: () => boolean) => {
    const deadline = Date.now() + 12000;
    while (!check()) {
      for (const name of participants) if (existsSync(pathFor(name, "failure"))) {
        const failure = read(pathFor(name, "failure"));
        const log = readFileSync(join(directory, `${name}.log`), "utf8").slice(-4096);
        throw new Error(`${name} while waiting for ${label}: ${JSON.stringify(failure)}\n${log}${admissionTrace(label)}`);
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label} in ${directory}${admissionTrace(label)}`);
      await delay(20);
    }
  };
  let passed = false;
  const waitForStartup = fault === "before-result-commit" || fault === "accepted" || fault === "after-stop-file";
  try {
    for (const name of participants) {
      const log = openSync(join(directory, `${name}.log`), "w", 0o600);
      try {
        const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "--no-extensions", "-e", extension], {
          cwd: workspace, stdio: ["pipe", log, log], env: { PATH: process.env.PATH, HOME: directory,
            TMPDIR: directory, TMP: directory, TEMP: directory, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1",
            SHARED_BACKGROUND_FIXTURE: directory, SHARED_BACKGROUND_PARTICIPANT: name,
            ...(waitForStartup && name === "second" ? { SHARED_BACKGROUND_WAIT_FOR_START: "1" } : {}),
            ...(fault === "accepted" && name === "second" ? { SHARED_BACKGROUND_VERIFY_RETIREMENT: "1" } : {}),
            ...(!fault ? { SHARED_BACKGROUND_CALLBACKS: "1", PI_BETTER_HARNESS_ENABLE_SUPERVISOR: "1" } : {}),
            ...(fault ? { SHARED_BACKGROUND_RACE: `race-${name}` } : {}),
            ...(fault && name === "first" ? { SHARED_BACKGROUND_FAULT: fault } : {}),
            ...(fault === "after-stop-file" && name === "second" ? { SHARED_BACKGROUND_RECOVER_STOP: "1" } : {}),
          },
        });
        processes.push({ child, exited: new Promise((resolve, reject) => { child.once("exit", (_code, signal) => resolve(signal)); child.once("error", reject); }) });
      } finally { closeSync(log); }
    }
    const initiallyReady = waitForStartup ? ["first"] : participants;
    await until("initial Pi hosts", () => initiallyReady.every(name => existsSync(pathFor(name, "ready"))));
    const hosts = initiallyReady.map(name => read(pathFor(name, "ready")));
    hosts.forEach((host, index) => assert.equal(host.pid, processes[index]!.child.pid));
    assert.ok(hosts.every(host => host.pid === host.hostPid && host.root === hosts[0].root));
    if (!waitForStartup) assert.notEqual(hosts[0].instance, hosts[1].instance);
    if (fault) {
      signal("race-first");
      if (["during-execution", "before-result-commit", "after-stop-file"].includes(fault)) {
        await until("original worker command", () => existsSync(join(directory, "executions")) && existsSync(pathFor("first", "admission")));
      }
      if (fault === "during-execution") assert.equal(processes[0]!.child.kill("SIGKILL"), true);
      else {
        if (fault === "before-result-commit") signal("finish");
        if (fault === "after-stop-file") signal("stop");
        await until("fault marker", () => existsSync(pathFor("first", "fault")));
        assert.equal(read(pathFor("first", "fault")), fault);
      }
      assert.equal(await processes[0]!.exited, "SIGKILL");
      const database = new DatabaseSync(join(hosts[0].root, SHARED_BACKGROUND_DATABASE), { readOnly: true });
      try {
        const requestQuery = database.prepare("SELECT value FROM coordinator_state WHERE key GLOB 'background-request-v1:*'");
        const operationQuery = database.prepare("SELECT operation_id, terminal_revision, terminal_outcome FROM operations");
        const earlier = requestQuery.get();
        const startOperation = operationQuery.get();
        if (fault === "before-admission") assert.equal(earlier, undefined);
        if (fault === "accepted") {
          const accepted = JSON.parse(String(earlier?.value));
          assert.equal(accepted.state, "accepted");
          assert.equal(accepted.writerFence.pid, hosts[0].pid);
          assert.equal(startOperation, undefined);
        }
        if (fault === "before-result-commit") assert.equal(startOperation?.terminal_revision, 0);
        if (fault === "after-stop-file") {
          const beforeStop = database.prepare("SELECT result_json FROM task_cancellation_requests").get();
          assert.equal(beforeStop?.result_json, null);
        }
        if (waitForStartup) {
          signal("start-second");
          await until("replacement Pi startup", () => existsSync(pathFor("second", "ready")));
          hosts.push(read(pathFor("second", "ready")));
          assert.notEqual(hosts[0].instance, hosts[1].instance);
        }
        if (fault === "after-stop-file") {
          const receipt = database.prepare("SELECT result_json FROM task_cancellation_requests WHERE operation_id=?");
          await until("cancelled receipt before a replacement tool call", () =>
            JSON.parse(String(receipt.get(startOperation!.operation_id!)?.result_json))?.status === "cancelled");
        }
        if (fault === "during-execution") signal("finish");
        if (fault === "during-execution" || fault === "before-result-commit") {
          await until("durable recovery before a replacement tool call", () => operationQuery.get()?.terminal_revision === 1);
          assert.equal(operationQuery.get()?.terminal_outcome, "succeeded");
          assert.equal(existsSync(pathFor("second", "admission")), false);
        }
        if (fault === "accepted") {
          const recovered = () => JSON.parse(String(requestQuery.get()?.value));
          await until("reservation recovery before a replacement tool call", () => recovered().state === "returned");
          assert.equal(recovered().result.details.status, "not_launched");
          assert.equal(existsSync(pathFor("second", "admission")), false);
        }
        signal("race-second");
        await until("replacement admission", () => existsSync(pathFor("second", "admission")));
        const { result } = read(pathFor("second", "admission"));
        if (!existsSync(join(directory, "finish")) && fault !== "after-stop-file") signal("finish");
        signal("inspect");
        await until("replacement result", () => existsSync(pathFor("second", "result")));
        const recovered = read(pathFor("second", "result"));
        assert.deepEqual(recovered.expected, result);
        assert.equal(requestQuery.all().length, 1);
        if (fault === "accepted") {
          assert.equal(result.details.status, "not_launched");
          assert.equal(existsSync(join(directory, "executions")), false);
          assert.equal(operationQuery.get(), undefined);
        } else {
          if (startOperation) assert.equal(result.details.operationId, startOperation.operation_id);
          const outcome = fault === "after-stop-file" ? "cancelled" : "succeeded";
          await until("reconciled terminal revision", () => operationQuery.get()?.terminal_revision === 1);
          assert.equal(operationQuery.get()?.terminal_outcome, outcome);
          assert.equal(recovered.terminal.status, outcome);
          assert.equal(readFileSync(join(directory, "executions"), "utf8").trim().split("\n").length, 1);
          if (fault === "after-stop-file") {
            assert.match(JSON.stringify(recovered.stop), /cancelled/i);
            const [stop] = database.prepare("SELECT result_json FROM task_cancellation_requests").all();
            assert.deepEqual(JSON.parse(String(stop?.result_json)), { status: "cancelled", terminal: true });
          }
        }
        t.diagnostic(JSON.stringify({ fault, previousPid: hosts[0].pid, replacementPid: hosts[1].pid, operation: operationQuery.get(), receipt: result.details?.status ?? result.details?.operationId }));
      } finally { database.close(); }
      signal("exit");
      await until("replacement runtime to close", () => existsSync(pathFor("second", "closed")));
      if (fault === "accepted") {
        const idle = read(pathFor("second", "retired"));
        assert.equal(idle.activity, "prepared");
        assert.deepEqual(idle.mutations, { active: 1, leases: 1 });
        assert.equal(idle.reopened.details.status, "not_launched");
      }
      passed = true;
      return;
    }
    signal("race");
    await until("both admissions and the command", () => participants.every(name => existsSync(pathFor(name, "admission"))) && existsSync(join(directory, "executions")));
    const admissions = participants.map(name => read(pathFor(name, "admission")));
    const expected = admissions.find(({ result }) => result.details?.operationId)?.result;
    assert.ok(expected, JSON.stringify(admissions));
    const { id, operationId } = expected.details;
    const database = new DatabaseSync(join(hosts[0].root, SHARED_BACKGROUND_DATABASE), { readOnly: true });
    try {
      const [request] = database.prepare("SELECT value FROM coordinator_state WHERE key GLOB 'background-request-v1:*'").all().map(row => JSON.parse(String(row.value)));
      assert.equal(database.prepare("SELECT count(*) AS count FROM operations").get()?.count, 1);
      assert.equal(database.prepare("SELECT count(*) AS count FROM coordinator_state WHERE key GLOB 'background-request-v1:*'").get()?.count, 1);
      assert.deepEqual(request.result, expected);
      const { token } = request.operations[0];
      assert.deepEqual(request.operations, [{ taskId: id, operationId, token }]);
      assert.ok(hosts.some(host => host.pid === request.writerFence.pid && host.instance === request.writerFence.instance));
      const task = join(hosts[0].root, "supervisor", "tasks", id);
      const claim = read(join(task, "claim.json"));
      assert.equal(claim.token, token);
      assert.ok(claim.pidStartTime);
      assert.equal(readProcessStartTokenFresh(claim.pid), claim.pidStartTime);
      assert.equal(readFileSync(join(directory, "executions"), "utf8").trim().split("\n").length, 1);
      // A peer can still hold a prior runtime's rebuildable inbox; exact
      // reads must use this worker's index and the shared coordinator only.
      const previousRepair = join(hosts[0].root, "runtime-read-repair");
      mkdirSync(previousRepair, { recursive: true, mode: 0o700 });
      const inboxLock = new DatabaseSync(join(previousRepair, "background.sqlite"));
      try {
        inboxLock.exec("BEGIN EXCLUSIVE");
        signal("finish");
        signal("inspect");
        await until("both terminal views", () => participants.every(name => existsSync(pathFor(name, "result"))));
      } finally { inboxLock.close(); }
      const results = participants.map(name => read(pathFor(name, "result")));
      for (const result of results) {
        assert.deepEqual(result.expected, expected);
        assert.equal(result.terminal?.status, "succeeded", JSON.stringify(result));
        assert.equal(result.mutations.active, 1);
      }
      const terminalQuery = database.prepare("SELECT terminal_revision, terminal_outcome FROM operations WHERE operation_id=?");
      await until("durable terminal revision", () => terminalQuery.get(operationId)?.terminal_revision === 1);
      const operation = terminalQuery.get(operationId);
      assert.equal(operation?.terminal_revision, 1);
      assert.equal(operation?.terminal_outcome, "succeeded");
      assert.equal(readFileSync(join(directory, "executions"), "utf8").trim().split("\n").length, 1);
      // Hold the lock through the bounded refusal, then issue a fresh poll
      // after unlocking. Readiness markers cannot time a peer's retry window.
      const notificationLock = new DatabaseSync(join(hosts[0].root, SHARED_BACKGROUND_DATABASE));
      const callbackState = database.prepare("SELECT value FROM coordinator_state WHERE key=?");
      const callbackKey = `shared-background-callback-v1:${operationId}`;
      const pending = database.prepare("SELECT 1 FROM background_parent_callbacks WHERE operation_id=?");
      let claimant: number;
      try {
        notificationLock.exec("BEGIN IMMEDIATE");
        signal("notify");
        await until("both notification refusals", () => participants.every(name => existsSync(pathFor(name, "notification-busy"))));
        const claimBusyMs = participants.map(name => read(pathFor(name, "notification-busy")).elapsedMs);
        assert.ok(claimBusyMs.every(ms => ms >= 1000), JSON.stringify(claimBusyMs));
        assert.equal(callbackState.get(callbackKey), undefined);
        assert.ok(pending.get(operationId));
        notificationLock.exec("COMMIT");
        signal("notify-unlocked");

        await until("both notification claims", () => participants.every(name => existsSync(pathFor(name, "notification-claim"))));
        const counts = participants.map(name => read(pathFor(name, "notification-claim")).count);
        claimant = counts.indexOf(1);
        assert.ok(claimant !== -1 && counts[1 - claimant] === 0, JSON.stringify(counts));
        const handoff = { writer: hosts[claimant].instance, terminalRevision: 1, state: "handoff-unknown",
          owner: { instance: hosts[claimant].instance, pid: hosts[claimant].pid, start: readAdmissionStartToken(hosts[claimant].pid) } };
        assert.deepEqual(JSON.parse(String(callbackState.get(callbackKey)?.value)), handoff);
        assert.ok(pending.get(operationId));

        notificationLock.exec("BEGIN IMMEDIATE");
        signal("notify-receipt");
        const refusedReceipt = pathFor(participants[claimant]!, "receipt-busy");
        await until("notification receipt refusal", () => existsSync(refusedReceipt));
        const receiptBusyMs = read(refusedReceipt).elapsedMs;
        assert.ok(receiptBusyMs >= 1000, String(receiptBusyMs));
        t.diagnostic(JSON.stringify({ claimBusyMs, receiptBusyMs, claimant: participants[claimant] }));
        assert.deepEqual(JSON.parse(String(callbackState.get(callbackKey)?.value)), handoff);
        notificationLock.exec("COMMIT");
        signal("receipt-unlocked");
      } finally { notificationLock.close(); }
      await until("terminal notification receipts", () => participants.every(name => existsSync(pathFor(name, "notification"))));
      const notifications = participants.map(name => read(pathFor(name, "notification")));
      const claimed = notifications.flatMap(item => item.delivery.deliveries);
      assert.equal(claimed.length, 1);
      assert.equal(claimed[0].receiptId, `background-terminal:${operationId}`);
      assert.equal(notifications[claimant].ack.receipted, true);
      assert.equal(notifications[1 - claimant].ack.receipted, false);
      assert.ok(notifications.every(item => item.foreign.deliveries.length === 0 && item.repeated.deliveries.length === 0));
      assert.equal(JSON.parse(String(callbackState.get(callbackKey)?.value)).state, "delivered");
      assert.equal(pending.get(operationId), undefined);
      await until("both Supervisor recipient attachments", () => participants.every(name => existsSync(pathFor(name, "recipient"))));
      const store = openStore({ path: join(hosts[0].root, SHARED_BACKGROUND_DATABASE), sharedBackground: true });
      try {
        const reviews = store.supervisorReviews();
        const current = { outcomeRevision: "fixture-outcome", evidenceRevision: "fixture-evidence" };
        const { record: review } = reviews.recordReview({ owner: { kind: "parent-session", workspace, sessionId: "cooperating-session", branchId: "steering-branch" },
          scenario: "delivery-drift", subject: "fixture/task", outcomeRevision: current.outcomeRevision,
          evidence: { revision: current.evidenceRevision, capturedAt: Date.now(), summary: "Fixture evidence", links: [] },
          reason: "Fixture review", originalText: "Inspect the fixture result.", verification: "Read terminal revision 1." });
        reviews.decide(review, { action: "confirm", expectedReviewRevision: review.revision, expectedEvidenceRevision: current.evidenceRevision, current });
        signal("steer");
        await until("both steering responses", () => participants.every(name => existsSync(pathFor(name, "steering"))));
        assert.equal(participants.filter(name => read(pathFor(name, "steering")).status === "claimed").length, 1);
        const entry = read(join(directory, "steering-entry.json"));
        const delivered = reviews.get(review)?.delivery;
        assert.equal(delivered?.attempts, 1);
        assert.equal(delivered?.approvedText, entry.text);
        assert.equal(delivered?.receipt?.entryId, entry.entryId);
      } finally { store.close(); }
      t.diagnostic(JSON.stringify({ hosts, admissionsMs: admissions.map(item => item.ms), operationId, taskId: id, worker: claim.pid,
        command: Number(readFileSync(join(directory, "executions"), "utf8")), readMetrics: results.map(({ queryCount, sqlite, indexConnections, mutations }) => ({ queryCount, sqlite, indexConnections, mutations })) }));
    } finally { database.close(); }
    signal("exit");
    await until("both local runtimes to close", () => participants.every(name => existsSync(pathFor(name, "closed"))));
    for (const name of participants) assert.equal(existsSync(pathFor(name, "cleanup")), false);
    passed = true;
  } finally {
    if (!existsSync(join(directory, "finish"))) signal("finish");
    if (!existsSync(join(directory, "exit"))) signal("exit");
    for (const { child } of processes) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdin?.destroy();
    }
    await Promise.allSettled(processes.map(process => process.exited));
    if (passed) rmSync(directory, { recursive: true, force: true });
    else t.diagnostic(`Retained owned fixture evidence in ${directory}`);
  }
});
