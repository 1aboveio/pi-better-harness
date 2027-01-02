import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SelectList, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { GOAL_PANEL_START_EVENT, type GoalPanelStartRequest } from "pi-better-goal/src/task-context.ts";
import type { GoalSnapshot } from "pi-better-goal/src/types.ts";
import { validateObjective } from "pi-better-goal/src/goal-state.ts";
import type { AutoMode } from "../user-proxy/settings.ts";
import type { GoalAction } from "./goal-bar.js";
import type { Outcome } from "./outcome-state.js";
import { formatOutcome } from "./outcome-state.js";

type Choice = { value: string; label: string };

// Keep the editor and any unfinished draft mounted while the user chooses.
async function choose(ctx: ExtensionContext, title: string, choices: Choice[], selected = 0, note = "") {
  if (!ctx.ui.custom) {
    const label = await ctx.ui.select(title, choices.map(item => item.label));
    return choices.find(item => item.label === label)?.value;
  }
  return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
    const accent = (text: string) => theme.fg("accent", text);
    const dim = (text: string) => theme.fg("muted", text);
    const list = new SelectList(choices, Math.max(2, (tui.terminal.rows ?? 20) - 8), {
      selectedPrefix: accent, selectedText: accent, description: dim, scrollInfo: dim, noMatch: dim,
    });
    list.setSelectedIndex(selected);
    list.onSelect = item => done(item.value);
    list.onCancel = () => done(undefined);
    return {
      invalidate: () => list.invalidate(),
      handleInput(data) { list.handleInput(data); tui.requestRender(); },
      handleMouse(event) { return list.handleMouse({ ...event, y: event.y - 2 }); },
      render(width) {
        const inner = Math.max(1, width - 4);
        const lines = [accent(title), "", ...list.render(inner)];
        if (note) lines.push("", ...wrapTextWithAnsi(dim(note), inner));
        return lines.map(line => truncateToWidth("  " + line, width));
      },
    };
  }, { overlay: true, overlayOptions: { width: 58, margin: 1 } });
}

export interface GoalTarget {
  task: Outcome;
  goal: GoalSnapshot | null;
  mode: AutoMode;
  decisions: string[];
  manual: boolean;
  current(): boolean;
  changeMode(mode: AutoMode): void;
  save(task: Outcome): void;
}

export async function goalAction(pi: ExtensionAPI, ctx: ExtensionContext, target: GoalTarget, action: GoalAction) {
  const { task, goal, mode, decisions, current } = target;
  const sessionId = ctx.sessionManager.getSessionId();
  const live = () => current() && ctx.sessionManager.getSessionId() === sessionId;
  if (!live()) return;
  let choice: string | undefined = action;
  if (action === "more") {
    const options: Choice[] = [{ value: "details", label: "View goal details" }];
    if (goal?.status !== "complete") {
      options.push({ value: "mode", label: "Decision mode" });
      if (goal) options.push({ value: "recheck", label: "Recheck original operation" });
      if (!goal?.command && !goal?.workflowBinding && !task.objective.startsWith("/")) options.push({ value: "edit", label: "Edit goal" });
      if (goal) options.push({ value: "budget", label: "Set token budget" });
    }
    if (goal) options.push({ value: "history", label: "Decision history" });
    if (goal?.status !== "complete") {
      if (goal) options.push({ value: "complete", label: "Mark as complete" });
      options.push({ value: "cancel", label: "Cancel goal" });
    }
    choice = await choose(ctx, "Goal actions", options);
    if (!choice || !live()) return;
  }
  if (choice === "mode") {
    const selection = await choose(ctx, "Decisions for this goal", [
      { value: "off", label: "Ask me · I answer questions" },
      { value: "auto", label: "Autopilot · AI answers routine questions" },
    ], mode === "auto" ? 1 : 0, (target.manual ? "Automatic continuation is off." : "Work continues automatically.") + " Approvals stay with you.");
    if (live() && (selection === "off" || selection === "auto")) target.changeMode(selection);
    return;
  }
  if (choice === "history") {
    if (!decisions.length) return ctx.ui.notify("Autopilot hasn’t answered any questions for this goal.", "info");
    const item = await choose(ctx, "Decision history", decisions.map((text, i) => ({ value: String(i), label: `${i + 1}. ${text}` })));
    if (item !== undefined && live()) ctx.ui.notify(decisions[Number(item)]!, "info");
    return;
  }
  if (choice === "start") {
    pi.events.emit(GOAL_PANEL_START_EVENT, { action: "start", sessionId, objective: task.objective } satisfies GoalPanelStartRequest);
    return;
  }
  let value: string | undefined;
  if (choice === "edit") {
    value = (await ctx.ui.editor("Edit goal", task.objective))?.trim();
    if (value === undefined || !live() || value === task.objective) return;
    const invalid = validateObjective(value);
    if (invalid) return ctx.ui.notify(invalid, "warning");
    if (value.startsWith("/")) return ctx.ui.notify("Run the command directly to create a command-bound Goal.", "warning");
    if (!goal) return target.save({ ...task, objective: value });
  } else if (choice === "budget") {
    value = await ctx.ui.input("Token budget · Leave blank to remove the limit", String(goal?.tokenBudget ?? ""));
    if (value === undefined || !live()) return;
  } else if (choice === "complete" || choice === "cancel") {
    const complete = choice === "complete";
    const warning = complete ? "This overrides the completion checks." : "Already delegated work may keep running.";
    if (!await ctx.ui.confirm(complete ? "Mark this goal as complete?" : "Cancel this goal?", `${task.objective}\n${warning}`) || !live()) return;
    if (!goal) return target.save({ ...task, status: "cancelled" });
  } else if (choice === "details" && !goal) {
    return ctx.ui.notify(formatOutcome(task), "info");
  }
  if (!goal || (choice !== "edit" && choice !== "budget" && choice !== "cancel" && choice !== "complete" &&
      choice !== "pause" && choice !== "resume" && choice !== "recheck" && choice !== "details")) return;
  const request: GoalPanelStartRequest = { action: choice, sessionId, goalId: goal.goalId, value };
  pi.events.emit(GOAL_PANEL_START_EVENT, request);
  if (request.handled && choice === "cancel") target.save({ ...task, status: "cancelled" });
}