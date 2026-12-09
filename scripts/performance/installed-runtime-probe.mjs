// Preload for installed Pi and any Node children that inherit NODE_OPTIONS.
import { DatabaseSync } from "node:sqlite";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { isMainThread, threadId } from "node:worker_threads";

const counters = { opened: 0, closed: 0, statements: {}, exec: 0, busy: 0 };
function measure(operation) {
  try { return operation(); }
  catch (error) {
    if (error.errcode === 5 || error.errcode === 6) counters.busy++;
    throw error;
  }
}
const sqlite = createRequire(import.meta.url)("node:sqlite");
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
    for (const method of ["get", "all", "run", "iterate"]) {
      const original = statement[method].bind(statement);
      statement[method] = (...args) => {
        const key = `${verb}.${method}`;
        counters.statements[key] = (counters.statements[key] ?? 0) + 1;
        return measure(() => original(...args));
      };
    }
    return statement;
  }
};
syncBuiltinESMExports();

const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();
const path = join(process.env.PI_BASELINE_SAMPLES, `${process.pid}-${threadId}.jsonl`);
const sample = () => {
  appendFileSync(path, JSON.stringify({ at: Date.now(), pid: process.pid, ppid: process.ppid, threadId,
    ...(isMainThread && { argv: process.argv.slice(0, 2), node: process.version, cpu: process.cpuUsage(), rss: process.memoryUsage.rss() }),
    sqlite: counters, lagP99Ms: lag.count ? lag.percentile(99) / 1e6 : null }) + "\n");
  lag.reset();
};
sample();
setInterval(sample, 250).unref();
process.on("exit", sample);
