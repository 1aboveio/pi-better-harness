import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openEmbeddedPreflight, type RequiredCheck, type UpgradeObservation } from "../extensions/runtime-generation/embedded-preflight.ts";
import { attachEmbeddedPreflight, foregroundEmbeddedPreflight } from "../extensions/runtime-generation/foreground-preflight.ts";
import { retainInstalledGeneration } from "../extensions/runtime-generation/generation.ts";
import { acquireMutationStore } from "../../pi-better-server/src/runtime/mutation-store.ts";
import { checkEmbeddedCandidate } from "../../pi-better-server/src/runtime/embedded-preflight.ts";
import { startSharedEmbeddedBackground } from "../../pi-better-server/src/runtime/embedded.ts";
import { openSharedBackground } from "../../pi-better-server/src/runtime/shared-background.ts";

delete process.env.PI_SUBAGENT_DURABLE_DIR;

const supported = process.platform === "darwin" || process.platform === "linux";
const ids = ["policy", "abi", "sdk", "capabilities", "ownership", "durable"] as const;
const pass = (): RequiredCheck[] => ids.map(id => ({ id, status: "pass" }));

function fixture(agent: string) {
  const npm = join(agent, "npm"), modules = join(npm, "node_modules");
  const harness = join(modules, "pi-better-harness"), server = join(modules, "pi-better-server");
  mkdirSync(join(server, "src/runtime"), { recursive: true, mode: 0o700 });
  mkdirSync(harness, { mode: 0o700 });
  const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
  let packages: object;
  return { harness, unpack(version: string, advisory = false) {
    const dependencies = { "pi-better-server": version };
    json(join(harness, "package.json"), { version, dependencies });
    json(join(server, "package.json"), { version, engines: { node: ">=22.19.0" }, peerDependencies: { "@earendil-works/pi-coding-agent": ">=1.0.0" } });
    const contract = JSON.parse(readFileSync(new URL("../../pi-better-server/src/runtime/embedded-preflight.json", import.meta.url), "utf8"));
    if (advisory) contract.capabilities = contract.capabilities.filter((id: string) => id !== "runtime-supervisor-review-recipient-v1");
    json(join(server, "src/runtime/embedded-preflight.json"), contract);
    packages = { "node_modules/pi-better-harness": { version, dependencies }, "node_modules/pi-better-server": { version } };
  }, commit() {
    json(join(npm, "package-lock.json"), { lockfileVersion: 3, packages: { "": {}, ...packages } });
    json(join(modules, ".package-lock.json"), { lockfileVersion: 3, packages });
  } };
}

type ForegroundMessage = "prompt" | { state: UpgradeObservation; checks: number };

function forkForeground(agent: string, buildId: string, signal: AbortSignal) {
  const child = fork(fileURLToPath(import.meta.url), ["foreground", agent, buildId], { execArgv: ["--import", "tsx"] });
  const messages: ForegroundMessage[] = [];
  const closed = new Promise<void>(resolve => child.once("close", resolve));
  let childError: Error | undefined;
  child.on("error", error => { childError ??= error; });
  child.on("message", (message: ForegroundMessage) => messages.push(message));

  async function until<T extends ForegroundMessage>(predicate: (message: ForegroundMessage) => message is T): Promise<T> {
    for (;;) {
      const match = messages.find(predicate);
      if (match !== undefined) return match;
      const waiting = new AbortController();
      try {
        await Promise.race([once(child, "message", { signal: AbortSignal.any([signal, waiting.signal]) }), closed.then(() => {
          throw childError ?? new Error(`Foreground closed before its expected message (exit ${child.exitCode ?? child.signalCode})`);
        })]);
      } finally { waiting.abort(); }
    }
  }

  async function stop() {
    if (child.connected) child.send("stop", () => {});
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 1000);
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(() => deadline.reject(new Error(`Foreground ${child.pid} did not close after shutdown`)), 4000);
    try {
      await Promise.race([closed, deadline.promise]);
    } finally {
      clearTimeout(force);
      clearTimeout(timer);
      if (child.connected) child.disconnect();
    }
  }

  return { child, messages, until, stop,
    state: (status: UpgradeObservation["status"]) => until((m): m is Exclude<ForegroundMessage, string> => m !== "prompt" && m.state.status === status) };
}

