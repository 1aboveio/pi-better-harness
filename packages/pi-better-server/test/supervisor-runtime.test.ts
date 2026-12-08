import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { openStore } from "../../operation-coordinator/index.ts";
import { DaemonClient } from "../src/client.ts";
import { WorkClient } from "../src/runtime/work-client.mjs";
import { prepareSupervisorConsoleGrant } from "../src/runtime/supervisor-console-admission.ts";

test("isolated daemon admits live owners, consolidates decisions and honors live settings", { timeout: 30_000 }, async t => {
  const root = realpathSync(mkdtempSync("/tmp/pisv-"));
  const agent = join(root, "agent"), server = join(root, "server");
  mkdirSync(agent);
  const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SERVER_DIR: server, TMPDIR: root };
  for (const key of ["PI_SERVER_ACTIVATION_ID", "PI_SERVER_ROLLBACK_OPERATION_ID", "PI_SERVER_ROLLBACK_PERMIT"]) delete env[key];
  const child = fork(new URL("./support/work-daemon.ts", import.meta.url), [], {
    execArgv: ["--import", "tsx"], env, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const adapters: { closeCatalogHost(): void }[] = [], clients: WorkClient[] = [];
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.send("stop");
    assert.deepEqual(await exited, [0, null]);
  };
  t.after(async () => {
    adapters.forEach(a => a.closeCatalogHost()); clients.forEach(c => c.close());
    try { await stop(); } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const [started] = await Promise.race([once(child, "message"), once(child, "exit").then(() => { throw new Error("Daemon startup failed"); })]);
  const set = (enabled: boolean, settings: object = {}) => writeFileSync(join(agent, "settings.json"),
    JSON.stringify({ piBetterHarness: { supervisorMode: { enabled, scenarios: ["scope-review", "shared-decisions", "shared-fault", "stall-diagnosis"], ...settings } } }));
  const path = new URL("../../pi-better-subagents/catalog-host-admission.ts", import.meta.url).href;
  const { createCatalogHostAdapter, prepareCatalogHostGrant } = await import(path);
  for (const sessionId of ["a", "b", "c"]) {
    const client = new WorkClient(started.ready, agent, ["runtime-catalog-v1"]); clients.push(client);
    const adapter = createCatalogHostAdapter(); adapters.push(adapter);
    adapter.noteCatalogHostContext({ cwd: root, isProjectTrusted: () => true, sessionManager: { getSessionId: () => sessionId } }, () => ({}));
    await client.ready;
    const authority = await adapter.catalogHostAuthority(agent, root, started.ready);
    await client.request("runtime_register_catalog", { cwd: root, sessionId, authority });
  }
  const rpc = (i: number, action: string, extra: object = {}) => clients[i]!.request("runtime_supervisor_review", { scenario: "scope-review", action, ...extra });
  assert.equal((await rpc(0, "begin")).status, "disabled");
  set(true);
  const admitted = await rpc(0, "begin");
  assert.equal(admitted.status, "admitted");
  assert.equal((await rpc(1, "finish", { token: admitted.token })).status, "stale");
  set(false); assert.equal((await rpc(0, "finish", { token: admitted.token })).status, "disabled");
  // The Harness can load in a different module graph from the Subagents extension.
  set(true);
  writeFileSync(join(agent, "server-registration-v1.json"), JSON.stringify({ version: 1, agentDir: agent, serverDir: server }));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const native = await import(new URL("../../pi-better-subagents/supervisor-client.mjs", import.meta.url).href);
  const { setSupervisorEnabled } = await import(new URL("../../pi-better-harness/extensions/settings/supervisor.ts", import.meta.url).href);
  try {
    process.env.PI_CODING_AGENT_DIR = agent;
    const ctx = { cwd: root, isProjectTrusted: () => true, sessionManager: {
      getSessionId: () => "independent-harness", getLeafId: () => "tip", getBranch: () => [],
    } };
    const standalone = await native.openSupervisorClient({ appendEntry() {} }, ctx, AbortSignal.timeout(5000));
    try {
      const permission = await standalone.review("scope-review", "begin");
      assert.ok(permission.token);
      assert.ok((await standalone.role())?.model);
      // Neither toggle makes an RPC. The daemon sees enabled again with a new revision.
      setSupervisorEnabled(false);
      setSupervisorEnabled(true);
      assert.equal((await standalone.review("scope-review", "finish", permission.token)).status, "stale");
      const fresh = await standalone.review("scope-review", "begin");
      assert.equal(fresh.status, "admitted");
      assert.equal((await standalone.review("scope-review", "finish", fresh.token)).status, "admitted");
    } finally { standalone.close(); }
  } finally {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
  }
  const scope = { reference: "run-1", operation: "stop watcher", host: "localhost", resource: "observer-1", effect: "local process stopped" };
  set(true);
  const leader = await rpc(0, "decision-request", { scope });
  assert.equal(leader.status, "pending");
  assert.equal((await rpc(1, "decision-request", { scope })).status, "pending");
  await assert.rejects(rpc(0, "decision-answer", { scope, token: leader.token, answer: "approved" }), /Unsupported decision action/);
  const payload = { op: "authorization-answer", requestId: leader.token, answer: "approved" };
  await assert.rejects(clients[0]!.request("console_supervisor_reviews", { payload }), /authenticated local Web Console/);
  const { instanceId } = await clients[0]!.ready;
  const grant = prepareSupervisorConsoleGrant(agent, instanceId, payload);
  try {
    await assert.rejects(clients[0]!.request("console_supervisor_reviews", { payload: { ...payload, answer: "denied" }, authority: grant.authority }), /authenticated local Web Console/);
    assert.equal((await clients[0]!.request("console_supervisor_reviews", { payload, authority: grant.authority })).status, "approved");
    await assert.rejects(clients[0]!.request("console_supervisor_reviews", { payload, authority: grant.authority }), /authenticated local Web Console/);
  } finally { grant.close(); }
  assert.equal((await rpc(1, "decision-query", { scope })).status, "approved");
  assert.equal((await rpc(2, "decision-query", { scope: { ...scope, host: "other" } })).status, "missing");

  const select = (revision: string, ...sessionIds: string[]) => set(true, { scope: "selected", sessionIds, revision });
  const consoleReview = async (op: string, fields: object = {}) => {
    const payload = { op, ...fields };
    const grant = prepareSupervisorConsoleGrant(agent, instanceId, payload);
    try { return await clients[0]!.request("console_supervisor_reviews", { payload, authority: grant.authority }); }
    finally { grant.close(); }
  };
  const recipientClients = await Promise.all(["a", "b"].map(async sessionId => {
    const client = await DaemonClient.connect(started.ready);
    t.after(() => client.close());
    const { authority } = prepareCatalogHostGrant(agent, instanceId, {
      cwd: root, isProjectTrusted: () => true, sessionManager: { getSessionId: () => sessionId },
    });
    await client.call({ type: "runtime_bind_catalog_host", authority });
    await client.call({ type: "runtime_supervisor_recipient", action: "attach", authority, writerFence: true, events: true });
    return client;
  }));
  const recipient = async (i: number, action: string, fields: object = {}) =>
    (await recipientClients[i]!.call({ type: "runtime_supervisor_recipient", action, ...fields })).data;
  const observation = (id: string, settingsRevision: string) => ({ id, settingsRevision, at: Date.now(), trigger: "repeated-read",
    branch: "tip", outcome: "outcome", outcomeRevision: "outcome-revision", evidenceRevision: id,
    evidence: "Same source read twice", timing: "No progress", gate: { source: "Rule", result: "review", reason: "Repeated read" } });
  const stall = (i: number, action: string, token?: string) => rpc(i, action, { scenario: "stall-diagnosis", token });
  const diagnose = (eventId: string) => recipient(0, "event-diagnose", { eventId, diagnosis: "Repeated read", originalText: "Check the output", verification: "Compare the two reads" });

  select("first-scope", "a");
  assert.equal((await rpc(1, "read-health")).status, "disabled");
  assert.equal((await rpc(1, "decision-request", { scope, sessionId: "a" })).status, "disabled");
  await assert.rejects(recipient(1, "event-record", { observation: observation("peer", "first-scope"), sessionId: "a" }), /settings changed/);
  await recipient(0, "event-record", { observation: observation("in-progress", "first-scope") });
  const firstStall = await stall(0, "begin");
  assert.equal(firstStall.status, "admitted");
  assert.equal((await stall(1, "begin")).status, "disabled");
  assert.equal((await stall(0, "begin")).status, "busy", "the excluded peer leaves the selected owner's lease intact");

  select("empty-scope");
  assert.equal((await stall(0, "finish", firstStall.token)).status, "disabled");
  assert.equal((await diagnose("in-progress")).reviewId, null);
  assert.equal((await consoleReview("event-detail", { workspace: root, sessionId: "a", eventId: "in-progress" })).id, "in-progress");
  await assert.rejects(consoleReview("event-review", { workspace: root, sessionId: "a", eventId: "in-progress" }), /off for this session/);
  for (const invalid of [{}, { sessionIds: "a" }, { sessionIds: ["a", 42] }]) {
    set(true, { scope: "selected", ...invalid });
    assert.equal((await stall(0, "begin")).status, "disabled");
  }

  select("second-scope", "a");
  const gate = await stall(0, "begin");
  select("third-scope", "a", "unconnected");
  assert.equal((await stall(0, "finish", gate.token)).status, "stale", "a scope edit rotates the fence even for retained owners");
  const preparing = await stall(0, "begin");
  await recipient(0, "event-record", { observation: observation("confirmed", "third-scope") });
  assert.equal((await stall(0, "finish", preparing.token)).status, "admitted");
  const { reviewId } = await diagnose("confirmed");
  assert.ok(reviewId);
  const pending = (await consoleReview("pending-list")).reviews.find((row: { id: string }) => row.id === reviewId);
  assert.equal(pending.sessionId, "a");
  assert.deepEqual((await recipient(0, "list", { reviewId })).reviews, []);

  let beforeVerify: (() => void) | undefined;
  let verificationCount = 0;
  recipientClients[0]!.onEvent(({ event }) => {
    const wake = event as { type: string; nonce?: string } | undefined;
    if (wake?.type !== "runtime_supervisor_event_verify") return;
    verificationCount++;
    beforeVerify?.();
    void recipient(0, "verify-event", { nonce: wake.nonce, fresh: true });
  });
  await consoleReview("confirm", { reviewId, expectedRevision: pending.revision, evidenceRevision: pending.evidenceRevision });
  const [approved] = (await recipient(0, "list", { reviewId })).reviews;
  const claim = { reviewId, deliveryId: approved.delivery.deliveryId };
  assert.equal((await recipient(1, "claim", claim)).status, "unavailable");
  assert.deepEqual((await recipient(1, "list", { reviewId })).reviews, []);
  const accepted = await recipient(0, "claim", claim);
  assert.equal(accepted.status, "claimed");
  assert.equal((await recipient(0, "release-unsent", { ...claim, claimId: accepted.claimId })).status, "released");
  beforeVerify = () => select("fourth-scope", "b");
  assert.equal((await recipient(0, "claim", claim)).status, "unavailable");
  assert.equal(verificationCount, 3, "confirmation and both owner claims each verify the owning session once");
  assert.equal((await recipient(0, "claim", claim)).status, "unavailable");
  assert.equal(verificationCount, 3, "an excluded session does not start another verification");
  assert.equal((await consoleReview("open", { reviewId })).attempts.count, 0);
  assert.equal((await consoleReview("rate", { reviewId, advice: "use_as_written" })).advice, "use_as_written");
  set(true, { scope: "all", sessionIds: ["a"] });
  const allLease = await stall(1, "begin");
  assert.equal((await stall(1, "finish", allLease.token)).status, "admitted");

  select("before-passive", "a", "c");
  const finishing = await stall(0, "begin");
  assert.equal(finishing.status, "admitted");
  const owner = { workspace: root, sessionId: "a" };
  const inFlight = await recipient(0, "event-record", { observation: observation("in-flight", "before-passive") });
  const manual = { ...owner, eventId: inFlight.id };
  assert.equal((await consoleReview("event-review", manual)).requested, true);

  set(false, { scope: "selected", sessionIds: ["a", "c"], revision: "passive" });
  assert.equal((await stall(0, "finish", finishing.token)).status, "disabled");
  assert.equal((await stall(0, "begin")).status, "disabled");
  assert.deepEqual(await recipient(0, "event-requests"), { events: [] });
  const { cursor: beforePassive } = await consoleReview("events", owner);
  const afterDisable = await diagnose(inFlight.id);
  assert.equal(afterDisable.diagnosis, null);
  assert.equal(afterDisable.reviewId, null);
  assert.equal(afterDisable.requested, true);

  const wait = { ...observation("passive-wait", "passive"), trigger: "healthy-wait", evidence: "Waiting for an owned operation",
    gate: { source: "Rule", result: "skip", reason: "Registered wait" } };
  const savedWait = await recipient(0, "event-record", { observation: wait });
  assert.deepEqual(savedWait.gate, wait.gate);
  assert.deepEqual(await recipient(0, "event-record", { observation: wait }), savedWait);
  const passive = await recipient(0, "event-record", { observation: observation("passive-stall", "passive") });
  assert.deepEqual(passive.gate, { source: "Policy", result: "suppressed", reason: "Supervisor mode is disabled." });
  assert.equal(passive.diagnosis, null);
  assert.equal(passive.reviewId, null);
  assert.equal(passive.requested, false);
  await assert.rejects(diagnose(passive.id), /unavailable for diagnosis/);
  await assert.rejects(consoleReview("event-review", { ...owner, eventId: passive.id }), /diagnosis is off for this session/);
  assert.deepEqual(await recipient(0, "event-requests"), { events: [] });
  assert.equal((await consoleReview("pending-list")).pendingCount, 0);

  await assert.rejects(recipient(0, "event-record", { observation: observation("stale-revision", "before-passive") }), /settings changed/);
  await assert.rejects(recipient(1, "event-record", { observation: observation("peer-passive", "passive"), sessionId: "a" }), /settings changed/);
  assert.equal(await recipient(1, "event-lookup", { eventId: passive.id }), null);
  const catchUp = await consoleReview("events", { ...owner, after: beforePassive });
  assert.deepEqual(catchUp.events.map((row: { id: string }) => row.id), [wait.id, passive.id]);
  assert.equal(catchUp.coverage, "Owning Pi connected.");
  assert.equal((await consoleReview("events", { ...owner, sessionId: "c" })).coverage, "Owning Pi disconnected. Showing saved observations.");
  assert.equal((await consoleReview("events", { ...owner, sessionId: "b" })).coverage, "Supervisor observations are off.");
  set(false, { scenarios: [], revision: "collection-off" });
  await assert.rejects(recipient(0, "event-record", { observation: observation("collection-off", "collection-off") }), /settings changed/);
  assert.equal((await consoleReview("events", owner)).coverage, "Supervisor observations are off.");
  assert.equal((await consoleReview("event-detail", { ...owner, eventId: passive.id })).id, passive.id);

  const cpu = async () => { const result = once(child, "message"); child.send("cpu"); return (await result)[0]; };
  const snapshot = () => clients[0]!.request("runtime_get_snapshot", { scope: { cwd: root, limit: 1 } });
  await snapshot();
  for (const enabled of [false, true]) {
    set(enabled);
    const before = await cpu();
    const ms: number[] = [];
    for (let i = 0; i < 40; i++) {
      const start = performance.now(); await snapshot(); ms.push(performance.now() - start);
    }
    const after = await cpu();
    ms.sort((a, b) => a - b);
    t.diagnostic(JSON.stringify({ enabled, snapshots: ms.length, p95Ms: ms[37], daemonCpuMs: (after.user + after.system - before.user - before.system) / 1000 }));
  }
  await stop();
  const reopened = openStore({ path: join(agent, "operation-coordinator.sqlite") });
  try {
    assert.deepEqual(reopened.supervisorEvents().get(owner, savedWait.id), savedWait);
    assert.deepEqual(reopened.supervisorEvents().get(owner, passive.id), passive);
  } finally { reopened.close(); }
});
