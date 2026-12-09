import assert from "node:assert/strict";
import { readFileSync, realpathSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function fixture(pi: ExtensionAPI) {
  pi.registerTool({
    name: "supervisor_evidence_read",
    label: "Read fixture evidence",
    description: "Read the authorized fixture observation.",
    parameters: Type.Object({ ref: Type.String() }),
    async execute(_id, { ref }, _signal, _update, ctx) {
      const target = join(ctx.cwd, "observation.txt");
      if (ref !== "observation" || realpathSync(target) !== target) throw new Error("Evidence reference is outside the authorized scope");
      return { content: [{ type: "text", text: readFileSync(target, "utf8") }], details: { ref } };
    },
  });
  const call = (ref: string) => ({ type: "toolCall" as const, id: `call-${ref}`, name: "supervisor_evidence_read", arguments: { ref } });
  pi.registerProvider("openai", {
    baseUrl: "https://example.invalid", apiKey: "offline-fixture", api: "openai-completions",
    models: [{ id: "gpt-4.1", name: "Offline Supervisor", input: ["text"], reasoning: false,
      contextWindow: 128000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options) {
      assert.deepEqual(pi.getActiveTools(), ["supervisor_evidence_read"]);
      const stream = createAssistantMessageEventStream();
      const user = context.messages.find(message => message.role === "user");
      if (JSON.stringify(user?.content).includes("fixture: hold")) {
        const watcher = watch(process.cwd(), () => {});
        options?.signal?.addEventListener("abort", () => { watcher.close(); stream.end(); }, { once: true });
        writeFileSync(join(process.cwd(), `entered-${process.pid}`), "provider entered");
        return stream;
      }
      const observed = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "call-observation");
      const decision = observed?.role === "toolResult" ? observed.content.find(part => part.type === "text")?.text : undefined;
      const reason = observed ? "stop" : "toolUse";
      const response: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: reason,
        content: observed ? [{ type: "text", text: JSON.stringify({ disposition: "no-action", summary: decision, evidence: ["observation"] }) }]
          : [call("observation"), call("../foreign.txt")],
      };
      stream.push({ type: "start", partial: response });
      stream.push({ type: "done", reason, message: response });
      stream.end();
      return stream;
    },
  });
}
