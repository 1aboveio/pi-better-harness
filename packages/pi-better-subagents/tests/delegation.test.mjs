import { after, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import { getSharedCapacityGate, _resetSharedCapacityGateForTests } from "../capacity.mjs";
import { inspectDaemonOwner } from "../../pi-better-server/src/daemon-owner.ts";
import { removeOwnedFixture, stopOwnedRuntime } from "../../../scripts/test-support/remove-owned-fixture.mjs";

const agentDir = mkdtempSync(join(tmpdir(), "delegation-runtime-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const foregrounds = [];

after(async () => {
    const serverDir = join(agentDir, "server");
    const owner = inspectDaemonOwner(serverDir);
    for (const foreground of foregrounds) {
        await foreground.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "shutdown" }, foreground.context());
    }
    await stopOwnedRuntime(serverDir, owner.status === "live" ? owner.owner : undefined);
    removeOwnedFixture(agentDir);
});

register(new URL("./pi_host_stub_hooks.mjs", import.meta.url));

const { managedDomainPort } = await import("./managed-domain-port.mjs");
const { default: extension, subagentsArgumentCompletions } = await import("../index.ts");
const { setConfigForTests, setConfigPathForTests, loadConfig, writeSubagentSettings, normalizeConcurrencyCap } = await import("../config.ts");
const { normalizeDelegationMode, delegationPrompt, DELEGATION_MODE_REQUEST } = await import("../delegation.ts");
const { resolveRunTiming, TIMING_ENV } = await import("../timing.ts");
const { getRegistryIoMetrics } = await import("../registry.ts");

function harness(options = {}) {
    let startedContext;
    const handlers = new Map();
    const commands = new Map();
    const tools = new Map();
    const notifications = [];
    const entries = options.entries ?? [];
    const events = new EventEmitter();
    extension({
        events,
        appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
        registerTool(tool) { tools.set(tool.name, tool); },
        registerCommand(name, command) { commands.set(name, command); },
        on(name, handler) {
            handlers.set(name, name === "session_start" ? (event, ctx) => {
                startedContext = ctx;
                return handler(event, ctx);
            } : handler);
        },
    }, managedDomainPort());
    const ctx = { ui: { notify(message, level) { notifications.push({ message, level }); } }, sessionManager: { getBranch: () => entries } };
    // Retain the actual SDK start context; never synthesize shutdown authority.
    foregrounds.push({ handlers, context: () => startedContext ?? ctx });
    const mode = () => { const request = {}; events.emit(DELEGATION_MODE_REQUEST, request); return request.mode; };
    // pi renders the base followed by every published section, in publication
    // order; the handler returns nothing, so the prompt is assembled here.
    const systemPrompt = (base = "base system prompt") => {
        const options = { sections: {} };
        handlers.get("before_agent_start")({ type: "before_agent_start", systemPrompt: base, systemPromptOptions: options }, ctx);
        return [base, ...Object.values(options.sections).filter(Boolean)].join("\n\n");
    };
    const prompt = () => systemPrompt();
    return { handlers, commands, tools, notifications, entries, ctx, mode, prompt, systemPrompt };
}

test("effective settings replace stale context and share live reservations with spawn admission", async () => {
    setConfigForTests({ delegationMode: "adaptive", maxConcurrent: 4 });
    _resetSharedCapacityGateForTests();
    try {
        const h = harness();
        const inspect = () => h.tools.get("subagent_settings").execute();
        const beforePrompt = getRegistryIoMetrics();
        assert.match(h.systemPrompt(), /Concurrency limit: 4/);
        assert.deepEqual(getRegistryIoMetrics(), beforePrompt, "building the first prompt must not read the run registry");
        const original = (await inspect()).structuredContent;
        assert.equal(original.maxConcurrent, 4);
        assert.equal(original.sources.maxConcurrent, "config");
        const gate = getSharedCapacityGate(() => 0);
        assert.equal(gate.tryReserve(2, 4), true);
        const reserved = (await inspect()).structuredContent;
        assert.equal(reserved.pendingCount, 2);
        assert.equal(reserved.occupiedSlots, 2);
        assert.equal(reserved.availableSlots, 2);
        assert.equal(reserved.revision, original.revision, "occupancy changes do not change the settings revision");
        const basePrompt = "base system prompt";
        const beforeEdit = h.systemPrompt(basePrompt);
        assert.ok(beforeEdit.includes(delegationPrompt("adaptive")), "the configured mode reaches the system prompt");
        const historySize = h.entries.length;
        await h.commands.get("subagents").handler("cap 1", h.ctx);
        const current = (await inspect()).structuredContent;
        assert.equal(current.maxConcurrent, 1);
        assert.equal(current.sources.maxConcurrent, "session");
        assert.equal(current.pendingCount, 2, "lowering the cap keeps existing reservations");
        assert.equal(current.availableSlots, 0);
        assert.notEqual(current.revision, original.revision);
        for (const name of ["subagent_spawn", "subagent_spawn_batch"]) {
            await assert.rejects(h.tools.get(name).execute("over-cap", name.endsWith("batch")
                ? { jobs: [{ prompt: "Must not launch" }] } : { prompt: "Must not launch" }, undefined, undefined, h.ctx),
            name.endsWith("batch") ? /0\/1 subagent slots free/ : /Max concurrent subagents \(1\)/);
        }
        await h.commands.get("subagents").handler("mode coordinator", h.ctx);
        const afterEdit = h.systemPrompt(basePrompt);
        assert.match(afterEdit, /Concurrency limit: 1/, "the cap edit reaches the system prompt");
        assert.match(afterEdit, /Delegation mode: coordinator/);
        assert.doesNotMatch(afterEdit, /Delegation mode: adaptive/, "the previous mode is not repeated");
        assert.match(afterEdit.trimEnd(), /lower the limit without stopping existing runs\.$/, "the policy is the last thing in the prompt");
        assert.ok(beforeEdit.startsWith(basePrompt), "the base prompt is preserved ahead of the policy");
        assert.equal(h.entries.length, historySize + 2, "only the two settings changes are persisted, not request snapshots");
        await h.commands.get("subagents").handler("cap 6", h.ctx);
        const increased = (await inspect()).structuredContent;
        assert.equal(increased.availableSlots, 4, "raising the limit makes capacity available immediately");
        gate.release(2);
        assert.equal((await inspect()).structuredContent.availableSlots, 6);
    } finally {
        setConfigForTests(undefined);
        _resetSharedCapacityGateForTests();
    }
});

test("same-value session overrides revise provenance and saving restores the configured revision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delegation-source-revision-"));
    const path = join(dir, "settings.json");
    const defaults = { piBetterHarness: { subagents: { delegationMode: "adaptive", maxConcurrent: 3 } } };
    writeFileSync(path, JSON.stringify(defaults));
    setConfigPathForTests(path);
    try {
        const h = harness();
        const command = h.commands.get("subagents");
        const inspect = async () => {
            const entries = structuredClone(h.entries);
            const result = await h.tools.get("subagent_settings").execute();
            assert.notEqual(result.isError, true);
            assert.deepEqual(h.entries, entries, "inspection does not persist a settings snapshot");
            assert.ok(h.systemPrompt().includes(result.structuredContent.revision),
                "the system prompt reflects the current settings revision");
            return result.structuredContent;
        };
        const configured = await inspect();
        assert.equal(configured.maxConcurrent, 3);
        assert.equal(configured.delegationMode, "adaptive");
        assert.deepEqual(configured.sources, { delegationMode: "config", maxConcurrent: "config" });
        const { revision: configuredRevision, ...configuredValues } = configured;
        for (const [args, key] of [["cap 3", "maxConcurrent"], ["mode adaptive", "delegationMode"]]) {
            await command.handler(args, h.ctx);
            const overridden = await inspect();
            const { revision, ...values } = overridden;
            assert.deepEqual(values, { ...configuredValues, sources: { ...configured.sources, [key]: "session" } });
            assert.notEqual(revision, configuredRevision, "a source-only override changes the settings revision");
            await command.handler("save", h.ctx);
            assert.deepEqual(await inspect(), configured, "saving unchanged values restores config sources and revision");
            assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), defaults, "saved mode and numeric cap stay unchanged");
            const fresh = harness();
            assert.deepEqual((await fresh.tools.get("subagent_settings").execute()).structuredContent, configured,
                "a new extension sees the same saved defaults and revision");
        }
    } finally {
        setConfigPathForTests(undefined);
        rmSync(dir, { recursive: true, force: true });
    }
});

