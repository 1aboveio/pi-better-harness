import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openStore, SHARED_BACKGROUND_DATABASE } from "../../operation-coordinator/index.ts";
import { sharedSubagentOwnerKey, type SharedSubagentOwner } from "../../operation-coordinator/src/shared-subagent-launch.ts";
import { readAdmissionStartToken } from "../../pi-better-background-tasks/src/process-identity.ts";
import { stageSharedEmbeddedBackground, startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";
import { openSharedBackground } from "../src/runtime/shared-background.ts";
import { SHARED_OBSERVATION_CAPABILITY, sharedObservationRuntime, type ObservationCoverageProvider, type ObservationWriter } from "../src/runtime/shared-observation.ts";
import { prepareSharedSubagentLaunch } from "../src/runtime/subagent-launch.ts";
import { createWorkBudget } from "../src/runtime/work-budget.ts";

const skip = process.platform !== "darwin" && process.platform !== "linux";

async function fixture(t: TestContext, provideCoverage = true) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const advance = (ms: number) => { now += ms; };
  const agent = mkdtempSync(join(realpathSync(tmpdir()), "subagent-observation-"));
  const keys = ["PI_CODING_AGENT_DIR", "PI_SUBAGENT_DURABLE_DIR"] as const;
  const previous = keys.map(key => process.env[key]);
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  let host: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
  let store: ReturnType<typeof openStore> | undefined;
  t.after(async () => {
    try { await host?.stop(); }
    finally {
      store?.close();
      for (const [index, key] of keys.entries()) {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      }
      rmSync(agent, { recursive: true, force: true });
    }
  });
  const buildId = "serving-subagent-build";
  let writers: ObservationWriter[] | undefined;
  const coverage: ObservationCoverageProvider = source => source === "subagents" && writers ? { status: "verified", writers } : { status: "unknown" };
  const embedded = host = await startSharedEmbeddedBackground(agent, {
    sharedSubagents: true, ordinarySubagents: true, observationBuildId: buildId, observationCoverage: provideCoverage ? coverage : undefined,
    log: message => t.diagnostic(message),
  });
  await embedded.client.ready;
  assert.ok(embedded.observation && embedded.attachSubagentRecipient);
  const contract = embedded.coordinationStatus();
  assert.ok(contract);
  const serving: ObservationWriter = { instanceId: embedded.instanceId, buildId, role: "serving", coordination: contract,
    sources: { background: "fenced", subagents: "fenced" }, observationCapabilities: [SHARED_OBSERVATION_CAPABILITY],
    schedules: ["background", "subagents"] };
  store = openStore({ path: join(embedded.root, SHARED_BACKGROUND_DATABASE), sharedBackground: true });
  const journal = store.sharedSubagentLaunchJournal();
  function reserve(key: string, writer: SharedSubagentOwner, slots = 1, owner = key) {
    journal.accept(owner, key, "digest", writer);
    assert.equal(journal.reserve(owner, key, writer, slots), true);
  }
  return { advance, agent, store, embedded, port: embedded.observation, admit: (...peers: ObservationWriter[]) => { writers = [serving, ...peers]; },
    serving, journal, background: store.backgroundRequests(), reserve };
}

test("a build identity alone keeps Subagent inspection compatible with later unlisted writers", { skip }, async t => {
  const { embedded, store, port, journal, reserve } = await fixture(t, false);
  const start = readAdmissionStartToken(process.pid);
  assert.ok(start);
  reserve("compatible", { instance: "existing-writer", pid: process.pid, start });
  await port.run();
  assert.equal(store.readDiscoveryClaim(SHARED_OBSERVATION_CAPABILITY), null);
  assert.equal(port.participates("subagents"), false);

  // The unchanged journal admission is independent of the observation claim.
  const scheduler = store.sharedObservationLease();
  const fence = scheduler.acquire(embedded.instanceId, () => true);
  assert.ok(fence);
  const later = openStore({ path: join(embedded.root, SHARED_BACKGROUND_DATABASE), sharedBackground: true });
  try {
    const legacy = later.sharedSubagentLaunchJournal();
    const token = legacy.claimInspection(() => {});
    assert.ok(token);
    assert.equal(legacy.inspectionSlots(token)?.length, 1);
    assert.equal(journal.inspectionDue(), false);
  } finally {
    later.close();
    scheduler.release(fence);
  }
});

