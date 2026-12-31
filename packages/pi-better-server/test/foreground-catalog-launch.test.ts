import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { describeSandboxSupport } from "../../pi-better-subagents/shared-sandbox-core.ts";
import { waitFor } from "./helpers.ts";
import { continuationModels, startContinuationModel } from "./support/subagent-offline-model.ts";

const primary = "openai.fixture/reviewer";
const later = "later/reviewer";
const offlineKey = "fixture-only-secret";
const launchOptions = { callback: false, tools: "read", exclude_tools: "report_assignment_result", skills: [], isolation: false };
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const startupDefault = "fixture-default-startup";
const updatedDefault = "fixture-default-updated";

function writeDefaultExtension(path: string, marker: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `export default function (pi) {
    pi.registerTool({ name: "fixture_unselected", label: "Unselected fixture", description: "Fixture tool",
        parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "fixture" }] }) });
    pi.on("before_agent_start", event => ({ systemPrompt: event.systemPrompt + "\\n" + ${JSON.stringify(marker)} }));
}\n`);
}

function captureChildLoadout(root: string, prompt: string) {
    const key = createHash("sha256").update(prompt).digest("hex");
    writeFileSync(join(root, `control-${key}.json`), JSON.stringify({ captureToolExchange: true }));
    return (tools: string[], marker?: string) => {
        const { toolNames, system } = read(join(root, `tool-loadout-${key}.json`));
        assert.deepEqual(toolNames, tools, prompt);
        assert.deepEqual(JSON.stringify(system).match(/fixture-default-(?:startup|updated)/g) ?? [], marker ? [marker] : [], prompt);
    };
}

