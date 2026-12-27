/**
 * Extension-level lifecycle tests for the issue #63 production wiring.
 * The scoped UI, real-identity and retained orphaned/lost cases use actual SDK
 * foregrounds, the canonical daemon and managed workers. Kernel cases pair an
 * explicit trusted managed-domain adapter with a separate native SDK recipient;
 * they do not claim socket launch-admission or server-ownership qualification.
 *
 * The pure seams (reconcileRun / needsMonitoring / registry identity) are
 * covered by tests/health_reconcile.test.mjs and tests/registry_identity.test.mjs
 * with fake probes. This file loads the REAL extension (index.ts) with a fake
 * ExtensionAPI and a PATH-injected fake `pi` binary, and drives the wiring the
 * seam tests cannot see:
 *
 * - AC1: subagent_spawn persists captured process identity into meta.json
 *   (deterministic fake probe through the injectable spawn-time probe seam,
 *   plus capability-conditioned parity with the real OS probe).
 * - AC9: the health ticker starts on session_start, persists scheduled
 *   transitions across fake-clock ticks, and self-stops once nothing
 *   current-parent needs monitoring — proven by new monitored work NOT being
 *   reconciled after the last terminal transition.
 * - Interleavings: coherent child-exit evidence supersedes provisional
 *   orphaned/lost reconciliation (a health tick can observe the just-exited
 *   pid before the close handler runs; the close is the stronger evidence).
 * - AC7/AC8 outcome evidence: the registered `subagent_result` tool returns a
 *   non-final diagnostic plus best-current artifacts for orphaned metadata and
 *   a terminal lost diagnostic plus best-available artifacts for lost metadata;
 *   default `subagent_list` surfaces orphaned as a non-terminal listed status.
 * - #65 health callbacks: orphaned/lost transitions deliver one durable,
 *   non-interrupting coordinator follow-up when callback:true; callback:false
 *   suppresses model follow-up only; markers mean successful handoff and
 *   survive reloads/repeated ticks; persisted unmarked orphaned/lost recover
 *   after reload even without a fresh transition.
 *
 * The host-provided `@earendil-works/pi-ai` package (not installed in this
 * repo) is stubbed via module resolve hooks — an external boundary; no
 * first-party module is mocked. Process probes are faked only at the kernel
 * boundary (ProcessProbe), everything else is the real extension, registry,
 * and spawn machinery (real child processes, real meta.json files).
 *
 * // @covers health.reconcile
 * // @level unit
 * // @covers registry.process-identity
 * // @level unit
 * // @covers subagent.health-callback
 * // @level unit
 * // @covers subagent.result
 * // @level unit
 */
import { describe, it, after, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { continuationFixture } from "./managed-continuation-fixture.mjs";
import { registerFixtureRun, retireFixtureRun } from "./fixture-run-ownership.mjs";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { register } from "node:module";
import { mkdtempSync, writeFileSync, appendFileSync, chmodSync, rmSync, readFileSync, readdirSync, mkdirSync, existsSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

register(new URL("./pi_host_stub_hooks.mjs", import.meta.url));

// Hermetic registry: this file boots the real extension and fires
// session_start, which runs registry maintenance (cleanup, size cap,
// abandoned-record reconciliation). Those act on the WHOLE registry, so a
// suite run must never see a developer's live one.
const HERMETIC_TMPDIR = mkdtempSync(join(tmpdir(), "subagent-ext-health-"));
process.env.TMPDIR = HERMETIC_TMPDIR;
const { openStore } = await import("../shared-operation-coordinator/index.ts");
openStore({ path: join(process.env.PI_CODING_AGENT_DIR, "operation-coordinator.sqlite") }).close();
const { startWorkRuntimeFixture } = await import("./work-runtime-fixture.mjs");
const stopWorkRuntime = await startWorkRuntimeFixture({ ...process.env, PI_TEST_SUPERVISOR_WORK_LOG: "1" });

const { managedDomainPort } = await import("./managed-domain-port.mjs");
const { sdkRecipient } = await import("./sdk-recipient-fixture.mjs");
const recipients = [];
const { default: betterSubagents, setIdentityProbeForTests, isHealthTickerActive } = await import("../index.ts");
const { getCallbackBatcher } = await import("../shared-callback-batcher.ts");
const { sharedSubagentStorage } = await import("../session-store.ts");
const { getRegistryIoMetrics, resetRegistryIoMetrics, readMeta, writeMeta, nextRunId, runDir, baseDir, recordTaskRuntimeProvenance, removeRunDirectory, taskRuntimeProvenancePath,
    discardFailedLaunch, sessionsDir, taskWorkspaceDir, processStartToken } = await import("../registry.ts");
const { realProcessProbe, OLD_METADATA_LOST_CONFIRM_TICKS } = await import("../health.ts");
const { killProcessTree } = await import("../spawn.ts");
const { renderRegisteredWorkDetail } = await import("../shared-navigator.ts");
const { failurePath, readRunFailures, toolOperation, failureSummary: failureSummaryFor } = await import("../failures.ts");
const { observeFailures, pendingFailureAttention } = await import("../shared-failure-observations.ts");

/** Above the Linux/macOS pid max: guaranteed dead, never a live group. */
const DEAD_PID = 4194304;
const HEALTH_TICK_MS = 15_000;

async function startRecipient(options) {
    try { return await sdkRecipient(options); }
    catch (error) {
        const daemon = stopWorkRuntime.diagnostics();
        throw new Error(`${error.message}\nQuery fixture exit: ${daemon.exitCode}\n${daemon.stderr.slice(-4096)}`, { cause: error });
    }
}

// ---- fake pi binary on PATH (real child processes, no model calls) --------
const binDir = mkdtempSync(join(tmpdir(), "fake-pi-bin-"));
const fakePiPath = join(binDir, "pi");
const SLEEP_SCRIPT = "#!/bin/sh\nsleep 300\n";
// `echo ready` AFTER the trap is installed: the log sentinel proves the USR1
// handler exists before the test signals the child (a signal delivered before
// `trap` runs would kill the script with the default disposition instead of
// exiting 3).
const TRAP_FAIL_SCRIPT = "#!/bin/sh\ntrap 'exit 3' USR1\necho ready\nwhile :; do sleep 1; done\n";
function writeFakePi(script) {
    writeFileSync(fakePiPath, script);
    chmodSync(fakePiPath, 0o755);
}
writeFakePi(SLEEP_SCRIPT);
const originalPath = process.env.PATH ?? "";
process.env.PATH = `${binDir}:${originalPath}`;

// ---- harness ---------------------------------------------------------------
const liveRuns = []; // { id, pid } — children to reap and dirs to remove
const ownedExits = new Map();
const dirOnly = []; // ids with no child (metadata-only fixtures)

async function makeHarness(options = {}) {
    const tools = new Map();
    const handlers = new Map();
    const sent = [];
    const notes = [];
    const cwd = options.cwd ?? tmpdir();
    const sessionId = options.sessionId ?? "test-session";
    const pi = {
        registerTool: (def) => tools.set(def.name, def),
        on: (event, fn) => handlers.set(event, fn),
        sendMessage: (message, sendOptions) => {
            if (options.sendMessage) return options.sendMessage(message, sendOptions, sent);
            sent.push({ message, options: sendOptions });
        },
    };
    const ctx = {
        cwd,
        isIdle: () => true,
        hasUI: false,
        ui: { notify: (msg, level) => notes.push({ msg, level }), setWidget: () => {} },
        model: undefined,
        sessionManager: { getSessionId: () => sessionId },
    };
    const port = managedDomainPort();
    const spawned = port.spawned;
    port.spawned = (id, pid) => {
        spawned(id, pid);
        ownedExits.set(id, { pid, start: processStartToken(pid), pi });
    };
    port.observeExit = (id, completion) => {
        const owned = ownedExits.get(id);
        assert.ok(owned, "exit acknowledgement belongs to a child this fixture spawned");
        owned.completion = completion;
        // Retain the rejected acknowledgement for reapRun, not an unhandled rejection.
        void completion.catch(() => {});
    };
    betterSubagents(pi, port);
    await Promise.all(recipients.map(recipient => recipient.close()));
    let recipient = await startRecipient({ cwd, sessionId, sent, notes, sendMessage: options.sendMessage, batchWindowMs: 5000 });
    recipients.push(recipient);
    const start = handlers.get("session_start");
    handlers.set("session_start", async (event, context) => {
        await start?.(event, context);
        const activeId = context.sessionManager?.getSessionId?.();
        if (activeId && activeId !== sessionId) {
            await recipient.close();
            recipient = await startRecipient({ cwd: context.cwd, sessionId: activeId, sent, notes, sendMessage: options.sendMessage, batchWindowMs: 5000 });
            recipients.push(recipient);
        }
        await recipient.start();
    });
    const shutdown = async (event = {}) => { await recipient.close(); await handlers.get("session_shutdown")?.(event, ctx); };
    return { pi, tools, handlers, sent, notes, ctx, shutdown, get recipient() { return recipient; } };
}

async function spawnRun({ tools, ctx, runTeardownOwner }, { removeAfterRuntime, ...overrides } = {}) {
    const res = await tools.get("subagent_spawn").execute(
        "tc", { prompt: "lifecycle test task", clean: true, sandbox: false, cwd: tmpdir(), ...overrides },
        undefined, undefined, ctx,
    );
    const out = res.content[0].text;
    const id = out.match(/id=(\S+)/)[1];
    const pid = Number(out.match(/\(pid (\d+)\)/)[1]);
    const run = { id, pid, out, removeAfterRuntime };
    registerFixtureRun(run, ownedExits, liveRuns, runTeardownOwner);
    return run;
}

/** Lose the original worker only while its manager is absent, so recovery
 * establishes lost truth instead of rewriting an already terminal assignment. */
async function loseManagedWorker(fixture, run, artifacts) {
    const requestPath = join(artifacts, `request-${createHash("sha256").update("lifecycle test task").digest("hex")}.json`);
    assert.ok(await waitFor(() => existsSync(requestPath), { timeoutMs: 10000 }), "real managed worker entered its provider");
    await fixture.pauseRuntime();
    killProcessTree(run.pid, "SIGKILL");
    await fixture.resumeRuntime();
    const { readOutcome } = await import("../assignment-outcomes.ts");
    assert.ok(await waitFor(() => readMeta(run.id)?.status === "lost" && readOutcome(readMeta(run.id)), { timeoutMs: 20000 }),
        `canonical restart did not publish lost assignment: ${JSON.stringify({ meta: readMeta(run.id), runtime: fixture.runtimeDiagnostics() })}`);
    const outcome = readOutcome(readMeta(run.id));
    assert.equal(outcome.outcome, "failed");
    assert.equal(outcome.processUncertain, true);
    return outcome;
}

/** Poll (real timers) until fn() returns truthy; undefined on timeout. */
async function waitFor(fn, { timeoutMs = 5000, intervalMs = 20 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > deadline) return undefined;
        await new Promise((r) => setTimeout(r, intervalMs));
    }
}

/**
 * Reap only this fixture's child, then await its full close/finalizer and
 * callback acknowledgements before removing the owned run directory.
 * A still-running meta would keep `needsMonitoring` true for LATER tests in
 * this process (they share the module-level health ticker), so per-test
 * reaping is required for isolation — the file-level after() is only a
 * backstop for failures.
 */
async function reapRun({ id, pid, removeAfterRuntime }, { runtimeStopped = false } = {}) {
    const owned = ownedExits.get(id);
    if (!owned && !readMeta(id)) return;
    assert.ok(owned?.completion && owned.pid === pid, "removal requires this fixture's exact child exit acknowledgement");
    if (!owned.locallySettled) {
        const batcher = getCallbackBatcher(owned.pi);
        batcher.cancel();
        if (realProcessProbe.pidExists(pid)) {
            assert.ok(owned.start && processStartToken(pid) === owned.start && realProcessProbe.groupId(pid) === pid,
                "never signal an unverified or recycled child owner");
            killProcessTree(pid, "SIGKILL");
        }
        let timeout;
        try {
            const quiescence = (async () => {
                await owned.completion;
                batcher.cancel();
                await batcher.settled();
                batcher.cancel();
                assert.equal(realProcessProbe.groupAlive(pid), false, "child process group must be quiescent before removal");
            })();
            await Promise.race([quiescence, new Promise((_, reject) => {
                timeout = setTimeout(() => reject(new Error(`Owned finalizer did not settle for ${id}`)), 2000);
            })]);
        } finally { clearTimeout(timeout); }
        if (removeAfterRuntime) owned.locallySettled = true;
    }
    // Failure folding and receipt writes can outlive local worker settlement.
    if (removeAfterRuntime && !runtimeStopped) return;
    rmSync(runDir(id), { recursive: true, force: !removeAfterRuntime, maxRetries: 3, retryDelay: 20 });
    retireFixtureRun({ id, pid }, owned, ownedExits, liveRuns);
}

/**
 * Run `fn` with ONLY setInterval mocked (the health/widget tickers);
 * setTimeout/Date stay real so exit-event delivery and polling behave
 * normally. Enabled per test (never file-wide) and reset afterwards: Node 22
 * cannot mock clearInterval, so a mocked interval that production "clears"
 * keeps firing until mock.timers.reset() — file-wide mocking would leak
 * extra reconcile ticks between tests.
 */
async function withFakeClock(fn) {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
        await fn();
    } finally {
        mock.timers.reset();
    }
}

afterEach(async () => {
    await Promise.all(recipients.map(recipient => recipient.close()));
    recipients.length = 0;
    const runs = liveRuns.splice(0);
    liveRuns.push(...runs.filter(run => run.removeAfterRuntime));
    for (const run of runs) {
        if (!run.removeAfterRuntime || !ownedExits.get(run.id)?.locallySettled) await reapRun(run);
    }
    for (const id of dirOnly.splice(0)) rmSync(runDir(id), { recursive: true, force: true });
});

