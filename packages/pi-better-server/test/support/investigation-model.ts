import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fixture(pi: ExtensionAPI) {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  pi.registerProvider("openai", {
    baseUrl: "https://example.invalid", apiKey: "offline", api: "openai-completions",
    models: [{ id: "gpt-4.1", name: "Investigation fixture", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 2048, cost }],
    streamSimple(model, context, options) {
      assert.deepEqual(pi.getActiveTools(), ["supervisor_read_session", "supervisor_read_file"]);
      const stream = createAssistantMessageEventStream();
      const userContent = context.messages.find(message => message.role === "user")?.content;
      const prompt = JSON.stringify(userContent);
      const mode = /case=([a-z-]+)/.exec(prompt)?.[1];
      assert.ok(mode, "the worker receives the owner's instruction");
      const outcomeRecovery = mode === "outcome-recovery";
      const userText = typeof userContent === "string" ? userContent : userContent?.find(block => block.type === "text")?.text;
      const input = outcomeRecovery && userText ? JSON.parse(userText.slice(userText.lastIndexOf("\n\n{") + 2)) : undefined;
      const observed = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "source");
      const text = observed?.role === "toolResult" ? observed.content.flatMap(block => block.type === "text" ? [block.text] : []) : [];
      if (observed) {
        if (outcomeRecovery) {
          const session = JSON.parse(text[0]!);
          assert.match(JSON.stringify(session.messages), /R-82\/C-5 failed reconciliation.*Snapshot check passed.*Caller check passed/);
        } else assert.match(JSON.parse(text[0]!).text, /fixture points at the archive instead of the current build/);
      }
      const evidence = observed ? [JSON.parse(text[1]!).reference] : [];
      const summary = outcomeRecovery ? "The snapshot and caller checks passed. Original R-82/C-5 remains unverified." : "The fixture points at the archive instead of the current build.";
      const steering = outcomeRecovery ? { text: "Use the authorized status check for original R-82/C-5.", intervention: "outcome-recovery",
        expectedResult: "Original R-82/C-5 is reconciled.", verification: "Record the original reconciled status." } :
        { text: "Read current-build.txt to verify the current build.", intervention: "scope-review",
        expectedResult: "The current build identifier is visible.", verification: "Compare the identifier with the owner instruction." };
      if (mode === "verification-limit") steering.verification = "v".repeat(2048);
      if (mode === "verification-over-limit") steering.verification = "v".repeat(2049);
      const disposition = ["no-action", "insufficient-evidence", "escalate"].includes(mode) ? mode : "propose-steering";
      const decision = { disposition, summary, evidence: mode === "invalid" ? ["foreign-reference"] : evidence,
        ...(disposition === "propose-steering" && { steering }),
        followUp: { earliestAt: 1_900_000_000_000, reason: "Recheck when a newer fixture is available.", question: "Has the build identifier changed?", evidence },
      };
      const stopReason = observed ? "stop" : "toolUse";
      if (mode === "escalate") decision.followUp.earliestAt = Date.now() + 20 * 60_000;
      if (mode === "durable") {
        const followUp = prompt.includes("outstandingCheck");
        decision.followUp.earliestAt = followUp ? Date.now() + 20 * 60_000 : Number(readFileSync(join(process.cwd(), "check-due"), "utf8"));
        if (observed) appendFileSync(join(process.cwd(), "model-runs"), `${followUp ? "follow-up" : "immediate"}\n`);
      }
      if (process.env.PI_BASELINE_INVESTIGATION_MATRIX === "1") {
        const text = typeof userContent === "string" ? userContent : userContent?.find(block => block.type === "text")?.text;
        assert.ok(typeof text === "string" && text.includes("\n\n{"), "missing scoped worker input");
        const input = JSON.parse(text.slice(text.lastIndexOf("\n\n{") + 2));
        if (mode === "burst" && !input.outstandingCheck) {
          decision.followUp.earliestAt = Number(readFileSync(join(process.cwd(), "check-due"), "utf8"));
        }
        if (observed) appendFileSync(join(process.cwd(), "matrix-model-runs.jsonl"), JSON.stringify({
          pid: process.pid, sessionId: input.sessionId, instruction: input.taskInstruction, followUp: !!input.outstandingCheck,
        }) + "\n");
      }
      const response: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason,
        usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
        content: observed ? [{ type: "text", text: JSON.stringify(decision) }]
          : [{ type: "toolCall", id: "source", ...(outcomeRecovery ? {
            name: "supervisor_read_session", arguments: { sessionId: input.sessionId },
          } : { name: "supervisor_read_file", arguments: { path: "build-map.txt" } }) }],
      };
      const finish = () => { stream.push({ type: "start", partial: response }); stream.push({ type: "done", reason: stopReason, message: response }); stream.end(); };
      let hold = observed && ["disabled", "stale", "cancelled"].includes(mode) ? mode : undefined;
      if (observed && mode === "durable" && prompt.includes("outstandingCheck") && existsSync(join(process.cwd(), "hold-first-claimant"))) {
        try {
          writeFileSync(join(process.cwd(), "entered-crash"), String(process.pid), { flag: "wx" });
          hold = "crash";
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      if (hold) {
        const release = join(process.cwd(), `release-${hold}`);
        const ready = () => { if (existsSync(release)) { watcher.close(); finish(); } };
        const watcher = watch(process.cwd(), ready);
        options?.signal?.addEventListener("abort", () => { watcher.close(); stream.end(); }, { once: true });
        if (hold !== "crash") writeFileSync(join(process.cwd(), `entered-${hold}`), "evidence read");
        ready();
      } else finish();
      return stream;
    },
  });
}
