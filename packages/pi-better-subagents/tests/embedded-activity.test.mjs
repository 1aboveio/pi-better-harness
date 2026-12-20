// @covers subagent.assignment-projection
// @level integration
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import "./isolate-registry.mjs";

register(new URL("./pi_host_stub_hooks.mjs", import.meta.url));
process.env.PI_CATALOG_ACCEPTANCE_PROBE = "1";
const { default: extension } = await import("../index.ts");
const { foregroundProfile } = await import("../shared-runtime-profile.ts");
const { MAIN_LIST_WIDGET_KEY, setNavigatorView } = await import("../shared-navigator.ts");
const { prepareSharedSubagentLaunch } = await import("../../pi-better-server/src/runtime/subagent-launch.ts");
const { sharedSubagentOwnerKey } = await import("../../operation-coordinator/src/shared-subagent-launch.ts");

test("Embedded publishes the same branch activity to the mounted Navigator, Goal and settings", async t => {
    const cwd = process.env.TMPDIR;
    const root = join(process.env.PI_CODING_AGENT_DIR, "embedded-shared-background-v1");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const sessionId = "parent";
    let branchId = "launch";
    const active = [];
    let reads = 0;
    const journal = { activeForOwners(owners) { reads++; return active.filter(row => owners.includes(row.owner)); }, pendingNotifications: () => [] };
    const runtime = prepareSharedSubagentLaunch({ root, owner: { instance: "host" }, verify() {} },
        { sharedSubagentLaunchJournal: () => journal }, undefined, "", true);
    t.after(() => runtime.close());
    const profile = foregroundProfile(process.env.PI_CODING_AGENT_DIR);
    const decision = { backends: { subagents: "embedded" }, managed: { status: "unrequested" } };
    profile.start = async () => decision;
    profile.snapshot = () => decision;
    profile.embedded = () => ({ root, attachSubagentRecipient: runtime.attachRecipient });
    const handlers = new Map(), tools = new Map(), widgets = new Map();
    const ctx = { cwd, mode: "tui", hasUI: true, isIdle: () => true,
        model: { id: "foreground-model" },
        sessionManager: { getSessionId: () => sessionId, getLeafId: () => branchId,
            getBranch: () => branchId ? [{ id: branchId }] : [], getSessionFile: () => undefined },
        ui: { theme: { fg: (_c, s) => s }, notify() {}, setStatus() {},
            setWidget: (key, value) => widgets.set(key, value),
            getEditorComponent() { return this.factory; }, setEditorComponent(f) { this.factory = f; } } };
    let provider;
    extension({ on: (key, fn) => handlers.set(key, fn), registerTool: tool => tools.set(tool.name, tool),
        events: { emit(key, value) { if (key === "pi-better-goal:register-provider") provider = value; }, on() {} },
        sendMessage() {} });
    function launch(index, branch = "launch") {
        const id = "sa_test_" + index;
        const owner = sharedSubagentOwnerKey({ workspace: cwd, sessionId, branchId: branch });
        active.push({ id, owner });
        const dir = join(root, "subagents/runs", id);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, sessionId: id, name: "worker-" + index,
            cwd: join(cwd, "unit-" + index), pid: process.pid, status: "running", startedAt: Date.now(),
            callback: false, callbackOrigin: { cwd, sessionId, branchId: branch } }));
    }
    await handlers.get("session_start")({}, ctx);
    t.after(() => handlers.get("session_shutdown")({}, ctx));
    const hooks = globalThis[Symbol.for("pi-better-subagents.acceptance-hooks")];
    setNavigatorView("tree");
    // The launch host loads its own copy in the same process as the TUI (#1265).
    const { default: hostExtension } = await import("../../pi-better-server/src/runtime/domain/subagents/index.domain.mjs");
    const hostHandlers = new Map();
    hostExtension({ on: (key, fn) => hostHandlers.set(key, fn), registerTool() {},
        events: { emit() {}, on() {} }, sendMessage() {} },
        { shared: true, identity: { root }, supervised: () => [] });
    const hostCtx = { ...ctx, hasUI: false, mode: "print", model: { id: "internal-model" } };
    await hostHandlers.get("session_start")({}, hostCtx);
    t.after(() => hostHandlers.get("session_shutdown")({}, hostCtx));
    const activity = async () => (await provider.getActivity(ctx)).items.filter(item => item.active);
    let changes = 0;
    t.after(provider.onActivityChanged(() => changes++, ctx));
    for (let i = 0; i < 4; i++) launch(i);
    launch(4, "sibling");
    runtime.pollRecipient();
    assert.equal(hooks.listRows().length, 4);
    assert.equal((await activity()).length, 4);
    assert.equal(changes, 1);
    const settings = await tools.get("subagent_settings").execute("check", {}, undefined, undefined, ctx);
    assert.equal(settings.details.runningCount, 4);
    function mountNavigator() {
        const widget = widgets.get(MAIN_LIST_WIDGET_KEY);
        assert.ok(widget, "expected the foreground Navigator to be mounted");
        return typeof widget === "function" ? widget({ requestRender() {} }, ctx.ui.theme) : widget;
    }
    const mounted = mountNavigator();
    const lines = mounted.render(140).join("\n");
    assert.match(lines, /worker-0/);
    assert.match(lines, /foreground-model/);
    assert.doesNotMatch(lines, /worker-4/);
    setNavigatorView("flatten");
    assert.match(mounted.render(140).join("\n"), /worker-0/);
    const before = reads;
    for (let frame = 0; frame < 60; frame++) mounted.render(140);
    assert.equal(reads, before);
    runtime.pollRecipient();
    assert.equal(reads, before + 1);
    assert.equal(changes, 1);
    branchId = null;
    runtime.pollRecipient();
    assert.deepEqual(hooks.listRows(), []);
    branchId = "sibling";
    runtime.pollRecipient();
    assert.deepEqual(hooks.listRows().map(row => row.name), ["worker-4"]);
    const sibling = mountNavigator();
    assert.match(sibling.render(140).join("\n"), /worker-4/);
    assert.deepEqual((await activity()).map(row => row.label), ["worker-4"]);
    active.pop();
    runtime.pollRecipient();
    assert.equal((await activity()).length, 0);
    assert.equal(widgets.get(MAIN_LIST_WIDGET_KEY), undefined);
    assert.equal(changes, 4);
    active.push({ id: "sa_test_5", owner: sharedSubagentOwnerKey({ workspace: cwd, sessionId, branchId }) });
    runtime.pollRecipient();
    await assert.rejects(activity, /unverified/);
    active.pop();
    launch(5, "sibling");
    runtime.pollRecipient();
    assert.equal((await activity()).length, 1);
    assert.equal(changes, 6);
});

