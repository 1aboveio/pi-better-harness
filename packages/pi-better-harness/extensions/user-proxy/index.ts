import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { check, decisionPrompt, Manual, normalizeQuestions, questionText, respectReservation, sensitiveText, validateDecision, type Decision, type Question } from "./decision.ts";
import { capture, ENTRY } from "./evidence.ts";
import { createProxyModeReader, GOAL_MODE_CHANGED, type ProxyMode } from "./goal-mode.ts";
import { resolveProxy, type ResolvedProxy } from "./model.ts";
import { ASK_TOOL, installLegacyReceiptRenderer, registerReceiptRenderer, USER_PROXY_SOURCE } from "./renderer.ts";
import { publishAutoMode, readAutoMode } from "./settings.ts";

const CHANNEL = "rpiv:ask-user:";

function provider(pi: ExtensionAPI) {
  const info = pi.getAllTools().find(t => t.name === ASK_TOOL)?.sourceInfo;
  try {
    if (!info || info.scope === "project") return;
    const path = realpathSync(info.path);
    if (basename(path) !== "index.ts") return;
    const pkg = JSON.parse(readFileSync(join(dirname(path), "package.json"), "utf8"));
    if (pkg.name === "@juicesharp/rpiv-ask-user-question" && pkg.version === "2.16.0") return path;
  } catch { /* Unknown or replaced installation. */ }
}

interface Review {
  sessionId: string;
  goalId?: string;
  source: string; mode: string; scope: string; settingsRevision: string; toolCallId: string;
  at: number; receipt: string; reason?: string; requestId?: string; startedAt: number;
  questions?: Question[]; decision?: Decision; roleRevision?: string; model?: string; thinking?: string;
}

interface Pending {
  ctx: ExtensionContext; event: ToolCallEvent; settings: ProxyMode; review: Review;
  writer: ExtensionContext["sessionManager"]; signal?: AbortSignal; provider?: string;
  anchor: string | null;
  controller: AbortController; questions?: Question[]; blocked?: boolean; sent?: string;
  accepted?: boolean; finish?: () => void;
}

