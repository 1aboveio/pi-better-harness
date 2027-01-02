import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { Interaction } from "../../pi-better-ui/src/interaction.ts";
import { registerLocalSessions } from "../lib/local-session-terminal.mjs";
import { localSessionDirectory } from "../lib/local-session-discovery.mjs";
import { startPromptWeb } from "../lib/prompt-web.mjs";
import "../../pi-better-subagents/tests/isolate-registry.mjs";

async function localConversation(t, cwd) {
    const flag = process.env.PI_HARNESS_WEB_UI;
    process.env.PI_HARNESS_WEB_UI = "1";
    const web = await startPromptWeb(cwd);
    t.after(() => {
        web.close();
        if (flag === undefined) delete process.env.PI_HARNESS_WEB_UI;
        else process.env.PI_HARNESS_WEB_UI = flag;
    });
    const origin = new URL(web.url).origin;
    async function viewer(focus, view) {
        const socket = new WebSocket(origin.replace("http", "ws") + "/local-viewer", { origin });
        t.after(() => socket.terminate());
        const frames = [];
        socket.on("message", bytes => frames.push(JSON.parse(bytes)));
        await once(socket, "open", { signal: AbortSignal.timeout(5000) });
        const send = value => socket.send(JSON.stringify(value));
        send({ token: web.token, focus, view, ui: "pi-ui/1" });
        return { frames, send };
    }
    async function wait(get) {
        const start = performance.now();
        let value;
        while (!(value = get())) {
            assert.ok(performance.now() - start < 5000, "Timed out waiting for the local Conversation frame");
            await delay(10);
        }
        return value;
    }
    const list = await viewer("list");
    await wait(() => readdirSync(localSessionDirectory(cwd)).some(name => name.endsWith(".json")));
    return async function connect() {
        const { row } = await wait(() => list.frames.find(frame => frame.type === "row"));
        const conversation = await viewer(row.id, "conversation");
        const receive = (type, match = () => true, after = 0) => wait(() => conversation.frames.slice(after).find(f => f.type === type && match(f)));
        return { ...conversation, receive };
    };
}

