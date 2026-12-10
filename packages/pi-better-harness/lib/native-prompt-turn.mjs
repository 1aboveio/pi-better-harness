import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { nativeRecordedDispatch } from "./prompt-turn.mjs";

export function nativeDecision(message) {
  return {
    text: message.content.filter(part => part.type === "text").map(part => part.text).join(""),
    calls: message.content.filter(part => part.type === "toolCall").map(part => ({ name: part.name, args: part.arguments })),
    finish: message.stopReason,
    ...(message.usage && { usage: message.usage }),
  };
}

export function nativeTrajectory(messages) {
  return messages.flatMap(message => {
    if (message.role === "assistant") {
      const content = [];
      for (const part of message.content) {
        if (part.type === "toolCall") content.push({ type: "toolCall", name: part.name, args: part.arguments });
        if (part.type === "text" && part.text) {
          const previous = content.at(-1);
          if (previous?.type === "text") previous.text += part.text;
          else content.push({ type: "text", text: part.text });
        }
      }
      return [{ content, finish: message.stopReason }];
    }
    return message.role === "toolResult" ? [{ name: message.toolName, content: message.content, isError: !!message.isError }] : [];
  });
}

export async function inReplayDirectory(run) {
  const root = await mkdtemp(join(tmpdir(), "instruction-arm-"));
  try {
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    return await run({ cwd, agentDir });
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
}

export async function nativePromptTurns({ cwd, agentDir, input, tools, controls, prompt, runtime, model, limits, dispatch }) {
  const { signal, claim } = limits;
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: agentDir, agentDir, settingsManager, noExtensions: true,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true, systemPromptOverride: () => prompt });
  await loader.reload();
  signal.throwIfAborted();
  const manager = SessionManager.inMemory(cwd);
  for (const message of input.messages) manager.appendMessage(message);

  const recorded = controls.tools.mode === "recorded" ? nativeRecordedDispatch(input.messages) : undefined;
  let blocked;
  let trace = [];
  const allowed = new Set(controls.tools.names);
  const customTools = tools.map(tool => ({ ...tool, label: tool.name, execute(_id, args) {
    if (blocked) throw Error(blocked);
    const deny = reason => {
      blocked = reason;
      trace.push({ name: tool.name, args, reason });
      throw Error(reason);
    };
    if (controls.tools.mode === "none" || !allowed.has(tool.name)) return deny("Tool is outside the replay scope");
    // Claim before any approved dispatch. No historical declarations can install code.
    try { claim("tool", tool.name); } catch (error) { return deny(error.message); }
    const result = recorded ? recorded(tool.name, args) : dispatch?.(tool.name, args);
    if (!result || result.reason) return deny(result?.reason ?? "No isolated implementation for this tool");
    const content = typeof result.content === "string" ? [{ type: "text", text: result.content }] : result.content;
    if (result.isError) return deny("Recorded tool error cannot be replayed by the isolated tool adapter");
    trace.push({ name: tool.name, args, content, isError: false });
    return { content };
  } }));

  const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: loader,
    sessionManager: manager, settingsManager, modelRuntime: runtime, model, thinkingLevel: controls.effort,
    tools: customTools.map(tool => tool.name), customTools });
  const abort = () => { void session.abort(); };
  signal.addEventListener("abort", abort, { once: true });
  const unsubscribe = session.subscribe(event => {
    if (!blocked && event.type === "tool_execution_end" && event.isError) {
      blocked = "Pi rejected an unsupported tool or arguments";
      trace.push({ name: event.toolName, reason: blocked });
    }
  });
  try {
    if (session.model?.id !== model.id || session.model?.provider !== model.provider || session.thinkingLevel !== controls.effort)
      return { turns: [], reason: "Pi could not apply the pinned model and effort" };
    session.agent.streamFunction = (selected, context, options) => {
      if (blocked) throw Error(blocked);
      claim("model");
      return runtime.streamSimple(selected, { ...context, systemPrompt: loader.getSystemPrompt(), tools },
        { ...options, signal, cacheRetention: "none" });
    };

    const turns = [];
    let diverged = false;
    for (const [index, turn] of (input.turns ?? [null]).entries()) {
      signal.throwIfAborted();
      const offset = session.messages.length;
      trace = [];
      await (turn ? session.prompt(turn.text, { expandPromptTemplates: false, images: turn.images }) : session.agent.continue());
      const emitted = session.messages.slice(offset);
      const replies = emitted.filter(message => message.role === "assistant").map(nativeDecision);
      const terminal = replies.at(-1);
      turns.push({ replies, tools: trace });
      const unsupported = trace.find(item => item.reason)?.reason ?? blocked;
      if (unsupported || terminal?.finish !== "stop") return { turns, reason: unsupported ?? `Native Pi stopped with ${terminal?.finish ?? "no assistant result"}` };
      const next = input.turns?.[index + 1];
      if (next) {
        diverged ||= !isDeepStrictEqual(nativeTrajectory(emitted), turn.original);
        if (diverged && !next.independent) return { turns, reason: "The next user input depends on a different historical turn" };
      }
    }
    return { turns };
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", abort);
    await session.dispose();
  }
}
