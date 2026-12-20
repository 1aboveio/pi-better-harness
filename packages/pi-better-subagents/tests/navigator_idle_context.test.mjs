// @covers subagent.assignment-projection
// @level integration
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import "./isolate-registry.mjs";

register(new URL("./pi_host_stub_hooks.mjs", import.meta.url));
const { default: extension } = await import("../index.ts");
const { MAIN_LIST_WIDGET_KEY, setNavigatorView, registerBackgroundWorkProvider } = await import("../shared-navigator.ts");

test("idle Navigator deadlines keep a stable main row and reuse only current context usage", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
    const handlers = new Map();
    let widget, paints = 0, reads = 0, tokens = 100, fail = false;
    let sessionId = "first", leaf = { id: "entry" };
    const ctx = {
        cwd: process.env.TMPDIR, mode: "tui", hasUI: true, isIdle: () => true,
        model: { id: "initial", provider: "test" },
        sessionManager: { getSessionId: () => sessionId, getLeafId: () => leaf.id,
            getEntry: id => id === leaf.id ? leaf : undefined, getBranch: () => [leaf] },
        getContextUsage() {
            reads++;
            if (fail) throw new Error("usage unavailable");
            return { tokens };
        },
        ui: { theme: { fg: (_color, text) => text }, notify() {}, setStatus() {},
            setWidget(key, value) { if (key === MAIN_LIST_WIDGET_KEY) widget = value; },
            getEditorComponent() { return this.factory; }, setEditorComponent(f) { this.factory = f; } },
    };
    extension({ on: (key, fn) => handlers.set(key, fn), registerTool() {}, sendMessage() {} });
    let status = "running";
    const unregister = registerBackgroundWorkProvider({ id: "external", label: "External", priority: 20,
        visibleCount: () => 1, listRows: () => [{ providerId: "external", id: "job", name: "Job", status,
            statusTone: "running", kind: "process", elapsed: "1s", primary: status, sortStartedAt: 1000 }] });
    t.after(unregister);
    await handlers.get("session_start")({}, ctx);
    t.after(() => handlers.get("session_shutdown")({}, ctx));
    setNavigatorView("tree");
    const mounted = widget({ requestRender() { paints++; } }, ctx.ui.theme);
    const screen = () => mounted.render(140).join("\n");
    const tick = () => t.mock.timers.tick(1000);
    const initial = screen();
    assert.match(initial, /100 tok/);
    paints = reads = 0;
    for (let i = 0; i < 5; i++) { tick(); assert.equal(screen(), initial); }
    assert.deepEqual({ paints, reads }, { paints: 0, reads: 0 });

    status = "waiting";
    tick();
    assert.ok(paints > 0, "the timer must still discover external changes");
    assert.match(screen(), /waiting/);
    assert.equal(reads, 0);
    await handlers.get("agent_start")({}, ctx);
    tokens = 200;
    tick();
    assert.match(screen(), /200 tok/);
    await handlers.get("agent_settled")({}, ctx);
    assert.match(screen(), /200 tok\s+idle/);
    for (const change of [() => { leaf = { id: "new" }; }, () => { leaf = { ...leaf }; },
        () => { sessionId = "second"; }, () => { ctx.model = { ...ctx.model, id: "other" }; }]) {
        change();
        tokens++;
        tick();
        assert.match(screen(), new RegExp(`${tokens} tok`));
    }
    leaf = { id: "retry" };
    fail = true;
    tick();
    assert.doesNotMatch(screen(), /\d+ tok/);
    fail = false;
    tokens = 321;
    tick();
    assert.match(screen(), /321 tok/);
    delete ctx.sessionManager.getEntry;
    tokens = 432;
    tick();
    assert.match(screen(), /432 tok/);
});
