import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { matchesKey, Text } from "@earendil-works/pi-tui";
import { check, credentialQuestion, decisionPrompt, Manual, normalizeQuestions, reservedQuestion, validateDecision, type Decision, type Question } from "./decision.ts";
import { capture, ENTRY, respectReservation, sensitive } from "./evidence.ts";
import { resolveProxy, type ResolvedProxy } from "./model.ts";
import { readAutoMode, setAutoMode, type EffectiveAutoMode } from "./settings.ts";

const TOOL = "ask_user_question";
const CHANNEL = "rpiv:ask-user:";
const SOURCE = "User Proxy";

function provider(pi: ExtensionAPI) {
  const info = pi.getAllTools().find(t => t.name === TOOL)?.sourceInfo;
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
  source: string; mode: string; scope: string; settingsRevision: string; toolCallId: string;
  at: number; receipt: string; reason?: string; requestId?: string; startedAt: number;
  questions?: Question[]; decision?: Decision; roleRevision?: string; model?: string; thinking?: string;
}

function describe(row: Review) {
  const decision = row.decision;
  const lines = [`User Proxy (${row.mode}, ${row.scope}) ${row.model ?? ""} ${row.thinking ?? ""} · ${row.receipt}`];
  row.questions?.forEach((q, i) => {
    const answer = decision?.answers?.[i];
    const value = answer?.text ?? answer?.optionIndexes?.map(n => q.options[n].label).join(", ");
    lines.push(q.question, `Recommended: ${q.recommendedIndex === undefined ? "none" : q.options[q.recommendedIndex].label}${value ? ` · Choice: ${value}` : ""}`);
  });
  if (decision) lines.push(`${decision.disposition}: ${decision.rationale} (${decision.evidence.join(", ")})`);
  if (row.reason) lines.push(row.reason);
  return lines.join("\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

interface Pending {
  ctx: ExtensionContext; event: ToolCallEvent; settings: EffectiveAutoMode; review: Review;
  writer: ExtensionContext["sessionManager"]; signal?: AbortSignal; provider?: string;
  anchor: string | null;
  controller: AbortController; questions?: Question[]; blocked?: boolean; sent?: string;
  accepted?: boolean; finish?: () => void;
}

export default function userProxy(pi: ExtensionAPI, options: { resolveProxy?: (ctx: ExtensionContext) => ResolvedProxy; timeoutMs?: number } = {}) {
  const pending = new Map<string, Pending>();
  const resolve = options.resolveProxy ?? resolveProxy;
  pi.registerEntryRenderer?.<Review>(ENTRY, entry => entry.data && new Text(describe(entry.data), 1, 0));

  function record(p: Pending, receipt: string, reason?: string) {
    if (p.review.receipt) return;
    const row = p.review = { ...p.review, receipt, reason, at: Date.now() };
    try {
      if (p.writer !== p.ctx.sessionManager || p.writer.getSessionId() !== row.sessionId ||
        (p.anchor && !p.writer.getBranch().some(entry => entry.id === p.anchor))) return;
      pi.appendEntry(ENTRY, row);
      pi.events.emit("harness-user-proxy:recorded", { sessionId: row.sessionId });
      p.ctx.ui.notify(describe(row), "info");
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

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== TOOL) return;
    const settings = readAutoMode(ctx);
    if (settings.mode === "off") return;
    const { toolCallId } = event;
    const previous = pending.get(toolCallId);
    if (previous) { stop(previous); return; }
    const now = Date.now();
    const p: Pending = { ctx, event, settings, writer: ctx.sessionManager, anchor: ctx.sessionManager.getLeafId(), signal: ctx.signal, controller: new AbortController(),
      review: { source: SOURCE, mode: settings.mode, scope: settings.scope, settingsRevision: settings.revision, toolCallId,
        sessionId: ctx.sessionManager.getSessionId(), at: now, startedAt: now, receipt: "" } };
    pending.set(toolCallId, p);
    try {
      check(ctx.mode === "tui" && ctx.hasUI && !event.parentToolCallId, "Requires a direct native TUI question");
      p.provider = provider(pi);
      check(p.provider, "Requires @juicesharp/rpiv-ask-user-question 2.16.0");
      p.questions = normalizeQuestions(event.input.questions);
      const serialized = JSON.stringify(p.questions);
      check(!sensitive(serialized) && !credentialQuestion(p.questions), "Sensitive question");
      p.review.questions = p.questions;
      for (const { header, question, options } of p.questions) {
        respectReservation(header);
        respectReservation(question);
        for (const { label, description, preview } of options) {
          respectReservation(label);
          respectReservation(description);
          if (preview !== undefined) respectReservation(preview);
        }
      }
      check(!reservedQuestion(p.questions, serialized), "Decision requires the user");
    } catch (error) { record(p, "manual", error instanceof Manual ? error.message : "Unsupported question"); }
  });

  function current(p: Pending) {
    const { ctx, event } = p;
    const settings = readAutoMode(ctx);
    check(p.blocked && pending.get(event.toolCallId) === p && !p.controller.signal.aborted && !p.signal?.aborted &&
      ctx.sessionManager === p.writer && p.writer.getSessionId() === p.review.sessionId && ctx.signal === p.signal &&
      ctx.mode === "tui" && !ctx.isIdle() && provider(pi) === p.provider &&
      isDeepStrictEqual(p.settings, settings) && event.toolName === TOOL && isDeepStrictEqual(normalizeQuestions(event.input.questions), p.questions),
    "Question, owner or settings changed");
    check(!sensitive(settings.preferences), "Sensitive preferences");
    respectReservation(settings.preferences);
    return capture(ctx, event.toolCallId, p.questions!);
  }

  async function evaluate(p: Pending) {
    const { ctx, event, settings, controller, review } = p;
    const { toolCallId } = event;
    const cancel = () => { controller.abort(); p.finish?.(); record(p, "manual", "Decision cancelled"); };
    const timer = setTimeout(() => { controller.abort(); p.finish?.(); record(p, "manual", "Decision timed out"); }, options.timeoutMs ?? 25000);
    p.signal?.addEventListener("abort", cancel, { once: true });
    let removeKey: (() => void) | undefined;
    p.finish = () => { clearTimeout(timer); removeKey?.(); p.signal?.removeEventListener("abort", cancel); p.finish = undefined; };
    try {
      const snapshot = current(p);
      Object.assign(review, snapshot.identity, { authority: "Existing task scope only", evidenceRevision: snapshot.revision });
      const role = resolve(ctx);
      Object.assign(review, { model: role.model, thinking: role.thinking, roleRevision: role.revision });
      removeKey = ctx.ui.onTerminalInput?.(key => {
        if (matchesKey(key, "ctrl+alt+u")) {
          cancel();
          setAutoMode(ctx, "off");
          return { consume: true };
        }
      });
      const raw = await role.decide(decisionPrompt(p.questions!, snapshot.evidence, settings.preferences), controller.signal);
      if (controller.signal.aborted) return;
      const decision = validateDecision(raw, p.questions!, Object.keys(snapshot.evidence));
      check(!sensitive(JSON.stringify(decision)), "Sensitive decision");
      check(snapshot.revision === current(p).revision && resolve(ctx).revision === role.revision, "Task or role changed");
      review.decision = decision;
      if (settings.mode === "shadow") return record(p, "shadow");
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
    const p = event.toolName === TOOL && pending.get(event.toolCallId);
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
    const p = event.toolName === TOOL && pending.get(event.toolCallId);
    if (p) stop(p);
  });
  pi.on("session_shutdown", () => { reset(); off.forEach(unsubscribe => unsubscribe()); });
}