for (const unrelated of [1, 16]) test(`one changed task, ${unrelated} unrelated Embedded sessions`, async t => {
    const root = process.env.TMPDIR;
    let active = [], reads = 0;
    const journal = { activeForOwners(owners) { reads++; return active.filter(row => owners.includes(row.owner)); }, pendingNotifications: () => [] };
    const published = [];
    const hosts = Array.from({ length: unrelated + 1 }, (_, i) => {
        const runtime = prepareSharedSubagentLaunch({ root, owner: { instance: "host" }, verify() {} },
            { sharedSubagentLaunchJournal: () => journal }, undefined, "", true);
        t.after(() => runtime.close());
        runtime.attachRecipient({
            scope: () => ({ workspace: root, sessionId: String(i), branchIds: ["launch"] }),
            activity: rows => { published.push([i, rows.length]); return true; },
            reconcile() {}, enqueue() {},
        });
        return runtime;
    });
    published.length = reads = 0;
    active = [{ id: "sa_test_1", owner: sharedSubagentOwnerKey({ workspace: root, sessionId: "0", branchId: "launch" }) }];
    for (const host of hosts) host.pollRecipient();
    assert.deepEqual(published, [[0, 1]]);
    assert.equal(reads, hosts.length, "one scoped activity read per recipient poll");
});
