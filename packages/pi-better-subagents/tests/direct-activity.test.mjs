// @covers subagent.assignment-projection
// @level integration
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdirSync } from "node:fs";
import "./isolate-registry.mjs";

register(new URL("./pi_host_stub_hooks.mjs", import.meta.url));
process.env.PI_CATALOG_ACCEPTANCE_PROBE = "1";
const { default: extension } = await import("../index.ts");
const { foregroundProfile } = await import("../shared-runtime-profile.ts");
const { DirectOwner } = await import("../direct-owner.ts");
const registry = await import("../registry.ts");

test("Direct work remains visible to Goal and Navigator outside the launch call", async t => {
    const cwd = process.env.PI_CODING_AGENT_DIR;
    mkdirSync(cwd, { recursive: true });
    const profile = foregroundProfile(cwd);
    const decision = { backends: { subagents: "direct" }, managed: { status: "unrequested" } };
    profile.start = async () => decision;
    profile.snapshot = () => decision;
    const handlers = new Map(), tools = new Map(), widgets = new Map();
    const sessionId = "parent";
    let branchId = "launch";
    const ctx = { cwd, mode: "tui", hasUI: true, isIdle: () => true,
        sessionManager: { getSessionId: () => sessionId, getLeafId: () => branchId, getBranch: () => [{ id: branchId }] },
        ui: { theme: { fg: (_c, s) => s }, notify() {}, setStatus() {}, setWidget: (k, v) => widgets.set(k, v),
            getEditorComponent() { return this.factory; }, setEditorComponent(f) { this.factory = f; } } };
    let provider, owner;
    extension({ on: (key, fn) => handlers.set(key, fn), registerTool: tool => tools.set(tool.name, tool),
        events: { emit(key, value) { if (key === "pi-better-goal:register-provider") provider = value; }, on() {} },
        sendMessage() {} });
    await handlers.get("session_start")({}, ctx);
    t.after(() => handlers.get("session_shutdown")({}, ctx));
    const run = DirectOwner.prototype.run;
    const capture = t.mock.method(DirectOwner.prototype, "run", function(fn) {
        owner = this;
        return run.call(this, fn);
    });
    await tools.get("subagent_list").execute("read", { source: "direct" }, undefined, undefined, ctx);
    const meta = { id: "sa_test_1", name: "Direct worker", sessionId: "child", pid: process.pid, spawnPid: process.pid,
        callbackOrigin: { cwd, sessionId, branchId }, startedAt: Date.now(), cwd, status: "running", callback: false };
    const hooks = globalThis[Symbol.for("pi-better-subagents.acceptance-hooks")];
    const active = async () => (await provider.getActivity(ctx)).items.filter(item => item.active).length;
    owner.runs.add(meta.id);
    owner.run(() => registry.writeMeta(meta));
    assert.equal(hooks.listRows()[0]?.name, meta.name);
    assert.equal(await owner.run(active), 1);
    assert.equal(await active(), 1);
    assert.equal((await provider.getActivity(ctx, { cachedOnly: true })).items.length, 1);
    registry.resetRegistryIoMetrics();
    for (let frame = 0; frame < 60; frame++) {
        assert.equal(hooks.listRows().length, 1);
        assert.equal(await active(), 1);
    }
    assert.deepEqual(registry.getRegistryIoMetrics(), {
        fullDirectoryReads: 0, indexDirectoryReads: 0, metadataFileReads: 0, indexRevisionChecks: 0,
    });
    assert.match(widgets.get("background-work-list")({ requestRender() {} }, ctx.ui.theme).render(140).join("\n"), /Direct worker/);
    branchId = "sibling";
    assert.equal(hooks.listRows().length, 0);
    assert.equal(await active(), 0);
    branchId = "launch";
    assert.equal(hooks.listRows().length, 1);
    const endedAt = Date.now();
    owner.run(() => registry.writeMeta({ ...meta, status: "failed", endedAt }));
    assert.equal(hooks.listRows()[0]?.status, "failed");
    assert.equal(await active(), 0);
    assert.deepEqual((await provider.getActivity(ctx)).items[0]?.terminalResult, {
        id: JSON.stringify(["attempt", meta.id, endedAt]), callback: false, launchBranchId: branchId,
    });
    const previous = owner;
    await handlers.get("session_shutdown")({}, ctx);
    await handlers.get("session_start")({}, ctx);
    assert.equal(hooks.listRows().length, 0);
    await tools.get("subagent_list").execute("read", { source: "direct" }, undefined, undefined, ctx);
    capture.mock.restore();
    assert.notEqual(owner, previous);
    owner.runs.add("sa_test_2");
    owner.run(() => registry.writeMeta({ ...meta, id: "sa_test_2" }));
    assert.equal(await active(), 1);
    assert.deepEqual(hooks.listRows().map(row => row.id), ["sa_test_2"]);
});
