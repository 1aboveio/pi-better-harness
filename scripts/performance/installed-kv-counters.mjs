// Installed-process instrumentation for the matched peer trials.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { threadId } from "node:worker_threads";

const root = process.env.PI_KV_COUNTER_DIR;
if (root) {
  const require = createRequire(import.meta.url);
  const fs = require("node:fs");
  const children = require("node:child_process");
  const sqlite = require("node:sqlite");
  const counters = { reads: 0, bulkReads: 0, directoryScans: 0, processStarts: 0, readSources: {} };
  const file = join(root, `${process.pid}-${threadId}.json`);
  const sample = () => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(counters));
    fs.renameSync(`${file}.tmp`, file);
  };
  const state = path => typeof path === "string" && path.startsWith(`${process.env.PI_CODING_AGENT_DIR}/`) &&
    /(?:background|operation-coordinator|runtime-data)/.test(path);
  function attribute(path, kind) {
    counters.reads++;
    const relative = path.slice(process.env.PI_CODING_AGENT_DIR.length + 1);
    const group = relative.startsWith("npm/") ? "installed-package" : "runtime-state";
    const file = basename(path);
    const fileKind = ["meta.json", "result.json", "claim.json", "settings.json", "progress.json", ".initialized", "package.json"].includes(file)
      ? file : kind;
    // Only module basenames are retained. Never emit task paths, SQL, or arguments.
    const frame = new Error().stack.split("\n").slice(3).find(line => /\/node_modules\/pi-better-[^/]+\//.test(line));
    const module = frame?.match(/\/([^/():]+\.[cm]?[jt]s):\d+:\d+/)?.[1] ?? "other";
    const key = `${group}/${fileKind}/${module}`;
    counters.readSources[key] = (counters.readSources[key] ?? 0) + 1;
  }
  for (const [methods, field] of [[['readFile', 'readFileSync'], 'reads'], [['readdir', 'readdirSync', 'opendir', 'opendirSync'], 'directoryScans']]) {
    for (const method of methods) {
      const original = fs[method];
      fs[method] = function (path, ...args) {
        if (state(path)) {
          if (field === "reads") attribute(path, "file-read");
          else counters[field]++;
        }
        return original.call(this, path, ...args);
      };
    }
  }
  sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
    constructor(path, ...args) { super(path, ...args); this.statePath = state(path) ? path : undefined; }
    prepare(sql) {
      const statement = super.prepare(sql);
      if (this.statePath && /^\s*(SELECT|WITH)\b/i.test(sql)) {
        for (const method of ["all", "get", "iterate"]) {
          const query = statement[method].bind(statement);
          statement[method] = (...args) => {
            attribute(this.statePath, `sqlite-${method}`);
            if (method !== "get") counters.bulkReads++;
            return query(...args);
          };
        }
      }
      return statement;
    }
  };
  for (const method of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
    const original = children[method];
    children[method] = function (...args) {
      counters.processStarts++;
      return original.apply(this, args);
    };
  }
  syncBuiltinESMExports();
  sample();
  setInterval(sample, 50).unref();
  process.on("exit", sample);
}
