import assert from "node:assert/strict";
import { existsSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fixture(pi: ExtensionAPI) {
  const call = (id: string, path: string) => ({ type: "toolCall" as const, id, name: "supervisor_read_file", arguments: { path } });
  pi.registerProvider("openai", {
    baseUrl: "https://example.invalid", apiKey: "offline-fixture", api: "openai-completions",
    models: [{ id: "gpt-4.1", name: "Offline Supervisor", input: ["text"], reasoning: false,
      contextWindow: 128000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const user = context.messages.find(message => message.role === "user");
      const prompt = JSON.stringify(user?.content) ?? "";
      if (prompt.includes("fixture: ordinary hold")) assert.ok(pi.getActiveTools().includes("read"));
      else assert.deepEqual(pi.getActiveTools(), ["supervisor_read_session", "supervisor_read_file"]);
      if (prompt.includes("fixture: hold") || prompt.includes("fixture: ordinary hold")) {
        const watcher = watch(process.cwd(), () => {});
        options?.signal?.addEventListener("abort", () => { watcher.close(); stream.end(); }, { once: true });
        writeFileSync(join(process.cwd(), `entered-${process.pid}`), "provider entered");
        return stream;
      }
      const observed = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "call-observation");
      const text = observed?.role === "toolResult" ? observed.content.find(part => part.type === "text")?.text : undefined;
      const decision = text ? JSON.parse(text).text : undefined;
      const reason = observed ? "stop" : "toolUse";
      const refused = ["subagent_spawn", "update_goal", "supervisor_review"].map(name => ({
        type: "toolCall" as const, id: `call-${name}`, name, arguments: {},
      }));
      const response: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: reason,
        content: observed ? [{ type: "text", text: JSON.stringify({ disposition: "no-action", summary: decision, evidence: ["observation"] }) }]
          : [call("call-observation", "observation.txt"), call("call-foreign", "../foreign.txt"),
            ...(prompt.includes("fixture: restart") ? refused : [])],
      };
      const finish = () => {
        stream.push({ type: "start", partial: response });
        stream.push({ type: "done", reason, message: response });
        stream.end();
      };
      if (observed && prompt.includes("fixture: restart")) {
        const release = join(process.cwd(), "release-decision");
        const close = () => { clearTimeout(timer); watcher.close(); };
        const ready = () => {
          if (!existsSync(release)) return;
          close();
          finish();
        };
        const watcher = watch(process.cwd(), ready);
        const timer = setTimeout(() => { close(); stream.end(); }, 25000);
        options?.signal?.addEventListener("abort", () => { close(); stream.end(); }, { once: true });
        writeFileSync(join(process.cwd(), "decision-ready"), "evidence collected");
        ready();
      } else finish();
      return stream;
    },
  });
}
