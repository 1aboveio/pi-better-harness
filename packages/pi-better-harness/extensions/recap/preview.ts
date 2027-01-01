import type { CustomEditor, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, getKeybindings, matchesKey, truncateToWidth, wrapTextWithAnsi, type Keybinding, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";

const KEY = "pi-better-recap-preview";
const SEND = "[ Send ]";
// There is no widget to observe clicks while Pi runs the turn. Start the
// quiet interval when the next offer first renders, even after a slow reply.
const guardNextOffer = new WeakSet<TUI>();
const QUIET_MS = 501; // Pi groups clicks up to and including 500 ms apart.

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

    const { render, handleInput, onChange } = editor;
    // Avoid joining every draft line on each redraw.
    let empty = editor.getText() === "";
    if (!send && !empty) return;
    let visibleIn: "regular" | "fullscreen" | undefined;
    let hint = "";
    let hit: { x: number; y: number; width: number } | undefined;
    let pressed = false;
    let cached: { width: number; lines: string[] } | undefined;
    const invalidate = () => { hit = undefined; pressed = false; visibleIn = undefined; cached = undefined; };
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
        if (!isVisible() || !canSubmit() || (!fullscreen() && !isEmpty())) return;
        request = new AbortController();
        const { signal } = request;
        void evaluate(signal).then(adopt => {
          if (adopt === undefined || signal.aborted || !active) return;
          hint = adopt ? "Recommended" : "Review first";
          invalidate();
          tui.requestRender();
        }).catch(() => { /* An unavailable reviewer leaves the original preview intact. */ });
      });
    }
    const change = (text: string) => {
      empty = text === "";
      if (!fullscreen() && !empty) { visibleIn = undefined; request?.abort(); }
      onChange?.call(editor, text);
    };
    const ready = () => active && tui.getFocusedComponent?.() === editor && !tui.hasOverlay() && !editor.isShowingAutocomplete();
    const isEmpty = () => editor.onChange === change ? empty : editor.getText() === "";
    const isVisible = () => visibleIn === (fullscreen() ? "fullscreen" : "regular");
    const canSubmit = () => ready() && ctx.isIdle() && !ctx.hasPendingMessages();
    const preview = (width: number) => {
      const lines = render.call(editor, width);
      if (fullscreen()) return lines;
      invalidate();
      if (!ready() || !isEmpty()) return lines;
      const row = lines.findIndex(line => line.includes(CURSOR_MARKER));
      if (row < 0) return lines;
      // Replace only trailing blank cells. Keep the host's cursor and IME marker intact.
      const line = lines[row]!;
      const prefix = line.trimEnd();
      const room = Math.min(width, line.length - prefix.length);
      if (room < 3) return lines;
      const result = lines.slice();
      const display = room >= 24 && hint ? `${hint} · ${suggestion}` : suggestion;
      result[row] = prefix + ui.theme.fg("dim", truncateToWidth(display, room, "…"));
      visibleIn = "regular";
      if (room >= 24) scheduleReview();
      return result;
    };
    const input = (data: string) => {
      if (isVisible() && isEmpty() && acceptsTab(editor, data) && canSubmit()) {
        dismiss();
        if (!editor.onExtensionShortcut?.(data)) editor.insertTextAtCursor(suggestion);
        return;
      }
      handleInput.call(editor, data);
    };
    editor.render = preview;
    editor.handleInput = input;
    editor.onChange = change;
    const dispose = () => {
      clearTimeout(cooldown);
      request?.abort();
      active = false;
      if (editor.render === preview) editor.render = render;
      if (editor.handleInput === input) editor.handleInput = handleInput;
      if (editor.onChange === change) editor.onChange = onChange;
    };
    return {
      invalidate, dispose,
      render(width: number) {
        if (!fullscreen()) return [];
        if (!ready() || width < 4) { invalidate(); return []; }
        if (cached?.width === width) return cached.lines;
        invalidate();
        visibleIn = "fullscreen";
        const lines = width >= SEND.length ? wrapTextWithAnsi(suggestion, width) : [];
        if (!lines.length || lines.length > 3) {
          cached = { width, lines: [ui.theme.fg("accent", truncateToWidth(suggestion, width, "…"))] };
          return cached.lines;
        }
        if (guardNextOffer.delete(tui)) waitForQuiet();
        // Pi triple-click selects a physical row. Keep controls, reviewer
        // annotations and alignment padding off the suggestion lines.
        hit = { x: width - SEND.length, y: lines.length, width };
        if (hit.x > "Review first".length) scheduleReview();
        const result = lines.map(line => ui.theme.fg("accent", line));
        const prefix = hint.length < hit.x ? hint : "";
        result.push(ui.theme.fg("muted", prefix.padEnd(hit.x)) +
          (cooldown ? ui.theme.fg("dim", "[ Wait ]") : ui.theme.inverse(ui.theme.fg("accent", SEND))));
        cached = { width, lines: result };
        return result;
      },
      handleMouse(event: TuiMouseEvent) {
        // Leave the label to Pi's selection path, including double-clicks on its first letter.
        if (event.type !== "press" && event.type !== "click") return;
        const armed = pressed;
        pressed = false;
        if (!hit || !send || !fullscreen() || event.button !== "left" || event.shift || event.alt || event.ctrl ||
            event.width !== hit.width || event.y !== hit.y || event.x < hit.x || event.x >= hit.width || !canSubmit()) return;
        if (event.type === "press") {
          if (cooldown) {
            waitForQuiet();
            return { handled: true, render: false };
          }
          pressed = true;
          return { handled: true, render: false };
        }
        if (!armed) return;
        // One mounted suggestion owns one submission. Retire it before dispatch can re-enter Pi.
        guardNextOffer.add(tui);
        dismiss();
        send();
        return { handled: true, render: true };
      },
    };
  }
}