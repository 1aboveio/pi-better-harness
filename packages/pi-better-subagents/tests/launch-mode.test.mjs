import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    DEFAULT_LAUNCH_MODE,
    LAUNCH_MODES,
    isLaunchMode,
    loadConfig,
    normalizeLaunchMode,
    setConfigForTests,
    setConfigPathForTests,
    writeSubagentSettings,
} from "../config.ts";
import { sleepWithAbort, waitForSubagentResult } from "../serial-wait.ts";

test("launchMode helpers default to async and validate strictly", () => {
    assert.equal(DEFAULT_LAUNCH_MODE, "async");
    assert.deepEqual([...LAUNCH_MODES], ["async", "serial"]);
    assert.equal(isLaunchMode("async"), true);
    assert.equal(isLaunchMode("serial"), true);
    assert.equal(isLaunchMode("parallel"), false);
    assert.equal(isLaunchMode(undefined), false);
    assert.equal(isLaunchMode(null), false);
    assert.equal(normalizeLaunchMode("serial"), "serial");
    assert.equal(normalizeLaunchMode("async"), "async");
    assert.equal(normalizeLaunchMode("invalid"), "async");
    assert.equal(normalizeLaunchMode(undefined), "async");
    assert.equal(normalizeLaunchMode(null), "async");
});

test("writeSubagentSettings persists launchMode and preserves it when omitted", () => {
    const root = mkdtempSync(join(tmpdir(), "subagents-launch-mode-"));
    const user = join(root, "settings.json");
    setConfigPathForTests(user);
    try {
        writeSubagentSettings({ delegationMode: "coordinator", maxConcurrent: 1, launchMode: "serial" });
        assert.equal(loadConfig().launchMode, "serial");
        assert.equal(JSON.parse(readFileSync(user, "utf8")).piBetterHarness.subagents.launchMode, "serial");

        writeSubagentSettings({ delegationMode: "adaptive", maxConcurrent: 2 });
        setConfigForTests(undefined);
        assert.equal(loadConfig().launchMode, "serial", "omitting launchMode preserves saved value");

        assert.throws(
            () => writeSubagentSettings({ delegationMode: "adaptive", maxConcurrent: 2, launchMode: "blocking" }),
            /Invalid launch mode/,
        );
        writeSubagentSettings({ delegationMode: "adaptive", maxConcurrent: 2, launchMode: "async" });
        setConfigForTests(undefined);
        assert.equal(loadConfig().launchMode, "async");
    } finally {
        setConfigPathForTests(undefined);
        rmSync(root, { recursive: true, force: true });
    }
});

test("waitForSubagentResult waits through running polls and returns final assembled result", async () => {
    const states = ["running", "running", "completed"];
    let idx = 0;
    const fakeMeta = (status) => ({ id: "run-1", status });
    let stopped = 0;

    const result = await waitForSubagentResult("run-1", {
        pollMs: 1,
        readMeta: () => fakeMeta(states[Math.min(idx++, states.length - 1)]),
        effectiveStatus: (m) => m.status,
        isFinalResultStatus: (s) => s === "completed" || s === "failed" || s === "killed",
        assembleResult: (id, meta, observed) => {
            if (observed) observed.hasFinalAnswer = true;
            return `final:${id}:${meta.status}`;
        },
        assembleOrphaned: () => "orphaned",
        stopRun: () => { stopped++; },
    });

    assert.equal(result.status, "completed");
    assert.equal(result.text, "final:run-1:completed");
    assert.equal(result.hasFinalAnswer, true);
    assert.equal(stopped, 0);
});

test("waitForSubagentResult handles orphaned and missing runs", async () => {
    const orphaned = await waitForSubagentResult("run-o", {
        pollMs: 1,
        readMeta: () => ({ id: "run-o", status: "orphaned" }),
        effectiveStatus: (m) => m.status,
        isFinalResultStatus: () => false,
        assembleResult: () => "final",
        assembleOrphaned: (id) => `orphaned:${id}`,
        stopRun: () => {},
    });
    assert.equal(orphaned.status, "orphaned");
    assert.equal(orphaned.text, "orphaned:run-o");

    const missing = await waitForSubagentResult("run-m", {
        pollMs: 1,
        readMeta: () => undefined,
        effectiveStatus: (m) => m.status,
        isFinalResultStatus: () => false,
        assembleResult: () => "final",
        assembleOrphaned: () => "orphaned",
        stopRun: () => {},
    });
    assert.equal(missing.status, "missing");
    assert.match(missing.text, /unavailable/);
});

test("waitForSubagentResult stops child and returns cancelled when signal aborts", async () => {
    const ac = new AbortController();
    let reads = 0;
    let stoppedId;

    const promise = waitForSubagentResult("run-abort", {
        pollMs: 5000,
        signal: ac.signal,
        readMeta: () => {
            reads++;
            return { id: "run-abort", status: "running" };
        },
        effectiveStatus: (m) => m.status,
        isFinalResultStatus: () => false,
        assembleResult: () => "final",
        assembleOrphaned: () => "orphaned",
        stopRun: (id) => {
            stoppedId = id;
            throw new Error("best-effort stop failure");
        },
    });

    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    const res = await promise;
    assert.equal(res.status, "cancelled");
    assert.equal(stoppedId, "run-abort");
    assert.ok(reads >= 1);
    assert.match(res.text, /cancelled/);
});

test("sleepWithAbort resolves immediately when aborted", async () => {
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 15);
    await sleepWithAbort(5000, ac.signal);
    assert.ok(Date.now() - t0 < 500);
});
