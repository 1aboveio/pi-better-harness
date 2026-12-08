import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { WorkReadModel } from "../src/runtime/read-model.ts";
import { taskDir } from "../../pi-better-background-tasks/src/registry.ts";
// @ts-expect-error Test-only worker entrypoint.
import { installHistoryMetadataRecorder } from "./support/history-metadata-evidence-worker.mjs";

type HistoryMetadataEvidence = {
  total: number;
  dropped: number;
  reads: Array<{ sequence: number; id: string; bytes: number; sha256: string }>;
};

test("mixed history metadata recorder retains bounded identities without another source read", async t => {
  const root = mkdtempSync(join(tmpdir(), "history-evidence-"));
  const scope = { background: true, backgroundHistory: true, cwd: root, sessionId: "parent", limit: 20 };
  const payloads = new Map<string, string>();
  const rawReads: Array<{ path: string; error?: string }> = [];
  const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (path: Parameters<typeof readFileSync>[0], options?: Parameters<typeof readFileSync>[1]) => {
    const read: (typeof rawReads)[number] | undefined = typeof path === "string" && basename(path) === "meta.json"
      && new Error().stack?.includes("BackgroundHistory.refresh") ? { path } : undefined;
    if (read) rawReads.push(read);
    try { return readFileSync(path, options); }
    catch (error) {
      if (read) read.error = (error as NodeJS.ErrnoException).code;
      throw error;
    }
  });
  const restore = installHistoryMetadataRecorder();
  const model = new WorkReadModel(root, "history-evidence", { baseDir: join(root, "subagents"), intervalMs: 60_000 });
  try {
    for (let i = 0; i < 20; i++) {
      const id = `bg_history_evidence_${i}`;
      const directory = taskDir(id);
      const payload = JSON.stringify({ id, kind: "process", status: "succeeded", startedAt: i + 1, endedAt: i + 2,
        logPath: join(directory, "output.log"), cwd: root, callbackOrigin: { cwd: root, sessionId: "parent" },
        name: "never print source contents" });
      payloads.set(id, payload);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "meta.json"), payload);
    }
    fs.readFileSync(join(taskDir("bg_history_evidence_0"), "meta.json"));
    await model.reconcile();
    await t.waitFor(() => {
      const snapshot = model.snapshot(scope);
      assert.equal(snapshot.status, "ready", snapshot.reason);
      assert.equal(snapshot.totalMatching, 20);
    });

    const metrics = model.metrics;
    assert.ok("assignments" in metrics);
    assert.equal(metrics.indexConnections, 1);
    assert.ok("historyMetadataEvidence" in metrics);
    const evidence = metrics.historyMetadataEvidence as HistoryMetadataEvidence;
    assert.deepEqual(evidence, (model.indexCounters as typeof metrics).historyMetadataEvidence);
    assert.equal(evidence.total, 20);
    assert.equal(evidence.reads.length, 16);
    assert.equal(evidence.dropped, 4);
    assert.equal(rawReads.length, 20, "capture and metrics must not reread source data");
    for (const [index, read] of evidence.reads.entries()) {
      const payload = payloads.get(read.id);
      assert.ok(payload);
      assert.equal(read.sequence, index + 1);
      assert.equal(read.bytes, Buffer.byteLength(payload));
      assert.equal(read.sha256, createHash("sha256").update(payload).digest("hex"));
    }
    assert.doesNotMatch(JSON.stringify(evidence), /never print source contents/);

    const removedPath = join(taskDir("bg_history_evidence_0"), "meta.json");
    rmSync(removedPath);
    await t.waitFor(() => {
      const snapshot = model.snapshot(scope);
      assert.equal(snapshot.status, "ready", snapshot.reason);
      assert.equal(snapshot.totalMatching, 19);
    });
    const after = (model.metrics as typeof metrics).historyMetadataEvidence as HistoryMetadataEvidence;
    assert.equal(after.total, 21, "the counter includes the attempted read of the removed record");
    assert.equal(after.dropped, 5);
    assert.deepEqual(after.reads, evidence.reads);
    assert.deepEqual(rawReads.at(-1), { path: removedPath, error: "ENOENT" });
    assert.equal(rawReads.length, 21);
    assert.equal(model.backgroundCounters.history?.metadataReads, 21);
  } finally {
    try { await model.close(); }
    finally {
      restore();
      t.mock.restoreAll();
      syncBuiltinESMExports();
      for (const id of payloads.keys()) rmSync(taskDir(id), { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }
});
