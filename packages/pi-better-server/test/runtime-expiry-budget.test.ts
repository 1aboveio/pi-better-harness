import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openStore } from "../../operation-coordinator/index.ts";
import { supervisorPaths, supervisorTaskIdForToken } from "../../pi-better-background-tasks/src/supervisor/index.ts";
import { writeLaunchRecord } from "../../pi-better-background-tasks/src/supervisor/store.ts";
import { SUPERVISOR_RECORD_VERSION } from "../../pi-better-background-tasks/src/supervisor/types.ts";
import { openSharedBackground, sharedResultSupervisionPage } from "../src/runtime/shared-background.ts";
import { backgroundObservationSource } from "../src/runtime/shared-background-observation.ts";
import { sharedObservationRuntime, SHARED_OBSERVATION_CAPABILITY } from "../src/runtime/shared-observation.ts";
import { createWorkBudget } from "../src/runtime/work-budget.ts";
import { startTaskExpiry } from "../src/runtime/task-expiry.ts";

function fixture(t: TestContext) {
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "pi-expiry-faults-")));
  const previous = process.env.PI_SUBAGENT_DURABLE_DIR;
  delete process.env.PI_SUBAGENT_DURABLE_DIR;
  const messages: string[] = [];
  const log = (text: string) => { messages.push(text); };
  const shared = openSharedBackground(agent, "scan", undefined, log);
  shared.activate();
  const store = openStore({ path: shared.database, sharedBackground: true });
  const db = new DatabaseSync(shared.database);
  const ports: ReturnType<typeof sharedObservationRuntime>[] = [];
  t.after(() => {
    for (const port of ports) port.close();
    db.close(); store.close();
    if (previous !== undefined) process.env.PI_SUBAGENT_DURABLE_DIR = previous;
    rmSync(agent, { recursive: true, force: true });
  });
  const owner = { kind: "parent-session", workspace: agent, sessionId: "owner" } as const;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const createdAt = Date.now() - 86_400_000;
  function register(operationId: string, kind = "local-supervisor") {
    const token = `token-${operationId}`, taskId = supervisorTaskIdForToken(token);
    store.registerOperation({ operationId, taskId, launchToken: token, owner, observer: { kind, version: "1" } });
    db.prepare("UPDATE operations SET created_at=? WHERE operation_id=?").run(createdAt, operationId);
    return { token, taskId, paths: supervisorPaths(shared.supervisorDirectory, taskId) };
  }
  function attach(instanceId: string) {
    const host = openSharedBackground(agent, instanceId);
    const port = sharedObservationRuntime(host, store, createWorkBudget(), "build", log);
    ports.push(port);
    port.register(backgroundObservationSource(host, store, store.backgroundRequests(), () => ({
      status: "verified", writers: [{ instanceId, buildId: "build", role: "serving", coordination: store.coordinationStatus(),
        observationCapabilities: [SHARED_OBSERVATION_CAPABILITY], sources: { background: "fenced" }, schedules: ["background"] }],
    }), () => {}, log));
    return port;
  }
  return { agent, db, store, shared, register, attach, messages, createdAt };
}

const skip = !["linux", "darwin"].includes(process.platform);
for (const mode of ["legacy", "fenced", "daemon"]) test(`${mode} expiry advances past a page of corrupt coordinator records`, { skip }, async t => {
  const { register, shared, store, db, attach, messages } = fixture(t);
  // Use both invalid payloads and invalid lookup keys, including the last
  // row from which the next page is resumed. Never reinterpret a binary ID.
  const binaryId = db.prepare(`INSERT INTO operations(operation_id,task_id,launch_token,owner_kind,
    owner_workspace,owner_session_id,observer_kind,observer_version,phase,health,created_at,updated_at)
    VALUES(?,?,?,'parent-session','workspace','owner','local-supervisor','1','running','active',?,?)`);
  for (let i = 0; i < 8; i++) {
    if (i === 0 || i === 7) binaryId.run(Buffer.from(`binary-${i}`), `task-${i}`, `launch-${i}`, Date.now() - 86_400_000, 0);
    else register(`corrupt-${i}`);
  }
  db.exec("UPDATE operations SET supervision_json='{' WHERE operation_id LIKE 'corrupt-%'");
  register("healthy");
  const port = mode === "fenced" ? attach("holder") : undefined;
  const tick = () => port ? port.run() : sharedResultSupervisionPage(shared, store, store.backgroundRequests(), 0);
  if (mode === "daemon") {
    const budget = createWorkBudget();
    const sweep = startTaskExpiry({ store, budget, release() {} }, text => messages.push(text));
    t.after(sweep);
    // Reuse the same sweep so page progress survives the first failed page.
    t.mock.timers.tick(1000);
  } else {
    await tick(); await tick(); await tick();
  }
  assert.equal(store.getOperation("healthy")?.terminalOutcome, "failed");
  assert.equal(messages.length, 8);
  assert.equal(db.prepare("SELECT count(*) AS n FROM operations WHERE phase='running' AND supervision_json='{' ").get()?.n, 6);
  assert.equal(db.prepare("SELECT count(*) AS n FROM operations WHERE phase='running' AND typeof(operation_id)='blob'").get()?.n, 2);
});