after(async () => {
    const shutdown = await Promise.allSettled(recipients.map(recipient => recipient.close()));
    const [runtime] = await Promise.allSettled([stopWorkRuntime()]);
    const failures = [...shutdown, runtime].flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "Lifecycle fixture writers failed to shut down");
    process.env.PATH = originalPath;
    for (const run of [...liveRuns]) await reapRun(run, { runtimeStopped: true });
    for (const id of dirOnly) rmSync(runDir(id), { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
});

/** Deterministic fake probe: the spawned child leads its own group (pgid==pid). */
function fakeSpawnIdentityProbe() {
    return {
        pidExists: () => true,
        startToken: (pid) => `tok-${pid}`,
        groupId: (pid) => pid,
        groupAlive: () => false,
        // Process-group-only (ADR 0002): no descendants method on ProcessProbe.
    };
}

describe("structured failure attention", () => {
    it("prioritizes failed tools over green progress and retries urgent handoff across reload", async () => {
        await withFakeClock(async () => {
            let failOnce = true;
            let failedAttempts = 0;
            const h = await makeHarness({ sendMessage: (message, options, sent) => {
                if (message.customType === "subagent-failure" && failOnce) {
                    failedAttempts++;
                    throw new Error("handoff failed");
                }
                sent.push({ message, options });
            } });
            try {
                const { id, pid } = await spawnRun(h);
                const events = [
                    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "tests green" }] } },
                    { type: "tool_execution_start", toolCallId: "bad-test", toolName: "bash", args: { command: "npm test" } },
                    { type: "tool_execution_end", toolCallId: "bad-test", toolName: "bash", isError: true, result: { content: [{ type: "text", text: "assertion failed" }] } },
                    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "still working" }] } },
                ];
                appendFileSync(join(runDir(id), "output.log"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
                observeFailures(failurePath(id), [{ id: "tool:bad-test", operation: toolOperation("bash", { command: "npm test" }, readMeta(id).cwd), kind: "failure", summary: "assertion failed" }], Date.now() - 61_000);
                const output = (await h.tools.get("subagent_output").execute("x", { id }, undefined, undefined, h.ctx)).content[0].text;
                const result = (await h.tools.get("subagent_result").execute("x", { id }, undefined, undefined, h.ctx)).content[0].text;
                const list = (await h.tools.get("subagent_list").execute("x", {}, undefined, undefined, h.ctx)).content[0].text;
                assert.ok(output.indexOf("Action required") < output.indexOf("still working"));
                assert.match(result, /Action required/);
                assert.ok(result.indexOf("Action required") < result.indexOf("still running") || result.indexOf("Action required") < result.indexOf("still working"));
                assert.match(list, /incident/i);
                assert.doesNotMatch(list, /assertion failed/);
                const detail = await waitFor(async () => {
                    const rendered = await h.recipient.detail(id);
                    return rendered.detail.transcript?.some((entry) => entry.type === "tool" && entry.isError) ? rendered : undefined;
                });
                assert.ok(detail, "shared detail receives the original tool error transcript");
                assert.doesNotMatch(detail.lines.join("\n"), /Action required/);
                assert.ok(detail.detail.transcript.some((entry) => entry.type === "tool" && entry.isError), "original error results stay in the transcript");
                mock.timers.tick(HEALTH_TICK_MS);
                await new Promise((resolve) => setImmediate(resolve));
                await waitFor(() => failedAttempts > 0);
                assert.equal(pendingFailureAttention(readRunFailures(id), Date.now())?.incidents.length, 1);
                failOnce = false;
                mock.timers.tick(HEALTH_TICK_MS);
                await new Promise((resolve) => setImmediate(resolve));
                await waitFor(() => h.sent.filter((x) => x.message.customType === "subagent-failure").length === 1);
                assert.equal(h.sent.filter((x) => x.message.customType === "subagent-failure").length, 1);
                // The recipient observes the message before the sender records its durable acknowledgement.
                assert.ok(await waitFor(() => pendingFailureAttention(readRunFailures(id), Date.now()) === undefined),
                    "the successful handoff must record its receipt before reload");
                await h.handlers.get("session_start")({}, h.ctx);
                mock.timers.tick(HEALTH_TICK_MS);
                await waitFor(() => h.sent.filter((x) => x.message.customType === "subagent-failure").length === 1);
                assert.equal(h.sent.filter((x) => x.message.customType === "subagent-failure").length, 1);
                await reapRun({ id, pid });
            } finally { await h.shutdown(); }
        });
    });
});

describe("#315 child tool failures and parent wakes", () => {
    const toolEvents = (id, command, error, extra = {}) => [
        { type: "tool_execution_start", toolCallId: id, toolName: extra.toolName ?? "bash", args: extra.args ?? { command } },
        { type: "tool_execution_end", toolCallId: id, toolName: extra.toolName ?? "bash", isError: true, result: { content: [{ type: "text", text: error }] } },
    ];
    /** Write child log rows and age their observations past the running grace period, as the scanner would record them. */
    function appendAgedFailures(id, rows) {
        appendFileSync(join(runDir(id), "output.log"), rows.map((e) => JSON.stringify(e)).join("\n") + "\n");
        const cwd = readMeta(id).cwd;
        const ends = rows.filter((row) => row.type === "tool_execution_end" && row.isError);
        for (const end of ends) {
            const start = rows.find((row) => row.type === "tool_execution_start" && row.toolCallId === end.toolCallId);
            observeFailures(failurePath(id), [{ id: `tool:${end.toolCallId}`, operation: toolOperation(end.toolName, start.args, cwd), kind: "failure",
                category: "tool", summary: `${end.toolName} failed: ${end.result.content[0].text}` }], Date.now() - 120_000);
        }
    }
    const failureWakes = (h) => h.sent.filter((x) => x.message.customType === "subagent-failure");
    const failureSummary = (id) => failureSummaryFor(id, readMeta(id).cwd);

    it("benign and one-off child tool errors never wake the parent; a stuck operation escalates exactly once with only its own incident", async () => {
        await withFakeClock(async () => {
            const h = await makeHarness();
            try {
                const { id, pid } = await spawnRun(h);
                appendAgedFailures(id, [
                    ...toolEvents("grep-miss", "rg -n 'nope' src", "(no output)\n\nCommand exited with code 1"),
                    ...toolEvents("read-missing", undefined, "ENOENT: no such file or directory, access 'FINDINGS.md'", { toolName: "read", args: { path: "FINDINGS.md" } }),
                    ...toolEvents("edit-dup", undefined, "Found 2 occurrences of the text in a.ts. The text must be unique.", { toolName: "edit", args: { path: "a.ts", edits: [] } }),
                    ...toolEvents("syntax", "python3 - <<'PY'\nprint(\nPY", "SyntaxError: '(' was never closed\n\nCommand exited with code 1"),
                    ...toolEvents("red-test", "npm test", "1 failing\n\nCommand exited with code 1"),
                ]);
                for (let i = 0; i < 4; i++) {
                    mock.timers.tick(HEALTH_TICK_MS);
                    await new Promise((resolve) => setImmediate(resolve));
                }
                assert.equal(failureWakes(h).length, 0, "the child owns its individual tool errors while it is alive");
                // An evidence gap the parent cannot act on mid-run is deferred to the terminal callback.
                appendFileSync(join(runDir(id), "output.log"), '{"type":"tool_execution_end","toolCallId":"broken"}\n');
                mock.timers.tick(HEALTH_TICK_MS);
                await new Promise((resolve) => setImmediate(resolve));
                assert.equal(failureWakes(h).length, 0);
                assert.match(failureSummary(id), /Observation incomplete/);
                const output = (await h.tools.get("subagent_output").execute("x", { id }, undefined, undefined, h.ctx)).content[0].text;
                assert.match(output, /5 unclassified tool errors/, "the observations stay counted on inspection");
                assert.doesNotMatch(output, /Unclassified failure observation ·|incidentCursor=/, "history is not listed or paged by default");
                const history = (await h.tools.get("subagent_output").execute("x", { id, history: true, max_bytes: 4096 }, undefined, undefined, h.ctx)).content[0].text;
                assert.equal((history.match(/^Unclassified failure observation · /gm) ?? []).length, 5, "history:true lists them");
                // The same operation failing again with no recovery: now stuck.
                appendAgedFailures(id, [...toolEvents("red-test-2", "npm test", "1 failing\n\nCommand exited with code 1"),
                    ...toolEvents("red-test-3", "npm test", "1 failing\n\nCommand exited with code 1")]);
                for (let i = 0; i < 2; i++) {
                    mock.timers.tick(HEALTH_TICK_MS);
                    await new Promise((resolve) => setImmediate(resolve));
                }
                await waitFor(() => failureWakes(h).length > 0);
                assert.equal(failureWakes(h).length, 1);
                const wake = failureWakes(h)[0].message.content;
                assert.match(wake, /Action required · .*1 failing.*\(3 occurrences\)/);
                assert.doesNotMatch(wake, /ENOENT|Found 2 occurrences|SyntaxError|no output/, "only the pending incident is rendered");
                assert.match(wake, /5 other active failure observations were reported earlier or not actionable; not repeated here/);
                appendAgedFailures(id, toolEvents("red-test-4", "npm test", "1 failing\n\nCommand exited with code 1"));
                for (let i = 0; i < 3; i++) {
                    mock.timers.tick(HEALTH_TICK_MS);
                    await new Promise((resolve) => setImmediate(resolve));
                }
                assert.equal(failureWakes(h).length, 1, "a stuck incident escalates once");
                await reapRun({ id, pid });
            } finally { await h.shutdown(); }
        });
    });

    it("unresolved failures are reported once in the completion callback, lifecycle kept separate, earlier deliveries not re-listed", async () => {
        const h = await makeHarness();
        const id = nextRunId();
        dirOnly.push(id);
        try {
            writeMeta({ id, status: "completed", pid: DEAD_PID, spawnPid: DEAD_PID, supervisionInterruptedAt: Date.now() - 1000, cwd: h.ctx.cwd,
                callbackOrigin: { cwd: h.ctx.cwd, sessionId: "test-session" },
                promptPreview: "terminal failures", startedAt: Date.now() - 1_000, endedAt: Date.now(), exitCode: 0,
                logPath: join(runDir(id), "output.log"), sessionId: id, callback: true,
                completionCallbackPendingAt: Date.now() });
            const rows = [
                ...toolEvents("miss-1", "rg one", "(no output)\n\nCommand exited with code 1"),
                ...toolEvents("miss-2", "rg two", "(no output)\n\nCommand exited with code 1"),
                ...toolEvents("auth", "gh pr view 1", "HTTP 401: Requires authentication"),
                { type: "agent_end", messages: [] },
            ];
            writeFileSync(join(runDir(id), "output.log"), rows.map((e) => JSON.stringify(e)).join("\n") + "\n");
            // An actionable incident that a running notification already delivered.
            observeFailures(failurePath(id), [{ id: "watch:earlier", operation: "earlier-check", kind: "failure", category: "exit", summary: "EARLIER_DELIVERED_SUMMARY" },
                { id: "delivered:earlier", operation: "attention-delivery", kind: "delivered", incidents: ["watch:earlier"] },
                { id: "exit:1", operation: "child-exit", kind: "failure", category: "exit", summary: "Child exited with code 1" }]);
            await h.handlers.get("session_start")({}, h.ctx);
            const batcher = h.recipient;
            assert.equal(await batcher.flush(), true);
            const batches = h.sent.filter((x) => x.message.customType === "background-completion-batch");
            assert.equal(batches.length, 1);
            const text = batches[0].message.content;
            assert.match(text, /status=completed; action required/);
            assert.match(text, /Child exited with code 1/);
            assert.match(text, /3 earlier tool failures remain unclassified\./);
            assert.match(text, /Work correctness was not inferred from lifecycle alone\./);
            assert.doesNotMatch(text, /EARLIER_DELIVERED_SUMMARY|HTTP 401|no output/, "delivered and unclassified incidents are not re-listed");
            assert.equal(pendingFailureAttention(readRunFailures(id), Date.now(), { terminal: true }), undefined, "every incident is receipted once");
            await h.handlers.get("session_start")({}, h.ctx);
            await batcher.flush();
            assert.equal(h.sent.filter((x) => x.message.customType === "background-completion-batch").length, 1);
            assert.equal(failureWakes(h).length, 0);
        } finally { await h.shutdown(); }
    });
});

describe("#325 lost runs", () => {
    it("observation gaps found after the lost health callback are not deferred, and are delivered once", async () => {
            const root = mkdtempSync(join(tmpdir(), "managed-late-health-")), artifacts = join(root, "children"); mkdirSync(artifacts);
            const prior = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_SUBAGENT_DURABLE_DIR", "PI_CONTINUATION_SLEEP_MS"].map(key => [key, process.env[key]]));
            process.env.PI_CONTINUATION_SLEEP_MS = "30000";
            const fixture = await continuationFixture({ root, artifacts, workspace: root });
            let h = fixture.makeHarness({ ui: true }); await h.ready;
            let id, pid;
            try {
                ({ id, pid } = await spawnRun(h, { cwd: root }));
                const sessionFile = h.sessionFile;
                assert.ok(existsSync(sessionFile), "the original recipient is saved before replacement");
                await loseManagedWorker(fixture, { id, pid }, artifacts);
                await assert.rejects(h.tools.get("subagent_result").execute("old-owner", { id }), /Managed runtime owner changed/);
                assert.equal(readMeta(id)?.lostCallbackSentAt, undefined, "the previous foreground cannot consume the replacement's callback");
                await h.shutdown();
                h = fixture.makeHarness({ sessionFile }); await h.ready;
                assert.ok(await waitFor(() => readMeta(id)?.lostCallbackSentAt && h.sent.some(item => item.message?.customType === "subagent-health" && item.message.content.includes(id))), "actual lost-health handoff settled");
                const meta = readMeta(id), log = meta.logPath;
                const { readOutcome } = await import("../assignment-outcomes.ts");
                const originalOutcome = readOutcome(meta);
                assert.ok(originalOutcome, "canonical recovery published an assignment outcome");
                appendFileSync(log, '{"type":"tool_execution_end","toolCallId":"broken"}\n');
                if (!await waitFor(() => h.sent.some(x => x.message.customType === "subagent-failure" && x.message.content.includes("malformed structured events")))) throw new Error(`canonical observation did not deliver late failure attention: ${JSON.stringify({ runtime: fixture.runtimeDiagnostics(), foreground: await h.inspect(), sent: h.sent, meta: readMeta(id), failures: readRunFailures(id) })}`);
                await h.tools.get("subagent_result").execute("read-again", { id });
                await waitFor(() => h.sent.some(x => x.message.customType === "subagent-failure" && x.message.content.includes("malformed structured events")));
                const wakes = h.sent.filter((x) => x.message.customType === "subagent-failure" && x.message.content.includes("malformed structured events"));
                assert.equal(wakes.length, 1, "the new malformed-event incident is delivered once; its receipt prevents repeats");
                assert.match(wakes[0].message.content, /Observation incomplete · .*malformed structured events/);
                assert.doesNotMatch(wakes[0].message.content, /supervision was lost/i, "the delivered supervision incident is not repeated");
                assert.deepEqual(readOutcome(readMeta(id))?.outcome, originalOutcome.outcome, "late failure attention preserves the immutable assignment outcome");
                assert.equal(fixture.runtimeDiagnostics().exitCode, null, "late failure folding keeps the manager alive");
            } finally {
                if (pid && realProcessProbe.pidExists(pid)) killProcessTree(pid, "SIGKILL");
                await h.shutdown(); await fixture.close(); rmSync(root, { recursive: true, force: true });
                for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
            }
    });
});

describe("#325 failed launches", () => {
    it("a spawn that fails leaves no run directory, control files, or provenance behind", async () => {
        const h = await makeHarness();
        const runsRoot = join(baseDir(), "runs");
        const provenanceRoot = join(baseDir(), "task-runtime");
        const list = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };
        const before = { runs: list(runsRoot), provenance: list(provenanceRoot) };
        try {
            // A working directory that does not exist: the OS refuses the spawn after the run directory was prepared.
            await assert.rejects(() => h.tools.get("subagent_spawn").execute("tc",
                { prompt: "x", clean: true, sandbox: false, cwd: join(tmpdir(), `no-such-dir-${process.pid}`) }, undefined, undefined, h.ctx), /Failed to spawn/);
            assert.deepEqual(list(runsRoot), before.runs);
            assert.deepEqual(list(provenanceRoot), before.provenance);
        } finally {
            await h.shutdown();
        }
    });
    it("every run-removal path also removes the run's provenance record", () => {
        const id = nextRunId();
        mkdirSync(runDir(id), { recursive: true });
        recordTaskRuntimeProvenance(id);
        assert.ok(existsSync(taskRuntimeProvenancePath(id)));
        removeRunDirectory(id);
        assert.equal(existsSync(runDir(id)), false);
        assert.equal(existsSync(taskRuntimeProvenancePath(id)), false);
    });
});

