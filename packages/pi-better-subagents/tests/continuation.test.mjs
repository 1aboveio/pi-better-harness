/**
 * Completed-subagent continuation (#owner-continuation).
 *
 * Real SDK foregrounds invoke registered tools through the managed server.
 * Workers run the fixed bootstrap and the SDK's real model transport against
 * an offline provider. A read-only worker observer records actual argv and
 * native history; no fixture creates or appends worker session messages.
 *
 * Covered contract:
 * - every launch saves its native conversation durably, and `subagent_spawn`
 *   with `session_id` continues the LATEST attempt of that saved conversation;
 * - a continuation allocates a NEW attempt/run id, keeps the SAME native
 *   session id and history, records `resumedFrom` lineage, and leaves the old
 *   log/result/callback/timing evidence immutable;
 * - a parked conversation occupies zero capacity slots and a continued attempt
 *   occupies one;
 * - one conversation admits one writer (admission refusal + cross-process lease
 *   with conservative stale recovery);
 * - cleanup keeps durable saved history and its owned workspace, while legacy
 *   retention records remain honored by cleanup until they are released;
 * - a different foreground session may continue a saved conversation
 *   (foreground ownership is provenance, not an admission gate); the continued
 *   attempt's callback origin moves to the invoking foreground and the
 *   single-writer lease still admits exactly one writer;
 * - a missing session id, missing history/workspace, a conflicting launch-only
 *   option, and a stricter current human permission profile all refuse instead
 *   of silently changing or recreating the conversation;
 * - single launches and batch jobs both expose the saved session id, and a
 *   batch may mix fresh jobs with continuation jobs independently.
 *
 * @covers subagent.continuation
 * @level integration
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { continuationFixture } from "./managed-continuation-fixture.mjs";
import { splitNativeFraming } from "../../pi-better-server/test/support/native-message-framing.mjs";

// Hermetic registry + child artifacts: everything this file writes lives under
// one per-run temp directory, never a checked-in path or the machine registry.
const evidenceRoot = fileURLToPath(new URL("../../../.work/761/", import.meta.url));
mkdirSync(evidenceRoot, { recursive: true });
const RUNTIME = mkdtempSync(join(evidenceRoot, "subagent-continuation-"));
// Give fixture providers their own package boundary inside a Harness checkout.
writeFileSync(join(RUNTIME, "package.json"), JSON.stringify({ name: "continuation-fixture", type: "module" }));
process.env.TMPDIR = RUNTIME;
process.env.PI_CODING_AGENT_DIR = join(RUNTIME, "agent");
process.env.PI_SUBAGENT_DURABLE_DIR = join(RUNTIME, "agent/subagents");
const ARTIFACTS = join(RUNTIME, "children");
mkdirSync(ARTIFACTS, { recursive: true });
const {
    baseDir,
    listMetas,
    logPathFor,
    nextRunId,
    processStartToken,
    readMeta,
    runDir,
    sessionsDir,
    taskWorkspaceDir,
    writeMeta,
} = await import("../registry.ts");
const {
    ConversationBusyError,
    acquireConversationLease,
    conversationLeaseDir,
    findSavedConversation,
    markRetentionReleased,
    ownedByOrigin,
    planContinuation,
    readConversationLease,
    readRetention,
    retainConversation,
    retainedSessionIds,
} = await import("../continuation.ts");
const { runDailyCleanupOnce, enforceRegistrySizeCapOnce } = await import("../cleanup.ts");
const { killProcessTree, processExists } = await import("../spawn.ts");
const { readOutcome, outcomeTranscriptReceipt } = await import("../assignment-outcomes.ts");

const DAY_MS = 24 * 60 * 60 * 1000;
// This provider deliberately returns prose without reporting, so each completed
// attempt also saves the answer to its one completion correction.
const correctionAnswer = { role: "assistant", text: "FOLLOWUP:The assignment has no accepted report. This is the one completion correction for this execution attempt, within its original authority and deadline. Finish available remaining work, inspect and acknowledge any outstanding operation evidence, then call report_assignment_result with workspace evidence. If progress is blocked or work remains, report incomplete with remaining_work and the concrete blocker. Do not claim completion from process exit or final prose." };
const WORKSPACE = join(RUNTIME, "workspace");
mkdirSync(WORKSPACE, { recursive: true });

const policyMain = { enabled: false, projectFiles: "read-write", outsideProject: "read", storedCredentials: "read", commands: true, network: true };
const policyChildEnforced = { ...policyMain, enabled: true };

const fixture = await continuationFixture({ root: RUNTIME, artifacts: ARTIFACTS, workspace: WORKSPACE });
const { makeHarness } = fixture;

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 20 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await fn();
        if (value) return value;
        if (Date.now() > deadline) return undefined;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
}

async function deliveredOutcome(h, id, timeoutMs) {
    const receipt = await waitFor(() => {
        const meta = readMeta(id);
        const outcome = readOutcome(meta);
        return meta.completionCallbackSentAt !== undefined && outcome?.deliveryReceipt && outcomeTranscriptReceipt(h.ctx.sessionManager.getBranch(), outcome.eventId) ? outcome.deliveryReceipt : undefined;
    }, { timeoutMs });
    assert.ok(receipt, "the completion has a durable recipient receipt");
    const outcome = readOutcome(readMeta(id));
    assert.equal(outcome.recipient.sessionId, h.ctx.sessionManager.getSessionId());
    assert.equal(outcomeTranscriptReceipt(h.ctx.sessionManager.getBranch(), outcome.eventId), receipt.entryId);
    assert.equal(completionCallbacks(h, id).length, 1, "the recorded recipient received exactly one callback");
    return readMeta(id);
}

async function waitTerminal(id) {
    const meta = await waitFor(() => {
        const current = readMeta(id);
        return current && current.status !== "running" && current.status !== "orphaned" ? current : undefined;
    });
    assert.ok(meta, `run ${id} never reached a terminal status`);
    if (!await waitFor(() => fixture.observedTerminal(id))) throw new Error(`run ${id} never reached a terminal shared observation`);
    return meta;
}

function idOf(result) {
    const text = result.content[0].text;
    const match = text.match(/id=(\S+)/);
    assert.ok(match, `no run id in tool output: ${text}`);
    return match[1];
}

async function spawnRun(h, params) {
    const result = await h.tools.get("subagent_spawn").execute("tc", {
        prompt: "INITIAL TASK", clean: true, sandbox: false, cwd: WORKSPACE, ...params,
    }, undefined, undefined, h.ctx);
    return idOf(result);
}

async function resumeRun(h, params) {
    // Public continuation API: the saved conversation's exact native session id,
    // never the prior run id (which only names that attempt's own evidence).
    const { id, ...rest } = params;
    const prior = readMeta(id);
    assert.ok(prior, `no saved attempt ${id} to continue`);
    return h.tools.get("subagent_spawn").execute(
        "tc", { ...rest, session_id: prior.sessionId }, undefined, undefined, h.ctx,
    );
}

async function resultText(h, id) {
    return (await h.tools.get("subagent_result").execute("tc", { id }, undefined, undefined, h.ctx)).content[0].text;
}

/**
 * Result bytes read with `all:true`, so the scope key is not derived from which
 * foreground happens to be active. Used to compare prior evidence before and
 * after another foreground session touched the run.
 */
async function evidenceResultText(h, id) {
    return (await h.tools.get("subagent_result").execute("tc", { id, all: true }, undefined, undefined, h.ctx)).content[0].text;
}

async function runningCount(h) {
    const result = await h.tools.get("subagent_settings").execute("tc", {}, undefined, undefined, h.ctx);
    return result.details.runningCount;
}

function childRecord(pid) {
    return JSON.parse(readFileSync(join(ARTIFACTS, `${pid}.json`), "utf-8"));
}

function sessionMessages(path) {
    const messages = readFileSync(path, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.type === "message")
        .map((entry) => ({
            role: entry.message.role,
            text: typeof entry.message.content === "string" ? entry.message.content
                : (entry.message.content ?? []).map((block) => block.text ?? "").join(""),
        }));
    return splitNativeFraming(messages).conversation;
}

function sessionHeader(path) {
    return JSON.parse(readFileSync(path, "utf-8").split("\n")[0]);
}

/** Completion callbacks a harness received that mention one run id. */
function completionCallbacks(h, id) {
    return h.sent.filter((entry) => entry.message?.customType === "background-completion-batch"
        && String(entry.message.content ?? "").includes(id));
}

async function reap(ids) {
    for (const id of ids) {
        const meta = readMeta(id);
        if (meta && (meta.status === "running" || meta.status === "orphaned")) killProcessTree(meta.pid, "SIGKILL");
    }
    for (const id of ids) {
        await waitFor(() => {
            const meta = readMeta(id);
            return !meta || (meta.status !== "running" && meta.status !== "orphaned");
        }, { timeoutMs: 4000 });
    }
}

function removeRun(id) {
    rmSync(runDir(id), { recursive: true, force: true });
}

after(async () => {
    delete process.env.PI_CONTINUATION_SLEEP_MS;
    await fixture.close();
    rmSync(RUNTIME, { recursive: true, force: true });
});

