import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerUiGen, requestsResultPage } from "./command.ts";
import { capabilities, capabilitiesSchema } from "./capabilities.ts";
import { Interaction, VERSION, type Availability, type PiUiHandle } from "./interaction.ts";
import { guardRepeatedConfirmation, terminalView } from "./terminal.ts";
import { resultTurns } from "./result-turn.ts";
import type { ResultJsx, ResultServer } from "./result-server.ts";
import { bindResultSchema, bindSchema, copyResult, jsxPage, project, publicQuestion, publicTable, record, renderArguments, renderSchema, summary, type Completion, type Projection } from "./view.ts";
import { installResultFollowup } from "./result-followup.ts";
import type { Replacement } from "./result-replacement.ts";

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
const solo = (name: string) => `Call ${name} alone as a top-level tool.`;
const output = (text: string, terminate = false) => ({ content: [{ type: "text" as const, text }], details: {}, ...(terminate ? { terminate } : {}) });
const scopeOf = (ctx: ExtensionContext) => JSON.stringify([ctx.sessionManager.getSessionId(), ctx.cwd]);
const browserInput = (value: unknown) => record(value) && ["publicTable", "jsx", "actions"].some(name => Object.hasOwn(value, name) && value[name] !== null);

export default function (pi: ExtensionAPI) {
  registerUiGen(pi);
  const turns = resultTurns(pi);
  let scope: string | undefined;
  let generation = 0;
  let ticket: Ticket | undefined;
  let snapshot: (NonNullable<Ticket["captured"]> & { ref: string; source: Source }) | undefined;
  let failure: { ref: string; reason: string } | undefined;
  let interaction: Interaction | undefined;
  let draw: (() => void) | undefined;
  let clearConfirmationGuard: (() => void) | undefined;
  let registered = false;
  let browser: ResultServer | undefined;
  const followup = installResultFollowup(pi, () => browser);
  let clearResultLinks: (() => void) | undefined;
  const openTabLabels = new Set<string>();
  let browserEpoch = 0;
  let optedIn = false;
  let finalText = false;
  let pendingPage: { id: string; body: string; jsx?: ResultJsx; signal?: AbortSignal } | undefined;
  let pendingUpdate: { replacement: Replacement; target: NonNullable<ReturnType<typeof followup.replacement>>; signal?: AbortSignal } | undefined;
  let updating = false;
  let attemptedUpdate = false;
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
    clearBrowser();
    followup.reset();
    optedIn = false;
    parents.clear();
    binds.clear();
    renders.clear();
  }

  function clearBrowser() {
    ++browserEpoch;
    pendingPage = undefined;
    pendingUpdate = undefined;
    updating = false;
    browser?.close();
    browser = undefined;
    followup.clear();
    clearResultLinks?.();
    clearResultLinks = undefined;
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
  pi.events.on("pi-ui/1:invalidate", () => { invalidate(); clearBrowser(); });
  pi.events.on("pi-ui/result:invalidate", (value: unknown) => {
    if (record(value) && Object.keys(value).length === 1 && typeof value.resultId === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.resultId)) {
      browser?.revoke(value.resultId);
    } else {
      clearBrowser();
    }
  });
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
  pi.on("message_end", ({ message }, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI || message.role !== "user") return;
    pendingPage = undefined;
    finalText = false;
    const text = typeof message.content === "string" ? message.content : message.content.find(part => part.type === "text")?.text;
    optedIn = text !== undefined && requestsResultPage(text);
  });
  pi.on("agent_end", ({ messages }) => {
    ticket = undefined;
    parents.clear();
    binds.clear();
    renders.clear();
    if (!pendingPage && !updating) return;
    const last = messages.at(-1);
    finalText = last?.role === "assistant" && last.stopReason === "stop" &&
      last.content.some(part => part.type === "text" && part.text.trim() !== "");
    if (!finalText) pendingPage = undefined;
  });
  pi.on("before_agent_start", () => {
    updating = !!followup.replacement();
    attemptedUpdate = false;
  });
  pi.on("agent_settled", async (event, ctx) => {
    if (updating) {
      const update = pendingUpdate;
      updating = false;
      pendingUpdate = undefined;
      const ok = update && finalText && !("aborted" in event && event.aborted) && !update.signal?.aborted &&
        browser === update.target.server && await update.target.server.prepareReplacement(update.target.target, update.replacement);
      if (!ok) ctx.ui.notify("The result view could not be updated. The terminal answer remains available.", "warning");
    }
    const page = pendingPage;
    pendingPage = undefined;
    optedIn = false;
    if (!page || !finalText || ("aborted" in event && event.aborted)) return;
    const epoch = browserEpoch;
    const available = () => epoch === browserEpoch && scope === scopeOf(ctx) && !page.signal?.aborted;
    try {
      await publishResult(ctx, page.body, available, undefined, page.jsx);
    } catch {
      if (available()) ctx.ui.notify("The local result page is unavailable. The text answer is above.", "warning");
    }
  });

  async function publishResult(ctx: ExtensionContext, body: string, available: () => boolean, question?: Parameters<ResultServer["publish"]>[2], jsx?: ResultJsx) {
    // Pi can explicitly capture raw terminal render output for debugging.
    if (process.env.PI_TUI_WRITE_LOG || process.env.PI_TUI_DEBUG === "1" || process.env.PI_TUI_DEBUG_REDRAW === "1") {
      throw new Error("Terminal render logging is enabled.");
    }
    const [{ ResultServer }, { installResultLinks }] = await Promise.all([import("./result-server.ts"), import("./result-link.ts")]);
    if (!available()) return;
    clearResultLinks ??= installResultLinks(ctx.ui, (url, id) => browser?.terminalTarget(url, id));
    browser ??= new ResultServer(undefined, {
      onTab(label, open) {
        if (open) openTabLabels.add(label);
        else {
          openTabLabels.delete(label);
          followup.disconnected(label);
        }
        ctx.ui.setStatus("pi-better-ui:result-tabs", openTabLabels.size ? `Result tabs: ${[...openTabLabels].join(" ")}` : undefined);
      },
      onDisconnect: followup.disconnected,
      onReplace: followup.replaced,
      onUpdateFailure: () => {
        if (scope === scopeOf(ctx)) ctx.ui.notify("The result view could not be updated. The terminal answer remains available.", "warning");
      },
      onSelection(selection) {
        try { followup.selected(selection); }
        finally { pi.events.emit("pi-ui/result:selection", selection); }
      },
      canExplain: () => scope === scopeOf(ctx) && turns.canStart(ctx),
      onExplain: request => scope === scopeOf(ctx) && turns.start(ctx, request),
    });
    const { reference, label } = await browser.publish(body, available, question, jsx);
    if (available()) ctx.ui.notify(`${question ? `${question.text} ` : ""}\x1b]8;;${reference}\x1b\\Open local result ${label}\x1b]8;;\x1b\\ (15 min)`, "info");
  }

  pi.on("tool_call", (event, ctx) => {
    const { toolName, toolCallId, parentToolCallId } = event;
    if (followup.replacement()) {
      if (toolName !== "ui_render" || attemptedUpdate) return { block: true, reason: "Only one ui_render is available for a result view update." };
      attemptedUpdate = true;
    }
    if (toolName === "codemode" && !parentToolCallId && scope === scopeOf(ctx)) {
      parents.set(toolCallId, { children: new Set(), bound: false });
    }
    if (toolName === "ui_bind") {
      if (!parentToolCallId || !parents.has(parentToolCallId) || scope !== scopeOf(ctx)) {
        return { block: true, reason: "Use ui_bind inside a top-level Codemode call." };
      }
      binds.set(toolCallId, parentToolCallId);
    }
    if (toolName === "ui_render" || toolName === "ui_capabilities") {
      if (toolName === "ui_render" && browserInput(event.input)) pendingPage = undefined;
      const leaf = ctx.sessionManager.getLeafEntry();
      const message = leaf?.type === "message" ? leaf.message : undefined;
      const calls = message?.role === "assistant" ? message.content.filter(part => part.type === "toolCall") : [];
      if (parentToolCallId || calls.length !== 1 || calls[0].id !== toolCallId || calls[0].name !== toolName) {
        return { block: true, reason: solo(toolName) };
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
    if (isError && pendingPage?.id === toolCallId) pendingPage = undefined;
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
    description: "Call alone at the top level. For native selection, open a previously bound MCP result with ref, path and columns. For an explicitly requested local browser page, use title with jsx for local interaction or publicTable for a static view. JSX imports only react or react/jsx-runtime, must default-export a component, and may include a publicTable fallback. Use public or synthetic data only. Then give a complete text answer. Follow the ui-gen skill.",
    prepareArguments: renderArguments,
    async execute(id, params, signal, _update, ctx) {
      if (!renders.delete(id)) return output(solo("ui_render"));
      if (scope !== scopeOf(ctx) || signal?.aborted) return output(missing);
      const target = followup.replacement();
      const browserUpdate = turns.update();
      if (target || browserUpdate) {
        try {
          const current = () => !signal?.aborted && (target ? browser === target.server && !!target.server.currentTarget(target.target) : browserUpdate!.current());
          if (!current()) return output("The original result is unavailable. Give the terminal answer.");
          const { title, source, actions, table } = jsxPage(params);
          const { compileJsx } = await import("./jsx/compiler.ts");
          const compiled = await compileJsx(source, signal);
          if (!compiled.ok || !current()) return output("The update could not be prepared. Give the terminal answer.");
          const replacement = { title, table, jsx: { code: compiled.code, reset: actions.includes("reset"), actions } };
          if (target) pendingUpdate = { target, replacement, signal };
          else turns.prepared(replacement);
          return output("Candidate compiled. Give the complete terminal answer. The target view updates only after it starts successfully.");
        } catch {
          return output("The update requires valid public JSX. Give the terminal answer.");
        }
      }
      if (browserInput(params)) {
        if (ctx.mode !== "tui" || !ctx.hasUI) return output("A local result page requires interactive Pi. Give the complete text answer.");
        if (!optedIn) return output("A local result page requires an explicit request in this turn. Give the complete text answer.");
        try {
          const { publicQuestion: text, ...pageParams } = params;
          let jsx: ResultJsx | undefined;
          let body: string;
          if (Object.hasOwn(params, "jsx")) {
            const { title, source, table, actions } = jsxPage(pageParams);
            if (text !== undefined && (!table || !actions.includes("answer"))) return output("A public JSX question needs a public table and the answer action.");
            const epoch = browserEpoch;
            const { compileJsx } = await import("./jsx/compiler.ts");
            const compiled = await compileJsx(source, signal);
            if (epoch !== browserEpoch || scope !== scopeOf(ctx) || signal?.aborted || (!compiled.ok && compiled.reason === "cancelled")) return output(missing);
            if (compiled.ok) jsx = { code: compiled.code, reset: actions.includes("reset"), actions };
            else if (text === undefined) jsx = { failure: compiled.reason as "invalid" | "limit" | "unavailable" };
            body = JSON.stringify(table ?? { title, columns: [], rows: [] });
          } else body = publicTable(pageParams);
          if (text !== undefined) {
            const view = publicQuestion(text, JSON.parse(body), randomUUID());
            const epoch = browserEpoch;
            const current = () => interaction?.view === view && interaction.live() && !interaction.claimed ? interaction : undefined;
            const available = () => epoch === browserEpoch && scope === scopeOf(ctx);
            const question = { id: view.view, text: view.title, pending: () => !!current(), answer: (row: number) => current()?.submit(row, []).ok ?? false };
            return present(ctx, signal, view, available, () => {
              void publishResult(ctx, body, () => available() && !signal?.aborted, question, jsx).catch(() => {
                if (current()) ctx.ui.notify("The local result page is unavailable. Choose in Pi.", "warning");
              });
            });
          }
          pendingPage = { id, body, jsx, signal };
          if (jsx) {
            return output("code" in jsx
              ? "Interactive page prepared. Give the complete standalone text answer now. Pi displays the optional link after a successful answer."
              : `Interactive JSX could not be prepared (${jsx.failure}). The optional page will show the fallback. Give the complete standalone text answer now.`);
          }
        } catch (error) { return output(error instanceof Error ? error.message : "Invalid local result."); }
        return output("Public table prepared. Give the complete standalone text answer now. Pi displays the optional link after a successful answer.");
      }
      if (Object.hasOwn(params, "publicQuestion")) return output("A public question requires a public table.");
      const current = snapshot;
      if (!current || current.ref !== params.ref) return output(failure && failure.ref === params.ref ? `${failure.reason} ${missing}` : missing);
      if (!available(current.source)) { invalidate(); return output(missing); }
      let view;
      try { view = project(params, current.data, { view: randomUUID(), source: current.source.name, readAt: current.readAt }); }
      catch (error) { return output(error instanceof Error ? error.message : "Invalid view definition."); }
      return present(ctx, signal, view, () => snapshot === current && available(current.source));
    },
  });

  pi.registerTool({
    name: "ui_capabilities", label: "Browse MCP tools", exposure: "model-only", parameters: capabilitiesSchema,
    description: "Open a searchable view of the tools an MCP service advertises, without calling them. Use alone at the top level for discovery or when a catalog is empty or denied. Follow the ui-gen skill.",
    async execute(id, params, signal, _update, ctx) {
      if (!renders.delete(id)) return output(solo("ui_capabilities"));
      if (scope !== scopeOf(ctx) || signal?.aborted) return output("View is unavailable.");
      let catalog;
      try { catalog = capabilities(pi, params, randomUUID()); }
      catch (error) { return output(error instanceof Error ? error.message : "Invalid capability view."); }
      return present(ctx, signal, catalog.projection, catalog.available);
    },
  });

  async function present(ctx: ExtensionContext, signal: AbortSignal | undefined, view: Projection, stillAvailable: () => boolean, onReady?: () => void) {
    const revision = generation;
    const authorized = () => revision === generation && scope === scopeOf(ctx) && stillAvailable();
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
        else { notify(); onReady?.(); }
        return component;
      });
      return output(JSON.stringify(completion), !onReady || "cancelled" in completion);
    } catch {
      cancel();
      return output(JSON.stringify({ cancelled: true }), true);
    } finally {
      signal?.removeEventListener("abort", cancel);
      if (interaction === active) { interaction = undefined; draw = undefined; }
    }
  }
}
