import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { Decision, Question } from "./decision.ts";

export const ASK_TOOL = "ask_user_question";
export const USER_PROXY_SOURCE = "User Proxy";
export const AUTOPILOT_LABEL = "Autopilot";

interface Receipt {
  source: typeof USER_PROXY_SOURCE;
  mode: "auto";
  receipt: "delivered" | "uncertain";
  requestId: string;
  questions: Question[];
  decision: Decision;
}

export function readAutopilotReceipt(details: unknown): Receipt | undefined {
  const result = details as { cancelled?: boolean; userProxy?: Partial<Receipt> } | undefined;
  const row = result?.userProxy;
  if (!result?.cancelled && row?.source === USER_PROXY_SOURCE && row.mode === "auto" &&
      (row.receipt === "delivered" || row.receipt === "uncertain") && typeof row.requestId === "string" &&
      Array.isArray(row.questions) && Array.isArray(row.decision?.answers)) return row as Receipt;
}

function choiceAt(receipt: Receipt, index: number): string {
  const answer = receipt.decision.answers?.[index];
  return answer?.text ?? answer?.optionIndexes?.map(i => receipt.questions[index].options[i]?.label).filter(Boolean).join(", ") ?? "";
}

export function receiptSummary(receipt: Receipt): string {
  if (receipt.receipt === "uncertain") return "Receipt uncertain";
  if (receipt.questions.length > 1) return `${receipt.questions.length} answers`;
  if (!receipt.questions.length) return "";
  return truncateToWidth(stripVTControlCharacters(choiceAt(receipt, 0)).replace(/\s+/g, " ").trim(), 64);
}

type RenderResult = NonNullable<ToolDefinition["renderResult"]>;

function withReceipt(native: RenderResult): RenderResult {
  return (result, options, theme, context) => {
    const receipt = !options.isPartial && !context.isError && readAutopilotReceipt(result.details);
    if (!receipt) return native(result, options, theme, context);
    const lines = [theme.fg("accent", AUTOPILOT_LABEL)];
    if (!options.expanded) lines[0] += theme.fg("toolOutput", " · " + receiptSummary(receipt));
    if (options.expanded) {
      const field = (label: string, value: string) => `${theme.fg("muted", label)} ${theme.fg("toolOutput", stripVTControlCharacters(value))}`;
      for (const [index, q] of receipt.questions.entries()) {
        const choice = choiceAt(receipt, index);
        if (index > 0) lines.push("");
        lines.push(field("Question:", q.question),
          field("Recommended:", q.recommendedIndex === undefined ? "None" : q.options[q.recommendedIndex].label),
          field("Choice:", choice));
      }
      lines.push(field("Rationale:", receipt.decision.rationale), field("Source:", receipt.source));
      if (receipt.receipt === "uncertain") lines.push(field("Receipt:", "Uncertain"));
    }
    return new Text(lines.join("\n"), 0, 0);
  };
}

type Renderers = Pick<ToolDefinition, "renderShell" | "renderCall" | "renderResult">;

export function registerReceiptRenderer(pi: ExtensionAPI): boolean {
  const api = pi as ExtensionAPI & {
    registerToolRenderer?(resolver: (toolName: string, next: () => Renderers | undefined) => Renderers | undefined): void;
  };
  if (!api.registerToolRenderer) return false;
  api.registerToolRenderer((toolName, next) => {
    const native = next();
    if (toolName !== ASK_TOOL || !native?.renderResult) return native;
    return { ...native, renderResult: withReceipt(native.renderResult) };
  });
  return true;
}

interface LegacyToolRow {
  toolName: string;
  toolDefinition?: Renderers;
  updateResult(result: AgentToolResult<unknown> & { isError?: boolean }, isPartial?: boolean): void;
}

const installations = new WeakMap<LegacyToolRow, { owners: number; restore(): void }>();

// Pi 1.0 cannot decorate a provider's renderer through the extension API. Decorate the
// affected row's definition when its result arrives, before Pi refreshes its components.
export function installLegacyReceiptRenderer(prototype: object): (() => void) | undefined {
  const row = prototype as LegacyToolRow;
  const original = row.updateResult;
  if (typeof original !== "function") return;
  let installation = installations.get(row);
  if (!installation) {
    const definitions = new WeakMap<Renderers, Renderers>();
    const updateResult: LegacyToolRow["updateResult"] = function (this: LegacyToolRow, result, isPartial) {
      const native = this.toolDefinition;
      if (this.toolName === ASK_TOOL && native?.renderResult && !isPartial && !result.isError && readAutopilotReceipt(result.details)) {
        let decorated = definitions.get(native);
        if (!decorated) {
          decorated = { ...native, renderResult: withReceipt(native.renderResult) };
          definitions.set(native, decorated);
          definitions.set(decorated, decorated);
        }
        this.toolDefinition = decorated;
      }
      return original.call(this, result, isPartial);
    };
    row.updateResult = updateResult;
    installation = { owners: 0, restore() {
      if (row.updateResult === updateResult) row.updateResult = original;
      installations.delete(row);
    } };
    installations.set(row, installation);
  }
  const state = installation;
  state.owners++;
  return () => { if (--state.owners === 0) state.restore(); };
}