function foregroundFixture(t: TestContext) {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "embedded-preflight-ipc-")));
  const panes: ReturnType<typeof forkForeground>[] = [];
  let lease: number | undefined;
  t.after(async () => {
    try {
      const stopped = await Promise.allSettled(panes.map(pane => pane.stop()));
      if (lease !== undefined) closeSync(lease);
      const failures = stopped.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, failures.map(String).join(", "));
      rmSync(agent, { recursive: true, force: true });
    } catch (error) {
      t.diagnostic(`Embedded preflight foreground cleanup failed: ${String(error)}`);
      throw error;
    }
  });
  const install = fixture(agent);
  install.unpack("1.0.0"); install.commit();
  const serving = retainInstalledGeneration(agent, install.harness);
  lease = serving.leaseFd;
  // An established Embedded namespace is the starting point for upgrade delivery.
  const shared = openSharedBackground(agent, "preflight-fixture-setup");
  acquireMutationStore(shared.root, true).release();
  return { agent, install, serving, start() {
    const pane = forkForeground(agent, serving.buildId, t.signal);
    panes.push(pane);
    return pane;
  } };
}

if (process.argv[2] === "foreground") {
  const [agent, buildId] = process.argv.slice(3) as [string, string];
  let answer: ((value: boolean) => void) | undefined;
  let checks = 0;
  const observer = await openEmbeddedPreflight({ agentDir: agent, servingBuild: () => buildId, checkLocal() { checks++; return pass(); },
    ask: () => new Promise(resolve => { answer = resolve; process.send!("prompt"); }),
    changed: state => process.send!({ state, checks }) });
  process.once("disconnect", () => observer.close());
  process.on("message", (message: string) => {
    if (message === "approve") answer?.(true);
    if (message === "decline") answer?.(false);
    if (message === "stop") { observer.close(); if (process.connected) process.disconnect(); }
  });
  if (process.connected) await observer.resume();
  else observer.close();
} else {
  test("two live foregrounds receive one committed candidate, share a prompt, and decline together", { skip: !supported, timeout: 12000 }, async t => {
    const { agent, install, serving, start } = foregroundFixture(t);
    const panes = [start(), start()];
    await Promise.all(panes.map(pane => pane.state("current")));
    install.unpack("2.0.0", true); install.commit();
    const published = await Promise.all(panes.map(pane => pane.state("awaiting-answer")));
    assert.equal(published[0]!.state.installedBuild, published[1]!.state.installedBuild);
    assert.notEqual(published[0]!.state.installedBuild, serving.buildId);
    assert.deepEqual(published.map(item => item.checks), [1, 1]);
    const claimant = await Promise.race(panes.map(async pane => { await pane.until((m): m is "prompt" => m === "prompt"); return pane; }));
    claimant.child.send("decline");
    const declined = await Promise.all(panes.map(pane => pane.state("declined")));
    assert.equal(panes.flatMap(pane => pane.messages).filter(m => m === "prompt").length, 1);
    assert.deepEqual(declined.map(item => item.checks), [1, 1]);
    assert.ok(declined.every(item => item.state.servingBuild === serving.buildId));
    const shared = openSharedBackground(agent, "preflight-test-inspection");
    const lease = acquireMutationStore(shared.root, true);
    try {
      const record = JSON.parse(lease.store.readEmbeddedUpgrade());
      assert.equal(record.candidate.buildId, published[0]!.state.installedBuild);
      assert.equal(record.decision.state, "declined");
    } finally { lease.release(); }
    t.diagnostic(JSON.stringify({ foregrounds: 2, committedCandidates: new Set(published.map(item => item.state.installedBuild)).size, localChecksAtFirstObservation: published.map(item => item.checks), prompts: 1 }));
  });

  test("failed foreground setup closes both IPC peers before removing their directory", { skip: !supported, timeout: 12000 }, async t => {
    let agent: string | undefined;
    const closed = new Map<ReturnType<typeof fork>, boolean>();
    const setupFailure = new Error("foreground setup interrupted");
    await t.test("partial setup with an unresponsive foreground", async setup => {
      const fixture = foregroundFixture(setup);
      agent = fixture.agent;
      await assert.rejects(async () => {
        const first = fixture.start();
        const second = fixture.start();
        await Promise.all([first.state("current"), second.state("current")]);
        for (const { child } of [first, second]) child.once("close", () => closed.set(child, existsSync(fixture.agent)));
        assert.ok(first.child.kill("SIGSTOP"));
        throw setupFailure;
      }, error => error === setupFailure);
    });
    assert.equal(closed.size, 2);
    for (const [child, directoryExisted] of closed) {
      assert.equal(directoryExisted, true);
      assert.equal(child.connected, false);
    }
    assert.deepEqual([...closed.keys()].map(child => child.signalCode).sort(), ["SIGKILL", null]);
    assert.ok(agent);
    assert.equal(existsSync(agent), false);
  });

  test("the same foreground reconciles an update after a repaired directory admits preflight on resume", { skip: !supported, timeout: 5000 }, async t => {
    const agent = realpathSync(mkdtempSync(join(tmpdir(), "embedded-preflight-repaired-")));
    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agent;
    t.after(() => {
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      rmSync(agent, { recursive: true, force: true });
    });
    const install = fixture(agent);
    install.unpack("1.0.0"); install.commit();
    const serving = retainInstalledGeneration(agent, install.harness);
    const host = await startSharedEmbeddedBackground(agent);
    type Context = { isProjectTrusted(): boolean };
    const hooks = new Map<string, (event: { reason?: string }, ctx: Context) => void | Promise<void>>();
    const pi = { on: (event: string, handler: NonNullable<ReturnType<typeof hooks.get>>) => hooks.set(event, handler) };
    const profile = { agentDir: agent, async start() {}, embedded: () => host };
    const release = fileURLToPath(new URL("../../pi-better-server", import.meta.url));
    const generation = { root: serving.root, buildId: serving.buildId, release };
    const ready = Promise.withResolvers<UpgradeObservation>();
    attachEmbeddedPreflight(pi as unknown as Parameters<typeof attachEmbeddedPreflight>[0],
      profile as unknown as Parameters<typeof attachEmbeddedPreflight>[1], generation,
      { serving: () => generation, changed: state => { if (state.status === "ready") ready.resolve(state); } });
    const start = hooks.get("session_start")!;
    const shutdown = hooks.get("session_shutdown")!;
    const first = { isProjectTrusted: () => true };
    const resumed = { isProjectTrusted: () => true };
    try {
      await host.client.ready;
      const before = host.mutationMetrics();
      chmodSync(agent, 0o777);
      start({}, first);
      await setImmediate();
      assert.equal(await foregroundEmbeddedPreflight(agent), undefined);
      assert.deepEqual(host.mutationMetrics(), before);
      await shutdown({ reason: "resume" }, first);

      install.unpack("2.0.0"); install.commit();
      chmodSync(agent, 0o700);
      start({}, resumed);
      await setImmediate();
      const participant = await foregroundEmbeddedPreflight(agent);
      assert.ok(participant, "the repaired directory should admit preflight in the existing foreground");
      const observation = await ready.promise;
      assert.equal(observation.servingBuild, serving.buildId);
      assert.equal(observation.serverVersion, "2.0.0");
      assert.deepEqual(participant.observation(), observation);

      start({}, { isProjectTrusted: () => true });
      start({}, resumed);
      await setImmediate();
      assert.equal(await foregroundEmbeddedPreflight(agent), participant);
      assert.deepEqual(host.mutationMetrics(), { active: before.active, leases: before.leases + 1 });
    } finally {
      chmodSync(agent, 0o700);
      await shutdown({ reason: "quit" }, resumed);
      await host.stop();
      closeSync(serving.leaseFd);
    }
  });

  test("initial review and revalidation verify durable owners for both execution kinds", { skip: !supported }, async t => {
    const agent = realpathSync(mkdtempSync(join(tmpdir(), "embedded-preflight-owners-")));
    t.after(() => rmSync(agent, { recursive: true, force: true }));
    const install = fixture(agent);
    install.unpack("1.0.0"); install.commit();
    const serving = retainInstalledGeneration(agent, install.harness);
    const shared = openSharedBackground(agent, "preflight-owners");
    const lease = acquireMutationStore(shared.root, true);
    const subagents = lease.store.sharedSubagentLaunchJournal();
    subagents.accept("subagent-owner", "live", "digest", shared.owner);
    assert.ok(subagents.reserve("subagent-owner", "live", shared.owner, 1));
    lease.store.backgroundRequests().accept("background-owner", "live", "digest", shared.owner, { capacity: 32 });
    const sdkDirectory = fileURLToPath(new URL("../../../node_modules/@earendil-works/pi-coding-agent/", import.meta.url));
    const preflight = await openEmbeddedPreflight({ agentDir: agent, servingBuild: () => serving.buildId,
      checkLocal: candidate => checkEmbeddedCandidate(candidate, { agentDir: agent, root: shared.root, instanceId: shared.owner.instance,
        sdkDirectory, projectTrusted: () => true, sharedSubagents: true }) });
    try {
      install.unpack("2.0.0"); install.commit();
      await preflight.resume();
      assert.equal(preflight.observation().status, "ready");
      const candidate = preflight.candidate()!;
      const generation = await preflight.revalidate(candidate);
      assert.ok(generation);
      closeSync(generation.leaseFd);

      // A PID match with a different start token cannot authorize a switch.
      const unverifiable = { ...shared.owner, start: "unknown-start" };
      subagents.accept("subagent-owner", "unverified", "digest", unverifiable);
      assert.ok(subagents.reserve("subagent-owner", "unverified", unverifiable, 1));
      assert.equal(await preflight.revalidate(candidate), undefined);
      assert.equal(preflight.observation().required.find(check => check.id === "ownership")?.status, "fail");
      await preflight.resume();
      assert.equal(preflight.observation().status, "blocked");

      subagents.release("subagent-owner", "unverified", unverifiable);
      const db = new DatabaseSync(shared.database);
      try { db.prepare("INSERT INTO shared_background_active(request_key) VALUES (?)").run("orphan-capacity-entry"); }
      finally { db.close(); }
      await preflight.resume();
      assert.equal(preflight.observation().required.find(check => check.id === "ownership")?.status, "fail");
    } finally { preflight.close(); lease.release(); closeSync(serving.leaseFd); }
  });

  test("approval is bound to the reviewed installation and silence retains serving", { skip: !supported, timeout: 5000 }, async t => {
    const agent = realpathSync(mkdtempSync(join(tmpdir(), "embedded-preflight-decision-")));
    const install = fixture(agent);
    install.unpack("1.0.0"); install.commit();
    const serving = retainInstalledGeneration(agent, install.harness);
    let prompts = 0;
    let onDecision: ((state: UpgradeObservation) => void) | undefined;
    const observer = await openEmbeddedPreflight({ agentDir: agent, servingBuild: () => serving.buildId, checkLocal: pass,
      async ask() { return ++prompts === 1 ? true : undefined; },
      changed: state => onDecision?.(state) });
    t.after(() => { observer.close(); closeSync(serving.leaseFd); rmSync(agent, { recursive: true, force: true }); });
    async function observeDecision(status: "ready" | "unanswered", trigger: () => void | Promise<void>) {
      const observed = Promise.withResolvers<void>();
      onDecision = state => { if (state.status === status) observed.resolve(); };
      // The production watchers are unref'd. Keep the test alive until the real
      // notification arrives, or fail with the last state at a bounded deadline.
      const deadline = setTimeout(() => observed.reject(new Error(
        `Expected ${status} notification, saw ${observer.observation().status} after ${prompts} prompt(s)`)), 2000);
      try { await Promise.all([observed.promise, Promise.resolve().then(trigger)]); }
      finally { clearTimeout(deadline); onDecision = undefined; }
    }
    await observeDecision("ready", () => {
      install.unpack("2.0.0", true); install.commit();
      return observer.resume();
    });
    const reviewed = observer.candidate()!;
    const authorized = await observer.revalidate(reviewed);
    assert.ok(authorized);
    closeSync(authorized.leaseFd);
    assert.equal(await observer.revalidate({ ...reviewed, contract: { ...reviewed.contract!,
      capabilities: ["runtime-supervisor-review-recipient-v1"] } }), undefined, "Approval cannot authorize different evidence for the same build");
    await observeDecision("unanswered", () => {
      install.unpack("2.0.1", true); install.commit();
    });
    assert.equal(prompts, 2);
    assert.equal(observer.observation().servingBuild, serving.buildId);
    assert.equal(await observer.revalidate(reviewed), undefined);
    assert.equal(await observer.revalidate(observer.candidate()!), undefined);
  });

  test("missed updates reconcile on resume, required unknown blocks, and an older approval cannot authorize the new commit", { skip: !supported }, async t => {
    const agent = realpathSync(mkdtempSync(join(tmpdir(), "embedded-preflight-resume-")));
    const install = fixture(agent);
    install.unpack("1.0.0"); install.commit();
    const serving = retainInstalledGeneration(agent, install.harness);
    t.after(() => { closeSync(serving.leaseFd); rmSync(agent, { recursive: true, force: true }); });
    let mandatory = true;
    let resolvePrompt: ((answer: boolean) => void) | undefined;
    let capturedSignal: AbortSignal | undefined;
    const observer = await openEmbeddedPreflight({ agentDir: agent, servingBuild: () => serving.buildId,
      checkLocal: () => mandatory ? pass() : pass().filter(check => check.id !== "ownership"),
      ask: (_candidate, _detail, signal) => new Promise(resolve => { resolvePrompt = resolve; capturedSignal = signal; }) });
    t.after(() => observer.close());
    install.unpack("2.0.0", true);
    await observer.resume();
    assert.equal(observer.observation().status, "install-unverified");
    assert.equal(observer.candidate(), undefined);
    install.commit();
    await observer.resume();
    const old = observer.candidate()!;
    assert.equal(observer.observation().status, "awaiting-answer");
    assert.ok(resolvePrompt);
    install.unpack("3.0.0"); install.commit();
    resolvePrompt(true);
    mandatory = false;
    await observer.resume();
    assert.equal(capturedSignal?.aborted, true);
    assert.equal(observer.observation().status, "blocked");
    assert.equal(observer.observation().required.find(check => check.id === "ownership")?.status, "unknown");
    assert.equal(await observer.revalidate(old), undefined);
    assert.equal(await observer.revalidate(observer.candidate()!), undefined);
    mandatory = true;
    await observer.resume();
    assert.equal(observer.observation().status, "ready");
    const generation = await observer.revalidate(observer.candidate()!);
    assert.ok(generation);
    closeSync(generation.leaseFd);
    assert.equal(JSON.parse(readFileSync(join(generation.root, "package.json"), "utf8")).version, "3.0.0");
    assert.equal(JSON.parse(readFileSync(join(serving.root, "package.json"), "utf8")).version, "1.0.0");
  });
}