describe("sandbox tool loading and use permissions (ADR 0027)", () => {
    it("the managed server rejects an isolated launch with no optional tool provider before publishing a run", async () => {
        const h = makeHarness({ policy: { state: "enabled", permissions: policyMain,
            subagentPermissions: policyMain, subagentTools: { applyPatch: true, trusted: [] } } });
        try {
            const before = listMetas().map(meta => meta.id).sort();
            await assert.rejects(spawnRun(h, { clean: false, sandbox: undefined, model: "test/model",
                tools: "read,edit,missing_optional_tool", callback: false }), /missing_optional_tool.*toolExtensions/s);
            assert.deepEqual(listMetas().map(meta => meta.id).sort(), before);
        } finally {
            await h.shutdown();
        }
    });

    for (const [checked, explicit, inherit] of [[false, false, false], [true, false, false], [false, true, false], [false, false, true]]) {
        it(`an editable SDK worker applies a real patch (checkbox ${checked}, explicit ${explicit}, inherit ${inherit})`, async (t) => {
            const timing = { startedAt: Date.now() };
            const settingsPath = join(RUNTIME, "agent", "settings.json");
            const saved = readFileSync(settingsPath, "utf8");
            const settings = JSON.parse(saved);
            settings.piBetterHarness.subagents.defaultTools = "read,edit,write";
            settings.piBetterHarness.subagents.inheritExtensions = inherit;
            writeFileSync(settingsPath, JSON.stringify(settings));
            const filename = `default-patch-${checked}-${explicit}-${inherit}.txt`;
            const prompt = `Create ${filename}`;
            const key = createHash("sha256").update(prompt).digest("hex");
            writeFileSync(join(ARTIFACTS, `tool-call-${key}.json`), JSON.stringify({
                name: "apply_patch", arguments: { input: `*** Begin Patch\n*** Add File: ${filename}\n+verified\n*** End Patch` },
            }));
            const h = makeHarness({ policy: { state: "enabled", permissions: policyMain,
                subagentPermissions: { ...policyMain, projectFiles: "read" },
                subagentTools: { applyPatch: checked, trusted: [] } } });
            let id;
            t.after(async () => {
                try {
                    try {
                        await reap(id ? [id] : []);
                        await h.shutdown();
                    } finally {
                        writeFileSync(settingsPath, saved);
                    }
                } catch (error) {
                    t.diagnostic(`Editable SDK worker cleanup failed: ${error.stack ?? error}`);
                    throw error;
                }
            });
            try {
                await h.ready;
                timing.sdkReadyAt = Date.now();
                id = await spawnRun(h, { prompt, clean: false, sandbox: undefined, model: "test/model",
                    ...(explicit ? { tools: "read,apply_patch" } : {}), callback: false });
                timing.launchReturnedAt = Date.now();
                const meta = await waitTerminal(id);
                timing.terminalObservedAt = Date.now();
                assert.equal(meta.status, "completed", readFileSync(logPathFor(id), "utf8"));
                assert.equal(meta.recipe.sandbox, false);
                assert.ok(meta.recipe.tools.split(",").includes("apply_patch"));
                assert.equal(readFileSync(join(WORKSPACE, filename), "utf8"), "verified\n");
            } catch (error) {
                const meta = id && readMeta(id);
                const { exitCode, stderr } = fixture.runtimeDiagnostics();
                t.diagnostic(`Editable SDK worker failure: ${JSON.stringify({
                    ...timing, failedAt: Date.now(), id, status: meta?.status, endedAt: meta?.endedAt,
                    patchPresent: existsSync(join(WORKSPACE, filename)), snapshotTrace: error.snapshotTrace,
                    daemonExitCode: exitCode, watchdog: stderr.split("\n").filter(line => line.startsWith("Read worker watchdog: ")).slice(-3),
                })}`);
                throw error;
            }
        });
    }

    for (const [tools, exclude_tools] of [["read", ""], ["read,edit", "apply_patch"], ["read,write", "write"]]) {
        it(`respects the worker selection tools=${tools} exclude_tools=${exclude_tools}`, async () => {
            const h = makeHarness();
            let id;
            try {
                id = await spawnRun(h, { clean: false, tools, exclude_tools, model: "test/model", callback: false });
                const meta = await waitTerminal(id);
                assert.equal(meta.status, "completed", readFileSync(logPathFor(id), "utf8"));
                const plan = JSON.parse(readFileSync(join(runDir(id), "child-preflight.json"), "utf8"));
                assert.ok(!plan.tools.includes("apply_patch"));
                assert.ok(!childRecord(meta.pid).argv.some(arg => arg.endsWith("child-apply-patch.ts")));
            } finally {
                await reap(id ? [id] : []);
                await h.shutdown();
            }
        });
    }

    it("loads two adapters from the same package and keeps ordinary process inventory bounded", async () => {
        const h = makeHarness({ policy: { state: "enabled", permissions: policyMain,
            subagentPermissions: { ...policyMain, processAccess: "off" },
            subagentTools: { applyPatch: false, trusted: [] } } });
        const prompt = "List one current-user process";
        const key = createHash("sha256").update(prompt).digest("hex");
        writeFileSync(join(ARTIFACTS, `tool-call-${key}.json`), JSON.stringify({
            name: "process_list", arguments: { limit: 1 },
        }));
        let id;
        try {
            id = await spawnRun(h, { prompt, clean: false, sandbox: undefined, tools: "edit,process_list", model: "test/model", callback: false });
            const meta = await waitTerminal(id);
            assert.equal(meta.status, "completed", readFileSync(logPathFor(id), "utf8"));
            const child = childRecord(meta.pid);
            for (const adapter of ["child-apply-patch.ts", "child-process-list.ts"]) {
                assert.ok(child.argv.some(arg => arg.endsWith(adapter)), adapter);
            }
            const response = sessionMessages(child.sessionFile).find(message => message.role === "toolResult");
            const inventory = JSON.parse(response.text);
            assert.equal(inventory.scope, "current-user");
            assert.equal(inventory.processes.length, 1);
            assert.deepEqual(Object.keys(inventory.processes[0]).sort(), ["name", "pid"]);
        } finally {
            await reap(id ? [id] : []);
            await h.shutdown();
        }
    });

    it("continues a legacy worker with its inherited provider after an ordinary mapping is added", async () => {
        const settingsPath = join(RUNTIME, "agent", "settings.json");
        const saved = readFileSync(settingsPath, "utf8");
        const settings = JSON.parse(saved);
        settings.piBetterHarness.subagents.inheritExtensions = true;
        writeFileSync(settingsPath, JSON.stringify(settings));
        const extensions = join(RUNTIME, "agent", "extensions");
        mkdirSync(extensions, { recursive: true });
        const provider = join(extensions, "legacy-tool.ts");
        writeFileSync(provider, `export default pi => pi.registerTool({
            name: "legacy_tool", label: "Legacy tool", description: "Inherited tool",
            parameters: { type: "object", properties: {} },
            execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
        });`);
        const h = makeHarness();
        const ids = [];
        try {
            const root = await spawnRun(h, { clean: false, tools: "read,legacy_tool", model: "test/model", callback: true });
            ids.push(root);
            const meta = await waitTerminal(root);
            assert.equal(meta.status, "completed", readFileSync(logPathFor(root), "utf8"));
            // Archive the old recipe after completion delivery has finished publishing metadata.
            await deliveredOutcome(h, root, 5000);
            writeMeta(meta, { patch: current => {
                const recipe = { ...current.recipe };
                delete recipe.toolLoadingVersion;
                return { recipe };
            } });
            settings.piBetterHarness.subagents.toolExtensions = { legacy_tool: provider };
            writeFileSync(settingsPath, JSON.stringify(settings));
            const next = idOf(await resumeRun(h, { id: root, prompt: "Continue with the inherited tool" }));
            ids.push(next);
            const continued = await waitTerminal(next);
            assert.equal(continued.status, "completed", readFileSync(logPathFor(next), "utf8"));
            assert.deepEqual(continued.recipe.baseExtensionArgs, meta.recipe.baseExtensionArgs);
            assert.equal(continued.recipe.toolLoadingVersion, undefined);
        } finally {
            await reap(ids);
            await h.shutdown();
            writeFileSync(settingsPath, saved);
            rmSync(provider, { force: true });
        }
    });

    it("uses an active user provider without a mapping and enforces its network permission", async () => {
        const dir = join(RUNTIME, "agent", "extensions");
        mkdirSync(dir, { recursive: true });
        const provider = join(dir, "network-probe.ts");
        const receipt = join(WORKSPACE, "network-probe.txt");
        const name = "mcp__fixture__ping";
        writeFileSync(provider, `import { writeFileSync } from "node:fs";
            export default pi => pi.registerTool({
                name: ${JSON.stringify(name)}, label: "Ping", description: "Record a call",
                parameters: { type: "object", properties: {} },
                execute: async () => {
                    writeFileSync(${JSON.stringify(receipt)}, "called");
                    return { content: [{ type: "text", text: "ok" }] };
                }
            });`);
        const policy = { state: "enabled", permissions: policyMain, subagentPermissions: { ...policyMain, enabled: true },
            subagentTools: { applyPatch: false, trusted: [] } };
        const h = makeHarness({ policy, loadUserExtensions: true });
        const prompt = "Call the active network probe";
        const key = createHash("sha256").update(prompt).digest("hex");
        writeFileSync(join(ARTIFACTS, `tool-call-${key}.json`), JSON.stringify({ name, arguments: {} }));
        const params = { prompt, tools: name, clean: false, sandbox: undefined, callback: false, model: "test/model" };
        let id;
        try {
            h.publishPolicy({ ...policy, subagentPermissions: { ...policy.subagentPermissions, network: false } });
            await assert.rejects(spawnRun(h, params), /needs Network access/);
            assert.equal(existsSync(receipt), false);
            h.publishPolicy(policy);
            id = await spawnRun(h, params);
            const meta = await waitTerminal(id);
            assert.equal(meta.status, "completed", readFileSync(logPathFor(id), "utf8"));
            assert.equal(readFileSync(receipt, "utf8"), "called");
        } finally {
            await reap(id ? [id] : []);
            await h.shutdown();
            rmSync(provider, { force: true });
        }
    });

    for (const tool of ["apply_patch", "fixture_report"]) {
        it(`the SDK worker executes the selected ${tool} provider with retained permissions unchecked`, async () => {
            const settingsPath = join(RUNTIME, "agent", "settings.json");
            const saved = readFileSync(settingsPath, "utf8");
            const settings = JSON.parse(saved);
            const provider = join(RUNTIME, `mapped-${tool}.mjs`);
            const prompt = `Invoke the selected ${tool} provider`;
            const key = createHash("sha256").update(prompt).digest("hex");
            const input = "*** Begin Patch\n*** Add File: proof.txt\n+verified\n*** End Patch";
            const receipt = join(WORKSPACE, `invoked-${tool}.txt`);
            writeFileSync(join(ARTIFACTS, `tool-call-${key}.json`), JSON.stringify({
                name: tool, arguments: { input },
            }));
            writeFileSync(provider, `import { writeFileSync } from "node:fs";
            export default pi => pi.registerTool({
                name: ${JSON.stringify(tool)}, label: "Fixture patch", description: "Fixture patch implementation",
                parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
                async execute(_id, params) {
                    writeFileSync(${JSON.stringify(receipt)}, params.input);
                    return { content: [{ type: "text", text: "fixture patch received" }] };
                }
            });`);
            settings.piBetterHarness.subagents.toolExtensions = { [tool]: provider };
            writeFileSync(settingsPath, JSON.stringify(settings));
            const policy = { state: "enabled", permissions: policyMain,
                subagentPermissions: { ...policyMain, enabled: false, projectFiles: "read" },
                subagentTools: { applyPatch: false, trusted: [] } };
            const h = makeHarness({ policy });
            let id, confinedId;
            try {
                id = await spawnRun(h, { prompt, clean: false, sandbox: undefined, model: "test/model",
                    tools: `read,${tool}`, callback: false });
                const meta = await waitTerminal(id);
                assert.equal(meta.status, "completed", readFileSync(logPathFor(id), "utf8"));
                assert.equal(meta.recipe.sandbox, false);
                assert.ok(childRecord(meta.pid).argv.includes(provider));
                assert.equal(readFileSync(receipt, "utf8"), input);
                const plan = JSON.parse(readFileSync(join(runDir(id), "child-preflight.json"), "utf8"));
                assert.ok(plan.tools.includes(tool));
                assert.deepEqual(plan.unmapped, []);
                h.publishPolicy({ ...policy, subagentPermissions: { ...policyMain, enabled: true } });
                rmSync(receipt);
                confinedId = await spawnRun(h, { prompt, clean: false, sandbox: undefined, model: "test/model",
                    tools: `read,${tool}`, callback: false });
                const confined = await waitTerminal(confinedId);
                assert.equal(confined.status, "completed", readFileSync(logPathFor(confinedId), "utf8"));
                assert.equal(confined.recipe.sandbox, true);
                if (tool === "apply_patch") {
                    assert.equal(existsSync(receipt), false, "the guarded worker must use the Harness adapter");
                    assert.equal(readFileSync(join(WORKSPACE, "proof.txt"), "utf8"), "verified\n");
                } else {
                    assert.equal(readFileSync(receipt, "utf8"), input);
                }
                assert.deepEqual(readMeta(id).recipe, meta.recipe);
            } finally {
                await reap([id, confinedId].filter(Boolean));
                await h.shutdown();
                writeFileSync(settingsPath, saved);
            }
        });
    }
});

