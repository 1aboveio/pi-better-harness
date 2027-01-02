import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, relative, sep, win32 } from "node:path";

export function attestInstalledPackages(npm, generation, integrity, { hidden = false, goalPermissionSha256, goalTarball } = {}) {
  const json = path => JSON.parse(readFileSync(path, "utf8"));
  const root = realpathSync(npm);
  const harnessPath = join(root, "node_modules/pi-better-harness/package.json");
  const harness = json(harnessPath);
  const names = Object.keys(generation).filter(name => name !== "pi-better-harness");
  const goal = "pi-better-goal";
  const permissionPath = "pi-better-goal/src/permission-hold.ts";
  // A and B reuse the npm prefix. Resolve in a fresh process after each reification.
  const specifiers = [...names.map(name => `${name}/package.json`), ...(names.includes(goal) ? [permissionPath] : [])];
  const resolved = JSON.parse(execFileSync(process.execPath, ["-e", `
    const requireFromHarness = require('node:module').createRequire(process.argv[1]);
    const specifiers = JSON.parse(process.argv[2]);
    process.stdout.write(JSON.stringify(Object.fromEntries(specifiers.map(specifier => [specifier, requireFromHarness.resolve(specifier)]))));
  `, harnessPath, JSON.stringify(specifiers)], { encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 }));
  const locks = ["package-lock.json", ...(hidden ? ["node_modules/.package-lock.json"] : [])];
  const packages = locks.map(path => json(join(root, path)).packages);
  for (const [name, version] of Object.entries(generation)) {
    const manifest = realpathSync(name === "pi-better-harness" ? harnessPath : resolved[`${name}/package.json`]);
    const directory = dirname(manifest);
    const key = relative(root, directory).split(sep).join("/");
    const hoisted = `node_modules/${name}`;
    assert.ok(key === hoisted || key === `node_modules/pi-better-harness/${hoisted}`, `Unexpected installed location for ${name}: ${key}`);
    const installed = json(manifest);
    assert.equal(installed.name, name);
    assert.equal(installed.version, version, `Installed version for ${name}`);
    if (name !== "pi-better-harness") assert.equal(harness.dependencies?.[name], version, `Harness pin for ${name}`);
    const expected = integrity[`${name}@${version}`];
    assert.match(expected ?? "", /^sha512-[A-Za-z0-9+/]+=*$/, `Missing archive witness for ${name}@${version}`);
    for (const [index, lock] of packages.entries()) {
      const label = `${locks[index]} ${key}`;
      assert.equal(lock[key]?.version, version, `${label} version`);
      assert.equal(lock[key]?.integrity, expected, `${label} archive integrity`);
      if (name === "pi-better-goal" && goalTarball) assert.equal(lock[key]?.resolved, goalTarball, `${label} Goal archive source`);
    }
    if (name === "pi-better-goal") {
      assert.match(goalPermissionSha256 ?? "", /^[a-f0-9]{64}$/, "Missing Goal permission-hold witness");
      const permission = realpathSync(resolved[permissionPath]);
      assert.equal(permission, join(directory, "src", "permission-hold.ts"), "Goal permission-hold escaped the resolved package");
      assert.equal(createHash("sha256").update(readFileSync(permission)).digest("hex"), goalPermissionSha256, "Installed Goal permission-hold bytes");
    }
  }
}

export const targetedStages = ["worker-readiness", "active-update", "ownership", "cancellation", "result-delivery"];
const update = ["worker-ready", "b-ready", "live-owner"];
const ownership = [...update, "ownership-checked"];
const plans = {
  "worker-readiness": ["worker-ready"],
  "active-update": update,
  ownership,
  cancellation: [...ownership, "cancelled"],
  "result-delivery": [...ownership, "result-delivered"],
  full: [...ownership, "result-delivered", "cancelled", "full-checks"],
};

export function fixtureStage(name) {
  assert.ok(Object.hasOwn(plans, name), `Unknown Embedded stage ${name}. Expected ${[...targetedStages, "full"].join(", ")}`);
  return name;
}