describe("navigator rows keep incident summaries out of the work rail", () => {

    it("keeps model/tool/tokens columns for both history-only and actionable failures", async () => {
        const h = await makeHarness({ sessionId: "navigator-failure-columns" });
        try {
            await h.handlers.get("session_start")({}, h.ctx);
            const run = await spawnRun(h, { model: "openai/gpt-test", removeAfterRuntime: true });
            const { id } = run;
            const log = join(runDir(id), "output.log");
            const fail = (callId) => [
                { type: "tool_execution_start", toolCallId: callId, toolName: "bash", args: { command: "npm test" } },
                { type: "tool_execution_end", toolCallId: callId, toolName: "bash", isError: true, result: { content: [{ type: "text", text: "1 failing" }] } },
            ];
            appendFileSync(log, fail("once").map((e) => JSON.stringify(e)).join("\n") + "\n");
            let row = await waitFor(async () => (await h.recipient.rows()).find((x) => x.id === id));
            assert.ok(row, "the running run is listed");
            assert.doesNotMatch(row.primary, /No failures need action|unclassified|history/, "a quiet history line never replaces the columns");
            assert.match(row.primary, /gpt-test/, "the row shows its normal model column");
            assert.equal(row.secondary, undefined);
            assert.ok(!row.facts?.some((fact) => /No failures need action/.test(fact)));
            const detail = (await h.recipient.detail(id)).detail;
            assert.doesNotMatch(detail.subtitle ?? "", /No failures need action/, "nor the detail subtitle");
            // Repeated command failures need action, but navigator columns stay stable.
            appendFileSync(log, [...fail("twice"), ...fail("thrice")].map((e) => JSON.stringify(e)).join("\n") + "\n");
            row = (await h.recipient.rows()).find((x) => x.id === id);
            assert.match(row.primary, /gpt-test/);
            assert.doesNotMatch(row.primary, /Action required/);
            assert.equal(row.secondary, undefined);
            assert.ok(!row.facts?.some((fact) => /Action required|1 failing/.test(fact)));
            const failedDetail = (await h.recipient.detail(id)).detail;
            assert.ok(!failedDetail.metadata.some((item) => item.label === "failure"));
            assert.doesNotMatch(failedDetail.subtitle ?? "", /Action required/);
            assert.doesNotMatch(failedDetail.transcriptDiagnostic ?? "", /Action required|unclassified|history/);
            await reapRun(run);
            assert.ok(existsSync(runDir(id)), "keep the run directory until the recipient and runtime writers exit");
        } finally { await h.shutdown(); }
    });
});

describe("#332 failed sandboxed launches", () => {
    it("remove the run's own session directory and disposable clone workspace, never shared or caller-chosen ones", () => {
        const id = nextRunId();
        const sessionDir = join(sessionsDir(), id);
        const clone = taskWorkspaceDir(id);
        const scratch = mkdtempSync(join(tmpdir(), "pi-task-scratch-"));
        const callerDir = mkdtempSync(join(tmpdir(), "caller-sandbox-dir-"));
        for (const dir of [runDir(id), sessionDir, join(clone, ".git")]) mkdirSync(dir, { recursive: true });
        writeFileSync(join(clone, "README.md"), "clone");
        recordTaskRuntimeProvenance(id);
        discardFailedLaunch(id, { sessionDir, workspaceDir: clone, scratch });
        for (const path of [runDir(id), taskRuntimeProvenancePath(id), sessionDir, clone, scratch]) assert.equal(existsSync(path), false, path);
        // A non-sandboxed launch shares the sessions directory, and a sandbox_dir belongs to the caller.
        const other = nextRunId();
        mkdirSync(runDir(other), { recursive: true });
        discardFailedLaunch(other, { sessionDir: sessionsDir(), workspaceDir: callerDir });
        assert.equal(existsSync(runDir(other)), false);
        assert.equal(existsSync(sessionsDir()), true);
        assert.equal(existsSync(callerDir), true);
        rmSync(callerDir, { recursive: true, force: true });
    });
});

describe("#325 orphaned runs", () => {
    it("observation gaps found after the orphaned health callback are delivered promptly, not held for lost/completion", async () => {
        await withFakeClock(async () => {
            const h = await makeHarness();
            const id = nextRunId();
            dirOnly.push(id);
            const log = join(runDir(id), "output.log");
            try {
                // An orphaned run whose health callback (and its supervision incident) was already handed off.
                // pid is this live process without a start token, so reconciliation keeps it orphaned.
                writeMeta({ id, status: "orphaned", pid: process.pid, spawnPid: process.pid, cwd: h.ctx.cwd,
                    callbackOrigin: { cwd: h.ctx.cwd, sessionId: "test-session" }, promptPreview: "orphaned gaps",
                    startedAt: Date.now() - 60_000, orphanedAt: Date.now() - 30_000, orphanedCallbackSentAt: Date.now() - 30_000,
                    logPath: log, sessionId: id, callback: true });
                writeFileSync(log, "");
                observeFailures(failurePath(id), [
                    { id: "supervision:orphaned", operation: "supervision:orphaned", kind: "incomplete", summary: "Child supervision interrupted; related work may still be alive" },
                    { id: "delivered:orphaned", operation: "attention-delivery", kind: "delivered", incidents: ["supervision:orphaned"] },
                ]);
                await h.handlers.get("session_start")({}, h.ctx);
                mock.timers.tick(HEALTH_TICK_MS);
                await new Promise((resolve) => setImmediate(resolve));
                assert.equal(readMeta(id).status, "orphaned");
                assert.equal(h.sent.filter((x) => x.message.customType === "subagent-failure").length, 0, "nothing new to report yet");
                // Evidence breaks after the health callback: there may never be a lost or completion callback.
                appendFileSync(log, '{"type":"tool_execution_end","toolCallId":"broken"}\n');
                mock.timers.tick(HEALTH_TICK_MS);
                await new Promise((resolve) => setImmediate(resolve));
                await waitFor(() => h.sent.some(x => x.message.customType === "subagent-failure"));
                const wakes = h.sent.filter((x) => x.message.customType === "subagent-failure");
                assert.equal(wakes.length, 1);
                assert.match(wakes[0].message.content, /Observation incomplete · .*malformed structured events/);
                assert.doesNotMatch(wakes[0].message.content, /Observation incomplete · .*supervision interrupted/i, "the delivered supervision incident is not repeated");
                mock.timers.tick(HEALTH_TICK_MS);
                await new Promise((resolve) => setImmediate(resolve));
                assert.equal(h.sent.filter((x) => x.message.customType === "subagent-failure").length, 1, "delivered once");
            } finally {
                writeMeta({ ...readMeta(id), status: "lost", endedAt: Date.now(), lostCallbackSentAt: Date.now() });
                await h.shutdown();
            }
        });
    });
});

describe("AC1 — subagent_spawn persists process identity into meta.json", () => {
    it("persists every captured identity field through the production spawn path (fake probe)", async () => {
        const h = await makeHarness();
        setIdentityProbeForTests(fakeSpawnIdentityProbe());
        try {
            const { id, pid } = await spawnRun(h);
            const meta = readMeta(id);
            assert.equal(meta.status, "running");
            assert.equal(meta.pid, pid);
            assert.equal(meta.pgid, pid, "meta.json must persist the captured process group id");
            assert.equal(meta.pidStartTime, `tok-${pid}`, "meta.json must persist the captured start-time token");
            await reapRun({ id, pid });
        } finally {
            setIdentityProbeForTests(undefined);
            await h.shutdown();
        }
    });

    it("records the real OS identity where the environment exposes it", async () => {
        const root = mkdtempSync(join(tmpdir(), "managed-health-")), artifacts = join(root, "children"); mkdirSync(artifacts);
        const prior = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_SUBAGENT_DURABLE_DIR", "PI_CONTINUATION_SLEEP_MS"].map(key => [key, process.env[key]]));
        process.env.PI_CONTINUATION_SLEEP_MS = "30000";
        const fixture = await continuationFixture({ root, artifacts, workspace: root });
        const h = fixture.makeHarness(); await h.ready;
        let workerStopped = false;
        try {
            const { id, pid } = await spawnRun(h, { cwd: root });
            const meta = readMeta(id);
            assert.equal(meta.pid, pid);
            assert.equal(meta.spawnPid, h.pid);
            const parentToken = realProcessProbe.startToken(h.pid);
            if (parentToken !== undefined) assert.equal(meta.spawnPidStartTime, parentToken);
            assert.equal(realProcessProbe.pidExists(pid), true, "spawned child stays alive for probing");
            // Best-effort capabilities: assert parity only where the OS probe
            // actually exposes the field in this environment.
            const pgid = realProcessProbe.groupId(pid);
            if (pgid !== undefined) assert.equal(meta.pgid, pgid, "persisted pgid must match the live probe");
            const token = realProcessProbe.startToken(pid);
            if (token !== undefined) assert.equal(meta.pidStartTime, token, "persisted start token must match the live probe");
            assert.equal((await fixture.healthOwner()).subagentHealthActive, true, "real daemon owns health reconciliation while work is live");
            assert.equal((await h.inspect()).healthActive, false, "real SDK foreground never competes for the health loop");
            await h.shutdown();
            assert.equal(realProcessProbe.pidExists(pid), true, "foreground exit retains the captured worker");
            assert.equal((await fixture.healthOwner()).subagentHealthActive, true, "daemon retains health ownership after foreground exit");
            // This child belongs to the separate canonical fixture, not the
            // local exit observer. Stop its verified group; fixture.close below
            // acknowledges owner/recipient process exit before any root removal.
            assert.ok(token && processStartToken(pid) === token && pgid === pid,
                "remote fixture cleanup must verify the original live child identity");
            killProcessTree(pid, "SIGKILL");
            assert.ok(await waitFor(() => !realProcessProbe.groupAlive(pid), { timeoutMs: 2000 }),
                "remote fixture child group must be quiescent before owner shutdown and removal");
            workerStopped = true;
        } finally {
            await h.shutdown(); await fixture.close();
            if (workerStopped) rmSync(root, { recursive: true, force: true });
            for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
        }
    });
});

describe("session_shutdown child ownership (#625)", () => {
    for (const [foreign, scenario] of [[1, "active"], [16, "active"], [16, "empty"], [16, "index failure"]]) {
        it(`exits without rebuilding the registry with ${foreign} unrelated sessions (${scenario})`, async () => {
            const root = mkdtempSync(join(tmpdir(), "shutdown-"));
            try {
                await sharedSubagentStorage.run(root, async () => {
                    const handlers = new Map();
                    betterSubagents({ registerTool() {}, on(name, handler) { handlers.set(name, handler); } });
                    const cwd = tmpdir();
                    const owned = nextRunId();
                    if (scenario === "index failure") {
                        mkdirSync(baseDir(), { recursive: true });
                        writeFileSync(join(baseDir(), "by-parent-active"), "blocked");
                    }
                    for (let i = scenario === "empty" ? 1 : 0; i <= foreign; i++) {
                        const id = i === 0 ? owned : nextRunId();
                        writeMeta({ id, status: "running", pid: DEAD_PID, spawnPid: process.pid + i, cwd,
                            callbackOrigin: { cwd, sessionId: `owner-${i}` }, promptPreview: id, startedAt: Date.now(),
                            logPath: join(runDir(id), "output.log"), sessionId: id });
                    }
                    resetRegistryIoMetrics();
                    await handlers.get("session_shutdown")({ reason: "reload" }, { cwd, hasUI: false,
                        sessionManager: { getSessionId: () => "owner-0" }, ui: { setWidget() {}, notify() {} } });
                    const io = getRegistryIoMetrics();
                    if (scenario !== "empty") assert.equal(readMeta(owned).supervisionInterruptedReason, "reload");
                    assert.equal(io.fullDirectoryReads, 0);
                    assert.equal(io.metadataFileReads, scenario === "empty" ? 0 : 1);
                    assert.equal(existsSync(join(baseDir(), "by-parent-active", String(process.pid), ".initialized")), false);
                });
            } finally { rmSync(root, { recursive: true, force: true }); }
        });
    }
    it("records interruption for a foreground-owned active child only in the exiting session", async () => {
        const handlers = new Map();
        betterSubagents({ registerTool() {}, on(name, handler) { handlers.set(name, handler); } });
        const cwd = tmpdir();
        const owned = nextRunId(), sibling = nextRunId();
        try {
            for (const [id, sessionId] of [[owned, "exiting"], [sibling, "other"]]) {
                writeMeta({ id, status: "running", pid: DEAD_PID, spawnPid: process.pid, cwd,
                    callbackOrigin: { cwd, sessionId }, promptPreview: id, startedAt: Date.now(),
                    logPath: join(runDir(id), "output.log"), sessionId: id });
            }
            await handlers.get("session_shutdown")({ reason: "quit" }, { cwd, hasUI: false,
                sessionManager: { getSessionId: () => "exiting" }, ui: { setWidget() {}, notify() {} } });
            assert.equal(readMeta(owned).supervisionInterruptedReason, "quit");
            assert.equal(readMeta(owned).status, "running");
            assert.equal(readMeta(sibling).supervisionInterruptedAt, undefined);
            assert.equal(readMeta(sibling).status, "running");
        } finally {
            for (const id of [owned, sibling]) rmSync(runDir(id), { recursive: true, force: true });
        }
    });
    for (const reason of ["reload", "quit"]) {
        it(`keeps managed subagents alive across a ${reason} without recording a foreground supervision interruption`, async () => {
            const h = await makeHarness({ cwd: tmpdir(), sessionId: `interrupt-${reason}` });
            let id;
            let pid;
            try {
                ({ id, pid } = await spawnRun(h));
                assert.equal(readMeta(id).status, "running");
                await h.shutdown({ reason });
                const meta = readMeta(id);
                assert.equal(meta.status, "running", `${reason} must not kill current-session delegated work`);
                assert.equal(meta.lifecycleClassification, undefined, "no terminal verdict is recorded");
                assert.equal(meta.supervisionInterruptedAt, undefined, "foreground shutdown does not interrupt server-managed supervision");
                assert.equal(realProcessProbe.pidExists(pid), true, `${reason} must leave the detached child running`);
                assert.equal(h.notes.filter(n => n.level === "warning").length, 0, "foreground shutdown does not report a managed worker as unsupervised");
                await reapRun({ id, pid });
            } finally {
                if (pid) killProcessTree(pid, "SIGKILL");
                if (id) rmSync(runDir(id), { recursive: true, force: true });
                await h.shutdown({ reason });
            }
        });
    }

    it("does not touch same-parent runs from a different foreground session", async () => {
        const cwd = tmpdir();
        const h = await makeHarness({ cwd, sessionId: "session-b" });
        let id;
        let pid;
        try {
            ({ id, pid } = await spawnRun(h));
            const launched = readMeta(id);
            writeMeta({ ...launched, callbackOrigin: { cwd, sessionId: "session-a" } });
            await h.shutdown({ reason: "reload" });
            const meta = readMeta(id);
            assert.equal(meta.status, "running", "other-session run must stay running");
            assert.equal(meta.supervisionInterruptedAt, undefined, "another session's run is not this session's to interrupt");
            assert.equal(realProcessProbe.pidExists(pid), true, "other-session child must not be killed");
            assert.equal(h.notes.filter((n) => n.level === "warning").length, 0, "no warning about someone else's run");
        } finally {
            if (pid) killProcessTree(pid, "SIGKILL");
            if (id) rmSync(runDir(id), { recursive: true, force: true });
            await h.shutdown({ reason: "reload" });
        }
    });

    it("does not signal the foreground process when corrupt metadata points at itself", async () => {
        const cwd = tmpdir();
        const h = await makeHarness({ cwd, sessionId: "self-pid-guard" });
        const id = nextRunId();
        try {
            writeMeta({
                id,
                status: "running",
                pid: process.pid,
                pgid: process.pid,
                spawnPid: process.pid,
                cwd,
                callbackOrigin: { cwd, sessionId: "self-pid-guard" },
                promptPreview: "self pid guard",
                startedAt: Date.now(),
                logPath: join(runDir(id), "output.log"),
                sessionId: id,
            });
            await h.shutdown({ reason: "quit" });
            const meta = readMeta(id);
            assert.equal(meta.status, "running", "self-referential metadata must be left untouched");
            assert.equal(meta.supervisionInterruptedAt, undefined, "no interruption record for the foreground process");
        } finally {
            rmSync(runDir(id), { recursive: true, force: true });
            await h.shutdown({ reason: "quit" });
        }
    });
});

