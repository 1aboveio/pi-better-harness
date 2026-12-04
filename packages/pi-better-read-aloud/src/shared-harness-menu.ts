// Generated from packages/pi-better-harness/extensions/settings/menu.ts. Do not edit directly.
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import * as Tui from "@earendil-works/pi-tui";

export interface MenuItem {
  id: string;
  label: string;
  kind: "toggle" | "choice" | "page" | "editor";
  value?: string;
  description?: string;
  tab?: string;
  group?: string;
}

export interface MenuSection {
  title: string;
  items: MenuItem[];
  createPane?(options: Omit<PaneOptions, "requestRender">): MenuPane;
}

export interface MenuPane {
  focused: boolean;
  readonly editing: boolean;
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
}

export interface PaneOptions {
  theme: Theme;
  height(): number;
  items: MenuItem[];
  selected?: string | undefined;
  activate(item: MenuItem): void;
  back(): void;
  requestRender(): void;
}

export function settingsHeight(terminalRows: number): number {
  return Math.max(1, Math.floor(terminalRows * 2 / 3));
}

// Keep the footer in place while selection moves through the scrollable rows.
export function settingsViewport(height: number, header: string[], body: string[], selectedStart: number, selectedEnd: number, footer: string[]) {
  const selectedHeight = Math.min(height, Math.max(1, selectedEnd - selectedStart));
  const head = header.slice(0, Math.max(0, height - selectedHeight));
  const foot = footer.slice(0, Math.max(0, height - head.length - selectedHeight));
  const room = height - head.length - foot.length;
  const start = Math.max(0, Math.min(body.length - room, selectedEnd - room));
  const visible = body.slice(start, start + room);
  return [...head, ...visible, ...Array<string>(room - visible.length).fill(""), ...foot];
}

const verbs = { toggle: "toggle", choice: "change", page: "open", editor: "edit" };

