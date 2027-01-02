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
  const legacySource = process.env.SHARED_SUBAGENT_LEGACY_ROOT;
  const installedPi = process.env.SHARED_SUBAGENT_INSTALLED_PI;
  const sdkHost = process.env.SHARED_SUBAGENT_SDK_HOST;
  const alternatePi = process.env.SHARED_SUBAGENT_ALTERNATE_PI;
  const foregroundSdkMain = realpathSync(installedPi
    ? join(dirname(installedPi), "../@earendil-works/pi-coding-agent/dist/main.js")
    : sdkHost ? join(sdkHost, "dist/main.js")
      : fileURLToPath(new URL("./main.js", import.meta.resolve("@earendil-works/pi-coding-agent"))));
  const reportPath = process.env.SHARED_SUBAGENT_REPORT;
  const report: Record<string, unknown> = { status: "started", platform: process.platform, arch: process.arch, node: process.version };
  const saveReport = (stage: string, fields: Record<string, unknown> = {}) => {
    Object.assign(report, fields, { stage });
    if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
  };
  saveReport("startup");
  const directory = realpathSync(mkdtempSync(join(installedRoot ?? tmpdir(), "pi-shared-subagent-")));
  const agent = join(installedRoot ?? directory, "agent"), workspace = join(directory, "workspace");
  if (!installedRoot) mkdirSync(agent, { mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  const requests: string[] = [];
  const bgRelease = join(directory, "release-background");
  const pressureBackgroundRelease = join(directory, "release-pressure-background");
  const model = await startContinuationModel(directory, prompt => requests.push(prompt));
  const children: ReturnType<typeof foreground>[] = [];
  const workerPids = new Set<number>();
  let passed = false;
  t.after(async () => {
    writeFileSync(bgRelease, "");
    writeFileSync(pressureBackgroundRelease, "");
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
  const goalId = "embedded-fixture-goal";
  session.appendCustomEntry("pi-better-goal", { kind: "set", goal: { goalId } });
  const sessionFile = session.getSessionFile()!;
  const foreignFile = join(directory, "sibling.jsonl");
  copyFileSync(sessionFile, foreignFile);
  const foreignBranch = SessionManager.open(foreignFile);
  foreignBranch.branch(firstEntry);
  foreignBranch.appendCustomEntry("fixture-sibling-branch", {});
  const advancedFile = join(directory, "advanced.jsonl");
  copyFileSync(sessionFile, advancedFile);
  SessionManager.open(advancedFile).appendMessage({ role: "user", content: "Continue on the same branch", timestamp: Date.now() });
  async function until<T>(label: string, lookup: () => T | undefined | Promise<T | undefined>): Promise<T> {
    const deadline = Date.now() + 8500;
    while (Date.now() < deadline) {
      const value = await lookup();
      if (value !== undefined) return value;
      await delay(25);
    }
    throw new Error(`${label}. See ${directory}`);
  }
  function foreground(name: string, currentSession: string | null = sessionFile, sourceTree?: string) {
    const log = openSync(join(directory, `${name}.log`), "w", 0o600);
    const file = (suffix: string) => join(directory, `${name}.${suffix}.json`);
    let sequence = 0;
    const args = ["--mode", "rpc", ...(currentSession ? ["--session", currentSession] : ["--no-session"]), "--no-extensions"];
    if (installedPi || sdkHost) args.push("-e", probe);
    const child = spawn(installedPi ?? process.execPath, installedPi ? args : ["--import", import.meta.resolve("tsx"), sourceCli, ...args], {
      cwd: workspace, stdio: ["pipe", log, log], env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory,
        PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", SHARED_SUBAGENT_FIXTURE: directory, SHARED_SUBAGENT_HOST: name, SHARED_SUBAGENT_ORDINARY: "1",
        ...(sourceTree && { SHARED_SUBAGENT_SOURCE_TREE: sourceTree }),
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
      resume() { writeFileSync(file("resume"), ""); return result("resumed"); },
      async call(command: object) { return result(`reply-${send(command)}`); } };
  }
  const launch = (key: string, prompt = key) => ({ key, tool: "subagent_spawn",
    params: { prompt, model: "test/model", clean: true, callback: false, tools: "read", skills: [], isolation: false } });
  const control = (tool: string, id: string) => ({ tool, key: tool, params: { id } });
  if (legacySource) {
    const old = foreground("old", sessionFile, realpathSync(legacySource));
    children.push(old);
    const legacy = await old.ready;
    const prompt = "hold across mixed-generation startup";
    const digest = createHash("sha256").update(prompt).digest("hex");
    writeFileSync(join(directory, `control-${digest}.json`), JSON.stringify({ holdForForegroundExit: true }));
    const request = launch("legacy-held", prompt);
    const receipt = await old.call(request);
    const id = receipt.details?.runId;
    assert.ok(id, JSON.stringify(receipt));
    await until("legacy worker reached the offline model", () => requests.includes(prompt) ? true : undefined);
    const path = join(legacy.root, SHARED_BACKGROUND_DATABASE);
    const raw = new DatabaseSync(path, { readOnly: true });
    t.after(() => raw.close());
    const slots = () => Number(raw.prepare("SELECT count(*) AS n FROM shared_background_active").get()!.n);
    assert.equal(slots(), 1);
    assert.equal(raw.prepare("SELECT name FROM sqlite_schema WHERE name='shared_subagent_launch_rate_v1'").get(), undefined);
    const candidate = foreground("candidate", sessionFile);
    children.push(candidate);
    assert.equal((await candidate.ready).root, legacy.root);
    const store = openStore({ path, sharedBackground: true });
    t.after(() => store.close());
    const journal = store.sharedSubagentLaunchJournal();
    const row = journal.lookup(id)!;
    workerPids.add(row.attempt.writerPid!);
    assert.equal(row.writer.instance, legacy.instance);
    assert.equal((await candidate.call(request)).details?.runId, id);
    assert.equal(journal.admissionStatus().chargedStarts, 0);
    assert.equal((await candidate.call(control("subagent_result", id))).verified, true);
    const subsequentLegacy = await old.call(launch("legacy-after-candidate-starts"));
    assert.ok(subsequentLegacy.details?.runId, JSON.stringify(subsequentLegacy));
    await until("subsequent legacy worker settled", () => journal.lookup(subsequentLegacy.details.runId)?.outcome === "completed" ? true : undefined);
    assert.equal(journal.admissionStatus().chargedStarts, 0, "legacy starts are counted as slots, but absent from rate accounting");
    const bg = store.backgroundRequests();
    const backgroundWriter = { instance: legacy.instance, pid: legacy.pid, start: legacy.backgroundStart };
    assert.equal(typeof backgroundWriter.start, "string");
    for (let i = 0; i < 31; i++) bg.accept("mixed-generation-cap", String(i), "fixture", backgroundWriter, { capacity: 32 });
    assert.equal(slots(), 32);
    for (const [client, name] of [[candidate, "candidate"], [old, "legacy"]] as const) {
      assert.match(JSON.stringify(await client.call(launch(`too-many-${name}`))), /capacity|concurrent/i);
    }
    assert.equal(slots(), 32);
    assert.equal(journal.admissionStatus().chargedStarts, 0);
    assert.equal((await candidate.call(control("subagent_stop", id))).status, "requested");
    await until("the older writer settled the cancellation", () => journal.lookup(id)?.outcome === "killed" ? true : undefined);
    workerPids.delete(row.attempt.writerPid!);
    assert.equal(slots(), 31);
    const next = await candidate.call(launch("new-generation-post-stop"));
    assert.ok(next.details?.runId, JSON.stringify(next));
    assert.equal(journal.admissionStatus().chargedStarts, 1);
    await until("new generation worker settled", () => journal.lookup(next.details.runId)?.outcome === "completed" ? true : undefined);
    assert.equal((await old.call(launch("new-generation-post-stop"))).details?.runId, next.details.runId);
    assert.equal(journal.admissionStatus().chargedStarts, 1);
    for (let i = 0; i < 31; i++) bg.finish("mixed-generation-cap", String(i), {}, backgroundWriter);
    assert.equal(slots(), 0);
    assert.equal(requests.filter(value => value === prompt).length, 1);
    const mixed = { oldPid: legacy.pid, candidatePid: candidate.process.pid, oldRun: id,
      legacyAfterStartup: subsequentLegacy.details.runId, newRun: next.details.runId,
      saturation: 32, legacyCharge: 0, candidateCharge: 1, finalSlots: slots(), oldOutcome: journal.lookup(id)?.outcome };
    t.diagnostic(JSON.stringify(mixed));
    saveReport("mixed-generation", { status: "passed", mixed });
    for (const client of [old, candidate]) { client.send({ tool: "quit" }); client.process.stdin!.end(); }
    assert.deepEqual(await Promise.all([old.exit, candidate.exit]), [{ code: 0, signal: null }, { code: 0, signal: null }]);
    passed = true;
    return;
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
  for (const host of [a, b]) assert.equal(host.sharedSubagentAuthority, true, JSON.stringify(host));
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

  const held = "held-shared-worker";
  assert.deepEqual(await first.call({ tool: "attach" }), { attached: true });
  assert.deepEqual(await second.call({ tool: "attach" }), { attached: true });
  const digest = createHash("sha256").update(held).digest("hex");
  writeFileSync(join(directory, `control-${digest}.json`), JSON.stringify({ holdForForegroundExit: true }));
  const raced = await Promise.all([first.call(launch("race", held)), second.call(launch("race", held))]);
  const id = raced.find(receipt => receipt.details?.launched)?.details.runId;
  assert.ok(id, JSON.stringify(raced));
  const duplicate = raced.find(receipt => !receipt.details?.launched);
  if (duplicate) assert.equal(duplicate.details?.status, "outcome_unknown", JSON.stringify(duplicate));
  for (const host of [first, second]) assert.equal((await host.call(launch("race", held))).details?.runId, id);
  const workerLog = join(a.root, "subagents", "runs", id, "output.log");
  const workerReady = until("worker bootstrap and model call", () => requests.length === 1 ? true : undefined).catch(error => {
    const row = operation(id);
    const attempt = row?.data ? JSON.parse(String(row.data)) : undefined;
    const status = { id, bootstrapped: attempt?.bootstrapped, writerPid: attempt?.writerPid, sdkMain: attempt?.sdkMain,
      foregroundSdkMain, outcome: row?.outcome, modelCalls: requests.length };
    const log = existsSync(workerLog) ? readFileSync(workerLog, "utf8").slice(-3000) : "Worker log not created";
    throw new Error(`${error.message}\nWorker status: ${JSON.stringify(status)}\n${log}`, { cause: error });
  });
  const unrelated = [foreground("unrelated-a", null), foreground("unrelated-b", null)];
  children.push(...unrelated);
  const [, unrelatedSessions] = await Promise.all([workerReady, Promise.all(unrelated.map(host => host.ready))]);
  const attempt = JSON.parse(String(operation(id)?.data));
  assert.equal(attempt.bootstrapped, true);
  workerPids.add(attempt.writerPid);
  assert.equal(attempt.sdkMain, foregroundSdkMain, "the bootstrapped worker must use the loaded foreground SDK");
  for (const host of [first, second]) assert.deepEqual(await host.call(control("subagent_result", id)),
    { id, status: "running", outcome: null, verified: true });
  const observer = attempt.capacityOwner.pid === a.pid ? second : first;
  const owner = observer === second ? first : second;
  const ownerName = owner === first ? "first" : "second";
  assert.equal(read(join(directory, `${ownerName}.activity.json`))[0].id, id);
  assert.deepEqual(await owner.call({ tool: "detach" }), { detached: true });
  assert.equal(new Set([a.sessionId, ...unrelatedSessions.map(hello => hello.sessionId)]).size, 3);
  for (const hello of unrelatedSessions) assert.equal(hello.root, a.root);
  const writerPid = owner.process.pid!;
  await Promise.all(unrelated.map(async host => {
    assert.deepEqual(await host.call({ tool: "measure-writer", pid: writerPid }), { measuredPid: writerPid });
  }));
  // Include a second slot for the exact same live writer to exercise per-round deduplication.
  const journal = coordinator.sharedSubagentLaunchJournal();
  const sharedWriter = journal.lookup(id)!.writer;
  const reservation = "probe-budget-reservation";
  journal.accept(reservation, reservation, reservation, sharedWriter);
  assert.equal(journal.reserve(reservation, reservation, sharedWriter, 1), true);
  const sample = () => Promise.all(unrelated.map(host => host.call({ tool: "metrics", sessions: 0 })));
  const suspended = [owner, observer];
  try {
    await Promise.all(suspended.map(async host => {
      assert.deepEqual(await host.call({ tool: "suspend" }), { suspending: true });
    }));
    const before = await sample();
    const rounds = await until("shared live inspection among polling peers", async () => {
      const after = await sample();
      if (after.some((current, index) => current.inspectionPolls <= before[index].inspectionPolls)
          || !after.some((current, index) => current.activeReads > before[index].activeReads)) return;
      return after.map((current, index) => Object.fromEntries(
        ["activeReads", "writerChecks", "presenceChecks", "safetyRechecks"].map(name => [name, current[name] - before[index][name]])));
    });
    for (const round of rounds) {
      assert.equal(round.writerChecks, round.activeReads, "one writer check per claimed inspection round");
      assert.equal(round.presenceChecks, round.activeReads, "one real foreign PID probe per claimed inspection round");
      assert.equal(round.safetyRechecks, 0, "a live writer requires no recovery safety rechecks");
    }
    assert.equal(operation(id)?.outcome, null);
    assert.equal(count(), 2);
    saveReport("live-writer-probe-budget", { normalInspections: rounds });
    t.diagnostic(JSON.stringify({ unrelatedForegrounds: unrelatedSessions.length, normalInspections: rounds }));
  } finally {
    journal.release(reservation, reservation, sharedWriter);
    await Promise.all(suspended.map(async host => {
      assert.deepEqual(await host.resume(), { resumed: true });
    }));
  }
  for (const host of unrelated) { host.send({ tool: "quit" }); host.process.stdin!.end(); }
  assert.deepEqual(await Promise.all(unrelated.map(host => host.exit)), [{ code: 0, signal: null }, { code: 0, signal: null }]);
  const bgMarker = join(directory, "background-pids");
  const backgroundLaunch = (key: string, release = bgRelease) => ({ key, tool: "bg_task_spawn", params: {
    shell: false, callback: false, timeout_seconds: 40, argv: [process.execPath, "-e", `const fs=require('node:fs');
      fs.appendFileSync(process.argv[1],process.pid+'\\n');
      const timer=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(timer);console.log('shared background complete')}},25)`, bgMarker, release],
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
  const advanced = foreground("advanced", advancedFile);
  const foreign = foreground("foreign", foreignFile);
  children.push(advanced, foreign);
  const [advancedHello, foreignHello] = await Promise.all([advanced.ready, foreign.ready]);
  assert.equal(advancedHello.sessionId, a.sessionId);
  assert.notEqual(advancedHello.branchId, a.branchId);
  const list = { tool: "subagent_list", key: "list", params: {} };
  assert.deepEqual(await advanced.call(list), [{ id, outcome: null }]);
  assert.equal((await advanced.call(control("subagent_result", id))).verified, true);
  advanced.send({ tool: "quit" }); advanced.process.stdin!.end();
  assert.deepEqual(await advanced.exit, { code: 0, signal: null });
  assert.equal(foreignHello.sessionId, a.sessionId);
  assert.notEqual(foreignHello.branchId, a.branchId);
  assert.deepEqual(await foreign.call(list), []);
  assert.match((await foreign.call(control("subagent_result", id))).error, /exact Subagent owner/);
  assert.match((await foreign.call(control("subagent_stop", id))).error, /exact Subagent owner/);
  foreign.send({ tool: "quit" }); foreign.process.stdin!.end();
  assert.deepEqual(await foreign.exit, { code: 0, signal: null });
  saveReport("branch-ancestry-verified", { ancestry: { id, launchAnchor: a.branchId, descendant: advancedHello.branchId, sibling: foreignHello.branchId } });
  let updated: ReturnType<typeof foreground> | undefined;
  if (installedRoot) {
    const artifacts = read(process.env.SHARED_SUBAGENT_ARTIFACTS!);
    const verifyInstalled = (generation: Record<string, string>) => {
      const lock = read(join(agent, "npm", "package-lock.json")).packages;
      return Object.fromEntries(Object.keys(generation).map(name => {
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
    await promisify(execFile)(pi, ["update", "--extensions", "--no-approve"], { cwd: workspace, timeout: 18000,
      env: { ...process.env, HOME: directory, PI_CODING_AGENT_DIR: agent } });
    updated = foreground("updated");
    children.push(updated);
    const newer = await updated.ready;
    assert.notEqual(newer.version, a.version);
    assert.notEqual(newer.identity, a.identity);
    assert.equal(newer.identity, artifacts.serverIdentities[newer.version]);
    if (alternatePi) assert.equal(newer.piPackageDir, alternatePi);
    const retainedAttempt = JSON.parse(String(operation(id)?.data));
    assert.equal(retainedAttempt.writerPid, attempt.writerPid);
    assert.equal(retainedAttempt.sdkMain, foregroundSdkMain);
    const after = verifyInstalled(artifacts.next);
    assert.deepEqual(await updated.call(control("subagent_result", id)), { id, status: "running", outcome: null, verified: true });
    assert.equal((await updated.call(backgroundStatus))?.status, "running");
    t.diagnostic(JSON.stringify({ update: [a.version, newer.version], identities: [a.identity, newer.identity], active: id, backgroundId }));
    saveReport("update-observed", { update: { piVersion: artifacts.piVersion, command: ["pi", "update", "--extensions", "--no-approve"], before, after, updatedForeground: newer } });
  }
  for (let index = 0; index < 30; index++) bg.accept("capacity", String(index), "fixture", writer, { capacity: 32 });
  assert.equal(count(), 32);
  assert.match(JSON.stringify(await owner.call(backgroundLaunch("over-background-capacity"))), /capacity reached/);
  assert.match(JSON.stringify(await observer.call(launch("over-aggregate"))), /capacity|Concurrent/i);
  saveReport("aggregate-limit-verified", { capacity: { limit: 32, realTasks: 2, fillerReservations: 30, refused: ["Background", "Subagent"] } });
  assert.equal(requests.length, 1);
  for (let index = 0; index < 30; index++) bg.finish("capacity", String(index), { fixture: true }, writer);
  assert.equal(count(), 2);
  let replacement: string | undefined;
  if (!installedRoot) {
    assert.deepEqual(await owner.call({ tool: "attach" }), { attached: true });
    const switched = await owner.call({ tool: "handoff", params: { id } });
    assert.equal(switched.status, "switched", JSON.stringify(switched));
    assert.equal(switched.control, sharedWriter.instance);
    assert.notEqual(switched.instanceId, sharedWriter.instance);
    replacement = switched.instanceId;
    assert.equal(journal.lookup(id)?.attempt.writerPid, attempt.writerPid);
    assert.deepEqual(await owner.call(control("subagent_result", id)), { id, status: "running", outcome: null, verified: true });
    await until("replacement Subagent activity covers the original branch", () => {
      if (read(join(directory, `${ownerName}.activity-host.json`)) === replacement)
        return read(join(directory, `${ownerName}.activity.json`)).some((run: { id: string }) => run.id === id) ? true : undefined;
    });
  }
  const controller = updated ?? (replacement ? owner : observer);
  // The stop must reach the original writer after its native recipient detaches.
  assert.equal((await controller.call(control("subagent_stop", id))).status, "requested");
  await until("coordinator terminal stop", () => operation(id)?.outcome === "killed" ? true : undefined);
  const goalResult = JSON.parse(String(operation(id)?.data)).goalResult;
  assert.equal(goalResult?.goalId, goalId);
  assert.ok(Number.isFinite(goalResult?.endedAt));
  assert.equal(database.prepare("SELECT id FROM shared_subagent_notifications_v1 WHERE id=?").get(id), undefined);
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
  await until("saturation probe retry ticket expired", () => journal.admissionStatus().queuedOwners === 0 ? true : undefined);
  const contendedReceipt = await owner.call(launch(contended));
  const contendedId = contendedReceipt.details?.runId;
  assert.ok(contendedId, JSON.stringify(contendedReceipt));
  if (replacement) {
    const child = journal.lookup(contendedId)!;
    assert.equal(child.writer.instance, replacement);
    assert.deepEqual(read(child.attempt.preflightPath).tools, ["read"],
      "the replacement's base-protocol Embedded child preflight only admits its requested read tool");
  }
  await until("contention worker reached model", () => requests.includes(contended) ? true : undefined).catch(error => {
    const row = journal.lookup(contendedId);
    const log = join(a.root, "subagents", "runs", contendedId, "output.log");
    const state = { id: contendedId, writerInstance: row?.writer.instance, workerPid: row?.attempt.writerPid,
      bootstrapped: row?.attempt.bootstrapped, outcome: row?.outcome };
    throw new Error(`${error.message}\nContention worker: ${JSON.stringify(state)}\n${existsSync(log) ? readFileSync(log, "utf8").slice(-3000) : "Worker log not created"}`, { cause: error });
  });
  const contendedAttempt = JSON.parse(String(operation(contendedId)?.data));
  workerPids.add(contendedAttempt.writerPid);
  if (installedRoot) assert.equal(contendedAttempt.sdkMain, attempt.sdkMain);
  const slotForAttempt = database.prepare("SELECT slot FROM shared_subagent_slots_v1 WHERE id=?");
  const contendedSlot = slotForAttempt.get(contendedId)?.slot;
  assert.ok(contendedSlot);
  const ownerLog = join(directory, owner === first ? "first.log" : "second.log");
  const lock = new DatabaseSync(path, { timeout: 1000 });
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

  let pressureAttempts = 0;
  if (!installedRoot) {
    const pressureBackground = await observer.call(backgroundLaunch("background-during-burst", pressureBackgroundRelease));
    const pressureBackgroundId = pressureBackground.details?.id;
    assert.ok(pressureBackgroundId, JSON.stringify(pressureBackground));
    const pressureBackgroundStatus = { tool: "background_status", params: { id: pressureBackgroundId } };
    await until("Background running before burst", async () => (await observer.call(pressureBackgroundStatus))?.status === "running" ? true : undefined);
    const prompt = "stop-during-launch-pressure";
    const pressureDigest = createHash("sha256").update(prompt).digest("hex");
    writeFileSync(join(directory, `control-${pressureDigest}.json`), JSON.stringify({ holdForForegroundExit: true }));
    const pressureId = (await observer.call(launch(prompt))).details?.runId;
    assert.ok(pressureId);
    await until("pressure worker bootstrapped", () => requests.includes(prompt) ? true : undefined);
    await until("control foreground has a cold adapter", async () =>
      (await owner.call({ tool: "subagent-state" }))?.state === "prepared" ? true : undefined);
    workerPids.add(JSON.parse(String(operation(pressureId)?.data)).writerPid);
    const bad = { ...launch("bad").params, isolation: false, git_clone_workspace: true };
    const batch = { tool: "subagent_spawn_batch", key: "burst", params: { shared: bad, onCapacity: "launch-available",
      jobs: Array.from({ length: 160 }, (_, index) => ({ prompt: `failed-start-${index}` })) } };
    const before = journal.admissionStatus();
    const started = Date.now();
    const burst = observer.call(batch);
    void burst.catch(() => undefined);
    await until("burst began charging slots", () => journal.admissionStatus().chargedStarts > before.chargedStarts ? true : undefined);
    const stopped = owner.call({ tool: "launch-adapter-pressure", params: { id: pressureId } });
    const peerLaunch = owner.call(launch("peer-during-burst"));
    const [failures, peer, overloaded] = await Promise.all([burst, peerLaunch, stopped]);
    assert.ok(overloaded.cold && overloaded.warm, JSON.stringify(overloaded));
    const { cold, warm } = overloaded;
    assert.equal(cold.state, "prepared");
    assert.equal(warm.state, "active");
    for (const wave of [cold, warm]) {
      assert.equal(wave.queueRefusals, 60, JSON.stringify(wave));
      assert.ok(wave.checksAtControl <= 9, JSON.stringify(wave)); // At most two proofs per admitted launch plus control.
    }
    assert.equal(overloaded.metrics.peakLaunchRequests, 4);
    assert.equal(cold.response.status, "running");
    assert.equal(warm.response.status, "requested", JSON.stringify(warm.response));
    assert.ok(failures.details.failed.length > 0 && failures.details.skipped.length > 0, JSON.stringify(failures.details));
    assert.ok(failures.details.failed.every(({ reason }: { reason: string }) => /Choose either live checkout/.test(reason)));
    assert.equal(failures.details.launched.length, 0);
    assert.match(failures.content[0].text, /capacity unavailable.*Retry/s);
    const after = journal.admissionStatus();
    assert.equal(after.chargedStarts - before.chargedStarts, failures.details.failed.length + Number(Boolean(peer.details?.runId)));
    assert.ok(after.chargedStarts - before.chargedStarts <= 32 + Math.ceil((Date.now() - started) * 12 / 1000));
    assert.ok(after.queuedOwners <= 2);
    assert.deepEqual(await observer.call(batch), failures);
    assert.equal(journal.admissionStatus().chargedStarts, after.chargedStarts);
    const peerId = peer.details?.runId ?? await until("second parent progresses while first keeps requesting", async () => {
      const key = String(Date.now());
      const [rival, result] = await Promise.all([
        observer.call({ ...launch(`rival-${key}`), params: bad }),
        owner.call(launch(`peer-${key}`, "peer-during-burst")),
      ]);
      assert.match(rival.error, /Choose either live checkout|capacity unavailable/);
      if (result.details?.runId) return result.details.runId;
      assert.match(result.error, /capacity unavailable/);
    });
    await until("peer exited and pressure cancellation settled", () => operation(peerId)?.outcome === "completed"
      && operation(pressureId)?.outcome === "killed" && count() === 1 ? true : undefined);
    assert.equal((await observer.call(pressureBackgroundStatus))?.status, "running");
    writeFileSync(pressureBackgroundRelease, "");
    await until("mixed pressure returned to baseline", () => count() === 0 ? true : undefined);
    pressureAttempts = 2;
    const bounded = { failedStarts: failures.details.failed.length, skipped: failures.details.skipped.length,
      chargedBefore: before.chargedStarts, chargedAfter: after.chargedStarts, queuedOwners: after.queuedOwners,
      peerId, pressureId, pressureBackgroundId, cold, warm, slotsAfterSubagents: 1, remainingReservations: count() };
    t.diagnostic(JSON.stringify({ bounded }));
    saveReport("launch-pressure-verified", { bounded });
    // Drain retry tickets before the independent crash scenario, even when a
    // refused peer request left behind its unused turn.
    await until("pressure queue expired", () => journal.admissionStatus().queuedOwners === 0 ? true : undefined);
  }

  const ownerExit = "owner-exit";
  const ownerExitDigest = createHash("sha256").update(ownerExit).digest("hex");
  writeFileSync(join(directory, `control-${ownerExitDigest}.json`), JSON.stringify({ holdForForegroundExit: true }));
  const exitedId = (await owner.call(launch(ownerExit))).details?.runId;
  assert.ok(exitedId);
  await until("owner-exit worker bootstrapped", () => requests.includes(ownerExit) ? true : undefined);
  const orphan = JSON.parse(String(operation(exitedId)?.data));
  workerPids.add(orphan.writerPid);
  owner.process.kill("SIGKILL");
  assert.deepEqual(await owner.exit, { code: null, signal: "SIGKILL" });
  assert.equal(count(), 1);
  const inspectors = [observer, ...(updated ? [updated] : [])];
  const rechecks = async () => (await Promise.all(inspectors.map(host => host.call({ tool: "metrics", sessions: 0 }))))
    .reduce((total, metrics) => total + metrics.safetyRechecks, 0);
  const beforeOrphanInspection = await rechecks();
  await until("orphan kept after checking its live child", async () => await rechecks() >= beforeOrphanInspection + 2 ? true : undefined);
  assert.equal(operation(exitedId)?.outcome, null);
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
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM shared_subagent_attempts_v1").get()?.count, 3 + pressureAttempts);
  assert.equal(existsSync(join(agent, "operation-coordinator.sqlite")), false);
  const metrics = async (sessions: number) => observer.call({ tool: "metrics", sessions });
  await until("idle launch adapter released", async () =>
    (await observer.call({ tool: "subagent-state" })).state === "prepared" ? true : undefined);
  const maintenanceReads = [];
  for (const sessions of [1, 16]) {
    const before = await metrics(sessions);
    await delay(1100);
    const after = await metrics(sessions);
    const polls = after.inspectionPolls - before.inspectionPolls;
    assert.ok(polls >= 1 && polls <= 2, JSON.stringify({ sessions, polls }));
    for (const metric of ["activeReads", "claimAttempts", "inspectionClaims", "writerChecks", "safetyRechecks", "maintenancePasses"]) {
      assert.equal(after[metric], before[metric], `${metric} must stay idle with ${sessions} subscriptions`);
    }
    maintenanceReads.push({ sessions, polls, globalReads: 0, claims: 0 });
    t.diagnostic(JSON.stringify(maintenanceReads.at(-1)));
  }
  observer.send({ tool: "quit" });
  observer.process.stdin!.end();
  assert.deepEqual(await observer.exit, { code: 0, signal: null });
  if (updated) {
    updated.send({ tool: "quit" });
    updated.process.stdin!.end();
    assert.deepEqual(await updated.exit, { code: 0, signal: null });
  }
  t.diagnostic(JSON.stringify({ foregroundPids: [a.pid, b.pid], id, ownerExitAttempt: exitedId, attempts: 3 + pressureAttempts, modelTurns: requests.length }));
  saveReport("complete", { status: "passed", ownerExit: { id: exitedId, outcome: "outcome_unknown", executions: 1 }, maintenanceReads });
  passed = true;
});