/**
 * #625 handoff after a reload/restart: the instance that held the child's exit
 * observer is gone. A finished child's own coherent log is then the only exit
 * evidence, and supervision must not record that work `lost`.
 */
describe("interrupted supervision handoff (#625)", () => {
    const seedInterruptedRun = ({ coherent, interrupted = true }) => {
        const id = nextRunId();
        dirOnly.push(id);
        mkdirSync(runDir(id), { recursive: true });
        const events = [
            { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "interrupted answer" }] } },
        ];
        if (coherent) {
            events.push({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "interrupted answer" }] }] });
        }
        writeFileSync(join(runDir(id), "output.log"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
        writeMeta({
            id, status: "running", pid: DEAD_PID, pgid: DEAD_PID, pidStartTime: "dead-token",
            spawnPid: process.pid, cwd: tmpdir(), promptPreview: "interrupted",
            startedAt: Date.now(), logPath: join(runDir(id), "output.log"), sessionId: id,
            ...(interrupted ? { supervisionInterruptedAt: Date.now() - 1_000, supervisionInterruptedReason: "reload" } : {}),
        });
        return id;
    };

    it("finalizes interrupted work from its own log and keeps other verdicts unchanged", async () => {
        await withFakeClock(async () => {
            const h = await makeHarness({ cwd: tmpdir(), sessionId: "interrupt-handoff" });
            const recovered = seedInterruptedRun({ coherent: true });
            const unfinished = seedInterruptedRun({ coherent: false });
            const neverInterrupted = seedInterruptedRun({ coherent: true, interrupted: false });
            try {
                await h.handlers.get("session_start")({ reason: "reload" }, h.ctx);

                const completed = readMeta(recovered);
                assert.equal(completed.status, "completed", "a finished interrupted child is recovered from its log, not reported lost");
                assert.equal(completed.lifecycleClassification, "complete");
                assert.equal(completed.exitCode, null, "no exit code is invented after the observer is gone");
                assert.equal(typeof completed.completionCallbackPendingAt, "number", "the completion is handed off");
                assert.equal(completed.supervisionInterruptedReason, "reload", "the interruption record is kept as history");

                // No coherent terminal evidence: the existing reconciliation verdict stands.
                mock.timers.tick(HEALTH_TICK_MS);
                assert.equal(readMeta(unfinished).status, "lost");
                // Runs without the interruption marker keep today's behavior exactly.
                assert.equal(readMeta(neverInterrupted).status, "lost");
            } finally {
                await h.shutdown({ reason: "reload" });
            }
        });
    });

    /**
     * A full process restart is the second half of #625: the old pi is gone, so
     * the record is foreign to this process and its parent is provably dead.
     * Nothing can adopt it silently, but an explicit interruption record must
     * still recover a finished child from its own log instead of `lost`.
     */
    const seedRestartRun = ({ coherent = true, interrupted = true, originSession } = {}) => {
        const id = nextRunId();
        dirOnly.push(id);
        mkdirSync(runDir(id), { recursive: true });
        const events = [
            { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "restart-survives answer" }] } },
        ];
        if (coherent) {
            events.push({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "restart-survives answer" }] }] });
        }
        writeFileSync(join(runDir(id), "output.log"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
        writeMeta({
            id, status: "running", pid: DEAD_PID, pgid: DEAD_PID, pidStartTime: "dead-token",
            // The spawning pi exited: a different process (this test) owns the session now.
            spawnPid: DEAD_PID, spawnPidStartTime: "dead-token",
            cwd: tmpdir(), promptPreview: "restarted", startedAt: Date.now() - 5_000,
            logPath: join(runDir(id), "output.log"), sessionId: `${id}-child`, callback: true,
            ...(originSession ? { callbackOrigin: { cwd: tmpdir(), sessionId: originSession } } : {}),
            ...(interrupted ? { supervisionInterruptedAt: Date.now() - 3_000, supervisionInterruptedReason: "quit" } : {}),
        });
        return id;
    };

    it("a full restart recovers a dead parent's interrupted run and completes its own conversation once", async () => {
        const h = await makeHarness({ cwd: tmpdir(), sessionId: "resumed-conversation" });
        const id = seedRestartRun({ originSession: "resumed-conversation" });
        try {
            await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
            const meta = readMeta(id);
            assert.equal(meta.status, "completed", "a finished child left by a dead parent is recovered, not reported lost");
            assert.equal(meta.lifecycleClassification, "complete");
            assert.equal(meta.exitCode, null, "no exit code is invented after the observer is gone");
            assert.equal(meta.supervisionInterruptedReason, "quit", "the interruption record is kept as history");

            await h.recipient.flush();
            const completions = h.sent.filter((entry) => entry.message.customType === "background-completion-batch");
            assert.equal(completions.length, 1, "the resumed conversation gets exactly one completion");
            assert.match(completions[0].message.content, new RegExp(id));
            assert.ok(readMeta(id).completionCallbackSentAt > 0);
        } finally {
            await h.shutdown({ reason: "quit" });
        }
    });

    it("an automatic continuation retains its callback until the captured parent branch returns", async () => {
        const h = await makeHarness({ cwd: tmpdir(), sessionId: "assignment-parent" });
        const id = seedRestartRun({ originSession: "assignment-parent" });
        const meta = readMeta(id);
        writeMeta({ ...meta, operations: {
            version: 1, bridgeRunId: id, conversationId: meta.sessionId,
            authorityReference: "captured-authority", branchId: "captured-branch",
            resumeLaunchToken: "published-token",
            policy: { version: 1, sandbox: null, tools: [], clean: false, deadlineAt: null }, tools: [],
        } });
        const branch = await h.recipient.captureBranch();
        const current = readMeta(id);
        writeMeta({ ...current, operations: { ...current.operations, branchId: branch } });
        const deliveries = () => h.sent.filter((entry) => entry.message.customType === "background-completion-batch");
        try {
            await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
            await h.recipient.flush();
            assert.equal(readMeta(id).status, "completed");
            assert.equal(deliveries().length, 0);
            assert.equal(readMeta(id).completionCallbackSentAt, undefined);
            await h.recipient.branch(branch);
            await h.handlers.get("session_start")({ reason: "resume" }, h.ctx);
            await h.recipient.flush();
            assert.equal(deliveries().length, 1);
            assert.equal(readMeta(id).callbackOrigin.sessionId, "assignment-parent");
        } finally {
            await h.shutdown({ reason: "quit" });
        }
    });

    it("a restart in a different conversation records the truth but never consumes the dead parent's owed callback", async () => {
        const h = await makeHarness({ cwd: tmpdir(), sessionId: "different-conversation" });
        const id = seedRestartRun({ originSession: "resumed-conversation" });
        try {
            await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
            assert.equal(readMeta(id).status, "completed", "the on-disk result is recorded truthfully");
            await h.recipient.flush();
            const meta = readMeta(id);
            assert.equal(meta.completionCallbackSentAt, undefined);
            assert.equal(h.sent.filter((entry) => entry.message.customType === "background-completion-batch").length, 0,
                "an unrelated session never receives the dead parent's completion");
            assert.equal(meta.completionCallbackSuppressedAt, undefined,
                "an unrelated session must not permanently consume the obligation");
            assert.equal(typeof meta.completionCallbackPendingAt, "number",
                "the owed completion stays pending for the conversation that owns it");
        } finally {
            await h.shutdown({ reason: "quit" });
        }
    });

    it("the rightful conversation recovers its owed completion exactly once when it returns after an unrelated session", async () => {
        // The coordinator's counterexample: origin A dies with work in flight, an
        // unrelated B opens first, then A resumes. B must never receive A's
        // completion, and B must not consume A's obligation either.
        const b = await makeHarness({ cwd: tmpdir(), sessionId: "unrelated-B" });
        const id = seedRestartRun({ originSession: "origin-A" });
        try {
            await b.handlers.get("session_start")({ reason: "startup" }, b.ctx);
            await b.recipient.flush();
            const afterB = readMeta(id);
            assert.equal(afterB.status, "completed");
            assert.equal(afterB.completionCallbackSentAt, undefined);
            assert.equal(afterB.completionCallbackSuppressedAt, undefined, "B leaves the obligation pending");
            assert.equal(b.sent.filter((entry) => entry.message.customType === "background-completion-batch").length, 0);
            await b.shutdown({ reason: "quit" });

            const a = await makeHarness({ cwd: tmpdir(), sessionId: "origin-A" });
            try {
                await a.handlers.get("session_start")({ reason: "startup" }, a.ctx);
                await a.recipient.flush();
                const delivered = () => a.sent.filter((entry) =>
                    entry.message.customType === "background-completion-batch" && String(entry.message.content).includes(id));
                assert.equal(delivered().length, 1, "resumed origin A must recover its owed completion after B opened first");
                assert.ok(readMeta(id).completionCallbackSentAt > 0);
                assert.equal(readMeta(id).completionCallbackSuppressedAt, undefined);

                // Returning twice is still once: the receipt is durable.
                await a.handlers.get("session_start")({ reason: "startup" }, a.ctx);
                await a.recipient.flush();
                assert.equal(delivered().length, 1, "a second session_start must not re-deliver");
            } finally {
                await a.shutdown({ reason: "quit" });
            }
            assert.equal(b.sent.filter((entry) => entry.message.customType === "background-completion-batch").length, 0,
                "B still never received it");
        } finally {
            if (b) await b.shutdown({ reason: "quit" });
        }
    });

    it("a live foreign parent keeps ownership of its terminal callback", async () => {
        // R3: recovery must not take a live pi's terminal callback just because the
        // record is interrupted, terminal and addressed to the resumed conversation.
        // The defining state is a foreign parent process that is still alive —
        // process.ppid here — with its own start token recorded.
        const parentToken = processStartToken(process.ppid);
        assert.equal(process.kill(process.ppid, 0), true, "the foreign parent is alive");
        const h = await makeHarness({ cwd: tmpdir(), sessionId: "origin-A" });
        const id = seedRestartRun({ originSession: "origin-A" });
        writeMeta({
            ...readMeta(id), status: "completed", endedAt: Date.now(), exitCode: null,
            spawnPid: process.ppid, spawnPidStartTime: parentToken,
            completionCallbackPendingAt: Date.now() - 2_000,
        });
        try {
            await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
            await h.recipient.flush();
            const meta = readMeta(id);
            assert.equal(h.sent.filter((entry) =>
                entry.message.customType === "background-completion-batch" && String(entry.message.content).includes(id)).length, 0,
                "a live foreign parent retains ownership: no takeover");
            assert.equal(meta.completionCallbackSentAt, undefined, "no receipt is written for a live foreign parent");
            assert.equal(meta.completionCallbackSuppressedAt, undefined, "the live owner's obligation is not consumed either");
            assert.equal(typeof meta.completionCallbackPendingAt, "number", "the live parent's pending marker is untouched");
        } finally {
            await h.shutdown({ reason: "quit" });
        }
    });

    it("a failed handoff to the rightful conversation is retried when that conversation restarts", async () => {
        // DEV-226 criterion 5: a persisted source of truth recovers missing
        // notifications. The owed marker is only consumed by a successful
        // delivery, so a failed send is retried by the next session of the same
        // conversation — not by an unrelated one.
        const id = seedRestartRun({ originSession: "origin-A" });
        let failOnce = true;
        const first = await makeHarness({ cwd: tmpdir(), sessionId: "origin-A", sendMessage(message, options, sent) {
            if (message.customType === "background-completion-batch" && failOnce) {
                failOnce = false;
                throw new Error("simulated handoff failure");
            }
            sent.push({ message, options });
        } });
        try {
            await first.handlers.get("session_start")({ reason: "startup" }, first.ctx);
            assert.equal(await first.recipient.flush(), false, "the failed handoff is not marked delivered");
            const owed = readMeta(id);
            assert.equal(owed.completionCallbackSentAt, undefined);
            assert.equal(owed.completionCallbackSuppressedAt, undefined, "failure keeps the obligation recoverable");
        } finally {
            await first.shutdown({ reason: "quit" });
        }
        assert.equal(first.sent.filter((entry) => entry.message.customType === "background-completion-batch").length, 0);

        const second = await makeHarness({ cwd: tmpdir(), sessionId: "origin-A" });
        try {
            await second.handlers.get("session_start")({ reason: "startup" }, second.ctx);
            await second.recipient.flush();
            const delivered = second.sent.filter((entry) =>
                entry.message.customType === "background-completion-batch" && String(entry.message.content).includes(id));
            assert.equal(delivered.length, 1, "the restarted conversation recovers the retried completion");
            assert.ok(readMeta(id).completionCallbackSentAt > 0);
        } finally {
            await second.shutdown({ reason: "quit" });
        }
    });

    it("a restart supervises a dead parent's live child and only recovers it once it has finished", async () => {
        await withFakeClock(async () => {
            const h = await makeHarness({ cwd: tmpdir(), sessionId: "live-writer" });
            let run;
            try {
                run = await spawnRun(h);
                // Same durable interruption record, but the child (writer) is alive:
                // process evidence, not the log, decides.
                writeMeta({
                    ...readMeta(run.id), management: undefined, spawnPid: DEAD_PID, spawnPidStartTime: "dead-token",
                    supervisionInterruptedAt: Date.now() - 3_000, supervisionInterruptedReason: "quit",
                });
                await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
                assert.equal(readMeta(run.id).status, "running", "a live child is never finalized from a partial log");
                assert.equal(readMeta(run.id).lifecycleClassification, undefined);
                assert.equal(realProcessProbe.pidExists(run.pid), true);
                // The foreign interruption keeps this process supervising it,
                // even though the owner-gated monitor would ignore it.
                assert.equal(isHealthTickerActive(), true, "an interrupted foreign run is still supervised");

                // The child finishes while the restarted session is up: its own
                // coherent log is then the exit evidence, with no observer around.
                appendFileSync(join(runDir(run.id), "output.log"),
                    JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "finished after restart" }] }] }) + "\n");
                killProcessTree(run.pid, "SIGKILL");
                assert.equal(await waitFor(() => !realProcessProbe.pidExists(run.pid), { timeoutMs: 2_000 }), true);
                mock.timers.tick(HEALTH_TICK_MS);
                await new Promise((resolve) => setImmediate(resolve));
                const recovered = readMeta(run.id);
                assert.equal(recovered.status, "completed", `supervision recovered ${recovered.status}`);
                assert.equal(recovered.lifecycleClassification, "complete");
                assert.equal(recovered.exitCode, null, "no exit code is invented for a child nobody observed");
            } finally {
                if (run) await reapRun(run);
                await h.shutdown({ reason: "quit" });
            }
        });
    });

    it("a hard-killed parent without an interruption record is not silently promoted to completed", async () => {
        const h = await makeHarness({ cwd: tmpdir(), sessionId: "hard-crash" });
        const id = seedRestartRun({ interrupted: false, coherent: true });
        try {
            await h.handlers.get("session_start")({ reason: "startup" }, h.ctx);
            assert.equal(readMeta(id).status, "lost", "no interruption record means no recovery claim");
            assert.equal(readMeta(id).lifecycleClassification, undefined);
        } finally {
            await h.shutdown({ reason: "quit" });
        }
    });
});

