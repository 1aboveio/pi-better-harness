import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const platform = "win32-x64";
const consumers = ["pi-better-subagents", "pi-better-background-tasks"];
const readJson = path => JSON.parse(readFileSync(path, "utf8"));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const canonical = path => realpathSync.native(path);
const log = (step, evidence = {}) => console.log(JSON.stringify({ probe: "msix-managed", step, ...evidence }));
const importFile = path => import(pathToFileURL(path).href);
const require = createRequire(import.meta.url);
const harnessDir = dirname(require.resolve("pi-better-harness/package.json"));
const harnessRequire = createRequire(join(harnessDir, "package.json"));
const clients = consumers.map(name => join(dirname(harnessRequire.resolve(`${name}/package.json`)), "runtime-client"));
const artifactModule = client => importFile(join(client, "src/startup/artifact.mjs"));
const pinFor = client => readJson(join(client, "artifacts", `${platform}.json`));

async function prepare(cache, payload, builder) {
  const server = dirname(require.resolve("pi-better-server/package.json"));
  const harness = readJson(join(harnessDir, "package.json"));
  const packageJson = readJson(join(server, "package.json"));
  const { decodeServerArtifact, readPackagedServerArchive } = await artifactModule(clients[0]);
  const bytes = readPackagedServerArchive(server, platform);
  const artifact = { ...pinFor(clients[0]), bytes };
  assert.equal(packageJson.version, harness.dependencies[packageJson.name]);
  for (const [index, client] of clients.entries()) {
    const metadata = readJson(join(dirname(client), "package.json"));
    assert.equal(metadata.version, harness.dependencies[consumers[index]]);
    assert.equal(metadata.dependencies[packageJson.name], packageJson.version);
    assert.deepEqual(decodeServerArtifact({ ...pinFor(client), bytes }).build, artifact.build);
  }
  assert.equal(artifact.build.platform, platform);
  assert.equal(artifact.build.serverVersion, packageJson.version);
  assert.equal(artifact.build.nodeVersion, process.versions.node);
  const { stageLocalRuntime } = await importFile(join(clients[0], "src/startup/stage-local.mjs"));
  const runtime = await stageLocalRuntime({ artifact, installRoot: cache, onProgress: step => log(step, { cache }) });
  const { buildArtifact } = await importFile(builder);
  const manifestSha256 = buildArtifact(runtime.root, payload);
  log("prepared", { cache, payload, manifestSha256, build: runtime.build });
}

function tail(path) {
  if (!existsSync(path)) return undefined;
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size, 4096));
    const count = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8", 0, count).trim();
  } finally { closeSync(fd); }
}

function windowsProcessEvidence(os, pid, expectedStart, inspectModules = false) {
  const handle = os.openProcess(inspectModules ? 0x410 : 0x1000, 0, pid);
  assert.ok(handle, `Cannot open PID ${pid} (Win32 ${os.lastError()})`);
  try {
    const created = Buffer.alloc(8);
    assert.ok(os.processTimes(handle, created, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)), `Cannot read PID ${pid} creation time`);
    const start = created.readBigUInt64LE().toString();
    if (expectedStart) assert.equal(start, expectedStart, `PID ${pid} was replaced`);
    const name = Buffer.alloc(512), length = Buffer.alloc(4);
    length.writeUInt32LE(name.length / 2);
    const packageOf = os.kernel.func("int GetPackageFullName(void *process, void *length, void *name)");
    const error = packageOf(handle, length, name);
    assert.ok(error === 0 || error === 15700, `GetPackageFullName for PID ${pid} returned Win32 ${error}`);
    const packageFullName = error ? null : name.toString("utf16le", 0, (length.readUInt32LE() - 1) * 2);
    const result = { pid, start, packageFullName };
    if (inspectModules) {
      const enumerate = os.kernel.func("int K32EnumProcessModules(void *process, void *modules, uint32_t size, void *needed)");
      const modulePath = os.kernel.func("uint32_t K32GetModuleFileNameExW(void *process, void *module, void *path, uint32_t length)");
      const modules = Buffer.alloc(8192), needed = Buffer.alloc(4), path = Buffer.alloc(65536);
      assert.ok(enumerate(handle, modules, modules.length, needed), `Cannot inspect PID ${pid} modules (Win32 ${os.lastError()})`);
      assert.ok(needed.readUInt32LE() <= modules.length, `PID ${pid} module list exceeded fixture capacity`);
      result.images = [];
      for (let offset = 0; offset < needed.readUInt32LE(); offset += 8) {
        const size = modulePath(handle, modules.readBigUInt64LE(offset), path, path.length / 2);
        assert.ok(size && size < path.length / 2, `Cannot read PID ${pid} module path (Win32 ${os.lastError()})`);
        result.images.push(path.toString("utf16le", 0, size * 2));
      }
    }
    return result;
  } finally { os.close(handle); }
}