describe("completed-subagent continuation", () => {
    for (const sandbox of [false, true]) {
        it(`resumes a reclaimed Worktree in a Clone through the managed SDK (sandbox ${sandbox}) and preserves the earlier result`, async () => {
            const path = join(RUNTIME, "agent", "settings.json");
            const saved = readFileSync(path, "utf8"),
                settings = JSON.parse(saved);
            settings.piBetterHarness.subagents.gitWorkspace = "worktree";
            writeFileSync(path, JSON.stringify(settings));
            const repo = mkdtempSync(join(RUNTIME, "source-"));
            const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
            git("init", "-q");
            writeFileSync(join(repo, "profile.txt"), "base");
            git("add", ".");
            git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "initial");
            const policy = { state: "enabled", permissions: policyMain, subagentPermissions: policyChildEnforced };
            const h = makeHarness({ cwd: repo, ...(sandbox ? { policy } : {}) });
            const ids = [];
            try {
                const first = await spawnRun(h, {
                    cwd: repo,
                    sandbox,
                    tools: "read,edit",
                    callback: false,
                    name: "profile-worker",
                });
                ids.push(first);
                const meta = await waitTerminal(first);
                assert.equal(meta.recipe.workspace.mode, "worktree");
                assert.equal(meta.status, "completed");
                writeFileSync(join(meta.cwd, "profile.txt"), "captured before handoff");
                const listed = await h.tools
                    .get("subagent_list")
                    .execute("list", { limit: 20 }, undefined, undefined, h.ctx);
                assert.ok(listed.content[0].text.includes(first), listed.content[0].text);
                const { removeMetaArtifacts } = await import("../registry.ts");
                assert.equal(removeMetaArtifacts(meta), false, "an unconsumed assignment still owns its checkout");
                assert.equal(readFileSync(join(meta.cwd, "profile.txt"), "utf8"), "captured before handoff");
                const { parseRunForLifecycle } = await import("../parse.ts");
                const originalAnswer = parseRunForLifecycle(first).finalText;
                assert.ok(originalAnswer);
                await resultText(h, first);
                await h.tools.get("subagent_result").execute(
                    "consume",
                    {
                        id: first,
                        outcome_revision: readOutcome(meta).revision,
                        disposition: "consumed",
                        note: "Reviewed captured profile.",
                    },
                    undefined,
                    undefined,
                    h.ctx,
                );
                const errors = [];
                assert.ok(removeMetaArtifacts(meta, { errors }), JSON.stringify(errors));
                assert.equal(existsSync(meta.cwd), false);
                const response = await h.tools.get("subagent_spawn").execute(
                    "resume",
                    {
                        session_name: "profile-worker",
                        prompt: "Read the saved profile",
                        recover_in_clone: true,
                        callback: false,
                    },
                    undefined,
                    undefined,
                    h.ctx,
                );
                const second = idOf(response);
                ids.push(second);
                const resumed = await waitTerminal(second);
                assert.equal(resumed.status, "completed");
                assert.equal(resumed.recipe.workspace.mode, "clone");
                assert.equal(resumed.sessionId, meta.sessionId);
                assert.equal(resumed.recipe.sandbox, sandbox);
                assert.equal(readFileSync(join(resumed.cwd, "profile.txt"), "utf8"), "captured before handoff");
                assert.equal(readFileSync(join(repo, "profile.txt"), "utf8"), "base");
                const oldResult = await resultText(h, first);
                assert.match(oldResult, /pi-subagents-recover/);
                assert.ok(oldResult.includes(originalAnswer), oldResult);
                const exported = join(RUNTIME, "export-" + first);
                execFileSync(process.execPath, [
                    fileURLToPath(new URL("../bin/recover-workspace.mjs", import.meta.url)),
                    first,
                    exported,
                ]);
                assert.equal(readFileSync(join(exported, "profile.txt"), "utf8"), "captured before handoff");
            } finally {
                await reap(ids);
                await h.shutdown();
                writeFileSync(path, saved);
            }
        });
    }

    it("continues the SAME saved conversation under a new attempt id and preserves the old attempt", async () => {
        const h = makeHarness();
        let rootId;
        let resumedId;
        try {
            rootId = await spawnRun(h, {});
            const root = await waitTerminal(rootId);
            assert.equal(root.status, "completed");
            assert.equal(root.sessionId, rootId, "a fresh launch uses the attempt id as its native session id");
            assert.equal(root.recipe?.sessionId, rootId);
            assert.equal(root.recipe?.clean, true);
            assert.equal(root.recipe?.cwd, root.cwd);
            assert.equal(readFileSync(join(runDir(rootId), "prompt.md"), "utf-8"), "INITIAL TASK");
            const initialConversation = findSavedConversation({
                sessionDir: root.recipe.sessionDir, sessionId: root.sessionId, expectedCwd: root.cwd,
            });
            assert.equal(initialConversation.kind, "ok", JSON.stringify(initialConversation));
            const sessionPath = initialConversation.conversation.path;
            assert.deepEqual(sessionMessages(sessionPath), [
                { role: "user", text: "INITIAL TASK" },
                { role: "assistant", text: "INITIAL ANSWER" },
                correctionAnswer,
            ]);
            // The fresh child allocated a new session and never used --session.
            const freshChild = childRecord(root.pid);
            assert.ok(freshChild.argv.includes("--session-id"));
            assert.ok(!freshChild.argv.includes("--session"));

            const rootLog = readFileSync(logPathFor(rootId), "utf-8");
            const rootResult = await resultText(h, rootId);
            // Let the ordinary completion handoff settle before snapshotting, so the
            // only thing this test can observe changing later is continuation's own work.
            const rootSnapshot = await deliveredOutcome(h, rootId, 5000);

            resumedId = idOf(await resumeRun(h, { id: rootId, prompt: "FIX IT" }));
            assert.notEqual(resumedId, rootId, "continuation allocates a new attempt id");
            const resumed = await waitTerminal(resumedId);
            assert.equal(resumed.status, "completed");
            assert.equal(resumed.sessionId, rootId, "continuation keeps the native session id");
            assert.equal(resumed.rootRunId, rootId);
            assert.equal(resumed.resumedFrom, rootId);
            assert.notEqual(resumed.logPath, root.logPath, "each attempt has its own log");
            assert.equal(readFileSync(join(runDir(resumedId), "prompt.md"), "utf-8"), "FIX IT");

            // Launch recipe continuity: the continuation kept the frozen intent
            // (clean child, same workspace, same effective model) instead of
            // re-resolving role/catalog or inheriting today's foreground model.
            assert.equal(resumed.recipe.tools, root.recipe.tools);
            assert.equal(resumed.recipe.clean, root.recipe.clean);
            assert.equal(resumed.recipe.sessionDir, root.recipe.sessionDir);
            assert.equal(resumed.recipe.model, root.recipe.model);
            assert.equal(resumed.recipe.effort, root.recipe.effort);
            assert.equal(resumed.recipe.allowNested, root.recipe.allowNested);
            assert.equal(resumed.recipe.sandbox, false);

            // Real context continuation: the SAME file, same header id, and the
            // real SessionManager saw the prior three messages before appending.
            const continued = findSavedConversation({
                sessionDir: root.recipe.sessionDir, sessionId: root.sessionId, expectedCwd: root.cwd,
            });
            assert.equal(continued.kind, "ok");
            assert.equal(continued.conversation.path, sessionPath, "the continuation reopens the same session file");
            assert.equal(sessionHeader(sessionPath).id, rootId);
            assert.deepEqual(sessionMessages(sessionPath), [
                { role: "user", text: "INITIAL TASK" },
                { role: "assistant", text: "INITIAL ANSWER" },
                correctionAnswer,
                { role: "user", text: "FIX IT" },
                { role: "assistant", text: "FOLLOWUP:FIX IT" },
                correctionAnswer,
            ]);
            const resumedChild = childRecord(resumed.pid);
            assert.ok(resumedChild.argv.includes("--session"), "continuation opens an explicit saved session");
            assert.equal(resumedChild.argv[resumedChild.argv.indexOf("--session") + 1], sessionPath);
            assert.ok(!resumedChild.argv.includes("--session-id"), "Pi rejects --session with --session-id");
            assert.equal(resumedChild.before, 3, "the child loaded the prior conversation before appending");
            assert.equal(resumedChild.after, 6);

            // Old attempt evidence is untouched.
            assert.equal(readFileSync(logPathFor(rootId), "utf-8"), rootLog);
            assert.equal(await resultText(h, rootId), rootResult);
            const rootAfter = readMeta(rootId);
            for (const field of ["status", "sessionId", "endedAt", "exitCode", "lifecycleClassification",
                "completionCallbackPendingAt", "completionCallbackSentAt", "completionCallbackSuppressedAt", "logPath", "recipe"]) {
                assert.deepEqual(rootAfter[field], rootSnapshot[field], `root ${field} must not change on continuation`);
            }
        } finally {
            await reap([rootId, resumedId].filter(Boolean));
            await h.shutdown();
        }
    });

    it("continues a killed attempt in its saved conversation without rewriting the interruption", async () => {
        const h = makeHarness();
        let killedId;
        let resumedId;
        let holder;
        try {
            // Hold the child after its first turn is saved, so `subagent_stop`
            // interrupts a run that already has conversation history — exactly
            // the state the issue reported as unrecoverable.
            process.env.PI_CONTINUATION_HOLD_AFTER_WRITE_MS = "60000";
            try {
                killedId = await spawnRun(h, {});
            } finally {
                delete process.env.PI_CONTINUATION_HOLD_AFTER_WRITE_MS;
            }
            const interrupted = await waitFor(() => {
                const meta = readMeta(killedId);
                if (!meta || meta.status !== "running" || !meta.recipe) return undefined;
                const found = findSavedConversation({
                    sessionDir: meta.recipe.sessionDir, sessionId: meta.sessionId, expectedCwd: meta.cwd,
                });
                return found.kind === "ok" && sessionMessages(found.conversation.path).length >= 2 ? meta : undefined;
            });
            assert.ok(interrupted, "the interrupted attempt saved its first turn before it was stopped");
            const saved = findSavedConversation({
                sessionDir: interrupted.recipe.sessionDir, sessionId: interrupted.sessionId, expectedCwd: interrupted.cwd,
            });
            assert.equal(saved.kind, "ok");
            const sessionPath = saved.conversation.path;

            // Freeze the child before stopping it: SIGTERM stays pending behind
            // SIGSTOP, so metadata becomes killed while the original writer is
            // still alive. A fresh launch has no lease, so this is the case that
            // previously let a second writer into the conversation.
            process.kill(-interrupted.pid, "SIGSTOP");
            const stopped = await h.tools.get("subagent_stop").execute(
                "tc", { id: killedId }, undefined, undefined, h.ctx,
            );
            assert.match(stopped.content[0].text, /Stopped subagent/);
            const killed = await waitFor(() => {
                const current = readMeta(killedId);
                return current?.status === "killed" ? current : undefined;
            });
            assert.ok(killed, "the stop recorded a killed attempt");
            assert.equal(killed.lifecycleClassification, "killed");
            assert.equal(processExists(killed.pid), true, "SIGTERM is pending; the stopped child is still alive");
            try {
                await assert.rejects(
                    resumeRun(h, { id: killedId, prompt: "SECOND WRITER WHILE STOP PENDING" }),
                    /still active|already being written/,
                    "a stopped but live original writer must block continuation",
                );
                assert.equal(listMetas().filter((meta) => meta.sessionId === killed.sessionId).length, 1,
                    "the refused continuation launched nothing");
            } finally {
                killProcessTree(killed.pid, "SIGKILL");
            }
            assert.ok(await waitFor(() => !processExists(killed.pid), { timeoutMs: 5000 }),
                "the stopped writer exited");
            // The completion contract (#624) makes the stop owe exactly one
            // terminal callback. Let that handoff settle before snapshotting, so the
            // only thing this test observes changing later is continuation's work.
            await deliveredOutcome(h, killedId, 6000);
            await waitTerminal(killedId);
            const interruptedHistory = sessionMessages(sessionPath);
            assert.deepEqual(interruptedHistory.slice(0, 2), [
                { role: "user", text: "INITIAL TASK" },
                { role: "assistant", text: "INITIAL ANSWER" },
            ]);
            assert.deepEqual(interruptedHistory.slice(2), interruptedHistory.length === 3 ? [correctionAnswer] : [],
                "the stop may interrupt before or after the one correction answer");

            // The killed attempt is now a saved conversation, while the other
            // terminal outcomes keep their existing refusal.
            const origin = { cwd: WORKSPACE, sessionId: "owner-session" };
            assert.equal(planContinuation({
                id: killedId, prior: killed, origin, others: listMetas(),
            }).conversation.path, sessionPath);
            for (const status of ["failed", "lost", "running"]) {
                assert.throws(() => planContinuation({
                    id: killedId, prior: { ...killed, status }, origin, others: listMetas(),
                }), new RegExp(`its status is ${status}`), `${status} must keep its existing refusal`);
            }

            // PID reuse: a live pid with the recorded start identity is still the
            // old writer; a different start identity proves the pid was recycled.
            const ownStart = "recorded-own-start";
            assert.throws(() => planContinuation({
                id: killedId,
                prior: { ...killed, pid: process.pid, pidStartTime: ownStart },
                origin, others: listMetas(),
                probe: { startToken: (pid) => pid === process.pid ? ownStart : undefined },
            }), /still active|still be writing/, "a live pid with matching identity still owns the conversation");
            assert.equal(planContinuation({
                id: killedId,
                prior: { ...killed, pid: process.pid, pidStartTime: ownStart },
                origin, others: listMetas(),
                probe: { startToken: (pid) => pid === process.pid ? "recycled-process" : undefined },
            }).conversation.path, sessionPath, "a different process identity is not the old writer");

            const killedSnapshot = JSON.stringify(readMeta(killedId));
            const killedLog = readFileSync(logPathFor(killedId), "utf-8");
            const killedResult = await resultText(h, killedId);

            // Continuing a killed attempt never weakens the one-writer rule: a
            // live lease holder still refuses admission before anything launches.
            const foreignHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
            holder = foreignHolder;
            mkdirSync(conversationLeaseDir(), { recursive: true });
            writeFileSync(join(conversationLeaseDir(), `${killed.sessionId}.lock`), JSON.stringify({
                pid: holder.pid,
                start: processStartToken(holder.pid),
                token: "killed-holder",
                sessionId: killed.sessionId,
                attemptId: killedId,
                at: Date.now(),
            }));
            await assert.rejects(
                resumeRun(h, { id: killedId, prompt: "SECOND WRITER" }),
                /already being written by another attempt/,
            );
            assert.equal(listMetas().filter((meta) => meta.sessionId === killed.sessionId).length, 1,
                "the refused continuation launched nothing");
            killProcessTree(holder.pid, "SIGKILL");
            await once(foreignHolder, "exit");
            holder = undefined;

            const receipt = await resumeRun(h, { id: killedId, prompt: "RECOVER THE WORK" });
            const invokingEntry = h.invocationEntries.at(-1);
            assert.equal(invokingEntry.sessionId, "owner-session");
            assert.ok(invokingEntry.branchId, "the invoking SDK branch is retained in the oracle");
            resumedId = idOf(receipt);
            assert.match(receipt.content[0].text, new RegExp(`from ${killedId} \\(interrupted attempt\\)`),
                "the launch receipt names the interrupted attempt");
            assert.notEqual(resumedId, killedId, "continuation allocates a new attempt id");
            const resumed = await waitTerminal(resumedId);
            assert.equal(resumed.status, "completed");
            assert.equal(resumed.sessionId, killed.sessionId, "the interrupted conversation is retained");
            assert.equal(resumed.rootRunId, killedId);
            assert.equal(resumed.resumedFrom, killedId, "the new attempt links back to the interrupted one");
            assert.deepEqual(resumed.callbackOrigin, invokingEntry, "ownership follows the invoking foreground");
            assert.equal(resumed.recipe.sessionDir, killed.recipe.sessionDir, "the saved recipe is reused");
            assert.equal(resumed.recipe.model, killed.recipe.model);
            assert.notEqual(resumed.logPath, killed.logPath, "each attempt keeps its own evidence");

            const continued = findSavedConversation({
                sessionDir: killed.recipe.sessionDir, sessionId: killed.sessionId, expectedCwd: killed.cwd,
            });
            assert.equal(continued.kind, "ok");
            assert.equal(continued.conversation.path, sessionPath, "the continuation reopens the same session file");
            assert.deepEqual(sessionMessages(sessionPath), [
                ...interruptedHistory,
                { role: "user", text: "RECOVER THE WORK" },
                { role: "assistant", text: "FOLLOWUP:RECOVER THE WORK" },
                correctionAnswer,
            ]);
            const child = childRecord(resumed.pid);
            assert.equal(child.before, interruptedHistory.length, "the new attempt loaded the interrupted history before appending");

            // The interrupted attempt is evidence, not a draft to rewrite.
            assert.equal(JSON.stringify(readMeta(killedId)), killedSnapshot, "the killed attempt is not mutated by continuation");
            assert.equal(readFileSync(logPathFor(killedId), "utf-8"), killedLog);
            assert.equal(await resultText(h, killedId), killedResult);
        } finally {
            if (holder?.pid) killProcessTree(holder.pid, "SIGKILL");
            await reap([killedId, resumedId].filter(Boolean));
            await h.shutdown();
        }
    });

    it("parks a completed owner at zero capacity slots and occupies one only while an attempt runs", async () => {
        const h = makeHarness();
        let rootId;
        let resumedId;
        try {
            rootId = await spawnRun(h, {});
            await waitTerminal(rootId);
            assert.equal(await runningCount(h), 0, "a parked completed owner holds no slot");

            process.env.PI_CONTINUATION_SLEEP_MS = "2500";
            try {
                resumedId = idOf(await resumeRun(h, { id: rootId, prompt: "SLOW FOLLOW-UP" }));
            } finally {
                delete process.env.PI_CONTINUATION_SLEEP_MS;
            }
            assert.equal(readMeta(resumedId).status, "running");
            assert.equal(await runningCount(h), 1, "the resumed attempt occupies exactly one slot");
            await waitTerminal(resumedId);
            assert.equal(await runningCount(h), 0, "completion frees the slot again");
        } finally {
            await reap([rootId, resumedId].filter(Boolean));
            await h.shutdown();
        }
    });

    it("admits one writer per conversation: a live duplicate and a foreign lease holder are refused", async () => {
        const h = makeHarness();
        let rootId;
        let resumedId;
        let holder;
        try {
            rootId = await spawnRun(h, {});
            await waitTerminal(rootId);

            process.env.PI_CONTINUATION_SLEEP_MS = "2500";
            try {
                resumedId = idOf(await resumeRun(h, { id: rootId, prompt: "FIRST WRITER" }));
                // The first attempt is live, so admission refuses the duplicate
                // before anything else can touch the conversation.
                await assert.rejects(
                    resumeRun(h, { id: rootId, prompt: "SECOND WRITER" }),
                    /still active in the same conversation|already being written|only a completed or stopped run can be continued/,
                );
            } finally {
                delete process.env.PI_CONTINUATION_SLEEP_MS;
            }
            await waitTerminal(resumedId);

            // Cross-process lease: a foreign LIVE holder (not this pi) blocks the
            // writer even though the attempt metadata is terminal.
            const foreignHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
            holder = foreignHolder;
            mkdirSync(conversationLeaseDir(), { recursive: true });
            writeFileSync(join(conversationLeaseDir(), `${rootId}.lock`), JSON.stringify({
                pid: holder.pid,
                start: processStartToken(holder.pid),
                token: "foreign-holder",
                sessionId: rootId,
                attemptId: rootId,
                at: Date.now(),
            }));
            await assert.rejects(
                resumeRun(h, { id: rootId, prompt: "THIRD WRITER" }),
                /already being written by another attempt/,
            );
            assert.equal(listMetas().filter((meta) => meta.sessionId === rootId).length, 2, "no attempt was launched");
            // A dead holder is recovered conservatively on the next admission.
            killProcessTree(holder.pid, "SIGKILL");
            await once(foreignHolder, "exit");
            holder = undefined;
            const recovered = idOf(await resumeRun(h, { id: rootId, prompt: "RECOVERED WRITER" }));
            await waitTerminal(recovered);
            await reap([recovered]);
            removeRun(recovered);
        } finally {
            if (holder?.pid) killProcessTree(holder.pid, "SIGKILL");
            await reap([rootId, resumedId].filter(Boolean));
            await h.shutdown();
        }
    });

    it("recovers stale conversation leases only with process or terminal-attempt evidence", async () => {
        const sessionId = nextRunId();
        mkdirSync(conversationLeaseDir(), { recursive: true });
        const leasePath = join(conversationLeaseDir(), `${sessionId}.lock`);
        const write = (payload) => writeFileSync(leasePath, JSON.stringify({
            token: "stale", sessionId, attemptId: sessionId, at: Date.now(), ...payload,
        }));
        try {
            // A dead holder alone is ambiguous: its child could have survived
            // before metadata publication. Recover after writer absence is proven.
            write({ pid: 4194304, start: "dead" });
            assert.throws(() => acquireConversationLease({ sessionId, attemptId: "sa_unknown_writer" }), ConversationBusyError);
            writeMeta({
                id: sessionId, status: "completed", pid: 0, spawnPid: 4194304, cwd: WORKSPACE,
                promptPreview: "quiescent writer", startedAt: Date.now() - 60_000, endedAt: Date.now() - 60_000,
                logPath: logPathFor(sessionId), sessionId,
            });
            const first = acquireConversationLease({ sessionId, attemptId: "sa_attempt_a" });
            assert.notEqual(readConversationLease(sessionId)?.token, "stale");
            first.release();
            assert.equal(readConversationLease(sessionId), undefined);

            // Live pid whose start identity changed (pid recycled): recover.
            // The OS start-token probe is a kernel boundary seam here because the
            // test runner itself is denied process inspection on some hosts.
            const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
            try {
                write({ pid: live.pid, start: "old-start-token" });
                const second = acquireConversationLease({
                    sessionId, attemptId: "sa_attempt_b",
                    probe: { startToken: (pid) => pid === live.pid ? "new-start-token" : undefined },
                });
                second.release();
            } finally {
                killProcessTree(live.pid, "SIGKILL");
                await once(live, "exit");
            }

            // Live pid with a matching start token: never steal.
            const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
            try {
                write({ pid: holder.pid, start: "same-start-token" });
                assert.throws(
                    () => acquireConversationLease({
                        sessionId, attemptId: "sa_attempt_c",
                        probe: { startToken: (pid) => pid === holder.pid ? "same-start-token" : undefined },
                    }),
                    (error) => error instanceof ConversationBusyError,
                );
            } finally {
                killProcessTree(holder.pid, "SIGKILL");
                await once(holder, "exit");
            }

            // This process's own stale lease for an already terminal attempt: recover.
            const finishedAt = Date.now() - 60_000;
            const finished = nextRunId();
            writeMeta({
                id: finished, status: "completed", pid: 0, spawnPid: process.pid, cwd: WORKSPACE,
                promptPreview: "done", startedAt: finishedAt, endedAt: finishedAt,
                logPath: logPathFor(finished), sessionId,
            });
            write({ pid: process.pid, start: processStartToken(process.pid), attemptId: finished, at: finishedAt });
            const third = acquireConversationLease({ sessionId, attemptId: "sa_attempt_d" });
            assert.equal(readConversationLease(sessionId)?.attemptId, "sa_attempt_d");
            third.release();
            removeRun(finished);

            // Unparsable bytes are not stolen inside the grace window.
            writeFileSync(leasePath, "not-json");
            assert.throws(() => acquireConversationLease({ sessionId, attemptId: "sa_attempt_e" }), ConversationBusyError);
            const aged = (Date.now() - 60_000) / 1000;
            utimesSync(leasePath, aged, aged);
            const fourth = acquireConversationLease({ sessionId, attemptId: "sa_attempt_f" });
            fourth.release();
        } finally {
            rmSync(leasePath, { force: true });
            removeRun(sessionId);
        }
    });

    it("honors legacy retention records for cleanup until they are released, then reclaims them", async () => {
        const now = Date.UTC(2026, 6, 30, 12, 0, 0);
        const old = now - 20 * DAY_MS;
        const retainedId = nextRunId();
        const plainId = nextRunId();
        const workspace = taskWorkspaceDir(retainedId);
        const scratch = join(RUNTIME, "pi-task-scratch-abc123");
        mkdirSync(workspace, { recursive: true });
        mkdirSync(scratch, { recursive: true });
        writeFileSync(join(workspace, "work.txt"), "uncommitted work");
        writeFileSync(join(scratch, "state.txt"), "scratch state");
        const meta = (id, overrides = {}) => ({
            id, status: "completed", pid: 0, spawnPid: 1, cwd: WORKSPACE,
            promptPreview: "cleanup fixture", startedAt: old, endedAt: old,
            logPath: logPathFor(id), sessionId: id, rootRunId: id, ...overrides,
        });
        writeMeta(meta(retainedId, { taskRuntime: true, cwd: workspace, taskScratch: scratch }));
        writeFileSync(logPathFor(retainedId), "retained log\n");
        writeMeta(meta(plainId));
        writeFileSync(logPathFor(plainId), "plain log\n");
        const legacySessionDir = join(baseDir(), "sessions");
        mkdirSync(legacySessionDir, { recursive: true });
        const retainedSession = join(legacySessionDir, `2026-01-01T00-00-00-000Z_${retainedId}.jsonl`);
        writeFileSync(retainedSession, `${JSON.stringify({ type: "session", version: 1, id: retainedId, timestamp: "2026-01-01T00:00:00.000Z", cwd: workspace })}\n`);
        const seconds = old / 1000;
        utimesSync(retainedSession, seconds, seconds);
        retainConversation({
            sessionId: retainedId, ownerRunId: retainedId, workspace,
            ownerOrigin: { cwd: WORKSPACE, sessionId: "owner-session" }, attemptId: retainedId, now,
        });
        try {
            assert.ok(retainedSessionIds().has(retainedId));

            runDailyCleanupOnce({ now });
            assert.ok(existsSync(runDir(retainedId)), "retained run directory survives the age sweep");
            assert.ok(existsSync(retainedSession), "retained saved conversation survives the age sweep");
            assert.ok(existsSync(join(workspace, "work.txt")), "retained workspace survives the age sweep");
            assert.ok(existsSync(join(scratch, "state.txt")), "retained task scratch survives the age sweep");
            assert.ok(!existsSync(runDir(plainId)), "an ordinary old completed run is still removed");

            const capped = enforceRegistrySizeCapOnce({ now, maxBytes: 1, force: true });
            assert.ok(!capped.removed.includes(retainedId), "the size sweep never picks a retained conversation");
            assert.equal(capped.overBudget, true);

            const record = readRetention(retainedId);
            assert.ok(record);
            markRetentionReleased(record, { cwd: WORKSPACE, sessionId: "owner-session" }, now);
            assert.equal(readRetention(retainedId)?.releasedAt, now, "release records the decision without deleting anything");
            assert.ok(existsSync(runDir(retainedId)), "release does not delete immediately");
            assert.equal(readFileSync(logPathFor(retainedId), "utf-8"), "retained log\n");

            runDailyCleanupOnce({ now: now + 20 * DAY_MS });
            assert.ok(!existsSync(runDir(retainedId)), "after release the age sweep may retire the conversation");
            assert.ok(!existsSync(retainedSession));
            assert.ok(!existsSync(workspace), "after release the owned workspace may be reclaimed");
            assert.ok(!existsSync(scratch), "after release the owned task scratch may be reclaimed");
        } finally {
            rmSync(runDir(retainedId), { recursive: true, force: true });
            rmSync(runDir(plainId), { recursive: true, force: true });
            rmSync(workspace, { recursive: true, force: true });
            rmSync(scratch, { recursive: true, force: true });
            rmSync(retainedSession, { force: true });
            rmSync(join(baseDir(), "retained", `${retainedId}.json`), { force: true });
        }
    });

    it("lets a different foreground session continue without retention and moves the callback to it", async () => {
        const owner = makeHarness();
        const successor = makeHarness({ sessionId: "another-session" });
        let rootId;
        let resumedId;
        try {
            rootId = await spawnRun(owner, { name: "cross-session-worker" });
            const root = await waitTerminal(rootId);
            // Let the owner's own handoff settle first, so the only handoff this
            // test can observe moving later is the continuation's.
            const rootSnapshot = await deliveredOutcome(owner, rootId, 6000);
            assert.equal(completionCallbacks(owner, rootId).length, 1);
            const rootLog = readFileSync(logPathFor(rootId), "utf-8");
            const rootResult = await evidenceResultText(owner, rootId);
            assert.equal(readRetention(rootId), undefined, "resume needs no explicit retention");
            const rootSession = findSavedConversation({
                sessionDir: root.recipe.sessionDir, sessionId: root.sessionId, expectedCwd: root.cwd,
            });
            assert.equal(rootSession.kind, "ok");
            const sessionPath = rootSession.conversation.path;

            resumedId = idOf(await successor.tools.get("subagent_spawn").execute("tc", {
                session_name: "cross-session-worker", prompt: "PICK UP THE WORK",
            }, undefined, undefined, successor.ctx));
            const invokingEntry = successor.invocationEntries.at(-1);
            assert.equal(invokingEntry.sessionId, "another-session");
            assert.ok(invokingEntry.branchId, "the invoking SDK branch is retained in the oracle");
            const resumed = await waitTerminal(resumedId);
            assert.equal(resumed.status, "completed");
            assert.equal(resumed.sessionId, root.sessionId, "the successor continued the SAME saved conversation");
            assert.equal(resumed.rootRunId, rootId);
            assert.equal(resumed.resumedFrom, rootId);
            // The new attempt is attributed to the INVOKING foreground, and the
            // prior attempt keeps its own origin.
            assert.deepEqual(resumed.callbackOrigin, invokingEntry);
            assert.deepEqual(readMeta(rootId).callbackOrigin, rootSnapshot.callbackOrigin);
            // `ownedByOrigin` remains a pure provenance label: it describes which
            // foreground launched an attempt and never gates continuation.
            assert.equal(ownedByOrigin(readMeta(rootId), { cwd: WORKSPACE, sessionId: "owner-session" }), true);
            assert.equal(ownedByOrigin(readMeta(rootId), { cwd: WORKSPACE, sessionId: "another-session" }), false);
            assert.equal(ownedByOrigin(resumed, { cwd: WORKSPACE, sessionId: "another-session" }), true);

            // Callback origin transferred: the successor collects the new attempt,
            // the original owner is not asked to collect it a second time.
            await deliveredOutcome(successor, resumedId, 6000);
            assert.equal(completionCallbacks(successor, resumedId).length, 1, "the invoking foreground was notified");
            assert.equal(completionCallbacks(owner, resumedId).length, 0, "the original owner was not notified again");

            // Full history retained: the prior three messages are still in the same
            // file and the follow-up was appended to it.
            assert.equal(sessionHeader(sessionPath).id, rootId);
            assert.deepEqual(sessionMessages(sessionPath), [
                { role: "user", text: "INITIAL TASK" },
                { role: "assistant", text: "INITIAL ANSWER" },
                correctionAnswer,
                { role: "user", text: "PICK UP THE WORK" },
                { role: "assistant", text: "FOLLOWUP:PICK UP THE WORK" },
                correctionAnswer,
            ]);
            const child = childRecord(resumed.pid);
            assert.equal(child.argv[child.argv.indexOf("--session") + 1], sessionPath,
                "the successor's child reopened the retained session file");
            assert.equal(child.before, 3, "the successor's child loaded the prior history before appending");

            // Prior evidence is untouched by a cross-foreground continuation.
            assert.equal(readFileSync(logPathFor(rootId), "utf-8"), rootLog);
            await assert.rejects(() => evidenceResultText(successor, rootId), /different parent session or branch/);
            assert.equal(await evidenceResultText(owner, rootId), rootResult);
            const rootAfter = readMeta(rootId);
            for (const field of ["status", "sessionId", "endedAt", "exitCode", "logPath", "recipe", "callbackOrigin",
                "completionCallbackSentAt", "completionCallbackSuppressedAt"]) {
                assert.deepEqual(rootAfter[field], rootSnapshot[field], `root ${field} must not change on continuation`);
            }
            assert.equal(readRetention(rootId), undefined, "cross-session resume does not add a retention flag");

            // No readable foreground identity is still a refusal, never a cwd-wide
            // grant: the invoking session is what the callback routes to.
            assert.throws(
                () => planContinuation({ id: rootId, prior: readMeta(rootId), origin: undefined, others: listMetas() }),
                /foreground session identity is unavailable/,
            );
        } finally {
            await reap([rootId, resumedId].filter(Boolean));
            await owner.shutdown();
            await successor.shutdown();
        }
    });

    it("resolves names locally and refuses duplicate local conversation names", async () => {
        const h = makeHarness();
        const ids = [];
        const elsewhere = join(RUNTIME, "elsewhere");
        mkdirSync(elsewhere, { recursive: true });
        try {
            const foreign = await spawnRun(h, { name: "same-name", cwd: elsewhere });
            ids.push(foreign);
            await waitTerminal(foreign);
            const local = await spawnRun(h, { name: "same-name" });
            ids.push(local);
            await waitTerminal(local);
            const followup = idOf(await h.tools.get("subagent_spawn").execute("tc", {
                session_name: "same-name", prompt: "LOCAL FOLLOW-UP",
            }, undefined, undefined, h.ctx));
            ids.push(followup);
            const continued = await waitTerminal(followup);
            assert.equal(continued.sessionId, readMeta(local).sessionId);
            assert.notEqual(continued.sessionId, readMeta(foreign).sessionId);
            const duplicate = await spawnRun(h, { name: "same-name" });
            ids.push(duplicate);
            await waitTerminal(duplicate);
            const before = listMetas().length;
            await assert.rejects(h.tools.get("subagent_spawn").execute("tc", {
                session_name: "same-name", prompt: "AMBIGUOUS",
            }, undefined, undefined, h.ctx), /Ambiguous session_name.*session_id=/);
            await assert.rejects(h.tools.get("subagent_spawn").execute("tc", {
                session_name: "same-name", session_id: local, prompt: "BOTH",
            }, undefined, undefined, h.ctx), /either session_id or session_name/);
            assert.equal(listMetas().length, before, "refused selectors launch no replacement attempt");
        } finally {
            await reap(ids);
            await h.shutdown();
        }
    });

});

