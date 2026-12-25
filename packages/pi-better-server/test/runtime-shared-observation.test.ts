import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openStore } from "../../operation-coordinator/index.ts";
import { collectDoctorReport, formatDoctorReport } from "../src/runtime/doctor.ts";
import { startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";
import { openSharedBackground } from "../src/runtime/shared-background.ts";
import { SHARED_OBSERVATION_CAPABILITY, sharedObservationRuntime, type ObservationSourceId, type ObservationWriter } from "../src/runtime/shared-observation.ts";
import { createWorkBudget } from "../src/runtime/work-budget.ts";

const supported = process.platform === "darwin" || process.platform === "linux";

for (const { name, incumbentRounds, backgroundPeers } of [
  { name: "startup", incumbentRounds: 0, backgroundPeers: 1 },
  { name: "after renewal", incumbentRounds: 2, backgroundPeers: 1 },
  { name: "with multiple partial peers", incumbentRounds: 0, backgroundPeers: 3 },
]) {
  test(`separate verified writer inventories both make progress ${name}`, { skip: !supported }, async t => {
    const agent = mkdtempSync(join(realpathSync(tmpdir()), "embedded-observation-scoped-"));
    const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
    delete process.env.PI_SUBAGENT_DURABLE_DIR;
    const cleanup: Array<() => void> = [];
    t.after(() => {
      for (const close of cleanup) close();
      if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
      rmSync(agent, { recursive: true, force: true });
    });
    const commits: ObservationSourceId[] = [];
    const group = (id: ObservationSourceId, count: number) => {
      const writers: ObservationWriter[] = [];
      return Array.from({ length: count }, (_, index) => {
        const buildId = `${id}-${index}`;
        const shared = openSharedBackground(agent, buildId);
        const store = openStore({ path: shared.database, sharedBackground: true });
        const port = sharedObservationRuntime(shared, store, createWorkBudget(), buildId, assert.fail);
        cleanup.push(() => { port.close(); store.close(); });
        writers.push({ instanceId: shared.owner.instance, buildId, role: "serving", coordination: store.coordinationStatus(),
          sources: { [id]: "fenced" }, schedules: [id], observationCapabilities: [SHARED_OBSERVATION_CAPABILITY] });
        port.register({ id, coverage: () => ({ status: "verified", writers,
          // Let every Background peer contend in the multiple-peer case.
          verifiedTargetBuildId: backgroundPeers === 1 ? "background-0" : undefined }),
          due: () => ({ revision: 1, items: [{ id }] }), revision: () => 1, observe: item => item.id,
          commit: () => true, committed: () => { commits.push(id); },
        });
        return port;
      });
    };
    const background = group("background", backgroundPeers);
    for (let round = 0; round < incumbentRounds; round++) await background[0]!.run();
    assert.equal(commits.length, incumbentRounds);
    const subagents = group("subagents", 1);
    const first = commits.length;
    for (let round = 0; round < 5; round++) {
      for (const port of [...background, ...subagents]) await port.run();
    }
    const scheduled = commits.slice(first);
    for (const source of ["background", "subagents"]) {
      assert.ok(scheduled.filter(id => id === source).length >= 2, `${source} did not get repeated turns: ${scheduled.join(", ")}`);
    }
  });
}

test("a preferred partial scheduler yields and both sources progress when registrations change", {
  skip: !supported,
}, async t => {
  const agent = mkdtempSync(join(realpathSync(tmpdir()), "embedded-observation-coverage-"));
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => {
    if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
    rmSync(agent, { recursive: true, force: true });
  });
  const create = (instanceId: string) => {
    const shared = openSharedBackground(agent, instanceId);
    const store = openStore({ path: shared.database, sharedBackground: true });
    const port = sharedObservationRuntime(shared, store, createWorkBudget(), instanceId, assert.fail);
    return { store, port, writer: { instanceId, buildId: instanceId, role: "serving" as const,
      coordination: store.coordinationStatus(), observationCapabilities: [SHARED_OBSERVATION_CAPABILITY] } };
  };
  const target = create("target"), peer = create("peer");
  try {
    const backgroundOnly: ObservationWriter = { ...target.writer,
      sources: { background: "fenced", subagents: "stopped" }, schedules: ["background"] };
    let writers = [backgroundOnly];
    const committed: string[] = [];
    const register = (host: typeof target, id: ObservationSourceId) => host.port.register({
      id, coverage: () => ({ status: "verified", writers, verifiedTargetBuildId: "target" }),
      due: () => ({ revision: 1, items: [{ id }] }), revision: () => 1,
      observe: item => item.id, commit: () => true,
      committed: () => { committed.push(`${host.writer.instanceId}:${id}`); },
    });
    register(target, "background");
    await target.port.run();
    assert.equal(target.store.readDiscoveryClaim(SHARED_OBSERVATION_CAPABILITY)?.hostId, "target");
    writers = [backgroundOnly, { ...peer.writer, sources: { background: "fenced", subagents: "fenced" },
      schedules: ["background", "subagents"] }];
    const unregisterBackground = register(peer, "background");
    register(peer, "subagents");
    await peer.port.run();
    await target.port.run();
    await peer.port.run();
    assert.deepEqual(committed, ["target:background", "peer:background", "peer:subagents"]);

    // The incumbent gives up its claim immediately when it drops one source.
    unregisterBackground();
    assert.equal(target.store.readDiscoveryClaim(SHARED_OBSERVATION_CAPABILITY), null);
    writers = [backgroundOnly, { ...peer.writer, sources: { background: "stopped", subagents: "fenced" }, schedules: ["subagents"] }];
    await peer.port.run();
    assert.equal(committed.at(-1), "peer:subagents");
    await target.port.run();
    await peer.port.run();
    await target.port.run();
    assert.equal(committed.at(-1), "target:background", "a disjoint Subagent incumbent also gives Background a turn");
  } finally {
    for (const host of [target, peer]) { host.port.close(); host.store.close(); }
  }
});

