import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, watch, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { continuationModels, startContinuationModel } from "./subagent-offline-model.mts";
import { diagnosticKinds } from "./windows-public-recovery-probe.mjs";
import { corporateTimeline } from "./windows-corporate-timeline.mjs";

const execute = promisify(execFile);
const root = process.argv[2], install = process.cwd();
const harness = join(install, "node_modules/pi-better-harness");
const installed = createRequire(join(harness, "package.json"));
const agent = join(root, "agent"), workspace = join(root, "project"), session = join(root, "foreground.jsonl");
const recovering = process.argv.includes("--recover");
const switchingCache = process.argv.includes("--switch-cache");
const checkFallback = process.argv.includes("--check-fallback");
const timelineMode = process.argv.find(flag => flag.startsWith("--corporate-timeline="))?.split("=")[1];
const record = corporateTimeline("public-tools-" + timelineMode, Boolean(timelineMode));
const permissions = await record("fresh-prepare", async () => {
  mkdirSync(agent, { recursive: true }); mkdirSync(workspace, { recursive: true });
  const { defaultSandboxPermissions } = await import(pathToFileURL(join(harness, "node_modules/pi-better-sandbox/permissions.ts")));
  return defaultSandboxPermissions();
});
const sandboxBaselineRun = process.argv.includes("--sandbox-baseline");
function savePermissions() {
  const settings = { piBetterHarness: { sandboxPermissions: { version: 1, permissions } } };
  if (sandboxBaselineRun) settings.shellPath = join(process.env.ProgramFiles, "PiWinVM/git/bin/bash.exe");
  writeFileSync(join(agent, "settings.json"), JSON.stringify(settings));
}
if (!recovering) savePermissions();
const model = await record("fresh-model", () => startContinuationModel(workspace));
writeFileSync(join(agent, "models.json"), JSON.stringify(continuationModels(model.baseUrl)));
const sdk = join(install, "node_modules/@earendil-works/pi-coding-agent");
const cli = join(sdk, JSON.parse(readFileSync(join(sdk, "package.json"))).bin.pi);
const hash = text => createHash("sha256").update(text).digest("hex");
const control = (prompt, value) => writeFileSync(join(workspace, "control-" + hash(prompt) + ".json"), JSON.stringify(value));
const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SERVER_DAEMON_IDLE_MS: "2000",
  PI_SKIP_VERSION_CHECK: "1", PATH: [join(install, "node_modules/.bin"), dirname(process.execPath), process.env.PATH].join(delimiter) };
// The production runtime idle deadline also bounds worker startup acknowledgments.
delete env.PI_SERVER_RUNTIME_IDLE_MS;
if (recovering && !switchingCache) env.PI_OFFLINE = "1";
else delete env.PI_OFFLINE;

function watchOfflineOwner() {
  const server = join(agent, "server"), owner = join(server, "daemon-owner"), log = join(server, "daemon.log");
  let before;
  try { before = lstatSync(log, { throwIfNoEntry: false }); } catch { /* The log is optional evidence. */ }
  const observations = [];
  function sample(phase) {
    observations.push({ phase, at: Date.now(), present: existsSync(owner) });
  }
  sample("before-foreground");
  let watcher, watchError;
  try {
    watcher = watch(server, { persistent: false }, (_event, name) => {
      if ((name === null || name === "daemon-owner") && observations.length < 16) sample("filesystem-event");
    });
    watcher.on("error", error => { watchError = error.code; });
  } catch (error) { watchError = error.code; }
  return failed => {
    watcher?.close();
    if (!failed) return;
    sample("after-foreground");
    let logTail;
    try {
      if (!lstatSync(log).isFile()) throw Object.assign(new Error("Expected a regular daemon log"), { code: "NOT_REGULAR" });
      const fd = openSync(log, "r");
      try {
        const stat = fstatSync(fd);
        const previousSize = before?.ino === stat.ino && before.size <= stat.size ? before.size : 0;
        const addedBytes = stat.size - previousSize;
        const bytes = Buffer.alloc(Math.min(addedBytes, 4096));
        const count = readSync(fd, bytes, 0, bytes.length, stat.size - bytes.length);
        logTail = { addedBytes, inspectedBytes: count, kinds: diagnosticKinds(bytes.subarray(0, count).toString()) };
      } finally { closeSync(fd); }
    } catch (error) { logTail = { error: error.code }; }
    console.error(JSON.stringify({ check: "windows-offline-daemon-owner", observations, watchError, logTail }));
  };
}