for (const mode of ["legacy", "fenced"]) test(`${mode} expiry advances past eight unreadable launches and backs off`, { skip }, async t => {
  const { register, shared, store, attach, messages } = fixture(t);
  for (let i = 0; i < 8; i++) register(`a-${i}`, "other");
  for (let i = 0; i < 8; i++) {
    const { paths } = register(`bad-${i}`);
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.launch, "{");
  }
  register("last");
  const port = mode === "fenced" ? attach("first") : undefined;
  const tick = () => port ? port.run() : sharedResultSupervisionPage(shared, store, store.backgroundRequests(), 0);
  await tick();
  assert.equal(messages.length, 8);
  await tick();
  assert.equal(store.getOperation("last")?.terminalOutcome, "failed");
  assert.equal(store.getOperation("a-0")?.phase, "running");
  assert.equal(store.getOperation("bad-0")?.phase, "running");
  await tick();
  assert.equal(messages.length, 8, "unchanged errors stay deferred");
  t.mock.timers.tick(2_000);
  await tick(); await tick();
  assert.equal(messages.length, 16, "retry is bounded and resumes");
});

test("failed terminal writes roll back only their own changes inside a fenced expiry batch", { skip }, async t => {
  const { db, register, store, attach } = fixture(t);
  register("healthy");
  for (let i = 0; i < 6; i++) register(`blocked-${i}`);
  register("last");
  // FAIL leaves the row update in the transaction unless we roll it back.
  db.exec(`CREATE TRIGGER reject_terminal AFTER UPDATE OF phase ON operations
    WHEN OLD.operation_id LIKE 'blocked-%' BEGIN SELECT RAISE(FAIL,'test write failure'); END`);
  const host = attach("holder");
  await host.run();
  for (const id of ["healthy", "last"]) assert.equal(store.getOperation(id)?.terminalRevision, 1);
  for (let i = 0; i < 6; i++) assert.equal(store.getOperation(`blocked-${i}`)?.phase, "running");
  t.mock.timers.tick(1_000);
  await host.run();
  assert.equal(store.getOperation("blocked-0")?.phase, "running");
  db.exec("DROP TRIGGER reject_terminal");
  t.mock.timers.tick(1_000);
  await host.run();
  for (let i = 0; i < 6; i++) assert.equal(store.getOperation(`blocked-${i}`)?.terminalRevision, 1);
});

test("a failed stop does not suppress the next one and a replacement host finishes both", { skip }, async t => {
  const { register, shared, store, attach, agent, createdAt } = fixture(t);
  const [first, second] = ["first", "second"].map(operationId => {
    const { taskId, token, paths } = register(operationId);
    assert.ok(writeLaunchRecord(shared.supervisorDirectory, { version: SUPERVISOR_RECORD_VERSION,
      taskId, operationId, token, createdAt, kind: "process", command: { argv: [process.execPath], cwd: agent },
      environment: "inherited", maxLogBytes: 1024, requestHash: token }));
    return paths;
  });
  mkdirSync(first!.stop);
  const original = attach("original");
  await original.run();
  assert.equal(store.getOperation("first")?.phase, "running");
  assert.equal(JSON.parse(readFileSync(second!.stop, "utf8")).token, "token-second");
  original.close();
  rmSync(first!.stop, { recursive: true });
  const successor = attach("successor");
  await successor.run();
  assert.ok(existsSync(first!.stop));
  assert.equal(JSON.parse(readFileSync(first!.stop, "utf8")).token, "token-first");
  await successor.run();
  for (const id of ["first", "second"]) {
    assert.equal(store.getOperation(id)?.terminalRevision, 1);
    assert.equal(store.getOperation(id)?.terminalOutcome, "failed");
  }
});