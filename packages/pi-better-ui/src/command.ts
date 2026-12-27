import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const alias = "/ui-gen";
const skill = "/skill:ui-gen";
const invocation = "The current user turn explicitly invoked the installed ui-gen skill. For an analysis with suitable public data, prepare an interactive result as well as the complete terminal answer. Follow explicit user limits and existing tool and source permissions.";

export function registerUiGen(pi: ExtensionAPI): void {
  let pending: { session: string; workspace: string } | undefined;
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
  pi.on("before_agent_start", (_event, ctx) => {
    const requested = pending;
    pending = undefined;
    if (requested?.session === ctx.sessionManager.getSessionId() && requested.workspace === ctx.cwd) {
      return { message: { customType: "pi-better-ui:skill-invocation", content: invocation, display: true } };
    }
  });
  pi.on("session_shutdown", () => { pending = undefined; });
}