describe("AC9 — health ticker production lifecycle (fake clock)", () => {
    const fixture = () => {
        const id = nextRunId();
        dirOnly.push(id);
        return {
            // Old metadata (no pgid / start token): conservative lost detection.
            id, status: "running", pid: DEAD_PID, spawnPid: process.pid, cwd: tmpdir(),
            promptPreview: "p", startedAt: Date.now(), logPath: join(runDir(id), "output.log"),
            sessionId: id,
        };
    };

    it("starts on session_start, persists scheduled transitions, and self-stops when idle", async () => {
        await withFakeClock(async () => {
            const h = await makeHarness();
            try {
                const a = fixture();
                const b = fixture();
                writeMeta(a);
                writeMeta(b);

                assert.equal(isHealthTickerActive(), false, "no ticker before monitored work appears");
                await h.handlers.get("session_start")({}, h.ctx);
                assert.equal(isHealthTickerActive(), true, "session_start starts the ticker for monitored work");
                assert.equal(readMeta(a.id).probeMisses, undefined, "no reconciliation before the first scheduled tick");

                mock.timers.tick(HEALTH_TICK_MS);
                assert.equal(readMeta(a.id).probeMisses, 1, "tick 1 persists the old-metadata miss");
                assert.equal(readMeta(b.id).probeMisses, 1);
                assert.equal(readMeta(a.id).status, "running", "old metadata is not lost on first suspicion");

                for (let i = 1; i < OLD_METADATA_LOST_CONFIRM_TICKS; i++) mock.timers.tick(HEALTH_TICK_MS);
                assert.equal(readMeta(a.id).status, "lost", "the confirming tick persists terminal lost");
                assert.equal(readMeta(b.id).status, "lost");
                assert.ok(readMeta(a.id).lostAt > 0);
                assert.ok(readMeta(a.id).endedAt > 0);
                assert.equal(h.notes.filter((n) => n.level === "warning").length, 2, "each lost transition notifies once");

                assert.equal(isHealthTickerActive(), false, "ticker self-stops after the last monitored run went terminal");
            } finally {
                await h.shutdown();
            }
        });
    });
});

describe("abandoned records through session startup", () => {
    it("adopts dead-parent work silently, leaves live parents alone, and does not sweep on health ticks", async () => {
        await withFakeClock(async () => {
            const h = await makeHarness();
            const seeded = [];
            const seed = (spawnPid, status = "running") => {
                const id = nextRunId();
                dirOnly.push(id);
                seeded.push(id);
                writeMeta({ id, status, pid: DEAD_PID, pgid: DEAD_PID, pidStartTime: "gone",
                    spawnPid, cwd: h.ctx.cwd, promptPreview: "abandoned",
                    startedAt: Date.now(), logPath: join(runDir(id), "output.log"), sessionId: id });
                return id;
            };
            try {
                const abandoned = seed(DEAD_PID);
                const liveParent = seed(process.ppid);
                await h.handlers.get("session_start")({}, h.ctx);
                assert.equal(readMeta(abandoned).status, "lost");
                assert.ok(readMeta(abandoned).adoptedFromLostParentAt > 0);
                assert.equal(readMeta(liveParent).status, "running");
                assert.equal(readMeta(liveParent).adoptedFromLostParentAt, undefined);
                assert.equal(isHealthTickerActive(), false, "adoption never keeps monitoring alive");
                assert.deepEqual(h.sent, []);
                assert.deepEqual(h.notes, []);

                // Keep the ticker genuinely active while a NEW foreign record appears.
                const owned = seed(process.pid, "orphaned");
                writeMeta({ ...readMeta(owned), pid: process.pid, pgid: undefined, pidStartTime: undefined, callback: false });
                await h.handlers.get("session_start")({}, h.ctx);
                assert.equal(isHealthTickerActive(), true);
                const later = seed(DEAD_PID);
                mock.timers.tick(HEALTH_TICK_MS);
                assert.equal(readMeta(later).status, "running", "periodic tick must not adopt foreign work");
                assert.equal(readMeta(later).adoptedFromLostParentAt, undefined);
            } finally {
                for (const id of seeded) rmSync(runDir(id), { recursive: true, force: true });
                await h.shutdown();
            }
        });
    });
});

describe("completion callback batching", () => {
    // @covers subagent.completion-callback
    // @level integration
    // @fails-without-fix subagent.completion-callback
    it("#409 holds time-separated real child exits while busy and batches them when settled, keeping callback:false silent", async () => {
        const previousWindow = process.env.PI_BETTER_CALLBACK_BATCH_MS;
        process.env.PI_BETTER_CALLBACK_BATCH_MS = "5000";
        const h = await makeHarness({ cwd: tmpdir(), sessionId: "completion-batch" });
        let idle = false;
        h.ctx.isIdle = () => idle;
        let runs = [];
        try {
            await h.handlers.get("session_start")({}, h.ctx);
            await h.recipient.busy();
            const first = await spawnRun(h, { name: "first", callback: true });
            const second = await spawnRun(h, { name: "second", callback: true });
            const quiet = await spawnRun(h, { name: "quiet", callback: false });
            runs = [first, second, quiet];

            const batcher = h.recipient;
            killProcessTree(first.pid, "SIGKILL");
            assert.equal(await waitFor(async () => (await batcher.pendingCount()) === 1), true);
            assert.equal(await batcher.flush(), false, "first completion stays in the harness while busy");
            assert.equal(readMeta(first.id).completionCallbackSentAt, undefined);
            for (const run of [second, quiet]) killProcessTree(run.pid, "SIGKILL");
            const terminal = await waitFor(async () => {
                const metas = runs.map((run) => readMeta(run.id));
                return metas.every((meta) => meta && meta.status !== "running" && meta.status !== "orphaned")
                    && (await batcher.pendingCount()) === 2;
            });
            assert.equal(terminal, true, "two callback-enabled terminal runs enter the shared batch");
            assert.equal(await batcher.flush(), false, "foreground run still blocks both completions");
            assert.equal(h.sent.length, 0);

            idle = true;
            await h.recipient.settle();
            assert.equal(h.sent.length, 0, "settled handler only schedules delivery");

            assert.equal(await batcher.flush(), true);
            const completionMessages = h.sent.filter((entry) => entry.message.customType === "background-completion-batch");
            assert.equal(completionMessages.length, 1);
            const content = completionMessages[0].message.content;
            assert.match(content, /2 background completions are ready/);
            assert.match(content, new RegExp(first.id));
            assert.match(content, new RegExp(second.id));
            assert.doesNotMatch(content, new RegExp(quiet.id));
            assert.match(content, /subagent_result/);
            assert.doesNotMatch(content, /lifecycle test task|--- result ---/);
            assert.ok(readMeta(first.id).completionCallbackSentAt > 0);
            assert.ok(readMeta(second.id).completionCallbackSentAt > 0);
            assert.equal(readMeta(quiet.id).completionCallbackSentAt, undefined);
            assert.equal(readMeta(quiet.id).completionCallbackPendingAt, undefined);
        } finally {
            for (const run of runs) rmSync(runDir(run.id), { recursive: true, force: true });
            await h.shutdown();
            if (previousWindow === undefined) delete process.env.PI_BETTER_CALLBACK_BATCH_MS;
            else process.env.PI_BETTER_CALLBACK_BATCH_MS = previousWindow;
        }
    });

    // @covers subagent.completion-callback
    // @level integration
    // @fails-without-fix subagent.completion-callback
    it("recovers durable pending callbacks after reload and retries a failed aggregate without early markers", async () => {
        let failNext = true;
        const h = await makeHarness({
            cwd: tmpdir(),
            sessionId: "session-b",
            sendMessage(message, options, sent) {
                if (message.customType === "background-completion-batch" && failNext) {
                    failNext = false;
                    throw new Error("simulated aggregate handoff failure");
                }
                sent.push({ message, options });
            },
        });
        const now = Date.now();
        const ids = [nextRunId(), nextRunId(), nextRunId()];
        for (const id of ids) dirOnly.push(id);
        const base = {
            status: "completed",
            pid: DEAD_PID,
            spawnPid: DEAD_PID,
            cwd: h.ctx.cwd,
            supervisionInterruptedAt: now - 2000,
            promptPreview: "durable callback recovery",
            startedAt: now - 2_000,
            endedAt: now - 1_000,
            exitCode: 0,
            logPath: "",
            sessionId: "child-session",
            callback: true,
            completionCallbackPendingAt: now - 1_000,
        };
        try {
            writeMeta({ ...base, id: ids[0], name: "active-a", logPath: join(runDir(ids[0]), "output.log"), callbackOrigin: { cwd: h.ctx.cwd, sessionId: "session-b" } });
            writeMeta({ ...base, id: ids[1], name: "active-b", logPath: join(runDir(ids[1]), "output.log"), callbackOrigin: { cwd: h.ctx.cwd, sessionId: "session-b" } });
            writeMeta({ ...base, id: ids[2], name: "foreign", logPath: join(runDir(ids[2]), "output.log"), callbackOrigin: { cwd: h.ctx.cwd, sessionId: "session-a" } });

            await h.handlers.get("session_start")({}, h.ctx);
            const batcher = h.recipient;
            await waitFor(async () => (await batcher.pendingCount()) === 2);
            assert.equal(await batcher.pendingCount(), 2, "shared query recovers only the exact recipient obligations");

            assert.equal(await batcher.flush(), false);
            assert.equal(readMeta(ids[0]).completionCallbackSentAt, undefined);
            assert.equal(readMeta(ids[1]).completionCallbackSentAt, undefined);
            assert.equal(readMeta(ids[2]).completionCallbackSentAt, undefined);
            assert.equal(readMeta(ids[2]).completionCallbackSuppressedAt, undefined, "foreign obligation remains available for its own recipient");

            assert.equal(await batcher.flush(), true);
            const messages = h.sent.filter((entry) => entry.message.customType === "background-completion-batch");
            assert.equal(messages.length, 1);
            assert.match(messages[0].message.content, new RegExp(ids[0]));
            assert.match(messages[0].message.content, new RegExp(ids[1]));
            assert.doesNotMatch(messages[0].message.content, new RegExp(ids[2]));
            assert.ok(readMeta(ids[0]).completionCallbackSentAt > 0);
            assert.ok(readMeta(ids[1]).completionCallbackSentAt > 0);
        } finally {
            await h.shutdown();
        }
    });
    it("marks terminal incidents only after the completion batch succeeds", async () => {
        let failOnce = true;
        const h = await makeHarness({ sendMessage(message, options, sent) {
            if (message.customType === "background-completion-batch" && failOnce) {
                failOnce = false;
                throw new Error("simulated failure");
            }
            sent.push({ message, options });
        } });
        const id = nextRunId();
        dirOnly.push(id);
        try {
            writeMeta({ id, status: "completed", pid: DEAD_PID, spawnPid: DEAD_PID, supervisionInterruptedAt: Date.now() - 1000, cwd: h.ctx.cwd,
                callbackOrigin: { cwd: h.ctx.cwd, sessionId: "test-session" },
                promptPreview: "terminal failure", startedAt: Date.now() - 1_000, endedAt: Date.now(), exitCode: 0,
                logPath: join(runDir(id), "output.log"), sessionId: id, callback: true,
                completionCallbackPendingAt: Date.now() });
            writeFileSync(join(runDir(id), "output.log"), JSON.stringify({ type: "agent_end", messages: [] }) + "\n");
            observeFailures(failurePath(id), [{ id: "tool:failed", operation: "npm-test", kind: "failure", summary: "tests failed" }]);
            await h.handlers.get("session_start")({}, h.ctx);
            const batcher = h.recipient;
            assert.equal(await batcher.flush(), false);
            assert.equal(readMeta(id).completionCallbackSentAt, undefined);
            assert.deepEqual(pendingFailureAttention(readRunFailures(id), Date.now(), { terminal: true })?.incidents, ["tool:failed"]);
            assert.equal(await batcher.flush(), true);
            assert.ok(readMeta(id).completionCallbackSentAt > 0);
            assert.equal(pendingFailureAttention(readRunFailures(id), Date.now(), { terminal: true }), undefined);
            await h.handlers.get("session_start")({}, h.ctx);
            assert.equal(await batcher.pendingCount(), 0);
            assert.equal(h.sent.filter((x) => x.message.customType === "background-completion-batch").length, 1);
            assert.match(h.sent.find((x) => x.message.customType === "background-completion-batch").message.content, /status=completed; action required/);
            assert.equal(h.sent.filter((x) => x.message.customType === "subagent-failure").length, 0);
        } finally { await h.shutdown(); }
    });
});

