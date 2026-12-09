import { once } from "node:events";
import { join } from "node:path";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DaemonClient } from "pi-better-server/src/client.ts";
import { SUPERVISOR_RECIPIENT_COMMAND } from "pi-better-server/src/runtime/supervisor-recipient.ts";
import { SUPERVISOR_DELIVERY } from "../../extensions/supervisor/delivery.ts";
import { registerSupervisorRecipient } from "../../extensions/supervisor/recipient.ts";

const [file, scratch, crashPhase] = process.argv.slice(2);
if (crashPhase === "before-arm") {
  const call = DaemonClient.prototype.call;
  DaemonClient.prototype.call = async function (command) {
    const result = await call.call(this, command);
    if (command.type === SUPERVISOR_RECIPIENT_COMMAND && command.action === "reserve" && result.data?.status === "claimed") {
      process.send({ phase: "before-arm", id: command.deliveryId });
      return new Promise(() => {});
    }
    return result;
  };
}
const manager = SessionManager.open(file);
const cwd = manager.getCwd();
const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
  modelsPath: join(scratch, "models.json"), modelsStorePath: join(scratch, "models-store.json") });
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
let suppliedTool = false;
modelRuntime.registerProvider("crash-fixture", {
  api: "openai-completions", baseUrl: "https://offline.invalid", apiKey: "fixture",
  models: [{ id: "offline", name: "Offline", input: ["text"], reasoning: false, contextWindow: 128_000, maxTokens: 1024, cost }],
  streamSimple(model) {
    const stream = createAssistantMessageEventStream();
    const content = suppliedTool ? [{ type: "text", text: "Fixture finished." }] :
      [{ type: "toolCall", name: "hold_foreground", id: "held-tool", arguments: {} }];
    const stopReason = suppliedTool ? "stop" : "toolUse";
    suppliedTool = true;
    const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason, content,
      usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } } };
    stream.push({ type: "done", reason: stopReason, message });
    stream.end(message);
    return stream;
  },
});
const release = Promise.withResolvers();
const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: scratch, settingsManager,
  noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  extensionFactories: [pi => {
    registerSupervisorRecipient(pi, undefined, { verify: () => false });
    pi.registerTool({ name: "hold_foreground", label: "Hold foreground", description: "Wait for the fixture to release the tool",
      parameters: Type.Object({}), async execute() {
        process.send({ phase: "tool" });
        await release.promise;
        return { content: [{ type: "text", text: "Tool finished." }], details: {} };
      },
    });
    pi.on("message_end", ({ message }) => {
      if (message.role === "custom" && message.customType === SUPERVISOR_DELIVERY) {
        process.send({ phase: "before-persistence", text: message.content, id: message.details.deliveryId });
        return new Promise(() => {});
      }
    });
  }],
});
await resourceLoader.reload();
const { session } = await createAgentSession({ cwd, agentDir: scratch, settingsManager, resourceLoader,
  sessionManager: manager, modelRuntime, model: modelRuntime.getModel("crash-fixture", "offline"), noTools: "builtin" });
await session.bindExtensions({ mode: "rpc", onError: error => process.send({ phase: "error", error }) });
const start = once(process, "message");
process.send({ phase: "bound" });
await start;
process.on("message", () => release.resolve());
await session.sendCustomMessage({ customType: "fixture", content: "Run the crash fixture.", display: false }, { triggerTurn: true });
process.send({ phase: "settled" });