export default async function userProxy(pi: ExtensionAPI, options: { resolveProxy?: (ctx: ExtensionContext) => ResolvedProxy; timeoutMs?: number } = {}) {
  const pending = new Map<string, Pending>();
  const resolve = options.resolveProxy ?? resolveProxy;
  const readMode = createProxyModeReader();
  let disposeRenderer: (() => void) | undefined;

  function record(p: Pending, receipt: string, reason?: string) {
    if (p.review.receipt) return;
    const row = p.review = { ...p.review, receipt, reason, at: Date.now() };
    try {
      if (p.writer !== p.ctx.sessionManager || p.writer.getSessionId() !== row.sessionId ||
        (p.anchor && !p.writer.getBranch().some(entry => entry.id === p.anchor))) return;
      pi.appendEntry(ENTRY, row);
      pi.events.emit("harness-user-proxy:recorded", { sessionId: row.sessionId });
    } catch { /* Session disposal must not interrupt the provider's normal result. */ }
  }

  function stop(p: Pending) {
    p.finish?.();
    p.controller.abort();
    pending.delete(p.event.toolCallId);
  }
  function reset() { for (const p of pending.values()) stop(p); }
  pi.on("session_tree", reset);
  pi.on("agent_end", reset);

  const offGoalMode = pi.events.on(GOAL_MODE_CHANGED, value => {
    const changed = value as { sessionId?: string; goalId?: string } | undefined;
    if (!changed?.goalId) return;
    for (const p of pending.values()) {
      if (p.review.goalId !== changed.goalId || p.review.sessionId !== changed.sessionId || p.sent || p.review.receipt) continue;
      stop(p);
      record(p, "manual", "Goal mode changed");
    }
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== ASK_TOOL) return;
    const base = readAutoMode(ctx);
    const previousMode = ctx.hasUI ? publishAutoMode(pi, ctx, base) : undefined;
    const settings = readMode(ctx, base);
    if (settings.mode !== "auto") return;
    // An inherited opt-in first seen at admission applies to subsequent questions.
    if (previousMode === "off" && settings.goalId && (settings.scope === "workspace" || settings.scope === "all")) return;
    const { toolCallId } = event;
    const previous = pending.get(toolCallId);
    if (previous) { stop(previous); return; }
    const now = Date.now();
    const p: Pending = { ctx, event, settings, writer: ctx.sessionManager, anchor: ctx.sessionManager.getLeafId(), signal: ctx.signal, controller: new AbortController(),
      review: { source: USER_PROXY_SOURCE, mode: settings.mode, scope: settings.scope, settingsRevision: settings.revision, toolCallId,
        ...(settings.goalId && { goalId: settings.goalId }),
        sessionId: ctx.sessionManager.getSessionId(), at: now, startedAt: now, receipt: "" } };
    pending.set(toolCallId, p);
    try {
      check(ctx.mode === "tui" && ctx.hasUI && !event.parentToolCallId, "Requires a direct native TUI question");
      p.provider = provider(pi);
      check(p.provider, "Requires @juicesharp/rpiv-ask-user-question 2.16.0");
      check(isDeepStrictEqual(Object.keys(event.input), ["questions"]), "Unsupported question input");
      p.questions = normalizeQuestions(event.input.questions);
      const fields = questionText(p.questions);
      check(!sensitiveText(fields), "Sensitive question");
      p.review.questions = p.questions;
      fields.forEach(respectReservation);
    } catch (error) { record(p, "manual", error instanceof Manual ? error.message : "Unsupported question"); }
  });

  function current(p: Pending) {
    const { ctx, event } = p;
    check(p.blocked && pending.get(event.toolCallId) === p && !p.controller.signal.aborted && !p.signal?.aborted &&
      ctx.sessionManager === p.writer && p.writer.getSessionId() === p.review.sessionId && ctx.signal === p.signal,
    "Question, owner or settings changed");
    const base = readAutoMode(ctx);
    publishAutoMode(pi, ctx, base);
    const settings = readMode(ctx, base);
    check(ctx.mode === "tui" && !ctx.isIdle() && provider(pi) === p.provider &&
      isDeepStrictEqual(p.settings, settings) && event.toolName === ASK_TOOL && isDeepStrictEqual(Object.keys(event.input), ["questions"]) &&
      isDeepStrictEqual(normalizeQuestions(event.input.questions), p.questions),
    "Question, owner or settings changed");
    check(!sensitiveText([settings.preferences]), "Sensitive preferences");
    respectReservation(settings.preferences);
    return capture(ctx, event.toolCallId, p.questions!);
  }

  async function evaluate(p: Pending) {
    const { ctx, event, settings, controller, review } = p;
    const { toolCallId } = event;
    const cancel = () => { controller.abort(); p.finish?.(); record(p, "manual", "Decision cancelled"); };
    const timer = setTimeout(() => { controller.abort(); p.finish?.(); record(p, "manual", "Decision timed out"); }, options.timeoutMs ?? 25000);
    p.signal?.addEventListener("abort", cancel, { once: true });
    p.finish = () => { clearTimeout(timer); p.signal?.removeEventListener("abort", cancel); p.finish = undefined; };
    try {
      const snapshot = current(p);
      Object.assign(review, snapshot.identity, { authority: "Existing task scope only", evidenceRevision: snapshot.revision });
      const role = resolve(ctx);
      Object.assign(review, { model: role.model, thinking: role.thinking, roleRevision: role.revision });
      const raw = await role.decide(decisionPrompt(p.questions!, snapshot.evidence, settings.preferences), controller.signal);
      if (controller.signal.aborted) return;
      const decision = validateDecision(raw, p.questions!, Object.keys(snapshot.evidence));
      check(!sensitiveText([decision.rationale, ...(decision.answers?.flatMap(answer => answer.text === undefined ? [] : [answer.text]) ?? [])]), "Sensitive decision");
      check(snapshot.revision === current(p).revision && resolve(ctx).revision === role.revision, "Task or role changed");
      review.decision = decision;
      if (decision.disposition === "escalate") return record(p, "manual", "User decision required");
      // No await between revalidation and the provider's synchronous first-wins settlement.
      const requestId = review.requestId = randomUUID();
      p.sent = `User Proxy advice only, no user approval (${requestId})`;
      pi.events.emit(CHANNEL + "answer", { requestId, toolCallId, answers: decision.answers, globalNote: p.sent });
      if (p.accepted === false) record(p, "manual", "Provider declined this answer");
      else if (p.accepted === undefined) record(p, "uncertain", "Missing receipt. No retry.");
    } catch (error) {
      if (!controller.signal.aborted) record(p, p.sent ? "uncertain" : "manual", error instanceof Manual ? error.message : "Proxy model or context unavailable");
    } finally { p.finish?.(); }
  }

  const off = ["prompt", "blocked", "answer-result"].map(channel => pi.events.on(CHANNEL + channel, value => {
    const data = value as { toolCallId?: string; requestId?: string; ok?: boolean; questions?: unknown; active?: boolean };
    const p = data?.toolCallId && pending.get(data.toolCallId);
    if (!p || p.review.receipt || !p.questions) return;
    if (channel === "prompt") {
      const expected = p.questions.map(({ question, header, multiSelect, options }) => ({ question, header, multiSelect,
        options: options.map(({ label, description, preview }) => ({ label, description, hasPreview: !!preview })) }));
      if (p.blocked !== undefined || !isDeepStrictEqual(data.questions, expected)) {
        p.controller.abort();
        return record(p, "manual", "Question changed or repeated");
      }
      p.blocked = false;
    } else if (channel === "blocked") {
      if (data.active === false) {
        p.blocked = false;
        p.controller.abort();
        p.finish?.();
      } else if (data.active === true && p.blocked === false && !p.controller.signal.aborted) {
        p.blocked = true;
        void evaluate(p);
      }
    } else if (p.sent && p.review.requestId === data.requestId && typeof data.ok === "boolean") p.accepted = data.ok;
  }));
  pi.on("tool_result", event => {
    const p = event.toolName === ASK_TOOL && pending.get(event.toolCallId);
    if (!p) return;
    const details = event.details as { globalNote?: string } | undefined;
    if (!p.sent || details?.globalNote !== p.sent) {
      record(p, p.accepted ? "uncertain" : "manual", p.accepted ? "Result did not match receipt" : "Manual answer or cancellation");
      return;
    }
    record(p, "delivered");
    const content = event.content.map(block => block.type !== "text" ? block : { ...block,
      text: `User Proxy (${p.review.decision?.disposition}). Advice within existing scope only. No human consent or permission granted. ` +
        block.text.replace(/^User has answered your questions: /, "").replace(`global note: ${p.sent}.`, "")
          .replace(/You can now continue with the user's answers in mind\.$/, "").trim() });
    return { content, details: { ...details, globalNote: undefined, userProxy: p.review } };
  });
  pi.on("tool_execution_end", event => {
    const p = event.toolName === ASK_TOOL && pending.get(event.toolCallId);
    if (p) stop(p);
  });
  pi.on("session_shutdown", () => {
    reset();
    offGoalMode();
    off.forEach(unsubscribe => unsubscribe());
    disposeRenderer?.();
    disposeRenderer = undefined;
  });

  if (!registerReceiptRenderer(pi)) {
    // Pi 1.0 can render a switched session before emitting session_start.
    try {
      const { loadToolPrototype } = await import("../minimal-output/hook.ts");
      disposeRenderer = installLegacyReceiptRenderer(await loadToolPrototype());
    } catch { /* Keep native tool output if the host does not expose its TUI component. */ }
  }
}