test("Embedded transfers a batch to the verified serving build and reports incompatible writers in Doctor", {
  skip: !supported,
}, async t => {
  const agent = mkdtempSync(join(realpathSync(tmpdir()), "embedded-observation-"));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  let first: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
  t.after(async () => {
    try { await first?.stop(); }
    finally {
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
      rmSync(agent, { recursive: true, force: true });
    }
  });
  first = await startSharedEmbeddedBackground(agent, { observationBuildId: "serving-build" });
  await first.client.ready;
  const root = openSharedBackground(agent, "candidate-host");
  const store = openStore({ path: root.database, sharedBackground: true });
  const port = first.observation!;
  const candidate = sharedObservationRuntime(root, store, createWorkBudget(), "target-build", assert.fail);
  try {
    const contract = first.coordinationStatus();
    assert.ok(contract);
    const writer = (instanceId: string, buildId: string): ObservationWriter => ({
      instanceId, buildId, role: "serving", coordination: contract,
      observationCapabilities: [SHARED_OBSERVATION_CAPABILITY], sources: { background: "fenced", subagents: "fenced" },
      schedules: ["background"],
    });
    const serving = writer(first.instanceId, "serving-build");
    const target = writer(root.owner.instance, "target-build");
    let writers: ObservationWriter[] = [serving, { ...target, role: "staged", sources: { background: "stopped", subagents: "stopped" } }];
    let verifiedTargetBuildId: string | undefined = target.buildId;
    const coverage = () => ({ status: "verified" as const, writers, verifiedTargetBuildId });
    let releaseObservation: (() => void) | undefined;
    let observationStarted: (() => void) | undefined;
    let pageReads = 0;
    const committed: string[] = [];
    const source = (id: ObservationSourceId, host: string) => ({
      id, coverage,
      due: () => { pageReads++; return { revision: 0, items: [{ id: "fixture-due" }] }; },
      revision: () => 0,
      async observe() {
        if (host === "first" && observationStarted) await new Promise<void>(resolve => {
          releaseObservation = resolve;
          observationStarted!();
        });
        return host;
      },
      commit: () => true as const,
      committed: () => committed.push(host),
    });
    port.register(source("background", "first"));
    candidate.register(source("background", "target"));
    await candidate.run();
    assert.equal(pageReads, 0);
    const started = new Promise<void>(resolve => { observationStarted = resolve; });
    const inflight = port.run();
    await started;
    try {
      writers = [serving, target];
      await candidate.run();
      assert.equal(pageReads, 1, "verified target waits for the incumbent to release");
      port.release();
      await candidate.run();
      assert.deepEqual(committed, ["target"]);
    } finally { releaseObservation?.(); }
    await inflight;
    assert.deepEqual(committed, ["target"], "released batch cannot publish");

    candidate.release();
    await port.run();
    assert.equal(pageReads, 2, "non-target cannot take an available lease from an eligible target");

    // Same protocol, schema, and record compatibility does not prove adoption.
    writers = [serving, { ...target, observationCapabilities: [] }];
    await port.run();
    assert.equal(pageReads, 2);
    assert.equal(first.capabilityActivity().recovery.state, "active");
    const harnessManifest = fileURLToPath(new URL("../../pi-better-harness/package.json", import.meta.url));
    const report = await collectDoctorReport({ agentDir: agent, harnessManifest, runtimeProfile: {
      managed: "not-requested", enabled: [], unavailable: [],
      embedded: { coordination: "shared", activity: first.capabilityActivity() },
    } });
    const finding = report.checks.find(check => check.id === "execution.embedded.observation-background");
    assert.equal(finding?.status, "warn");
    assert.equal(finding?.evidence.restartRequired, true);
    assert.match(formatDoctorReport(report), /Restart the incompatible Embedded writer for background/);

    // An incompatible writer that is proven stopped no longer participates.
    observationStarted = undefined;
    verifiedTargetBuildId = undefined;
    writers = [serving, { ...target, observationCapabilities: [], sources: { background: "stopped", subagents: "stopped" } }];
    await port.run();
    assert.deepEqual(committed, ["target", "first"]);
    port.release();
    assert.equal((await first.client.request("runtime_get_metrics")).executor.worker, "inactive");
    assert.deepEqual(first.mutationMetrics(), { active: 1, leases: 1 });
    await assert.rejects(first.client.request("runtime_background_tool", {}), /grant|authority|admission/i);
  } finally {
    candidate.close();
    store.close();
  }
});

