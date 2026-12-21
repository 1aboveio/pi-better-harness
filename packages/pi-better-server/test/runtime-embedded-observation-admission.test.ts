import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openStore } from "../../operation-coordinator/index.ts";
import { stageSharedEmbeddedBackground, startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";
import { openSharedBackground } from "../src/runtime/shared-background.ts";
import { embeddedObservationCoverage, sharedObservationRuntime } from "../src/runtime/shared-observation.ts";
import { createWorkBudget } from "../src/runtime/work-budget.ts";

const skip = process.platform !== "darwin" && process.platform !== "linux";
const leaseScope = "embedded-shared-observation-v1";

function fixture(t: TestContext) {
  const agent = mkdtempSync(join(realpathSync(tmpdir()), "embedded-writer-admission-"));
  const keys = ["PI_CODING_AGENT_DIR", "PI_SUBAGENT_DURABLE_DIR"] as const;
  const previous = keys.map(key => process.env[key]);
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => {
    for (const [index, key] of keys.entries()) {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    }
    rmSync(agent, { recursive: true, force: true });
  });
  const shared = openSharedBackground(agent, "separate-peer");
  return { agent, shared, connect: () => openStore({ path: shared.database, sharedBackground: true }) };
}

test("installed admission schedules both sources across renewal and transfers only after activation", { skip }, async t => {
  const { agent, connect, shared } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const start = (installedObservationBuildId: string) => startSharedEmbeddedBackground(agent,
    { installedObservationBuildId, sharedSubagents: true, ordinarySubagents: true });
  const first = await start("verified-first");
  const store = connect();
  try {
    await first.client.ready;
    const port = first.observation!;
    await port.run();
    assert.equal(port.activity()["observation-background"]?.state, "holder");
    assert.equal(port.activity()["observation-subagents"]?.state, "holder");
    const claim = store.readDiscoveryClaim(leaseScope)!;
    assert.equal(claim.hostId, first.instanceId);
    const db = new DatabaseSync(shared.database, { readOnly: true });
    try {
      const { value } = db.prepare("SELECT value FROM coordinator_state WHERE key=?").get(`${leaseScope}:scheduling`)!;
      assert.deepEqual(JSON.parse(String(value)).sources, ["subagents", "background"]);
    } finally { db.close(); }
    now += 1_000;
    await port.run();
    const renewed = store.readDiscoveryClaim(leaseScope)!;
    assert.equal(renewed.token, claim.token);
    assert.ok(renewed.updatedAt > claim.updatedAt);
    const next = await stageSharedEmbeddedBackground(agent,
      { installedObservationBuildId: "verified-next", sharedSubagents: true, ordinarySubagents: true });
    try {
      await next.client.ready;
      assert.equal(next.handoff!.phase, "staged");
      assert.equal(next.observation!.run(), undefined);
      assert.deepEqual(store.readDiscoveryClaim(leaseScope), renewed);
      const resume = first.handoff!.pauseAdmissions();
      try { next.handoff!.activate(first.instanceId); }
      finally { resume(); }
      assert.equal(next.handoff!.phase, "serving");
      await next.observation!.run();
      const transferred = store.readDiscoveryClaim(leaseScope)!;
      assert.equal(transferred.hostId, next.instanceId);
      assert.ok(Number(transferred.token) > Number(renewed.token));
      assert.equal(next.observation!.activity()["observation-background"]?.state, "holder");
      assert.equal(next.observation!.activity()["observation-subagents"]?.state, "holder");
    } finally { await next.stop(); }
  } finally {
    store.close();
    await first.stop();
  }
});