export function embeddedInvocation({ scenario, hostedCheck, nextPacks, evidence, approval, approvalSha256 } = {}) {
  assert.ok(hostedCheck === undefined || (scenario === undefined && ["lifecycle", "policy"].includes(hostedCheck)),
    "Invalid hosted Embedded check");
  if (scenario === undefined) {
    assert.ok([nextPacks, evidence, approval, approvalSha256].every(value => value === undefined), "Embedded inputs require an explicit stage");
    return { stage: "full", hosted: true, driverMs: 240_000, launcherMs: 360_000 };
  }
  const stage = fixtureStage(scenario);
  assert.ok(nextPacks?.length && evidence, "Explicit Embedded stages require exact B packs and a local evidence directory");
  if (stage === "full") {
    assert.ok(approval && /^[a-f0-9]{64}$/.test(approvalSha256 ?? ""), "Full requires the controller-approved manifest and its SHA-256");
  } else assert.ok(approval === undefined && approvalSha256 === undefined, "Admission evidence applies only to full");
  return { stage, hosted: false, driverMs: fixtureDeadlineMs(stage) + 90_000, launcherMs: fixtureDeadlineMs(stage) + 270_000 };
}

// These are fixture watchdogs. Startup latencies are separate evidence.
export const foregroundReadyMs = 180_000;

// Public CI gets a fixed category only. Tool errors can contain local paths or user input.
export function backgroundLaunchKind(reply) {
  if (reply?.isError === false) {
    if (reply.result?.details?.executionMode !== "embedded") return "wrong-mode";
    return reply.result.details.id ? "ok" : "missing-id";
  }
  const text = reply?.result?.content?.[0]?.text;
  if (typeof text !== "string") return "other";
  if (/store-busy|another process is writing|database is locked/i.test(text)) return "store-busy";
  if (/watchdog|worker unresponsive/i.test(text)) return "watchdog";
  if (/timeout|timed out|deadline exceeded/i.test(text)) return "timeout";
  if (/permission|denied|EACCES|EPERM/i.test(text)) return "permission";
  if (/unavailable|not ready/i.test(text)) return "unavailable";
  return "other";
}

export function embeddedFailureKind(error) {
  switch (error?.code) {
    case "ERR_ASSERTION": return "assertion";
    case "EMBEDDED_WORKER_TIMEOUT": return "worker-timeout";
    case "ETIMEDOUT": return "timeout";
    default: return "error";
  }
}

export function writeEmbeddedDiagnostic(layer, stage, kind, error) {
  const location = String(error?.stack ?? "").match(/installed-embedded\.acceptance\.mjs:([0-9]{1,6}):([0-9]{1,6})\b/);
  const status = Number.isInteger(error?.status) && Math.abs(error.status) <= 0xffffffff ? error.status : 0;
  try { writeSync(1, ["PI_EMBEDDED_DIAGNOSTIC", layer, stage, kind, location?.[1] ?? 0, location?.[2] ?? 0, status].join("\t") + "\n"); }
  catch { /* A closed diagnostic pipe must not interfere with teardown. */ }
}

export const fixtureDeadlineMs = stage => ({ "worker-readiness": 240_000, "active-update": 535_000,
  ownership: 600_000, cancellation: 660_000, "result-delivery": 660_000, full: 1_080_000 })[fixtureStage(stage)];

export function assertEmbeddedCancellationReply(reply, { id, request_id }, operationId) {
  assert.equal(reply.isError, false, "Background stop tool failed");
  const [content] = reply.result.content;
  assert.equal(content?.type, "text", "Background stop must return cancellation text");
  const [request, status] = content.text.split(/\r?\n/, 2);
  assert.equal(request, `Cancellation request: ${request_id}`, "Background stop must acknowledge the exact request");
  assert.equal(status, `${id} process: cancelled (terminal)`, "Background stop must report the original task as cancelled and terminal");
  const { executionMode, backgroundOwnership } = reply.result.details ?? {};
  assert.equal(executionMode, "embedded", "Background stop must use the Embedded route");
  assert.equal(backgroundOwnership?.id, id, "Protected Background response must identify the original task");
  assert.equal(backgroundOwnership?.operationId, operationId, "Protected Background response must identify the original operation");
  // The native grant scopes the caller's request ID to its owner and task.
  const { kind, sessionId, workspace } = backgroundOwnership.owner;
  const identity = JSON.stringify([{ kind, sessionId, workspace }, request_id, id]);
  return `native-stop:${createHash("sha256").update(identity).digest("hex")}`;
}

export function assertEmbeddedCancellationReceipt(database, operationId, requestKey) {
  const rows = database.prepare("SELECT request_key, result_json FROM task_cancellation_requests WHERE operation_id = ?").all(operationId);
  assert.equal(rows.length, 1, "Expected one cancellation request for the original Background operation");
  assert.equal(rows[0].request_key, requestKey, "Expected the original cancellation key");
  const result = JSON.parse(rows[0].result_json);
  assert.equal(result?.status, "cancelled", "Cancellation request must record a cancelled result");
  assert.equal(result?.terminal, true, "Cancellation request must record a terminal result");
}

