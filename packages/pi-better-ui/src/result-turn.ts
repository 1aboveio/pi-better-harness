import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ResultRequest } from "./result-action.ts";

const MESSAGE_TYPE = "pi-better-ui:explain-result";

export function resultTurns(pi: ExtensionAPI) {
  let blockedByPrompt = false;
  let active: { id: string; request: ResultRequest; tools: string[]; response?: string; started: boolean; matched: boolean } | undefined;

  const canStart = (ctx: ExtensionContext) => !active && !blockedByPrompt && ctx.isIdle() && !ctx.hasPendingMessages() && !!ctx.model;
  const owns = (message: { role: string }, id: string) => message.role === "custom" &&
    "customType" in message && message.customType === MESSAGE_TYPE && "details" in message && message.details === id;

  pi.on("ui_prompt_start", () => { blockedByPrompt = true; });
  pi.on("ui_prompt_end", () => { blockedByPrompt = false; });
  pi.on("session_start", () => { blockedByPrompt = false; });
  pi.on("agent_start", () => { if (active) active.started = true; });
  pi.on("context", ({ messages }, ctx) => {
    if (!active) return;
    const id = active.id;
    const entry = messages.find(message => owns(message, id));
    if (!entry) return;
    active.matched = true;
    if (!active.request.current()) ctx.abort();
    // The explanation needs only the clicked public projection. Exclude prior turns from its model input.
    return { messages: [entry] };
  });
  pi.on("tool_call", (_event, ctx) => {
    if (!active) return;
    ctx.abort();
    return { block: true, reason: "Tools are unavailable for result explanations." };
  });
  pi.on("agent_end", ({ messages }) => {
    if (!active) return;
    const answer = messages.at(-1);
    const start = messages.at(-2);
    if (active.matched && start && owns(start, active.id) && answer?.role === "assistant" && answer.stopReason === "stop" &&
        answer.content.every(part => part.type !== "toolCall")) {
      active.response = answer.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    } else {
      active.response = undefined;
    }
  });
  pi.on("agent_settled", event => {
    if (!active?.started) return;
    const { tools, request, response } = active;
    active = undefined;
    pi.setActiveTools(tools);
    request.finish(response && !("aborted" in event && event.aborted) ? { kind: "text", text: response } : { kind: "failed" });
  });

  return {
    canStart,
    start(ctx: ExtensionContext, request: ResultRequest) {
      if (!canStart(ctx) || !request.current()) return false;
      const id = randomUUID();
      const tools = pi.getActiveTools();
      active = { id, request, tools, started: false, matched: false };
      try {
        pi.setActiveTools([]);
        pi.sendMessage({ customType: MESSAGE_TYPE, content: request.prompt, display: false, details: id }, { triggerTurn: true });
        return true;
      } catch (error) {
        active = undefined;
        pi.setActiveTools(tools);
        throw error;
      }
    },
  };
}
