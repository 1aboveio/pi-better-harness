import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

test("two Pi processes share one Background launch and verifiable terminal result", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 35000,
}, async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-shared-background-")));
  const agent = join(directory, "agent"), workspace = join(directory, "workspace");
  for (const path of [agent, workspace]) mkdirSync(path, { mode: 0o700 });
  const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");
  const extension = fileURLToPath(new URL("./support/shared-embedded-fixture.ts", import.meta.url));
  const participants = ["first", "second"];
  const processes: { child: ChildProcess; exited: Promise<unknown> }[] = [];
  const pathFor = (name: string, stage: string) => join(directory, `${name}.${stage}.json`);
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const signal = (stage: string) => writeFileSync(join(directory, stage), "", { flag: "wx" });
  const until = async (label: string, check: () => boolean) => {
    const deadline = Date.now() + 12000;
    while (!check()) {
      for (const name of participants) if (existsSync(pathFor(name, "failure"))) throw new Error(read(pathFor(name, "failure")));
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label} in ${directory}`);
      await delay(20);
    }
  };
  let passed = false;
  try {
    for (const name of participants) {
      const log = openSync(join(directory, `${name}.log`), "w", 0o600);
      try {
        const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "--no-extensions", "-e", extension], {
          cwd: workspace, stdio: ["pipe", log, log], env: { PATH: process.env.PATH, HOME: directory,
            TMPDIR: directory, TMP: directory, TEMP: directory, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1",
            SHARED_BACKGROUND_FIXTURE: directory, SHARED_BACKGROUND_PARTICIPANT: name },
        });
        processes.push({ child, exited: new Promise((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); }) });
      } finally { closeSync(log); }
    }
    await until("both Pi hosts", () => participants.every(name => existsSync(pathFor(name, "ready"))));
    const hosts = participants.map(name => read(pathFor(name, "ready")));
    hosts.forEach((host, index) => assert.equal(host.pid, processes[index]!.child.pid));
    assert.ok(hosts.every(host => host.pid === host.hostPid && host.root === hosts[0].root));
    assert.notEqual(hosts[0].instance, hosts[1].instance);
    signal("race");
    await until("both admissions and the command", () => participants.every(name => existsSync(pathFor(name, "admission"))) && existsSync(join(directory, "executions")));
    const admissions = participants.map(name => read(pathFor(name, "admission")));
    const expected = admissions.find(({ result }) => result.details?.operationId)?.result;
    assert.ok(expected, JSON.stringify(admissions));
    const { id, operationId } = expected.details;
    const database = new DatabaseSync(join(hosts[0].root, "operation-coordinator.sqlite"), { readOnly: true });
    try {
      const [request] = database.prepare("SELECT value FROM coordinator_state WHERE key GLOB 'background-request-v1:*'").all().map(row => JSON.parse(String(row.value)));
      assert.equal(database.prepare("SELECT count(*) AS count FROM operations").get()?.count, 1);
      assert.equal(database.prepare("SELECT count(*) AS count FROM coordinator_state WHERE key GLOB 'background-request-v1:*'").get()?.count, 1);
      assert.deepEqual(request.result, expected);
      const { token } = request.operations[0];
      assert.deepEqual(request.operations, [{ taskId: id, operationId, token }]);
      assert.ok(hosts.some(host => host.pid === request.writerFence.pid && host.instance === request.writerFence.instance));
      const task = join(hosts[0].root, "supervisor", "tasks", id);
      const claim = read(join(task, "claim.json"));
      assert.equal(claim.token, token);
      assert.ok(claim.pidStartTime);
      process.kill(claim.pid, 0);
      assert.equal(readFileSync(join(directory, "executions"), "utf8").trim().split("\n").length, 1);
      signal("finish");
      signal("inspect");
      await until("both terminal views", () => participants.every(name => existsSync(pathFor(name, "result"))));
      const results = participants.map(name => read(pathFor(name, "result")));
      for (const result of results) {
        assert.deepEqual(result.expected, expected);
        assert.equal(result.terminal?.status, "succeeded", JSON.stringify(result));
        assert.equal(result.mutations.active, 1);
      }
      const terminalQuery = database.prepare("SELECT terminal_revision, terminal_outcome FROM operations WHERE operation_id=?");
      await until("durable terminal revision", () => terminalQuery.get(operationId)?.terminal_revision === 1);
      const operation = terminalQuery.get(operationId);
      assert.equal(operation?.terminal_revision, 1);
      assert.equal(operation?.terminal_outcome, "succeeded");
      assert.equal(readFileSync(join(directory, "executions"), "utf8").trim().split("\n").length, 1);
      t.diagnostic(JSON.stringify({ hosts, admissionsMs: admissions.map(item => item.ms), operationId, taskId: id, worker: claim.pid,
        command: Number(readFileSync(join(directory, "executions"), "utf8")), readMetrics: results.map(({ queryCount, sqlite, indexConnections, mutations }) => ({ queryCount, sqlite, indexConnections, mutations })) }));
    } finally { database.close(); }
    signal("exit");
    await until("both local runtimes to close", () => participants.every(name => existsSync(pathFor(name, "closed"))));
    for (const name of participants) assert.equal(existsSync(pathFor(name, "cleanup")), false);
    passed = true;
  } finally {
    if (!existsSync(join(directory, "finish"))) signal("finish");
    if (!existsSync(join(directory, "exit"))) signal("exit");
    for (const { child } of processes) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdin?.destroy();
    }
    await Promise.allSettled(processes.map(process => process.exited));
    if (passed) rmSync(directory, { recursive: true, force: true });
    else t.diagnostic(`Retained owned fixture evidence in ${directory}`);
  }
});
