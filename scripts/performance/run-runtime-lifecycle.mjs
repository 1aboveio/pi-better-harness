import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { checkRuntimeInventory } from "./runtime-inventory.mjs";
import { readManifest, reportVersion, runtimeShard, validateRuntimeReport } from "./runtime-report.mjs";
import { runtimeWorkloadNodeArgs } from "./runtime-test-cases.mjs";

const [output, ...args] = process.argv.slice(2);
const [option, name, faultFlag, fault = "none"] = args;
if (!output || (args.length && (!name || !["--case", "--shard"].includes(option) || (args.length !== 2 &&
    (args.length !== 4 || option !== "--case" || name !== "background-1" || faultFlag !== "--fault" ||
      !["drop", "duplicate", "leak", "stall"].includes(fault)))))) {
  throw new Error("Usage: run-runtime-lifecycle.mjs <new-evidence-dir> [--shard <name> | --case <id> [--fault drop|duplicate|leak|stall]]");
}
const root = fileURLToPath(new URL("../..", import.meta.url));
const work = fileURLToPath(new URL("./runtime-workload.mjs", import.meta.url));
const watchdog = fileURLToPath(new URL("./runtime-watchdog.py", import.meta.url));
const isolate = fileURLToPath(new URL("../isolate-registry.mjs", import.meta.url));
const manifest = readManifest(new URL("./runtime-pr-cases.json", import.meta.url));
const selected = manifest.cases.filter(entry => !option || (option === "--case" ? entry.id : runtimeShard(entry)) === name);
if (!selected.length) throw new Error(`Unknown runtime selection: ${name}`);
const evidence = resolve(output);
mkdirSync(evidence, { recursive: true });
const candidate = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const report = { version: reportVersion, manifestVersion: manifest.version, suite: manifest.suite, candidate,
  platform: process.platform, arch: process.arch, node: process.version, cases: [] };
const begun = performance.now();
const save = () => writeFileSync(join(evidence, "report.json"), JSON.stringify({ ...report, elapsedMs: performance.now() - begun }, null, 2) + "\n");
try {
  report.inventory = checkRuntimeInventory(root, manifest);
  for (const entry of selected) {
    const { id, seed, limits } = entry;
    const dir = join(evidence, id);
    mkdirSync(dir); // A replay must not use evidence from a previous run.
    const scratch = mkdtempSync(join(tmpdir(), "pi-pr-"));
    let observation;
    try {
      const child = spawn("python3", [watchdog, dir, root, JSON.stringify(limits), process.execPath,
        ...runtimeWorkloadNodeArgs(id), "--import", isolate, work, id, fault, String(seed ?? "")], {
        cwd: root, stdio: "inherit",
        env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch, PI_OFFLINE: "1",
          PI_TEST_PRIVATE_RUNTIME_NODE: process.execPath, PI_KV_REPORT_DIR: dir, PI_KV_CANDIDATE: candidate },
      });
      const signals = ["SIGTERM", "SIGINT"];
      const kill = () => child.kill("SIGTERM");
      for (const signal of signals) process.once(signal, kill);
      try {
        const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
        if (code !== 0) throw new Error(`Watchdog exited ${code}; no measurement for ${id}`);
      } finally {
        for (const signal of signals) process.off(signal, kill);
      }
      observation = JSON.parse(readFileSync(join(dir, "measurement.json"), "utf8"));
    } catch (error) {
      observation = { failure: { step: "measurement", error: String(error) } };
    } finally {
      try { rmSync(scratch, { recursive: true, force: true }); }
      catch (error) { (observation.cleanupErrors ??= []).push(String(error)); }
    }
    const passed = !observation.failure && !observation.cleanupErrors?.length;
    report.cases.push({ ...observation, id, seed, limits, status: passed ? "passed" : "failed" });
    console.log(`${passed ? "PASS" : "FAIL"} ${id} ${observation.failure?.error.split("\n")[0] ?? Math.round(observation.resources?.wallMs) + " ms"}`);
    save();
  }
  validateRuntimeReport(report, { ...manifest, cases: selected }, candidate);
} catch (error) {
  report.failure = String(error);
  save();
  throw error;
}
