import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { assertEmbeddedCancellationReceipt, assertEmbeddedCancellationReply, assertOwnedProcessesGone, backgroundLaunchKind, embeddedInvocation, executableIdentity, fixtureDeadlineMs, fixtureStage, foregroundReadyMs, ownedProcessLedger, requireTargetedPasses, sampleActiveRpc, stageResultRow, stageRun, targetedStages, verifyCaptureSource, waitForDetachedExit, windowsProcessSampler } from "./support/installed-embedded-stages.mjs";
import { startContinuationModel } from "./support/subagent-offline-model.ts";

test("launch diagnostics identify the failure without copying tool output", () => {
  const failed = (text: string) => backgroundLaunchKind({ isError: true, result: { content: [{ text }] } });
  assert.equal(failed("Another process is writing to the operation coordinator store. PRIVATE"), "store-busy");
  assert.equal(failed("runtime-unhealthy: read worker unresponsive; watchdog deadline exceeded"), "watchdog");
  assert.equal(failed("PRIVATE\nPI_EMBEDDED_LAUNCH\tok\t12"), "other");
  assert.equal(backgroundLaunchKind({ isError: false, result: { details: { executionMode: "embedded", id: "PRIVATE" } } }), "ok");
  assert.equal(backgroundLaunchKind({ isError: false, result: { details: { executionMode: "direct" } } }), "wrong-mode");
});

const owner = ["worker-ready", "b-ready", "live-owner", "ownership-checked"];
const plans: Record<string, string[]> = {
  "worker-readiness": owner.slice(0, 1),
  "active-update": owner.slice(0, 3),
  ownership: owner,
  cancellation: [...owner, "cancelled"],
  "result-delivery": [...owner, "result-delivered"],
};

test("each targeted stage proves its own ordered live prerequisites", () => {
  assert.throws(() => fixtureStage("worker"), /Unknown Embedded stage/);
  for (const name of targetedStages) {
    const run = stageRun(name);
    assert.throws(() => run.finish());
    for (const phase of plans[name]!) {
      assert.ok(run.needs(phase));
      run.mark(phase);
    }
    run.finish();
    assert.throws(() => run.mark("full-checks"), /prerequisite/);
  }
});

test("after 98 seconds B can still validate a waiting A, but a timer or missing check cannot release", () => {
  let now = 0;
  const run = stageRun("result-delivery", () => now);
  const waiting = { state: "waiting" };
  run.mark("worker-ready");
  const bDeadline = now + run.remaining(foregroundReadyMs);
  now += 98_000;
  assert.ok(now < bDeadline, "the fixture must still accept B's first reply");
  assert.throws(() => run.assertLiveOwner(waiting), /verified B readiness/);
  assert.throws(() => run.mark("live-owner"), /prerequisite/);
  run.mark("b-ready");
  run.mark("live-owner");
  assert.throws(() => run.assertLiveOwner(waiting), /verified B readiness/);
  run.mark("ownership-checked");
  assert.throws(() => run.assertLiveOwner({ state: "closed" }), /still be held/);
  run.assertLiveOwner(waiting);
  now = fixtureDeadlineMs("result-delivery");
  assert.throws(() => run.assertLiveOwner(waiting), /watchdog expired/);
});

test("the hosted install keeps full active A/B coverage and uses the same candidate packs", () => {
  const hosted = embeddedInvocation({});
  assert.deepEqual(hosted, { stage: "full", hosted: true, driverMs: 240_000, launcherMs: 360_000 });
  assert.ok(stageRun(hosted.stage).needs("live-owner"));
  assert.ok(stageRun(hosted.stage).needs("full-checks"));
  const targeted = { scenario: "worker-readiness", nextPacks: ["B"], evidence: "local-output" };
  assert.equal(embeddedInvocation(targeted).hosted, false);
  assert.throws(() => embeddedInvocation({ ...targeted, scenario: undefined }), /explicit stage/);
  assert.throws(() => embeddedInvocation({ ...targeted, scenario: "full" }), /controller-approved manifest/);
});

