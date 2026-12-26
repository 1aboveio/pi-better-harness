import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, decodeKittyPrintable, isKeyRelease, isKeyRepeat, matchesKey, parseKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type KeybindingsManager } from "@earendil-works/pi-tui";
import type { Interaction } from "./interaction.ts";
import { plain, type Row } from "./view.ts";

type Theme = ExtensionContext["ui"]["theme"];
type Area = "search" | "rows" | "sort" | "details" | "fields" | "submit";
const areas: Area[] = ["search", "rows", "sort", "details", "fields", "submit"];
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const wrapIndex = (index: number, length: number) => ((index % length) + length) % length;
const REPEAT_QUIET_MS = 500;

export function guardRepeatedConfirmation(ui: Pick<ExtensionContext["ui"], "onTerminalInput">,
  keys: KeybindingsManager, confirmation: string) {
  const key = parseKey(confirmation);
  if (!key || !keys.matches(confirmation, "tui.input.submit")) return;

  let quietUntil = performance.now() + REPEAT_QUIET_MS;
  const unsubscribe = ui.onTerminalInput(data => {
    const inputKey = parseKey(data);
    if (inputKey && isKeyRelease(data)) {
      if (inputKey === key) unsubscribe();
      return;
    }
    if (inputKey && isKeyRepeat(data)) {
      // A held confirmation still belongs to the dialog after the quiet interval.
      return inputKey === key ? { consume: true } : undefined;
    }
    if (inputKey === key) {
      const now = performance.now();
      if (now < quietUntil) {
        quietUntil = now + REPEAT_QUIET_MS;
        return { consume: true };
      }
      unsubscribe();
      return;
    }
    // Pi also delivers terminal reports to input listeners. Only a key or text
    // insertion demonstrates a new intent, and neither transfers a held key.
    if (inputKey || data.startsWith("\x1b[200~") || decodeKittyPrintable(data) || /^[^\x00-\x1f\x7f-\x9f]+$/.test(data)) {
      quietUntil = 0;
    }
  });
  return unsubscribe;
}