test("one or sixteen concurrent scheduling hints use the same bounded source calls and batch-local process samples", {
  skip: !supported,
}, async t => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "observation-batch-")));
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => {
    if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
    rmSync(parent, { recursive: true, force: true });
  });
  const agent = join(parent, "agent");
  mkdirSync(agent, { mode: 0o700 });
  const shared = openSharedBackground(agent, "serving-host");
  const store = openStore({ path: shared.database, sharedBackground: true });
  const budget = createWorkBudget();
  const host = sharedObservationRuntime(shared, store, budget, "build", assert.fail);
  const writer: ObservationWriter = { instanceId: shared.owner.instance, buildId: "build", role: "serving",
    coordination: store.coordinationStatus(), sources: { background: "fenced", subagents: "fenced" },
    observationCapabilities: [SHARED_OBSERVATION_CAPABILITY], schedules: ["background", "subagents"] };
  let writers = [writer];
  const coverage = () => ({ status: "verified" as const, writers });
  const samples: unknown[] = [];
  const commits: string[] = [];
  const originalKill = process.kill;
  let probes = 0, dueReads = 0, revision = 0;
  t.mock.method(process, "kill", (pid: number, signal: string | number) => {
    if (pid === process.pid && signal === 0) probes++;
    return originalKill(pid, signal);
  });
  try {
    const register = (id: ObservationSourceId, changesWhileObserving = false) => host.register({
      id, coverage,
      due: () => { dueReads++; return { revision, items: [{ id }] }; },
      revision: () => revision,
      observe(_item, batch) {
        const sample = batch.observeProcess(shared.owner, 10_000);
        if (changesWhileObserving) revision++;
        return sample;
      },
      commit: () => true,
      committed(items) { samples.push(items[0]?.observation); commits.push(id); },
    });
    const unregisterBackground = register("background");
    const unregister = register("subagents");
    // Concurrent hints for the same root join the outstanding batch.
    for (const callers of [1, 16]) {
      const previous = { probes, dueReads };
      await Promise.all(Array.from({ length: callers }, () => host.run()));
      assert.deepEqual({ probes: probes - previous.probes, dueReads: dueReads - previous.dueReads }, { probes: 1, dueReads: 2 });
    }
    assert.deepEqual(commits, ["background", "subagents", "background", "subagents"]);
    assert.equal(samples[0], samples[1]);
    assert.notEqual(samples[0], samples[2]);
    assert.deepEqual(budget.metrics().lanes.repair!.completed, 2);
    unregister();
    register("subagents", true);
    await host.run();
    assert.deepEqual(commits.at(-1), "background", "changed source revision was not delivered");
    unregisterBackground();
    register("background");
    writers = [{ ...writer, sources: { ...writer.sources, subagents: "legacy" } }];
    const previous = { probes, dueReads };
    await host.run();
    assert.deepEqual({ probes: probes - previous.probes, dueReads: dueReads - previous.dueReads }, { probes: 1, dueReads: 1 });
    assert.equal(host.activity()["observation-subagents"]?.state, "restart-required");
  } finally { host.close(); store.close(); }
});

