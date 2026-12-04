import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, Focusable } from "@earendil-works/pi-tui";
import { createSettingsMenu, type MenuItem } from "./shared-harness-menu.ts";
import type { GoalPreferences } from "./preferences.js";

const rows: { key: keyof GoalPreferences; label: string }[] = [
  { key: "autoContinue", label: "Automatic continuation" },
  { key: "conversationalResume", label: "Conversational resume" },
  { key: "pauseOnEscape", label: "Pause on Esc" },
  { key: "autoStartFromOutcome", label: "Auto-start Goals" },
];

export function createGoalSettingsPage(
  theme: Theme,
  handlers: { get(): GoalPreferences; change(key: keyof GoalPreferences, enabled: boolean): Promise<void> },
  requestRender: () => void,
  close: () => void,
  height = () => process.stdout.rows ?? 32,
): Component & Focusable {
  let busy = false;
  const settings = handlers.get();
  const items = rows.map(({ key, label }) => ({
    id: key, label, kind: "toggle", value: settings[key] ? "On" : "Off",
  } satisfies MenuItem));
  const menu = createSettingsMenu({
    title: "Goal execution settings", theme, height, back: close,
    sections: [{ title: "Execution", items }],
    activate(item) {
      if (busy) return;
      const selected = items.find(row => row === item)!;
      busy = true;
      menu.report("Saving...");
      void Promise.resolve().then(() => handlers.change(selected.id, !handlers.get()[selected.id])).then(() => {
        const updated = handlers.get();
        for (const row of items) row.value = updated[row.id] ? "On" : "Off";
        menu.report("Saved.");
      }, cause => menu.report(cause instanceof Error ? cause.message : String(cause), true))
        .finally(() => { busy = false; requestRender(); });
    },
  });
  return menu;
}