export function terminalView(interaction: Interaction, theme: Theme, keys: KeybindingsManager,
  redraw: () => void, height: () => number, onConfirm?: (data: string) => void) {
  const { view, state } = interaction;
  const input = new Input();
  const searchIndex = view.rows.map(row => ({ row, search: row.cells.join("\n").normalize("NFKC").toLowerCase() }));
  let orderedIndex = searchIndex;
  let visible = view.rows;
  let focused: Row | undefined = visible[0];
  let selected: Row | undefined;
  let expanded: Row | undefined;
  let area: Area = "search";
  let column = 0;
  let field = 0;
  let detailOffset = 0;
  let error = "";
  const selectedFields = new Set<string>();
  const fieldOptions = () => selected?.fields ?? [];
  const mark = (name: Area) => area === name ? "> " : "  ";
  let visiblePositions = new Map(visible.map((row, index) => [row, index]));

  function updateVisible() {
    const query = state.query.trim().normalize("NFKC").toLowerCase();
    visible = orderedIndex.filter(item => item.search.includes(query)).map(item => item.row);
    visiblePositions = new Map(visible.map((row, index) => [row, index]));
  }

  const currentRow = (): Row | undefined => focused && visiblePositions.has(focused) ? focused : visible[0];

  function focusRow(row: Row | undefined) {
    focused = row;
    state.focused = row?.key;
    detailOffset = 0;
  }

  function focusArea(next: Area) {
    area = next;
    input.focused = focusedByHost && area === "search";
  }

  function selectRow(row: Row | undefined) {
    if (row?.key === undefined || row === selected) return;
    focusRow(row);
    selected = row;
    state.selected = row.key;
    selectedFields.clear();
    state.fields = [];
    field = 0;
  }

  function blocked(): string | undefined {
    if (!view.selectable) return "Read-only: no stable row key.";
    if (!selected) return "Select a row first.";
    if (!visiblePositions.has(selected)) return "Selection hidden. Clear or change search to submit.";
  }

  function activate(row: Row | undefined, confirmation?: string) {
    switch (area) {
      case "search": if (confirmation !== undefined) focusArea("rows"); break;
      case "rows": selectRow(row); break;
      case "sort": {
        const descending = state.sort?.column === column && !state.sort.descending;
        state.sort = { column, descending };
        orderedIndex = [...searchIndex].sort((a, b) => collator.compare(a.row.cells[column], b.row.cells[column]) * (descending ? -1 : 1));
        updateVisible();
        break;
      }
      case "details":
        expanded = expanded === row ? undefined : row;
        state.expanded = expanded?.key;
        detailOffset = 0;
        break;
      case "fields": {
        const option = fieldOptions()[field];
        if (option === undefined) break;
        if (!selectedFields.delete(option)) selectedFields.add(option);
        state.fields = [...selectedFields];
        break;
      }
      case "submit": {
        if (confirmation === undefined) break;
        error = blocked() ?? "";
        if (!error) {
          const result = interaction.submit(state.selected, state.fields);
          if (result.ok) onConfirm?.(confirmation);
          else error = result.reason;
        }
        break;
      }
    }
  }

  function move(direction: number) {
    switch (area) {
      case "rows": {
        const row = currentRow();
        const index = row ? visiblePositions.get(row) : undefined;
        focusRow(visible[Math.max(0, Math.min(visible.length - 1, (index ?? 0) + direction))]);
        break;
      }
      case "sort": column = wrapIndex(column + direction, view.columns.length); break;
      case "fields": if (fieldOptions().length) field = wrapIndex(field + direction, fieldOptions().length); break;
      case "details": detailOffset = Math.max(0, detailOffset + direction); break;
    }
  }

  let focusedByHost = false;
  let window: { start: number; count: number } | undefined;
  return {
    get focused() { return focusedByHost; },
    set focused(value: boolean) { focusedByHost = value; input.focused = value && area === "search"; },
    invalidate() { input.invalidate(); },
    dispose() { interaction.cancel(); },
    handleInput(data: string) {
      if (interaction.closed) return;
      const is = (binding: Parameters<KeybindingsManager["matches"]>[1]) => keys.matches(data, binding);
      if (matchesKey(data, "escape") || is("tui.select.cancel")) { interaction.cancel(); return; }
      if (interaction.claimed) {
        if (matchesKey(data, "r")) interaction.reclaim();
        return;
      }
      if (!view.rows.length) return;
      error = "";
      const row = currentRow();
      if (is("tui.input.tab") || matchesKey(data, "shift+tab")) {
        focusArea(areas[wrapIndex(areas.indexOf(area) + (matchesKey(data, "shift+tab") ? -1 : 1), areas.length)]);
      } else if (area === "search" && (matchesKey(data, "down") || matchesKey(data, "up"))) {
        focusArea("rows");
      } else if (is("tui.select.confirm")) {
        activate(row, data);
      } else if (area === "search") {
        if (matchesKey(data, "ctrl+u")) input.setValue("");
        else input.handleInput(data);
        const value = plain(input.getValue()).slice(0, 128);
        if (value !== input.getValue()) input.setValue(value);
        if (value !== state.query) { state.query = value; updateVisible(); }
      } else if (is("tui.select.up") || matchesKey(data, "left")) {
        move(-1);
      } else if (is("tui.select.down") || matchesKey(data, "right")) {
        move(1);
      } else if (is("tui.select.pageUp") || is("tui.select.pageDown")) {
        move((is("tui.select.pageUp") ? -1 : 1) * Math.max(1, window?.count ?? 1));
      } else if (matchesKey(data, "space")) {
        activate(row);
      }
      if (!interaction.closed) redraw();
    },
    render(width: number) {
      const fit = (line: string) => truncateToWidth(line, Math.max(1, width));
      if (interaction.closed) return [];
      if (interaction.claimed) return [view.title, "Open in Conversation. R to reclaim, Esc to cancel."].map(fit);
      if (!view.rows.length) return [theme.fg("accent", view.title), theme.fg("dim", `${view.source} | ${view.readAt}`),
        "No rows in this view. Esc to close."].map(fit);

      const wide = width >= Math.max(64, 5 + view.columns.length * 14);
      const cellWidth = Math.max(1, Math.floor((width - 5 - (view.columns.length - 1) * 3) / view.columns.length));
      const table = (cells: string[]) => cells.map(value => {
        const text = truncateToWidth(value, cellWidth);
        return text + " ".repeat(Math.max(0, cellWidth - visibleWidth(text)));
      }).join(" | ");
      const current = currentRow();
      const index = (current && visiblePositions.get(current)) ?? 0;
      const count = Math.max(1, Math.min(wide ? 8 : 3, Math.floor((height() - 11) / (wide ? 1 : view.columns.length + 1))));
      const start = Math.max(0, Math.min(index - Math.floor(count / 2), visible.length - count));
      window = { start, count };
      const direction = state.sort ? state.sort.descending ? "↓" : "↑" : "";
      const lines = [theme.fg("accent", view.title), theme.fg("dim", `${view.source} | ${view.readAt}`),
        `${mark("search")}Search (${visible.length}/${view.rows.length})`, ...input.render(Math.max(1, width)),
        `${mark("sort")}Sort: ${view.columns[column].label}${state.sort?.column === column ? ` ${direction}` : ""}`];

      if (wide) lines.push(`    ${table(view.columns.map(c => c.label))}`);
      if (!visible.length) lines.push("No matching rows. Clear search with Ctrl+U.");
      for (const row of visible.slice(start, start + count)) {
        const cursor = row === current ? (area === "rows" ? ">" : "·") : " ";
        const radio = view.selectable ? row === selected ? "(*)" : "( )" : "   ";
        if (wide) lines.push(`${cursor}${radio} ${table(row.cells)}`);
        else {
          lines.push(`${cursor}${radio} ${row.key === undefined ? "Row" : String(row.key)}`);
          lines.push(...row.cells.map((cell, i) => `    ${view.columns[i].label}: ${cell}`));
        }
      }

      lines.push(`${mark("details")}Details${expanded && expanded === current ? " (expanded)" : ""}`);
      if (expanded && current === expanded) {
        const properties = expanded.cells.map((cell, i) => `${view.columns[i].label}: ${cell}`);
        properties.push(...expanded.details.map((detail, i) => `${view.details[i]}: ${detail}`));
        if (expanded.key !== undefined) properties.push(`ID: ${expanded.key}`);
        const wrapped = properties.flatMap(line => wrapTextWithAnsi(line, Math.max(1, width - 4)));
        const offset = Math.min(detailOffset, Math.max(0, wrapped.length - 4));
        lines.push(...wrapped.slice(offset, offset + 4).map(line => `    ${line}`));
      }
      const options = fieldOptions();
      const active = options[field];
      lines.push(...wrapTextWithAnsi(`${mark("fields")}Fields: ${active === undefined ? "none" : `[${selectedFields.has(active) ? "x" : " "}] ${active} (${field + 1}/${options.length})`}`, Math.max(1, width)));
      if (selected) {
        const pending = `Selected: ${selected.key}${state.fields.length ? ` | ${state.fields.join(", ")}` : ""}`;
        const wrapped = wrapTextWithAnsi(pending, Math.max(1, width));
        lines.push(...wrapped.slice(0, 2));
        if (wrapped.length > 2) lines.push(`… ${state.fields.length} fields selected`);
      }
      lines.push(`${mark("submit")}Use selection${blocked() ? ` | ${blocked()}` : ""}`);
      if (error) lines.push(error);
      lines.push(theme.fg("dim", "Tab sections | Arrows move | Space select | Enter apply | Esc cancel"));
      return lines.map(fit);
    },
  };
}