describe("terminal exit evidence supersedes provisional health reconciliation", () => {
    it("preserves a completed assignment when its process disappears before the exit observer runs", async () => {
        const workspace = mkdtempSync(join(tmpdir(), "assignment-exit-"));
        const { recordAssignmentReport } = await import("../assignment-report.ts");
        const { registerAssignmentAttempt, readOutcome } = await import("../assignment-outcomes.ts");
        const message = { role: "assistant", content: [{ type: "text", text: "done" }] };
        const end = JSON.stringify({ type: "agent_end", messages: [message] });
        writeFakePi(`#!/bin/sh\nwhile [ ! -e finish ]; do sleep 0.1; done\nprintf '%s\\n' '${end}'\n`);
        try {
            await withFakeClock(async () => {
                const h = await makeHarness({ cwd: workspace });
                try {
                    const { id } = await spawnRun(h, { cwd: workspace });
                    const assignment = { version: 1, assignmentId: id,
                        owner: { kind: "worker-conversation", sessionId: id, workspace, branchId: null, goalId: null },
                        recipient: { kind: "parent-session", sessionId: "test-session", workspace, branchId: null, goalId: null } };
                    registerAssignmentAttempt(assignment, id);
                    writeMeta({ ...readMeta(id), assignment });
                    writeFileSync(join(workspace, "work.txt"), "verified");
                    recordAssignmentReport(id, { status: "complete", reason: "work verified",
                        evidence: [{ path: "work.txt", explanation: "verified output" }] }, () => readMeta(id));
                    // The kernel can see the process exit before Node dispatches close.
                    writeMeta({ ...readMeta(id), pid: DEAD_PID, pgid: DEAD_PID, pidStartTime: "gone-token" });
                    mock.timers.tick(HEALTH_TICK_MS);
                    writeFileSync(join(workspace, "finish"), "");
                    await ownedExits.get(id).completion;
                    assert.equal(readMeta(id).exitCode, 0);
                    assert.equal(readOutcome(readMeta(id))?.outcome, "succeeded");
                } finally {
                    await h.shutdown();
                }
            });
        } finally {
            writeFakePi(SLEEP_SCRIPT);
            rmSync(workspace, { recursive: true, force: true });
        }
    });

    it("a health tick's provisional lost is superseded by the child's real exit", async () => {
        await withFakeClock(async () => {
            const h = await makeHarness();
            setIdentityProbeForTests(fakeSpawnIdentityProbe());
            try {
                const { id, pid } = await spawnRun(h);
                // Deterministically construct the race state: the health tick's
                // probe view of an exited child (recorded pid + group both gone)
                // while the close handler has not run yet.
                const meta = readMeta(id);
                writeMeta({ ...meta, pid: DEAD_PID, pgid: DEAD_PID, pidStartTime: "gone-token" });
                mock.timers.tick(HEALTH_TICK_MS);
                assert.equal(readMeta(id).status, "lost", "health tick persists provisional lost first");

                killProcessTree(pid, "SIGKILL"); // the REAL child now exits
                // lifecycle.ts may classify a signal exit without stream end as
                // incomplete/failed rather than completed — either is a real
                // terminal supersession of provisional lost.
                const final = await waitFor(() => {
                    const m = readMeta(id);
                    return (m.status === "completed" || m.status === "failed") ? m : undefined;
                });
                assert.ok(final, "coherent child exit must supersede the provisional lost write");
                assert.notEqual(final.status, "lost", "provisional lost must not remain");
                assert.ok("exitCode" in final, "the real exit code is recorded");
                assert.equal(await h.recipient.flush(), true);
                try {
                    assert.ok(
                        h.sent.some((s) => s.message.customType === "background-completion-batch" && s.message.content.includes(id)),
                        "the superseding completion remains present in the aggregate callback",
                    );
                } catch (error) {
                    let recipient;
                    try {
                        const state = await h.recipient.diagnostics(id);
                        recipient = { status: state.observation?.status, reason: state.observation?.reason,
                            seq: state.observation?.seq, rowStatus: state.observation?.row?.meta?.status,
                            pendingBatch: state.pendingBatch, trace: state.trace, unavailable: state.unavailable };
                    } catch (diagnosticError) { recipient = { diagnosticError: String(diagnosticError) }; }
                    const current = readMeta(id);
                    console.error("Superseding terminal callback failure:", JSON.stringify({
                        final: { status: final.status, exitCode: final.exitCode },
                        current: { status: current?.status, pending: current?.completionCallbackPendingAt,
                            sent: current?.completionCallbackSentAt, suppressed: current?.completionCallbackSuppressedAt },
                        recipient, sent: h.sent.slice(-8).map(s => ({ customType: s.message.customType,
                            containsRun: s.message.content.includes(id) })),
                    }));
                    throw error;
                }
            } finally {
                setIdentityProbeForTests(undefined);
                await h.shutdown();
            }
        });
    });

    it("a health tick's provisional orphaned is superseded by a real non-zero exit", async () => {
        writeFakePi(TRAP_FAIL_SCRIPT);
        await withFakeClock(async () => {
            const h = await makeHarness();
            setIdentityProbeForTests(fakeSpawnIdentityProbe());
            try {
                const { id, pid } = await spawnRun(h);
                // Recorded pid gone but the recorded group (the live child) alive
                // → provisional orphaned; then the child really exits non-zero.
                const meta = readMeta(id);
                writeMeta({ ...meta, pid: DEAD_PID });
                mock.timers.tick(HEALTH_TICK_MS);
                assert.equal(readMeta(id).status, "orphaned", "pid-gone + live recorded group persists orphaned");
                assert.equal(isHealthTickerActive(), true, "orphaned is non-terminal: monitoring continues");

                // Signal only after the trap is installed (log sentinel).
                const ready = await waitFor(() => {
                    try { return readFileSync(meta.logPath, "utf-8").includes("ready"); } catch { return false; }
                });
                assert.ok(ready, "child installed its USR1 trap");
                process.kill(pid, "SIGUSR1"); // trap exits the child with code 3
                const final = await waitFor(() => {
                    const m = readMeta(id);
                    return m.status === "failed" ? m : undefined;
                });
                assert.ok(final, "coherent non-zero exit must supersede the provisional orphaned write");
                assert.equal(final.exitCode, 3, "the real exit code wins");
            } finally {
                setIdentityProbeForTests(undefined);
                await h.shutdown();
                assert.equal(isHealthTickerActive(), false, "session_shutdown stops the ticker");
                writeFakePi(SLEEP_SCRIPT);
            }
        });
    });
});

/**
 * AC7/AC8 — outcome evidence through the registered tools, not helper tables.
 * Metadata is written directly (status already reconciled); the assertion is
 * the tool response shape the coordinator actually sees.
 */
describe("AC7/AC8 — subagent_result and default list outcomes for orphaned/lost", () => {
    function toolText(res) {
        return res.content.map((c) => c.text).join("");
    }

    function writeFixtureMeta({ status, artifactLine }) {
        const id = nextRunId();
        dirOnly.push(id);
        const logPath = join(runDir(id), "output.log");
        const meta = {
            id,
            status,
            pid: DEAD_PID,
            spawnPid: process.pid,
            cwd: tmpdir(),
            promptPreview: `${status} fixture`,
            // Newer than every earlier fixture in this file so the folder-scoped
            // default page leads with the run under test.
            startedAt: Date.now() + 60_000,
            logPath,
            sessionId: id,
            // Real launches record the foreground origin; tools default to it.
            callbackOrigin: { cwd: tmpdir(), sessionId: "test-session" },
            pgid: DEAD_PID,
            pidStartTime: "gone-token",
        };
        if (status === "orphaned") meta.orphanedAt = Date.now() - 30_000;
        if (status === "lost") {
            meta.lostAt = Date.now() - 10_000;
            meta.endedAt = meta.lostAt;
        }
        writeMeta(meta);
        writeFileSync(logPath, artifactLine + "\n");
        return meta;
    }

    it("subagent_result returns non-final diagnostic plus best-current artifacts for orphaned metadata", async () => {
        const h = await makeHarness();
        try {
            const artifact = "still-running-group-output";
            const meta = writeFixtureMeta({
                status: "orphaned",
                artifactLine: artifact,
            });
            const res = await h.tools.get("subagent_result").execute("tc", { id: meta.id }, undefined, undefined, h.ctx);
            const out = toolText(res);
            assert.match(out, /orphaned/i, `must name orphaned status:\n${out}`);
            assert.match(out, /no final result/i, `must refuse a final result:\n${out}`);
            assert.match(out, /best-current parsed output/i, `must label best-current artifacts:\n${out}`);
            assert.match(out, new RegExp(artifact), `must surface best-current log artifacts:\n${out}`);
            assert.doesNotMatch(out, /\bexit\b/i, `must not present an exit-coded final block:\n${out}`);
            assert.doesNotMatch(out, /Best-available artifacts/i, `orphaned is not the lost terminal path:\n${out}`);
            assert.doesNotMatch(out, /✓ completed/i, `must not pretend normal completion:\n${out}`);
        } finally {
            await h.shutdown();
        }
    });

    it("subagent_result returns terminal lost diagnostics plus available artifacts", async () => {
        const h = await makeHarness();
        try {
            const artifact = "partial-progress-before-loss";
            const meta = writeFixtureMeta({ status: "lost", artifactLine: artifact });
            const res = await h.tools.get("subagent_result").execute("tc", { id: meta.id }, undefined, undefined, h.ctx);
            const out = toolText(res);
            assert.match(out, new RegExp(`\\[${meta.id} · waiting ·`), `lost process evidence must not complete the assignment:\n${out}`);
            assert.equal(res.details.assignment.processStatus, "lost");
            assert.equal(res.details.assignment.termination, "unproven");
            assert.match(out, /Run is lost: no related process remains/i, `must include the lost diagnostic:\n${out}`);
            assert.match(out, /[Bb]est-available/i, `must point at best-available artifacts:\n${out}`);
            assert.match(out, new RegExp(artifact), `must surface available log artifacts:\n${out}`);
        } finally {
            await h.shutdown();
        }
    });

    it("subagent_result does not throw solely because a run is orphaned or lost", async () => {
        const h = await makeHarness();
        try {
            const orphaned = writeFixtureMeta({ status: "orphaned", artifactLine: "o" });
            const lost = writeFixtureMeta({ status: "lost", artifactLine: "l" });
            await assert.doesNotReject(() => h.tools.get("subagent_result").execute("tc", { id: orphaned.id }, undefined, undefined, h.ctx));
            await assert.doesNotReject(() => h.tools.get("subagent_result").execute("tc", { id: lost.id }, undefined, undefined, h.ctx));
        } finally {
            await h.shutdown();
        }
    });

    it("default subagent_list surfaces orphaned as a non-terminal listed status", async () => {
        const h = await makeHarness();
        try {
            const orphaned = writeFixtureMeta({
                status: "orphaned",
                artifactLine: "list-orphaned-artifact",
            });
            const completed = writeFixtureMeta({
                status: "completed",
                artifactLine: "list-completed-artifact",
            });
            // completed fixture also needs endedAt for a sensible row; rewrite.
            writeMeta({ ...readMeta(completed.id), endedAt: Date.now(), exitCode: 0 });

            const res = await waitFor(async () => {
                const result = await h.tools.get("subagent_list").execute("tc", {}, undefined, undefined, h.ctx);
                return toolText(result).includes(orphaned.id) && toolText(result).includes(completed.id) ? result : undefined;
            });
            assert.ok(res, "shared list observes both newly published fixtures");
            const out = toolText(res);
            assert.match(out, new RegExp(`${orphaned.id}[^\n]*\\[waiting\\]`), `default list must show orphaned assignments as waiting:\n${out}`);
            assert.match(out, /Process orphaned; termination unproven/);
            assert.match(out, new RegExp(`${completed.id}[^\n]*\\[completed\\]`), `default list still shows completed runs:\n${out}`);
            // Non-terminal: list is display-only here; result path (above) is the
            // gate that refuses finalization. The list row must not relabel
            // orphaned as a finished status.
            assert.doesNotMatch(
                out,
                new RegExp(`${orphaned.id}[^\n]*\\[(completed|failed|killed|lost|exited)\\]`),
                `orphaned must not be listed under a terminal status:\n${out}`,
            );
        } finally {
            await h.shutdown();
        }
    });
});

describe("registered tools fail closed on unverifiable ownership (#312)", () => {
    function toolText(res) {
        return res.content.map((c) => c.text).join("");
    }

    it("never reads a run without a verified session, and treats legacy no-origin runs as unowned", async () => {
        const h = await makeHarness();
        try {
            const cwd = tmpdir();
            const legacy = nextRunId();
            const own = nextRunId();
            dirOnly.push(legacy, own);
            for (const [id, extra, text] of [[legacy, {}, "LEGACY_EVIDENCE"], [own, { callbackOrigin: { cwd } }, "OWN_SESSIONLESS_EVIDENCE"]]) {
                writeMeta({ id, status: "completed", pid: DEAD_PID, spawnPid: process.pid, cwd, promptPreview: "p",
                    startedAt: Date.now() - 1000, endedAt: Date.now(), exitCode: 0, logPath: join(runDir(id), "output.log"), sessionId: id, ...extra });
                writeFileSync(join(runDir(id), "output.log"), JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text }] }] }) + "\n");
            }
            const unreadable = { ...h.ctx, sessionManager: { getSessionId: () => { throw new Error("offline"); } } };
            const denied = toolText(await h.tools.get("subagent_result").execute("tc", { id: own }, undefined, undefined, unreadable));
            assert.match(denied, /ownership unavailable/);
            assert.doesNotMatch(denied, /OWN_SESSIONLESS_EVIDENCE/);
            const noCtx = toolText(await h.tools.get("subagent_result").execute("tc", { id: own }));
            assert.match(noCtx, /ownership unavailable/, "a registered tool without a host context must not read evidence");

            await h.handlers.get("session_start")({}, { ...h.ctx, sessionManager: { getSessionId: () => undefined } });
            const sessionless = { ...h.ctx, sessionManager: { getSessionId: () => undefined } };
            const legacyText = toolText(await h.tools.get("subagent_result").execute("tc", { id: legacy }, undefined, undefined, sessionless));
            assert.match(legacyText, /ownership unavailable/);
            assert.doesNotMatch(legacyText, /LEGACY_EVIDENCE/);
            const ownText = toolText(await h.tools.get("subagent_result").execute("tc", { id: own }, undefined, undefined, sessionless));
            assert.match(ownText, /OWN_SESSIONLESS_EVIDENCE/);
            const listed = await waitFor(async () => {
                const text = toolText(await h.tools.get("subagent_list").execute("tc", { limit: 100, maxBytes: 4096 }, undefined, undefined, sessionless));
                return text.includes(legacy) && text;
            });
            // List is folder-scoped: the legacy run is discoverable without a
            // session identity, but only as a row. Reading its evidence still
            // needs verified ownership (asserted above).
            assert.ok(listed, "the folder index publishes the legacy run");
            assert.doesNotMatch(listed, /LEGACY_EVIDENCE/);
            assert.doesNotMatch(listed, /OWN_SESSIONLESS_EVIDENCE/);
        } finally {
            await h.shutdown();
        }
    });
});

/**
 * Session isolation for unsolicited coordinator messages. Explicit id-based
 * tools remain global for recovery, but callbacks must only target the
 * foreground session that launched the run.
 *
 * // @covers subagent.callback-session-isolation
 * // @level unit
 */
