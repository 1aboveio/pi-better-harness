import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Interaction, VERSION, type Availability, type PiUiHandle } from "./interaction.ts";
import { guardRepeatedConfirmation, terminalView } from "./terminal.ts";
import { bindResultSchema, bindSchema, copyResult, project, record, renderSchema, summary, type Completion } from "./view.ts";

type Source = { name: string; path: string; parameters: unknown };
type Ticket = {
  ref: string;
  parent: string;
  source: Source;
  signal?: AbortSignal;
  id?: string;
  captured?: { data: unknown; readAt: string };
  error?: string;
};
const missing = "No current snapshot. Ask the user before reading again.";
const solo = "Call ui_render alone as a top-level tool.";
const output = (text: string, terminate = false) => ({ content: [{ type: "text" as const, text }], details: {}, ...(terminate ? { terminate } : {}) });
const scopeOf = (ctx: ExtensionContext) => JSON.stringify([ctx.sessionManager.getSessionId(), ctx.cwd]);

export default function (pi: ExtensionAPI) {
  let scope: string | undefined;
  let generation = 0;
  let ticket: Ticket | undefined;
  let snapshot: (NonNullable<Ticket["captured"]> & { ref: string; source: Source }) | undefined;
  let failure: { ref: string; reason: string } | undefined;
  let interaction: Interaction | undefined;
  let draw: (() => void) | undefined;
  let clearConfirmationGuard: (() => void) | undefined;
  let registered = false;
  const parents = new Map<string, { children: Set<string>; bound: boolean }>();
  const binds = new Map<string, string>();
  const renders = new Set<string>();
  const listeners = new Set<(value: Availability) => void>();

  function notify() {
    draw?.();
    const availability = interaction?.availability() ?? null;
    for (const listener of listeners) {
      try { listener(availability); } catch { /* An optional presenter cannot interrupt Pi. */ }
    }
  }

  const handle: PiUiHandle = Object.freeze<PiUiHandle>({
    current: () => registered && interaction?.live() ? interaction.availability() : null,
    subscribe(listener) {
      if (!registered || typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    claim: (view, route) => interaction?.claim(view, route) ?? { ok: false, reason: "View is unavailable." },
    answer: (route, answer) => interaction?.answer(route, answer) ?? { ok: false, reason: "View is unavailable." },
    release: (view, epoch, route) => interaction?.release(view, epoch, route) ?? false,
  });

  function invalidate() {
    ++generation;
    ticket = snapshot = failure = undefined;
    interaction?.cancel();
  }

  function clear() {
    clearConfirmationGuard?.();
    clearConfirmationGuard = undefined;
    invalidate();
    parents.clear();
    binds.clear();
    renders.clear();
  }

  function source(name: string): Source | undefined {
    const tool = pi.getAllTools().find(tool => tool.name === name);
    const exposure = tool?.exposure;
    if (!tool || tool.sourceInfo.path !== "builtin:mcp" || tool.annotations?.readOnlyHint === false ||
        tool.annotations?.destructiveHint === true || exposure === "hidden" || exposure === "model-only" ||
        (exposure === "direct" && !pi.getActiveTools().includes(name))) return;
    return { name, path: tool.sourceInfo.path, parameters: tool.parameters };
  }

  function available(original: Source): boolean {
    const current = source(original.name);
    return current?.path === original.path && current.parameters === original.parameters;
  }

  const registration = Object.freeze({ version: VERSION, handle });
  function announce() { if (registered) pi.events.emit("pi-ui/1:register", registration); }
  pi.events.on("pi-ui/1:discover", announce);
  // Trusted in-process authority adapters can signal changes which Pi cannot detect generically.
  pi.events.on("pi-ui/1:invalidate", invalidate);
  pi.on("mcp_servers_change", invalidate);
  pi.on("session_start", (_event, ctx) => {
    clear();
    scope = scopeOf(ctx);
    registered = ctx.mode === "tui" && ctx.hasUI;
    announce();
  });
  pi.on("session_shutdown", () => {
    clear();
    scope = undefined;
    if (registered) {
      registered = false;
      pi.events.emit("pi-ui/1:unregister", registration);
    }
    listeners.clear();
  });
  pi.on("session_tree", clear);
  pi.on("session_compact", clear);
  pi.on("agent_end", () => { ticket = undefined; parents.clear(); binds.clear(); renders.clear(); });

  pi.on("tool_call", (event, ctx) => {
    const { toolName, toolCallId, parentToolCallId } = event;
    if (toolName === "codemode" && !parentToolCallId && scope === scopeOf(ctx)) {
      parents.set(toolCallId, { children: new Set(), bound: false });
    }
    if (toolName === "ui_bind") {
      if (!parentToolCallId || !parents.has(parentToolCallId) || scope !== scopeOf(ctx)) {
        return { block: true, reason: "Use ui_bind inside a top-level Codemode call." };
      }
      binds.set(toolCallId, parentToolCallId);
    }
    if (toolName === "ui_render") {
      const leaf = ctx.sessionManager.getLeafEntry();
      const message = leaf?.type === "message" ? leaf.message : undefined;
      const calls = message?.role === "assistant" ? message.content.filter(part => part.type === "toolCall") : [];
      if (parentToolCallId || calls.length !== 1 || calls[0].id !== toolCallId || calls[0].name !== toolName) {
        return { block: true, reason: solo };
      }
      renders.add(toolCallId);
    }
  });

  pi.on("tool_execution_start", ({ parentToolCallId, toolName, toolCallId }) => {
    if (!parentToolCallId) return;
    const parent = parents.get(parentToolCallId);
    if (!parent) return;
    const parallel = parent.children.size > 0;
    parent.children.add(toolCallId);
    const current = ticket;
    if (!current || current.parent !== parentToolCallId || current.error) return;
    if (parallel || toolName === "ui_bind" || (!current.id && toolName !== current.source.name) ||
        (current.id && toolName === current.source.name)) {
      current.error = "Binding is ambiguous. Bind once and immediately await the named read.";
      current.captured = undefined;
    } else if (!current.id) {
      current.id = toolCallId;
    }
  });

  pi.on("tool_execution_end", (event, ctx) => {
    const { toolName, toolCallId, parentToolCallId, result, isError } = event;
    binds.delete(toolCallId);
    renders.delete(toolCallId);
    if (parentToolCallId) parents.get(parentToolCallId)?.children.delete(toolCallId);
    else if (toolName === "codemode") parents.delete(toolCallId);
    if (snapshot?.source.name === toolName && (isError || !available(snapshot.source))) invalidate();
    const current = ticket;
    if (!current || scope !== scopeOf(ctx)) return;
    if (toolCallId === current.id && parentToolCallId === current.parent && !current.error) {
      if (isError || current.signal?.aborted || !available(current.source)) {
        current.error = "The bound read failed or is unavailable.";
        return;
      }
      try {
        current.captured = { data: copyResult(result.structuredContent), readAt: new Date().toISOString() };
      } catch (error) {
        current.error = error instanceof Error && !(error instanceof TypeError) ? error.message : "Invalid source result.";
      }
    } else if (!parentToolCallId && toolName === "codemode" && toolCallId === current.parent) {
      ticket = undefined;
      if (isError || current.signal?.aborted || !current.captured || !available(current.source)) {
        failure = { ref: current.ref, reason: current.error ?? "The bound read or its Codemode parent did not complete." };
      } else {
        snapshot = { ...current.captured, ref: current.ref, source: current.source };
      }
    }
  });

  pi.registerTool({
    name: "ui_bind", label: "Bind result", exposure: "codemode", parameters: bindSchema, outputSchema: bindResultSchema,
    description: "Inside top-level Codemode, bind one permitted MCP read. Await this call, then immediately await the named read. Keep the reference and report only the structure and a small semantic summary.",
    async execute(id, input, signal, _update, ctx) {
      const parentId = binds.get(id);
      binds.delete(id);
      const parent = parentId === undefined ? undefined : parents.get(parentId);
      if (!parent || !parentId || scope !== scopeOf(ctx) || signal?.aborted) throw new Error("A direct child of top-level Codemode is required.");
      if (ticket && ticket.parent !== parentId) throw new Error("A binding is already in progress.");
      if (parent.bound || parent.children.size !== 1 || !parent.children.has(id)) {
        throw new Error("Bind once with no other pending child calls.");
      }
      parent.bound = true;
      invalidate();
      if (!record(input) || Object.keys(input).length !== 1 || typeof input.name !== "string" ||
          input.name.length > 128 || !/^mcp__[^\s]+__[^\s]+$/.test(input.name)) throw new Error("Choose an available MCP read tool by name.");
      const target = source(input.name);
      if (!target) throw new Error("The MCP tool is unavailable.");
      ticket = { ref: randomUUID(), parent: parentId, source: target, signal };
      return { ...output(ticket.ref), structuredContent: { ref: ticket.ref } };
    },
  });

  pi.registerTool({
    name: "ui_render", label: "Browse result", exposure: "model-only", parameters: renderSchema,
    description: "Open a declared view of a previously bound result as the only call in this turn. Load the interactive-results skill for usage. Use text for simple answers.",
    async execute(id, params, signal, _update, ctx) {
      if (!renders.delete(id)) return output(solo);
      if (scope !== scopeOf(ctx) || signal?.aborted) return output(missing);
      const current = snapshot;
      const ref = record(params) && Object.hasOwn(params, "ref") ? params.ref : undefined;
      if (!current || current.ref !== ref) return output(failure && failure.ref === ref ? `${failure.reason} ${missing}` : missing);
      const revision = generation;
      const authorized = () => revision === generation && snapshot === current && scope === scopeOf(ctx) && available(current.source);
      if (!authorized()) { invalidate(); return output(missing); }
      let view;
      try { view = project(params, current.data, { view: randomUUID(), source: current.source.name, readAt: current.readAt }); }
      catch (error) { return output(error instanceof Error ? error.message : "Invalid view definition."); }
      if (ctx.mode !== "tui" || !ctx.hasUI) return output(summary(view));

      let active: Interaction | undefined;
      const cancel = () => active?.cancel();
      try {
        clearConfirmationGuard?.();
        clearConfirmationGuard = undefined;
        const completion = await ctx.ui.custom<Completion>((tui, theme, keys, done) => {
          // Pi dispatches all keys in one terminal read synchronously. Keep that read in the
          // closed view so a second Enter cannot reach the restored editor.
          active = new Interaction(view, authorized, completion => queueMicrotask(() => done(completion)), notify);
          const component = terminalView(active, theme, keys, () => tui.requestRender(), () => tui.terminal.rows, confirmation => {
            clearConfirmationGuard = guardRepeatedConfirmation(ctx.ui, keys, confirmation);
          });
          draw = () => tui.requestRender();
          interaction = active;
          signal?.addEventListener("abort", cancel, { once: true });
          if (signal?.aborted || !authorized()) active.cancel();
          else notify();
          return component;
        });
        return output(JSON.stringify(completion), true);
      } catch {
        cancel();
        return output(JSON.stringify({ cancelled: true }), true);
      } finally {
        signal?.removeEventListener("abort", cancel);
        if (interaction === active) { interaction = undefined; draw = undefined; }
      }
    },
  });
}