test("first startup defers shared scheduling in a nonempty namespace without a database", { skip }, async t => {
  const { agent, shared, connect } = fixture(t);
  const existing = join(shared.root, "unrelated");
  writeFileSync(existing, "keep", { flag: "wx", mode: 0o600 });
  assert.equal(existsSync(shared.database), false);
  const host = await startSharedEmbeddedBackground(agent,
    { installedObservationBuildId: "verified-first", sharedSubagents: true, ordinarySubagents: true });
  try {
    await host.client.ready;
    await host.observation!.run();
    const activity = host.observation!.activity();
    assert.equal(activity["observation-background"]?.state, "compatible");
    assert.equal(activity["observation-subagents"]?.state, "compatible");
    const store = connect();
    try { assert.equal(store.readDiscoveryClaim(leaseScope), null); }
    finally { store.close(); }
    assert.equal(readFileSync(existing, "utf8"), "keep");
  } finally { await host.stop(); }
});

test("an already-open compatible observer keeps its claim path across installed startup and switch", { skip }, async t => {
  const { agent, shared, connect } = fixture(t);
  const idle = connect();
  const journal = idle.sharedSubagentLaunchJournal();
  const host = await startSharedEmbeddedBackground(agent,
    { installedObservationBuildId: "verified-candidate", sharedSubagents: true, ordinarySubagents: true });
  try {
    await host.client.ready;
    const assertDeferred = async (serving: typeof host) => {
      await serving.observation!.run();
      assert.equal(idle.readDiscoveryClaim(leaseScope), null);
      for (const name of ["observation-background", "observation-subagents"]) {
        const activity = serving.observation!.activity()[name];
        assert.ok(activity);
        assert.equal(activity.state, "compatible");
        assert.match(activity.reason!, /Shared scheduling is deferred/);
      }
    };
    await assertDeferred(host);
    const next = await stageSharedEmbeddedBackground(agent,
      { installedObservationBuildId: "verified-replacement", sharedSubagents: true, ordinarySubagents: true });
    try {
      const resume = host.handoff!.pauseAdmissions();
      try { next.handoff!.activate(host.instanceId); }
      finally { resume(); }
      await assertDeferred(next);
      journal.accept("owner", "legacy", "digest", shared.owner);
      assert.equal(journal.reserve("owner", "legacy", shared.owner, 1), true);
      const token = journal.claimInspection(() => {});
      assert.ok(token);
      assert.equal(journal.inspectionSlots(token)?.length, 1);
    } finally { await next.stop(); }
  } finally {
    await host.stop();
    idle.close();
  }
});

test("a later claim is refused during an in-flight fenced batch and a released batch emits no hints", { skip }, async t => {
  const { shared, connect } = fixture(t);
  const store = openStore({ path: shared.database, sharedBackground: true, initializeSharedObservation: true });
  const admitted = embeddedObservationCoverage(store, shared.owner.instance, "verified-build", true);
  const port = sharedObservationRuntime(shared, store, createWorkBudget(), "verified-build", assert.fail);
  let started!: () => void, resume!: () => void;
  const observing = new Promise<void>(resolve => { started = resolve; });
  const resumeObservation = new Promise<void>(resolve => { resume = resolve; });
  let commits = 0, hints = 0;
  port.register({ id: "subagents", coverage: () => admitted.coverage("subagents", shared.owner.instance),
    due: () => ({ revision: 1, items: [{ id: "due" }] }), revision: () => 1,
    async observe() { started(); await resumeObservation; },
    commit: () => { commits++; return true; }, committed: () => { hints++; },
  });
  const batch = port.run();
  assert.ok(batch);
  try {
    await Promise.race([observing, batch.then(() => assert.fail("batch completed before observation started"))]);
    const late = connect();
    try {
      const journal = late.sharedSubagentLaunchJournal();
      journal.accept("owner", "late", "digest", shared.owner);
      assert.equal(journal.reserve("owner", "late", shared.owner, 1), true);
      assert.equal(journal.inspectionDue(), true);
      assert.equal(journal.claimInspection(assert.fail), undefined);
      assert.equal(late.readDiscoveryClaim(leaseScope)?.hostId, shared.owner.instance);
    } finally { late.close(); }
    port.release();
    resume();
    await batch;
    assert.equal(commits, 0);
    assert.equal(hints, 0);
  } finally {
    resume();
    await batch;
    port.close();
    store.close();
  }
});
