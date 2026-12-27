import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ResultRequest } from "./result-action.ts";
import type { Replacement } from "./result-replacement.ts";

const MESSAGE_TYPE = "pi-better-ui:explain-result";

export function resultTurns(pi: ExtensionAPI) {
  let blockedByPrompt = false;
  let active: { id: string; request: ResultRequest; tools: string[]; response?: string; replacement?: Replacement;
    attempted?: boolean; started: boolean; matched: boolean } | undefined;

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
    return { messages: active.request.mode === "update" ? messages.slice(messages.indexOf(entry)) : [entry] };
  });
  pi.on("tool_call", (event, ctx) => {
    if (!active) return;
    if (active.request.mode === "update" && event.toolName === "ui_render" && !active.attempted && active.request.current()) {
      active.attempted = true;
      return;
    }
    ctx.abort();
    return { block: true, reason: "Tools are unavailable for result explanations." };
  });
  pi.on("agent_end", ({ messages }) => {
    if (!active) return;
    const answer = messages.at(-1);
    const start = active.request.mode === "update" ? messages.find(message => owns(message, active!.id)) : messages.at(-2);
    if (active.matched && start && owns(start, active.id) && answer?.role === "assistant" && answer.stopReason === "stop" &&
        answer.content.every(part => part.type !== "toolCall")) {
      active.response = answer.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    } else {
      active.response = undefined;
    }
  });
  pi.on("agent_settled", event => {
    if (!active?.started) return;
    const { tools, request, response, replacement } = active;
    active = undefined;
    pi.setActiveTools(tools);
    const complete = response && !("aborted" in event && event.aborted);
    request.finish(!complete ? { kind: "failed" } : request.mode === "update"
      ? replacement ? { kind: "ui", replacement } : { kind: "failed" } : { kind: "text", text: response });
  });

  return {
    canStart,
    update() { return active?.request.mode === "update" ? active.request : undefined; },
    prepared(replacement: Replacement) { if (active?.request.mode === "update") active.replacement = replacement; },
    start(ctx: ExtensionContext, request: ResultRequest) {
      if (!canStart(ctx) || !request.current()) return false;
      const id = randomUUID();
      const tools = pi.getActiveTools();
      active = { id, request, tools, started: false, matched: false };
      try {
        pi.setActiveTools(request.mode === "update" ? tools.filter(name => name === "ui_render") : []);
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
