// Loaded before Pi or its workers import the runtime. Observe the real OS and
// SQLite boundaries without replacing admission, scheduling or recipient code.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { isMainThread, threadId } from "node:worker_threads";
import childProcess from "node:child_process";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";

const directory = process.env.PI_TEST_OBSERVATION_TRACE;
if (directory) {
  const path = name => join(directory, name);
  const record = (event, fields = {}) => appendFileSync(path("trace.jsonl"), JSON.stringify({ at: performance.timeOrigin + performance.now(), pid: process.pid, threadId, event, ...fields }) + "\n");
  const caller = () => new Error().stack.split("\n").slice(3, 9).map(line => line.trim().replace(/.*\/node_modules\/pi-better-server\//, "server/"));
  if (isMainThread && process.env.PI_TEST_OBSERVATION_BUDGET === "1") {
    const workers = createRequire(import.meta.url)("node:worker_threads");
    workers.Worker = class extends workers.Worker {
      constructor(url, options) {
        const query = String(url).endsWith("/query-worker.mjs");
        super(url, query ? { ...options, execArgv: [...(options?.execArgv ?? []), `--import=${import.meta.url}`] } : options);
        if (query) {
          let previous;
          this.on("message", message => {
            const metrics = message.metrics?.background ?? (message.type === "inbox-diagnostics" ? message.background : undefined);
            if (!metrics) return;
            const work = { scans: metrics.activeQueries, exact: metrics.exactOperationQueries, stats: metrics.inputStats, hints: metrics.exactHints };
            const key = JSON.stringify(work);
            if (key === previous) return;
            previous = key;
            record("read-worker-work", { worker: this.threadId, source: message.type, ...work });
          });
        }
      }
    };
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      const result = exec.call(this, sql);
      if (sql === "COMMIT") {
        const stack = new Error().stack;
        if (stack.includes("shared-observation") && stack.includes("commit (")) record("observation-commit");
      }
      return result;
    };
  }
  if (!isMainThread && process.env.PI_TEST_OBSERVATION_BUDGET === "1") {
    const watch = fs.watch;
    fs.watch = function (path, options, notify) {
      if (typeof notify !== "function" || !String(path).endsWith("/supervisor")) return watch.apply(this, arguments);
      return watch.call(this, path, options, (event, file) => {
        if (String(file).endsWith(".json")) record("supervisor-hint", { kind: event, file: String(file) });
        notify(event, file);
      });
    };
    const stat = fs.statSync;
    fs.statSync = function (...args) {
      const input = String(args[0]);
      if (/\/supervisor\/(?:observed|tasks)\/.*\.json$/.test(input)) {
        const stack = caller();
        if (stack.some(line => /background\.ts|query-model\.generated\.mjs/.test(line))) record("task-stat", { input: input.split("/supervisor/").at(-1), caller: stack });
      }
      return stat.apply(this, args);
    };
  }
  const control = name => {
    try { return readFileSync(path(name), "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  };
  const logError = console.error;
  console.error = function (...args) {
    // The native frontend emits handoff only after its callback batcher's
    // awaited sendMessage has returned (or it finds prior transcript proof).
    // Persist this witness synchronously before SIGKILL can lose stderr.
    if (args[0] === "[background-handoff-frontend]" && typeof args[1] === "string") {
      const fields = JSON.parse(args[1]);
      if (fields.stage === "queue" || fields.stage === "handoff") record("frontend-delivery", fields);
    }
    return logError.apply(this, args);
  };
  const kill = process.kill;
  process.kill = function (pid, signal) {
    if (signal === 0 && new Error().stack.includes("shared-observation")) record("shared-process-probe", { owner: pid });
    try { return kill.call(this, pid, signal); }
    catch (error) {
      if (signal === 0 && error.code === "ESRCH" && String(pid) === control("pause-owner") &&
          new Error().stack.includes("shared-observation") && !existsSync(path("paused"))) {
        // The observation is outside the lease transaction. Let the actual
        // wall-clock lease expire while this process has an observed result.
        writeFileSync(path("paused"), String(pid), { flag: "wx" });
        const deadline = performance.now() + 20_000;
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(path("resume")) && performance.now() < deadline) Atomics.wait(sleeper, 0, 0, 20);
        if (!existsSync(path("resume"))) throw new Error("Observation gate was not released");
        record("resumed-probe", { owner: pid });
      }
      throw error;
    }
  };
  for (const method of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
    const original = childProcess[method];
    childProcess[method] = function (...args) {
      record("process-launch", { method, command: String(args[0]), commandArgs: Array.isArray(args[1]) ? args[1] : undefined,
        shared: new Error().stack.includes("shared-observation"), caller: caller() });
      return original.apply(this, args);
    };
  }
  syncBuiltinESMExports();

  const { get, all, run } = StatementSync.prototype;
  StatementSync.prototype.get = function (...args) {
    const row = get.apply(this, args);
    if (!isMainThread && this.sourceSQL.startsWith("SELECT * FROM operations WHERE operation_id=?"))
      record("exact-operation", { id: args[0], revision: row?.terminal_revision, phase: row?.phase, caller: caller() });
    if (this.sourceSQL.includes("AS scheduling") && args.includes("embedded-shared-observation-v1")) {
      record("lease-read", { holder: row?.host_id, epoch: row?.epoch, commit: new Error().stack.includes("commit (") });
    }
    if (typeof args[0] === "string" && args[0].startsWith("shared-background-operation-v1:")) record("owner-read");
    return row;
  };
  StatementSync.prototype.all = function (...args) {
    if (!isMainThread && this.sourceSQL.includes("(terminal_at,operation_id)>(?,?)") && this.sourceSQL.includes("ORDER BY terminal_at,operation_id"))
      record("read-repair-turn");
    if (this.sourceSQL.includes("WITH page AS MATERIALIZED") && this.sourceSQL.includes("operations_phase")) record("grant-page");
    if (this.sourceSQL.includes("SELECT s.slot,s.owner,s.key,i.digest,i.writer,s.id")) record("subagent-page");
    return all.apply(this, args);
  };
  StatementSync.prototype.run = function (...args) {
    if (this.sourceSQL.includes("SET value=json_set(value,'$.state','delivered')") &&
        typeof args[0] === "string" && args[0] === control("crash-receipt")) {
      record("before-receipt", { id: args[0] });
      kill(process.pid, "SIGKILL");
    }
    if (this.sourceSQL.includes("UPDATE operations") && this.sourceSQL.includes("terminal_revision")) record("terminal-write", { operation: args });
    return run.apply(this, args);
  };
}