export async function sampleActiveRpc(scenario, rpc) {
  if (scenario !== "full") return undefined;
  const timings = [];
  for (let index = 0; index < 12; index++) {
    const at = performance.now();
    await rpc("get_state");
    timings.push(performance.now() - at);
  }
  timings.sort((a, b) => a - b);
  return { samples: timings.length, median: timings[6], max: timings.at(-1), samplingIntervalMs: 30 };
}

export function windowsProcessSampler(launch = args => {
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return spawn(powershell, args, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
}) {
  let host;
  const close = async () => {
    if (!host) return;
    const { child, closed } = host;
    host = undefined;
    child.kill("SIGKILL");
    await closed;
  };
  const start = () => {
    // Reuse the shell and loaded CIM cmdlet. Each request still enumerates the
    // current processes, and EOF ends the sampler if the driver exits.
    const child = launch(["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " +
      "while ([Console]::ReadLine() -eq 'sample') { " +
      "$rows = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine,CreationDate); " +
      "[Console]::WriteLine((ConvertTo-Json -Compress -InputObject $rows)) }"]);
    let rejectSample, terminalError;
    const fail = error => {
      terminalError ??= error;
      rejectSample?.(terminalError);
    };
    const closed = new Promise(resolve => child.once("close", (code, signal) => {
      fail(new Error(`Windows process inventory sampler exited (${code ?? signal})`));
      resolve();
    }));
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    const sample = timeout => new Promise((resolve, reject) => {
      if (terminalError) return reject(terminalError);
      const chunks = [];
      let bytes = 0;
      const finish = (callback, value) => {
        clearTimeout(timer);
        child.stdout.off("data", receive);
        rejectSample = undefined;
        callback(value);
      };
      const receive = chunk => {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) return fail(new Error("Windows process inventory exceeded 4 MiB"));
        chunks.push(chunk);
        if (!chunk.includes(10)) return;
        try {
          const rows = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
          assert.ok(Array.isArray(rows), "Windows process inventory must be an array");
          finish(resolve, rows);
        } catch (error) { fail(error); }
      };
      const timer = setTimeout(() => fail(Object.assign(new Error("Windows process inventory timed out"), { code: "ETIMEDOUT" })), timeout);
      rejectSample = error => finish(reject, error);
      child.stdout.on("data", receive);
      child.stdin.write("sample\n");
    });
    return { child, closed, sample };
  };
  return {
    async sample(timeout = 15000) {
      host ??= start();
      try { return await host.sample(timeout); }
      catch (error) { await close(); throw error; }
    },
    close,
  };
}

function processGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
}

export async function waitForDetachedExit(initial, { timeoutMs, gone = processGone, sample, now = () => performance.now(), pause = delay }) {
  const deadline = now() + timeoutMs;
  // CIM can still list an exited runner or reveal a late helper. Probe known
  // PIDs cheaply, then require a fresh empty inventory within one budget.
  let pending = initial;
  while (now() < deadline) {
    if (pending.every(row => gone(row.ProcessId))) {
      const remaining = deadline - now();
      if (remaining <= 0) break;
      const current = await sample(Math.ceil(remaining));
      if (now() >= deadline) break;
      pending = current.owned;
      if (pending.length === 0) return current;
    }
    const remaining = deadline - now();
    if (remaining > 0) await pause(Math.min(30, remaining));
  }
  throw Object.assign(new Error("Detached Background runner did not release its generation"), { code: "ETIMEDOUT" });
}

export function ownedProcessLedger() {
  const known = new Map();
  return {
    remember(owned) {
      for (const { ProcessId: pid, CreationDate: created } of owned) {
        const identities = known.get(pid) ?? new Set();
        // An identified reused PID cannot erase an earlier fixture identity.
        identities.add(created ?? null);
        known.set(pid, identities);
      }
    },
    observe(processes) {
      const current = new Map(processes?.map(row => [row.ProcessId, row.CreationDate]));
      return [...known].flatMap(([pid, identities]) => [...identities].map(created => {
        let state = "unknown";
        if (processes && !current.has(pid)) state = "absent";
        else if (created && current.get(pid)) state = current.get(pid) === created ? "alive" : "reused";
        return { pid, created, state };
      }));
    },
  };
}

export function assertOwnedProcessesGone(sampled, known) {
  assert.ok(sampled && known.every(row => row.state === "absent" || row.state === "reused"), "Known process cleanup is incomplete");
}