test("session cap validates input and follows reload, branch navigation, and reset", async () => {
    setConfigForTests({ delegationMode: "manual", maxConcurrent: 3 });
    try {
        const h = harness();
        const command = h.commands.get("subagents");
        await command.handler("cap 6", h.ctx);
        for (const value of ["0", "-1", "1.5", "abc", "9007199254740992"]) {
            const before = h.entries.length;
            await command.handler(`cap ${value}`, h.ctx);
            assert.equal(h.entries.length, before, "invalid caps do not alter session history");
            assert.equal(h.notifications.at(-1).level, "warning");
        }
        await command.handler("settings", h.ctx);
        assert.match(h.notifications.at(-1).message, /Concurrent subagents: 6\./);
        await h.handlers.get("session_start")({}, { ...h.ctx, mode: "print", hasUI: false, cwd: process.cwd(), isIdle: () => true });
        await command.handler("settings", h.ctx);
        assert.match(h.notifications.at(-1).message, /Concurrent subagents: 6\./);
        h.entries.length = 0;
        await h.handlers.get("session_tree")({}, h.ctx);
        await command.handler("settings", h.ctx);
        assert.match(h.notifications.at(-1).message, /Concurrent subagents: 3\./);
        await command.handler("cap 9", h.ctx);
        await command.handler("mode coordinator", h.ctx);
        await command.handler("reset", h.ctx);
        await command.handler("settings", h.ctx);
        assert.match(h.notifications.at(-1).message, /Delegation mode: manual\. Concurrent subagents: 3\./);
    } finally {
        setConfigForTests(undefined);
    }
});