test("Subagent scheduling follows the Embedded phase even with a premature serving advertisement", { skip }, async t => {
  const { agent, store, embedded, port, admit, serving, reserve } = await fixture(t);
  const start = readAdmissionStartToken(process.pid);
  assert.ok(start);
  reserve("phase", { instance: "existing-writer", pid: process.pid, start });
  const buildId = "candidate-subagent-build";
  const next = await stageSharedEmbeddedBackground(agent, {
    sharedSubagents: true, ordinarySubagents: true, observationBuildId: buildId,
    observationCoverage: (_source, instanceId) => ({ status: "verified", writers: [{ ...serving, instanceId, buildId }] }),
  });
  try {
    const candidate = next.observation!;
    assert.equal(next.handoff?.phase, "staged");
    await candidate.run();
    assert.equal(store.readDiscoveryClaim(SHARED_OBSERVATION_CAPABILITY), null);
    const resume = embedded.handoff!.pauseAdmissions();
    try { next.handoff!.activate(embedded.instanceId); }
    finally { resume(); }
    assert.equal(embedded.handoff?.phase, "retained");
    admit();
    await port.run();
    assert.equal(store.readDiscoveryClaim(SHARED_OBSERVATION_CAPABILITY), null);
    assert.equal(next.handoff?.phase, "serving");
    assert.equal(candidate.participates("subagents"), true);
    await candidate.run();
    assert.equal(store.readDiscoveryClaim(SHARED_OBSERVATION_CAPABILITY)?.hostId, next.instanceId);
    assert.equal((await next.client.request("runtime_subagent_metrics")).activeReads, 1);
  } finally { await next.stop(); }
});

test("the Embedded Subagent source batches due writers independent of foreground connections", { skip }, async t => {
  const { advance, agent, store, embedded, port, admit, serving, journal, background, reserve } = await fixture(t);
  const backgroundStart = readAdmissionStartToken(process.pid);
  assert.ok(backgroundStart);
  const subagentStart = backgroundStart.replace(/\s+/g, " ");
  // Model the admitted start evidence for a PID which cannot currently be read.
  const unavailable = { instance: "unreadable-writer", pid: 2_000_000_001, start: subagentStart };
  const live = { instance: "live-writer", pid: process.pid, start: subagentStart };
  const probes = new Map<number, number>();
  const realKill = process.kill;
  t.mock.method(process, "kill", (pid: number, signal?: number | NodeJS.Signals) => {
    if (signal === 0) probes.set(pid, (probes.get(pid) ?? 0) + 1);
    return pid === unavailable.pid ? true : realKill(pid, signal);
  });
  reserve("live-slots", live, 4);
  reserve("unreadable", unavailable);
  await port.run();
  assert.equal(probes.size, 0, "an opted-in build still needs positive writer coverage");
  assert.equal(port.activity()["observation-subagents"]?.state, "compatible");
  admit({ ...serving, instanceId: "legacy", observationCapabilities: [], sources: { background: "stopped", subagents: "legacy" } });
  await port.run();
  assert.equal(probes.size, 0);
  assert.equal(port.activity()["observation-subagents"]?.state, "restart-required");
  admit();

  for (const foregrounds of [1, 16]) {
    const connections = Array.from({ length: foregrounds }, () => embedded.connect());
    try {
      await Promise.all(connections.map(client => client.ready));
      probes.clear();
      const before = await embedded.client.request("runtime_subagent_metrics");
      await Promise.all(connections.map(() => port.run()));
      const after = await embedded.client.request("runtime_subagent_metrics");
      assert.equal(after.activeReads - before.activeReads, 1);
      assert.deepEqual(Object.fromEntries(probes), { [live.pid]: 1, [unavailable.pid]: 1 });
      assert.equal(journal.ownedSlots(live).length, 4);
      assert.equal(journal.ownedSlots(unavailable).length, 1);
      advance(1_000);
    } finally { connections.forEach(client => client.close()); }
  }
  // Run real journal inputs through the shared port with the production Subagent
  // adapter. The Background fixture leaves #1306's production registration independent.
  port.release();
  const shared = openSharedBackground(agent, "mixed-scheduler");
  const mixed = sharedObservationRuntime(shared, store, createWorkBudget(), serving.buildId, assert.fail);
  const subagents = prepareSharedSubagentLaunch(shared, store, undefined, "", false);
  t.after(async () => { mixed.close(); await subagents.close(); });
  const coverage = () => ({ status: "verified" as const, writers: [{ ...serving, instanceId: shared.owner.instance }] });
  mixed.register(subagents.inspectionSource(coverage));
  // Keep a spacing difference even when this test runs on a two-digit day.
  const padded = process.platform === "darwin" ? backgroundStart.replace(/\s+/, "  ") : backgroundStart;
  background.accept("background-owner", "revision", "digest", { ...live, start: padded }, { capacity: 32 });
  let backgroundSamples: string[] = [];
  let forceFresh = false;
  mixed.register({
    id: "background", coverage, revision: () => 0,
    due: (_now, limit) => ({ revision: 0, items: background.sharedUnfinishedReservations(limit)
      .map(request => ({ id: request.key, writer: request.writerFence! })) }),
    observe({ writer }, batch) {
      const shared = batch.observeProcess(writer, 1_000);
      return forceFresh ? [shared.status, batch.observeProcess(writer, 0).status] : [shared.status];
    },
    commit: () => true,
    committed: items => { backgroundSamples = items.flatMap(item => item.observation); },
  });
  for (const expected of [1, 2]) {
    probes.clear();
    await mixed.run();
    assert.deepEqual(backgroundSamples, Array(expected).fill("verified"));
    assert.deepEqual(Object.fromEntries(probes), { [live.pid]: expected, [unavailable.pid]: 1 });
    forceFresh = true;
    advance(1_000);
  }
  mixed.release();
  journal.release("live-slots", "live-slots", live);
  journal.release("unreadable", "unreadable", unavailable);
  probes.clear();
  await port.run();
  assert.equal(probes.size, 0, "no due slots means no writer probes");
});

