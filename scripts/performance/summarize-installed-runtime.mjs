import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dirs = process.argv.slice(2);
assert.ok(dirs.length, "Usage: node summarize-installed-runtime.mjs RUN_DIRECTORY ...");
const total = values => values.reduce((sum, value) => sum + value, 0);
function cpuTimeMs(value) {
  const [days, clock] = value.includes("-") ? value.split("-") : ["0", value];
  const seconds = clock.split(":").map(Number).reduce((sum, part) => sum * 60 + part, 0);
  return Math.round((Number(days) * 86400 + seconds) * 1000);
}

function summarizeWindow({ start, end }, samples) {
  if (!start.processes || !end?.processes) return null;
  const durationMs = end.at - start.at;
  const beginning = new Map(start.processes.map(row => [row.pid, row]));
  const surviving = end.processes.filter(row => beginning.has(row.pid));
  const cpuMs = total(surviving.map(row => cpuTimeMs(row.cpuTime) - cpuTimeMs(beginning.get(row.pid).cpuTime)));
  const threads = samples.map(log => log.filter(row => row.at >= start.at && row.at <= end.at)).filter(log => log.length >= 2);
  const lag = threads.flatMap(log => log.flatMap(row => row.lagP99Ms === null ? [] : [row.lagP99Ms]));
  const sqlite = { opened: 0, closed: 0, exec: 0, busy: 0, statements: {} };
  for (const log of threads) {
    const first = log[0].sqlite, last = log.at(-1).sqlite;
    for (const key of ["opened", "closed", "exec", "busy"]) sqlite[key] += last[key] - first[key];
    for (const [key, count] of Object.entries(last.statements)) {
      sqlite.statements[key] = (sqlite.statements[key] ?? 0) + count - (first.statements[key] ?? 0);
    }
  }
  return { durationMs, startProcesses: start.processes.length, endProcesses: end.processes.length, cpuPairedProcesses: surviving.length,
    cpuMs, cpuMsPerSecond: cpuMs * 1000 / durationMs, rssMiB: total(end.processes.map(row => row.rssKiB)) / 1024,
    sampledThreads: threads.length, worstIntervalP99LagMs: lag.length ? Math.max(...lag) : null, sqlite };
}

function summarizeMatrixWindow(window, samples) {
  const result = summarizeWindow(window, samples);
  const { start, end } = window;
  const scopeReads = {};
  const lifetimeProcesses = [];
  const boundaryPids = new Set([...start.processes, ...end.processes].map(row => row.pid));
  for (const log of samples) {
    const first = log[0], last = log.at(-1);
    if (first.at >= start.at && last.at <= end.at && last.final && last.cpu && !boundaryPids.has(last.pid)) {
      lifetimeProcesses.push({ pid: last.pid, entrypoint: last.argv?.[1], cpuMs: (last.cpu.user + last.cpu.system) / 1000 });
    }
    const prior = log.findLast(row => row.at < start.at);
    const through = log.findLast(row => row.at <= end.at);
    if (!through || through.at < start.at) continue;
    for (const [scope, counts] of Object.entries(through.scopedReads ?? {})) {
      const observed = scopeReads[scope] ??= {};
      for (const [key, count] of Object.entries(counts)) {
        observed[key] = (observed[key] ?? 0) + count - (prior?.scopedReads?.[scope]?.[key] ?? 0);
      }
    }
  }
  const lifetimeCpuMs = total(lifetimeProcesses.map(row => row.cpuMs));
  return { ...result, lifetimeProcesses, lifetimeCpuMs, accountedCpuMs: result.cpuMs + lifetimeCpuMs,
    accountedCpuMsPerSecond: (result.cpuMs + lifetimeCpuMs) * 1000 / result.durationMs, scopeReads };
}

const captures = new Map();
const runs = dirs.map(directory => {
  const report = JSON.parse(readFileSync(join(directory, "report.json"), "utf8"));
  assert.ok(report.verified, `Expected a verified mode and workload in ${directory}`);
  const idle = report.windows.idle;
  if (idle?.end) {
    // Report identity survives directory aliases and copies of the same capture.
    const capture = JSON.stringify([idle.start.at, idle.end.at, report.foregrounds.map(host => host.pid).sort((a, b) => a - b)]);
    assert.ok(!captures.has(capture), `Duplicate runtime capture: ${directory} repeats ${captures.get(capture)}`);
    captures.set(capture, directory);
  }
  const samples = readdirSync(join(directory, "samples")).filter(path => /^\d+-\d+\.jsonl$/.test(path)).map(path =>
    readFileSync(join(directory, "samples", path), "utf8").trim().split("\n").map(line => JSON.parse(line)));
  const matrix = report.investigation?.matrix;
  return { directory, source: report.source, machine: report.machine, packages: report.packages, pi: report.pi,
    mode: report.mode, scenario: report.scenario ?? "idle", count: report.count, requestedWindowMs: report.windowMs,
    warmDaemonAttach: Boolean(report.provision?.daemonManifest), shutdownBatch: report.shutdownBatch ?? report.count,
    startupMsMax: Math.max(...report.foregrounds.map(host => host.startupMs)),
    firstToolMsMax: Math.max(...report.foregrounds.map(host => host.firstToolMs)),
    gracefulExits: report.foregrounds.filter(host => host.exit?.code === 0).length,
    ...(matrix && { workload: "supervisor-four-windows-v1", modelRuns: matrix.modelRuns }),
    windows: Object.fromEntries(Object.entries(report.windows).map(([name, window]) =>
      [name, matrix ? summarizeMatrixWindow(window, samples) : summarizeWindow(window, samples)])) };
});

// Compare repetitions of the same workload, fixture and sampling interval.
const groups = Map.groupBy(runs, run => JSON.stringify([run.source, run.machine, run.packages, run.pi,
  run.mode, run.scenario, run.workload, run.count, run.requestedWindowMs, run.warmDaemonAttach, run.shutdownBatch]));
const budgets = [...groups.values()].filter(group => group.length >= 3 && group.every(run => {
  const idle = run.windows.idle;
  return idle && idle.cpuPairedProcesses === idle.startProcesses && idle.cpuPairedProcesses === idle.endProcesses
    && idle.worstIntervalP99LagMs !== null && run.gracefulExits === run.count;
})).map(group => {
  const [first] = group;
  const observedCeiling = select => Math.ceil(Math.max(...group.map(select)));
  return { mode: first.mode, scenario: first.scenario, count: first.count, requestedWindowMs: first.requestedWindowMs,
    warmDaemonAttach: first.warmDaemonAttach, repetitions: group.length,
    maxIdleCpuMsPerSecond: observedCeiling(run => run.windows.idle.cpuMsPerSecond),
    maxIdleRssMiB: observedCeiling(run => run.windows.idle.rssMiB),
    maxIdleIntervalP99LagMs: observedCeiling(run => run.windows.idle.worstIntervalP99LagMs),
    maxStartupMs: observedCeiling(run => run.startupMsMax), maxFirstToolMs: observedCeiling(run => run.firstToolMsMax),
    minGracefulExits: first.count };
});
console.log(JSON.stringify({ runs, budgets }, null, 2));