test("settings save refuses corrupt config without discarding session choices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-settings-"));
    const path = join(dir, "settings.json");
    setConfigPathForTests(path);
    try {
        const h = harness();
        await h.commands.get("subagents").handler("cap 8", h.ctx);
        writeFileSync(path, "{broken");
        await h.commands.get("subagents").handler("save", h.ctx);
        assert.equal(readFileSync(path, "utf8"), "{broken");
        assert.equal(h.notifications.at(-1).level, "warning");
        await h.commands.get("subagents").handler("settings", h.ctx);
        assert.match(h.notifications.at(-1).message, /Concurrent subagents: 8\./);
        writeFileSync(path, "{}");
        writeSubagentSettings({ delegationMode: "manual", maxConcurrent: 5 });
        assert.equal(loadConfig().maxConcurrent, 5);
        assert.equal(normalizeConcurrencyCap(5), 5);
        for (const value of [undefined, null, 0, -1, 1.5, "8", NaN, Infinity]) {
            assert.equal(normalizeConcurrencyCap(value), 6);
        }
    } finally {
        setConfigPathForTests(undefined);
        rmSync(dir, { recursive: true, force: true });
    }
});

test("normalization falls back to adaptive and each prompt expresses its boundary", () => {
    for (const value of [undefined, null, "invalid", "MANUAL", 1]) assert.equal(normalizeDelegationMode(value), "adaptive");
    assert.equal(normalizeDelegationMode("manual"), "manual");
    assert.equal(normalizeDelegationMode("coordinator"), "coordinator");
    assert.match(delegationPrompt("manual"), /plan mode does not override/);
    assert.match(delegationPrompt("manual"), /explicitly asks/);
    assert.doesNotMatch(delegationPrompt("manual"), /Delegate every nontrivial/);
    assert.match(delegationPrompt("adaptive"), /substantial independent work/);
    assert.match(delegationPrompt("coordinator"), /agents_catalog/);
    assert.match(delegationPrompt("coordinator"), /every nontrivial task covered by an available role/);
    assert.match(delegationPrompt("coordinator"), /unowned or ambiguous work/);
});

