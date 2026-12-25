import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import backgroundTasks from "pi-better-background-tasks/src/index.ts";
import { startSharedEmbeddedBackground } from "pi-better-server/src/runtime/embedded.ts";
import { socketPathFor } from "pi-better-server/src/runtime/work-client.mjs";
import { startWorkRuntimeFixture } from "../../pi-better-subagents/tests/work-runtime-fixture.mjs";
import { updateHarnessSetting } from "../extensions/shared-harness-settings.ts";
import { foregroundProfile } from "../extensions/shared-runtime-profile.ts";
import userProxy from "../extensions/user-proxy/index.ts";
import { setAutoMode } from "../extensions/user-proxy/settings.ts";
import { nativeQuestionSession, questionCallId } from "./fixtures/user-proxy-native.mjs";

const recommendation = {
  disposition: "accept_recommendation",
  rationale: "The existing stable row key preserves the report shape.",
  evidence: ["intent"],
  answers: [{ questionIndex: 0, optionIndexes: [0] }],
};
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function registerDecisionModel(pi, agentDir, decide) {
  const dir = join(agentDir, "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ version: 1,
    defaults: { "role.user-proxy": { model: "user-proxy-matrix/proxy", effort: "off" } },
  }));
  pi.registerProvider("user-proxy-matrix", {
    api: "openai-completions", apiKey: "offline", baseUrl: "https://offline.invalid",
    models: [{ id: "proxy", name: "Fixture proxy", reasoning: false, input: ["text"], contextWindow: 16000, maxTokens: 1024, cost }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      void decide().then(result => {
        const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: "stop",
          content: [{ type: "text", text: JSON.stringify(result) }], timestamp: Date.now(),
          usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } };
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      });
      return stream;
    },
  });
}

for (const backend of ["embedded", "managed", "direct"]) {
  for (const disable of [false, true]) {
    const outcome = disable ? "keeps the original question manual after a live disable"
      : `lets native Pi resolve the question ${backend === "managed" ? "after daemon shutdown" : "at startup"}`;
    test(`${backend} ${outcome}`,
      { timeout: 20000 }, async t => {
        const deciding = Promise.withResolvers();
        const decision = Promise.withResolvers();
        let modelCalls = 0;
        let profile, stopDaemon;
        const { PI_SUBAGENT_DURABLE_DIR: durableDir, PI_OFFLINE: offline } = process.env;
        process.env.PI_OFFLINE = "1";
        if (backend === "embedded") delete process.env.PI_SUBAGENT_DURABLE_DIR; // Embedded uses the isolated agent root.
        t.after(async () => {
          decision.resolve(recommendation);
          try {
            if (backend === "embedded") await profile?.stopEmbedded();
            await stopDaemon?.();
          } finally {
            for (const [name, value] of Object.entries({ PI_SUBAGENT_DURABLE_DIR: durableDir, PI_OFFLINE: offline })) {
              if (value === undefined) delete process.env[name];
              else process.env[name] = value;
            }
          }
        });

        const owner = await nativeQuestionSession(t, { extensions: [async pi => {
          const agentDir = getAgentDir();
          updateHarnessSetting("runtime", () => ({ executionMode: backend === "embedded" ? "auto" : backend }));
          profile = foregroundProfile(agentDir);
          if (backend === "embedded") profile.offerEmbedded({ start: () => startSharedEmbeddedBackground(agentDir) });
          if (backend === "managed") stopDaemon = await startWorkRuntimeFixture();
          backgroundTasks(pi);
          registerDecisionModel(pi, agentDir, () => {
            modelCalls++;
            deciding.resolve();
            return decision.promise;
          });
          pi.on("session_start", (_event, ctx) => setAutoMode(ctx, "auto"));
        }, userProxy] });

        const startup = await profile.start();
        assert.equal(startup.backends.backgroundTasks, backend, JSON.stringify(startup));
        assert.equal(startup.managed.status, backend === "managed" ? "available" : "not-requested");
        if (stopDaemon) assert.equal(socketPathFor(startup.managed.owner.serverDir), stopDaemon.socketPath);
        if (!disable && stopDaemon) {
          const stop = stopDaemon;
          stopDaemon = undefined;
          await stop();
        }
        owner.start();
        await owner.pending();
        await owner.duringQuestion(deciding.promise, "User Proxy inference");
        if (disable) setAutoMode(owner.ctx, "off");
        decision.resolve(recommendation);

        if (disable) {
          const fallback = await owner.waitForAudit();
          assert.equal(fallback.receipt, "manual");
          assert.match(fallback.reason, /settings changed/i);
          owner.assertPending();
          await owner.manualAnswer();
          const { result } = await owner.finish([{ questionIndex: 0, kind: "option", answer: "Offset" }]);
          assert.equal(result.details.userProxy, undefined);
          assert.deepEqual(owner.receipts, []);
        } else {
          const { delivered } = await owner.finish([{ questionIndex: 0, kind: "option", answer: "Keyset (Recommended)" }]);
          assert.equal(owner.receipts.length, 1);
          const [{ ok, requestId }] = owner.receipts;
          assert.equal(ok, true);
          assert.ok(requestId);
          const review = delivered.details.userProxy;
          assert.equal(review.source, "User Proxy");
          assert.equal(review.sessionId, owner.manager.getSessionId());
          assert.equal(review.toolCallId, questionCallId);
          assert.equal(review.requestId, requestId);
          assert.equal(review.receipt, "delivered");
        }
        assert.equal(modelCalls, 1);
        assert.equal(profile.snapshot().backends.backgroundTasks, backend);
      });
  }
}