describe("callback session isolation", () => {
    it("retains completion for its original recipient after the foreground session changes", async () => {
        const cwd = tmpdir();
        const h = await makeHarness({ cwd, sessionId: "session-a" });
        try {
            const originalBranch = await h.recipient.captureBranch();
            await h.recipient.branch(originalBranch);
            h.ctx.sessionManager.getLeafId = () => originalBranch;
            h.ctx.sessionManager.getBranch = () => [{ id: originalBranch }];
            const { id, pid } = await spawnRun(h);
            const launched = readMeta(id);
            const originalOrigin = { cwd, sessionId: "session-a", branchId: originalBranch };
            const originalRecipient = { kind: "parent-session", workspace: cwd, sessionId: "session-a", branchId: originalBranch, goalId: null };
            assert.deepEqual(launched.callbackOrigin, originalOrigin);
            assert.deepEqual(launched.assignment.recipient, originalRecipient);

            const switchedCtx = {
                ...h.ctx,
                sessionManager: { getSessionId: () => "session-b" },
            };
            await h.handlers.get("session_start")({}, switchedCtx);
            const changedBranch = await h.recipient.captureBranch();
            await h.recipient.branch(changedBranch);
            switchedCtx.sessionManager.getLeafId = () => changedBranch;
            switchedCtx.sessionManager.getBranch = () => [{ id: changedBranch }];
            await h.handlers.get("session_tree")({}, switchedCtx);
            assert.notEqual(changedBranch, originalBranch);
            assert.deepEqual(readMeta(id).callbackOrigin, originalOrigin, "foreground changes cannot retarget the captured callback");
            assert.deepEqual(readMeta(id).assignment.recipient, originalRecipient);

            killProcessTree(pid, "SIGKILL");
            await waitFor(() => readMeta(id)?.completionCallbackPendingAt);
            assert.deepEqual(readMeta(id).callbackOrigin, originalOrigin);
            assert.deepEqual(readMeta(id).assignment.recipient, originalRecipient, "completion remains pinned to the launch recipient");
            assert.equal(readMeta(id).completionCallbackSentAt, undefined);
            assert.equal(readMeta(id).completionCallbackSuppressedAt, undefined, "the original recipient retains its obligation");
            await h.recipient.flush();
            assert.equal(
                h.sent.some((s) => s.message.content.includes(id)),
                false,
                "no message type may deliver this run to the new session",
            );
            rmSync(runDir(id), { recursive: true, force: true });
        } finally {
            await h.shutdown();
        }
    });

    it("bounds a lost health follow-up with many long incidents and keeps its explanation and counts", async () => {
        await withFakeClock(async () => {
            const cwd = tmpdir();
            const h = await makeHarness({ cwd, sessionId: "session-bounded" });
            try {
                const id = nextRunId();
                dirOnly.push(id);
                writeMeta({
                    id,
                    status: "lost",
                    pid: DEAD_PID,
                    pgid: DEAD_PID,
                    pidStartTime: "gone-token",
                    spawnPid: process.pid,
                    cwd,
                    promptPreview: "p",
                    startedAt: Date.now() - 120_000,
                    lostAt: Date.now() - 60_000,
                    endedAt: Date.now() - 60_000,
                    logPath: join(runDir(id), "output.log"),
                    sessionId: id,
                    callbackOrigin: { cwd, sessionId: "session-bounded" },
                    callback: true,
                });
                writeFileSync(join(runDir(id), "output.log"), "lost-with-incidents\n");
                observeFailures(failurePath(id), [{ id: "supervision:lost", operation: "supervision:lost", kind: "incomplete", summary: "Child supervision lost; no related process remains" }], Date.now() - 120_000);
                observeFailures(failurePath(id), Array.from({ length: 12 }, (_, i) => ({
                    id: `bounded-${i}`, operation: `bounded-op-${i}`, kind: "failure",
                    summary: `failure-${i} ${"界".repeat(150)}`,
                })), Date.now() - 120_000);

                await h.handlers.get("session_start")({}, h.ctx);
                mock.timers.tick(HEALTH_TICK_MS);
                await new Promise((resolve) => setImmediate(resolve));

                await waitFor(() => h.sent.some(s => s.message?.customType === "subagent-health" && s.message.content.includes(id)));
                const health = h.sent.filter((s) => s.message?.customType === "subagent-health" && s.message.content.includes(id));
                assert.equal(health.length, 1);
                const content = health[0].message.content;
                assert.ok(Buffer.byteLength(content) <= 2048, `${Buffer.byteLength(content)} bytes`);
                assert.match(content, /ATTENTION: a background subagent is lost/);
                const counts = content.match(/incidents=(\d+) shown=(\d+) omittedIncidents=(\d+) retrieve: subagent_result id=/);
                assert.ok(counts, content);
                assert.equal(Number(counts[2]) + Number(counts[3]), Number(counts[1]));
                assert.equal((content.match(/^(Action required|Unclassified failure observation|Observation incomplete|Expected failure) · /gm) ?? []).length, Number(counts[2]));
                assert.equal(Number(counts[1]), 13, "12 tool incidents plus the supervision-lost observation");
                assert.equal((content.match(/^Inspect: subagent_result/gm) ?? []).length, 1);
            } finally {
                await h.shutdown();
            }
        });
    });

    it("retains recovered lost health follow-up for its original recipient after the foreground session changes", async () => {
        await withFakeClock(async () => {
            const cwd = tmpdir();
            const h = await makeHarness({ cwd, sessionId: "session-b" });
            try {
                const id = nextRunId();
                dirOnly.push(id);
                writeMeta({
                    id,
                    status: "lost",
                    pid: DEAD_PID,
                    pgid: DEAD_PID,
                    pidStartTime: "gone-token",
                    spawnPid: process.pid,
                    cwd,
                    promptPreview: "p",
                    startedAt: Date.now() - 120_000,
                    lostAt: Date.now() - 60_000,
                    endedAt: Date.now() - 60_000,
                    logPath: join(runDir(id), "output.log"),
                    sessionId: id,
                    callbackOrigin: { cwd, sessionId: "session-a" },
                    callback: true,
                });
                writeFileSync(join(runDir(id), "output.log"), "lost-other-session\n");

                await h.handlers.get("session_start")({}, h.ctx);
                mock.timers.tick(HEALTH_TICK_MS);

                const meta = readMeta(id);
                assert.equal(meta.status, "lost");
                assert.equal(meta.lostCallbackSuppressedAt, undefined, "foreign recipient cannot consume or suppress the owed callback");
                assert.equal(
                    h.sent.some((s) => s.message?.customType === "subagent-health" && s.message.content.includes(id)),
                    false,
                    "health follow-up must not be delivered to the new session",
                );
                assert.equal(
                    h.notes.some((n) => n.msg.includes(id)),
                    false,
                    "health toast must not be delivered to the new session",
                );
                assert.equal(isHealthTickerActive(), false, "suppressed lost callback no longer keeps recovery armed");
            } finally {
                await h.shutdown();
            }
        });
    });
});

/**
 * Issue #65 — orphaned/lost coordinator follow-ups through the real health tick.
 * Proves delivery, wording hooks, callback:false suppression, durable recovery
 * after reload for unmarked orphaned/lost, post-handoff markers, and durable
 * dedupe via registered extension wiring (not helper truth tables alone).
 *
 * // @covers subagent.health-callback
 * // @level unit
 */
