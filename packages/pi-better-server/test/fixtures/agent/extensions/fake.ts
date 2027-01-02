/**
 * Test-only Pi extension: a scripted local model provider plus a `gate` tool
 * that blocks until the test releases it. The provider is deterministic and
 * logs every request's message roles so tests can see exactly what each LLM
 * call was given. The session around it is a real Pi AgentSession.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Read lazily: in-process tests point these at a fresh directory per test.
const gateDir = () => process.env.PI_FAKE_GATE_DIR ?? "";
const logFile = () => process.env.PI_FAKE_LOG ?? "";

function textOf(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { type?: string; text?: string }) => (part.type === "text" ? part.text ?? "" : "")).join("");
}

/** Block until the test releases the named gate (a gate tool call does the same inside a turn). */
async function holdGate(name: string): Promise<void> {
  const dir = gateDir();
  writeFileSync(join(dir, `${name}.started`), String(Date.now()));
  const release = join(dir, `${name}.release`);
  const deadline = Date.now() + 20_000;
  while (!existsSync(release) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  writeFileSync(join(dir, `${name}.finished`), String(Date.now()));
}

export default function (pi: ExtensionAPI) {
  // Record every input event's source; swallow any input starting with "swallow" so the extension "handles" it.
  // `hold <gate>` holds the starting prompt open on that gate, then handles the input so no turn runs.
  pi.on("input", async (event) => {
    if (logFile()) appendFileSync(`${logFile()}.inputs`, `${JSON.stringify({ text: event.text, source: event.source })}\n`);
    if (process.env.PI_FAKE_DURABLE_FOCUSED === "1" && event.text === "deny admission") throw new Error("test input policy denied");
    if (event.text === process.env.PI_FAKE_HELD_INPUT) await holdGate("before-pi-admits");
    if (process.env.PI_FAKE_RECEIPT_INTERCEPT === "1" && event.text === "receipt extension echo" && event.source === "rpc") {
      pi.sendUserMessage(event.text, { deliverAs: "followUp" });
      return { action: "handled" as const };
    }
    if (event.text.startsWith("hold ")) {
      await holdGate(event.text.slice(5).trim());
      return { action: "handled" as const };
    }
    return event.text.startsWith("swallow") ? { action: "handled" as const } : { action: "continue" as const };
  });

  if (process.env.PI_FAKE_RECEIPT_CONTEXT === "1") {
    pi.on("context", event => ({ messages: event.messages.filter(message => message.role !== "user" || textOf(message) !== "removed from request") }));
  }
  if (process.env.PI_FAKE_DURABLE_FOCUSED === "1") {
    pi.on("context", async event => {
      const last = event.messages.at(-1);
      if (last?.role === "user" && textOf(last) === "deny provider") throw new Error("test context policy denied");
      if (last?.role === "toolResult" && textOf(last) === process.env.PI_FAKE_HOLD_RESULT_CONTEXT) await holdGate("after-tool-commit");
    });
  }

  // `/kick <text>` starts a turn from inside the extension, so no daemon prompt is waiting on it.
  pi.registerCommand("kick", { description: "Start a turn with the given text", handler: async (args) => void pi.sendUserMessage(args) });

  pi.on("tool_call", async event => {
    if (process.env.PI_FAKE_DURABLE_FOCUSED === "1" && event.toolName === "gate" && event.input.name === "denied-tool") {
      throw new Error("test tool policy denied");
    }
    if (event.toolCallId === "supervisor-live-tool" && event.toolName === "read") await holdGate("supervisor-live-tool");
  });

  // `/slow <gate>` holds the starting prompt open on that gate, then finishes without a turn.
  pi.registerCommand("slow", {
    description: "Hold the starting prompt open on the named gate, then finish without a turn",
    handler: async (args) => holdGate(args.trim()),
  });

  // Pi 1.x only: while `settle.hold` exists in the gate dir, agent_settled blocks until `settle.release` appears.
  if (process.env.PI_FAKE_DURABLE_FOCUSED !== "1") (pi as unknown as { on(event: string, handler: () => Promise<void>): void }).on("agent_settled", async () => {
    if (!existsSync(join(gateDir(), "settle.hold"))) return;
    writeFileSync(join(gateDir(), "settle.started"), String(Date.now()));
    const deadline = Date.now() + 20_000;
    while (!existsSync(join(gateDir(), "settle.release")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  });

  pi.registerProvider("fake", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "fake-key",
    api: "fake-api" as never,
    models: [{ id: "fake-1", name: "Fake 1", reasoning: false, input: process.env.PI_FAKE_INPUT_LEDGER === "1" ? ["text", "image"] : ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const messages = context.messages as Array<{ role: string; content?: unknown; toolName?: string }>;
      if (logFile()) {
        appendFileSync(logFile(), `${JSON.stringify({ at: Date.now(), messages: messages.map((m) => ({ role: m.role, text: textOf(m) })) })}\n`);
        if (process.env.PI_FAKE_INPUT_LEDGER === "1") {
          appendFileSync(`${logFile()}.requests`, `${JSON.stringify(messages)}\n`);
        }
      }
      // Pi appends hidden Goal updates as user messages. Look for the fixture
      // command only in this input batch, never across a tool result or reply.
      let last = messages.at(-1);
      if (process.env.PI_FAKE_BACKGROUND_TOOLS === "1") {
        for (let i = messages.length - 1; i >= 0 && messages[i]?.role === "user"; i--) {
          if (textOf(messages[i]!).startsWith("background fixture ")) {
            last = messages[i];
            break;
          }
        }
      }
      const text = last ? textOf(last) : "";
      let content: Array<{ type: "text"; text: string } | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }>;
      let stopReason: "stop" | "toolUse" = "stop";
      let user = -1;
      if (process.env.PI_BASELINE_INVESTIGATION === "1") {
        user = messages.length - 1;
        while (user >= 0 && messages[user]?.role !== "user") user--;
      }
      const repeatedReads = user >= 0 && /case=(correction|durable|live|burst)$/.test(textOf(messages[user]!))
        ? messages.slice(user + 1).filter(message => message.role === "toolResult" && message.toolName === "read").length : -1;
      if (repeatedReads >= 0 && repeatedReads < 3) {
        content = [{ type: "toolCall", id: `archive-read-${repeatedReads}`, name: "read", arguments: { path: "archive.txt" } }];
        stopReason = "toolUse";
      } else if (repeatedReads === 3 && last?.toolName === "read" && /case=live$/.test(textOf(messages[user]!))) {
        content = [{ type: "toolCall", id: "supervisor-live-tool", name: "read", arguments: { path: "archive.txt" } }];
        stopReason = "toolUse";
      } else if (last?.role === "user" && text.startsWith("tool ")) {
        content = [{ type: "toolCall", id: `call-${Date.now()}`, name: "gate", arguments: { name: text.slice(5).trim() } }];
        stopReason = "toolUse";
      } else if (last?.role === "user" && text.startsWith("ask ")) {
        content = [{ type: "toolCall", id: `call-${Date.now()}`, name: "ask", arguments: { question: text.slice(4).trim() } }];
        stopReason = "toolUse";
      } else if (process.env.PI_FAKE_BACKGROUND_TOOLS === "1" && last?.role === "user" && text.startsWith("background fixture ")) {
        const { name, params, key } = JSON.parse(text.slice("background fixture ".length));
        content = [{ type: "toolCall", id: key ?? `call-${randomUUID()}`, name, arguments: params }];
        stopReason = "toolUse";
      } else if (last?.role === "toolResult") {
        content = [{ type: "text", text: `tool-done:${text}` }];
      } else {
        content = [{ type: "text", text: `echo:${text}` }];
      }
      const message = {
        role: "assistant" as const,
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason,
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message as never });
        stream.push({ type: "done", reason: stopReason, message: message as never });
      });
      return stream;
    },
  });

  registerFixtureTools(pi);
}

