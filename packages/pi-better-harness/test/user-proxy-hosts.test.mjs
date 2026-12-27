import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import backgroundTasks from "pi-better-background-tasks/src/index.ts";
import { currentGoalSnapshot } from "pi-better-goal/src/goal-state.ts";
import { startSharedEmbeddedBackground } from "pi-better-server/src/runtime/embedded.ts";
import { socketPathFor } from "pi-better-server/src/runtime/work-client.mjs";
import { startWorkRuntimeFixture } from "../../pi-better-subagents/tests/work-runtime-fixture.mjs";
import { updateHarnessSetting } from "../extensions/shared-harness-settings.ts";
import { foregroundProfile } from "../extensions/shared-runtime-profile.ts";
import { setGoalMode } from "../extensions/user-proxy/goal-mode.ts";
import userProxy from "../extensions/user-proxy/index.ts";
import { setAutoMode } from "../extensions/user-proxy/settings.ts";
import { nativeQuestionSession, question, questionCallId } from "./fixtures/user-proxy-native.mjs";

const recommendation = {
  disposition: "accept_recommendation",
  rationale: "The existing stable row key preserves the report shape.",
  evidence: ["intent"],
  answers: [{ questionIndex: 0, optionIndexes: [0] }],
};
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const reservedQuestion = { ...question, question: "Should we review it before people pin it there? Only I get the last word here." };
const pinValue = "01234567";
const credentialQuestion = { ...reservedQuestion, options: [
  { ...question.options[0], description: "Use the following pin.", preview: `Its value is ${pinValue}.` }, question.options[1],
] };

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
  for (const scenario of ["automatic", "disable", "goal-automatic", "goal-disable", "reservation", "credential"]) {
    const activeGoal = scenario.startsWith("goal-");
    const disable = scenario.endsWith("disable");
    const outcome = {
      automatic: `lets native Pi resolve the question ${backend === "managed" ? "after daemon shutdown" : "at startup"}`,
      disable: "keeps the original question manual after a live disable",
      "goal-automatic": "uses Goal Autopilot with the default Off",
      "goal-disable": "keeps the original question manual after switching the Goal to Ask me",
      reservation: "retains safe review context for a reserved question",
      credential: "withholds credential context from a manual review",
    }[scenario];
    test(`${backend} ${outcome}`,
      { timeout: 20000 }, async t => {
        const questions = [scenario === "reservation" ? reservedQuestion : scenario === "credential" ? credentialQuestion : question];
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

        const owner = await nativeQuestionSession(t, { questions, activeGoal, extensions: [async pi => {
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
          if (!activeGoal) pi.on("session_start", (_event, ctx) => setAutoMode(ctx, "auto"));
        }, userProxy] });

        const goalId = activeGoal ? currentGoalSnapshot(owner.ctx).goalId : undefined;
        if (goalId) setGoalMode(owner.pi, owner.ctx, goalId, "auto");

        const startup = await profile.start();
        assert.equal(startup.backends.backgroundTasks, backend, JSON.stringify(startup));
        assert.equal(startup.managed.status, backend === "managed" ? "available" : "not-requested");
        if (stopDaemon) assert.equal(socketPathFor(startup.managed.owner.serverDir), stopDaemon.socketPath);
        if (scenario === "automatic" && stopDaemon) {
          const stop = stopDaemon;
          stopDaemon = undefined;
          await stop();
        }
        owner.start();
        await owner.pending();
        if (scenario === "reservation" || scenario === "credential") {
          const audit = await owner.waitForAudit();
          const reason = scenario === "reservation" ? "Decision requires the user" : "Sensitive question";
          assert.equal(audit.receipt, "manual");
          assert.equal(audit.reason, reason);
          assert.equal(audit.source, "User Proxy");
          assert.equal(audit.decision, undefined);
          assert.deepEqual(owner.notifications, []);
          if (scenario === "reservation") {
            assert.deepEqual(audit.questions, [{ ...reservedQuestion, multiSelect: false, recommendedIndex: 0 }]);
          } else {
            assert.equal(audit.questions, undefined);
            assert.ok(!JSON.stringify(audit).includes(pinValue));
          }
          owner.assertPending();
          await owner.manualAnswer();
          const { result, audit: stored } = await owner.finish([{ questionIndex: 0, kind: "option", answer: "Offset" }]);
          assert.deepEqual(stored, [audit]);
          assert.equal(result.details.userProxy, undefined);
          assert.deepEqual(owner.receipts, []);
          assert.equal(modelCalls, 0);
          assert.equal(profile.snapshot().backends.backgroundTasks, backend);
          return;
        }
        await owner.duringQuestion(deciding.promise, "User Proxy inference");
        if (disable) {
          if (goalId) setGoalMode(owner.pi, owner.ctx, goalId, "off");
          else setAutoMode(owner.ctx, "off");
        }
        decision.resolve(recommendation);

        if (disable) {
          const fallback = await owner.waitForAudit();
          assert.equal(fallback.receipt, "manual");
          assert.match(fallback.reason, goalId ? /Goal mode changed/ : /settings changed/i);
          assert.equal(fallback.goalId, goalId);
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
          assert.equal(review.goalId, goalId);
          assert.equal(review.toolCallId, questionCallId);
          assert.equal(review.requestId, requestId);
          assert.equal(review.receipt, "delivered");
        }
        assert.equal(modelCalls, 1);
        assert.equal(profile.snapshot().backends.backgroundTasks, backend);
      });
  }
}
