import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { openStore, SHARED_BACKGROUND_DATABASE } from "../../operation-coordinator/index.ts";
import { continuationModels, startContinuationModel } from "./support/subagent-offline-model.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";

test("real Embedded foregrounds share an exact Subagent attempt, control and aggregate capacity", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 55000,
}, async t => {
  const installedRoot = process.env.SHARED_SUBAGENT_UPDATE_ROOT;
  const installedPi = process.env.SHARED_SUBAGENT_INSTALLED_PI;
  const sdkHost = process.env.SHARED_SUBAGENT_SDK_HOST;
  const alternatePi = process.env.SHARED_SUBAGENT_ALTERNATE_PI;
  const foregroundSdkMain = realpathSync(installedPi
    ? join(dirname(installedPi), "../@earendil-works/pi-coding-agent/dist/main.js")
    : sdkHost ? join(sdkHost, "dist/main.js")
      : fileURLToPath(new URL("./main.js", import.meta.resolve("@earendil-works/pi-coding-agent"))));
  const reportPath = process.env.SHARED_SUBAGENT_REPORT;
  const startedAt = performance.now();
  const stageMs: Record<string, number> = {};
  const report: Record<string, unknown> = { status: "started", platform: process.platform, arch: process.arch, node: process.version };
  const saveReport = (stage: string, fields: Record<string, unknown> = {}) => {
    stageMs[stage] = Math.round(performance.now() - startedAt);
    Object.assign(report, fields, { stage, stageMs });
    if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
  };
  saveReport("startup");
  const directory = realpathSync(mkdtempSync(join(installedRoot ?? tmpdir(), "pi-shared-subagent-")));
  const agent = join(installedRoot ?? directory, "agent"), workspace = join(directory, "workspace");
  if (!installedRoot) mkdirSync(agent, { mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  const requests: string[] = [];
  const bgRelease = join(directory, "release-background");
  const model = await startContinuationModel(directory, prompt => requests.push(prompt));
  const children: ReturnType<typeof foreground>[] = [];
  const workerPids = new Set<number>();
  let passed = false;
  t.after(async () => {
    writeFileSync(bgRelease, "");
    const kill = (pid: number, group = false) => {
      try { process.kill(group ? -pid : pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    };
    for (const child of children) if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill("SIGKILL");
    for (const pid of workerPids) kill(pid, true);
    await Promise.all(children.map(child => child.exit));
    await model.close();
    if (passed && !installedRoot) rmSync(directory, { recursive: true, force: true });
    else t.diagnostic(`Fixture evidence retained in ${directory}`);
  });
  writeFileSync(join(agent, "models.json"), JSON.stringify(continuationModels(model.baseUrl)), { mode: 0o600 });
  const probe = fileURLToPath(new URL("./support/shared-subagent-foreground.ts", import.meta.url));
  const sourceCli = fileURLToPath(new URL("./support/shared-subagent-source-cli.mjs", import.meta.url));
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  const session = SessionManager.create(workspace, directory);
  const firstEntry = session.appendMessage({ role: "user", content: "Fixture session", timestamp: Date.now() });
  session.appendMessage({ role: "assistant", content: [{ type: "text", text: "Ready" }], api: "openai-completions",
    provider: "test", model: "model", stopReason: "stop", timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  session.appendThinkingLevelChange("off");
  const sessionFile = session.getSessionFile()!;
  const foreignFile = join(directory, "sibling.jsonl");
  copyFileSync(sessionFile, foreignFile);
  const foreignBranch = SessionManager.open(foreignFile);
  foreignBranch.branch(firstEntry);
  foreignBranch.appendCustomEntry("fixture-sibling-branch", {});
  const advancedFile = join(directory, "advanced.jsonl");
  copyFileSync(sessionFile, advancedFile);
  SessionManager.open(advancedFile).appendMessage({ role: "user", content: "Continue on the same branch", timestamp: Date.now() });
  async function until<T>(label: string, lookup: () => T | undefined): Promise<T> {
    const deadline = Date.now() + 8500;
    while (Date.now() < deadline) {
      const value = lookup();
      if (value !== undefined) return value;
      await delay(25);
    }
    throw new Error(`${label}. See ${directory}`);
  }
  function foreground(name: string, currentSession = sessionFile) {
    const log = openSync(join(directory, `${name}.log`), "w", 0o600);
    const file = (suffix: string) => join(directory, `${name}.${suffix}.json`);
    let sequence = 0;
    const args = ["--mode", "rpc", "--session", currentSession, "--no-extensions"];
    if (installedPi || sdkHost) args.push("-e", probe);
    const child = spawn(installedPi ?? process.execPath, installedPi ? args : ["--import", import.meta.resolve("tsx"), sourceCli, ...args], {
      cwd: workspace, stdio: ["pipe", log, log], env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory,
        PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", SHARED_SUBAGENT_FIXTURE: directory, SHARED_SUBAGENT_HOST: name,
        ...(alternatePi && { PI_PACKAGE_DIR: alternatePi }),
        ...(sdkHost && { SHARED_SUBAGENT_SDK_HOST: sdkHost }),
        ...(installedPi && { SHARED_SUBAGENT_INSTALLED: "1" }) },
    });
    closeSync(log);
    const exit = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
    const send = (command: object) => {
      const number = ++sequence;
      const path = file(`request-${number}`);
      writeFileSync(`${path}.tmp`, JSON.stringify(command));
      renameSync(`${path}.tmp`, path);
      return number;
    };
    const result = (suffix: string) => until(`${name} ${suffix}`, () => {
      if (existsSync(file("failure"))) throw new Error(readFileSync(file("failure"), "utf8"));
      if (existsSync(file(suffix))) return read(file(suffix));
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`${name} exited waiting for ${suffix} (${child.exitCode ?? child.signalCode})\n${readFileSync(join(directory, `${name}.log`), "utf8").slice(-4000)}`);
      }
    }).catch(error => {
      const startup = file("startup");
      const phase = existsSync(startup) ? readFileSync(startup, "utf8") : "session_start not reached";
      throw new Error(`${error.message}\nLast startup phases: ${phase}\n${readFileSync(join(directory, `${name}.log`), "utf8").slice(-2000)}`, { cause: error });
    });
    return { process: child, exit, ready: result("ready"), send,
      async call(command: object) { return result(`reply-${send(command)}`); } };
  }
  const first = foreground("first"), second = foreground("second");
  children.push(first, second);
  const [a, b] = await Promise.all([first.ready, second.ready]);
  assert.equal(a.pid, first.process.pid);
  assert.equal(b.pid, second.process.pid);
  assert.notEqual(a.instance, b.instance);
  assert.equal(a.root, b.root);
  assert.equal(a.sessionId, session.getSessionId());
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(a.branchId, b.branchId);
  if (alternatePi) {
    assert.equal(a.piPackageDir, alternatePi, "the SDK still honors its package-directory override");
    const alternateMain = realpathSync(join(alternatePi, "dist/main.js"));
    assert.notEqual(foregroundSdkMain, alternateMain, "the foreground and alternate installations must be separate");
    const foregroundVersion = read(join(dirname(foregroundSdkMain), "../package.json")).version;
    const alternateVersion = read(join(alternatePi, "package.json")).version;
    saveReport("alternate-sdk-verified", { sdkOverride: { packageDirectory: alternatePi, alternateMain, foregroundSdkMain, foregroundVersion, alternateVersion } });
  }
  t.diagnostic(JSON.stringify({ startupMs: [a.startupMs, b.startupMs] }));
  saveReport("foregrounds-ready", { foregrounds: [a, b] });
  const path = join(a.root, SHARED_BACKGROUND_DATABASE);
  const database = new DatabaseSync(path, { readOnly: true });
  t.after(() => database.close());
  const coordinator = openStore({ path, sharedBackground: true });
  t.after(() => coordinator.close());
  const bg = coordinator.backgroundRequests();
  const operation = (id: string) => database.prepare("SELECT data,outcome FROM shared_subagent_attempts_v1 WHERE id=?").get(id);
  const count = () => database.prepare("SELECT COUNT(*) AS count FROM shared_background_active").get()!.count;
  const launch = (key: string, prompt = key) => ({ key, tool: "subagent_spawn",
    params: { prompt, model: "test/model", clean: true, callback: false, tools: "read", skills: [], isolation: false } });
  const control = (tool: string, id: string) => ({ tool, key: tool, params: { id } });

  const held = "held-shared-worker";
  const digest = createHash("sha256").update(held).digest("hex");
  writeFileSync(join(directory, `control-${digest}.json`), JSON.stringify({ holdForForegroundExit: true }));
  const admissionLock = new DatabaseSync(path);
  try {
    admissionLock.exec("BEGIN IMMEDIATE");
    const refused = await first.call(launch("race", held));
    assert.equal(refused.isError, true, JSON.stringify(refused));
    assert.deepEqual(refused.details, { status: "not_accepted", code: "store-busy" });
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM shared_subagent_intents_v1").get()?.count, 0);
    assert.equal(count(), 0);
    assert.equal(requests.length, 0);
  } finally { admissionLock.close(); }
  const raced = await Promise.all([first.call(launch("race", held)), second.call(launch("race", held))]);
  const id = raced.find(receipt => receipt.details?.launched)?.details.runId;
  assert.ok(id, JSON.stringify(raced));
  for (const receipt of raced) {
    if (receipt.details?.launched) assert.equal(receipt.details.runId, id);
    else if (receipt.details?.status === "not_accepted") {
      assert.equal(receipt.isError, true);
      assert.deepEqual(receipt.details, { status: "not_accepted", code: "store-busy" });
    } else assert.equal(receipt.details?.status, "outcome_unknown", JSON.stringify(receipt));
  }
  const receiptLock = new DatabaseSync(path);
  try {
    receiptLock.exec("BEGIN IMMEDIATE");
    for (const host of [first, second]) assert.equal((await host.call(launch("race", held))).details?.runId, id);
    assert.match((await second.call(launch("race", "changed request"))).error, /request-conflict/);
  } finally { receiptLock.close(); }
  saveReport("admission-contention-verified", { admission: { refusedBeforeWrite: true, duplicateRunId: id, changedRequestRefused: true } });
  const workerLog = join(a.root, "subagents", "runs", id, "output.log");
  await until("worker bootstrap and model call", () => requests.length === 1 ? true : undefined).catch(error => {
    const row = operation(id);
    const attempt = row?.data ? JSON.parse(String(row.data)) : undefined;
    const status = { id, bootstrapped: attempt?.bootstrapped, writerPid: attempt?.writerPid, sdkMain: attempt?.sdkMain,
      foregroundSdkMain, outcome: row?.outcome, modelCalls: requests.length };
    const log = existsSync(workerLog) ? readFileSync(workerLog, "utf8").slice(-3000) : "Worker log not created";
    throw new Error(`${error.message}\nWorker status: ${JSON.stringify(status)}\n${log}`, { cause: error });
  });
  const attempt = JSON.parse(String(operation(id)?.data));
  assert.equal(attempt.bootstrapped, true);
  workerPids.add(attempt.writerPid);
  assert.equal(attempt.sdkMain, foregroundSdkMain, "the bootstrapped worker must use the loaded foreground SDK");
  for (const host of [first, second]) assert.deepEqual(await host.call(control("subagent_result", id)),
    { id, status: "running", outcome: null, verified: true });
  const observer = attempt.capacityOwner.pid === a.pid ? second : first;
  const owner = observer === second ? first : second;
  const bgMarker = join(directory, "background-pids");
  const backgroundLaunch = (key: string) => ({ key, tool: "bg_task_spawn", params: {
    shell: false, callback: false, timeout_seconds: 40, argv: [process.execPath, "-e", `const fs=require('node:fs');
      fs.appendFileSync(process.argv[1],process.pid+'\\n');
      const timer=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(timer);console.log('shared background complete')}},25)`, bgMarker, bgRelease],
  } });
  const liveBackground = await observer.call(backgroundLaunch("shared-background"));
  const backgroundId = liveBackground.details?.id, operationId = liveBackground.details?.operationId;
  assert.ok(backgroundId && operationId, JSON.stringify(liveBackground));
  const writer = bg.executionOwner(operationId)!;
  assert.equal(writer.pid, observer.process.pid);
  await until("real Background command started", () => existsSync(bgMarker) ? true : undefined);
  assert.equal(count(), 2);
  const backgroundStatus = { tool: "background_status", params: { id: backgroundId } };
  assert.equal((await owner.call(backgroundStatus))?.status, "running");
  saveReport("both-tasks-active", { subagent: { id, ownerPid: attempt.capacityOwner.pid, workerPid: attempt.writerPid, sdkMain: attempt.sdkMain },
    background: { id: backgroundId, operationId, ownerPid: writer.pid } });
  const list = { tool: "subagent_list", key: "list", params: {} };
  async function verifyDescendant(host: ReturnType<typeof foreground>) {
    const hello = await host.ready;
    assert.equal(hello.sessionId, a.sessionId);
    assert.notEqual(hello.branchId, a.branchId);
    assert.deepEqual(await host.call(list), [{ id, outcome: null }]);
    assert.deepEqual(await host.call(control("subagent_result", id)), { id, status: "running", outcome: null, verified: true });
    return hello.branchId;
  }
  let descendant: string | undefined;
  if (!installedRoot) {
    const advanced = foreground("advanced", advancedFile);
    children.push(advanced);
    descendant = await verifyDescendant(advanced);
    advanced.send({ tool: "quit" }); advanced.process.stdin!.end();
    assert.deepEqual(await advanced.exit, { code: 0, signal: null });
  }
  const foreign = foreground("foreign", foreignFile);
  children.push(foreign);
  const foreignHello = await foreign.ready;
  assert.equal(foreignHello.sessionId, a.sessionId);
  assert.notEqual(foreignHello.branchId, a.branchId);
  assert.deepEqual(await foreign.call(list), []);
  assert.match((await foreign.call(control("subagent_result", id))).error, /exact Subagent owner/);
  assert.match((await foreign.call(control("subagent_stop", id))).error, /exact Subagent owner/);
  foreign.send({ tool: "quit" }); foreign.process.stdin!.end();
  assert.deepEqual(await foreign.exit, { code: 0, signal: null });
  saveReport("sibling-refusal-verified");
  let updated: ReturnType<typeof foreground> | undefined;
  if (installedRoot) {
    const artifacts = read(process.env.SHARED_SUBAGENT_ARTIFACTS!);
    const verifyInstalled = (generation: Record<string, string>) => {
      const lock = read(join(agent, "npm", "package-lock.json")).packages;
      return Object.fromEntries(["pi-better-harness", "pi-better-server"].map(name => {
        const pkg = lock[`node_modules/${name}`];
        const integrity = artifacts.integrity[`${name}@${generation[name]}`];
        assert.ok(integrity);
        assert.equal(pkg.version, generation[name]);
        assert.equal(pkg.integrity, integrity);
        return [name, { version: pkg.version, integrity: pkg.integrity }];
      }));
    };
    const before = verifyInstalled(artifacts.candidate);
    assert.equal(a.identity, artifacts.serverIdentities[a.version]);
    const pi = process.env.SHARED_SUBAGENT_INSTALLED_PI!;
    saveReport("update-started");
    await promisify(execFile)(pi, ["update", "--extensions", "--no-approve"], { cwd: workspace, timeout: 18000,
      env: { ...process.env, HOME: directory, PI_CODING_AGENT_DIR: agent } });
    saveReport("update-process-exited");
    // The upgraded host can prove descendant access while the original attempt is still active.
    updated = foreground("updated", advancedFile);
    children.push(updated);
    const newer = await updated.ready;
    saveReport("updated-ready");
    assert.notEqual(newer.version, a.version);
    assert.notEqual(newer.identity, a.identity);
    assert.equal(newer.identity, artifacts.serverIdentities[newer.version]);
    if (alternatePi) assert.equal(newer.piPackageDir, alternatePi);
    const retainedAttempt = JSON.parse(String(operation(id)?.data));
    assert.equal(retainedAttempt.writerPid, attempt.writerPid);
    assert.equal(retainedAttempt.sdkMain, foregroundSdkMain);
    const after = verifyInstalled(artifacts.next);
    descendant = await verifyDescendant(updated);
    assert.equal((await updated.call(backgroundStatus))?.status, "running");
    t.diagnostic(JSON.stringify({ update: [a.version, newer.version], identities: [a.identity, newer.identity], active: id, backgroundId }));
    saveReport("update-observed", { update: { piVersion: artifacts.piVersion, command: ["pi", "update", "--extensions", "--no-approve"], before, after, updatedForeground: newer } });
  }
  assert.ok(descendant);
  saveReport("branch-ancestry-verified", { ancestry: { id, launchAnchor: a.branchId, descendant, sibling: foreignHello.branchId } });
  for (let index = 0; index < 30; index++) bg.accept("capacity", String(index), "fixture", writer, { capacity: 32 });
  assert.equal(count(), 32);
  assert.match(JSON.stringify(await owner.call(backgroundLaunch("over-background-capacity"))), /capacity reached/);
  assert.match(JSON.stringify(await observer.call(launch("over-aggregate"))), /capacity|Concurrent/i);
  saveReport("aggregate-limit-verified", { capacity: { limit: 32, realTasks: 2, fillerReservations: 30, refused: ["Background", "Subagent"] } });
  assert.equal(requests.length, 1);
  for (let index = 0; index < 30; index++) bg.finish("capacity", String(index), { fixture: true }, writer);
  assert.equal(count(), 2);
  const controller = updated ?? observer;
  assert.equal((await controller.call(control("subagent_stop", id))).status, "requested");
  await until("coordinator terminal stop", () => operation(id)?.outcome === "killed" ? true : undefined);
  workerPids.delete(attempt.writerPid);
  for (const host of [first, second, ...(updated ? [updated] : [])]) {
    assert.equal((await host.call(control("subagent_result", id))).outcome, "killed");
  }
  assert.equal((await controller.call(control("subagent_stop", id))).status, "terminal");
  assert.equal((await observer.call(launch("race", held))).details.runId, id);
  assert.equal(count(), 1);
  writeFileSync(bgRelease, "");
  await until("real Background terminal receipt", () => database.prepare("SELECT terminal_outcome FROM operations WHERE operation_id=?").get(operationId)?.terminal_outcome === "succeeded" ? true : undefined);
  assert.equal(readFileSync(bgMarker, "utf8").trim().split("\n").length, 1);
  assert.equal(count(), 0);
  saveReport("terminal-results", { outcomes: { subagent: "killed", background: "succeeded", backgroundExecutions: 1, remainingReservations: 0 } });

  const contended = "terminal-under-contention";
  const contendedDigest = createHash("sha256").update(contended).digest("hex");
  writeFileSync(join(directory, `control-${contendedDigest}.json`), JSON.stringify({ holdForForegroundExit: true }));
  const contendedId = (await owner.call(launch(contended))).details?.runId;
  assert.ok(contendedId);
  await until("contention worker reached model", () => requests.includes(contended) ? true : undefined);
  const contendedAttempt = JSON.parse(String(operation(contendedId)?.data));
  workerPids.add(contendedAttempt.writerPid);
  if (installedRoot) assert.equal(contendedAttempt.sdkMain, attempt.sdkMain);
  const slotForAttempt = database.prepare("SELECT slot FROM shared_subagent_slots_v1 WHERE id=?");
  const contendedSlot = slotForAttempt.get(contendedId)?.slot;
  assert.ok(contendedSlot);
  const ownerLog = join(directory, owner === first ? "first.log" : "second.log");
  const lock = new DatabaseSync(path);
  try {
    lock.exec("BEGIN IMMEDIATE");
    writeFileSync(join(directory, `release-${contendedDigest}`), "");
    await until("terminal publication refused by held write lock", () =>
      readFileSync(ownerLog, "utf8").includes(`Shared Subagent ${contendedId}: terminal publication deferred`) ? true : undefined);
    assert.equal(operation(contendedId)?.outcome, null);
    assert.equal(slotForAttempt.get(contendedId)?.slot, contendedSlot);
    assert.equal(count(), 1);
    assert.equal(owner.process.exitCode, null);
  } finally { lock.close(); }
  await until("original owner published after unlock", () => operation(contendedId)?.outcome === "completed" ? true : undefined);
  workerPids.delete(contendedAttempt.writerPid);
  assert.equal(slotForAttempt.get(contendedId), undefined);
  assert.deepEqual(await observer.call(control("subagent_result", contendedId)), { id: contendedId, status: "completed", outcome: "completed", verified: true });
  assert.equal((await observer.call(launch(contended))).details.runId, contendedId);
  assert.equal(count(), 0);
  saveReport("contended-terminal-verified", { contendedTerminal: { id: contendedId, ownerPid: contendedAttempt.capacityOwner.pid, outcome: "completed", remainingReservations: 0 } });

  const ownerExit = "owner-exit";
  const ownerExitDigest = createHash("sha256").update(ownerExit).digest("hex");
  writeFileSync(join(directory, `control-${ownerExitDigest}.json`), JSON.stringify({ holdForForegroundExit: true }));
  saveReport("owner-exit-spawning");
  const exitedId = (await owner.call(launch(ownerExit))).details?.runId;
  assert.ok(exitedId);
  saveReport("owner-exit-admitted", { ownerExit: { id: exitedId } });
  await until("owner-exit worker bootstrapped", () => requests.includes(ownerExit) ? true : undefined);
  const orphan = JSON.parse(String(operation(exitedId)?.data));
  workerPids.add(orphan.writerPid);
  saveReport("owner-exit-bootstrapped", { ownerExit: { id: exitedId, workerPid: orphan.writerPid } });
  owner.process.kill("SIGKILL");
  assert.deepEqual(await owner.exit, { code: null, signal: "SIGKILL" });
  saveReport("owner-exit-killed");
  assert.equal(count(), 1);
  writeFileSync(join(directory, `release-${ownerExitDigest}`), "");
  await until("dead owner work settled without replay", () => operation(exitedId)?.outcome === "outcome_unknown" ? true : undefined);
  workerPids.delete(orphan.writerPid);
  assert.equal(count(), 0);
  assert.equal((await observer.call(launch(ownerExit))).details.runId, exitedId);
  assert.deepEqual(await observer.call(control("subagent_result", exitedId)),
    { id: exitedId, status: "outcome_unknown", outcome: "outcome_unknown", verified: false });
  assert.equal(requests.filter(prompt => prompt === held).length, 1);
  assert.equal(requests.filter(prompt => prompt === ownerExit).length, 1);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM shared_subagent_attempts_v1").get()?.count, 3);
  assert.equal(existsSync(join(agent, "operation-coordinator.sqlite")), false);
  saveReport("owner-exit-no-replay", { ownerExit: { id: exitedId, outcome: "outcome_unknown", executions: 1 } });
  const metrics = async (sessions: number) => observer.call({ tool: "metrics", sessions });
  const maintenanceReads = [];
  for (const sessions of [1, 16]) {
    const before = await metrics(sessions);
    await delay(1100);
    const after = await metrics(sessions);
    const reads = after.activeReads - before.activeReads;
    assert.ok(reads >= 1 && reads <= 2, JSON.stringify({ sessions, reads }));
    maintenanceReads.push({ sessions, reads });
    t.diagnostic(JSON.stringify({ sessions, reads }));
  }
  observer.send({ tool: "quit" });
  observer.process.stdin!.end();
  assert.deepEqual(await observer.exit, { code: 0, signal: null });
  if (updated) {
    updated.send({ tool: "quit" });
    updated.process.stdin!.end();
    assert.deepEqual(await updated.exit, { code: 0, signal: null });
  }
  t.diagnostic(JSON.stringify({ foregroundPids: [a.pid, b.pid], id, ownerExitAttempt: exitedId, attempts: 3, modelTurns: requests.length }));
  saveReport("complete", { status: "passed", ownerExit: { id: exitedId, outcome: "outcome_unknown", executions: 1 }, maintenanceReads });
  passed = true;
});
