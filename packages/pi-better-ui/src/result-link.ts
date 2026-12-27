import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const KEY = "pi-better-ui:result-link";
const RESULT_LINK = /\x1b\]8;;(http:\/\/127\.0\.0\.1:\d+\/#([a-f0-9-]{36}))(?=\x1b\\|\x07)/g;

export function installResultLinks(ui: ExtensionContext["ui"], resolve: (url: string, id: string) => string | undefined): () => void {
  let installed = false;
  ui.setWidget(KEY, ({ terminal }) => {
    const original = terminal.write;
    // Keep credentials out of notifications, render buffers and Pi's renderer crash dumps.
    const write = (data: string) => original.call(terminal, data.includes("\x1b]8;;http://127.0.0.1:") && !process.env.PI_TUI_WRITE_LOG
      ? data.replace(RESULT_LINK, (link, url: string, id: string) => `\x1b]8;;${resolve(url, id) ?? url}`)
      : data);
    terminal.write = write;
    installed = true;
    return {
      render: () => [],
      invalidate() {},
      dispose() { if (terminal.write === write) terminal.write = original; },
    };
  });
  if (!installed) throw new Error("Terminal links are unavailable.");
  return () => ui.setWidget(KEY, undefined);
}