test("the hosted lifecycle and policy checks require their own completion evidence", () => {
  const active = embeddedInvocation({ hostedCheck: "lifecycle" });
  const policy = embeddedInvocation({ hostedCheck: "policy" });
  assert.deepEqual(active, policy);
  const lifecycle = stageRun(active.stage, undefined, "lifecycle");
  for (const phase of ["worker-ready", "b-ready", "live-owner", "ownership-checked", "result-delivered", "cancelled"]) lifecycle.mark(phase);
  assert.throws(() => lifecycle.finish());
  lifecycle.mark("lifecycle-checked");
  lifecycle.finish();
  assert.equal(lifecycle.needs("policy-checked"), false);

  const policyRun = stageRun(policy.stage, undefined, "policy");
  assert.equal(policyRun.needs("worker-ready"), false);
  assert.throws(() => policyRun.mark("policy-checked"), /prerequisite/);
  policyRun.mark("policy-state-ready");
  assert.throws(() => policyRun.finish());
  policyRun.mark("policy-checked");
  policyRun.finish();
  assert.throws(() => embeddedInvocation({ hostedCheck: "policy", scenario: "full", nextPacks: ["B"], evidence: "receipt" }),
    /Invalid hosted Embedded check/);
  assert.throws(() => fixtureStage("policy"), /Unknown Embedded stage/);
});

test("the installed stop check requires a terminal acknowledgement from the protected Embedded path", () => {
  const params = { id: "task-a", request_id: "fixture-stop:op-a" };
  const operationId = "op-a";
  const accepted = "Cancellation request: fixture-stop:op-a\ntask-a process: cancelled (terminal)\noperation: op-a; terminal revision: 1 (cancelled)";
  const reply = (text: string) => ({ isError: false, result: { content: [{ type: "text", text }],
    details: { executionMode: "embedded", backgroundOwnership: { id: "task-a", operationId: "op-a",
      owner: { kind: "parent-session", sessionId: "parent", workspace: "fixture" } } } } });
  assertEmbeddedCancellationReply(reply(accepted), params, operationId);
  for (const refusal of ["outcome_unknown: cancellation fixture-stop:op-a", "not_accepted: cancellation is outside the protected native grant"]) {
    assert.throws(() => assertEmbeddedCancellationReply(reply(refusal), params, operationId), /acknowledge the exact request/);
  }
  assert.throws(() => assertEmbeddedCancellationReply({ ...reply(accepted), isError: true }, params, operationId), /stop tool failed/);
  assert.throws(() => assertEmbeddedCancellationReply(reply(accepted.replace("fixture-stop:op-a", "other-request")), params, operationId), /exact request/);
  assert.throws(() => assertEmbeddedCancellationReply(reply(accepted.replace("cancelled (terminal)", "running (running)")), params, operationId), /cancelled and terminal/);
  const unprotected = reply(accepted);
  unprotected.result.details.executionMode = "direct";
  assert.throws(() => assertEmbeddedCancellationReply(unprotected, params, operationId), /Embedded route/);
  const wrongOperation = reply(accepted);
  wrongOperation.result.details.backgroundOwnership.operationId = "op-b";
  assert.throws(() => assertEmbeddedCancellationReply(wrongOperation, params, operationId), /identify the original operation/);
});