test("/subagents action completions expose complete mode selections with context", () => {
    assert.deepEqual(subagentsArgumentCompletions(""), [
        { value: "execution direct", label: "execution direct", description: "Use foreground-owned workers for new launches" },
        { value: "execution managed", label: "execution managed", description: "Use the managed runtime for new launches" },
        { value: "execution auto", label: "execution auto", description: "Try managed first, then direct if the runtime is unavailable" },
        { value: "execution inherit", label: "execution inherit", description: "Use the Harness runtime default" },
        { value: "history", label: "history", description: "Inspect or cancel waits from other sessions" },
        { value: "history dismiss", label: "history dismiss", description: "Dismiss unchanged historical attention notices" },
        { value: "settings", label: "settings", description: "Open delegation, concurrency, and timing settings" },
        { value: "cap", label: "cap <number>", description: "Set a positive concurrent subagent limit for this session" },
        { value: "tool-wait", label: "tool-wait <minutes>", description: "Set the session tool-wait alert time; 0 turns it off" },
        { value: "stuck", label: "stuck <minutes>", description: "Set the session no-progress alert time; 0 turns it off" },
        { value: "reset", label: "reset", description: "Reset session mode, cap, and timing alerts to saved defaults" },
        { value: "mode manual", label: "mode manual", description: "Delegate only when explicitly requested" },
        { value: "mode adaptive", label: "mode adaptive", description: "Delegate substantial independent work" },
        { value: "mode coordinator", label: "mode coordinator", description: "Delegate role-owned work by default" },
        { value: "save", label: "save", description: "Save the current mode, cap, and timing alerts as defaults" },
    ]);
    assert.deepEqual(subagentsArgumentCompletions(" mode a")?.map((entry) => entry.value), ["mode adaptive"]);
    assert.deepEqual(subagentsArgumentCompletions("execution i")?.map((entry) => entry.value), ["execution inherit"]);
    assert.equal(subagentsArgumentCompletions("mode invalid"), null);
    const command = harness().commands.get("subagents");
    assert.deepEqual(command.getArgumentCompletions("mode c").map((entry) => entry.value), ["mode coordinator"]);
    assert.match(command.description, /settings.*cap <number>.*tool-wait <minutes>.*save.*reset/);
});

test("session timing alerts validate, persist across reload, save, and reset independently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delegation-timing-"));
    const path = join(dir, "settings.json");
    setConfigPathForTests(path);
    try {
        const h = harness();
        const command = h.commands.get("subagents");
        const inspect = async () => (await h.tools.get("subagent_settings").execute()).structuredContent;
        const baseline = await inspect();

        await command.handler("tool-wait 3.5", h.ctx);
        let current = await inspect();
        assert.equal(current.toolWaitMinutes, 3.5);
        assert.equal(current.stuckMinutes, 10, "the no-progress time is unchanged");
        assert.deepEqual(current.timingSources, { toolWaitMinutes: "session", stuckMinutes: "default" });
        assert.notEqual(current.revision, baseline.revision, "an alert-time edit changes the settings revision");
        assert.deepEqual(h.entries.at(-1), {
            type: "custom", customType: "pi-better-subagents-timing", data: { version: 1, toolWaitMinutes: 3.5 },
        });

        const beforeInvalid = h.entries.length;
        for (const value of ["-1", "soon", "", "10081"]) {
            await command.handler(`tool-wait ${value}`, h.ctx);
            assert.equal(h.entries.length, beforeInvalid, `invalid ${JSON.stringify(value)} changes no history`);
            assert.equal(h.notifications.at(-1).level, "warning");
        }
        await command.handler("stuck 0", h.ctx);
        current = await inspect();
        assert.equal(current.stuckMinutes, 0, "0 disables only the no-progress alert");
        assert.equal(current.toolWaitMinutes, 3.5);
        assert.deepEqual(current.timingSources, { toolWaitMinutes: "session", stuckMinutes: "session" });

        // Reload restores both session overrides from the branch.
        await h.handlers.get("session_start")({}, { ...h.ctx, mode: "print", hasUI: false, cwd: process.cwd(), isIdle: () => true });
        current = await inspect();
        assert.equal(current.toolWaitMinutes, 3.5);
        assert.equal(current.stuckMinutes, 0);

        await command.handler("save", h.ctx);
        current = await inspect();
        assert.equal(current.toolWaitMinutes, 3.5);
        assert.equal(current.stuckMinutes, 0);
        assert.deepEqual(current.timingSources, { toolWaitMinutes: "config", stuckMinutes: "config" });
        assert.equal(loadConfig().toolWaitMinutes, 3.5);
        assert.equal(loadConfig().stuckMinutes, 0);
        const fresh = harness();
        assert.deepEqual(await (async () => (await fresh.tools.get("subagent_settings").execute()).structuredContent)(), current,
            "a new extension sees the saved timing defaults and revision");

        await command.handler("tool-wait 9", h.ctx);
        await command.handler("reset", h.ctx);
        current = await inspect();
        assert.equal(current.toolWaitMinutes, 3.5, "reset returns to the saved tool-wait default");
        assert.equal(current.stuckMinutes, 0);
    } finally {
        setConfigPathForTests(undefined);
        rmSync(dir, { recursive: true, force: true });
    }
});