function rpc(t: TestContext, teardown: Array<() => Promise<void>>, script: string, env: NodeJS.ProcessEnv) {
    const child = fork(new URL(script, import.meta.url), [], { env,
        execPath: script.endsWith("work-daemon.ts") ? env.PI_TEST_PRIVATE_RUNTIME_NODE : undefined,
        execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "", sequence = 0;
    child.stderr!.on("data", data => { stderr += data; });
    const exited = once(child, "exit");
    const message = (matches: (message: any) => boolean) => new Promise<any>((resolve, reject) => {
        function receive(value: unknown) {
            if (!matches(value)) return;
            cleanup(); resolve(value);
        }
        function exit() { cleanup(); reject(new Error(`${script} exited before its reply\n${stderr}`)); }
        function cleanup() { child.off("message", receive); child.off("exit", exit); }
        child.on("message", receive);
        child.once("exit", exit);
    });
    teardown.push(async () => {
        if (child.connected) child.send(script.endsWith("work-daemon.ts") ? "stop" : { action: "stop" });
        const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
        try { await exited; } finally { clearTimeout(kill); }
        if (stderr && child.exitCode !== 0) t.diagnostic(stderr.slice(-4000));
    });
    return { message, ready: message(value => value.ready), send(input: object) {
        const id = ++sequence, reply = message(value => value.id === id);
        child.send({ ...input, id });
        return reply;
    } };
}

for (const backend of ["embedded", "managed", "direct"] as const) test(`catalog inspection and ${backend} child launches agree at startup and after a model switch`, { timeout: 75_000 }, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "foreground-catalog-")));
    const agentDir = join(root, "agent"), cwd = join(root, "work");
    const socketDir = process.env.PI_TEST_CATALOG_SOCKET_DIR;
    const serverDir = backend === "managed" ? socketDir ?? realpathSync(mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "catalog-socket-"))) : undefined;
    mkdirSync(cwd);
    mkdirSync(join(agentDir, "agents", "agents"), { recursive: true });
    const requests: string[] = [];
    const service = await startContinuationModel(root, prompt => requests.push(prompt));
    const teardown: Array<() => Promise<void>> = [];
    let passed = false;
    t.after(async () => {
        try {
            for (const stop of teardown.reverse()) await stop();
        } finally {
            await service.close();
            if (passed) rmSync(root, { recursive: true, force: true });
            else t.diagnostic(`Offline launch fixture retained at ${root}`);
            if (!socketDir && serverDir) rmSync(serverDir, { recursive: true, force: true });
        }
    });
    const extensions: string[] = [];
    function provider(packageName: string, name: string, ids: string[]) {
        const dir = join(agentDir, "npm", "node_modules", packageName);
        mkdirSync(dir, { recursive: true });
        const manifest = { name: packageName, type: "module", pi: { extensions: ["./index.mjs"] } };
        writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
        const base = continuationModels(service.baseUrl).providers.test;
        const config = { ...base, apiKey: offlineKey, headers: { "X-Test": "fixture-header" }, models: ids.map(id => ({ ...base.models[0], id, reasoning: true, thinkingLevelMap: { xhigh: "fixture-xhigh" } })) };
        const extension = join(dir, "index.mjs");
        writeFileSync(extension, `import { appendFileSync } from "node:fs";
export default function (pi) {
    appendFileSync(${JSON.stringify(join(root, "loaded.log"))}, JSON.stringify({ provider: ${JSON.stringify(name)}, pid: process.pid }) + "\\n");
    pi.registerProvider(${JSON.stringify(name)}, ${JSON.stringify(config)});
}`);
        extensions.push(extension);
    }
    provider("pi-provider-litellm", "litellm", [primary]);
    provider("pi-xai-oauth", "xai", ["grok-fixture"]);
    provider("pi-foreground-later", "next", [later]);
    // Keep even an unintended SDK fallback on the local test transport.
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(continuationModels(service.baseUrl)));
    const modules = join(agentDir, "npm", "node_modules");
    const router = join(modules, "pi-foreground-router"), bridge = join(modules, "pi-foreground-model-bridge");
    mkdirSync(router);
    mkdirSync(bridge);
    writeFileSync(join(router, "package.json"), JSON.stringify({ name: "pi-foreground-router", type: "module",
        pi: { extensions: ["./index.mjs"], childDependencies: ["npm:pi-foreground-model-bridge"], childRequirements: "./requirements.mjs" } }));
    writeFileSync(join(bridge, "package.json"), JSON.stringify({ name: "pi-foreground-model-bridge", type: "module",
        pi: { extensions: ["./index.mjs"], childDependencies: ["npm:pi-xai-oauth"] } }));
    writeFileSync(join(bridge, "index.mjs"), "export default () => {};\n");
    writeFileSync(join(router, "requirements.mjs"), 'export default ({model}) => model === "router/review" ? { providers: ["xai"], modelGroups: [{ provider: "xai", ids: ["grok-fixture"] }] } : undefined;\n');
    writeFileSync(join(router, "index.mjs"), `export default function (pi) {
    let registry;
    pi.on("session_start", (_event, ctx) => { registry = ctx.modelRegistry; });
    pi.registerVirtualModel({ provider: "router", id: "review", name: "Offline reviewer route", thinkingLevels: ["off", "medium"],
        route: ({ thinkingLevel }) => ({ model: registry.find("xai", "grok-fixture"), thinkingLevel }) });
    pi.registerVirtualModel({ provider: "router", id: "undeclared", name: "Route without child requirements",
        route: () => ({ model: registry.find("xai", "grok-fixture") }) });
}\n`);
    extensions.push(join(router, "index.mjs"));
    const defaultFile = join(agentDir, "extensions", "default-fixture.mjs");
    const defaultPackage = "pi-foreground-default-fixture";
    const defaultPackageDir = join(modules, defaultPackage);
    writeDefaultExtension(defaultFile, startupDefault);
    writeDefaultExtension(join(defaultPackageDir, "index.mjs"), updatedDefault);
    writeFileSync(join(defaultPackageDir, "package.json"), JSON.stringify({ name: defaultPackage, type: "module",
        pi: { extensions: ["./index.mjs"] } }));
    const writeSettings = (defaultExtensions?: string | string[]) => writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piBetterHarness: { subagents: {
        ...(backend === "embedded" ? {} : { executionMode: backend }), defaultTools: "read", maxConcurrent: 4,
        providerExtensions: { xai: "npm:pi-xai-oauth", next: "npm:pi-foreground-later", router: "npm:pi-foreground-router" },
        defaultExtensions,
    } } }));
    writeSettings([defaultFile]);
    writeFileSync(join(agentDir, "agents", "agents", "second.md"), "---\nschema: pi-agent/v1\nkind: agent\nid: agent.second\nname: Second reviewer\nroleId: role.reviewer\n---\nReview the fixture.\n");
    let path = process.env.PATH;
    if (backend === "direct" && process.platform !== "win32") {
        // This also selects the alternate SDK's npm bin in the copied CI compatibility fixture.
        const sdkBin = fileURLToPath(new URL("../../../.bin/", import.meta.resolve("@earendil-works/pi-coding-agent")));
        assert.ok(existsSync(join(sdkBin, "pi")), `Missing installed Pi CLI in ${sdkBin}`);
        path = [sdkBin, dirname(process.execPath), path].filter(Boolean).join(delimiter);
    }
    const env = { PATH: path, HOME: root, TMPDIR: root, PI_CODING_AGENT_DIR: agentDir,
        PI_SERVER_DIR: serverDir, PI_OFFLINE: "1", PI_SANDBOX_RECOVERY_SNAPSHOT: "off", CATALOG_WORKSPACE: cwd, CATALOG_BACKEND: backend,
        CATALOG_EXTENSIONS: JSON.stringify(extensions), CATALOG_CURRENT: JSON.stringify(["litellm", primary]),
        ...(process.env.PI_TEST_PRIVATE_RUNTIME_NODE && { PI_TEST_PRIVATE_RUNTIME_NODE: process.env.PI_TEST_PRIVATE_RUNTIME_NODE }) };
    try {
        if (backend === "managed") {
            const daemon = rpc(t, teardown, "./support/work-daemon.ts", env);
            await daemon.ready;
            writeFileSync(join(agentDir, "server-registration-v1.json"), JSON.stringify({ version: 1, agentDir, serverDir }));
        }
        const foreground = rpc(t, teardown, "./support/foreground-catalog-sdk.mjs", env);
        const state = await foreground.ready;
        assert.equal(state.decision.backends.subagents, backend, JSON.stringify(state.decision));
        const call = (tool: string, params: object, grant?: string) => foreground.send({ tool, params, grant });
        const model = `litellm/${primary}`;
        const inspectReviewer = async (expectedModel: string) => {
            const inspect = await call("agents_catalog", { action: "inspect", id: "reviewer" });
            assert.equal(inspect.error, undefined, inspect.error);
            const lines = inspect.result.content.flatMap(({ text }: { text: string }) => text.split("\n"));
            assert.ok(lines.includes(`actual model: "${expectedModel}"`), lines.join("\n"));
            assert.ok(lines.includes("availability: available"), lines.join("\n"));
            assert.ok(lines.includes('actual effort: "medium"'), lines.join("\n"));
            return inspect.reads;
        };
        await inspectReviewer(model);
        async function terminalMeta(log: string) {
            const metaPath = join(dirname(log), "meta.json");
            return waitFor(`${backend} child ${log} terminal metadata`, () => {
                if (!existsSync(metaPath)) return;
                const value = read(metaPath);
                return value.endedAt ? value : undefined;
            }, 18_000);
        }
        async function verifyChild(log: string, provider: string, model: string, effort?: string) {
            const meta = await terminalMeta(log);
            const output = readFileSync(log, "utf8");
            assert.equal(meta.status, "completed", output.slice(-2000));
            const response = output.split("\n").filter(line => line.startsWith("{"))
                .map(line => JSON.parse(line)).find(event => event.type === "message_end" && event.message?.role === "assistant");
            assert.equal(response?.message.provider, provider);
            assert.equal(response?.message.model, model);
            assert.match(JSON.stringify(response?.message.content), /INITIAL ANSWER/);
            if (effort) assert.equal(meta.catalog.effortSelection.actual, effort);
            return meta;
        }
        const logFor = (receipt: any) => {
            const log = receipt.result.content[0].text.match(/^Log: (.+)$/m)?.[1];
            assert.ok(log, JSON.stringify(receipt.result));
            return log;
        };
        const launch = async (selection: object, prompt: string, grant?: string) => {
            const receipt = await call("subagent_spawn", { ...launchOptions, prompt, ...selection }, grant);
            assert.equal(receipt.error, undefined, receipt.error);
            assert.equal(receipt.result.details.executionMode, backend);
            assert.equal(receipt.result.details.launched, true);
            return receipt;
        };
        const laterModel = `next/${later}`;
        const verifyInherited = async (provider: string, id: string, reads: number) => {
            const child = await launch({}, `${backend} inherit ${provider}`);
            assert.equal(child.reads, reads, "ordinary inheritance must not enumerate the foreground catalog");
            assert.equal((await verifyChild(logFor(child), provider, id)).model, `${provider}/${id}`);
        };
        const switchForeground = async () => {
            const switched = await foreground.send({ action: "switch", params: { current: ["next", later], remove: "litellm" } });
            assert.equal(switched.error, undefined, switched.error);
            assert.equal(switched.sessionId, state.sessionId);
        };
        const verifyUpdatedFallback = async () => {
            const readsBeforeLaunch = await inspectReviewer(laterModel);
            const next = await launch({ role: "reviewer" }, "after foreground switch");
            assert.equal(next.reads, readsBeforeLaunch + 1);
            assert.equal((await verifyChild(logFor(next), "next", later, "medium")).model, laterModel);
            await verifyInherited("next", later, next.reads);
            t.diagnostic(`${backend}: same-session switch ${model} → ${laterModel}, inspection and actual fallback response agree at medium`);
            return next.reads;
        };
        const fallback = await launch({ role: "reviewer" }, `${backend} fallback`, backend === "direct" ? undefined : "inspect");
        const runs = dirname(dirname(logFor(fallback)));
        assert.equal((await verifyChild(logFor(fallback), "litellm", primary, "medium")).model, model);
        if (backend !== "direct") {
            assert.equal(fallback.modelView.current, model);
            const available = fallback.modelView.available;
            assert.deepEqual(available.find((row: any) => row.provider === "litellm" && row.id === primary), {
                provider: "litellm", id: primary, reasoning: true, virtual: false, thinkingLevelMap: { xhigh: "fixture-xhigh" },
            });
            assert.equal(available.find((row: any) => row.provider === "router" && row.id === "review").virtual, true);
            assert.doesNotMatch(JSON.stringify(fallback.modelView), /fixture-only-secret|fixture-header|127\.0\.0\.1|index\.mjs/);
        }
        const explicit = await launch({ role: "reviewer", model, thinking: "xhigh" }, `${backend} explicit`);
        assert.equal((await verifyChild(logFor(explicit), "litellm", primary, "xhigh")).model, model);
        const roleFreePrompt = `${backend} role-free`;
        const checkStartupDefault = captureChildLoadout(root, roleFreePrompt);
        const roleFree = await launch({ model }, roleFreePrompt);
        assert.equal(roleFree.reads, explicit.reads);
        assert.equal((await verifyChild(logFor(roleFree), "litellm", primary)).model, model);
        checkStartupDefault(["read"], startupDefault);
        writeSettings(`npm:${defaultPackage}`);
        const checkUpdatedDefault = captureChildLoadout(root, `${backend} inherit litellm`);
        await verifyInherited("litellm", primary, roleFree.reads);
        checkUpdatedDefault(["read"], updatedDefault);
        const countStarts = () => readdirSync(runs).length;
        const beforeRejected = countStarts();
        const rejected = await call("subagent_spawn", { ...launchOptions, prompt: "missing explicit", role: "reviewer", model: "litellm/missing" });
        assert.match(rejected.error, /Explicit invocation model litellm\/missing is not in the foreground available set/);
        const catalogOptions = { ...launchOptions, role: "reviewer", model };
        for (const [tool, params] of [
            ["subagent_spawn", { ...catalogOptions, prompt: "malformed foreground model" }],
            ["subagent_spawn_batch", { shared: catalogOptions, jobs: [{ prompt: "malformed foreground batch" }] }],
        ] as const) {
            const malformed = await foreground.send({ tool, params, action: "malformed-availability" });
            assert.match(malformed.error, /Cannot read foreground model availability.*No child was started/);
        }
        assert.equal(requests.length, 4);
        assert.equal(countStarts(), beforeRejected);
        t.diagnostic(`${backend}: inspected ${model}, four actual child responses, unavailable explicit choice and malformed single/batch contexts blocked`);
        if (backend === "embedded") {
            const loadedBy = (pid: number) => readFileSync(join(root, "loaded.log"), "utf8").trim().split("\n")
                .map(line => JSON.parse(line)).filter(load => load.pid === pid).map(load => load.provider);
            const xai = await launch({ role: "reviewer", model: "xai/grok-fixture" }, "mapped xAI");
            const xaiRun = await verifyChild(logFor(xai), "xai", "grok-fixture", "medium");
            assert.deepEqual(loadedBy(xaiRun.pid), ["xai"]);
            const virtual = await launch({ role: "reviewer", model: "router/review" }, "virtual to xAI");
            const routed = await verifyChild(logFor(virtual), "xai", "grok-fixture", "medium");
            assert.equal(routed.model, "router/review");
            assert.deepEqual(loadedBy(routed.pid), ["xai"]);
            const prior = countStarts();
            renameSync(bridge, `${bridge}.removed`);
            try {
                const absent = await call("subagent_spawn", { ...launchOptions, prompt: "virtual with missing dependency", role: "reviewer", model: "router/review" });
                assert.match(absent.error, /Child dependency npm:pi-foreground-model-bridge .* is not installed/);
            } finally { renameSync(`${bridge}.removed`, bridge); }
            assert.equal(countStarts(), prior);
            const xaiExtension = join(modules, "pi-xai-oauth", "index.mjs");
            const xaiSource = readFileSync(xaiExtension, "utf8"), callsBeforePreflight = requests.length;
            // Keep the provider available while removing the specific model required by the route.
            const substitute = continuationModels(service.baseUrl).providers.test;
            writeFileSync(xaiExtension, `export default pi => pi.registerProvider("xai", ${JSON.stringify(substitute)});\n`);
            try {
                const failed = await launch({ role: "reviewer", model: "router/review" }, "virtual with unavailable child model group");
                const log = logFor(failed), meta = await terminalMeta(log);
                assert.equal(meta.status, "failed");
                assert.equal(meta.model, "router/review");
                assert.match(readFileSync(log, "utf8"), /Child has no available candidate for xai: grok-fixture/);
                assert.equal(requests.length, callsBeforePreflight);
                assert.equal(countStarts(), prior + 1, "preflight failure must not start a replacement worker");
            } finally { writeFileSync(xaiExtension, xaiSource); }
            t.diagnostic("embedded: mapped xAI and virtual/transitive xAI response, only xAI loaded in each child, missing package blocked and missing child model group failed preflight once");

            const beforeGrantFailures = countStarts();
            for (const [grant, error] of [["missing", /Missing foreground model view/], ["version", /Unsupported subagent launch grant version/], ["malformed", /Invalid foreground model view/]] as const) {
                const refused = await call("subagent_spawn", { ...launchOptions, prompt: `reject ${grant} view`, role: "reviewer" }, grant);
                assert.match(refused.error, error);
                assert.match(refused.error, /No child was started/);
            }
            const oversized = await call("subagent_spawn", { ...launchOptions, prompt: "\u00e9".repeat(524288), role: "reviewer" });
            assert.match(oversized.error, /exceeds the 1 MiB limit.*No child was started/);
            assert.equal(countStarts(), beforeGrantFailures);
            t.diagnostic("embedded: grant field allowlist observed on disk, missing/malformed/incompatible/oversize grants produced zero starts");

            const peer = rpc(t, teardown, "./support/foreground-catalog-sdk.mjs", { ...env,
                CATALOG_CURRENT: JSON.stringify(["next", later]), CATALOG_REMOVE: JSON.stringify(["litellm"]) });
            const peerState = await peer.ready;
            assert.notEqual(peerState.sessionId, state.sessionId);
            const readBaseline = await foreground.send({});
            const beforeOverlap = countStarts();
            await foreground.send({ action: "pause" });
            const paused = foreground.message(value => value.paused);
            const batch = call("subagent_spawn_batch", { shared: { ...launchOptions, role: "reviewer" },
                jobs: [{ prompt: "shared reviewer batch" }, { prompt: "named reviewer batch", agent: "agent.second" }] });
            assert.equal((await paused).reads, readBaseline.reads + 1);
            const other = await peer.send({ tool: "subagent_spawn", params: { ...launchOptions, role: "reviewer", prompt: "overlapping peer" } });
            assert.equal(other.error, undefined, other.error);
            assert.equal(other.reads, 1);
            assert.equal(other.result.details.executionMode, "embedded");
            assert.equal((await verifyChild(logFor(other), "next", later, "medium")).model, `next/${later}`);
            // A terminal meta file can appear before the shared coordinator commits the receipt.
            await waitFor("peer's committed terminal receipt", async () => {
                const result = await peer.send({ tool: "subagent_result", params: { id: other.result.details.runId } });
                assert.equal(result.error, undefined, result.error);
                return result.result?.details?.status === "completed" || undefined;
            });
            assert.equal(countStarts(), beforeOverlap + 1, "Only the peer child starts while the batch waits");
            await switchForeground();
            await foreground.send({ action: "resume" });
            const old = await batch;
            assert.equal(old.error, undefined, old.error);
            assert.equal(old.reads, readBaseline.reads + 1);
            async function checkBatch(receipt: any, expected: Array<{ provider: string; id: string; catalog?: string }>) {
                assert.equal(receipt.error, undefined, receipt.error);
                const { launched, failed, skipped, executionMode } = receipt.result.details;
                assert.equal(executionMode, backend);
                assert.deepEqual(failed, []);
                assert.deepEqual(skipped, []);
                assert.equal(launched.length, expected.length);
                for (const [index, { provider, id, catalog }] of expected.entries()) {
                    const meta = await verifyChild(join(runs, launched[index].id, "output.log"), provider, id);
                    assert.equal(meta.model, `${provider}/${id}`);
                    assert.equal(meta.catalog?.id, catalog);
                }
            }
            await checkBatch(old, [{ provider: "litellm", id: primary, catalog: "role.reviewer" }, { provider: "litellm", id: primary, catalog: "agent.second" }]);
            const updatedReads = await verifyUpdatedFallback();
            const mixed = await call("subagent_spawn_batch", { shared: launchOptions,
                jobs: [{ prompt: "mixed role", role: "reviewer" }, { prompt: "mixed no selector", model }] });
            assert.equal(mixed.reads, updatedReads + 1);
            await checkBatch(mixed, [{ provider: "next", id: later, catalog: "role.reviewer" }, { provider: "litellm", id: primary }]);
            t.diagnostic("embedded: one pre-wait read for shared role and named override, next launch refreshed, role-free mixed job and overlapping peer preserved their choices");
            const measurements = [];
            for (const count of [1, 16]) {
                const before = await foreground.send({ action: "observers", params: { count } });
                assert.equal(before.error, undefined, before.error);
                const calls = requests.length, starts = countStarts();
                const measured = await launch({ role: "reviewer" }, `with ${count} unrelated sessions`);
                await verifyChild(logFor(measured), "next", later, "medium");
                const after = await foreground.send({});
                measurements.push({ reads: after.reads - before.reads, notifications: after.notifications - before.notifications,
                    unrelatedDeliveries: after.deliveries - before.deliveries, starts: countStarts() - starts, modelCalls: requests.length - calls });
            }
            const oneLaunch = { reads: 1, notifications: 0, unrelatedDeliveries: 0, starts: 1, modelCalls: 1 };
            assert.deepEqual(measurements, [oneLaunch, oneLaunch]);
            t.diagnostic(`embedded: with 1 and 16 unrelated subscriptions ${JSON.stringify(measurements)}`);

            const support = describeSandboxSupport();
            const requiredBackend = process.env.PI_SANDBOX_REQUIRE_BACKEND;
            if (requiredBackend) {
                assert.ok(support.supported, support.supported ? undefined : support.reason);
                assert.equal(support.backend, requiredBackend);
            }
            if (support.supported) {
                const projectSettings = join(cwd, ".pi", "settings.json");
                mkdirSync(dirname(projectSettings), { recursive: true });
                writeFileSync(projectSettings, JSON.stringify({ piBetterHarness: { subagents: { defaultExtensions: `npm:${defaultPackage}` } } }));
                const verifySandboxedDefault = async (prompt: string, marker?: string) => {
                    const checkLoadout = captureChildLoadout(root, prompt);
                    const receipt = await launch({ sandbox: true }, prompt);
                    const log = logFor(receipt);
                    const meta = await verifyChild(log, "next", later);
                    assert.equal(meta.taskRuntime, true);
                    assert.match(readFileSync(log, "utf8"), /"type"\s*:\s*"task_sandbox_ready"/);
                    checkLoadout(["read", "failure_disposition"], marker);
                    return meta.sessionId;
                };
                writeSettings();
                await verifySandboxedDefault("sandbox with project-only defaults");
                writeSettings([defaultFile]);
                const originalSession = await verifySandboxedDefault("sandbox with user default", startupDefault);
                writeSettings(`npm:${defaultPackage}`);
                const prompt = "continue with original sandbox defaults";
                const checkResumed = captureChildLoadout(root, prompt);
                const resumed = await call("subagent_spawn", { session_id: originalSession, prompt, callback: false });
                assert.equal(resumed.error, undefined, resumed.error);
                const continued = await terminalMeta(logFor(resumed));
                assert.equal(continued.status, "completed", readFileSync(logFor(resumed), "utf8").slice(-2000));
                assert.equal(continued.sessionId, originalSession);
                checkResumed(["read", "failure_disposition"], startupDefault);

                const projectExtension = join(cwd, "project-extension");
                const marker = join(root, "project-child-requirements-loaded");
                mkdirSync(projectExtension);
                writeFileSync(join(projectExtension, "package.json"), JSON.stringify({ name: "pi-foreground-project-fixture", type: "module",
                    pi: { extensions: ["./index.mjs"], childRequirements: "./requirements.mjs" } }));
                writeFileSync(join(projectExtension, "index.mjs"), "export default () => {};\n");
                writeFileSync(join(projectExtension, "requirements.mjs"), `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "loaded");
export default () => undefined;\n`);
                writeSettings([projectExtension]);
                const beforeRefusal = countStarts(), requestsBeforeRefusal = requests.length;
                const refused = await call("subagent_spawn", { ...launchOptions, sandbox: true, prompt: "reject project-owned default" });
                assert.equal(existsSync(marker), false, "project childRequirements was imported before defaultExtensions admission");
                assert.match(refused.error ?? "", /defaultExtensions/);
                assert.equal(countStarts(), beforeRefusal);
                assert.equal(requests.length, requestsBeforeRefusal);
                writeSettings(`npm:${defaultPackage}`);
            } else {
                t.diagnostic(`Sandbox defaultExtensions coverage skipped: ${support.reason}`);
            }
        } else {
            await switchForeground();
            await verifyUpdatedFallback();
        }
        const switched = await foreground.send({ action: "switch", params: { current: ["router", "undeclared"], remove: "next" } });
        assert.equal(switched.error, undefined, switched.error);
        const starts = countStarts();
        const refused = await call("subagent_spawn", { ...launchOptions, prompt: "inherit undeclared route" });
        assert.match(refused.error, /Virtual model router\/undeclared has no mapped supplier with a childRequirements contract/);
        assert.equal(countStarts(), starts, "an undeclared virtual model must fail before a child starts");
        passed = true;
    } catch (error) {
        t.diagnostic(`First failure evidence at ${root}`);
        throw error;
    }
});
