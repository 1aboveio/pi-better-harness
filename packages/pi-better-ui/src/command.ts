import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const alias = "/ui-gen";
const skill = "/skill:ui-gen";
const invocation = "The current user turn explicitly invoked the installed ui-gen skill. For an analysis with suitable public data, prepare an interactive result as well as the complete terminal answer. Follow explicit user limits and existing tool and source permissions.";

export function registerUiGen(pi: ExtensionAPI): void {
  let pending: { session: string; workspace: string; expanded?: string } | undefined;
  pi.on("input", (event, ctx) => {
    pending = undefined;
    if (event.source === "extension") return;
    const command = event.text.startsWith(alias) ? alias : event.text.startsWith(skill) ? skill : undefined;
    if (!command) return;
    const suffix = event.text.slice(command.length);
    const args = suffix.trimStart();
    if (suffix && suffix === args) return;
    if (event.source === "interactive" && !event.streamingBehavior && ctx.mode === "tui" && ctx.hasUI) {
      pending = { session: ctx.sessionManager.getSessionId(), workspace: ctx.cwd };
    }
    if (command === skill) return;
    // Pi expands the shipped skill on the original message, keeping its images and arguments.
    return { action: "transform", text: args ? `${skill} ${args}` : skill };
  });
  pi.on("before_agent_start", (event, ctx) => {
    if ("prompt" in event && pending?.session === ctx.sessionManager.getSessionId() && pending.workspace === ctx.cwd &&
        event.prompt.startsWith('<skill name="ui-gen" ')) pending.expanded = event.prompt;
    else pending = undefined;
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "user") return;
    const requested = pending;
    pending = undefined;
    const expanded = requested?.expanded;
    if (!expanded || requested.session !== ctx.sessionManager.getSessionId() || requested.workspace !== ctx.cwd ||
        typeof message.content === "string") return;
    const [text, ...rest] = message.content;
    if (text?.type !== "text" || (text.text !== expanded && !text.text.startsWith(`${expanded}\n\n`))) return;
    // Keep provenance in the saved invocation, before its untouched arguments.
    const body = expanded.indexOf("\n") + 1;
    if (body === 0) return;
    ctx.ui.notify("Using the installed ui-gen skill.", "info");
    return { message: { ...message, content: [{ ...text, text: `${text.text.slice(0, body)}${invocation}\n\n${text.text.slice(body)}` }, ...rest] } };
  });
  pi.on("session_shutdown", () => { pending = undefined; });
}
