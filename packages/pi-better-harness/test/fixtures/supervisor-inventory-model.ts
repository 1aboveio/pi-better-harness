import assert from "node:assert/strict";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function inventoryModel(pi: ExtensionAPI) {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  pi.registerProvider("fixture-diagnosis", {
    baseUrl: "http://127.0.0.1:1", apiKey: "fixture-token", api: "openai-completions",
    models: [{ id: "fixture-model", name: "Inventory fixture", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 1024, cost }],
    streamSimple(model, context) {
      assert.deepEqual(pi.getActiveTools(), ["supervisor_read_session", "supervisor_read_file"]);
      const prompt = JSON.stringify(context.messages.find(message => message.role === "user")?.content);
      assert.match(prompt, /Check the local inventory and identify its current stage\./);
      const source = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "inventory-source");
      let content: AssistantMessage["content"];
      if (source?.role === "toolResult") {
        const text = source.content.flatMap(block => block.type === "text" ? [block.text] : []);
        assert.equal(JSON.parse(text[0]!).text, "The inventory is staged for inspection.");
        const reference = JSON.parse(text[1]!).reference;
        content = [{ type: "text", text: JSON.stringify({
          disposition: "propose-steering", summary: "The inventory record identifies the current stage.", evidence: [reference],
          steering: { intervention: "stall-diagnosis", text: "Inspect the build state.",
            expectedResult: "See a new stage.", verification: "Compare the stage with the local inventory record." },
        }) }];
      } else {
        content = [{ type: "toolCall", id: "inventory-source", name: "supervisor_read_file", arguments: { path: "inventory-stage" } }];
      }
      const stopReason = source ? "stop" : "toolUse";
      const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason, content, usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: stopReason, message });
      stream.end(message);
      return stream;
    },
  });
}
