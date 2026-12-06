import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { foregroundProfile } from "./runtime-profile.ts";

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