function daemonTail(note) {
  if (!timelineMode) return;
  let fd;
  try {
    fd = openSync(join(agent, "server", "daemon.log"), "r");
    const size = fstatSync(fd).size;
    const bytes = Buffer.alloc(Math.min(size, 900));
    const count = readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    note(bytes.subarray(0, count).toString());
  } catch (error) { note(error.code); }
  finally { if (fd !== undefined) closeSync(fd); }
}

function call(name, args, gitBash = false) {
  return record("tool-" + name, note => callTool(name, args, gitBash, note), "tool-result");
}

async function callTool(name, args, gitBash, note) {
  const message = gitBash ? "spawn one subagent and report its run id" : name + " " + randomUUID();
  writeFileSync(join(workspace, "tool-call-" + hash(message) + ".json"), JSON.stringify({ id: randomUUID(), name, arguments: args }));
  const observeRecovery = name === "subagent_result" && recovering && !switchingCache && !checkFallback;
  const argv = ["--no-extensions", "--no-skills", "--session", session,
    ...["sandbox", "background-tasks", "subagents"].flatMap(extension => ["--extension", join(harness, "extensions", extension, "index.ts")]),
    ...(observeRecovery ? ["--extension", join(install, "windows-public-recovery-probe.mjs")] : []),
    "--tools", "read," + name, "--model", "test/model", "--mode", "json", "-p", message];
  const bash = gitBash && process.platform === "win32";
  let binary = process.execPath;
  if (bash) {
    binary = process.env.PI_TEST_GIT_BASH || ["Git", "PiWinVM/git"]
      .map(dir => join(process.env.ProgramFiles, dir, "bin/bash.exe")).find(existsSync);
    assert.ok(binary && existsSync(binary), "Git Bash is required for the headless pi invocation.");
  }
  const argsForCli = bash ? ["--noprofile", "--norc", "-c", 'exec pi "$@"', "pi", ...argv] : [cli, ...argv];
  const finishOwnerWatch = observeRecovery ? watchOfflineOwner() : undefined;
  const child = execute(binary, argsForCli, {
    env, cwd: workspace, windowsHide: true,
    timeout: gitBash || (sandboxBaselineRun && name === "bg_task_spawn") ? 420000 : 120000,
    maxBuffer: 8 * 1024 * 1024,
  });
  child.child.stdin.end();
  const { stdout, stderr } = await child.catch(error => {
    daemonTail(note);
    finishOwnerWatch?.(true);
    const events = (error.stdout ?? "").split(/\r?\n/).filter(line => line.startsWith("{")).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    console.error(name, "failed", error.code, error.signal, "last events", events.slice(-8).map(event => event.type),
      events.filter(event => event.type === "tool_execution_end").at(-1)?.result, error.stderr);
    const log = join(agent, "server/daemon.log");
    if (existsSync(log)) console.error(readFileSync(log, "utf8").slice(-5000));
    throw error;
  });
  const events = stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  const event = events.find(entry => entry.type === "tool_execution_end" && entry.toolName === name);
  finishOwnerWatch?.(!event || event.isError);
  if (observeRecovery && (!event || event.isError)) {
    const decision = stderr.split(/\r?\n/).find(line => line.startsWith('{"check":"windows-offline-startup-decision",'));
    console.error(decision ?? JSON.stringify({ check: "windows-offline-startup-decision", observed: false }));
  }
  assert.ok(event, name + " did not return a tool result: " + stderr + stdout.slice(-4000));
  if (event.isError) {
    note(output(event));
    daemonTail(note);
  }
  console.log(name, JSON.stringify(event.result).slice(0, 1500));
  return event;
}
const output = event => event.result.content.map(item => item.text ?? "").join("\n");
async function recover(name, args, text) {
  const deadline = Date.now() + 45000;
  do {
    const event = await call(name, args);
    const body = output(event);
    if (sandboxBaselineRun && event.isError && name === "subagent_result" &&
        body.includes("runtime-unhealthy: read worker unresponsive; watchdog deadline exceeded")) {
      await delay(500);
      continue;
    }
    if (event.isError && body.includes("read worker unresponsive; watchdog deadline exceeded")) {
      const log = join(agent, "server/daemon.log");
      console.error("Managed result watchdog", { runId: args.id, recovering, switchingCache, checkFallback, log });
      try {
        const evidence = readFileSync(log, "utf8").split(/\r?\n/).filter(line => /read worker|watchdog/i.test(line));
        console.error(evidence.slice(-12).join("\n"));
      } catch (error) { console.error("Unable to read daemon watchdog evidence", error.message); }
    }
    const assertion = name === "subagent_result" ? "assert-result" : "assert-background-log";
    record(assertion, () => {
      assert.ok(!event.isError, body);
      if (name === "subagent_result") assert.doesNotMatch(body, /Outcome r\d+: failed| · failed · /i);
    }, "completed-result");
    if (body.includes(text) && (name !== "subagent_result" || /Outcome r\d+: complete| · completed · /i.test(body))) return;
    await delay(500);
  } while (Date.now() < deadline);
  record(name === "subagent_result" ? "assert-result" : "assert-background-log", () => {
    throw new Error(name + " did not return " + text);
  }, "completed-result");
}
async function sandboxBaseline() {
  assert.equal(process.platform, "win32");
  const token = randomUUID();
  const foreground = join(workspace, "foreground marker.txt");
  const shell = "printf allowed > shell-marker.txt";
  const shellMarker = join(workspace, "shell-marker.txt");
  const bgMarker = join(workspace, "background marker.txt");
  const deniedBgMarker = join(workspace, "refused background marker.txt");
  const bg = marker => ({ shell: false, argv: [process.execPath, "-e",
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); console.log("${token}")`] });
  const worker = { model: "test/model", tools: "read", callback: false };
  const deniedPrompt = "Required worker " + token;
  function refusal(event, remedy) {
    assert.match(output(event), /unsupported on win32/i);
    assert.match(output(event), remedy);
    assert.ok(!event.result.details?.launched && !event.result.details?.id && !event.result.details?.runId, output(event));
  }

  permissions.main.enabled = true;
  savePermissions();
  refusal(await call("write", { path: foreground, content: "denied" }), /\/harness-settings sandbox/);
  refusal(await call("bash", { command: shell }), /\/harness-settings sandbox/);
  assert.ok(!existsSync(foreground) && !existsSync(shellMarker));

  permissions.main.enabled = false;
  permissions.background.enabled = true;
  savePermissions();
  refusal(await call("bg_task_spawn", bg(deniedBgMarker)), /\/harness-settings sandbox/);
  refusal(await call("subagent_spawn", { ...worker, prompt: deniedPrompt, sandbox: true }), /sandbox:\s*false/i);
  permissions.subagents.enabled = true;
  savePermissions();
  refusal(await call("subagent_spawn", { ...worker, prompt: deniedPrompt }), /Subagents.*\/harness-settings sandbox/i);
  assert.ok(!existsSync(deniedBgMarker) && !existsSync(join(workspace, "request-" + hash(deniedPrompt) + ".json")));

  permissions.background.enabled = false;
  permissions.subagents.enabled = false;
  savePermissions();
  assert.ok(!(await call("write", { path: foreground, content: "allowed" })).isError);
  assert.ok(!(await call("bash", { command: shell })).isError);
  assert.equal(readFileSync(foreground, "utf8"), "allowed");
  assert.equal(readFileSync(shellMarker, "utf8"), "allowed");
  const started = await call("bg_task_spawn", bg(bgMarker));
  assert.ok(!started.isError && started.result.details?.id, output(started));
  await recover("bg_task_log", { id: started.result.details.id }, token);
  assert.equal(readFileSync(bgMarker, "utf8"), "ran");
  const prompt = "Allowed worker " + token;
  control(prompt, { answer: token });
  const evidence = "background marker.txt";
  writeFileSync(join(workspace, "tool-call-" + hash(prompt) + ".json"), JSON.stringify({
    name: "report_assignment_result", arguments: { status: "complete", reason: token, evidence: [{ path: evidence, explanation: token }] },
  }));
  const launched = await call("subagent_spawn", { ...worker, prompt, sandbox: false });
  assert.ok(!launched.isError && launched.result.details?.runId, output(launched));
  await recover("subagent_result", { id: launched.result.details.runId, all: true }, token);
  assert.ok(existsSync(join(workspace, "request-" + hash(prompt) + ".json")));
  assert.ok(!existsSync(deniedBgMarker));
  assert.ok(!existsSync(join(workspace, "request-" + hash(deniedPrompt) + ".json")));
  console.log("Passed installed Windows unavailable-backend baseline (Main, Subagents, Background tasks).");
}

try {
  if (!sandboxBaselineRun && (!recovering || switchingCache || checkFallback)) {
    let instance;
    for (const name of ["pi-better-subagents", "pi-better-background-tasks"]) {
      if (checkFallback && instance) {
        const owner = join(agent, "server", "daemon-owner");
        const deadline = Date.now() + 60000;
        while (existsSync(owner) && Date.now() < deadline) await delay(500);
        assert.ok(!existsSync(owner), "expected a second cold start");
      }
      const cli = join(dirname(installed.resolve(name + "/package.json")), "runtime-client/src/runtime/status-cli.mjs");
      const component = name === "pi-better-subagents" ? "subagents" : "background";
      const status = await record("managed-startup-" + component, note => {
        const child = execute(process.execPath, [cli, "--start"], { cwd: workspace, env, windowsHide: true, timeout: 420000 });
        if (timelineMode) {
          let observations = 0;
          child.child.stderr.on("data", bytes => { if (observations++ < 8) note(String(bytes).slice(-900)); });
        }
        return child.catch(error => { daemonTail(note); console.error(name, error.stderr); throw error; });
      });
      const identity = record("managed-identity-" + component, () => {
        const value = JSON.parse(status.stdout);
        assert.equal(value.agentDir, agent, "canonical agent root differs");
        assert.ok(value.instanceId);
        if (checkFallback) {
          const message = "PI_SERVER_RUNTIME_ROOT was unavailable. Using runtime cache " + join(env.LOCALAPPDATA, "PiBetter", "managed-runtime");
          assert.equal(status.stderr.includes(message), !instance, status.stderr);
        } else if (instance) assert.equal(value.instanceId, instance);
        return value;
      }, instance ? "same-managed-instance" : "matching-agent-directory");
      instance = identity.instanceId;
      console.log(name, "runtime status", status.stdout.slice(0, 500));
    }
  }
  if (sandboxBaselineRun) {
    await sandboxBaseline();
  } else if (recovering) {
    const { runId, result } = JSON.parse(readFileSync(join(root, "receipt.json"), "utf8"));
    await recover("subagent_result", { id: runId, all: true }, result);
    console.log("Recovered", runId, switchingCache ? "after switching caches." : "using the offline runtime.");
  } else {
    const id = randomUUID(), prompt = "Return " + id, result = "Recovered " + id;
    const evidence = `result-${id}.txt`;
    writeFileSync(join(workspace, evidence), result);
    control(prompt, { answer: result, holdForForegroundExit: true });
    writeFileSync(join(workspace, "tool-call-" + hash(prompt) + ".json"), JSON.stringify({
      id: randomUUID(), name: "report_assignment_result",
      arguments: { status: "complete", reason: result, evidence: [{ path: evidence, explanation: result }] },
    }));
    const started = await call("subagent_spawn", { prompt, model: "test/model", tools: "read", callback: false }, true);
    record("assert-spawn", () => assert.ok(!started.isError && started.result.details?.runId, output(started)), "launch-id");
    // call() has observed the foreground process exit. Only now may its child complete.
    writeFileSync(join(workspace, "release-" + hash(prompt)), "");
    await recover("subagent_result", { id: started.result.details.runId, all: true }, result);
    const slow = "Wait " + randomUUID();
    control(slow, { sleepMs: 90000 });
    const second = await call("subagent_spawn", { prompt: slow, model: "test/model", tools: "read", callback: false });
    record("assert-long-spawn", () => assert.ok(!second.isError && second.result.details?.runId, output(second)), "launch-id");
    const deadline = Date.now() + 45000;
    await record("assert-worker-model", async () => {
      while (!existsSync(join(workspace, "request-" + hash(slow) + ".json"))) {
        assert.ok(Date.now() < deadline, "second worker never reached the model");
        await delay(100);
      }
    });
    if (process.platform === "win32") await record("fresh-windows-console", async () => {
      const ownerPid = kind => {
        const lock = join(agent, "server", kind + "-owner");
        const records = readdirSync(lock);
        assert.equal(records.length, 1);
        return String(JSON.parse(readFileSync(join(lock, records[0]))).pid);
      };
      const { stdout } = await execute(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(install, "subagent-console.ps1"), ownerPid("guardian"), ownerPid("daemon"),
          ...(process.argv.includes("--batch-session") ? ["-BatchSession"] : [])],
        { env, windowsHide: true, timeout: 15000 });
      const desktop = JSON.parse(stdout);
      assert.ok(!desktop.bootstrap.visible && !desktop.cli.visible);
      if (desktop.inputDesktop) assert.ok(desktop.control.visible);
      else assert.ok(process.argv.includes("--batch-session") && desktop.session === 0);
      console.log("Managed guardian and daemon window observation", desktop);
    }, "console-hidden");
    const stopped = await call("subagent_stop", { id: second.result.details.runId });
    record("assert-stop", () => assert.ok(!stopped.isError && /stop|cancel/i.test(output(stopped)), output(stopped)), "stopped-or-cancelled");
    const bg = await call("bg_task_spawn", { shell: false, argv: [process.execPath, "-e", `console.log(${JSON.stringify(result)})`] });
    const task = bg.result.details?.id;
    record("assert-background", () => assert.ok(!bg.isError && task, output(bg)), "launch-id");
    await recover("bg_task_log", { id: task }, result);
    if (process.platform === "win32") await record("fresh-windows-refusal", async () => {
      const refused = await call("subagent_spawn", { prompt: "Check required confinement", tools: "read", sandbox: true, callback: false });
      assert.equal(refused.result.details?.runId, undefined);
      assert.match(output(refused), /sandbox (?:is )?(?:unavailable|unsupported)/i);
      assert.match(output(refused), /win32|windows/i);
    }, "sandbox-refusal");
    record("fresh-receipt", () => writeFileSync(join(root, "receipt.json"), JSON.stringify({ runId: started.result.details.runId, result })));
    console.log("Fresh foreground processes recovered", result, "and stopped", second.result.details.runId);
  }
} finally {
  await record("ordinary-cleanup", async () => {
    await model.close();
    const deadline = Date.now() + 60000;
    while (existsSync(join(agent, "server/daemon-owner")) && Date.now() < deadline) await delay(500);
  });
}
