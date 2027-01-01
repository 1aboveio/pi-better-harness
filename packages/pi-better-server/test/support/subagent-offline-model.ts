import { existsSync, renameSync, watch, writeFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

export function continuationModels(baseUrl: string) {
  return { providers: { test: {
    baseUrl, api: "openai-completions", apiKey: "offline-fixture",
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    models: ["model", "escalated"].map(id => ({ id, name: id, reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
  } } };
}

/** Clean workers use the SDK's real OpenAI transport against this offline provider. */
export async function startContinuationModel(artifacts: string, onRequest?: (prompt: string) => void) {
  const sockets = new Set<import("node:net").Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  type Barrier = { state: "waiting" | "released" | "closed"; openedAtMs: number; finish(state: "released" | "closed"): void };
  const held = new Map<string, Barrier>();
  const server = createServer(async (request, response) => {
    let phase = "decode";
    try {
      let bytes = "";
    for await (const chunk of request) { bytes += chunk; if (bytes.length > 1024 * 1024) { response.writeHead(413).end(); return; } }
    const body = JSON.parse(bytes);
    const content = body.messages?.filter((message: any) => message.role === "user").at(-1)?.content ?? "";
    const prompt = typeof content === "string" ? content : content.map((part: any) => part.text ?? "").join("");
    phase = "fixture control";
    onRequest?.(prompt);
    const key = createHash("sha256").update(prompt).digest("hex");
    writeFileSync(join(artifacts, `request-${key}.json`), JSON.stringify({ model: body.model, prompt }));
    const path = join(artifacts, `control-${key}.json`);
    const control = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    if (control.captureToolExchange) {
      const toolResponses = body.messages.filter((message: any) => message.role === "tool");
      writeFileSync(join(artifacts, `${toolResponses.length ? "tool-results" : "tool-loadout"}-${key}.json`), JSON.stringify({
        toolNames: body.tools?.map((tool: any) => tool.function.name) ?? [],
        system: body.messages.filter((message: any) => ["system", "developer"].includes(message.role)),
        toolResponses,
      }));
    }
    if (control.releaseFromFixture) {
      phase = "caller release";
      if (held.has(prompt)) throw new Error("Duplicate held model request");
      const state = await new Promise<Barrier["state"]>(resolve => {
        const closed = () => finish("closed");
        function finish(state: "released" | "closed") {
          if (barrier.state !== "waiting") return;
          barrier.state = state;
          response.off("close", closed);
          resolve(state);
        }
        const barrier: Barrier = { state: "waiting", openedAtMs: performance.now(), finish };
        held.set(prompt, barrier);
        response.once("close", closed);
        if (response.destroyed) closed();
      });
      if (state !== "released" || response.destroyed) return;
    } else if (control.holdForForegroundExit) {
      phase = "foreground release file";
      const released = join(artifacts, `release-${key}`);
      await new Promise<void>((resolve, reject) => {
        const watcher = watch(artifacts, () => { if (existsSync(released)) done(); });
        const timeout = setTimeout(() => done(new Error("Foreground never released the child")), 60000);
        function done(error?: Error) {
          watcher.close(); clearTimeout(timeout); response.off("close", done);
          if (error) reject(error); else resolve();
        }
        response.once("close", done);
        if (existsSync(released)) done();
      });
    }
    phase = "response";
    const pause = control.sleepMs;
    if (pause) await new Promise<void>(resolve => { const timer = setTimeout(() => { timers.delete(timer); resolve(); }, pause); timers.add(timer); });
    const followup = body.messages?.some((message: any) => message.role === "assistant");
    const answer = control.answer ?? (followup ? `FOLLOWUP:${prompt}` : "INITIAL ANSWER");
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (delta: unknown, finish_reason: string | null = null) => response.write(`data: ${JSON.stringify({ id: "offline-continuation", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    const toolRequest = join(artifacts, `tool-call-${key}.json`);
    if ((!followup || body.messages.at(-1)?.role === "user") && existsSync(toolRequest)) {
      const call = JSON.parse(readFileSync(toolRequest, "utf8"));
      const calls = Array.isArray(call) ? call : [{ id: "fixture-tool-call", ...call }];
      send({ role: "assistant", tool_calls: calls.map((item, index) => ({ index, id: item.id ?? `fixture-tool-call-${index}`, type: "function",
        function: { name: item.name, arguments: JSON.stringify(item.arguments) } })) });
      send({}, "tool_calls");
    } else {
      send({ role: "assistant", content: answer });
      send({}, "stop");
    }
    response.end("data: [DONE]\n\n");
    } catch (error) {
      if (!response.destroyed && !response.headersSent) {
        if (phase === "decode") response.writeHead(400).end("Invalid offline model request");
        else response.writeHead(500).end(`Offline model fixture failed during ${phase}: ${String(error)}`);
      } else if (!response.destroyed) response.destroy();
    }
  });
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as import("node:net").AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, gate(prompt: string) {
    const barrier = held.get(prompt);
    return barrier && { state: barrier.state, openedAtMs: barrier.openedAtMs };
  }, release(prompt: string) {
    const barrier = held.get(prompt);
    if (barrier?.state !== "waiting") throw new Error("No waiting offline model barrier");
    barrier.finish("released");
  }, async close() {
    for (const timer of timers) clearTimeout(timer);
    for (const barrier of held.values()) if (barrier.state === "waiting") barrier.finish("closed");
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

/** External model substitute; the production SDK and worker bootstrap remain real. */
export default function offline(pi: ExtensionAPI) {
  let turn = 0;
  pi.registerProvider("openai", {
    baseUrl: "https://example.invalid", apiKey: "offline-fixture", api: "openai-completions",
    models: [{ id: "gpt-4.1", name: "Offline launch fixture", input: ["text"], reasoning: false,
      contextWindow: 128000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      turn++;
      const stream = createAssistantMessageEventStream();
      const gate = process.env.LAUNCH_RELEASE!, entered = process.env.LAUNCH_ENTERED!;
      const nested = context.messages.filter(message => message.role === "user").at(-1);
      const prompt = typeof nested?.content === "string" ? nested.content : nested?.content.map(part => part.type === "text" ? part.text : "").join("");
      const level = /^delegation-level-([1-4])$/.exec(prompt ?? "")?.[1];
      if (level && process.env.LAUNCH_NESTED_EVIDENCE) {
        const directory = process.env.LAUNCH_NESTED_EVIDENCE;
        if (turn === 1) writeFileSync(join(directory, `nested-${level}-writer.json`), JSON.stringify({ pid: process.pid }));
        const result = context.messages.filter(message => message.role === "toolResult" && message.toolName === "subagent_spawn").at(-1);
        if (result) {
          const file = join(directory, `nested-${level}-tool-result.json`);
          writeFileSync(`${file}.tmp`, JSON.stringify(result));
          renameSync(`${file}.tmp`, file);
        }
        const content = result ? [{ type: "text", text: "Nested fixture finished." }]
          : [{ type: "toolCall", id: `nested-${level}`, name: "subagent_spawn", arguments: {
            prompt: `delegation-level-${Number(level) + 1}`, model: "openai/gpt-4.1", callback: false,
            tools: "read", skills: [], isolation: false, sandbox: false, allow_nested: true,
          } }];
        const reason = result ? "stop" : "toolUse";
        const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
          stopReason: reason, timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
            totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as const;
        queueMicrotask(() => {
          stream.push({ type: "done", reason, message: message as any });
          stream.end();
        });
        return stream;
      }
      if (turn === 1) {
        const proof = JSON.stringify({ pid: process.pid, model: model.id });
        writeFileSync(entered, proof);
        writeFileSync(`${entered}.${process.pid}`, proof);
      }
      const finish = () => {
        const content = turn === 1 ? [{ type: "toolCall", id: "launch-report", name: "report_assignment_result", arguments: {
          status: "complete", reason: "Offline provider observed real worker bootstrap and release", evidence: [{ path: entered, explanation: "Actual worker PID and model after production bootstrap" }] } }]
          : [{ type: "text", text: "real-worker-bootstrap-complete" }];
        const reason = turn === 1 ? "toolUse" : "stop";
        const response: any = { role: "assistant", content,
          api: model.api, provider: model.provider, model: model.id, stopReason: reason, timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
        stream.push({ type: "start", partial: response }); stream.push({ type: "done", reason, message: response }); stream.end();
      };
      if (existsSync(gate)) queueMicrotask(finish);
      else {
        const release = () => {
          if (!existsSync(gate)) return;
          watcher.close();
          finish();
        };
        const watcher = watch(process.env.LAUNCH_WORKSPACE!, release);
        // The parent may release between the first check and the subscription.
        release();
      }
      return stream;
    },
  });
}
