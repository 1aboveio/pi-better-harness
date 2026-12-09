// Preload for installed Pi and any Node children that inherit NODE_OPTIONS.
import { DatabaseSync } from "node:sqlite";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { isMainThread, threadId } from "node:worker_threads";

const counters = { opened: 0, closed: 0, statements: {}, exec: 0, busy: 0 };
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
    const recipient = detail && sql.includes("FROM supervisor_reviews r LEFT JOIN supervisor_review_deliveries") &&
      sql.includes("json_extract(r.owner_json, '$.sessionId') = ?") && sql.includes("d.status = 'pending'");
    for (const method of ["get", "all", "run", "iterate"]) {
      const original = statement[method].bind(statement);
      statement[method] = (...args) => {
        const key = `${verb}.${method}`;
        counters.statements[key] = (counters.statements[key] ?? 0) + 1;
        if (recipient && method === "all" && typeof args[1] === "string") {
          const scope = sql.includes("r.seq > ?") ? detail.fullReviewList : detail.targetedReviewRead;
          scope[args[1]] = (scope[args[1]] ?? 0) + 1;
        }
        if (detail && method === "get" && sql.includes("WHERE key = 'supervisor-recipient:'") && typeof args[1] === "string") {
          const counts = detail.recipientRevisionRead;
          counts[args[1]] = (counts[args[1]] ?? 0) + 1;
        }
        return measure(() => original(...args));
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
    sqlite: counters, ...(detail && { detail }), lagP99Ms: lag.count ? lag.percentile(99) / 1e6 : null }) + "\n");
  lag.reset();
};
sample();
setInterval(sample, 250).unref();
process.on("exit", () => sample(true));