test("the installed receipt check counts all rows for the original operation and requires a terminal cancellation", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE task_cancellation_requests (operation_id TEXT NOT NULL, request_key TEXT NOT NULL, result_json TEXT)");
    const insert = db.prepare("INSERT INTO task_cancellation_requests VALUES (?, 'key', ?)");
    const cancelled = JSON.stringify({ status: "cancelled", terminal: true });
    insert.run("other", cancelled);
    const verify = () => assertEmbeddedCancellationReceipt(db, "original", "key");
    assert.throws(verify, /one cancellation request/);
    insert.run("original", JSON.stringify({ status: "outcome_unknown", terminal: false }));
    assert.throws(verify, /cancelled result/);
    const update = db.prepare("UPDATE task_cancellation_requests SET result_json = ? WHERE operation_id = ?");
    update.run(JSON.stringify({ status: "cancelled", terminal: false }), "original");
    assert.throws(verify, /terminal result/);
    update.run(cancelled, "original");
    verify();
    assert.throws(() => assertEmbeddedCancellationReceipt(db, "original", "different"), /original cancellation key/);
    insert.run("original", null);
    assert.throws(verify, /one cancellation request/);
  } finally { db.close(); }
});

test("a fresh guest admits only the exact approved controller receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "embedded-import-"));
  const path = join(root, "full-approval.json");
  const inputs = { a: { "a.tgz": "a".repeat(64) }, b: { "b.tgz": "b".repeat(64) }, fixture: ["f".repeat(64)], pi: "1.7.0", node: "v24.14.1" };
  const fixture = "a".repeat(40), candidate = "b".repeat(40), session = "12345678-0000-4000-8000-000000000000";
  const cleanup = Object.fromEntries(["ordinaryProfileRemoved", "ordinaryAccountRemoved", "jobsAndProcessesGone", "schedulerTasksAbsent",
    "holdsClosed", "generationLeasesClosed", "databaseAndSidecarsRemoved", "attemptSecretsRemoved", "transportQuiescent"].map(key => [key, true]));
  const hashFile = async (file: string, json: object) => {
    const bytes = JSON.stringify(json);
    await writeFile(file, bytes);
    return createHash("sha256").update(bytes).digest("hex");
  };
  const receipts = targetedStages.map((stage, index) => {
    const attempt = `${session.slice(0, -1)}${index + 1}`;
    return { stage, attempt, fixture, candidate, session, instance: "ins-fixture", archiveSha256: "a".repeat(64),
      sourceSha256: "b".repeat(64), bindingSha256: "c".repeat(64), evidenceSha256: "d".repeat(64),
      evidenceName: `dev-${session}-${attempt}.tar.gz`, ordinarySid: `S-1-5-21-100-200-300-${1000 + index}`, ordinaryBatchVerified: true,
      protectedCaptureVerified: true, status: "exited", exitCode: 0, reusable: true, startedAt: 1000, endedAt: 2000, cleanup };
  });
  const publish = async (overrideStage?: string, reviewedInputs = inputs) => {
    const entries = await Promise.all(receipts.map(async (receipt, index) => {
      const { stage, attempt, archiveSha256, sourceSha256, bindingSha256, evidenceSha256 } = receipt;
      return { stage, attempt, archiveSha256, sourceSha256, bindingSha256, evidenceSha256,
        terminalSha256: await hashFile(join(root, `${attempt}.terminal.json`), index === 0 && overrideStage ? { ...receipt, stage: overrideStage } : receipt) };
    }));
    return hashFile(path, { schema: 1, scenario: "full", fixture, candidate, inputs: reviewedInputs, entries });
  };
  const packExport = async (receipt: typeof receipts[number], rowAttempt = receipt.attempt, failed = false) => {
    const directory = join(root, receipt.attempt);
    await mkdir(directory, { recursive: true });
    const source = join(directory, "source.json");
    receipt.sourceSha256 = await hashFile(source, { stage: receipt.stage, fixtureRevision: fixture, candidateRevision: candidate, inputs });
    verifyCaptureSource(source, receipt.sourceSha256, receipt.attempt, receipt.stage, inputs);
    const result = stageResultRow(receipt.stage, rowAttempt, receipt.sourceSha256, plans[receipt.stage]!.map(phase => ({ phase })));
    const prefix = "ordinary-untrusted\t2040-01-01T00:00:00.000Z\t";
    const failure = failed ? `${prefix}PI_EMBEDDED_FAILURE\tlaunch-A\tERR_ASSERTION\tunknown\n` : "";
    await writeFile(join(directory, "embedded-stage.tsv"), `${failure}${prefix}${result}\n`);
    const archive = join(root, receipt.evidenceName);
    execFileSync("tar", ["-czf", archive, "-C", directory, "source.json", "embedded-stage.tsv"]);
    receipt.evidenceSha256 = createHash("sha256").update(await readFile(archive)).digest("hex");
  };
  try {
    for (const receipt of receipts) await packExport(receipt);
    const digest = await publish();
    requireTargetedPasses(inputs, path, digest);
    assert.throws(() => requireTargetedPasses(inputs, path, "0".repeat(64)), /checksum mismatch/);
    assert.throws(() => requireTargetedPasses({ ...inputs, b: inputs.a }, path, digest), /bytes changed/);
    const originalTerminals = await Promise.all(receipts.map(row => readFile(join(root, `${row.attempt}.terminal.json`))));
    for (const changed of [{ ...inputs, b: { "b.tgz": "e".repeat(64) } }, { ...inputs, fixture: ["e".repeat(64)] }]) {
      const reapproved = await publish(undefined, changed);
      for (const [index, row] of receipts.entries()) assert.deepEqual(await readFile(join(root, `${row.attempt}.terminal.json`)), originalTerminals[index]);
      assert.throws(() => requireTargetedPasses(changed, path, reapproved), /Protected stage source inputs differ/);
    }
    await publish();
    const [first, second] = receipts;
    assert.ok(first && second);
    await writeFile(join(root, `${first.attempt}.terminal.json`), JSON.stringify({ ...first, exitCode: 1 }));
    assert.throws(() => requireTargetedPasses(inputs, path, digest), /checksum mismatch/);
    for (const failure of [{ exitCode: 1 }, { status: "timeout" }, { cleanup: { ...cleanup, holdsClosed: false } },
      { protectedCaptureVerified: false }, { firstError: "fixture failed" }]) {
      receipts[0] = { ...first, ...failure };
      const badDigest = await publish();
      assert.throws(() => requireTargetedPasses(inputs, path, badDigest), /did not verify a clean worker-readiness pass/);
    }
    receipts[0] = first;
    const wrongStage = await publish("ownership");
    assert.throws(() => requireTargetedPasses(inputs, path, wrongStage), /Controller stage mismatch/);
    await packExport(first, second.attempt);
    const wrongAttempt = await publish();
    assert.throws(() => requireTargetedPasses(inputs, path, wrongAttempt), /Protected checkpoint evidence differs/);
    await packExport(first, first.attempt, true);
    const contradictory = await publish();
    assert.throws(() => requireTargetedPasses(inputs, path, contradictory), /Protected stage capture recorded a failure/);
    receipts.pop();
    const incomplete = await publish();
    assert.throws(() => requireTargetedPasses(inputs, path, incomplete), /Expected five approved stages/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Windows process sampling reuses one host for fresh queries and discards a timed out host", async () => {
  let launches = 0;
  const sampler = windowsProcessSampler(args => {
    launches++;
    assert.match(args.at(-1)!, /while.*Get-CimInstance Win32_Process/);
    const program = `const { createInterface } = require('node:readline');
      let query = 0;
      createInterface({ input: process.stdin }).on('line', line => {
        if (line !== 'sample') process.exit(1);
        if (++query === 3) return;
        const row = JSON.stringify([{ ProcessId: process.pid, CreationDate: '\\u65f6' + query }]);
        process.stdout.write(row.slice(0, 5));
        setImmediate(() => process.stdout.write(row.slice(5) + '\\r\\n'));
      });`;
    return spawn(process.execPath, ["-e", program], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  });
  try {
    const first = await sampler.sample();
    const second = await sampler.sample();
    assert.equal(launches, 1);
    assert.equal(first[0]?.ProcessId, second[0]?.ProcessId);
    assert.equal(first[0]?.CreationDate, "\u65f61");
    assert.equal(second[0]?.CreationDate, "\u65f62");
    await assert.rejects(sampler.sample(100), { code: "ETIMEDOUT" });
    assert.equal((await sampler.sample())[0]?.CreationDate, "\u65f61");
    assert.equal(launches, 2);
  } finally {
    await sampler.close();
  }
});

test("detached release rejects a live child and rechecks a stale row after exit", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "inherit"] });
  await once(child, "spawn");
  const closed = once(child, "close");
  const row = { ProcessId: child.pid! };
  const empty = { owned: [], processes: [] };
  try {
    // A missing inventory row must not hide a process we already observed.
    await assert.rejects(waitForDetachedExit([row], {
      timeoutMs: 150, sample: async () => empty,
    }), { code: "ETIMEDOUT" });
    process.kill(row.ProcessId, 0);
  } finally {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }

  // Replay the Windows race: CIM still reported the exited runner once.
  let samples = 0;
  const drained = await waitForDetachedExit([row], {
    timeoutMs: 5000,
    sample: async () => ++samples === 1 ? { owned: [row], processes: [row] } : empty,
  });
  assert.equal(samples, 2);
  assert.deepEqual(drained, empty);
});

