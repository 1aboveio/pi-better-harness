import assert from "node:assert/strict";
import test from "node:test";
import { startBackground } from "../../../scripts/performance/kv-background.mjs";
import { openKvSession, providers } from "../../../scripts/performance/kv-session.mjs";
import { exerciseWorkflow } from "../../../scripts/performance/kv-workflow.mjs";
import { startSharedEmbeddedBackground } from "../../pi-better-server/src/runtime/embedded.ts";
import { socketPathFor } from "../../pi-better-server/src/runtime/work-client.mjs";
import { foregroundProfile } from "../../pi-better-subagents/shared-runtime-profile.ts";
import { startWorkRuntimeFixture } from "../../pi-better-subagents/tests/work-runtime-fixture.mjs";

for (const backend of ["embedded", "direct", "managed"]) for (const api of providers) {
  test(`${backend} ${api}: authorizes a one-shot workflow and preserves its prefix after finish`, { timeout: 35_000 }, async t => {
    let profile, stopDaemon;
    const fixture = await openKvSession(t, api, {
      settings: { runtime: { executionMode: backend === "embedded" ? "auto" : backend } },
      async configure({ agentDir }) {
        profile = foregroundProfile(agentDir);
        if (backend === "embedded") {
          delete process.env.PI_SUBAGENT_DURABLE_DIR;
          profile.offerEmbedded({ start: () => startSharedEmbeddedBackground(agentDir, { sharedSubagents: true, ordinarySubagents: true }) });
          return () => profile.stopEmbedded();
        }
        if (backend === "managed") {
          stopDaemon = await startWorkRuntimeFixture();
          return stopDaemon;
        }
      },
    });
    const assertBackend = snapshot => {
      assert.deepEqual(snapshot.backends, { backgroundTasks: backend, subagents: backend }, "the foreground must use the requested runtime");
      assert.equal(snapshot.managed.status, backend === "managed" ? "available" : "not-requested");
      if (stopDaemon) assert.equal(socketPathFor(snapshot.managed.owner.serverDir), stopDaemon.socketPath);
      if (backend === "embedded") assert.ok(profile.servingEmbedded()?.instanceId, "the real Embedded host must be serving");
    };
    assertBackend(await profile.start());
    await exerciseWorkflow(fixture, { async afterActivation() {
      assertBackend(profile.snapshot());
      const work = await startBackground(fixture, "workflow-host-check", false, backend);
      await work.complete();
      await work.verifyResult();
    } });
    assertBackend(profile.snapshot());
  });
}