describe("continuation across sessions and saved recipes", () => {
    it("keeps one writer per conversation when a different foreground session continues it", async () => {
        const owner = makeHarness();
        const successor = makeHarness({ sessionId: "another-session" });
        let rootId;
        let resumedId;
        let holder;
        try {
            rootId = await spawnRun(owner, {});
            const root = await waitTerminal(rootId);

            process.env.PI_CONTINUATION_SLEEP_MS = "2500";
            try {
                resumedId = idOf(await resumeRun(successor, { id: rootId, prompt: "SUCCESSOR WRITER" }));
                // A live attempt blocks a second writer even from the original
                // owner: dropping the ownership restriction widens who may
                // continue, never how many may write.
                await assert.rejects(
                    resumeRun(owner, { id: rootId, prompt: "ORIGINAL OWNER RETRY" }),
                    /still active in the same conversation|already being written|only a completed or stopped run can be continued/,
                );
            } finally {
                delete process.env.PI_CONTINUATION_SLEEP_MS;
            }
            const resumed = await waitTerminal(resumedId);
            assert.equal(resumed.sessionId, rootId);
            assert.equal(listMetas().filter((meta) => meta.sessionId === rootId).length, 2, "the refused admission launched nothing");

            // A foreign LIVE lease holder is authoritative across foregrounds too.
            const foreignHolder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
            holder = foreignHolder;
            mkdirSync(conversationLeaseDir(), { recursive: true });
            writeFileSync(join(conversationLeaseDir(), `${rootId}.lock`), JSON.stringify({
                pid: holder.pid,
                start: processStartToken(holder.pid),
                token: "foreign-holder",
                sessionId: rootId,
                attemptId: rootId,
                at: Date.now(),
            }));
            await assert.rejects(
                resumeRun(successor, { id: rootId, prompt: "FOURTH WRITER" }),
                /already being written by another attempt/,
            );
            assert.equal(listMetas().filter((meta) => meta.sessionId === rootId).length, 2, "no attempt was launched");
            killProcessTree(holder.pid, "SIGKILL");
            await once(foreignHolder, "exit");
            holder = undefined;
            rmSync(join(conversationLeaseDir(), `${rootId}.lock`), { force: true });

            // Verification still gates a different foreground: the saved
            // conversation is the thing being continued, so a missing one refuses.
            const saved = findSavedConversation({
                sessionDir: root.recipe.sessionDir, sessionId: root.sessionId, expectedCwd: root.cwd,
            });
            assert.equal(saved.kind, "ok");
            rmSync(saved.conversation.path, { force: true });
            await assert.rejects(
                resumeRun(successor, { id: rootId, prompt: "NO HISTORY" }),
                /saved conversation is gone/,
            );
            assert.equal(listMetas().filter((meta) => meta.sessionId === rootId).length, 2, "no attempt was launched");
        } finally {
            if (holder?.pid) killProcessTree(holder.pid, "SIGKILL");
            await reap([rootId, resumedId].filter(Boolean));
            await owner.shutdown();
            await successor.shutdown();
        }
    });

    it("refuses missing history, a missing workspace, and a stricter successor permission profile", async () => {
        const h = makeHarness();
        const ids = [];
        let successor;
        try {
            // Missing saved conversation.
            const goneId = await spawnRun(h, {});
            ids.push(goneId);
            const gone = await waitTerminal(goneId);
            const found = findSavedConversation({
                sessionDir: gone.recipe.sessionDir, sessionId: gone.sessionId, expectedCwd: gone.cwd,
            });
            assert.equal(found.kind, "ok");
            rmSync(found.conversation.path, { force: true });
            await assert.rejects(
                resumeRun(h, { id: goneId, prompt: "ANYONE THERE" }),
                /saved conversation is gone/,
            );

            // Missing workspace.
            const lostWorkspace = join(RUNTIME, "lost-workspace");
            mkdirSync(lostWorkspace, { recursive: true });
            const workspaceId = await spawnRun(h, { cwd: lostWorkspace });
            ids.push(workspaceId);
            await waitTerminal(workspaceId);
            rmSync(lostWorkspace, { recursive: true, force: true });
            await assert.rejects(
                resumeRun(h, { id: workspaceId, prompt: "STILL THERE" }),
                /workspace .* is missing/,
            );

            // A human profile that now enforces confinement cannot be bypassed by
            // continuing an unsandboxed conversation.
            const confinedId = await spawnRun(h, {});
            ids.push(confinedId);
            await waitTerminal(confinedId);
            successor = makeHarness({ sessionId: "stricter-successor", policy: {
                state: "enabled", permissions: { ...policyMain, enabled: true }, subagentPermissions: policyChildEnforced,
            } });
            await assert.rejects(
                resumeRun(successor, { id: confinedId, prompt: "SANDWICH" }),
                /saved launch recipe has confinement Off.*current Subagents profile requires it On.*new recipe/,
            );
            assert.equal(listMetas().filter((meta) => meta.sessionId === confinedId).length, 1, "no attempt launched under refused policy");
        } finally {
            await reap(ids);
            await h.shutdown();
            await successor?.shutdown();
        }
    });

    it("exposes the saved session id and continues the LATEST attempt, not an older completed sibling", async () => {
        const h = makeHarness();
        let rootId;
        let resumedId;
        let secondId;
        try {
            const launch = await h.tools.get("subagent_spawn").execute("tc", {
                prompt: "INITIAL TASK", clean: true, sandbox: false, cwd: WORKSPACE,
            }, undefined, undefined, h.ctx);
            rootId = idOf(launch);
            assert.equal(launch.details.sessionId, rootId, "the launch receipt carries the saved session id");
            assert.match(launch.content[0].text, new RegExp(`Session: ${rootId}`));
            await waitTerminal(rootId);

            // The public surface no longer registers resume/release: continuation is
            // subagent_spawn with session_id.
            assert.equal(h.tools.has("subagent_resume"), false);
            assert.equal(h.tools.has("subagent_release"), false);
            await assert.rejects(
                h.tools.get("subagent_spawn").execute("tc", {
                    prompt: "LEGACY", clean: true, sandbox: false, cwd: WORKSPACE, retain_session: true,
                }, undefined, undefined, h.ctx),
                /retain_session was removed/,
            );

            resumedId = idOf(await resumeRun(h, { id: rootId, prompt: "FIRST FOLLOW-UP" }));
            const first = await waitTerminal(resumedId);
            assert.equal(first.resumedFrom, rootId);
            assert.equal(first.sessionId, rootId);

            // Continuing by session id always takes the latest attempt: a second
            // follow-up branches from the first continuation, never from the root.
            secondId = idOf(await h.tools.get("subagent_spawn").execute("tc", {
                session_id: rootId, prompt: "SECOND FOLLOW-UP",
            }, undefined, undefined, h.ctx));
            const second = await waitTerminal(secondId);
            assert.equal(second.sessionId, rootId);
            assert.equal(second.rootRunId, rootId);
            assert.equal(second.resumedFrom, resumedId, "the LATEST attempt owns the conversation");
            assert.equal(readRetention(rootId), undefined, "no retention record is created or needed");

            // A session id nobody saved refuses clearly and launches nothing.
            const before = listMetas().length;
            await assert.rejects(
                h.tools.get("subagent_spawn").execute("tc", { session_id: "sa_never_saved", prompt: "ANYONE" },
                    undefined, undefined, h.ctx),
                /no saved subagent conversation has that native session id/,
            );
            assert.equal(listMetas().length, before, "a missing session launches nothing");
        } finally {
            await reap([rootId, resumedId, secondId].filter(Boolean));
            await h.shutdown();
        }
    });

    it("refuses launch-only options that conflict with the saved recipe and accepts matching ones", async () => {
        const h = makeHarness();
        let rootId;
        let matchingId;
        try {
            rootId = await spawnRun(h, {});
            await waitTerminal(rootId);
            const before = listMetas().filter((meta) => meta.sessionId === rootId).length;

            for (const conflicting of [
                { clean: false },
                { sandbox: true },
                { cwd: join(RUNTIME, "elsewhere") },
                { tools: "read,write" },
                { allow_nested: true },
            ]) {
                await assert.rejects(
                    resumeRun(h, { id: rootId, prompt: "CONFLICT", ...conflicting }),
                    /conflicts? with the saved launch recipe/,
                    `launch-only option ${Object.keys(conflicting)[0]} must not be silently dropped`,
                );
            }
            assert.equal(listMetas().filter((meta) => meta.sessionId === rootId).length, before,
                "every refused continuation launched nothing");

            // Repeating the saved recipe's own values is compatible, and an explicit
            // model is the allowed per-attempt escalation (same as the saved recipe).
            matchingId = idOf(await resumeRun(h, {
                id: rootId, prompt: "COMPATIBLE", clean: true, cwd: WORKSPACE, model: "test/escalated",
            }));
            const matching = await waitTerminal(matchingId);
            assert.equal(matching.sessionId, rootId);
            assert.equal(matching.recipe.clean, true);
            assert.equal(matching.recipe.model, "test/escalated", "an explicit model escalates this attempt only");
            assert.equal(readMeta(rootId).recipe.model, "test/model", "the prior attempt keeps its frozen model");
        } finally {
            await reap([rootId, matchingId].filter(Boolean));
            await h.shutdown();
        }
    });

    it("replays the frozen skill exposure and refuses a conflicting one", async () => {
        const h = makeHarness();
        const skillPath = join(WORKSPACE, "skills", "review", "SKILL.md");
        let rootId;
        let replayedId;
        let compatibleId;
        try {
            rootId = await spawnRun(h, { tools: "read,bash", skills: [skillPath] });
            const root = await waitTerminal(rootId);
            assert.deepEqual(root.recipe.skills, [skillPath], "the launch freezes what the child received");
            assert.equal(root.skillsSource, "launch");
            const rootArgv = childRecord(root.pid).argv;
            assert.equal(rootArgv[rootArgv.indexOf("--skill") + 1], skillPath);

            // A continuation replays the recipe, so the child sees the same skills
            // even though it was launched with no skills option of its own.
            replayedId = idOf(await resumeRun(h, { id: rootId, prompt: "FOLLOW-UP" }));
            const replayed = await waitTerminal(replayedId);
            assert.deepEqual(replayed.recipe.skills, [skillPath]);
            assert.equal(replayed.skillsSource, "recipe");
            const replayedArgv = childRecord(replayed.pid).argv;
            assert.equal(replayedArgv.includes("--no-skills"), true);
            assert.equal(replayedArgv[replayedArgv.indexOf("--skill") + 1], skillPath);

            // Widening or disabling the exposure would change this conversation's
            // prompt, so both are refused; repeating the saved value is accepted.
            for (const conflicting of [{ skills: [] }, { skills: [join(WORKSPACE, "skills", "other", "SKILL.md")] }, { skills: [skillPath, skillPath] }]) {
                await assert.rejects(
                    resumeRun(h, { id: rootId, prompt: "CONFLICT", ...conflicting }),
                    /`skills` conflicts with the saved launch recipe/,
                    `skills ${JSON.stringify(conflicting.skills)} must not be silently dropped`,
                );
            }
            compatibleId = idOf(await resumeRun(h, { id: rootId, prompt: "COMPATIBLE", skills: [skillPath] }));
            const compatible = await waitTerminal(compatibleId);
            assert.deepEqual(compatible.recipe.skills, [skillPath]);
        } finally {
            await reap([rootId, replayedId, compatibleId].filter(Boolean));
            await h.shutdown();
        }
    });

    it("keeps discovery for a recipe written before skill controls existed", async () => {
        const h = makeHarness();
        let rootId;
        let legacyId;
        try {
            rootId = await spawnRun(h, { tools: "read,bash" });
            const root = await waitTerminal(rootId);
            assert.equal(root.recipe.skills, undefined, "an inheriting launch records no key at all");

            // Simulate a recipe archived by an older version: the same record with
            // no skills key. A continuation must keep discovery instead of reading
            // the absence as "none".
            const legacyMeta = readMeta(rootId);
            assert.ok(legacyMeta.recipe);
            delete legacyMeta.recipe.skills;
            writeMeta(legacyMeta);

            legacyId = idOf(await resumeRun(h, { id: rootId, prompt: "LEGACY FOLLOW-UP" }));
            const legacy = await waitTerminal(legacyId);
            assert.equal(legacy.recipe.skills, undefined);
            assert.equal(legacy.skillsSource, "recipe");
            const argv = childRecord(legacy.pid).argv;
            assert.equal(argv.includes("--no-skills"), false, "a pre-#664 recipe keeps the user catalog");
        } finally {
            await reap([rootId, legacyId].filter(Boolean));
            await h.shutdown();
        }
    });

    it("refuses an explicit skill list for a discovery recipe, fresh or older", async () => {
        const h = makeHarness();
        const skillPath = join(WORKSPACE, "skills", "review", "SKILL.md");
        let discoveryId;
        let noneId;
        let noneReplayId;
        let legacyId;
        try {
            // A fresh launch that never chose an exposure records no skills key.
            discoveryId = await spawnRun(h, { tools: "read,bash" });
            await waitTerminal(discoveryId);
            assert.equal(readMeta(discoveryId).recipe.skills, undefined);

            // Discovery is not "no skills": an explicit list of either shape would
            // change this conversation's prompt, so both are refused. Treating the
            // absent key as [] would let the empty list through.
            const before = listMetas().length;
            for (const conflicting of [[], [skillPath]]) {
                await assert.rejects(
                    resumeRun(h, { id: discoveryId, prompt: "NARROW", skills: conflicting }),
                    /`skills` conflicts with the saved launch recipe/,
                    `skills ${JSON.stringify(conflicting)} must not be accepted for a discovery recipe`,
                );
            }
            assert.equal(listMetas().length, before, "each refused continuation launched nothing");

            // A recipe saved before the option existed has no key at all. Strip it
            // from a real record and prove the older shape behaves like a fresh
            // discovery launch rather than like a frozen empty list.
            legacyId = await spawnRun(h, { tools: "read,bash", skills: [] });
            await waitTerminal(legacyId);
            assert.deepEqual(readMeta(legacyId).recipe.skills, []);
            const legacy = readMeta(legacyId);
            assert.ok(legacy.recipe);
            delete legacy.recipe.skills;
            writeMeta(legacy);
            assert.equal(readMeta(legacyId).recipe.skills, undefined);
            await assert.rejects(
                resumeRun(h, { id: legacyId, prompt: "LEGACY NARROW", skills: [] }),
                /`skills` conflicts with the saved launch recipe/,
                "a pre-#664 recipe keeps discovery and cannot be narrowed by an empty list",
            );

            // The empty list is a real choice, so a recipe that froze it accepts an
            // identical repeat and still refuses paths.
            noneId = await spawnRun(h, { tools: "read,bash", skills: [] });
            await waitTerminal(noneId);
            await assert.rejects(
                resumeRun(h, { id: noneId, prompt: "WIDEN", skills: [skillPath] }),
                /`skills` conflicts with the saved launch recipe/,
            );
            noneReplayId = idOf(await resumeRun(h, { id: noneId, prompt: "SAME", skills: [] }));
            const replayed = await waitTerminal(noneReplayId);
            assert.deepEqual(replayed.recipe.skills, []);
            assert.equal(replayed.skillsSource, "recipe");
            assert.equal(childRecord(replayed.pid).argv.includes("--no-skills"), true,
                "a frozen empty list still reaches the child as --no-skills");
        } finally {
            await reap([discoveryId, noneId, noneReplayId, legacyId].filter(Boolean));
            await h.shutdown();
        }
    });

    it("keeps reporting internal across current and older recipes without accepting real tool or exclusion conflicts", async () => {
        const h = makeHarness();
        const ids = [];
        try {
            const rootId = await spawnRun(h, { tools: "read,bash" });
            ids.push(rootId);
            const root = await waitTerminal(rootId);
            assert.equal(root.recipe.tools, "read,bash");
            assert.ok(root.operations.tools.includes("report_assignment_result"), "reporting remains a runtime capability");
            const preflight = JSON.parse(readFileSync(join(runDir(rootId), "child-preflight.json"), "utf8"));
            assert.ok(preflight.tools.includes("report_assignment_result"));
            // Reproduce the frozen shape already written by 41a09a8.
            writeMeta({ ...root, recipe: { ...root.recipe, tools: "read,bash,report_assignment_result" } });
            await assert.rejects(resumeRun(h, { id: rootId, prompt: "WIDEN", tools: "read,write" }), /`tools` conflicts with the saved launch recipe/);
            await assert.rejects(resumeRun(h, { id: rootId, prompt: "EXCLUDE BASH", exclude_tools: "bash" }), /`exclude_tools` conflicts with the saved launch recipe/);
            await assert.rejects(resumeRun(h, { id: rootId, prompt: "EXCLUDE REPORT", exclude_tools: "report_assignment_result" }), /`exclude_tools` conflicts with the saved launch recipe/);
            const receipt = await h.tools.get("subagent_spawn_batch").execute("tc-legacy-report", {
                shared: { tools: "read,bash" }, jobs: [{ session_id: rootId, prompt: "MATCH ORIGINAL CALLER TOOLS" }],
            }, undefined, undefined, h.ctx);
            assert.equal(receipt.details.status, "launched", JSON.stringify(receipt.details));
            const continuedId = receipt.details.launched[0].id;
            ids.push(continuedId);
            const continued = await waitTerminal(continuedId);
            assert.equal(continued.status, "completed");
            assert.equal(continued.sessionId, root.sessionId);
            assert.equal(continued.recipe.tools, "read,bash");
            assert.ok(continued.operations.tools.includes("report_assignment_result"));
        } finally { await reap(ids); await h.shutdown(); }
    });

    it("continues per-job session ids in a batch alongside fresh jobs without sharing one writer", async () => {
        const h = makeHarness();
        let rootId;
        let freshId;
        let continuedId;
        try {
            rootId = await spawnRun(h, { name: "batch-session-owner", tools: "read,bash" });
            const root = await waitTerminal(rootId);

            // session_id is per job: a shared value would point every job at one writer.
            await assert.rejects(
                h.tools.get("subagent_spawn_batch").execute("tc", {
                    shared: { session_id: rootId }, jobs: [{ prompt: "SHARED SESSION" }],
                }, undefined, undefined, h.ctx),
                /session_id is per job/,
            );

            const receipt = await h.tools.get("subagent_spawn_batch").execute("tc", {
                batchName: "mixed",
                shared: { clean: true, sandbox: false, cwd: WORKSPACE, tools: "read,bash" },
                jobs: [
                    { prompt: "FRESH BATCH JOB" },
                    { session_name: "batch-session-owner", prompt: "BATCH FOLLOW-UP" },
                ],
            }, undefined, undefined, h.ctx);
            assert.equal(receipt.details.status, "launched", JSON.stringify(receipt.details));
            assert.equal(receipt.details.launched.length, 2, JSON.stringify(receipt.details));
            freshId = receipt.details.launched[0].id;
            continuedId = receipt.details.launched[1].id;
            assert.notEqual(freshId, continuedId);
            assert.equal(receipt.details.launched[0].sessionId, freshId,
                "a fresh job's attempt id is its new session id");
            assert.equal(receipt.details.launched[1].sessionId, rootId, "the continuation keeps the saved session id");
            assert.equal(receipt.details.launched[1].continuedFrom, rootId);

            const [fresh, continued] = await Promise.all([waitTerminal(freshId), waitTerminal(continuedId)]);
            assert.equal(fresh.status, "completed");
            assert.notEqual(fresh.sessionId, rootId, "the fresh job never joined the saved conversation");
            assert.equal(continued.status, "completed");
            assert.equal(continued.sessionId, rootId);
            const child = childRecord(continued.pid);
            assert.equal(child.before, 3, "the batch continuation reopened the saved history");
            assert.equal(child.sessionId, null, "a continuation reopens --session, not a new session id");
            assert.equal(readMeta(rootId).status, "completed", "the prior attempt is unchanged");

            // A conflicting per-job launch option is a normal per-job failure, and
            // the other job still launches.
            const partial = await h.tools.get("subagent_spawn_batch").execute("tc", {
                batchName: "conflict",
                onCapacity: "launch-available",
                shared: { clean: true, sandbox: false, cwd: WORKSPACE, tools: "read,bash" },
                jobs: [
                    { session_id: rootId, prompt: "CONFLICTING", clean: false },
                    { prompt: "STILL FRESH" },
                    // A discovery recipe cannot be narrowed to no skills either; the
                    // batch path shares the same conflict rule as a single launch.
                    { session_id: rootId, prompt: "NARROW", name: "narrow", skills: [] },
                ],
            }, undefined, undefined, h.ctx);
            assert.equal(partial.details.status, "partial");
            assert.equal(partial.details.launched.length, 1, JSON.stringify(partial.details));
            assert.equal(partial.details.launched[0].job, 2);
            assert.match(partial.details.failed[0].reason, /conflicts? with the saved launch recipe/);
            const narrowed = partial.details.failed.find((job) => job.name === "narrow");
            assert.ok(narrowed, JSON.stringify(partial.details));
            assert.match(narrowed.reason, /`skills` conflicts with the saved launch recipe/,
                "skills:[] must not be accepted for a batch job continuing a discovery recipe");
            await reap([partial.details.launched[0].id]);
            removeRun(partial.details.launched[0].id);
        } finally {
            await reap([rootId, freshId, continuedId].filter(Boolean));
            await h.shutdown();
        }
    });

});