test("detached release waits for a late descendant and verifies a fresh inventory", async () => {
  const runner = { ProcessId: 10 }, child = { ProcessId: 11 };
  let now = 0, samples = 0;
  const final = await waitForDetachedExit([runner], {
    timeoutMs: 1000, now: () => now, pause: async ms => { now += ms; },
    gone: pid => pid === runner.ProcessId || now >= 60,
    sample: async () => {
      samples++;
      return { owned: now < 60 ? [child] : [], processes: [{ ProcessId: 99 }] };
    },
  });
  assert.equal(samples, 2, "do not run a full inventory while a known PID is still live");
  assert.deepEqual(final.processes, [{ ProcessId: 99 }]);
  assert.deepEqual(final.owned, []);
});

test("detached release rejects lingering processes, failed samples and late empty answers", async () => {
  let now = 0;
  const options = { timeoutMs: 100, now: () => now, pause: async (ms: number) => { now += ms; }, gone: () => true };
  await assert.rejects(waitForDetachedExit([{ ProcessId: 1 }], { ...options,
    sample: async () => ({ owned: [{ ProcessId: 2 }], processes: [{ ProcessId: 2 }] }),
  }), { code: "ETIMEDOUT" });
  assert.equal(now, 100, "new samples share one deadline");
  await assert.rejects(waitForDetachedExit([], { ...options, sample: async () => { throw new Error("CIM unavailable"); } }), /CIM unavailable/);
  await assert.rejects(waitForDetachedExit([], { ...options, sample: async remaining => {
    now += remaining + 1;
    return { owned: [], processes: [] };
  } }), { code: "ETIMEDOUT" });
});