test("expired Subagent observation leaves capacity and scoped hints intact until a fresh fenced recovery", { skip }, async t => {
  const { advance, embedded, port, admit, journal, background, reserve } = await fixture(t);
  const token = readAdmissionStartToken(process.pid);
  assert.ok(token);
  const start = token.replace(/\s+/g, " ");
  const live = { instance: "current-writer", pid: process.pid, start };
  const reused = { ...live, instance: "previous-writer", start: process.platform === "linux" ? `${start}0` : "Mon Jan 1 00:00:00 2001" };
  const origin = { workspace: embedded.root, sessionId: "recipient-session", branchId: "recipient-branch" };
  const owner = sharedSubagentOwnerKey(origin);
  reserve("live", live);
  reserve("orphan", reused, 1, owner);
  const id = "sa_orphan";
  journal.prepare(owner, "orphan", reused, { id, sessionId: "child-session", lease: "lease", leasePath: "/lease",
    preflightPath: "/preflight", preflightDigest: "digest", capacityOwner: reused, recipe: {}, permissions: {}, launchAuthority: { owner: origin } });
  const activity: string[][] = [];
  const ownerScope = { ...origin, branchIds: [origin.branchId] };
  embedded.attachSubagentRecipient!({ scope: () => ownerScope, activity: runs => { activity.push(runs.map(run => run.id)); return true; },
    reconcile() {}, enqueue() { assert.fail("uncertain recovery must not invent a successful completion"); } });
  assert.deepEqual(activity.at(-1), [id]);
  function markerFor(sessionId: string) {
    const key = createHash("sha256").update(JSON.stringify([origin.workspace, sessionId])).digest("hex");
    return join(embedded.root, `subagent-${key}.wake`);
  }
  const marker = markerFor(origin.sessionId);
  const unrelated = markerFor("unrelated-session");
  writeFileSync(unrelated, "", { flag: "wx", mode: 0o600 });
  utimesSync(marker, 1, 1);
  utimesSync(unrelated, 1, 1);
  const originalHint = statSync(marker).mtimeMs;
  const unrelatedHint = statSync(unrelated).mtimeMs;

  let expireOnProbe: number | undefined = 1;
  let denyFreshRecheck = false;
  let probes = 0;
  const realKill = process.kill;
  t.mock.method(process, "kill", (pid: number, signal?: number | NodeJS.Signals) => {
    if (pid === process.pid && signal === 0) {
      if (++probes === expireOnProbe) advance(5_000);
      if (probes === 3 && denyFreshRecheck) throw Object.assign(new Error("identity permission denied"), { code: "EPERM" });
    }
    return realKill(pid, signal);
  });
  const stillReserved = () => {
    assert.equal(journal.lookup(id)?.outcome, null);
    assert.deepEqual(journal.ownedSlots(reused), [id]);
    assert.equal(statSync(marker).mtimeMs, originalHint);
    assert.throws(() => background.accept("capacity", "fill", "digest", live, { capacity: 2 }), /capacity reached/);
  };
  admit();
  await port.run();
  assert.equal(probes, 2, "the two recorded start identities require independent observations");
  assert.equal((await embedded.client.request("runtime_subagent_metrics")).safetyRechecks, 0);
  stillReserved();

  // Expire inside the write transaction after the new holder has done its
  // independent check of the old writer. The rollback covers both slot tables.
  port.release();
  probes = 0;
  expireOnProbe = 3;
  await port.run();
  assert.equal(probes, 3);
  stillReserved();

  port.release();
  expireOnProbe = undefined;
  probes = 0;
  denyFreshRecheck = true;
  await port.run();
  assert.equal(probes, 3);
  stillReserved();

  advance(1_000);
  denyFreshRecheck = false;
  probes = 0;
  await port.run();
  assert.equal(probes, 3, "the commit rechecks the absent writer and leaves the current PID owner alone");
  assert.equal(journal.lookup(id)?.outcome, "outcome_unknown");
  assert.deepEqual(journal.ownedSlots(reused), []);
  assert.equal(journal.ownedSlots(live).length, 1);
  assert.notEqual(statSync(marker).mtimeMs, originalHint);
  assert.equal(statSync(unrelated).mtimeMs, unrelatedHint, "recovery must not wake another session in the same workspace");
  assert.doesNotThrow(() => background.accept("capacity", "fill", "digest", live, { capacity: 2 }));
});
