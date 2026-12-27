import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ResultRequest } from "./result-action.ts";

const MESSAGE_TYPE = "pi-better-ui:explain-result";

type Explanation = {
  id: string;
  request: ResultRequest;
  tools?: string[];
  started: boolean;
  explaining: boolean;
  finished: boolean;
};

export function resultTurns(pi: ExtensionAPI) {
  let blockedByPrompt = false;
  let active: Explanation | undefined;

  const idle = (ctx: ExtensionContext) => !active && !blockedByPrompt && ctx.isIdle() && !ctx.hasPendingMessages();
  const canStart = (ctx: ExtensionContext) => idle(ctx) && !!ctx.model;
  const owns = (message: { role: string }, id: string) => message.role === "custom" &&
    "customType" in message && message.customType === MESSAGE_TYPE && "details" in message && message.details === id;

  function restrictTools(work: Explanation) {
    if (work.tools) return;
    work.tools = pi.getActiveTools();
    pi.setActiveTools([]);
  }

  function restoreTools(work: Explanation) {
    if (!work.tools) return;
    const tools = work.tools;
    work.tools = undefined;
    pi.setActiveTools(tools);
  }

  function finish(work: Explanation, text?: string) {
    if (work.finished) return;
    work.finished = true;
    work.request.finish(text ? { kind: "text", text } : { kind: "failed" });
  }

  pi.on("ui_prompt_start", () => { blockedByPrompt = true; });
  pi.on("ui_prompt_end", () => { blockedByPrompt = false; });
  pi.on("session_start", () => { blockedByPrompt = false; });
  pi.on("agent_start", () => { if (active) active.started = true; });
  pi.on("context", ({ messages }, ctx) => {
    if (!active || active.finished) return;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.role === "user") return;
      if (!owns(message, active.id)) continue;
      active.explaining = true;
      restrictTools(active);
      if (!active.request.current()) ctx.abort();
      return { messages: [message] };
    }
  });
  pi.on("tool_call", (_event, ctx) => {
    if (!active?.explaining) return;
    ctx.abort();
    return { block: true, reason: "Tools are unavailable for result explanations." };
  });
  pi.on("turn_end", ({ message }) => {
    if (!active?.explaining) return;
    active.explaining = false;
    // Pi prepares the next queued terminal turn before the run settles.
    restoreTools(active);
    if (message.role !== "assistant" || message.stopReason === "error") return;
    const text = message.stopReason === "stop" && message.content.every(part => part.type !== "toolCall")
      ? message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") : undefined;
    finish(active, text);
  });
  pi.on("agent_settled", () => {
    if (!active?.started) return;
    const work = active;
    active = undefined;
    restoreTools(work);
    finish(work);
  });

  return {
    idle,
    canStart,
    start(ctx: ExtensionContext, request: ResultRequest) {
      if (!canStart(ctx) || !request.current()) return false;
      const id = randomUUID();
      const work = active = { id, request, started: false, explaining: false, finished: false };
      try {
        restrictTools(work);
        pi.sendMessage({ customType: MESSAGE_TYPE, content: request.prompt, display: false, details: id }, { triggerTurn: true });
        return true;
      } catch (error) {
        active = undefined;
        restoreTools(work);
        throw error;
      }
    },
  };
}
