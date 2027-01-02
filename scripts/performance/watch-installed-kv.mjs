import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { availableParallelism, freemem, totalmem } from "node:os";
import { mkdirSync, openSync, closeSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { installedKvWatchdogMs } from "./installed-kv-manifest.mjs";

const [directory, ...args] = process.argv.slice(2);
const deadline = args[0] === "--deadline-ms" ? Number(args.splice(0, 2)[1]) : installedKvWatchdogMs;
assert.ok(directory && args.length && Number.isSafeInteger(deadline) && deadline >= 1_000 && deadline <= installedKvWatchdogMs,
  "Usage: node watch-installed-kv.mjs NEW_WATCH_DIR [--deadline-ms MS] COMMAND [ARGS...]");
assert.ok(["linux", "darwin"].includes(process.platform), "Installed KV process sampling requires POSIX ps");
const out = resolve(directory);
mkdirSync(out, { mode: 0o700 });
const fd = openSync(join(out, "command.log"), "w", 0o600);
const started = performance.now();
const child = spawn(args[0], args.slice(1), { detached: true, stdio: ["ignore", fd, fd] });
closeSync(fd);
const report = { version: 1, deadlineMs: deadline, peakSampledRssBytes: 0, maxSampledCpuCores: 0,
  minAvailableMemoryBytes: freemem(), totalMemoryBytes: totalmem(), availableCpus: availableParallelism(), samples: 0, cleanupFailures: [] };
const tracked = new Map();
const exec = promisify(execFile);
let lastSample, inFlight, lastObservationAt = started;
async function processes() {
  const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,pgid=,rss=,time=,stat=,lstart="],
    { encoding: "utf8", timeout: 2_000, killSignal: "SIGKILL", env: { PATH: process.env.PATH, LC_ALL: "C" } });
  const rows = stdout.trim().split("\n").flatMap(line => {
    const row = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d:.\-]+)\s+(\S+)\s+(.+)$/);
    if (!row) return [];
    const [, pid, parent, group, rss, cpu, state, birth] = row;
    if (state.startsWith("Z")) return [];
    const cpuSeconds = cpu.replace("-", ":").split(":").reverse().reduce((sum, value, i) => sum + Number(value) * [1, 60, 3600, 86400][i], 0);
    return [{ pid: Number(pid), parent: Number(parent), group: Number(group), rss: Number(rss) * 1024, cpuSeconds, birth }];
  });
  assert.ok(rows.some(row => row.pid === process.pid), "process table missing the watcher");
  return rows;
}
async function liveTree() {
  const rows = await processes();
  const selected = new Set();
  let count;
  do {
    count = selected.size;
    for (const row of rows) if (row.group === child.pid || selected.has(row.parent) || tracked.get(row.pid)?.birth === row.birth) selected.add(row.pid);
  } while (selected.size !== count);
  return rows.filter(row => selected.has(row.pid));
}
async function sample() {
  const live = await liveTree();
  for (const row of live) tracked.set(row.pid, row);
  const at = performance.now();
  report.maxSampleGapMs = Math.max(report.maxSampleGapMs ?? 0, at - lastObservationAt);
  lastObservationAt = at;
  if (!live.length) return;
  const cpuSeconds = [...tracked.values()].reduce((sum, row) => sum + row.cpuSeconds, 0);
  report.peakSampledRssBytes = Math.max(report.peakSampledRssBytes, live.reduce((sum, row) => sum + row.rss, 0));
  report.minAvailableMemoryBytes = Math.min(report.minAvailableMemoryBytes, freemem());
  if (!lastSample || at - lastSample.at >= 900) {
    if (lastSample) report.maxSampledCpuCores = Math.max(report.maxSampledCpuCores, (cpuSeconds - lastSample.cpuSeconds) * 1000 / (at - lastSample.at));
    lastSample = { at, cpuSeconds };
  }
  report.samples++;
}
function kill(pid, signal) {
  try { process.kill(pid, signal); }
  catch (error) { if (error.code !== "ESRCH") report.cleanupFailures.push(error.message); }
}
function scheduleSample() {
  inFlight ??= sample().catch(error => {
    report.samplingError ??= { error: error.message, elapsedMs: performance.now() - started };
  }).finally(() => { inFlight = undefined; });
}
scheduleSample();
const timer = setInterval(scheduleSample, 500);
let forced;
function stop(reason) {
  if (forced) return;
  forced = reason;
  kill(-child.pid, "SIGTERM");
  setTimeout(() => kill(-child.pid, "SIGKILL"), 2_000).unref();
}
const watchdog = setTimeout(() => stop("process watchdog deadline"), deadline);
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
try {
  report.exit = await new Promise(resolve => {
    child.once("error", error => resolve({ error: error.message }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  if (forced) report.firstFailure = forced;
  else if (report.exit.code !== 0) report.firstFailure = "workload command failed, see command.log and the case report";
} finally {
  clearInterval(timer);
  clearTimeout(watchdog);
  await inFlight;
  try {
    const remaining = await liveTree();
    if (remaining.length) {
      report.cleanupFailures.push(`workload left ${remaining.length} sampled descendant(s) at exit`);
      for (const { pid } of remaining) kill(pid, "SIGTERM");
      await delay(500);
      for (const { pid } of await liveTree()) kill(pid, "SIGKILL");
      await delay(500);
    }
    report.remainingPids = (await liveTree()).map(row => row.pid);
    if (report.remainingPids.length) report.cleanupFailures.push("descendants remained after cleanup");
  } catch (error) { report.cleanupFailures.push(error.message); }
  report.wallMs = performance.now() - started;
  report.observedProcessStarts = tracked.size;
  report.sampledCpuSeconds = lastSample?.cpuSeconds;
  report.sampledMemoryHeadroomBytes = report.totalMemoryBytes - report.peakSampledRssBytes;
  report.samplingComplete = report.samples > 0 && !report.samplingError && report.maxSampleGapMs <= 2_500;
  report.status = !report.firstFailure && report.samplingComplete && report.cleanupFailures.length === 0 ? "passed" : "failed";
  writeFileSync(join(out, "watchdog.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
}
if (report.status !== "passed") process.exitCode = 1;
