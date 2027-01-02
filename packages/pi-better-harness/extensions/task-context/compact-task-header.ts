import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { renderGoalDecision, type GoalDecision } from "pi-better-goal/src/decision.ts";
import type { PlanRenderTheme } from "./plan-presentation.js";
import { renderGoalBar, type GoalBar } from "./goal-bar.js";

export interface CompactTaskHeader {
  goalBar?: GoalBar;
  subtitle?: string;
  disclosure?: string;
  onStartButton?: (row: number, left: number, right: number) => void;
  runtime?: { status: string; clock?: string; subject?: "workflow" };
  /** Preformatted high-level ledger counts shown in the existing Todo surface. */
  ledger?: string;
  decision?: GoalDecision;
}

function runtimeLabel(runtime: NonNullable<CompactTaskHeader["runtime"]>): string {
  return `${runtime.subject ?? "goal"} ${runtime.status}`;
}

export function canRenderTaskRuntime(width: number, runtime: CompactTaskHeader["runtime"]): boolean {
  if (!runtime || !Number.isFinite(width)) return false;
  return visibleWidth(runtimeLabel(runtime) + (runtime.clock ? `  ${runtime.clock}` : "")) + 6 <= Math.floor(width);
}

export function renderCompactTaskHeader(summary: string | undefined, width: number, theme: PlanRenderTheme, header: CompactTaskHeader, inProgress = false): string[] {
  const size = Math.max(1, Math.floor(width));
  let left = theme.fg("warning", "todo") + (header.disclosure ? theme.fg("accent", ` ${header.disclosure}`) : "") +
    (summary ? theme.fg("dim", `  ${summary}`) : "");
  const runtime = header.runtime;
  const decisionLines = header.decision ? renderGoalDecision(header.decision, size, wrapTextWithAnsi).map(text => theme.fg("muted", text)) : [];
  if (header.goalBar) {
    const lines = renderGoalBar(header.goalBar, size, theme, header.decision?.state);
    lines.push(...decisionLines.slice(1));
    for (const detail of [header.subtitle, header.ledger]) {
      if (detail) lines.push(" ".repeat(Math.min(2, size)) + theme.fg("muted", truncateToWidth(detail.replace(/\s+/g, " ").trim(), Math.max(0, size - 2))));
    }
    if (summary) lines.push("", truncateToWidth(left + (inProgress ? theme.fg("accent", " · ●") : ""), size));
    return lines;
  }
  const tone = runtime?.status === "complete" ? "success" : runtime?.status === "active" ? "accent" : "warning";
  const indent = Math.min(2, size - 1);
  const label = size >= indent + "[Start Goal]".length ? "[Start Goal]" : "[Start]";
  const inline = !runtime && header.onStartButton && size >= visibleWidth(left) + 2 + label.length;
  const right = runtime ? theme.fg(tone, runtimeLabel(runtime)) + (runtime.clock ? theme.fg("dim", `  ${runtime.clock}`) : "")
    : inline ? theme.fg("accent", label) : "";
  const rightWidth = visibleWidth(right);
  const showRight = inline || canRenderTaskRuntime(size, runtime);
  const leftWidth = showRight ? Math.max(4, size - rightWidth - 2) : size;
  const progressMark = " · ●";
  if (inProgress && visibleWidth(left) + visibleWidth(progressMark) <= leftWidth) {
    left += theme.fg("accent", progressMark);
  }
  const title = truncateToWidth(left, leftWidth);
  const heading = showRight
    ? title + " ".repeat(Math.max(2, size - visibleWidth(title) - rightWidth)) + right
    : title;
  const lines = [truncateToWidth(heading, size)];
  if (inline) header.onStartButton?.(0, size - rightWidth, size);
  lines.push(...decisionLines);
  const details: string[] = [];
  if (header.subtitle) {
    const text = header.subtitle.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
    details.push(" ".repeat(indent) + theme.fg("muted", truncateToWidth(text, size - indent)));
  }
  if (header.ledger) {
    const text = header.ledger.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
    details.push(" ".repeat(indent) + theme.fg("dim", truncateToWidth(text, size - indent)));
  }
  lines.push(...details);
  if (!inline && header.onStartButton && size >= indent + label.length) {
    header.onStartButton(lines.length, indent, indent + label.length);
    lines.push(" ".repeat(indent) + theme.fg("accent", label));
  } else if (details.length) {
    lines.push("");
  }
  return lines;
}