async function run(root, install, packageFullName, alias, testCase, anchor, sid, manifestSha256,
  phase = "single", packageVersion, versionSha256) {
  const recovering = phase === "upgrade" || phase === "rollback";
  const state = canonical(root);
  const agentDir = join(state, "agent"), serverDir = join(state, "server"), workspace = join(state, "project"), temp = join(state, "temp");
  const cache = join(state, "cache-control");
  const sdk = join(dirname(harnessDir), "@earendil-works", "pi-coding-agent");
  const cli = join(sdk, readJson(join(sdk, "package.json")).bin.pi);
  const installedRuntime = join(install, "runtime");
  const node = join(install, "node.exe");
  const pin = pinFor(clients[0]);
  const manifestBytes = readFileSync(join(installedRuntime, "manifest.json"));
  assert.equal(hash(manifestBytes), manifestSha256, "Installed C1 manifest differs from the signed input");
  const manifest = JSON.parse(manifestBytes);
  assert.deepEqual(manifest.build, pin.build);
  assert.equal(hash(readFileSync(node)), manifest.node.executableSha256);
  const koffi = "node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node";
  const sdkEntry = "node_modules/@earendil-works/pi-coding-agent/dist/index.js";
  const code = Object.fromEntries(["src/cli.ts", "src/server.ts", sdkEntry, koffi].map(name => {
    const path = join(installedRuntime, name);
    const sha256 = hash(readFileSync(path));
    assert.equal(sha256, manifest.entries[name], `Installed code pin for ${path}`);
    return [name, { path, sha256 }];
  }));
  const versionModule = packageVersion && join(install, "msix-managed-version.mjs");
  if (versionModule) assert.equal(hash(readFileSync(versionModule)), versionSha256, "Installed version module differs from the signed input");
  log("installed-code", { testCase, phase, packageVersion, packageFullName, install, node,
    nodeSha256: manifest.node.executableSha256, manifestSha256, versionModule, versionSha256, code });

  for (const path of [agentDir, serverDir, workspace, temp, cache]) {
    if (recovering) assert.ok(statSync(path).isDirectory() && canonical(path) === path, `Expected retained state directory ${path}`);
    else mkdirSync(path);
  }
  const { checkLocalRuntimeRoot } = await importFile(join(clients[0], "src/startup/stage-local.mjs"));
  const { observeCacheAdmission } = await import("./managed-entry-probe.mjs");
  const admission = observeCacheAdmission(cache, testCase, resolve(anchor), checkLocalRuntimeRoot);
  log("cache-policy-control", { testCase, phase, admission });
  assert.equal(admission.status, testCase === "strict" ? "admitted" : "refused", JSON.stringify(admission));

  // Writable state is an ancestor of the stock Server's cwd. A unique, inert
  // package there must be visible to a workspace resolver and absent from code ancestry.
  const markerName = "pi-msix-marker-" + randomUUID();
  const marker = join(state, "node_modules", markerName);
  mkdirSync(marker, { recursive: true });
  writeFileSync(join(marker, "package.json"), JSON.stringify({ name: markerName, main: "marker.json" }));
  const markerPath = join(marker, "marker.json");
  writeFileSync(markerPath, JSON.stringify({ fixture: "outside-data" }));

  const { userSid, windowsApi } = await importFile(join(clients[0], "src/runtime/windows-native.mjs"));
  const { socketPathFor } = await importFile(join(clients[0], "src/runtime/socket.mjs"));
  const { inspectDaemonOwner } = await importFile(join(clients[0], "src/daemon-owner.mjs"));
  const os = windowsApi();
  assert.equal(userSid(), sid);
  const foreground = windowsProcessEvidence(os, process.pid);
  assert.equal(foreground.packageFullName, null, "Runner must be an unpackaged foreground");
  log("foreground", { testCase, phase, sid, ...foreground });

  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piBetterHarness: { runtime: { executionMode: "managed" } } }));
  const { continuationModels, startContinuationModel } = await import("./subagent-offline-model.mts");
  const requests = [];
  const foregroundPrompts = new Set();
  const model = await startContinuationModel(workspace, prompt => requests.push(prompt));
  const modelFile = join(agentDir, "models.json");
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SERVER_DIR: serverDir,
    TEMP: temp, TMP: temp, PI_SERVER_RUNTIME_ROOT: cache, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
    PI_SERVER_RUNTIME_IDLE_MS: "45000", PI_SERVER_DAEMON_IDLE_MS: "12000",
    PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) };
  const statusArgs = client => [join(client, "src/runtime/status-cli.mjs"), "--start"];
  const invoke = (argv, launchEnv = env) => execute(process.execPath, argv, {
    cwd: workspace, env: launchEnv, windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
  });
  const controlFile = (name, prompt) => join(workspace, `${name}-${hash(prompt)}`);
  function requestFingerprint(prompt) {
    const file = controlFile("request", prompt) + ".json";
    return { sha256: hash(readFileSync(file)), modified: statSync(file, { bigint: true }).mtimeNs.toString() };
  }
  async function tool(name, args) {
    const prompt = `${name} ${randomUUID()}`;
    foregroundPrompts.add(prompt);
    writeFileSync(controlFile("tool-call", prompt) + ".json", JSON.stringify({ name, arguments: args }));
    const child = invoke([cli, "--no-extensions", "--no-skills", "--session", join(state, "foreground.jsonl"),
      ...["sandbox", "background-tasks", "subagents"].flatMap(extension => ["--extension", join(harnessDir, "extensions", extension, "index.ts")]),
      "--tools", `read,${name}`, "--model", "test/model", "--mode", "json", "-p", prompt]);
    child.child.stdin.end();
    const { stdout, stderr } = await child;
    const result = stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(JSON.parse)
      .find(event => event.type === "tool_execution_end" && event.toolName === name);
    assert.ok(result, `${name} returned no tool result: ${stderr.slice(-2000)} ${stdout.slice(-2000)}`);
    const text = result.result.content.map(item => item.text ?? "").join("\n");
    assert.ok(!result.isError, `${name}: ${text}`);
    return { text, details: result.result.details };
  }
  async function recover(name, args, expected) {
    const deadline = Date.now() + 45_000;
    do {
      const { text, details } = await tool(name, args);
      if (name === "bg_task_log") assert.equal(details?.executionMode, "managed", text);
      else {
        assert.notEqual(details?.executionMode, "direct", text);
        assert.doesNotMatch(text, /Outcome r\d+: failed| · failed · /i);
      }
      if (text.includes(expected) && (name !== "subagent_result" || /Outcome r\d+: complete| · completed · /i.test(text))) return;
      await delay(250);
    } while (Date.now() < deadline);
    throw new Error(`${name} did not return the fixture result for ${args.id}`);
  }

  let active, step;
  const snapshotOwner = kind => inspectDaemonOwner(serverDir, kind);
  async function launch(generation) {
    const logs = join(state, phase === "single" ? `server-${generation}` : `server-${phase}-${generation}`);
    const child = spawn(alias, ["--managed-server"], { cwd: state,
      env: { ...env, PI_MSIX_MANAGED_LOG: logs, PI_MSIX_ANCESTOR_MARKER: markerName, PI_MSIX_MANAGED_VERSION_PROBE: versionModule ? "1" : "0" },
      windowsHide: true, stdio: "ignore" });
    active = { child, logs, exited: false };
    const thisRun = active;
    thisRun.exit = new Promise(resolve => {
      function done(result) { thisRun.exited = true; resolve(result); }
      child.once("error", error => done({ error }));
      child.once("exit", (code, signal) => done({ code, signal }));
    });
    const deadline = Date.now() + 45_000;
    while (!thisRun.exited && snapshotOwner().status !== "live" && Date.now() < deadline) await delay(100);
    if (thisRun.exited) {
      const result = await thisRun.exit;
      throw new Error(`Alias exited before Managed ownership (${result.error?.message ?? result.signal ?? result.code}). See ${logs}.*.log and ${join(serverDir, "daemon.log")}`);
    }
    assert.equal(snapshotOwner().status, "live", `Packaged daemon did not claim ownership. See ${logs}.*.log and ${join(serverDir, "daemon.log")}`);
    // Use the installed CLI's passive probe until the pipe listens. A normal
    // --start below exercises the public production attach path for both clients.
    const passive = [statusArgs(clients[0])[0]];
    for (;;) {
      try { await invoke(passive); break; }
      catch (error) {
        if (thisRun.exited || Date.now() >= deadline || !/Win32 (?:2|231)\)/.test(error.stderr ?? "")) throw error;
      }
      await delay(100);
    }
    let identity;
    for (const client of clients) {
      const { stdout, stderr } = await invoke(statusArgs(client));
      assert.doesNotMatch(stderr, /Runtime: (?:probe|staged)|Using runtime cache/i);
      const observed = JSON.parse(stdout);
      assert.deepEqual(observed.build, pin.build);
      assert.equal(observed.nodeVersion, pin.build.nodeVersion);
      assert.equal(observed.agentDir, agentDir);
      assert.equal(observed.serverDir, serverDir);
      if (identity) assert.equal(observed.instanceId, identity.instanceId);
      identity = observed;
    }
    const guardian = snapshotOwner("guardian-owner"), daemon = snapshotOwner();
    assert.equal(guardian.status, "live");
    assert.equal(daemon.status, "live");
    assert.equal(daemon.owner.token, identity.instanceId);
    const launcher = windowsProcessEvidence(os, child.pid);
    const guardianProcess = windowsProcessEvidence(os, guardian.owner.pid, guardian.owner.start);
    const daemonProcess = windowsProcessEvidence(os, daemon.owner.pid, daemon.owner.start, true);
    for (const process of [launcher, guardianProcess, daemonProcess]) assert.equal(process.packageFullName, packageFullName);
    const images = [node, code[koffi].path, ...["kernel32.dll", "advapi32.dll", "ntdll.dll"].map(name => join(process.env.SystemRoot, "System32", name))];
    const imagePath = path => path.replace(/^\\\\\?\\(?=[a-z]:\\)/i, "").toLowerCase();
    for (const expected of images) {
      assert.ok(daemonProcess.images.some(path => imagePath(path) === imagePath(expected)), `Missing ${expected} in PID ${daemonProcess.pid} images: ${daemonProcess.images.join(", ")}`);
    }
    assert.match(tail(logs + ".launcher.log"), new RegExp(`Guardian PID ${guardianProcess.pid}, package `));
    const observedLoads = readFileSync(logs + ".loads.log", "utf8").trim().split(/\r?\n/).map(JSON.parse)
      .filter(entry => entry.pid === daemonProcess.pid);
    if (versionModule) {
      const witnesses = observedLoads.filter(entry => entry.versionModule);
      assert.equal(witnesses.length, 1, "Expected one signed version witness from the verified daemon");
      assert.equal(witnesses[0].packageVersion, packageVersion);
      assert.equal(imagePath(witnesses[0].versionModule), imagePath(versionModule));
    }
    const control = observedLoads.find(entry => entry.cwdResolution);
    assert.equal(control?.cwdResolution, markerPath);
    assert.deepEqual(control.codeResolution, { code: "MODULE_NOT_FOUND" });
    assert.deepEqual(readJson(control.cwdResolution), { fixture: "outside-data" });
    const loaded = observedLoads.flatMap(entry => entry.loaded ? [entry.loaded.toLowerCase()] : []);
    assert.deepEqual(loaded.sort(), ["src/cli.ts", "src/server.ts", sdkEntry].map(name => code[name].path.toLowerCase()).sort());
    log("managed-identity", { testCase, phase, generation, socket: socketPathFor(serverDir), identity, launcher, guardianProcess, daemonProcess, observedLoads });
    return daemon.owner;
  }

  function assertCleanCheckpoint(owner) {
    const checkpoint = readJson(join(serverDir, "clean-stop.json"));
    assert.equal(checkpoint.reason, "clean-stop");
    assert.equal(checkpoint.pid, owner.pid);
    assert.equal(checkpoint.token, owner.token);
    for (const kind of [undefined, "guardian-owner"]) assert.equal(snapshotOwner(kind).status, "missing");
  }
  async function cleanStop(owner) {
    const result = await Promise.race([active.exit, delay(70_000, null, { ref: false })]);
    assert.equal(result?.code, 0, result?.error?.message ?? `Packaged launcher did not exit cleanly. See ${active.logs}.*.log`);
    assertCleanCheckpoint(owner);
    log("clean-stop", { testCase, phase, pid: owner.pid, instanceId: owner.token });
  }

  const receiptPath = name => join(state, `${name}-receipt.json`);
  async function readResults(receipt, owner) {
    await recover("bg_task_log", { id: receipt.taskId }, receipt.output);
    await recover("subagent_result", { id: receipt.runId, all: true }, receipt.output);
    assert.equal(snapshotOwner().owner?.token, owner.token, "Offline reads changed the verified Managed owner");
  }

  async function createResults(owner) {
    const token = randomUUID(), output = `Recovered ${token}`;
    step = "Managed background task";
    const bg = await tool("bg_task_spawn", { shell: false, callback: false, argv: [node, "-e", `console.log(${JSON.stringify(output)})`] });
    assert.equal(bg.details?.executionMode, "managed", bg.text);
    assert.ok(bg.details.id, bg.text);
    await recover("bg_task_log", { id: bg.details.id }, output);
    log("background-result", { testCase, phase, taskId: bg.details.id });

    step = "Managed subagent";
    const prompt = `Return ${token}`, evidence = "retained-result.txt";
    writeFileSync(join(workspace, evidence), output);
    writeFileSync(controlFile("control", prompt) + ".json", JSON.stringify({ answer: output, holdForForegroundExit: true }));
    writeFileSync(controlFile("tool-call", prompt) + ".json", JSON.stringify({ name: "report_assignment_result",
      arguments: { status: "complete", reason: output, evidence: [{ path: evidence, explanation: output }] } }));
    const subagent = await tool("subagent_spawn", { prompt, model: "test/model", tools: "read", callback: false, sandbox: false });
    assert.equal(subagent.details?.executionMode, "managed", subagent.text);
    assert.ok(subagent.details.runId, subagent.text);
    writeFileSync(controlFile("release", prompt), "");
    await recover("subagent_result", { id: subagent.details.runId, all: true }, output);
    assert.ok(existsSync(controlFile("request", prompt) + ".json"), "Real worker did not reach the loopback model");
    assert.equal(snapshotOwner().owner?.token, owner.token, "Fresh tasks changed the verified Managed owner");
    log("subagent-result", { testCase, phase, runId: subagent.details.runId });
    return { taskId: bg.details.id, runId: subagent.details.runId, output, prompt };
  }

  try {
    writeFileSync(modelFile, JSON.stringify(continuationModels(model.baseUrl)));
    let baseline, previous;
    if (recovering) {
      step = "verify retained receipts and previous clean checkpoint";
      baseline = readJson(receiptPath("baseline"));
      previous = phase === "upgrade" ? baseline : readJson(receiptPath("upgrade"));
      assert.equal(baseline.state, state);
      assert.equal(previous.state, state);
      assert.notEqual(previous.packageFullName, packageFullName);
      if (phase === "rollback") assert.equal(packageFullName, baseline.packageFullName);
      assertCleanCheckpoint(previous.owner);
      assert.deepEqual(requestFingerprint(baseline.prompt), baseline.request);
    }
    step = "first package launch and installed Managed attach";
    const first = await launch(1);
    if (recovering) {
      step = "recover baseline background task and subagent receipts";
      assert.notEqual(first.token, baseline.owner.token);
      assert.notEqual(first.token, previous.owner.token);
      await readResults(baseline, first);
      step = "clean idle shutdown after recovery";
      await cleanStop(first);
      step = "verify recovery caused no new worker requests";
      const workerRequests = requests.filter(prompt => !foregroundPrompts.has(prompt)).length;
      assert.equal(workerRequests, 0, "Retained-result reads triggered a worker model request");
      assert.deepEqual(requestFingerprint(baseline.prompt), baseline.request, "Original worker request record changed");
      log("offline-recovery", { testCase, phase, state, packageFullName, previousInstanceId: previous.owner.token, instanceId: first.token,
        taskId: baseline.taskId, runId: baseline.runId, workerRequests });
      if (phase === "upgrade") writeFileSync(receiptPath("upgrade"), JSON.stringify({ state, packageFullName, owner: first }), { flag: "wx" });
    } else {
      const receipt = await createResults(first);
      step = "first clean idle shutdown";
      await cleanStop(first);
      const workerRequests = requests.filter(message => message === receipt.prompt).length;
      if (phase === "baseline") {
        step = "record baseline receipts";
        assert.ok(workerRequests > 0, "Baseline worker did not reach the loopback model");
        writeFileSync(receiptPath("baseline"), JSON.stringify({ ...receipt, state, packageFullName, owner: first,
          request: requestFingerprint(receipt.prompt) }), { flag: "wx" });
        log("baseline-receipts", { testCase, phase, state, packageFullName, instanceId: first.token,
          taskId: receipt.taskId, runId: receipt.runId, workerRequests });
      } else {
        step = "second package launch and offline retained results";
        const second = await launch(2);
        assert.notEqual(first.token, second.token);
        await readResults(receipt, second);
        assert.equal(requests.filter(message => message === receipt.prompt).length, workerRequests, "Offline reads ran the subagent again");
        log("offline-recovery", { testCase, instanceId: second.token, taskId: receipt.taskId, runId: receipt.runId });
        step = "second clean idle shutdown";
        await cleanStop(second);
      }
    }
    step = "confirm attach left the configured cache unused";
    assert.deepEqual(readdirSync(cache), [], `Unexpected cache contents at ${cache}`);
  } catch (error) {
    log("failure", { testCase, phase, failedStep: step, message: error.message, stderr: error.stderr?.slice(-4096), logRoot: state });
    for (const path of [join(serverDir, "daemon.log"), ...["launcher", "stdout", "stderr", "loads"].map(kind => `${active?.logs}.${kind}.log`)]) {
      try { log("log-tail", { path, tail: tail(path) }); }
      catch (failure) { log("log-read-failure", { path, message: failure.message }); }
    }
    throw error;
  } finally {
    try {
      if (active && !active.exited) {
        active.child.kill();
        const result = await Promise.race([active.exit, delay(5000, null, { ref: false })]);
        if (!result || result.error) log("cleanup-failure", { testCase, message: result?.error?.message ?? "Alias did not exit after termination" });
      }
    } catch (error) { log("cleanup-failure", { testCase, message: error.message }); }
    try { await model.close(); }
    catch (error) { log("cleanup-failure", { testCase, message: error.message }); }
  }
  log("passed", { testCase, phase });
}

try {
  assert.equal(`${process.platform}-${process.arch}`, platform);
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "prepare" && args.length === 3) await prepare(...args.map(path => resolve(path)));
  else if (mode === "run" && [8, 11].includes(args.length)) {
    if (args.length === 11) {
      const [phase, version, versionSha256] = args.slice(8);
      assert.ok(["baseline", "upgrade", "rollback"].includes(phase), `Unknown package phase: ${phase}`);
      assert.equal(version, phase === "upgrade" ? "2.0.0.0" : "1.0.0.0", `Unexpected package version for ${phase}`);
      assert.match(versionSha256, /^[a-f0-9]{64}$/, "Expected the signed version-module SHA-256 pin");
    }
    await run(...args);
  } else {
    throw new Error("Expected prepare <cache> <payload> <builder> or run <state> <install> <package> <alias> <case> <anchor> <sid> <manifest-sha256> [<baseline|upgrade|rollback> <version> <version-module-sha256>]");
  }
} catch (error) {
  log("error", { message: error.message, stack: error.stack, stderr: error.stderr?.slice(-4096) });
  process.exitCode = 1;
}
