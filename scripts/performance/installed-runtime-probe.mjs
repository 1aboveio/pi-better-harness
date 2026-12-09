// Preload for installed Pi and any Node children that inherit NODE_OPTIONS.
import { DatabaseSync } from "node:sqlite";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { isMainThread, threadId } from "node:worker_threads";
import { recipientReviewRead } from "./installed-runtime-observations.mjs";

const counters = { opened: 0, closed: 0, statements: {}, exec: 0, busy: 0 };
const scopedReads = process.env.PI_BASELINE_INVESTIGATION_MATRIX === "1" ? {} : undefined;
const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function recordScopedRead(sql, args) {
  if (sql.includes("json_each(?) s")) {
    const scopes = JSON.parse(args.at(-1));
    for (const { sessionId } of scopes) incrementScope(sessionId, "queueProbes");
    return;
  }
  for (const [index, value] of args.entries()) {
    if (typeof value === "string" && value.startsWith("/") && sessionId.test(args[index + 1] ?? "")) {
      incrementScope(args[index + 1], "ownerReads");
      return;
    }
  }
  incrementScope("unattributed", "reads");
}

function incrementScope(scope, kind) {
  const counts = scopedReads[scope] ??= {};
  counts[kind] = (counts[kind] ?? 0) + 1;
}
const detail = process.env.PI_BASELINE_DETAIL === "1" ? { fullReviewList: {}, targetedReviewRead: {}, recipientRevisionRead: {},
  sharedDirectoryEvents: {}, walCallbacks: 0, recipientHintCallbacks: 0, executionOwnerProbes: 0 } : undefined;