export function createSettingsMenu(options: {
  title: string;
  sections: MenuSection[];
  selected?: string | undefined;
  theme: Theme;
  height: () => number;
  activate: (item: MenuItem) => void;
  back: () => void;
}) {
  const { theme } = options;
  const tabs = options.sections.filter(section => section.items.length);
  let tab = Math.max(0, tabs.findIndex(section => section.items.some(item => item.id === options.selected)));
  const positions = tabs.map(section => Math.max(0, section.items.findIndex(item => item.id === options.selected)));
  const activeItem = () => tabs[tab]?.items[positions[tab] ?? 0];
  let feedback = "";
  let focused = false;
  const panes = new Map<MenuSection, MenuPane>();
  function pane() {
    const section = tabs[tab];
    if (!section?.createPane) return undefined;
    let content = panes.get(section);
    if (!content) {
      content = section.createPane({ theme, height: () => Math.max(1, settingsHeight(options.height()) - 3),
        items: section.items, selected: options.selected, activate: options.activate, back: options.back });
      content.focused = focused;
      panes.set(section, content);
    }
    return content;
  }

  function tabBar(width: number): string {
    const labels = tabs.map((section, i) => i === tab ? theme.inverse(` ${section.title} `) : theme.fg("muted", section.title));
    let start = tab, end = tab + 1;
    const line = () => [start > 0 ? "‹" : "", ...labels.slice(start, end), end < tabs.length ? "›" : ""].filter(Boolean).join("  ");
    while (start > 0) {
      start--;
      if (Tui.visibleWidth(line()) > width) { start++; break; }
    }
    while (end < tabs.length) {
      end++;
      if (Tui.visibleWidth(line()) > width) { end--; break; }
    }
    return Tui.truncateToWidth(line(), width, "…");
  }

  function renderItem(item: MenuItem, active: boolean, width: number, labelWidth: number): string[] {
    const value = item.kind === "page" ? [item.value, "›"].filter(Boolean).join(" ")
      : item.kind === "editor" ? "Edit…" : item.value ?? "";
    const link = item.kind === "page" || item.kind === "editor";
    const trailing = active && !link ? theme.inverse(value) : theme.fg(active ? "accent" : "muted", value);
    const label = (active ? "> " : "  ") + theme.fg(active ? "accent" : "text", item.label);
    if (labelWidth + Tui.visibleWidth(value) + 4 <= width) {
      return [label + " ".repeat(labelWidth - Tui.visibleWidth(item.label) + 2) + trailing];
    }
    return [Tui.truncateToWidth(label, width, "…"), Tui.truncateToWidth("    " + trailing, width, "…")];
  }

  return {
    report(text: string, error = false) { feedback = theme.fg(error ? "error" : "text", text); },
    get hasPane() { return !!tabs[tab]?.createPane; },
    get focused() { return focused; },
    set focused(value: boolean) { focused = value; const current = panes.get(tabs[tab]!); if (current) current.focused = value; },
    invalidate() { panes.get(tabs[tab]!)?.invalidate(); },
    handleInput(data: string) {
      const kb = Tui.getKeybindings();
      const section = tabs[tab];
      const current = pane();
      const left = Tui.matchesKey(data, "left") || Tui.matchesKey(data, "shift+tab");
      const right = Tui.matchesKey(data, "right") || Tui.matchesKey(data, "tab");
      if ((left || right) && tabs.length > 1 && !current?.editing) {
        if (current) current.focused = false;
        tab = (tab + (left ? -1 : 1) + tabs.length) % tabs.length;
        const next = pane();
        if (next) next.focused = focused;
        feedback = "";
        return;
      }
      if (current) { current.handleInput(data); return; }
      if (kb.matches(data, "tui.select.cancel")) { options.back(); return; }
      if (!section) return;
      const cursor = positions[tab]!;
      if (kb.matches(data, "tui.select.up")) positions[tab] = (cursor + section.items.length - 1) % section.items.length;
      else if (kb.matches(data, "tui.select.down")) positions[tab] = (cursor + 1) % section.items.length;
      else if (kb.matches(data, "tui.select.confirm") || Tui.matchesKey(data, "space")) {
        options.activate(section.items[cursor]!);
        return;
      } else return;
      feedback = "";
    },
    render(width: number) {
      const w = Math.max(1, width);
      const title = Tui.truncateToWidth(theme.bold(theme.fg("text", options.title)), w, "…");
      const item = activeItem();
      const section = tabs[tab];
      const cursor = positions[tab] ?? 0;
      const height = settingsHeight(options.height());
      const header = [title, tabBar(w), ""];
      const current = pane();
      if (current) {
        const lines = current.render(w);
        return settingsViewport(height, header, lines, 0, Math.min(lines.length, Math.max(1, height - header.length)), []);
      }
      if (!item || !section) return settingsViewport(height, header, [Tui.truncateToWidth("  No settings available", w, "…")], 0, 1, []);
      const labelWidth = Math.max(...section.items.map(row => Tui.visibleWidth(row.label)));
      const body: string[] = [];
      let selectedStart = 0, selectedEnd = 0;
      for (const [i, row] of section.items.entries()) {
        const heading = row.group && section.items[i - 1]?.group !== row.group;
        if (heading) {
          if (i > 0) body.push("");
          body.push(theme.fg("muted", theme.bold(row.group!)));
        }
        if (i === cursor) selectedStart = body.length;
        body.push(...renderItem(row, i === cursor, w, labelWidth));
        if (i === cursor) selectedEnd = body.length;
      }
      const indent = "  ";
      const wrap = (s: string) => Tui.wrapTextWithAnsi(s, Math.max(1, w - indent.length)).map(line => indent + line);
      const help = item.description ? wrap(item.description) : [];
      const kb = Tui.getKeybindings();
      const key = (binding: "tui.select.confirm" | "tui.select.cancel") => {
        const name = kb.getKeys(binding)[0] ?? "";
        return name === "escape" ? "Esc" : name.length > 1 ? name.charAt(0).toUpperCase() + name.slice(1) : name;
      };
      const confirm = key("tui.select.confirm");
      const cancel = key("tui.select.cancel");
      const action = [confirm, confirm === "Space" ? "" : "Space"].filter(Boolean).join("/");
      const hint = wrap([tabs.length > 1 ? "←/→ tab" : "", "↑/↓ scroll", action + " to " + verbs[item.kind], cancel && cancel + " back"].filter(Boolean).join(" · "));
      const status = feedback ? wrap(feedback) : [];
      const footRoom = Math.max(0, height - header.length - (selectedEnd - selectedStart) - 1);
      const keys = [...status, ...hint.map(line => theme.fg("dim", line))].slice(0, footRoom);
      const details = help.slice(0, Math.max(0, Math.min(Math.floor(height / 3), footRoom - keys.length - 1)));
      const footer = [...details, ...(details.length ? [""] : []), ...keys];
      if (footer.length) footer.unshift("");
      return settingsViewport(height, header, body, selectedStart, selectedEnd, footer)
        .map(line => Tui.truncateToWidth(line, w, "…"));
    },
  };
}

export function chooseSettingsOption(ctx: ExtensionCommandContext, title: string, choices: { label: string; group: string }[]) {
  if (ctx.mode !== "tui" || !ctx.ui.custom) return ctx.ui.select(title, choices.map(choice => choice.label));
  return ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => createSettingsMenu({
    title, theme, height: () => tui.terminal?.rows ?? 32,
    sections: [{ title: "Actions", items: choices.map(({ label, group }) => ({
      id: label, label, kind: "page", group,
    })) }],
    activate: item => done(item.id), back: () => done(undefined),
  }));
}
