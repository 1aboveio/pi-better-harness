import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { PlanRenderTheme } from "./plan-presentation.js";

export type GoalAction = "start" | "pause" | "resume" | "mode" | "more" | "history" | "budget";
export interface GoalBar {
  status: "ready" | "active" | "paused" | "complete" | "budgetLimited" | "held";
  clock?: string;
  auto: boolean;
  manual: boolean;
  canContinue: boolean;
  waiting: boolean;
  decisions: number;
  feedback?: string;
  button(action: GoalAction, y: number, left: number, right: number): void;
}

const labels = {
  ready: "○ Ready", active: "● Active", paused: "Ⅱ Paused", complete: "✓ Complete",
  budgetLimited: "Budget reached", held: "On hold",
};

export function renderGoalBar(bar: GoalBar, width: number, theme: PlanRenderTheme, executionState?: string): string[] {
  const { status, clock, decisions } = bar;
  const complete = status === "complete";
  const active = status === "active";
  const lines: string[] = [];
  const state = executionState ?? (active && bar.waiting ? "Waiting for you" : labels[status]);
  const title = theme.fg("accent", "goal") + "  " + theme.fg(complete ? "success" : active && !bar.waiting ? "accent" : "warning", state);
  const actions: [GoalAction, string][] = [];
  if (!complete) actions.push(["mode", bar.auto ? "✈ Autopilot ▾" : "Ask me ▾"]);
  if (decisions) actions.push(["history", `${decisions} decision${decisions === 1 ? "" : "s"}`]);
  if (status === "ready") actions.push(["start", "▶ Start Goal"]);
  else if (active) {
    if (bar.canContinue) actions.push(["resume", "▶ Continue"]);
    actions.push(["pause", "Ⅱ Pause"]);
  }
  else if (status === "budgetLimited") actions.push(["budget", "Set budget"]);
  else if (!complete) actions.push(["resume", "▶ Resume"]);
  actions.push(["more", "···"]);

  const gap = "  ";
  const clockText = clock ? theme.fg("dim", clock) : "";
  const needed = () => visibleWidth([title, ...actions.map(([, text]) => text), clockText].filter(Boolean).join(gap));
  if (!complete && decisions && needed() > width) actions.splice(1, 1);
  const remaining = width - needed();
  let row = title;
  if (remaining < 0) {
    const padding = Math.max(1, width - visibleWidth(title) - visibleWidth(clockText));
    lines.push(truncateToWidth(title + (clock ? " ".repeat(padding) + clockText : ""), width));
    row = "";
  } else row += " ".repeat(remaining);
  for (const [action, text] of actions) {
    if (row && visibleWidth(row + gap + text) > width) { lines.push(row); row = ""; }
    if (row) row += gap;
    const left = visibleWidth(row);
    const label = action === "start" && width < visibleWidth(text) ? "Start" : text;
    if (visibleWidth(label) > width) continue;
    row += theme.fg(action === "history" ? "muted" : "accent", label);
    bar.button(action, lines.length, left, visibleWidth(row));
  }
  if (remaining >= 0 && clock) row += gap + clockText;
  if (row) lines.push(row);
  if (bar.manual && !complete) lines.push(truncateToWidth(theme.fg("warning", "  Manual · Auto-continue off"), width));
  if (bar.feedback) lines.push(truncateToWidth(theme.fg("muted", "  " + bar.feedback), width));
  return lines;
}