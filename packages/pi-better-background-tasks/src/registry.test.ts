import { rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { baseDir, ensureTaskDir, taskDir, getRegistryIoMetrics, listPendingCallbackMetasForOrigin, listActiveMetasForOrigin, inspectMeta, listMetas, listMetasForOrigin, listTaskRecords, logPathFor, metaPathFor, readMeta, resetRegistryIoMetrics, writeMeta, observationRevisionForOrigin, observeOriginActivity } from "./registry.js";
import type { BackgroundTaskMeta } from "./types.js";

describe("registry meta sweep cache", () => {
  it("isolates durable test metadata by Vitest worker pool", () => {
    expect(process.env.VITEST_POOL_ID).toMatch(/^\d+$/);
    expect(baseDir()).toContain(`pi-better-background-tasks-vitest-${process.env.VITEST_POOL_ID}`);
  });

  it("does not re-read terminal metadata on repeated broad sweeps", () => {
    const meta = fixtureMeta("succeeded", "terminal cached");
    ensureTaskDir(meta.id);
    writeFileSync(metaPathFor(meta.id), JSON.stringify(meta, null, 2));

    expect(listMetas().find((candidate) => candidate.id === meta.id)?.name).toBe("terminal cached");

    writeFileSync(metaPathFor(meta.id), JSON.stringify({ ...meta, name: "externally changed" }, null, 2));

    expect(listMetas().find((candidate) => candidate.id === meta.id)?.name).toBe("terminal cached");
    expect(readMeta(meta.id)?.name).toBe("externally changed");
  });

  it("continues re-reading running metadata during broad sweeps", () => {
    const meta = fixtureMeta("running", "running first");
    ensureTaskDir(meta.id);
    writeFileSync(metaPathFor(meta.id), JSON.stringify(meta, null, 2));

    expect(listMetas().find((candidate) => candidate.id === meta.id)?.name).toBe("running first");

    writeFileSync(metaPathFor(meta.id), JSON.stringify({ ...meta, name: "running changed" }, null, 2));

    expect(listMetas().find((candidate) => candidate.id === meta.id)?.name).toBe("running changed");
  });

  it("updates cached terminal metadata through normal writes", () => {
    const meta = fixtureMeta("failed", "terminal written");
    writeMeta(meta);
    writeMeta({ ...meta, dismissedAt: 123 });

    expect(listMetas().find((candidate) => candidate.id === meta.id)?.dismissedAt).toBe(123);
  });
});

// Fixtures share the per-pool registry with other test files; a leaked record
// (especially a corrupt one) changes their list payloads, so remove every one.
const createdIds: string[] = [];
afterEach(() => {
  for (const id of createdIds.splice(0)) rmSync(taskDir(id), { recursive: true, force: true });
});

function fixtureMeta(status: BackgroundTaskMeta["status"], name: string): BackgroundTaskMeta {
  const id = `bg_registry_test_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  createdIds.push(id);
  const now = Date.now();
  return {
    id,
    name,
    kind: "command_watch",
    status,
    startedAt: now,
    endedAt: status === "running" ? undefined : now,
    logPath: logPathFor(id),
    callback: false,
    cwd: process.cwd(),
    spawnPid: process.pid,
  };
}

describe("session-owned registry index", () => {
  it.each([1, 16, 32, 256])("refreshes a recent marker without scanning %i entries", (count) => {
    const origin = { cwd: "/tmp/project", sessionId: `recent-${count}-${Date.now()}` };
    const tasks = Array.from({ length: count }, (_, index) => ({ ...fixtureMeta("running", String(index)), callbackOrigin: origin }));
    for (const task of tasks) writeMeta(task);
    const revision = observationRevisionForOrigin(origin);
    resetRegistryIoMetrics();
    writeMeta({ ...tasks[0]!, name: "updated" });
    expect(getRegistryIoMetrics()).toMatchObject({ indexDirectoryReads: 0, metadataFileReads: 0, fullDirectoryReads: 0 });
    expect(observationRevisionForOrigin(origin)).not.toBe(revision);
    expect(observeOriginActivity(origin, [], tasks[0]!.id).rows[0]?.name).toBe("updated");
    writeMeta({ ...tasks[0]!, status: "succeeded", endedAt: Date.now() });
    expect(observeOriginActivity(origin, [], tasks[0]!.id).rows[0]?.status).toBe("succeeded");
  });

  it("lists only metadata owned by the requested session", () => {
    const sessionId = `session-a-${process.pid}-${Date.now()}`;
    const ours = fixtureMeta("running", "owned");
    ours.callbackOrigin = { cwd: "/tmp/project", sessionId };
    const foreign = fixtureMeta("running", "foreign");
    foreign.callbackOrigin = { cwd: "/tmp/project", sessionId: "session-b" };
    writeMeta(ours);
    writeMeta(foreign);

    expect(listMetasForOrigin({ cwd: "/tmp/project", sessionId }).map((meta) => meta.id)).toEqual([ours.id]);
  });

  it("refreshes an indexed running record after a normal write", () => {
    const origin = { cwd: "/tmp/project", sessionId: "session-refresh" };
    const meta = fixtureMeta("running", "before");
    meta.callbackOrigin = origin;
    writeMeta(meta);

    expect(listMetasForOrigin(origin)[0]?.name).toBe("before");
    writeMeta({ ...meta, name: "after" });
    expect(listMetasForOrigin(origin)[0]?.name).toBe("after");
  });

  it("serves repeated owned reads entirely from process memory", () => {
    const origin = { cwd: "/tmp/project", sessionId: `session-cache-${process.pid}-${Date.now()}` };
    const meta = fixtureMeta("running", "memory resident");
    meta.callbackOrigin = origin;
    writeMeta(meta);
    expect(listMetasForOrigin(origin)).toHaveLength(1);

    resetRegistryIoMetrics();
    for (let index = 0; index < 100; index += 1) listMetasForOrigin(origin);

    expect(getRegistryIoMetrics()).toEqual({
      fullDirectoryReads: 0,
      indexDirectoryReads: 0,
      metadataFileReads: 0,
      terminalMetadataFileReads: 0,
      indexRevisionChecks: 100,
    });
  });

  it("moves terminal transitions out of the active owner index", () => {
    const origin = { cwd: "/tmp/project", sessionId: `session-active-${process.pid}-${Date.now()}` };
    const meta = fixtureMeta("running", "active");
    meta.callbackOrigin = origin;
    writeMeta(meta);
    expect(listActiveMetasForOrigin(origin).map((candidate) => candidate.id)).toEqual([meta.id]);

    writeMeta({ ...meta, status: "succeeded", endedAt: Date.now() });
    expect(listActiveMetasForOrigin(origin)).toEqual([]);
    expect(listMetasForOrigin(origin).map((candidate) => candidate.id)).toEqual([meta.id]);
  });
});

describe("metadata inspection", () => {
  it("keeps the pending record readable during a legacy completion receipt write", () => {
    const meta = fixtureMeta("succeeded", "direct SSH exit");
    const origin = meta.callbackOrigin = { cwd: meta.cwd, sessionId: meta.id };
    meta.callback = true;
    writeMeta(meta);

    const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    const write = fs.writeFileSync;
    let during: ReturnType<typeof inspectMeta> | undefined;
    const overlap = vi.spyOn(fs, "writeFileSync").mockImplementation((path, data, options) => {
      if (typeof path === "string" && typeof data === "string" && data.includes('"callbackSentAt"')) {
        // Read the authoritative pathname after the writer has opened its target.
        const open = options && typeof options === "object" ? options : {};
        const fd = fs.openSync(path, open.flag ?? "w", open.mode);
        try {
          during = inspectMeta(meta.id);
          write(fd, data, options);
        }
        finally { fs.closeSync(fd); }
        return;
      }
      write(path, data, options);
    });
    syncBuiltinESMExports();
    const received = meta.endedAt! + 1;
    try { writeMeta({ ...meta, callbackSentAt: received }); }
    finally { overlap.mockRestore(); syncBuiltinESMExports(); }

    expect(during?.error).toBeUndefined();
    expect(during).toMatchObject({ found: true, readable: true, meta: { id: meta.id, callbackOrigin: origin } });
    expect(during?.meta?.callbackSentAt).toBeUndefined();
    expect(readMeta(meta.id)?.callbackSentAt).toBe(received);
    expect(listPendingCallbackMetasForOrigin(origin)).toEqual([]);
  });

  it("does not treat invalid metadata as missing", () => {
    const meta = fixtureMeta("running", "broken");
    ensureTaskDir(meta.id);
    writeFileSync(metaPathFor(meta.id), "{broken");
    const inspection = inspectMeta(meta.id);
    expect(inspection.found).toBe(true);
    expect(inspection.readable).toBe(false);
    expect(inspection.meta).toBeUndefined();
    expect(inspection.error).toMatch(/invalid JSON/);
    expect(listTaskRecords().records.some((record) => record.id === meta.id && !record.readable)).toBe(true);
  });
});

it('indexes old pending callbacks independently of visible retention and removes native receipts',()=>{
 const meta=fixtureMeta('succeeded','old undelivered');meta.callbackOrigin={cwd:'/pending',sessionId:meta.id};meta.callback=true;meta.endedAt=Date.now()-86400000;
 writeMeta(meta);expect(listPendingCallbackMetasForOrigin(meta.callbackOrigin).map(row=>row.id)).toContain(meta.id);
 resetRegistryIoMetrics();for(let i=0;i<60;i++)listPendingCallbackMetasForOrigin(meta.callbackOrigin);
 expect(getRegistryIoMetrics().metadataFileReads).toBe(0);expect(getRegistryIoMetrics().fullDirectoryReads).toBe(0);
 meta.callbackSentAt=Date.now();writeMeta(meta);expect(listPendingCallbackMetasForOrigin(meta.callbackOrigin)).toEqual([]);
});