test("an observed orphan prevents a clean teardown and creation identity distinguishes PID reuse", () => {
  const ledger = ownedProcessLedger();
  ledger.remember([{ ProcessId: 20, CreationDate: "foreground" }, { ProcessId: 21, CreationDate: "descendant" }]);
  assert.deepEqual(ledger.observe([{ ProcessId: 21, CreationDate: "descendant" }]).map(row => row.state), ["absent", "alive"]);
  assert.throws(() => assertOwnedProcessesGone(true, ledger.observe([{ ProcessId: 21, CreationDate: "descendant" }])), /cleanup is incomplete/);
  assert.deepEqual(ledger.observe([{ ProcessId: 21, CreationDate: "other-process" }]).map(row => row.state), ["absent", "reused"]);
  assertOwnedProcessesGone(true, ledger.observe([{ ProcessId: 21, CreationDate: "other-process" }]));
  assert.deepEqual(ledger.observe([{ ProcessId: 21 }]).map(row => row.state), ["absent", "unknown"]);
  assert.throws(() => assertOwnedProcessesGone(true, ledger.observe([{ ProcessId: 21 }])), /cleanup is incomplete/);
  assert.throws(() => assertOwnedProcessesGone(false, ledger.observe([])), /cleanup is incomplete/);
});

test("the installed driver's full plan samples twelve live RPCs and targeted plans skip them", async () => {
  const source = await readFile(new URL("./installed-embedded.acceptance.mjs", import.meta.url), "utf8");
  assert.match(source, /await until\("A command did not start"[^\n]+\n\s*report\.activeRpcMs = await sampleActiveRpc\(scenario, a\.rpc\)/);
  let calls = 0;
  const rpc = (op: string) => { assert.equal(op, "get_state"); calls++; };
  assert.equal((await sampleActiveRpc(embeddedInvocation().stage, rpc))?.samples, 12);
  assert.equal(calls, 12);
  assert.equal(await sampleActiveRpc("active-update", rpc), undefined);
  assert.equal(calls, 12);
});

test("identity evidence preserves full paths and distinguishes absent, inaccessible and different processes", () => {
  const expected = "C:\\node\\node.exe";
  const resolve = (path: string) => path;
  const rows = [{ ProcessId: 1, ParentProcessId: 4, ExecutablePath: "c:\\NODE\\node.exe" },
    { ProcessId: 2, ParentProcessId: 4, ExecutablePath: "D:\\node\\node.exe" }, { ProcessId: 3 }];
  const output = [1, 2, 3, 4].map(pid => executableIdentity("writer", pid, expected, rows, resolve));
  assert.deepEqual(output.map(row => row.status), ["match", "mismatch", "inaccessible", "missing"]);
  assert.equal(output[1]?.expected, expected);
  assert.equal(output[1]?.actual, "D:\\node\\node.exe");
  const fullPath = `D:\\${"long-folder\\".repeat(40)}node.exe`;
  assert.equal(executableIdentity("B", 2, expected, [{ ProcessId: 2, ExecutablePath: fullPath }], resolve).actual, fullPath);
  assert.equal(executableIdentity("B", 2, expected, undefined, resolve).status, "inaccessible");
  assert.equal(executableIdentity("writer", 1, expected, rows, () => { throw Object.assign(new Error(), { code: "EACCES" }); }).status, "inaccessible");
});

test("the actual loopback fixture waits for controller release and teardown aborts a held request", async () => {
  const root = await mkdtemp(join(tmpdir(), "embedded-barrier-"));
  const model = await startContinuationModel(root);
  try {
    const request = async (prompt: string) => {
      const key = createHash("sha256").update(prompt).digest("hex");
      await writeFile(join(root, `control-${key}.json`), JSON.stringify({ releaseFromFixture: true }));
      const response = fetch(model.baseUrl + "/chat/completions", { method: "POST", body: JSON.stringify({ model: "model",
        messages: [{ role: "user", content: prompt }] }) }).then(response => response.status, () => "closed");
      for (let i = 0; i < 500 && !model.gate(prompt); i++) await new Promise(resolve => setImmediate(resolve));
      assert.equal(model.gate(prompt)?.state, "waiting");
      return { response };
    };
    assert.throws(() => model.release("before-request"), /No waiting/);
    const first = await request("success");
    model.release("success");
    assert.equal(await first.response, 200);
    assert.equal(model.gate("success")?.state, "released");
    assert.throws(() => model.release("success"), /No waiting/);
    const aborted = await request("teardown");
    await model.close();
    assert.equal(await aborted.response, "closed");
    assert.equal(model.gate("teardown")?.state, "closed");
    assert.throws(() => model.release("teardown"), /No waiting/);
  } finally {
    await model.close();
    await rm(root, { recursive: true, force: true });
  }
});
