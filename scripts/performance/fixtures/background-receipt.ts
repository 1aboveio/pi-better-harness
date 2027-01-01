import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { launchFixtureRequest } from "../../../packages/pi-better-server/test/support/launch-phase-probe.mjs";

test("the same Background completion is reoffered after accepted delivery loses its receipt", { timeout: 18000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "receipt-")));
  // Keep the Unix socket below its platform path limit.
  const transport = realpathSync(mkdtempSync("/tmp/p1427-"));
  const agent = join(root, "agent"), cwd = join(root, "workspace");
  mkdirSync(agent); mkdirSync(cwd);
  const sessionId = randomUUID(), sessionFile = join(root, "session.jsonl"), effect = join(cwd, "executions"), release = join(cwd, "release");
  writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd }) + "\n");
  const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SERVER_DIR: transport, TMPDIR: root, TMP: root, TEMP: root,
    LAUNCH_WORKSPACE: cwd, BACKGROUND_ONLY: "1", BACKGROUND_SESSION_FILE: sessionFile };
  const server = new URL("../../../packages/pi-better-server/test/support/work-daemon.ts", import.meta.url);
  const frontend = new URL("../../../packages/pi-better-server/scripts/measure-full-runtime/frontend.ts", import.meta.url);
  const sourceLoader = new URL("../../../packages/pi-better-server/test/support/source-ts-loader.mjs", import.meta.url);
  const probe = new URL("./background-receipt-probe.mjs", import.meta.url);
  const children: Array<{ child: ReturnType<typeof fork>; exit: Promise<any[]> }> = [];
  t.after(async () => {
    writeFileSync(release, "release\n");
    await Promise.all(children.map(async ({ child, exit }) => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await exit;
    }));
    rmSync(transport, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  async function start(target: URL, evidence?: string, loseReceipt = false) {
    const execArgv = ["--experimental-transform-types", ...(evidence ? ["--import", sourceLoader.href, "--import", probe.href] : [])];
    const child = fork(target, [], { execArgv,
      env: { ...env, ...(evidence && { LIFECYCLE_RECEIPT_EVIDENCE: evidence, LIFECYCLE_LOSE_RECEIPT: loseReceipt ? "1" : "0" }) },
      stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exit = once(child, "exit");
    children.push({ child, exit });
    const [ready] = await Promise.race([once(child, "message"), exit.then(([code, signal]) => { throw new Error(`Fixture exited before ready (${code}, ${signal})`); })]);
    assert.ok(ready.ready);
    return { child, exit, ready };
  }
  const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line)) : [];
  async function until<T>(label: string, poll: () => T | undefined, ms = 5000): Promise<T> {
    const deadline = performance.now() + ms;
    for (;;) {
      const value = poll();
      if (value !== undefined) return value;
      assert.ok(performance.now() < deadline, label);
      await delay(25, undefined, { signal: t.signal });
    }
  }

  const daemon = await start(server);
  writeFileSync(join(agent, "server-registration-v1.json"), JSON.stringify({ version: 1, agentDir: agent, serverDir: transport }));
  const firstPath = join(root, "first.jsonl"), replayPath = join(root, "replay.jsonl");
  const first = await start(frontend, firstPath, true);
  assert.equal(first.ready.sessionId, sessionId);
  const launch = await launchFixtureRequest(first.child, { tool: "bg_task_spawn", key: "receipt-workload", params: {
    shell: false, callback: true, argv: [process.execPath, "-e", `const fs = require('node:fs');
      fs.appendFileSync(process.argv[1], 'started\\n');
      const timer = setInterval(() => { if (fs.existsSync(process.argv[2])) clearInterval(timer); }, 25);`, effect, release],
  } });
  assert.equal(launch.error, undefined, launch.stack);
  const { operationId, id } = launch.result.details;
  assert.ok(operationId && id);
  const eventId = `background-terminal:${operationId}`;
  const completion = () => lines(sessionFile).filter(row => row.type === "custom_message" && row.details?.completionEventIds?.includes(eventId));
  const db = new DatabaseSync(join(agent, "operation-coordinator.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const terminal = () => db.prepare("SELECT terminal_revision, terminal_event_id, terminal_outcome FROM operations WHERE operation_id=?").get(operationId);
  const pending = () => Boolean(db.prepare("SELECT 1 FROM background_parent_callbacks WHERE operation_id=?").get(operationId));

  writeFileSync(release, "release\n");
  const interrupted = await until("Recipient did not interrupt its delivered receipt", () => lines(firstPath).find(row => row.phase === "receipt-interrupted"));
  assert.deepEqual(await first.exit, [null, "SIGKILL"]);
  assert.deepEqual(lines(firstPath).find(row => row.phase === "offered" && row.receiptId === eventId),
    { ...interrupted, phase: "offered", receiptId: eventId });
  const accepted = completion();
  assert.equal(accepted.length, 1, "Pi acceptance must be durable before interrupting the receipt");
  assert.equal(pending(), true, "the daemon must still owe this completion");
  const settled = terminal();
  assert.equal(settled?.terminal_outcome, "succeeded");
  assert.equal(settled?.terminal_revision, 1);

  const replacement = await start(frontend, replayPath);
  assert.equal(replacement.ready.sessionId, sessionId);
  const replay = await until("Replacement did not receive the same event ID", () => lines(replayPath).find(row => row.phase === "offered" && row.receiptId === eventId));
  await until("Replacement did not persist the outstanding receipt", () => pending() ? undefined : true);
  assert.equal(replay.sessionId, sessionId);
  assert.deepEqual(completion().map(row => row.id), [accepted[0].id]);
  assert.deepEqual(terminal(), settled);
  assert.equal(readFileSync(effect, "utf8"), "started\n");
  t.diagnostic(JSON.stringify({ eventId, sessionId, entryId: accepted[0].id,
    firstToken: interrupted.token, replayToken: replay.token, persistedEntries: 1, terminalRevision: 1, executions: 1 }));
  replacement.child.send({ stop: true });
  assert.deepEqual(await replacement.exit, [0, null]);
  daemon.child.send("stop");
  assert.deepEqual(await daemon.exit, [0, null]);
});