function measure(operation) {
  try { return operation(); }
  catch (error) {
    if (error.errcode === 5 || error.errcode === 6) counters.busy++;
    throw error;
  }
}
const require = createRequire(import.meta.url);
const lateResultDirectory = isMainThread && process.env.PI_BASELINE_LATE_RESULT_DIRECTORY;
let lateResultReleased = false;
if (lateResultDirectory) {
  const fs = require("node:fs");
  const read = fs.readFileSync;
  const deadlineMs = 22000;
  const gate = new Int32Array(new SharedArrayBuffer(4));
  fs.readFileSync = function (file, ...args) {
    const value = read.call(this, file, ...args);
    if (!lateResultReleased && typeof file === "string" && file.endsWith("/output.log") &&
        new Error().stack?.includes("readSupervisionResult")) {
      // Stop the claimant outside both SQLite transactions, after the worker has returned.
      fs.writeFileSync(join(lateResultDirectory, "late-result-entered.json"), JSON.stringify({ pid: process.pid, file }), { flag: "wx" });
      const deadline = Date.now() + deadlineMs;
      const release = join(lateResultDirectory, "release-late-result");
      while (!fs.existsSync(release)) {
        if (Date.now() >= deadline) throw new Error("Fixture timed out waiting to release the completed result");
        Atomics.wait(gate, 0, 0, 25);
      }
      lateResultReleased = true;
    }
    return value;
  };
  syncBuiltinESMExports();
}
if (isMainThread && process.env.PI_BASELINE_FIRST_TOOL_TRACE === "1") {
  const output = join(process.env.PI_BASELINE_SAMPLES, `${process.pid}-first-tool.jsonl`);
  const record = (stage, fields) => appendFileSync(output, JSON.stringify({ stage, at: performance.timeOrigin + performance.now(), ...fields }) + "\n");
  const profiler = process.env.PI_BASELINE_FIRST_TOOL_PROFILE === "1" ? new (require("node:inspector").Session)() : undefined;
  let profiling = false, profiled = false;
  if (profiler) { profiler.connect(); profiler.post("Profiler.enable"); }
  const wait = Atomics.wait;
  Atomics.wait = function (...args) {
    const start = performance.now();
    const result = wait(...args);
    if (new Error().stack?.includes("shared-harness-settings")) record("settings-lock-wait", { ms: performance.now() - start });
    return result;
  };
  const workers = require("node:worker_threads");
  const Worker = workers.Worker;
  workers.Worker = class extends Worker {
    constructor(url, ...args) {
      super(url, ...args);
      if (!String(url).endsWith("/query-worker.mjs")) return;
      const thread = this.threadId;
      let count = 0;
      record("worker-created", { thread });
      this.once("online", () => record("worker-online", { thread }));
      this.on("message", message => {
        if (["read-started", "reply"].includes(message.type) && message.id <= 16) {
          record(message.type, { thread, queryId: message.id, ...(message.type === "read-started" && { workerAt: message.at }) });
          if (profiling && message.type === "reply") {
            profiling = false;
            profiler.post("Profiler.stop", (error, result) => {
              if (!error) appendFileSync(join(process.env.PI_BASELINE_SAMPLES, `${process.pid}-first-tool.cpuprofile`), JSON.stringify(result.profile));
              profiler.disconnect();
            });
          }
        }
      });
      const send = this.postMessage;
      this.postMessage = function (message, ...args) {
        if (message.type === "query" && count++ < 16) record("query-posted", { thread, queryId: message.id, command: message.command.type });
        return send.call(this, message, ...args);
      };
    }
  };
  const stream = require("node:stream");
  const write = stream.Duplex.prototype.write;
  stream.Duplex.prototype.write = function (chunk, ...args) {
    if (typeof chunk === "string" && chunk.startsWith('{"id":') && chunk.includes('"type":"runtime_')) {
      const type = chunk.match(/"type":"(runtime_[a-z_]+)"/)?.[1];
      if (["runtime_background_tool", "runtime_get_snapshot", "runtime_subscribe"].includes(type)) {
        record("local-request", { command: type });
        if (profiler && !profiled && type === "runtime_background_tool") {
          profiling = profiled = true;
          profiler.post("Profiler.start", error => { if (error) profiling = false; });
        }
      }
    }
    return write.call(this, chunk, ...args);
  };
}
const sqlite = require("node:sqlite");
sqlite.DatabaseSync = class extends DatabaseSync {
  constructor(...args) {
    super(...args);
    counters.opened++;
  }
  close() {
    super.close();
    counters.closed++;
  }
  exec(sql) {
    counters.exec++;
    return measure(() => super.exec(sql));
  }
  prepare(sql) {
    const statement = measure(() => super.prepare(sql));
    const verb = sql.trimStart().match(/^\w+/)?.[0].toUpperCase() ?? "OTHER";
    const reviewRead = detail && verb === "SELECT" && recipientReviewRead(statement, sql);
    for (const method of ["get", "all", "run", "iterate"]) {
      const original = statement[method].bind(statement);
      statement[method] = (...args) => {
        const key = `${verb}.${method}`;
        counters.statements[key] = (counters.statements[key] ?? 0) + 1;
        if (scopedReads && method !== "run" && (verb === "SELECT" || verb === "WITH") && /\bsupervisor_/.test(sql)) {
          recordScopedRead(sql, args);
        }
        // Recipient review reads bind workspace and session ID in that order.
        if (reviewRead && method !== "run" && typeof args[1] === "string") {
          const counts = detail[reviewRead];
          counts[args[1]] = (counts[args[1]] ?? 0) + 1;
        }
        if (detail && method === "get" && sql.includes("WHERE key = 'supervisor-recipient:'") && typeof args[1] === "string") {
          const counts = detail.recipientRevisionRead;
          counts[args[1]] = (counts[args[1]] ?? 0) + 1;
        }
        const result = measure(() => original(...args));
        if (lateResultReleased && method === "get" && sql.startsWith("SELECT * FROM supervisor_work WHERE id=? AND status='running'") &&
            new Error().stack?.includes("settleInvalid")) {
          appendFileSync(join(lateResultDirectory, "late-result-ownership.jsonl"),
            JSON.stringify({ pid: process.pid, id: args[0], owner: args[1], fence: args[2], owned: result !== undefined }) + "\n");
        }
        return result;
      };
    }
    return statement;
  }
};
if (detail) {
  const fs = require("node:fs"), originalWatch = fs.watch, originalRead = fs.readFileSync;
  fs.watch = function (path, ...args) {
    const listener = args.at(-1);
    if (typeof listener === "function" && String(path).includes(process.env.PI_CODING_AGENT_DIR)) {
      args[args.length - 1] = function (event, filename) {
        if (String(path).endsWith(".wake")) {
          detail.recipientHintCallbacks++;
          if (process.env.PI_BASELINE_SUPERVISOR_DROP_HINT === "1") return;
        }
        if (String(filename).endsWith(".sqlite-wal")) detail.walCallbacks++;
        if (String(path).endsWith("/embedded-shared-background-v1")) {
          const key = `${event}:${filename}`;
          detail.sharedDirectoryEvents[key] = (detail.sharedDirectoryEvents[key] ?? 0) + 1;
        }
        return listener.call(this, event, filename);
      };
    }
    return originalWatch.call(this, path, ...args);
  };
  if (process.platform === "linux") fs.readFileSync = function (path, ...args) {
    if (/^\/proc\/\d+\/stat$/.test(String(path)) && new Error().stack?.includes("executionOwnerStatus")) detail.executionOwnerProbes++;
    return originalRead.call(this, path, ...args);
  };
  const children = require("node:child_process"), originalExec = children.execFileSync;
  if (process.platform === "darwin") children.execFileSync = function (command, args, ...options) {
    if (command === "/bin/ps" && args?.[1] === "lstart=" && new Error().stack?.includes("executionOwnerStatus")) detail.executionOwnerProbes++;
    return originalExec.call(this, command, args, ...options);
  };
}
syncBuiltinESMExports();

const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();
const path = join(process.env.PI_BASELINE_SAMPLES, `${process.pid}-${threadId}.jsonl`);
const sample = (final = false) => {
  appendFileSync(path, JSON.stringify({ at: Date.now(), pid: process.pid, ppid: process.ppid, threadId,
    ...(final && { final }),
    ...(isMainThread && { argv: process.argv.slice(0, 2), node: process.version, cpu: process.cpuUsage(), rss: process.memoryUsage.rss() }),
    sqlite: counters, ...(detail && { detail }), ...(scopedReads && { scopedReads }), lagP99Ms: lag.count ? lag.percentile(99) / 1e6 : null }) + "\n");
  lag.reset();
};
sample();
setInterval(sample, 250).unref();
process.on("exit", () => sample(true));
