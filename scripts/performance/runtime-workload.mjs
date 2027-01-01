import { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapHeartbeat } from "../../packages/pi-better-server/test/support/bootstrap-heartbeat.mjs";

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

const serverTests = "../../packages/pi-better-server/test/";
const cases = {
  "background-legacy": [serverTests + "background-notification-reads.test.ts", [1, 16].flatMap(count => [false, true].map(legacy =>
    `publishing with ${count} unrelated sessions (legacy tasks: ${legacy})`))],
  "receipt-recovery": [serverTests + "runtime-embedded-background-observation.test.ts", [
    "Embedded takeover imports late exact Background evidence once and preserves owner delivery",
  ]],
  "expiry-backoff": [serverTests + "runtime-expiry-budget.test.ts", [
    "fenced expiry advances past eight unreadable launches and backs off",
    "a failed stop does not suppress the next one and a replacement host finishes both",
  ]],
  "subagent-park-resume": ["./fixtures/subagent-lifecycle.ts", ["managed worker continuation recovery: parent"]],
  "subagent-cancel": ["./fixtures/subagent-cancel.ts", ["managed worker continuation recovery: cancel"]],
  "receipt-replay": ["./fixtures/background-receipt.ts", ["the same Background completion is reoffered after accepted delivery loses its receipt"]],
  "runtime-cancel": [serverTests + "runtime-cancellation.test.ts", [
    "registered stop tool cancels through authorized socket and another connection recovers the exact receipt",
    "real Pi SDK loads the Background extension and executes the socket cancellation tool",
  ]],
};

async function runNamedTests(file, names) {
  const outstanding = new Set(names);
  const passed = [];
  const failures = [];
  const pattern = new RegExp(`^(?:${names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`);
  const stream = run({ files: [fileURLToPath(new URL(file, import.meta.url))], isolation: "none", testNamePatterns: [pattern] });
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
  trace("policy-replay-restrict-restore", { grants: [1, 16], expectedRevocationOnTighten: true, expectedReplayPublications: 1 });
  const child = spawn(process.execPath, [cli, "run", "src/managed-client.policy-watch.test.ts", "--reporter=json", `--outputFile=${report}`],
    { cwd: project, stdio: "inherit" });
  const status = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  const { readFileSync } = await import("node:fs");
  const result = JSON.parse(readFileSync(report, "utf8"));
  if (status !== 0 || result.numPassedTests !== 5 || result.numTotalTests !== 5) {
    throw new Error(`Policy fixture did not pass all five cases: ${JSON.stringify(result.testResults).slice(0, 5000)}`);
  }
  return { passed: result.numPassedTests, grants: [1, 16] };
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
  if (id === "background-1" || id === "background-16") {
    const { backgroundPublication } = await import("./fixtures/background-publication.ts");
    measurements = await backgroundPublication(join(tmpdir(), "publication"), id === "background-1" ? 1 : 16,
      id === "background-1" ? 0 : 1000, trace, fault, seed ? Number(seed) : undefined);
  } else if (id === "policy-grants") measurements = await runPolicy();
  else if (cases[id]) measurements = await runNamedTests(...cases[id]);
  else throw new Error(`Unknown runtime workload: ${id}`);
  send("result", { measurements });
} catch (error) {
  send("result", { failure: { step: phase, error: String(error.stack ?? error) } });
  process.exitCode = 1;
} finally {
  stop();
}
