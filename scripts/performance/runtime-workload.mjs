import { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapHeartbeat } from "../../packages/pi-better-server/test/support/bootstrap-heartbeat.mjs";
import { runtimeBackgroundScales, runtimeKvProviders, runtimePolicyPlan, runtimeTestCases, runtimeTestPattern } from "./runtime-test-cases.mjs";
import { validateKvReport } from "./runtime-kv-report.mjs";

const [id, fault = "none", seed = ""] = process.argv.slice(2);
const send = (type, data) => process.stdout.write(`@runtime ${JSON.stringify({ type, data })}\n`);
let phase = "bootstrap";
const trace = (next, data) => { if (next !== "diagnostic") phase = next; send("trace", { phase: next, ...data }); };
const heartbeat = Object.assign(new EventEmitter(), { postMessage() {
  send("heartbeat");
  this.emit("message", { type: "heartbeat-consumed" });
} });
const stop = bootstrapHeartbeat(heartbeat);
// Count async spawn attempts that finish between the external /proc samples.
const originalSpawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (...args) {
  send("start");
  return originalSpawn.apply(this, args);
};

async function runNamedTests(files, names) {
  const outstanding = new Set(names);
  const passed = [];
  const failures = [];
  files = [files].flat();
  trace("load-tests", { files });
  const pattern = new RegExp(runtimeTestPattern(names));
  const stream = run({ files: files.map(file => fileURLToPath(new URL(file, import.meta.url))), isolation: "none", testNamePatterns: [pattern] });
  for await (const event of stream) {
    const { type, data } = event;
    if (type === "test:start") trace("test-started", { name: data.name });
    if (type === "test:diagnostic") trace("diagnostic", { message: data.message });
    if (type === "test:fail") {
      trace("test-failed", { name: data.name });
      failures.push(data.details?.error?.cause?.stack ?? data.details?.error?.message ?? data.name);
    }
    if (type !== "test:pass") continue;
    if (!outstanding.delete(data.name) || data.skip || data.todo) failures.push(`Unexpected, skipped or duplicate test: ${data.name}`);
    else {
      passed.push(data.name);
      trace("test-passed", { name: data.name, durationMs: data.details.duration_ms });
    }
  }
  if (failures.length || outstanding.size) throw new Error([...failures, ...[...outstanding].map(name => `Missing passing test: ${name}`)].join("\n"));
  return { passed };
}

async function runPolicy() {
  const project = fileURLToPath(new URL("../../packages/pi-better-background-tasks", import.meta.url));
  const report = join(tmpdir(), "policy-vitest.json");
  const cli = fileURLToPath(new URL("../../node_modules/vitest/vitest.mjs", import.meta.url));
  const { passes, ...plan } = runtimePolicyPlan;
  trace("policy-replay-restrict-restore", plan);
  const child = spawn(process.execPath, [cli, "run", "src/managed-client.policy-watch.test.ts", "--reporter=json", `--outputFile=${report}`],
    { cwd: project, stdio: "inherit" });
  const status = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  const result = JSON.parse(readFileSync(report, "utf8"));
  if (status !== 0 || result.numPassedTests !== passes || result.numTotalTests !== passes) {
    throw new Error(`Policy fixture did not pass all five cases: ${JSON.stringify(result.testResults).slice(0, 5000)}`);
  }
  return { passed: result.numPassedTests, grants: plan.grants };
}

try {
  trace("start", { id, fault });
  let measurements;
  if (fault === "stall") {
    // Exercise adoption of a worker in a separate process group as well as the hang.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    await new Promise((resolve, reject) => { child.once("error", reject); child.once("spawn", resolve); });
    trace("stall", { workerPid: child.pid });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
    throw new Error("Stall outlasted watchdog");
  }
  if (Object.hasOwn(runtimeBackgroundScales, id)) {
    const { backgroundPublication } = await import("./fixtures/background-publication.ts");
    const { unrelated, history } = runtimeBackgroundScales[id];
    measurements = await backgroundPublication(join(tmpdir(), "publication"), unrelated, history, trace, fault, seed ? Number(seed) : undefined);
  } else if (id === "policy-grants") measurements = await runPolicy();
  else if (Object.hasOwn(runtimeTestCases, id)) {
    // Pi's Jiti loader otherwise transforms the cold Harness extension graph
    // synchronously. Keep the same resource paths and let Jiti load their
    // TypeScript natively before falling back to the transformer.
    if (id === "kv-structure" || id === "runtime-cancel" || Object.hasOwn(runtimeKvProviders, id)) {
      process.env.JITI_TRY_NATIVE = "true";
      await import("../../packages/pi-better-server/test/support/source-ts-loader.mjs");
    }
    measurements = await runNamedTests(...runtimeTestCases[id]);
  }
  else throw new Error(`Unknown runtime workload: ${id}`);
  if (Object.hasOwn(runtimeKvProviders, id)) {
    const provider = runtimeKvProviders[id];
    trace("validate-kv", { provider });
    const kv = JSON.parse(readFileSync(join(process.env.PI_KV_REPORT_DIR, provider, "report.json"), "utf8"));
    validateKvReport(kv, provider, process.env.PI_KV_CANDIDATE, process.platform, process.arch);
    measurements.kv = kv;
  }
  send("result", { measurements });
} catch (error) {
  send("result", { failure: { step: phase, error: String(error.stack ?? error) } });
  process.exitCode = 1;
} finally {
  stop();
}
