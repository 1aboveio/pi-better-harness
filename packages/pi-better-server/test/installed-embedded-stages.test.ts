import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executableIdentity, fixtureDeadlineMs, fixtureStage, foregroundReadyMs, requireTargetedPasses, stageRun, targetedStages } from "./support/installed-embedded-stages.mjs";
import { startContinuationModel } from "./support/subagent-offline-model.ts";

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
    for (const phase of plans[name]) {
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

test("full requires all five native passes with the exact fixture and candidate", () => {
  const candidate = { a: "a", b: "b", fixture: "fixture" };
  const receipts = new Map(targetedStages.map(stage => [stage, {
    native: "win32-x64", scenario: stage, stage: "done", verified: true, candidate,
    checkpoints: plans[stage].map(phase => ({ phase })),
  }]));
  assert.throws(() => requireTargetedPasses(candidate, stage => stage === "ownership" ? undefined : receipts.get(stage)), /ownership receipt/);
  assert.throws(() => requireTargetedPasses({ ...candidate, b: "different" }, stage => receipts.get(stage)), /Candidate changed/);
  assert.throws(() => requireTargetedPasses(candidate, stage => ({ ...receipts.get(stage), cleanupFailure: { stage: "cleanup" } })), /passing native/);
  requireTargetedPasses(candidate, stage => receipts.get(stage));
});

test("identity evidence preserves full paths and distinguishes absent, inaccessible and different processes", () => {
  const expected = "C:\\node\\node.exe";
  const resolve = (path: string) => path;
  const rows = [{ ProcessId: 1, ParentProcessId: 4, ExecutablePath: "c:\\NODE\\node.exe" },
    { ProcessId: 2, ParentProcessId: 4, ExecutablePath: "D:\\node\\node.exe" }, { ProcessId: 3 }];
  const output = [1, 2, 3, 4].map(pid => executableIdentity("writer", pid, expected, rows, resolve));
  assert.deepEqual(output.map(row => row.status), ["match", "mismatch", "inaccessible", "missing"]);
  assert.equal(output[1].expected, expected);
  assert.equal(output[1].actual, "D:\\node\\node.exe");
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
