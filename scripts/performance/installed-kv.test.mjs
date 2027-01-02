import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workerReady } from "./installed-kv-host.mjs";
import { pinnedEngineIdentity, pinnedInstalledEngineIdentity, prefillProgress } from "./kv-engine.mjs";
import { sha256 } from "./kv-prefix.mjs";

test("the installed profile pins its trained model separately from the 20K fixture", () => {
  const installed = pinnedInstalledEngineIdentity("linux", "x64");
  const short = pinnedEngineIdentity("linux", "x64");
  assert.equal(sha256(readFileSync(new URL("./installed-kv-v1.gguf", import.meta.url))), installed.modelSha256);
  assert.equal(installed.tokenizerSourceSha256, short.modelSha256);
  assert.notEqual(installed.modelSha256, short.modelSha256);
  assert.equal(installed.executableSha256, short.executableSha256);
  assert.equal(short.context, 24_576);
});

test("prefill diagnostics retain only bounded progress from slot zero", () => {
  const line = (slot, count) => `slot update_slots: id  ${slot} | task 7 | prompt processing progress, n_tokens = ${count}, batch.n_tokens = 2048, progress = 0.1`;
  const log = [line(0, 2048), "private prompt and credentials", line(0, 4096), line(1, 6144), line(0, 999999)].join("\n");
  assert.deepEqual(prefillProgress(log, 153000), { tokens: 4096, batchTokens: 2048 });
  assert.equal(prefillProgress("private prompt and credentials", 153000), undefined);
});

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

for (const count of [1, 16]) for (const kind of ["maintenance", "completion"]) {
  test(`peers${count} charges one late ${kind} read exactly once`, t => {
    const root = scratch(t);
    const probe = `
      import fs from 'node:fs';
      import { peerPhases, snapshotCounters } from ${JSON.stringify(new URL("./installed-kv-phases.mjs", import.meta.url).href)};
      import { join } from 'node:path';
      const env = process.env, root = env.PI_KV_COUNTER_DIR, path = join(env.PI_CODING_AGENT_DIR, 'background-meta.json');
      const host = {pid: process.pid}, peers = Array.from({length:${count}}, (_, i) => ({pid: i+1}));
      const counters = () => snapshotCounters(root);
      fs.mkdirSync(env.PI_CODING_AGENT_DIR);
      fs.writeFileSync(path, '{}');
      const afterSetup = counters(), activeStart = counters();
      fs.writeFileSync(env.PI_KV_RELEASE_GATE, '');
      const early = counters();
      if ('${kind}' === 'maintenance') await new Promise(done => {
        const timer = setInterval(() => { clearInterval(timer); fs.readFileSync(path); done(); }, 1);
      }); else fs.readFileSync(path);
      const afterWake = counters();
      const assemble = boundary => peerPhases({ afterSetup, activeStart, afterWake: boundary, afterInspection: counters(), host, peers, idleMs: 1000 });
      console.log(JSON.stringify({ phases: assemble(afterWake), late: assemble(early), total: counters()[process.pid+'-0.json'].reads }));`;
    const { phases, late, total } = JSON.parse(execFileSync(process.execPath, ["--import",
      new URL("./installed-kv-counters.mjs", import.meta.url).href, "--input-type=module", "-e", probe], {
      timeout: 5_000, env: { ...process.env, PI_KV_COUNTER_DIR: root, PI_CODING_AGENT_DIR: join(root, "agent"), PI_KV_RELEASE_GATE: join(root, "release") },
    }));
    assert.equal(total, 1);
    const bucket = kind === "maintenance" ? "concurrentMaintenance" : "completion";
    assert.equal(phases[bucket].reads, 1);
    assert.equal(phases.inspection.reads, 0);
    assert.equal(late[bucket].reads, 0);
    assert.equal(late.inspection.reads, 1);
    assert.equal(["setup", "admission", "periodic", "completion", "concurrentMaintenance", "inspection"]
      .reduce((sum, phase) => sum + phases[phase].reads, 0), total);
  });
}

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
