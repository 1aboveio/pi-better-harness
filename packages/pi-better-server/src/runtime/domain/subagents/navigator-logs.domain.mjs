// Generated fixed launch domain from packages/pi-better-subagents/navigator-logs.ts. Do not edit directly.
import { watch, watchFile, unwatchFile } from "node:fs";
import { parseRunDisplay } from "./parse.domain.mjs";
import { fmtSpend } from "./widget.domain.mjs";
export function localNavigatorLogs(changed) {
    const entries = new Map();
    const states = new Map();
    function observe(id, path) {
        let watcher;
        let waiting = false;
        let timer;
        const entry = { path, display: undefined, close() {
                watcher?.close();
                if (waiting)
                    unwatchFile(path, retry);
                clearTimeout(timer);
                states.delete(path);
                entries.delete(id);
            } };
        entries.set(id, entry);
        function schedule(delay) {
            if (timer || entries.get(id) !== entry)
                return;
            timer = setTimeout(refresh, delay);
            timer.unref();
        }
        function refresh() {
            timer = undefined;
            if (entries.get(id) !== entry)
                return;
            const parsed = parseRunDisplay(id, { logPath: path, states, summaryOnly: true });
            if (states.get(path)?.catchingUp) {
                schedule(0);
                return;
            }
            const spend = fmtSpend(parsed.usage);
            if (parsed.tool === (entry.display?.tool ?? "") && spend === (entry.display?.spend ?? ""))
                return;
            entry.display = { tool: parsed.tool, spend };
            changed(id);
        }
        function retry() {
            if (entries.get(id) !== entry)
                return;
            if (!watcher) {
                try {
                    const current = watch(path, { persistent: false }, event => {
                        if (event === "rename")
                            reattach();
                        else
                            schedule(120);
                    });
                    function reattach() {
                        if (watcher !== current)
                            return;
                        current.close();
                        watcher = undefined;
                        retry();
                    }
                    current.on("error", reattach);
                    watcher = current;
                    if (waiting)
                        unwatchFile(path, retry);
                    waiting = false;
                }
                catch {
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
        sync(paths) {
            for (const [id, entry] of entries)
                if (paths.get(id) !== entry.path)
                    entry.close();
            for (const [id, path] of paths)
                if (!entries.has(id))
                    observe(id, path);
        },
        display(id) { return entries.get(id)?.display; },
        dispose() { for (const entry of entries.values())
            entry.close(); },
    };
}