/** Register the same tools for the real offline provider workload. */
export function registerFixtureTools(pi: ExtensionAPI) {
  pi.registerTool({
    name: "gate",
    label: "Gate",
    description: "Block until the test releases the named gate",
    parameters: Type.Object({ name: Type.String() }),
    async execute(_id, params, signal) {
      if (process.env.PI_FAKE_INPUT_LEDGER === "1") appendFileSync(`${logFile()}.tools`, `${params.name}\n`);
      writeFileSync(join(gateDir(), `${params.name}.started`), String(Date.now()));
      const holdOnAbort = process.env.PI_FAKE_HOLD_GATE_ON_ABORT === params.name;
      if (holdOnAbort) signal?.addEventListener("abort", () => {
        writeFileSync(join(gateDir(), `${params.name}.aborted`), "1");
      }, { once: true });
      const release = join(gateDir(), `${params.name}.release`);
      const deadline = Date.now() + 20_000;
      while (!existsSync(release) && (holdOnAbort || !signal?.aborted) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
      writeFileSync(join(gateDir(), `${params.name}.finished`), String(Date.now()));
      const usage = process.env.PI_FAKE_GATE_USAGE === "1" ? {
        input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      } : undefined;
      return { content: [{ type: "text", text: `gate:${params.name}` }], details: {}, ...(usage && { usage }) };
    },
  });

  pi.registerTool({
    name: "ask",
    label: "Ask",
    description: "Ask the person a question through the extension UI and return the answer",
    parameters: Type.Object({ question: Type.String() }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const answer = await ctx.ui.input(params.question, "answer");
      return { content: [{ type: "text", text: `answer:${answer ?? "none"}` }], details: {} };
    },
  });
}