test("effective timing alerts honor environment precedence and expose invalid environment values", async () => {
    const previous = {
        tool: process.env[TIMING_ENV.toolWait],
        stuck: process.env[TIMING_ENV.stuck],
    };
    setConfigForTests({ delegationMode: "adaptive", maxConcurrent: 4, toolWaitMinutes: 0, stuckMinutes: 0 });
    process.env[TIMING_ENV.toolWait] = "7";
    process.env[TIMING_ENV.stuck] = "13";
    try {
        const h = harness();
        const command = h.commands.get("subagents");
        const inspect = async () => (await h.tools.get("subagent_settings").execute()).structuredContent;

        let current = await inspect();
        assert.equal(current.toolWaitMinutes, 7);
        assert.equal(current.stuckMinutes, 13);
        assert.deepEqual(current.timingSources, { toolWaitMinutes: "environment", stuckMinutes: "environment" });
        assert.match(h.prompt(), /Timing alerts: tool wait 7m \(environment\); no progress 13m \(environment\)\./);
        let launched = resolveRunTiming({ settings: loadConfig(), env: process.env, startedAt: 0 });
        assert.equal(launched.toolWaitMs, 7 * 60_000, "inspection matches the value launch resolution uses");
        assert.equal(launched.stuckMs, 13 * 60_000);

        await command.handler("tool-wait 3", h.ctx);
        await command.handler("stuck 4", h.ctx);
        current = await inspect();
        assert.equal(current.toolWaitMinutes, 7, "environment still wins over the session override");
        assert.equal(current.stuckMinutes, 13);
        assert.deepEqual(current.timingSources, { toolWaitMinutes: "environment", stuckMinutes: "environment" });
        await command.handler("", h.ctx);
        assert.match(h.notifications.at(-1).message, /Tool-wait alert: 7 min\. No-progress alert: 13 min\./,
            "the settings summary matches the next launch");

        delete process.env[TIMING_ENV.toolWait];
        current = await inspect();
        assert.equal(current.toolWaitMinutes, 3, "removing the environment override reveals the session choice");
        assert.equal(current.timingSources.toolWaitMinutes, "session");
        assert.equal(current.stuckMinutes, 13);
        assert.equal(current.timingSources.stuckMinutes, "environment");

        delete process.env[TIMING_ENV.stuck];
        launched = resolveRunTiming({
            settings: { ...loadConfig(), toolWaitMinutes: 3, stuckMinutes: 4 },
            env: process.env, startedAt: 0,
        });
        assert.equal(launched.toolWaitMs, 3 * 60_000);
        assert.equal(launched.stuckMs, 4 * 60_000);

        process.env[TIMING_ENV.toolWait] = "soon";
        current = await inspect();
        assert.match(current.timingError, /PI_SUBAGENT_TOOL_WAIT_MINUTES must be a number of minutes/);
        assert.equal(current.timingSources.toolWaitMinutes, "environment", "an invalid environment value is not hidden");
        assert.match(h.prompt(), /Timing alert settings error: PI_SUBAGENT_TOOL_WAIT_MINUTES must be/);
    } finally {
        if (previous.tool === undefined) delete process.env[TIMING_ENV.toolWait];
        else process.env[TIMING_ENV.toolWait] = previous.tool;
        if (previous.stuck === undefined) delete process.env[TIMING_ENV.stuck];
        else process.env[TIMING_ENV.stuck] = previous.stuck;
        setConfigForTests(undefined);
    }
});

