import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const watcher = fileURLToPath(new URL("./watch-installed-kv.mjs", import.meta.url));
const posix = process.platform === "linux" || process.platform === "darwin";

test("a successful workload cannot pass with unavailable process samples", { skip: !posix }, t => {
  const dir = mkdtempSync(join(tmpdir(), "kv-sampling-control-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "ps"), "#!/bin/sh\nexit 37\n", { mode: 0o700 });
  const output = join(dir, "report");
  const child = spawnSync(process.execPath, [watcher, output, process.execPath, "-e", "0"], {
    timeout: 10_000, env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
  });
  assert.equal(child.status, 1);
  const report = JSON.parse(readFileSync(join(output, "watchdog.json"), "utf8"));
  assert.deepEqual(report.exit, { code: 0, signal: null });
  assert.equal(report.samplingComplete, false);
  assert.match(report.samplingError.error, /Command failed: ps/);
  assert.equal(report.status, "failed");
});

test("the external watchdog kills an event loop that cannot handle a deadline", { skip: !posix }, t => {
  const dir = mkdtempSync(join(tmpdir(), "kv-watchdog-control-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "report");
  const child = spawnSync(process.execPath, [watcher, output, "--deadline-ms", "1250", process.execPath, "-e", "for (;;) {}"], { timeout: 10_000 });
  assert.equal(child.status, 1);
  const report = JSON.parse(readFileSync(join(output, "watchdog.json"), "utf8"));
  assert.equal(report.firstFailure, "process watchdog deadline");
  assert.deepEqual(report.remainingPids, []);
  assert.deepEqual(report.cleanupFailures, []);
});
