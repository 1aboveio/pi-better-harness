import type { CustomEditor, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, getKeybindings, matchesKey, truncateToWidth, type Keybinding, type TUI } from "@earendil-works/pi-tui";

const KEY = "pi-better-recap-preview";

function acceptsTab(editor: CustomEditor, data: string): boolean {
  if (!matchesKey(data, "tab")) return false;
  const bindings = getKeybindings();
  if (!bindings.matches(data, "tui.input.tab")) return false;
  // A separate TUI module may not have the host's action definitions.
  // Leave input with Pi if we can't tell which of its actions owns Tab.
  for (const action of editor.actionHandlers.keys()) {
    if (!bindings.getDefinition(action) || bindings.matches(data, action)) return false;
  }
  // CustomEditor dispatches these even without a registered action handler.
  if (bindings.matches(data, "app.interrupt") || bindings.matches(data, "app.exit") ||
      bindings.matches(data, "app.clipboard.pasteImage")) return false;
  // A terminal can send the same byte for Tab and Ctrl+I.
  return !Object.keys(bindings.getUserBindings()).some(action =>
    action !== "tui.input.tab" && (action.startsWith("tui.editor.") || action.startsWith("tui.input.")) &&
    bindings.matches(data, action as Keybinding));
}

export function previewSuggestion(ctx: ExtensionContext, suggestion: string,
  review?: (signal: AbortSignal) => Promise<boolean | undefined>): (() => void) | undefined {
  const { ui } = ctx;
  if (ui.getEditorText?.() !== "") return;
  let active = true;
  const dismiss = () => {
    if (active) ui.setWidget(KEY, undefined);
    active = false;
  };

  // A zero-row widget gives us the live TUI and a disposal hook without remounting
  // the editor, which would lose its history and Navigator's focus target.
  ui.setWidget(KEY, (tui) => ({ render: () => [], invalidate() {}, dispose: attach(tui) }));
  return dismiss;

  function attach(tui: TUI & { getFocusedComponent?(): unknown }) {
    const editor = tui.getFocusedComponent?.() as CustomEditor | null | undefined;
    if (!editor || !editor.onEscape || !editor.actionHandlers || !editor.insertTextAtCursor || !editor.isShowingAutocomplete ||
        tui.hasOverlay() || editor.getText() !== "" || editor.isShowingAutocomplete()) return;

    const { render, handleInput, onChange } = editor;
    // The editor is empty at attachment. Avoid joining every draft line on each redraw.
    let empty = true;
    let visible = false;
    let hint = "";
    const request = review && new AbortController();
    if (review && request) {
      void review(request.signal).then(adopt => {
        if (adopt === undefined || request.signal.aborted || !active) return;
        hint = adopt ? "Recommended · " : "Review first · ";
        tui.requestRender();
      }).catch(() => { /* An unavailable reviewer leaves the original preview intact. */ });
    }
    const change = (text: string) => {
      empty = text === "";
      if (!empty) { visible = false; request?.abort(); }
      onChange?.call(editor, text);
    };
    const ready = () => active && tui.getFocusedComponent?.() === editor && !tui.hasOverlay() &&
      !editor.isShowingAutocomplete() && (editor.onChange === change ? empty : editor.getText() === "");
    const preview = (width: number) => {
      const lines = render.call(editor, width);
      visible = false;
      if (!ready()) return lines;
      const row = lines.findIndex(line => line.includes(CURSOR_MARKER));
      if (row < 0) return lines;
      // Replace only trailing blank cells. Keep the host's cursor and IME marker intact.
      const line = lines[row]!;
      const prefix = line.trimEnd();
      const room = Math.min(width, line.length - prefix.length);
      if (room < 3) return lines;
      const result = lines.slice();
      const display = room >= 24 ? hint + suggestion : suggestion;
      result[row] = prefix + ui.theme.fg("dim", truncateToWidth(display, room, "…"));
      visible = true;
      return result;
    };
    const input = (data: string) => {
      if (visible && ready() && acceptsTab(editor, data) && ctx.isIdle() && !ctx.hasPendingMessages()) {
        dismiss();
        if (!editor.onExtensionShortcut?.(data)) editor.insertTextAtCursor(suggestion);
        return;
      }
      handleInput.call(editor, data);
    };
    editor.render = preview;
    editor.handleInput = input;
    editor.onChange = change;
    return () => {
      request?.abort();
      active = false;
      if (editor.render === preview) editor.render = render;
      if (editor.handleInput === input) editor.handleInput = handleInput;
      if (editor.onChange === change) editor.onChange = onChange;
    };
  }
}