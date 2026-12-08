import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { foregroundProfile, verifyRuntimeOwner } from "./runtime-profile.ts";

test("a dormant client follows recorded replacements and rejects unrelated or stale sockets", t => {
    const root = mkdtempSync(join(tmpdir(), "runtime-handoffs-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const owner = { agentDir: root, serverDir: root, instanceId: randomUUID() };
    const middle = randomUUID(), latest = randomUUID(), build = { contentId: 'latest-build' };
    writeFileSync(join(root, 'activation.json'), JSON.stringify({ version: 1, phase: 'ready', agentDir: root, serverDir: root,
        previousOwner: { token: middle }, candidateOwner: { token: latest }, desiredBuild: build, runtime: { build } }));
    assert.throws(() => verifyRuntimeOwner(owner, root, latest, build.contentId), /owner changed/);
    mkdirSync(join(root, 'owner-handoffs'));
    writeFileSync(join(root, 'owner-handoffs', owner.instanceId), JSON.stringify({ agentDir: root, serverDir: root, previous: owner.instanceId, successor: middle }));
    const dormant = { ...owner };
    assert.throws(() => verifyRuntimeOwner(owner, root, latest, 'wrong-build'), /owner changed/);
    verifyRuntimeOwner(owner, root, latest, build.contentId);
    assert.throws(() => verifyRuntimeOwner(owner, root, owner.instanceId, build.contentId), /owner changed/);
    writeFileSync(join(root, 'owner-handoffs', middle), JSON.stringify({ agentDir: root, serverDir: root, previous: middle, successor: latest }));
    writeFileSync(join(root, 'activation.json'), JSON.stringify({ version: 1, phase: 'prepared', agentDir: root, serverDir: root,
        previousOwner: { token: latest }, previousBuild: build, desiredBuild: { contentId: 'next-build' } }));
    assert.throws(() => verifyRuntimeOwner(dormant, root, latest, 'next-build'), /owner changed/);
    verifyRuntimeOwner(dormant, root, latest, build.contentId);
});

const unavailableClient = new URL("data:text/javascript," + encodeURIComponent(`
    export async function ensureRuntimeInBackground() {
        throw Object.assign(new Error('Fixture cache refused'), {
            code: 'MANAGED_STARTUP_UNAVAILABLE', phase: 'runtime-cache-root',
        });
    }
`));

test("Auto startup verifies each participant before enabling its Direct backend", async t => {
    const root = mkdtempSync(join(tmpdir(), "runtime-profile-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const canVerify = t.mock.fn(async () => {});
    const refused = t.mock.fn(async () => { throw new Error("Background state could not be verified"); });
    const profile = foregroundProfile(root, "subagents", { client: unavailableClient, verifyState: canVerify });
    assert.equal(foregroundProfile(root, "backgroundTasks", { client: unavailableClient, verifyState: refused }), profile);
    const decisions = await Promise.all(Array.from({ length: 16 }, () => profile.start()));
    assert.ok(decisions.every(decision => decision === decisions[0]));
    assert.deepEqual(decisions[0]!.backends, { subagents: "direct" });
    assert.equal(canVerify.mock.callCount(), 1);
    assert.equal(refused.mock.callCount(), 1);
    assert.match(profile.componentUnavailable("backgroundTasks").message, /state could not be verified/);
    assert.doesNotMatch(profile.startupNotice("subagents")!, /Background Tasks use Direct|Subagents and Background/);
});

test("a component added after startup reports restart required without reopening the decision", async t => {
    const root = mkdtempSync(join(tmpdir(), "runtime-profile-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const profile = foregroundProfile(root);
    const first = profile.start();
    const verifyState = t.mock.fn(async () => {});
    foregroundProfile(root, "backgroundTasks", { client: unavailableClient, verifyState });
    assert.equal(profile.status("backgroundTasks").restartRequired, true);
    assert.match(profile.startupNotice("backgroundTasks")!, /Start a new Pi process/);
    assert.equal(profile.start(), first);
    const decision = await first;
    assert.equal(decision.managed.status, "not-requested");
    assert.deepEqual(decision.backends, {});
    assert.equal(verifyState.mock.callCount(), 0);
});

test("an Embedded coordination refusal stops automatic shared launches before admission", async t => {
    const root = mkdtempSync(join(tmpdir(), "runtime-profile-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const verifyState = t.mock.fn(async () => {});
    const profile = foregroundProfile(root, "subagents", { client: unavailableClient, verifyState });
    foregroundProfile(root, "backgroundTasks", { client: unavailableClient, verifyState });
    profile.offerEmbedded({ async start() { throw new Error("Unsupported shared coordinator schema"); } });
    const decision = await profile.start();
    assert.deepEqual(decision.backends, {});
    assert.equal(decision.managed.status, "not-requested");
    assert.equal(verifyState.mock.callCount(), 0);
    assert.match(profile.componentUnavailable("subagents").message, /Unsupported shared coordinator schema/);
    assert.match(profile.componentUnavailable("backgroundTasks").message, /Unsupported shared coordinator schema/);
    assert.equal(profile.capabilityStatus().embedded?.refusal?.admission, "not-submitted");
});

test("Auto selects shared Subagent tools only when the Embedded host offers their recipient", async t => {
    const root = mkdtempSync(join(tmpdir(), "runtime-profile-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const participant = { client: unavailableClient, verifyState: async () => {} };
    const profile = foregroundProfile(root, "subagents", participant);
    foregroundProfile(root, "backgroundTasks", participant);
    profile.offerEmbedded({ async start() {
        return { root, pid: process.pid, instanceId: randomUUID(), connect() { throw new Error("Unexpected connection"); },
            async close() {}, attachSubagentRecipient: () => () => {} };
    } });
    assert.deepEqual((await profile.start()).backends, { backgroundTasks: "embedded", subagents: "embedded" });
    assert.ok(profile.capabilityStatus().enabled.includes("Saved Subagent conversation continuation"));
    assert.ok(profile.capabilityStatus().unavailable.includes("Workflow assignments and worker continuation"));
});

test("explicit Direct and Managed do not attempt Embedded or substitute another mode", async t => {
    for (const executionMode of ["direct", "managed"]) {
        const root = mkdtempSync(join(tmpdir(), "runtime-profile-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        writeFileSync(join(root, "settings.json"), JSON.stringify({ piBetterHarness: { runtime: { executionMode } } }));
        const verifyState = t.mock.fn(async () => {});
        const start = t.mock.fn(async () => { throw new Error("Unexpected Embedded start"); });
        const profile = foregroundProfile(root, "backgroundTasks", { client: unavailableClient, verifyState });
        profile.offerEmbedded({ start });
        const decision = await profile.start();
        assert.equal(start.mock.callCount(), 0);
        assert.equal(verifyState.mock.callCount(), 0);
        assert.equal(decision.backends.backgroundTasks, executionMode === "direct" ? "direct" : undefined);
        assert.equal(decision.managed.status, executionMode === "direct" ? "not-requested" : "unavailable");
    }
});