export function stageRun(name, now = () => performance.now(), hostedCheck) {
  let plan = plans[fixtureStage(name)];
  if (hostedCheck !== undefined) {
    assert.equal(name, "full");
    if (hostedCheck === "lifecycle") plan = [...plan.slice(0, -1), "lifecycle-checked"];
    else {
      assert.equal(hostedCheck, "policy");
      plan = ["policy-state-ready", "policy-checked"];
    }
  }
  const start = now(), deadline = start + fixtureDeadlineMs(name);
  const checkpoints = [];
  const remaining = (limit = Infinity) => {
    const ms = Math.min(limit, deadline - now());
    assert.ok(ms > 0, `Embedded ${name} watchdog expired`);
    return ms;
  };
  return {
    checkpoints,
    remaining,
    needs: phase => plan.includes(phase),
    mark(phase) {
      remaining();
      assert.equal(phase, plan[checkpoints.length], `Embedded ${name} prerequisite missing for ${phase}`);
      checkpoints.push({ phase, elapsedMs: Math.round(now() - start) });
    },
    assertLiveOwner(gate) {
      remaining();
      assert.ok(checkpoints.some(entry => entry.phase === "ownership-checked"), "Release requires verified B readiness and a live owner");
      assert.equal(gate?.state, "waiting", "The admitted worker must still be held");
    },
    finish() {
      remaining();
      assert.deepEqual(checkpoints.map(entry => entry.phase), plan);
    },
  };
}

const sha256 = /^[a-f0-9]{64}$/;
const revision = /^[a-f0-9]{40}$/;
const attemptId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const receiptDigests = ["archiveSha256", "sourceSha256", "bindingSha256", "evidenceSha256"];
const cleanupFields = ["ordinaryProfileRemoved", "ordinaryAccountRemoved", "jobsAndProcessesGone", "schedulerTasksAbsent",
  "holdsClosed", "generationLeasesClosed", "databaseAndSidecarsRemoved", "attemptSecretsRemoved", "transportQuiescent"];

function pinnedBytes(path, digest, limit = 65536) {
  assert.match(digest, sha256, "Expected a reviewed SHA-256");
  assert.ok(lstatSync(path).isFile(), "Expected a regular admission file");
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= limit, "Invalid admission file size");
    const buffer = Buffer.alloc(stat.size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (!count) break;
      bytes += count;
    }
    assert.equal(bytes, stat.size, "Admission file size changed");
    const body = buffer.subarray(0, bytes);
    assert.equal(createHash("sha256").update(body).digest("hex"), digest, "Admission file checksum mismatch");
    return body;
  } finally { closeSync(fd); }
}

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const pinnedJson = (path, digest) => JSON.parse(pinnedBytes(path, digest).toString("utf8"));

export function checkStageSource(source, stage, inputs) {
  assert.equal(source.stage, stage, "Stage source scenario mismatch");
  assert.match(source.fixtureRevision, revision);
  assert.match(source.candidateRevision, revision);
  assert.deepEqual(source.inputs, inputs, "Protected stage source inputs differ from clean fixture inputs");
  return source;
}

export function verifyCaptureSource(sourcePath, sourceSha256, attempt, stage, inputs) {
  assert.match(attempt, attemptId);
  assert.ok(targetedStages.includes(stage), "Expected a targeted capture stage");
  checkStageSource(pinnedJson(sourcePath, sourceSha256), stage, inputs);
}

export function stageResultRow(stage, attempt, sourceSha256, checkpoints) {
  assert.match(attempt, attemptId);
  assert.match(sourceSha256, sha256);
  assert.ok(targetedStages.includes(stage));
  const phases = checkpoints.map(entry => entry.phase);
  assert.deepEqual(phases, plans[stage]);
  return ["PI_EMBEDDED_RESULT", stage, attempt, sourceSha256, phases.join(",")].join("\t");
}

function verifyStageExport(path, receipt, inputs) {
  // Use the same bounded archive bytes for digest, member list and reads. Never extract paths.
  const bytes = pinnedBytes(path, receipt.evidenceSha256, 64 * 1024 * 1024);
  const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  const read = (...args) => execFileSync(tar, args, { input: bytes, timeout: 20000, maxBuffer: 65536, windowsHide: true });
  const members = read("-tzf", "-").toString("utf8").split(/\r?\n/);
  const member = name => {
    assert.equal(members.filter(item => item === name).length, 1, `Expected one protected ${name}`);
    return read("-xOzf", "-", name);
  };
  const source = member("source.json");
  assert.equal(hash(source), receipt.sourceSha256, "Protected source checksum mismatch");
  const info = checkStageSource(JSON.parse(source.toString("utf8")), receipt.stage, inputs);
  assert.equal(info.fixtureRevision, receipt.fixture, "Protected source fixture revision mismatch");
  assert.equal(info.candidateRevision, receipt.candidate, "Protected source candidate revision mismatch");
  const rows = member("embedded-stage.tsv").toString("utf8").split(/\r?\n/).map(line => line.split("\t"));
  assert.ok(!rows.some(row => row[2] === "PI_EMBEDDED_FAILURE"), "Protected stage capture recorded a failure");
  const results = rows.filter(row => row[2] === "PI_EMBEDDED_RESULT");
  assert.equal(results.length, 1, "Expected one captured successful stage result");
  assert.equal(results[0][0], "ordinary-untrusted");
  assert.deepEqual(results[0].slice(3), [receipt.stage, receipt.attempt, receipt.sourceSha256, plans[receipt.stage].join(",")],
    "Protected checkpoint evidence differs from the approved stage attempt");
}