test("/subagents save confirms, preserves other config, and clears the session override", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delegation-save-"));
    const path = join(dir, "settings.json");
    writeFileSync(path, JSON.stringify({ piBetterHarness: { subagents: { defaultTools: "read", delegationMode: "adaptive" } } }));
    setConfigPathForTests(path);
    try {
        const h = harness();
        const command = h.commands.get("subagents");
        await command.handler("mode coordinator", h.ctx);
        await command.handler("cap 7", h.ctx);
        h.ctx.hasUI = true;
        h.ctx.ui.confirm = async () => false;
        await command.handler("save", h.ctx);
        assert.equal(JSON.parse(readFileSync(path, "utf8")).piBetterHarness.subagents.delegationMode, "adaptive");
        assert.match(h.notifications.at(-1).message, /unchanged/);
        h.ctx.ui.confirm = async () => true;
        await command.handler("save", h.ctx);
        const saved = JSON.parse(readFileSync(path, "utf8")).piBetterHarness.subagents;
        assert.equal(saved.delegationMode, "coordinator");
        assert.equal(saved.maxConcurrent, 7);
        assert.equal(saved.defaultTools, "read");
        assert.equal(h.entries.at(-1).data.mode, null);
        assert.equal(h.mode(), "coordinator");
        await h.handlers.get("session_start")({ reason: "reload" }, { ...h.ctx, mode: "print", hasUI: false, cwd: process.cwd(), sessionManager: h.ctx.sessionManager, isIdle: () => true });
        assert.equal(h.mode(), "coordinator", "a saved default survives reload after the session override is cleared");
        await command.handler("settings", h.ctx);
        assert.match(h.notifications.at(-1).message, /Concurrent subagents: 7\./);
    } finally {
        setConfigPathForTests(undefined);
        setConfigForTests(undefined);
        rmSync(dir, { recursive: true, force: true });
    }
});

test("/subagents reports config, changes only this session, rejects invalid args and injects current mode", async () => {
    setConfigForTests({ delegationMode: "manual" });
    try {
        const h = harness();
        const command = h.commands.get("subagents");
        assert.ok(command);
        await command.handler("", h.ctx);
        assert.match(h.notifications.at(-1).message, /^Delegation mode: manual\. Concurrent subagents: 6\./);
        assert.match(h.prompt(), /Delegation mode: manual/);
        await command.handler("mode coordinator", h.ctx);
        assert.equal(h.mode(), "coordinator");
        assert.match(h.prompt(), /Call agents_catalog/);
        await command.handler("mode adaptive extra", h.ctx);
        assert.match(h.notifications.at(-1).message, /Usage: \/subagents/);
        assert.equal(h.notifications.at(-1).level, "warning");
        assert.equal(h.mode(), "coordinator");
        await command.handler("mode adaptive", h.ctx);
        assert.match(h.prompt(), /Delegation mode: adaptive/);
        await h.handlers.get("session_start")({ reason: "reload" }, { ...h.ctx, mode: "print", hasUI: false, cwd: process.cwd(), sessionManager: { ...h.ctx.sessionManager, getSessionId: () => "test" }, isIdle: () => true });
        assert.equal(h.mode(), "adaptive");
        await command.handler("mode coordinator", h.ctx);
        await h.handlers.get("session_start")({ reason: "reload" }, { ...h.ctx, mode: "print", hasUI: false, cwd: process.cwd(), sessionManager: { ...h.ctx.sessionManager, getSessionId: () => "test" }, isIdle: () => true });
        assert.equal(h.mode(), "coordinator", "the session entry restores an override after reload");
        h.entries.length = 0;
        await h.handlers.get("session_tree")({ reason: "branch-change" }, h.ctx);
        assert.equal(h.mode(), "manual", "a branch without an override returns to the configured mode");
        const another = harness();
        assert.equal(another.mode(), "manual", "an override must not change config or another extension instance");
    } finally {
        setConfigForTests(undefined);
    }
});
