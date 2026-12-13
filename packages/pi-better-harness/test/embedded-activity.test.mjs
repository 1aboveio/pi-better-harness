import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "../../pi-better-subagents/tests/isolate-registry.mjs";

test("Embedded waits for both work providers while showing Todo and Goal", async t => {
    const cwd = process.env.PI_CODING_AGENT_DIR;
    mkdirSync(cwd, { recursive: true });
    const { default: subagents } = await import("../../pi-better-subagents/index.ts");
    const { default: background } = await import("../../pi-better-background-tasks/src/index.ts");
    const { default: goal } = await import("../../pi-better-goal/src/index.ts");
    const { default: todo } = await import("../extensions/task-context/index.ts");
    const { foregroundProfile } = await import("../../pi-better-subagents/shared-runtime-profile.ts");
    const { createGoalSnapshot, goalSetEntry } = await import("../../pi-better-goal/src/goal-state.ts");
    const { replacePlan, planSetEntry } = await import("../extensions/task-context/plan-state.ts");
    const { initTheme } = await import("@earendil-works/pi-coding-agent");
    initTheme("dark", false);
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
    const sessionId = "parent", branchId = "launch", id = "sa_test_1";
    const callbackOrigin = { cwd, sessionId, branchId };
    const dir = join(cwd, "subagents/runs", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, sessionId: id, name: "Worker", status: "running",
        pid: process.pid, startedAt: Date.now(), callbackOrigin, cwd }));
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
    const decision = { backends: { subagents: "embedded", backgroundTasks: "embedded" }, managed: { status: "unrequested" } };
    profile.start = async () => decision;
    profile.snapshot = () => decision;
    profile.embedded = () => host;
    const saved = createGoalSnapshot("Deliver the change", null);
    const entries = [
        { type: "custom", id: branchId, customType: "pi-better-goal", data: goalSetEntry(saved, "command") },
        { type: "custom", id: "plan", customType: "pi-better-plan",
            data: planSetEntry(replacePlan(null, [{ step: "Verify change", status: "in_progress" }])) },
    ];
    const bus = new EventEmitter(), handlers = new Map(), widgets = new Map(), tools = new Map();
    const events = {
        emit: bus.emit.bind(bus),
        on(key, fn) { bus.on(key, fn); return () => bus.off(key, fn); },
    };
    const messages = [];
    const theme = { fg: (_c, s) => s };
    const ctx = { cwd, mode: "tui", hasUI: true, isIdle: () => true, isProjectTrusted: () => false,
        sessionManager: { getSessionId: () => sessionId, getBranch: () => entries,
            getLeafId: () => entries.at(-1).id, getSessionFile: () => undefined },
        ui: { theme, notify() {}, setStatus() {}, setWidget(key, value) { widgets.set(key, value); },
            getEditorComponent() { return this.factory; }, setEditorComponent(f) { this.factory = f; } } };
    const pi = { events, registerTool: tool => tools.set(tool.name, tool), registerCommand() {},
        on(key, fn) { if (!handlers.has(key)) handlers.set(key, []); handlers.get(key).push(fn); },
        getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
        appendEntry(customType, data) { entries.push({ type: "custom", id: String(entries.length), customType, data }); },
        sendMessage(message) { messages.push(message); }, sendUserMessage(message) { messages.push(message); } };
    const flush = () => new Promise(resolve => setImmediate(resolve));
    async function emit(type) {
        for (const fn of handlers.get(type) ?? []) await fn({ type }, ctx);
        await flush();
    }
    const activity = async () => (await tools.get("get_background_activity").execute("check", {}, undefined, undefined, ctx)).details;
    const render = () => widgets.get("background-work-list")({ requestRender() {} }, theme).render(160).join("\n");
    for (const install of [subagents, background, goal, todo]) install(pi);
    t.after(() => emit("session_shutdown"));
    await emit("session_start");
    await emit("agent_start");
    await emit("agent_settled");
    assert.equal((await activity()).activeBackgroundCount, 1);
    const before = messages.length;
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(messages.length, before, "a running Embedded worker prevents the idle reminder");
    snapshot.rows.push({ meta: { id: "bgs_12345678901234567890", name: "Build", cwd, callbackOrigin,
        status: "running", startedAt: Date.now(), spawnPid: process.pid, pid: process.pid, kind: "command", command: "build" } });
    snapshot.seq++;
    for (const notify of listeners) notify(snapshot);
    const { getObservedWaitHost } = await import("../../pi-better-background-tasks/src/observed-wait-client.ts");
    await getObservedWaitHost(pi).reconcileNow();
    await flush();
    assert.equal((await activity()).activeBackgroundCount, 2);
    const screen = render();
    for (const label of [/todo.*0\/1 complete/, /goal active/, /Worker/, /Build/]) assert.match(screen, label);
    const provider = globalThis[Symbol.for("pi-better-harness.navigator.state")].providers.get("subagents");
    assert.equal(provider.detail(id, Date.now()).title, "Worker");
    assert.equal(provider.close(id).action, "requested");
    await flush();
    assert.deepEqual(stop, { tool: "subagent_stop", id, branch: true });
    assert.equal((await activity()).activeBackgroundCount, 2);
    recipient.activity([]);
    await flush();
    assert.equal((await activity()).activeBackgroundCount, 1);
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(messages.length, before, "a remaining Background Task keeps the Goal waiting");
    snapshot.rows = [];
    snapshot.seq++;
    for (const notify of listeners) notify(snapshot);
    await getObservedWaitHost(pi).reconcileNow();
    await flush();
    assert.equal((await activity()).activeBackgroundCount, 0);
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(messages.length, before + 1);
    assert.match(render(), /todo.*0\/1 complete/);
});