test("a covered follower requires fresh namespace proof when taking, renewing, and committing a turn", { skip: !supported }, async t => {
  const agent = mkdtempSync(join(realpathSync(tmpdir()), "embedded-observation-namespace-"));
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.after(() => {
    if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
    rmSync(agent, { recursive: true, force: true });
  });
  const shared = openSharedBackground(agent, "candidate");
  const store = openStore({ path: shared.database, sharedBackground: true });
  shared.activate();
  const logs: string[] = [];
  const host = sharedObservationRuntime(shared, store, createWorkBudget(), "build", message => logs.push(message));
  const writer: ObservationWriter = { instanceId: shared.owner.instance, buildId: "build", role: "serving",
    coordination: store.coordinationStatus(), sources: { background: "fenced" },
    observationCapabilities: [SHARED_OBSERVATION_CAPABILITY], schedules: ["background"] };
  const registration = join(shared.root, "server-registration-v1.json");
  const replaceAuthority = () => writeFileSync(registration, "{}", { mode: 0o600, flag: "wx" });
  let dueReads = 0, commits = 0, hints = 0;
  let started!: () => void, resume!: () => void;
  const observing = new Promise<void>(resolve => { started = resolve; });
  const paused = new Promise<void>(resolve => { resume = resolve; });
  host.register({ id: "background", coverage: () => ({ status: "verified", writers: [writer] }),
    due: () => { dueReads++; return { revision: 1, items: [{ id: "due" }] }; }, revision: () => 1,
    async observe() { started(); await paused; },
    commit: () => { commits++; return true; }, committed: () => { hints++; },
  });
  try {
    const lease = store.sharedObservationLease();
    const incumbent = lease.acquire("incumbent", () => true, ["background"])!;
    assert.ok(incumbent);
    replaceAuthority();
    await host.run();
    assert.equal(host.activity()["observation-background"]?.state, "standby");
    assert.deepEqual(logs, []);
    assert.equal(lease.release(incumbent), true);

    await host.run();
    assert.match(logs.at(-1)!, /namespace changed or is registered to a daemon/);
    assert.equal(store.readDiscoveryClaim(SHARED_OBSERVATION_CAPABILITY), null);
    assert.equal(dueReads, 0);

    rmSync(registration);
    const batch = host.run()!;
    await Promise.race([observing, batch.then(() => assert.fail("batch did not start observation"))]);
    assert.equal(store.readDiscoveryClaim(SHARED_OBSERVATION_CAPABILITY)?.hostId, shared.owner.instance);
    replaceAuthority();
    resume();
    await batch;
    assert.equal(commits, 0);
    assert.equal(hints, 0);
    assert.equal(logs.length, 2);
    assert.match(logs.at(-1)!, /namespace changed or is registered to a daemon/);

    await host.run();
    assert.equal(dueReads, 1, "renewal must verify before reading a new due page");
    assert.equal(logs.length, 3);
    assert.match(logs.at(-1)!, /namespace changed or is registered to a daemon/);

    rmSync(registration);
    await host.run();
    assert.equal(commits, 1);
    assert.equal(hints, 1);
  } finally { resume(); host.close(); store.close(); }
});
