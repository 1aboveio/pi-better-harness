import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { on } from "node:events";
import fs, { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import test, { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { openStore } from "../../operation-coordinator/index.ts";
import { startSharedEmbeddedBackground } from "../src/runtime/embedded.ts";
import { openSharedBackground, sharedResultSupervisionPage } from "../src/runtime/shared-background.ts";
import { embeddedObservationCoverage } from "../src/runtime/shared-observation.ts";

const emptyCounts = () => ({ lstat: 0, realpath: 0, signals: 0, processes: 0, reads: 0, writes: 0, exec: 0 });
type Counts = ReturnType<typeof emptyCounts>;
const skip = process.platform !== "darwin" && process.platform !== "linux";

if (!isMainThread) {
  const { agents, now } = workerData as { agents: string[]; now: number };
  const hosts: Awaited<ReturnType<typeof startSharedEmbeddedBackground>>[] = [];
  mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  for (const [index, agent] of agents.entries()) {
    if (index > 0) mock.timers.tick(1);
    process.env.PI_CODING_AGENT_DIR = agent;
    const host = await startSharedEmbeddedBackground(agent, index === 0 ? { installedObservationBuildId: "live-build" } : {});
    await host.client.ready;
    await host.observation!.run();
    hosts.push(host);
  }
  const counts = hosts.map(emptyCounts);
  const countPath = (method: "lstat" | "realpath", path: unknown) => {
    const index = hosts.findIndex(({ root }) => path === root || String(path).startsWith(root + sep));
    if (index !== -1) counts[index]![method]++;
  };
  const { lstatSync, realpathSync } = fs;
  mock.method(fs, "lstatSync", (...args: Parameters<typeof lstatSync>) => {
    countPath("lstat", args[0]);
    return Reflect.apply(lstatSync, fs, args);
  });
  mock.method(fs, "realpathSync", (...args: Parameters<typeof realpathSync>) => {
    countPath("realpath", args[0]);
    return Reflect.apply(realpathSync, fs, args);
  });
  // Both recovery callbacks run synchronously up to the queued observation batch.
  // Classify statements and probes by the namespace whose timer or batch runs.
  let active = 0;
  for (const method of ["get", "all", "iterate", "run"] as const) {
    const original = StatementSync.prototype[method];
    mock.method(StatementSync.prototype, method, function (this: StatementSync, ...args: unknown[]) {
      counts[active]![method === "run" ? "writes" : "reads"]++;
      return Reflect.apply(original, this, args);
    });
  }
  const exec = DatabaseSync.prototype.exec;
  mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    counts[active]!.exec++;
    return exec.call(this, sql);
  });
  const kill = process.kill;
  mock.method(process, "kill", (pid: number, signal: string | number) => {
    if (signal === 0) counts[active]!.signals++;
    return kill(pid, signal);
  });
  const execFileSync = childProcess.execFileSync;
  mock.method(childProcess, "execFileSync", (...args: unknown[]) => {
    counts[active]!.processes++;
    return Reflect.apply(execFileSync, childProcess, args);
  });
  syncBuiltinESMExports();
  const port = parentPort!;
  port.postMessage(hosts.map(host => host.instanceId));
  port.on("message", async () => {
    // Staggered timers let each namespace complete its full tick independently.
    for (const [index] of hosts.entries()) {
      active = index;
      mock.timers.tick(index === 0 ? 999 : 1);
      await setImmediate();
    }
    port.postMessage(counts.map(count => ({ ...count })));
    for (const count of counts) Object.assign(count, emptyCounts());
  });
} else test("full Embedded follower ticks stay read-only at 1, 16, and 32 windows", { skip, timeout: 30_000 }, async t => {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "embedded-observation-io-"));
  const agents = [join(parent, "fenced"), join(parent, "legacy")];
  for (const agent of agents) fs.mkdirSync(agent, { mode: 0o700 });
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const workers: { worker: Worker; next: () => Promise<unknown> }[] = [];
  const stores: ReturnType<typeof openStore>[] = [];
  try {
    for (const [index, agent] of agents.entries()) {
      const shared = openSharedBackground(agent, "incumbent");
      const store = openStore({ path: shared.database, sharedBackground: true, initializeSharedObservation: index === 0 ? true : undefined });
      stores.push(store);
      shared.activate();
      assert.equal(embeddedObservationCoverage(store, "incumbent", "live-build", false).required, index === 0);
      store.registerOperation({ operationId: "running-operation", taskId: "bgs_0123456789abcdefabcd", launchToken: "running-token",
        owner: { kind: "parent-session", workspace: agent, sessionId: "owner" }, observer: { kind: "local-supervisor", version: "1" },
        supervision: { hostId: "incumbent" } });
      if (index === 0) assert.ok(store.sharedObservationLease().acquire("incumbent", () => true, ["background"]));
      else assert.equal(sharedResultSupervisionPage(shared, store, store.backgroundRequests(), 0).scanning, true);
    }
    const instances = new Set<string>();
    const add = async () => {
      const worker = new Worker(new URL(import.meta.url), { execArgv: [], workerData: { agents, now } });
      const messages = on(worker, "message", { close: ["exit"], signal: t.signal });
      const next = async () => {
        const message = await messages.next();
        assert.ok(!message.done, "Embedded follower exited before replying");
        return message.value[0];
      };
      workers.push({ worker, next });
      for (const id of await next() as string[]) {
        assert.ok(!instances.has(id));
        instances.add(id);
      }
    };
    const samples: Counts[][] = [];
    for (const followers of [1, 16, 32]) {
      while (workers.length < followers) await Promise.all(Array.from({ length: Math.min(4, followers - workers.length) }, add));
      const measured = await Promise.all(workers.map(async ({ worker, next }) => {
        worker.postMessage("tick");
        return await next() as Counts[];
      }));
      const totals = agents.map((_, index) => measured.reduce((total, sample) => {
        for (const key of Object.keys(total) as (keyof Counts)[]) total[key] += sample[index]![key];
        return total;
      }, emptyCounts()));
      t.diagnostic(`${followers} followers fenced ${JSON.stringify(totals[0])} legacy ${JSON.stringify(totals[1])}`);
      samples.push(totals);
    }
    assert.equal(instances.size, 64);
    assert.deepEqual(samples, [1, 16, 32].map(followers => [
      { ...emptyCounts(), reads: 3 * followers }, { ...emptyCounts(), reads: 3 * followers },
    ]));
  } finally {
    await Promise.all(workers.map(({ worker }) => worker.terminate()));
    for (const store of stores) store.close();
    if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
    rmSync(parent, { recursive: true, force: true });
  }
});

