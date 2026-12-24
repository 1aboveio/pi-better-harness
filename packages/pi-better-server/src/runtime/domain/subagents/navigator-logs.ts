import { watch, watchFile, unwatchFile, type FSWatcher } from "node:fs";
import { parseRunDisplay } from "./parse.ts";
import { fmtSpend } from "./widget.ts";

type Display = { tool: string; spend: string };

/** Direct and Embedded have no daemon pushing display facts to the list. */
export function localNavigatorLogs(changed: (id: string) => void) {
    const entries = new Map<string, { path: string; display?: Display; close(): void }>();
    const states: Parameters<typeof parseRunDisplay>[1]["states"] = new Map();

    function observe(id: string, path: string) {
        let watcher: FSWatcher | undefined;
        let waiting = false;
        let timer: NodeJS.Timeout | undefined;
        const entry = { path, display: undefined as Display | undefined, close() {
            watcher?.close();
            if (waiting) unwatchFile(path, retry);
            clearTimeout(timer);
            states.delete(path);
            entries.delete(id);
        } };
        entries.set(id, entry);
        function schedule(delay: number) {
            if (timer || entries.get(id) !== entry) return;
            timer = setTimeout(refresh, delay);
            timer.unref();
        }
        function refresh() {
            timer = undefined;
            if (entries.get(id) !== entry) return;
            const parsed = parseRunDisplay(id, { logPath: path, states, summaryOnly: true });

            // Yield between bounded chunks when attaching to an existing run.
            if (states.get(path)?.catchingUp) { schedule(0); return; }
            const spend = fmtSpend(parsed.usage);
            if (parsed.tool === (entry.display?.tool ?? "") && spend === (entry.display?.spend ?? "")) return;
            entry.display = { tool: parsed.tool, spend };
            changed(id);
        }
        // Watch the file itself. Directory notifications can miss writes on macOS.
        function retry() {
            if (entries.get(id) !== entry) return;
            if (!watcher) {
                try {
                    const current = watch(path, { persistent: false }, event => {
                        if (event === "rename") reattach();
                        else schedule(120);
                    });
                    function reattach() {
                        if (watcher !== current) return;
                        current.close();
                        watcher = undefined;
                        retry();
                    }
                    current.on("error", reattach);
                    watcher = current;
                    if (waiting) unwatchFile(path, retry);
                    waiting = false;
                } catch {
                    // Metadata may arrive before output.log. Fall back to this one
                    // path until a native subscription can take over.
                    if (!waiting) {
                        waiting = true;
                        watchFile(path, { persistent: false, interval: 500 }, retry);
                    }
                }
            }
            schedule(0);
        }
        retry();
    }

    return {
        sync(paths: ReadonlyMap<string, string>) {
            for (const [id, entry] of entries) if (paths.get(id) !== entry.path) entry.close();
            for (const [id, path] of paths) if (!entries.has(id)) observe(id, path);
        },
        display(id: string) { return entries.get(id)?.display; },
        dispose() { for (const entry of entries.values()) entry.close(); },
    };
}