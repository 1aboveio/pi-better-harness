import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const KEY = "pi-better-ui:result-link";
const REFERENCE = String.raw`http://127\.0\.0\.1:\d+/#([a-f0-9-]{36})`;
const RESULT_REFERENCE = new RegExp(`^${REFERENCE}$`);
const RESULT_LINK = new RegExp(String.raw`\x1b\]8;;(${REFERENCE})(?=\x1b\\|\x07)`, "g");

function diagnosticsEnabled(): boolean {
  return !!process.env.PI_TUI_WRITE_LOG || process.env.PI_TUI_DEBUG === "1" || process.env.PI_TUI_DEBUG_REDRAW === "1";
}

export function installResultLinks(ui: ExtensionContext["ui"], resolve: (url: string, id: string) => string | undefined): () => void {
  let installed = false;
  ui.setWidget(KEY, tui => {
    const { terminal } = tui;
    const original = terminal.write;
    // Keep credentials out of notifications, render buffers and Pi's renderer crash dumps.
    const write = (data: string) => original.call(terminal, data.includes("\x1b]8;;http://127.0.0.1:") && !diagnosticsEnabled()
      ? data.replace(RESULT_LINK, (link, url: string, id: string) => `\x1b]8;;${resolve(url, id) ?? url}`)
      : data);
    terminal.write = write;

    // Pi fullscreen clicks read the reference from its screen buffer and bypass terminal.write.
    // The widget's TUI reference follows renderer changes. Each renderer has its own children array.
    const renderer = tui as typeof tui & { openUrl?: (url: string) => void };
    let children: typeof tui.children | undefined;
    let originalOpen: typeof renderer.openUrl;
    let deactivateOpen: (() => void) | undefined;
    function bindOpen() {
      if (children === tui.children) return;
      deactivateOpen?.();
      children = tui.children;
      const open = originalOpen = renderer.openUrl;
      if (!open) return;
      let active = true;
      deactivateOpen = () => { active = false; };
      renderer.openUrl = url => {
        const match = RESULT_REFERENCE.exec(url);
        open(match && active && !diagnosticsEnabled() ? resolve(url, match[1]) ?? url : url);
      };
    }
    bindOpen();
    installed = true;
    return {
      render() { bindOpen(); return []; },
      invalidate() {},
      dispose() {
        deactivateOpen?.();
        if (terminal.write === write) terminal.write = original;
        if (children === tui.children && originalOpen) renderer.openUrl = originalOpen;
      },
    };
  });
  if (!installed) throw new Error("Terminal links are unavailable.");
  return () => ui.setWidget(KEY, undefined);
}