if (isMainThread) test("legacy followers recover reservations independently and take over expired result discovery", { skip }, async t => {
  const agent = mkdtempSync(join(realpathSync(tmpdir()), "embedded-legacy-maintenance-"));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousDurable = process.env.PI_SUBAGENT_DURABLE_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const shared = openSharedBackground(agent, "incumbent");
  const store = openStore({ path: shared.database, sharedBackground: true });
  let host: Awaited<ReturnType<typeof startSharedEmbeddedBackground>> | undefined;
  try {
    shared.activate();
    store.registerOperation({ operationId: "running-operation", taskId: "bgs_0123456789abcdefabcd", launchToken: "running-token",
      owner: { kind: "parent-session", workspace: agent, sessionId: "owner" }, observer: { kind: "local-supervisor", version: "1" },
      supervision: { hostId: "incumbent" } });
    const journal = store.backgroundRequests();
    const scope = "background-result-discovery-v1";
    assert.equal(sharedResultSupervisionPage(shared, store, journal, 0).scanning, true);
    host = await startSharedEmbeddedBackground(agent);
    await host.client.ready;
    const registration = join(shared.root, "server-registration-v1.json");
    const departed = { ...shared.owner, start: "different-process-start" };
    journal.accept("owner", "interrupted", "digest", departed, { capacity: 4 });
    t.mock.timers.tick(1000);
    assert.equal(journal.read("owner", "interrupted")?.state, "returned");
    assert.equal(store.readDiscoveryClaim(scope)?.hostId, "incumbent");

    journal.accept("owner", "blocked", "digest", departed, { capacity: 4 });
    writeFileSync(registration, "{}", { mode: 0o600, flag: "wx" });
    t.mock.timers.tick(1000);
    assert.equal(journal.read("owner", "blocked")?.state, "accepted");
    assert.match(host.capabilityActivity().recovery.reason!, /namespace changed or is registered to a daemon/);

    rmSync(registration);
    t.mock.timers.tick(1000);
    assert.equal(journal.read("owner", "blocked")?.state, "returned");
    assert.equal(store.readDiscoveryClaim(scope)?.hostId, "incumbent");
    t.mock.timers.tick(2000);
    assert.equal(store.readDiscoveryClaim(scope)?.hostId, host.instanceId);
  } finally {
    try { await host?.stop(); }
    finally {
      store.close();
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousDurable !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previousDurable;
      rmSync(agent, { recursive: true, force: true });
    }
  }
});