describe("#65 — orphaned/lost health callbacks via health ticker", () => {
    /** Health follow-ups for one run id (other on-disk fixtures may also tick). */
    function healthMsgsFor(sent, id) {
        return sent.filter(
            (s) => s.message?.customType === "subagent-health"
                && typeof s.message?.content === "string"
                && s.message.content.includes(id),
        );
    }

    it("orphaned transition sends one explicit followUp when callback:true", async () => {
        writeFakePi(TRAP_FAIL_SCRIPT);
        await withFakeClock(async () => {
            const h = await makeHarness();
            setIdentityProbeForTests(fakeSpawnIdentityProbe());
            try {
                const { id, pid } = await spawnRun(h);
                // Recorded pid gone + live group (the real child) → orphaned.
                const meta = readMeta(id);
                writeMeta({ ...meta, pid: DEAD_PID, callback: true });
                mock.timers.tick(HEALTH_TICK_MS);

                assert.equal(readMeta(id).status, "orphaned");
                await waitFor(() => healthMsgsFor(h.sent, id).length > 0);
                const msgs = healthMsgsFor(h.sent, id);
                assert.equal(msgs.length, 1, `exactly one health callback for ${id}; got ${msgs.length}`);
                assert.equal(msgs[0].options.deliverAs, "followUp");
                assert.equal(msgs[0].options.triggerTurn, true);
                assert.match(msgs[0].message.content, /ATTENTION/i);
                assert.match(msgs[0].message.content, /supervision/i);
                assert.match(msgs[0].message.content, /may still be alive/i);
                assert.match(msgs[0].message.content, /subagent_result/);
                assert.match(msgs[0].message.content, /subagent_output/);
                assert.match(msgs[0].message.content, /wait/i);
                assert.match(msgs[0].message.content, /stop/i);
                assert.match(msgs[0].message.content, /retry/i);
                await waitFor(() => readMeta(id).orphanedCallbackSentAt > 0);
                assert.ok(readMeta(id).orphanedCallbackSentAt > 0, "durable orphaned callback marker");
                assert.ok(
                    h.notes.some((n) => n.level === "warning" && n.msg.includes(id)),
                    "human notify still fires for this run",
                );

                // Repeated ticks must not re-fire this run.
                mock.timers.tick(HEALTH_TICK_MS);
                mock.timers.tick(HEALTH_TICK_MS);
                assert.equal(healthMsgsFor(h.sent, id).length, 1, "dedupe across repeated ticks");

                await reapRun({ id, pid });
            } finally {
                setIdentityProbeForTests(undefined);
                await h.shutdown();
                writeFakePi(SLEEP_SCRIPT);
            }
        });
    });

    it("lost transition sends one explicit followUp when callback:true", async () => {
        await withFakeClock(async () => {
            const h = await makeHarness();
            try {
                const id = nextRunId();
                dirOnly.push(id);
                writeMeta({
                    id,
                    status: "running",
                    pid: DEAD_PID,
                    pgid: DEAD_PID,
                    pidStartTime: "gone-token",
                    spawnPid: process.pid,
                    callbackOrigin: { cwd: tmpdir(), sessionId: "test-session" },
                    cwd: tmpdir(),
                    promptPreview: "p",
                    startedAt: Date.now(),
                    logPath: join(runDir(id), "output.log"),
                    sessionId: id,
                    callback: true,
                });
                writeFileSync(join(runDir(id), "output.log"), "lost-before-complete\n");

                await h.handlers.get("session_start")({}, h.ctx);
                mock.timers.tick(HEALTH_TICK_MS);

                assert.equal(readMeta(id).status, "lost");
                await waitFor(() => healthMsgsFor(h.sent, id).length > 0);
                const msgs = healthMsgsFor(h.sent, id);
                assert.equal(msgs.length, 1, `exactly one lost health callback for ${id}; got ${msgs.length}`);
                assert.equal(msgs[0].options.deliverAs, "followUp");
                assert.equal(msgs[0].options.triggerTurn, true);
                assert.match(msgs[0].message.content, /ATTENTION/i);
                assert.match(msgs[0].message.content, /no related process remains/i);
                assert.match(msgs[0].message.content, /no coherent terminal/i);
                assert.match(msgs[0].message.content, /subagent_result/);
                await waitFor(() => readMeta(id).lostCallbackSentAt > 0);
                assert.ok(readMeta(id).lostCallbackSentAt > 0, "durable lost callback marker");

                // Reload / further ticks: marker survives, no second delivery.
                mock.timers.tick(HEALTH_TICK_MS);
                // Simulate /reload: session_start again with marker already on disk.
                await h.handlers.get("session_start")({}, h.ctx);
                mock.timers.tick(HEALTH_TICK_MS);
                assert.equal(healthMsgsFor(h.sent, id).length, 1, "dedupe survives reload + ticks");
            } finally {
                await h.shutdown();
            }
        });
    });

    it("callback:false suppresses model follow-up but keeps human notify", async () => {
            const stage = name => { if (process.env.PI_CONTINUATION_EVIDENCE_DIR) appendFileSync(join(process.env.PI_CONTINUATION_EVIDENCE_DIR, "ui-stages.log"), `${name}\n`); };
            const root = mkdtempSync(join(tmpdir(), "managed-human-health-")), artifacts = join(root, "children"); mkdirSync(artifacts);
            const prior = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_SUBAGENT_DURABLE_DIR", "PI_CONTINUATION_SLEEP_MS"].map(key => [key, process.env[key]]));
            process.env.PI_CONTINUATION_SLEEP_MS = "60000";
            const fixture = await continuationFixture({ root, artifacts, workspace: root });
            let h = fixture.makeHarness({ ui: true }); await h.ready; stage("initial-ui-ready");
            let id, pid;
            try {
                ({ id, pid } = await spawnRun(h, { cwd: root, callback: false, prompt: "quiet-lost" }));
                const requestPath = join(artifacts, `request-${createHash("sha256").update("quiet-lost").digest("hex")}.json`);
                const entered = watch(artifacts);
                try { while (!existsSync(requestPath)) await once(entered, "change"); } finally { entered.close(); }
                const sessionFile = h.sessionFile;
                if (!sessionFile || !existsSync(sessionFile)) throw new Error("actual UI recipient session was not saved");
                const transcript = readFileSync(sessionFile, "utf8");
                assert.equal((await h.inspect()).healthActive, false, "live UI foreground never competes with server health ownership");
                const recipe = JSON.stringify(readMeta(id).recipe);
                assert.equal((await fixture.healthOwner()).subagentHealthActive, true, "server owns live-worker mechanical supervision");
                const epoch = readMeta(id).management.epoch;
                await h.shutdown(); stage("initial-ui-stopped");
                const branch = fixture.makeHarness({ ui: true }); await branch.ready;
                // A fresh UI connects on first use. Observe a real connected-to-degraded transition.
                await branch.tools.get("subagent_list").execute("open-work", { limit: 1 });
                assert.equal((await branch.inspect()).observation?.status, "ready");
                stage("other-branch-ready"); await fixture.pauseRuntime(); stage("runtime-paused");
                if (!await waitFor(async () => (await branch.inspect()).observation?.status === "degraded")) throw new Error("actual canonical disconnect was not observed");
                assert.equal((await branch.inspect()).healthActive, false, "degraded UI never falls back to frontend reconciliation");
                assert.equal(readMeta(id).lostCallbackSentAt, undefined, "degraded observation cannot consume a health receipt");
                const changed = watch(runDir(id));
                killProcessTree(pid, "SIGKILL");
                stage("canonical-degraded"); await fixture.resumeRuntime(); stage("runtime-resumed");
                try { while (readMeta(id)?.status !== "lost") await once(changed, "change"); } finally { changed.close(); }
                assert.ok(readMeta(id).management.epoch > epoch, "replacement server re-proves management before publishing lost state");
                stage("actual-worker-lost");
                const foreign = fixture.makeHarness({ ui: true, sessionId: "other-health-ui" }); await foreign.ready;
                stage("foreign-ui-ready");
                const foreignTranscript = readFileSync(foreign.sessionFile, "utf8");
                assert.equal(readMeta(id).lostCallbackSentAt, undefined, "foreign UI cannot consume the pending notification");
                assert.equal(foreign.notes.filter(note => note.msg.includes(id)).length, 0);
                await branch.inspect();
                assert.equal(readMeta(id).lostCallbackSentAt, undefined, "a different saved branch cannot consume the recipient's notification");
                assert.equal(branch.notes.filter(note => note.msg.includes(id)).length, 0);
                await branch.shutdown(); stage("other-branch-stopped");
                h = fixture.makeHarness({ sessionFile }); await h.ready;
                if (!await waitFor(async () => (await h.inspect()).observation?.status === "ready")) throw new Error("rightful headless recipient did not obtain a ready canonical observation");
                assert.equal(readMeta(id).lostCallbackSentAt, undefined, "the rightful headless session cannot consume a human notification");
                assert.equal(h.delivered.length, 0, "a headless reconnect cannot replace the human warning with a model turn");
                assert.equal(readFileSync(sessionFile, "utf8"), transcript, "headless observation does not change the saved transcript");
                await h.shutdown(); stage("headless-recipient-stopped");
                h = fixture.makeHarness({ ui: true, sessionFile, failHealthNotify: true }); await h.ready; stage("failing-ui-ready");
                if (!await waitFor(async () => (await h.inspect()).uiFailures > 0)) throw new Error("actual SDK UI failure was not exercised");
                assert.equal(readMeta(id).lostCallbackSentAt, undefined, "failed UI handoff cannot consume the health receipt");
                assert.equal(h.delivered.length, 0, "failed quiet UI handoff cannot wake the model");
                assert.equal(readFileSync(sessionFile, "utf8"), transcript);
                await h.shutdown(); stage("failing-ui-stopped");
                h = fixture.makeHarness({ ui: true, sessionFile }); await h.ready; stage("recipient-ui-ready");
                if (!await waitFor(async () => { await h.inspect(); return readMeta(id)?.lostCallbackSentAt; })) throw new Error("scoped UI did not settle its human-only health notification");

                assert.equal(readMeta(id).status, "lost");
                assert.equal(JSON.stringify(readMeta(id).recipe), recipe, "UI health delivery never rewrites captured execution intent");
                assert.equal(healthMsgsFor(h.sent, id).length, 0, "no model follow-up when callback:false");
                assert.ok(
                    h.notes.some((n) => n.level === "warning" && n.msg.includes(id) && /lost/i.test(n.msg)),
                    "human notify still fires under callback:false",
                );
                assert.equal(h.notes.filter(note => note.level === "warning" && note.msg.includes(id) && /lost/i.test(note.msg)).length, 1, "canonical refreshes deliver one human warning");
                // A successful human warning acknowledges quiet delivery, so
                // recovery does not repeat the warning or wake the model.
                assert.ok(readMeta(id).lostCallbackSentAt > 0, "marker still written for dedupe");
                assert.equal(h.delivered.length, 0, "UI-only health does not enqueue any model message");
                assert.equal(readFileSync(sessionFile, "utf8"), transcript, "human notification does not append to the saved recipient transcript");
                assert.equal(readFileSync(foreign.sessionFile, "utf8"), foreignTranscript, "another active SDK transcript is untouched");
                assert.equal((await h.inspect()).healthActive, false);
                await h.shutdown(); h = fixture.makeHarness({ ui: true, sessionFile }); await h.ready; await h.inspect();
                assert.equal(h.notes.filter(note => note.msg.includes(id) && /lost/i.test(note.msg)).length, 0, "saved-branch reconnect never repeats the warning");
                assert.equal(h.delivered.length, 0);
                await foreign.shutdown(); stage("all-assertions-complete");
            } catch (error) {
                if (process.env.PI_CONTINUATION_EVIDENCE_DIR) writeFileSync(join(process.env.PI_CONTINUATION_EVIDENCE_DIR, "ui-first-failure.json"), JSON.stringify({ error: String(error), stack: error.stack, runtime: fixture.runtimeDiagnostics() }, null, 2));
                throw error;
            } finally {
                if (pid && realProcessProbe.pidExists(pid)) killProcessTree(pid, "SIGKILL");
                try { await h.shutdown(); stage("final-recipient-stopped"); await fixture.close(); stage("fixture-closed"); }
                catch (error) {
                    if (process.env.PI_CONTINUATION_EVIDENCE_DIR) writeFileSync(join(process.env.PI_CONTINUATION_EVIDENCE_DIR, "ui-cleanup-failure.json"), JSON.stringify({ error: String(error), stack: error.stack, runtime: fixture.runtimeDiagnostics() }, null, 2));
                    throw error;
                }
                rmSync(root, { recursive: true, force: true });
                for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
            }
    });

    it("pre-marked meta does not re-fire after reload (durable dedupe)", async () => {
        await withFakeClock(async () => {
            const h = await makeHarness();
            try {
                const id = nextRunId();
                dirOnly.push(id);
                // Already orphaned with marker from a prior session.
                writeMeta({
                    id,
                    status: "orphaned",
                    pid: DEAD_PID,
                    pgid: DEAD_PID,
                    pidStartTime: "gone-token",
                    spawnPid: process.pid,
                    callbackOrigin: { cwd: tmpdir(), sessionId: "test-session" },
                    cwd: tmpdir(),
                    promptPreview: "p",
                    startedAt: Date.now() - 60_000,
                    orphanedAt: Date.now() - 30_000,
                    orphanedCallbackSentAt: Date.now() - 30_000,
                    logPath: join(runDir(id), "output.log"),
                    sessionId: id,
                    callback: true,
                });
                writeFileSync(join(runDir(id), "output.log"), "premarked\n");

                await h.handlers.get("session_start")({}, h.ctx);
                // First tick with no group evidence advances orphaned → lost and
                // should fire ONLY the lost callback (orphaned already marked).
                mock.timers.tick(HEALTH_TICK_MS);
                assert.equal(readMeta(id).status, "lost");
                if (!await waitFor(() => healthMsgsFor(h.sent, id).length > 0)) throw new Error(
                    `lost callback recovery timed out: ${JSON.stringify({ runtime: stopWorkRuntime.diagnostics(), meta: readMeta(id), recipient: await h.recipient.diagnostics(id) })}`);
                const msgs = healthMsgsFor(h.sent, id);
                assert.equal(msgs.length, 1, "only the new lost transition fires for this run");
                assert.match(msgs[0].message.content, /status lost|is lost/i);
                assert.doesNotMatch(msgs[0].message.content, /may still be alive/i);
            } finally {
                await h.shutdown();
            }
        });
    });

    it("persisted unmarked orphaned recovers one callback after reload without a fresh transition", async () => {
            const root = mkdtempSync(join(tmpdir(), "managed-orphaned-health-")), artifacts = join(root, "children"); mkdirSync(artifacts);
            const prior = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_SUBAGENT_DURABLE_DIR", "PI_CONTINUATION_SLEEP_MS"].map(key => [key, process.env[key]]));
            process.env.PI_CONTINUATION_SLEEP_MS = "60000";
            const fixture = await continuationFixture({ root, artifacts, workspace: root });
            let h = fixture.makeHarness({ ui: true }); await h.ready;
            let pid;
            try {
                const run = await spawnRun(h, { cwd: root }); const id = run.id; pid = run.pid;
                const sessionFile = h.sessionFile;
                if (!sessionFile || !existsSync(sessionFile)) throw new Error("actual orphaned recipient session was not saved");
                const captured = readMeta(id);
                await h.shutdown();
                // Persist orphaned from a prior session WITHOUT a handoff marker.
                // Live process-group evidence keeps reconcileRun at changed:false
                // (orphaned-kept), so recovery must not depend on a new transition.
                writeMeta({
                    ...captured,
                    status: "orphaned",
                    orphanedAt: Date.now() - 60_000,
                    callback: true,
                });
                // Drop any in-memory marker field if present.
                const disk = readMeta(id);
                assert.equal(disk.orphanedCallbackSentAt, undefined, "fixture starts unmarked");

                h = fixture.makeHarness({ ui: true, sessionFile }); await h.ready;
                if (!await waitFor(async () => { await h.inspect(); return readMeta(id)?.orphanedCallbackSentAt && healthMsgsFor(h.delivered, id).length; })) throw new Error("actual scoped reconnect did not recover orphaned health");

                assert.equal(readMeta(id).status, "orphaned", "live group evidence keeps orphaned");
                const msgs = healthMsgsFor(h.delivered, id);
                assert.equal(msgs.length, 1, `exactly one recovered orphaned callback; got ${msgs.length}`);
                assert.equal(msgs[0].options.deliverAs, "followUp");
                assert.equal(msgs[0].options.triggerTurn, true);
                assert.match(msgs[0].message.content, /ATTENTION/i);
                assert.match(msgs[0].message.content, /may still be alive/i);
                assert.ok(readMeta(id).orphanedCallbackSentAt > 0, "marker written after successful handoff");
                assert.equal(readMeta(id).pid, captured.pid, "retained orphaned health never substitutes a process identity");
                assert.equal(realProcessProbe.pidExists(pid), true);
                assert.equal((await h.inspect()).healthActive, false, "orphaned replay does not create a frontend health scanner");

                // Reload + ticks must not re-fire.
                await h.shutdown(); h = fixture.makeHarness({ ui: true, sessionFile }); await h.ready; await h.inspect();
                assert.equal(healthMsgsFor(h.delivered, id).length, 0, "actual saved-branch reload does not repeat the recovered orphaned callback");

                await h.tools.get("subagent_stop").execute("cleanup", { id });
            } finally {
                if (pid && realProcessProbe.pidExists(pid)) killProcessTree(pid, "SIGKILL");
                await h.shutdown(); await fixture.close(); rmSync(root, { recursive: true, force: true });
                for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
            }
    });

    it("persisted unmarked lost recovers one callback after reload", async () => {
            const root = mkdtempSync(join(tmpdir(), "managed-recover-health-")), artifacts = join(root, "children"); mkdirSync(artifacts);
            const prior = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_SUBAGENT_DURABLE_DIR", "PI_CONTINUATION_SLEEP_MS"].map(key => [key, process.env[key]]));
            process.env.PI_CONTINUATION_SLEEP_MS = "30000";
            const fixture = await continuationFixture({ root, artifacts, workspace: root });
            let h = fixture.makeHarness({ ui: true }); await h.ready;
            let pid;
            try {
                const run = await spawnRun(h, { cwd: root }); const id = run.id; pid = run.pid;
                const sessionFile = h.sessionFile;
                if (!sessionFile || !existsSync(sessionFile)) throw new Error("real recipient session was not saved before reconnect");
                await h.shutdown();
                const originalOutcome = await loseManagedWorker(fixture, run, artifacts);
                // Canonical loss is durable before any recipient reconnects.
                assert.equal(originalOutcome.revision, 1);
                assert.equal(fixture.runtimeDiagnostics().exitCode, null);
                assert.equal(readMeta(id).lostCallbackSentAt, undefined);
                const foreign = fixture.makeHarness({ sessionId: "foreign-health-recipient" }); await foreign.ready;
                assert.equal(healthMsgsFor(foreign.delivered, id).length, 0, "another real SDK session cannot receive this health callback");
                assert.equal(readMeta(id).lostCallbackSentAt, undefined, "foreign observation does not consume the recipient's pending health callback");
                await foreign.shutdown();
                h = fixture.makeHarness({ sessionFile }); await h.ready;
                assert.equal((await h.inspect()).healthActive, false, "reconnecting SDK frontend never acquires the server's health loop");
                if (!await waitFor(() => readMeta(id)?.lostCallbackSentAt && healthMsgsFor(h.delivered, id).length)) throw new Error("scoped SDK reconnect did not recover retained health callback");

                assert.equal(readMeta(id).status, "lost");
                const msgs = healthMsgsFor(h.delivered, id);
                assert.equal(msgs.length, 1, `exactly one recovered lost callback; got ${msgs.length}`);
                assert.equal(msgs[0].options.deliverAs, "followUp");
                assert.equal(msgs[0].options.triggerTurn, true);
                assert.match(msgs[0].message.content, /ATTENTION/i);
                assert.match(msgs[0].message.content, /no related process remains/i);
                assert.ok(readMeta(id).lostCallbackSentAt > 0, "marker written after successful handoff");
                assert.equal((await h.inspect()).healthActive, false, "delivery does not start a competing frontend health loop");

                // Reload after successful handoff must not re-fire.
                await h.shutdown(); h = fixture.makeHarness({ sessionFile }); await h.ready;
                await h.tools.get("subagent_result").execute("reconnect", { id });
                assert.equal(healthMsgsFor(h.delivered, id).length, 0, "a subsequent real SDK reconnect does not repeat the delivered health callback");
                const { readOutcome } = await import("../assignment-outcomes.ts");
                const retainedOutcome = readOutcome(readMeta(id));
                assert.equal(retainedOutcome.eventId, originalOutcome.eventId);
                assert.equal(retainedOutcome.revision, originalOutcome.revision);
                assert.equal(retainedOutcome.outcome, originalOutcome.outcome);
            } finally {
                if (pid && realProcessProbe.pidExists(pid)) killProcessTree(pid, "SIGKILL");
                await h.shutdown(); await fixture.close(); rmSync(root, { recursive: true, force: true });
                for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
            }
    });

    it("failed callback handoff is not permanently suppressed; reload delivers one later success", async () => {
        await withFakeClock(async () => {
            let unavailable = true;
            let rejectedHandoffs = 0;
            const h = await makeHarness({ sendMessage(message, options, sent) {
                if (unavailable) { rejectedHandoffs++; throw new Error("simulated host delivery failure"); }
                sent.push({ message, options });
            } });
            const { tools, handlers, sent, notes, pi, ctx } = h;
            const shutdown = () => h.shutdown();
            try {
                const id = nextRunId();
                dirOnly.push(id);
                writeMeta({
                    id,
                    status: "lost",
                    pid: DEAD_PID,
                    pgid: DEAD_PID,
                    pidStartTime: "gone-token",
                    spawnPid: process.pid,
                    callbackOrigin: { cwd: tmpdir(), sessionId: "test-session" },
                    cwd: tmpdir(),
                    promptPreview: "p",
                    startedAt: Date.now() - 120_000,
                    lostAt: Date.now() - 60_000,
                    endedAt: Date.now() - 60_000,
                    logPath: join(runDir(id), "output.log"),
                    sessionId: id,
                    callback: true,
                });
                writeFileSync(join(runDir(id), "output.log"), "handoff-fail\n");

                await handlers.get("session_start")({}, ctx);
                mock.timers.tick(HEALTH_TICK_MS);

                if (!await waitFor(() => rejectedHandoffs > 0)) throw new Error(`first handoff was never attempted: ${JSON.stringify({ runtime: stopWorkRuntime.diagnostics(), recipient: await h.recipient.diagnostics(id) })}`);
                assert.equal(healthMsgsFor(sent, id).length, 0, "failed handoff must not count as delivered");
                assert.equal(
                    readMeta(id).lostCallbackSentAt,
                    undefined,
                    "marker must NOT be written before successful handoff",
                );
                assert.equal(isHealthTickerActive(), false, "recipient delivery does not keep runtime supervision alive");

                // Simulate /reload after the host recovered: next handoff succeeds once.
                unavailable = false;
                await handlers.get("session_start")({}, ctx);
                mock.timers.tick(HEALTH_TICK_MS);

                if (!await waitFor(() => healthMsgsFor(sent, id).length > 0)) throw new Error(
                    `retried callback recovery timed out: ${JSON.stringify({ runtime: stopWorkRuntime.diagnostics(), meta: readMeta(id), recipient: await h.recipient.diagnostics(id) })}`);
                const msgs = healthMsgsFor(sent, id);
                assert.equal(msgs.length, 1, `exactly one successful recovery callback; got ${msgs.length}`);
                assert.equal(msgs[0].options.deliverAs, "followUp");
                assert.equal(msgs[0].options.triggerTurn, true);
                assert.match(msgs[0].message.content, /ATTENTION/i);
                assert.ok(await waitFor(() => readMeta(id)?.lostCallbackSentAt > 0), "the recipient commits the receipt after successful handoff");

                // Further reload/ticks stay at exactly one.
                await handlers.get("session_start")({}, ctx);
                mock.timers.tick(HEALTH_TICK_MS);
                assert.equal(healthMsgsFor(sent, id).length, 1, "no second delivery after success");
            } finally {
                await shutdown();
            }
        });
    });
});
