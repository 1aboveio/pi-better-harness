import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workerReady } from "./installed-kv-host.mjs";

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "kv-boundary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("release separates a completed read, recurring maintenance and a completion read", t => {
  const root = scratch(t);
  const probe = `
    import fs from 'node:fs';
    import { setInterval } from 'node:timers';
    const root = process.env.PI_KV_COUNTER_DIR;
    const path = root + '/background-meta.json';
    const snapshot = () => JSON.parse(fs.readFileSync(root + '/' + process.pid + '-0.json'));
    fs.writeFileSync(path, '{}');
    fs.readFileSync(path);
    const atRelease = snapshot();
    fs.writeFileSync(process.env.PI_KV_RELEASE_GATE, '');
    await new Promise(resolve => {
      const timer = setInterval(async () => {
        clearInterval(timer);
        await Promise.resolve();
        fs.readFileSync(path);
        resolve();
      }, 1);
    });
    const afterInterval = snapshot();
    fs.readFileSync(path);
    console.log(JSON.stringify({ atRelease, afterInterval, final: snapshot() }));`;
  const { atRelease, afterInterval, final } = JSON.parse(execFileSync(process.execPath, ["--import",
    new URL("./installed-kv-counters.mjs", import.meta.url).href, "--input-type=module", "-e", probe], {
    timeout: 5_000, env: { ...process.env, PI_KV_COUNTER_DIR: root, PI_CODING_AGENT_DIR: root, PI_KV_RELEASE_GATE: join(root, "release") },
  }));
  assert.equal(atRelease.reads, 1);
  assert.equal(afterInterval.beforeRelease.reads, 1);
  assert.equal(afterInterval.maintenance.reads, 1);
  assert.equal(afterInterval.completion.reads, 0);
  assert.equal(final.completion.reads, 1);
  assert.equal(final.reads, 3);
});

test("worker readiness waits for empty markers and rejects invalid or mismatched evidence", t => {
  const root = scratch(t);
  const worker = { entered: join(root, "entered"), defaultMarker: join(root, "default") };
  writeFileSync(worker.defaultMarker, "42");
  writeFileSync(worker.entered, "");
  assert.equal(workerReady(worker), undefined);
  writeFileSync(worker.entered, "invalid");
  assert.throws(() => workerReady(worker), SyntaxError);
  writeFileSync(worker.entered, '{"pid":42,"model":"gpt-4.1"}');
  writeFileSync(worker.defaultMarker, "");
  assert.equal(workerReady(worker), undefined);
  writeFileSync(worker.defaultMarker, "43");
  assert.throws(() => workerReady(worker), /PID mismatch/);
  writeFileSync(worker.defaultMarker, "42");
  assert.deepEqual(workerReady(worker), { pid: 42, model: "gpt-4.1" });
});
