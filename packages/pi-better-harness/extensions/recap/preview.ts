import type { CustomEditor, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, getKeybindings, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Keybinding, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";

const KEY = "pi-better-recap-preview";
const SEND = "[ Send ]";
// There is no widget to observe clicks while Pi runs the turn. Start the
// quiet interval when the next offer first renders, even after a slow reply.
const guardNextOffer = new WeakSet<TUI>();
const QUIET_MS = 501; // Pi groups clicks up to and including 500 ms apart.

// Pi selects a physical line on triple-click. Narrow that selection on release
// so the cursor, review hint and inline button don't get copied with the text.
// These fields are optional renderer internals. Leave other hosts to Pi.
function selectQuestion(tui: TUI, start: number, end: number) {
  type Point = { row: number; col: number; boundary?: boolean; scrollView?: unknown };
  const screen = tui as unknown as {
    selectionGranularity?: string; selectionDragged?: boolean; selectionPressActive?: boolean;
    selectionAnchor?: Point; selectionFocus?: Point;
    getCopyOnSelect?(): boolean; copyActiveSelectionToClipboard?(): Promise<boolean>;
  };
  let original: { selectionAnchor: Point; selectionFocus: Point; selectionPressActive: true } | undefined;
  let copy: (() => Promise<boolean>) | undefined;
  try {
    if (screen.selectionPressActive !== true || screen.selectionDragged !== false || screen.selectionGranularity !== "line") return;
    const { selectionAnchor: anchor, selectionFocus: focus, copyActiveSelectionToClipboard } = screen;
    if (!anchor || !focus) return;
    const { row, scrollView } = anchor;
    if (!Number.isSafeInteger(row) || row < 0 || row !== focus.row || scrollView !== focus.scrollView ||
        anchor.col !== 0 || !Number.isSafeInteger(focus.col) || focus.boundary !== true ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > focus.col ||
        typeof screen.getCopyOnSelect !== "function" || typeof copyActiveSelectionToClipboard !== "function") return;
    const autoCopy = screen.getCopyOnSelect();
    if (typeof autoCopy !== "boolean") return;
    if (autoCopy) copy = copyActiveSelectionToClipboard.bind(screen);

    // Object spread omits inherited and non-enumerable coordinates. Read back
    // both points before taking over the release from Pi's native handler.
    original = { selectionAnchor: anchor, selectionFocus: focus, selectionPressActive: true };
    screen.selectionAnchor = { ...anchor, row, scrollView, col: start };
    screen.selectionFocus = { ...focus, row, scrollView, col: end, boundary: true };
    const { selectionAnchor: from, selectionFocus: to } = screen;
    if (from.row !== row || to.row !== row || from.scrollView !== scrollView || to.scrollView !== scrollView ||
        from.col !== start || to.col !== end || to.boundary !== true) throw new Error("Selection changed during write");
    screen.selectionPressActive = false;
    if (screen.selectionPressActive !== false) throw new Error("Selection is still active");
  } catch {
    // An unhandled release lets Pi finish the gesture. Restore each field
    // independently in case the runtime only allows some of them to be set.
    for (const [key, value] of Object.entries(original ?? {})) {
      try { Reflect.set(screen, key, value); } catch { /* Read-only host field. */ }
    }
    return;
  }
  // Even a synchronous throw can follow a successful clipboard write. Keep
  // the selected text for manual retry and never dispatch a second copy.
  if (copy) {
    try { void Promise.resolve(copy()).catch(() => {}); } catch { /* Keep the selection. */ }
  }
  return { handled: true, render: true };
}

function selectionBusy(tui: TUI, textPressed: boolean): boolean {
  const screen = tui as TUI & { selectionPressActive?: boolean; hasActiveSelection?(): boolean };
  try {
    // Focus loss or a release outside the editor can end a press without an
    // editor mouse event. A completed selection can outlive that press.
    if (screen.hasActiveSelection?.()) return true;
    return screen.selectionPressActive ?? textPressed;
  } catch {
    return textPressed;
  }
}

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
  review?: (signal: AbortSignal) => Promise<boolean | undefined>, send?: () => void): (() => void) | undefined {
  const { ui } = ctx;
  let active = true;
  const dismiss = () => {
    if (!active) return;
    active = false;
    ui.setWidget(KEY, undefined);
  };

  // Keep the live editor, its history and Navigator's focus target intact.
  ui.setWidget(KEY, (tui) => attach(tui) ?? { render: () => [], invalidate() {} }, { placement: "belowEditor" });
  return dismiss;

  function attach(tui: TUI & { getFocusedComponent?(): unknown }) {
    const editor = tui.getFocusedComponent?.() as CustomEditor | null | undefined;
    const fullscreen = () => tui.mode === "fullscreen" && !!send;
    // Autocomplete temporarily owns Tab. Keep the offer mounted and let ready()
    // defer both the preview and review until the editor is available again.
    if (!editor || !editor.onEscape || !editor.actionHandlers || !editor.insertTextAtCursor || !editor.isShowingAutocomplete ||
        tui.hasOverlay()) return;

    const { render, handleInput, handleMouse, onChange, onSubmit } = editor;
    // Avoid joining every draft line on each redraw.
    let empty = editor.getText() === "";
    if (!send && !empty) return;
    let visibleIn: "regular" | "fullscreen" | undefined;
    let hint = "";
    let pendingHint = "";
    let hit: { x: number; y: number } | undefined;
    let textPress: { x: number; y: number } | undefined;
    let pressed = false;
    let cached: { width: number; row: number; prefix: string; room: number; lines: string[];
      text: { start: number; end: number }[] } | undefined;
    const invalidate = () => { hit = textPress = undefined; pressed = false; visibleIn = undefined; cached = undefined; };
    let cooldown: ReturnType<typeof setTimeout> | undefined;
    function waitForQuiet() {
      clearTimeout(cooldown);
      cooldown = setTimeout(() => {
        cooldown = undefined;
        invalidate();
        if (active) tui.requestRender();
      }, QUIET_MS);
    }
    let request: AbortController | undefined;
    let reviewQueued = false;
    // A recap can arrive behind a draft. Wait for a visible preview and keep
    // the reviewer off the synchronous render path, even across repeated paints.
    function scheduleReview() {
      const evaluate = review;
      if (!evaluate || request || reviewQueued) return;
      reviewQueued = true;
      queueMicrotask(() => {
        reviewQueued = false;
        if (!isVisible() || !canSubmit()) return;
        request = new AbortController();
        const { signal } = request;
        void evaluate(signal).then(adopt => {
          if (adopt === undefined || signal.aborted || !active) return;
          pendingHint = adopt ? "Recommended" : "Review first";
          tui.requestRender();
        }).catch(() => { /* An unavailable reviewer leaves the original preview intact. */ });
      });
    }
    const change = (text: string) => {
      empty = text === "";
      if (!empty) { invalidate(); request?.abort(); }
      onChange?.call(editor, text);
    };
    const submit = (text: string) => {
      // Pi clears the editor before onSubmit and may start the next turn asynchronously.
      if (text.trim()) dismiss();
      return onSubmit?.call(editor, text);
    };
    const ready = () => active && tui.getFocusedComponent?.() === editor && !tui.hasOverlay() && !editor.isShowingAutocomplete();
    const isEmpty = () => editor.onChange === change ? empty : editor.getText() === "";
    const isVisible = () => visibleIn === (fullscreen() ? "fullscreen" : "regular");
    const canSubmit = () => ready() && isEmpty() && ctx.isIdle() && !ctx.hasPendingMessages();
    const preview = (width: number) => {
      const lines = render.call(editor, width);
      if (!ready() || !isEmpty()) { invalidate(); return lines; }
      const row = lines.findIndex(line => line.includes(CURSOR_MARKER));
      if (row < 0) { invalidate(); return lines; }
      // Replace only trailing blank cells. Keep the host's cursor and IME marker intact.
      const line = lines[row]!;
      const prefix = line.trimEnd();
      const room = Math.min(width, line.length - prefix.length);
      if (room < 3) { invalidate(); return lines; }
      // Pi stores selection positions, not a snapshot of the selected text.
      // Keep the existing layout from mouse down through manual copy.
      if (pendingHint && (!fullscreen() || !selectionBusy(tui, !!textPress))) {
        hint = pendingHint;
        pendingHint = "";
        invalidate();
      }
      // Reuse only the preview rows. Pi owns the surrounding borders and may
      // repaint them between mouse down and click without moving the button.
      if (!cached || !isVisible() || cached.width !== width || cached.row !== row || cached.prefix !== prefix || cached.room !== room) {
        invalidate();
        const label = room >= 24 && hint ? `${hint} · ` : "";
        const display = label + suggestion;
        const left = visibleWidth(prefix);
        const wrapped = fullscreen() && width >= SEND.length ? wrapTextWithAnsi(display, room) : [];
        const showButton = wrapped.length > 0 && wrapped.length <= 3;
        const visible = showButton ? wrapped : [truncateToWidth(display, room, "…")];
        const rows = visible.map((line, i) => (i ? " ".repeat(left) : prefix) + ui.theme.fg("dim", line));
        const text = fullscreen() ? visible.map((line, i) => ({
          start: left + (i ? 0 : visibleWidth(label)), end: left + visibleWidth(line),
        })) : [];
        if (showButton) {
          if (guardNextOffer.delete(tui)) waitForQuiet();
          const button = cooldown ? ui.theme.fg("dim", "[ Wait ]") : ui.theme.inverse(ui.theme.fg("accent", SEND));
          const last = rows.length - 1;
          const x = text[last]!.end + 2;
          if (x + SEND.length <= left + room) {
            hit = { x, y: row + last };
            rows[last] += "  " + button;
          } else {
            hit = { x: 0, y: row + rows.length };
            rows.push(button);
          }
        }
        visibleIn = fullscreen() ? "fullscreen" : "regular";
        cached = { width, row, prefix, room, lines: rows, text };
      }
      if (room >= 24) scheduleReview();
      const result = lines.slice();
      result.splice(row, 1, ...cached.lines);
      return result;
    };
    const input = (data: string) => {
      if (isVisible() && acceptsTab(editor, data) && canSubmit()) {
        // Tab creates a draft. Keep the suggestion available if the draft is cleared.
        if (!editor.onExtensionShortcut?.(data)) editor.insertTextAtCursor(suggestion);
        return;
      }
      handleInput.call(editor, data);
    };
    const mouse = (event: TuiMouseEvent) => {
      const armed = pressed;
      if (event.type === "press" || event.type === "click" || event.type === "drag") pressed = false;
      const text = cached?.width === event.width && fullscreen() ? cached.text[event.y - cached.row] : undefined;
      const onText = text && event.x >= text.start && event.x < text.end && event.button === "left";
      if (event.type === "press") textPress = onText ? event : undefined;
      if (event.type === "release" && textPress) {
        const origin = textPress;
        textPress = undefined;
        if (onText && origin.x === event.x && origin.y === event.y) {
          return selectQuestion(tui, event.screenX - event.x + text.start, event.screenX - event.x + text.end);
        }
      }
      if (onText && event.type === "click") return;
      if (!hit || !send || !fullscreen() || event.button !== "left" || event.shift || event.alt || event.ctrl ||
          event.width !== cached?.width || event.y !== hit.y || event.x < hit.x || event.x >= hit.x + SEND.length ||
          (event.type !== "press" && event.type !== "click") || !canSubmit()) {
        return handleMouse?.call(editor, event);
      }
      if (event.type === "press") {
        if (cooldown) waitForQuiet();
        else pressed = true;
        return { handled: true, render: false };
      }
      if (!armed) return;
      // Retire the offer before dispatch can re-enter Pi.
      guardNextOffer.add(tui);
      dismiss();
      send();
      return { handled: true, render: true };
    };
    editor.render = preview;
    editor.handleInput = input;
    editor.handleMouse = mouse;
    editor.onChange = change;
    if (onSubmit) editor.onSubmit = submit;
    const dispose = () => {
      clearTimeout(cooldown);
      request?.abort();
      active = false;
      if (editor.render === preview) editor.render = render;
      if (editor.handleInput === input) editor.handleInput = handleInput;
      if (editor.handleMouse === mouse) editor.handleMouse = handleMouse;
      if (editor.onChange === change) editor.onChange = onChange;
      if (editor.onSubmit === submit) editor.onSubmit = onSubmit;
    };
    return { invalidate, dispose, render: () => [] };
  }
}