for (const mode of ["embedded", "direct", "managed"]) test(`${mode} updates worker usage and waits for both work providers while showing Todo and Goal`, async t => {
    const cwd = join(process.env.PI_SUBAGENTS_TEST_ISOLATED_TMPDIR, mode);
    process.env.PI_CODING_AGENT_DIR = cwd;
    mkdirSync(cwd, { recursive: true });
    const direct = mode === "direct";
    const daemon = mode === "managed";
    let stopDaemon;
    if (daemon) {
        const { startWorkRuntimeFixture } = await import("../../pi-better-subagents/tests/work-runtime-fixture.mjs");
        stopDaemon = await startWorkRuntimeFixture();
    }
    const { default: subagents } = await import("../../pi-better-subagents/index.ts");
    const { default: background } = await import("../../pi-better-background-tasks/src/index.ts");
    const { default: goal } = await import("../../pi-better-goal/src/index.ts");
    const { default: todo } = await import("../extensions/task-context/index.ts");
    const { foregroundProfile } = await import("../../pi-better-subagents/shared-runtime-profile.ts");
    const { createGoalSnapshot, goalSetEntry, goalWithStatus } = await import("../../pi-better-goal/src/goal-state.ts");
    const { workflowEntry } = await import("../../pi-better-goal/src/workflow.ts");
    const { GOAL_DISPATCH_ENTRY } = await import("../../pi-better-goal/src/dispatch-receipt.ts");
    const { replayGoalDecision } = await import("../../pi-better-goal/src/decision.ts");
    const { GOAL_PANEL_START_EVENT } = await import("../../pi-better-goal/src/task-context.ts");
    const { replacePlan, planSetEntry } = await import("../extensions/task-context/plan-state.ts");
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme("dark", false);
    if (!daemon) t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
    const sessionId = "parent", branchId = "launch", id = "sa_test_1";
    const callbackOrigin = { cwd, sessionId, branchId };
    const dir = join(cwd, "subagents/runs", id);
    mkdirSync(dir, { recursive: true });
    const worker = { id, sessionId: id, name: "Worker", model: "openai/gpt-6.2-sol", effort: "xhigh", status: "running", spawnPid: process.pid,
        pid: process.pid, startedAt: Date.now(), callback: false, callbackOrigin, cwd };
    if (mode === "embedded") writeFileSync(join(dir, "meta.json"), JSON.stringify(worker));
    let recipient, stop;
    const listeners = new Set();
    const snapshot = { status: "ready", rows: [], nextDeadline: null, seq: 1 };
    const host = {
        root: cwd, instanceId: "embedded", attachSubagentRecipient(value) {
            recipient = value;
            recipient.activity([{ id, branchId }]);
            return () => { recipient = undefined; };
        },
        connect: () => ({
            ready: Promise.resolve({ instanceId: "embedded", capabilities: ["runtime-shared-background-v1", "runtime-shared-subagent-tools-v1"] }), snapshot, closed: false,
            async request(type, payload) {
                if (type === "runtime_launch_subagent") {
                    const request = JSON.parse(readFileSync(join(cwd, "subagent-launch-admission", payload.authority.id + ".json"), "utf8"));
                    stop = { tool: request.tool, id: request.params.id, branch: request.branchIds.includes(branchId) };
                    return { details: { status: "requested" } };
                }
                const legacyRows = snapshot.rows.map(({ meta }) => ({ providerId: "background-tasks",
                    id: meta.id, name: meta.name, status: meta.status, elapsed: "", primary: meta.command, sortStartedAt: meta.startedAt }));
                return { status: "ready", legacyRows, tasks: [], deliveries: [] };
            },
            async get() { return snapshot; }, async subscribe() { return snapshot; },
            onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
            close() { this.closed = true; },
        }),
    };
    const profile = foregroundProfile(cwd);
    if (mode === "embedded") {
        profile.offerEmbedded({ async start() { return host; } });
    } else if (direct) {
        const decision = { backends: { subagents: mode, backgroundTasks: mode }, managed: { status: "unrequested" } };
        profile.start = async () => decision;
        profile.snapshot = () => decision;
        profile.status = () => ({});
    }
    const saved = createGoalSnapshot("Deliver the change", null);
    const receipt = { version: 1, goalId: saved.goalId, id: "original-dispatch", actionKey: "original-action", phase: "accepted" };
    const entries = [
        { type: "custom", id: branchId, customType: "pi-better-goal", data: goalSetEntry(saved, "command") },
        { type: "custom", id: "plan", parentId: branchId, customType: "pi-better-plan",
            data: planSetEntry(replacePlan(null, [{ step: "Verify change", status: "in_progress" }])) },
        { type: "custom", id: "receipt", parentId: "plan", customType: GOAL_DISPATCH_ENTRY, data: receipt },
    ];
    const bus = new EventEmitter(), handlers = new Map(), widgets = new Map(), tools = new Map(), commands = new Map();
    const events = {
        emit: bus.emit.bind(bus),
        on(key, fn) { bus.on(key, fn); return () => bus.off(key, fn); },
    };
    const messages = [];
    let historyReads = 0;
    const theme = { fg: (_c, s) => s };
    const ctx = { cwd, mode: "tui", hasUI: true, isIdle: () => true, isProjectTrusted: () => false,
        sessionManager: { getSessionId: () => sessionId, getBranch: () => { historyReads++; return entries; },
            getEntry: id => entries.find(entry => entry.id === id), getLeafEntry: () => entries.at(-1),
            getLeafId: () => entries.at(-1).id, getSessionFile: () => undefined },
        ui: { theme, notify() {}, setStatus() {}, setWidget(key, value) { widgets.set(key, value); },
            getEditorComponent() { return this.factory; }, setEditorComponent(f) { this.factory = f; } } };
    const pi = { events, registerTool: tool => tools.set(tool.name, tool), registerCommand: (name, command) => commands.set(name, command),
        on(key, fn) { if (!handlers.has(key)) handlers.set(key, []); handlers.get(key).push(fn); },
        getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
        appendEntry(customType, data) { entries.push({ type: "custom", id: String(entries.length), parentId: entries.at(-1).id, customType, data }); },
        sendMessage(message) { messages.push(message); }, sendUserMessage(message) { messages.push(message); } };
    const flush = () => new Promise(resolve => setImmediate(resolve));
    async function emit(type) {
        for (const fn of handlers.get(type) ?? []) await fn({ type }, ctx);
        await flush();
    }
    const activity = async () => (await tools.get("get_background_activity").execute("check", {}, undefined, undefined, ctx)).details;
    let panel;
    const render = (width = 160) => (panel ??= widgets.get("background-work-list")({ requestRender() {} }, theme)).render(width).join("\n");
    const decision = async () => (await tools.get("get_goal").execute("decision", {}, undefined, undefined, ctx)).details.decision;
    for (const install of [subagents, background, goal, todo]) install(pi);
    const connectConversation = await localConversation(t, cwd);
    registerLocalSessions(pi, cwd);
    t.after(async () => {
        try { await emit("session_shutdown"); }
        finally { await stopDaemon?.(); }
    });
    const receiptBranch = entries.splice(0);
    const skill = join(cwd, "rush-issues");
    const path = join(skill, "SKILL.md");
    const runDir = join(cwd, "run-1");
    mkdirSync(join(skill, "scripts"), { recursive: true });
    mkdirSync(runDir);
    writeFileSync(path, "---\nname: rush-issues\nmetadata:\n  workflow-role: coordinator\n---\nCoordinate.\n");
    const command = { name: "skill:rush-issues", source: "skill", path, args: "#1" };
    pi.getCommands = () => [{ ...command, sourceInfo: { path } }];
    const binding = { name: "rush-issues", path, role: "coordinator", planOwner: "workflow" };
    const paused = goalWithStatus({ ...createGoalSnapshot("/skill:rush-issues #1", null, undefined, command), workflowBinding: binding }, "paused");
    const planPath = join(runDir, "task-plan.json");
    writeFileSync(planPath, JSON.stringify({ runId: "run-1", planRevision: 1, units: [
        { id: "1", status: "pending" }, { id: "2", status: "pending" },
        { id: "3", status: "blocked", blockedReason: "human-decision", humanItem: 3, humanNeed: "Approve deployment" },
    ] }));
    const scheduler = join(skill, "scripts", "next-actions.mjs");
    const repair = { action: "start-fix", unit: "1", detail: "Repair the check" };
    const publish = { action: "deliver", unit: "2", detail: "Publish the release" };
    const due = actions => writeFileSync(scheduler, `console.log(${JSON.stringify(JSON.stringify({ due: actions, waiting: [], mode: "full" }))}); process.exitCode = 1;`);
    due([repair]);
    entries.push({ type: "custom", id: branchId, customType: "pi-better-goal", data: goalSetEntry(paused, "command") });
    pi.appendEntry("pi-better-workflow", workflowEntry(binding));
    pi.appendEntry("pi-better-workflow-plan", { version: 1, kind: "set", owner: binding.name, path: planPath, runId: "run-1" });
    const { workflowWake } = await import("../../pi-better-goal/src/workflow-gates.ts");
    const checked = await workflowWake(entries, binding, { readOnly: true, reserveProbe: () => false });
    assert.equal(checked.kind, "ready");
    pi.appendEntry("pi-better-goal:decision", { version: 1, decision: {
        goalId: paused.goalId, revision: 1, state: "paused", owner: "You", reason: "Goal paused.", nextAction: "Use /goal resume.", actions: [],
        resume: { planRevision: 1, choices: checked.actions, approvals: checked.approvals, requireChoice: false },
    } });
    await emit("session_start");
    assert.match(render(), /Repair the check/);
    assert.match(render(), /Approve deployment/);
    assert.equal(messages.length, 0);
    const repairBranch = entries.splice(0);
    entries.push(...receiptBranch);
    await emit("session_tree");
    const startupDecision = await decision();
    assert.equal(startupDecision.state, "waiting");
    assert.match(startupDecision.reason, /queued.*original start receipt/);
    assert.match(render(), /goal  waiting/);
    await commands.get("goal").handler("recheck", ctx);
    assert.equal((await decision()).actionKey, receipt.actionKey);
    assert.equal(messages.length, 0);
    // Reconcile settlement on the same attached branch through the panel.
    pi.appendEntry(GOAL_DISPATCH_ENTRY, { ...receipt, phase: "settled" });
    assert.equal(replayGoalDecision(entries).decision.actionKey, undefined);
    const recheck = { action: "recheck", goalId: saved.goalId, sessionId };
    events.emit(GOAL_PANEL_START_EVENT, recheck);
    assert.equal(recheck.handled, true);
    assert.equal((await decision()).actionKey, undefined);
    assert.doesNotMatch(render(), /Waiting for the original start receipt/);
    assert.equal(messages.length, 0);
    const conversation = await connectConversation();
    const initialConversation = await conversation.receive("conversation");
    assert.equal(initialConversation.row.sessionId, sessionId);
    await conversation.receive("ui.available", frame => frame.available === null);
    const { writeMeta, logPathFor } = await import("../../pi-better-subagents/registry.ts");
    let owner;
    const execute = (name, params) => tools.get(name).execute(name, params, new AbortController().signal, undefined, ctx);
    if (direct) {
        const { DirectOwner } = await import("../../pi-better-subagents/direct-owner.ts");
        const run = DirectOwner.prototype.run;
        const capture = t.mock.method(DirectOwner.prototype, "run", function(fn) {
            owner = this;
            return run.call(this, fn);
        });
        await execute("subagent_list", { source: "direct" });
        capture.mock.restore();
        owner.runs.add(id);
        owner.run(() => writeMeta(worker));
    } else if (daemon) {
        await profile.start();
        assert.equal(profile.snapshot().backends.subagents, "managed");
        writeMeta(worker);
    }
    const waitForCount = async (count, wait = daemon) => {
        const until = performance.now() + 10000;
        while (wait && performance.now() < until && (await activity()).activeBackgroundCount !== count)
            await delay(50);
        assert.equal((await activity()).activeBackgroundCount, count);
    };
    await emit("agent_start");
    await emit("agent_settled");
    await waitForCount(1);
    const before = messages.length;
    if (!daemon) t.mock.timers.tick(60_000);
    await flush();
    assert.equal(messages.length, before, "a running worker prevents the idle reminder");
    const { getObservedWaitHost } = await import("../../pi-better-background-tasks/src/observed-wait-client.ts");
    const done = join(cwd, "build-done");
    if (mode === "embedded") {
        snapshot.rows.push({ meta: { id: "bgs_12345678901234567890", name: "Build", cwd, callbackOrigin, callback: false,
            status: "running", startedAt: Date.now(), spawnPid: process.pid, pid: process.pid, kind: "command", command: "build" } });
        snapshot.seq++;
        for (const notify of listeners) notify(snapshot);
        await getObservedWaitHost(pi).reconcileNow();
    } else {
        const launched = await execute("bg_task_spawn", { name: "Build", shell: false, callback: false,
            argv: [process.execPath, "-e", "const fs = require('node:fs'); const check = setInterval(() => { if (fs.existsSync(process.argv[1])) clearInterval(check); }, 50); setTimeout(() => process.exit(1), 30000).unref()", done] });
        assert.ok(launched.details?.id, launched.content[0].text);
    }
    await flush();
    await waitForCount(2);
    const screen = render();
    for (const label of [/todo.*0\/1 complete/, /goal  waiting.*Ask me.*Pause/, /Worker/, /Build/]) assert.match(screen, label);
    const waiting = await decision();
    assert.equal(waiting.state, "waiting");
    for (const field of [waiting.reason, waiting.owner, waiting.nextAction]) assert.ok(screen.includes(field), field);
    await commands.get("goal").handler("recheck", ctx);
    assert.equal((await decision()).state, "waiting");
    assert.equal(messages.length, before, "live recheck preserves both original operations");
    const schedulerOrDispatchEntries = entries.length;
    const readsBeforeRedraw = historyReads;
    for (let i = 0; i < 60; i++) assert.match(render(34), /Verify change/);
    assert.equal(historyReads, readsBeforeRedraw, "redraw uses the prepared branch decision");
    assert.equal(entries.length, schedulerOrDispatchEntries);
    assert.equal(messages.length, before);
    const workerLine = () => render().split("\n").find(line => line.includes("Worker"));
    const assertWorkerModel = line => {
        assert.equal(line.match(/gpt-6\.2-sol/g)?.length, 1, line);
        assert.equal(line.match(/\bxhigh\b/g)?.length, 1, line);
    };
    const initial = workerLine();
    assertWorkerModel(initial);
    assert.doesNotMatch(initial, /\d+ tok/);
    const log = direct ? owner.run(() => logPathFor(id)) : daemon ? logPathFor(id) : join(dir, "output.log");
    const appendUsage = async (toolName, total) => {
        appendFileSync(log, [
            { type: "tool_execution_start", toolName },
            { type: "message_end", message: { role: "assistant", content: [], usage: { input: 40, output: 2 } } },
        ].map(event => JSON.stringify(event) + "\n").join(""));
        const until = performance.now() + 10000;
        while (performance.now() < until && !workerLine()?.includes(`${total} tok`)) {
            if (!daemon) t.mock.timers.tick(200);
            await delay(20);
        }
        const line = workerLine();
        assertWorkerModel(line);
        assert.ok(line.includes(toolName) && line.includes(`${total} tok`), line);
    };
    await appendUsage("read", 42);
    // The foreground's local Pi owner can announce and accept a live view under this provider.
    const view = randomUUID();
    let completion;
    const selection = new Interaction({ view, title: "Live result", readAt: "2026-01-01T00:00:00Z", source: "fixture",
        columns: [{ field: "name", label: "Name" }], details: [], selectable: true,
        rows: [{ key: 92, cells: ["Ready"], details: [], fields: [] }] }, () => true, value => { completion = value; },
        () => bus.emit("choice", selection.availability()));
    const handle = {
        current: () => selection.availability(),
        subscribe(fn) { bus.on("choice", fn); return () => bus.off("choice", fn); },
        claim: (...args) => selection.claim(...args), answer: (...args) => selection.answer(...args),
        release: (...args) => selection.release(...args),
    };
    bus.emit("pi-ui/1:register", { version: "pi-ui/1", handle });
    await conversation.receive("ui.available", frame => frame.available?.view === view);
    conversation.send({ type: "ui.open", view });
    const { present } = await conversation.receive("ui.present");
    assert.deepEqual(present.rows.map(row => row.cells), [["Ready"]]);
    conversation.send({ type: "ui.answer", action: "continue", view, epoch: present.epoch, ids: [92], fields: [] });
    await conversation.receive("ui.closed", frame => frame.action === "continue");
    assert.deepEqual(completion, { view, action: "continue", ids: [92], fields: [] });
    await appendUsage("bash", 84);
    const provider = globalThis[Symbol.for("pi-better-harness.navigator.state")].providers.get("subagents");
    if (!daemon) assert.equal(provider.detail(id, Date.now()).title, "Worker");
    if (mode === "embedded") {
        assert.equal(provider.close(id).action, "requested");
        await flush();
        assert.deepEqual(stop, { tool: "subagent_stop", id, branch: true });
        assert.equal((await activity()).activeBackgroundCount, 2);
        recipient.activity([]);
    } else {
        const finish = () => writeMeta({ ...worker, status: "failed", endedAt: Date.now() });
        if (direct) owner.run(finish);
        else finish();
    }
    await flush();
    await waitForCount(1);
    if (!daemon) t.mock.timers.tick(60_000);
    await flush();
    assert.equal(messages.length, before, "a remaining Background Task keeps the Goal waiting");
    if (mode !== "embedded") writeFileSync(done, "");
    else {
        snapshot.rows = [{ meta: { ...snapshot.rows[0].meta, status: "succeeded", endedAt: Date.now() } }];
        snapshot.seq++;
        for (const notify of listeners) notify(snapshot);
        await getObservedWaitHost(pi).reconcileNow();
    }
    await flush();
    await waitForCount(0, true);
    if (!daemon) {
        t.mock.timers.tick(60_000);
        await flush();
        assert.equal(messages.length, before + 1);
    }
    assert.match(render(), /todo.*0\/1 complete/);

    entries.splice(0, entries.length, ...repairBranch);
    await emit("session_tree");
    const priorSends = messages.length;
    await commands.get("goal").handler("recheck", ctx);
    await emit("session_tree");
    assert.match(render(), /Repair the check/);
    assert.match(render(), /Approve deployment/);
    due([repair, publish]);
    let options;
    const notices = [];
    ctx.ui.notify = text => notices.push(text);
    ctx.ui.select = async (_title, choices) => { options = choices; return undefined; };
    await commands.get("goal").handler("resume", ctx);
    assert.ok(options, notices.join("\n"));
    assert.match(options[0], /Cancel/);
    assert.match(options[1], /Repair the check/);
    assert.match(options[2], /Publish the release/);
    assert.match(render(), /Publish the release/);
    assert.match(render(), /Approve deployment/);
    assert.equal((await decision()).state, "paused");
    const reads = historyReads;
    for (let i = 0; i < 60; i++) assert.match(render(34), /unit 1/);
    assert.equal(historyReads, reads);
    assert.equal(messages.length, priorSends);
});