export function requireTargetedPasses(candidate, approvalPath, digest) {
  // The controller supplies the approved digest independently after checking the original evidence exports.
  const approval = pinnedJson(approvalPath, digest);
  assert.equal(approval.schema, 1);
  assert.equal(approval.scenario, "full");
  assert.match(approval.fixture, revision);
  assert.match(approval.candidate, revision);
  assert.deepEqual(approval.inputs, candidate, "Candidate or fixture bytes changed since approval");
  assert.ok(Array.isArray(approval.entries) && approval.entries.length === targetedStages.length, "Expected five approved stages");
  const attempts = new Set();
  for (const stage of targetedStages) {
    const entries = approval.entries.filter(entry => entry.stage === stage);
    assert.equal(entries.length, 1, `Expected one approved ${stage} receipt`);
    const [entry] = entries;
    assert.match(entry.attempt, attemptId);
    assert.ok(!attempts.has(entry.attempt), "A controller attempt can qualify only one stage");
    attempts.add(entry.attempt);
    const receipt = pinnedJson(join(dirname(approvalPath), `${entry.attempt}.terminal.json`), entry.terminalSha256);
    assert.equal(receipt.attempt, entry.attempt, "Controller attempt mismatch");
    assert.equal(receipt.stage, stage, "Controller stage mismatch");
    assert.equal(receipt.fixture, approval.fixture, "Controller fixture revision mismatch");
    assert.equal(receipt.candidate, approval.candidate, "Controller candidate revision mismatch");
    for (const key of receiptDigests) {
      assert.match(entry[key], sha256);
      assert.equal(receipt[key], entry[key], `Controller ${key} mismatch for ${stage}`);
    }
    assert.match(receipt.session, attemptId);
    assert.match(receipt.instance, /^ins-[a-z0-9]{4,30}$/);
    assert.equal(receipt.evidenceName, `dev-${receipt.session}-${receipt.attempt}.tar.gz`);
    assert.ok(Number.isSafeInteger(receipt.startedAt) && receipt.startedAt > 0 && Number.isSafeInteger(receipt.endedAt) &&
      receipt.endedAt >= receipt.startedAt, `Invalid controller times for ${stage}`);
    assert.ok(receipt.status === "exited" && receipt.exitCode === 0 && receipt.reusable === true &&
      receipt.ordinaryBatchVerified === true && receipt.protectedCaptureVerified === true &&
      /^S-1-5-21-(?:[0-9]+-){3}[0-9]+$/.test(receipt.ordinarySid) && !receipt.firstError && !receipt.firstFailure && !receipt.cleanupFailure &&
      cleanupFields.every(key => receipt.cleanup?.[key] === true), `Controller did not verify a clean ${stage} pass`);
    verifyStageExport(join(dirname(approvalPath), receipt.evidenceName), receipt, candidate);
  }
  return digest;
}

export function executableIdentity(role, pid, expected, processes, resolve = realpathSync.native) {
  const proc = Number.isSafeInteger(pid) && pid > 0 ? processes?.find(proc => proc.ProcessId === pid) : undefined;
  const actual = proc?.ExecutablePath ?? null;
  const row = { role, pid: pid ?? null, expected, actual, parentPid: proc?.ParentProcessId ?? null,
    created: proc?.CreationDate ?? null, status: proc || !processes || !pid ? "inaccessible" : "missing" };
  if (!actual) return row;
  const exactPath = path => {
    assert.ok(win32.isAbsolute(path) && (/^[a-z]:[\\/]/i.test(path) || path.startsWith("\\\\")));
    return win32.toNamespacedPath(win32.normalize(resolve(path))).toLowerCase();
  };
  try { row.status = exactPath(actual) === exactPath(expected) ? "match" : "mismatch"; }
  catch (error) { row.status = error.code === "ENOENT" ? "missing" : "inaccessible"; }
  return row;
}
