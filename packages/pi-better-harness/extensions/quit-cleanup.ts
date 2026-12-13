import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export type DeferWatchCleanup = (cleanup: () => void) => void;

// SDK hosts also emit "quit" on disposal. Only the interactive Pi CLI exits
// the process after draining shutdown handlers.
export function quitWatchCleanup(reason: string, hasUI: boolean): DeferWatchCleanup | undefined {
  if (reason !== "quit" || !hasUI || process.platform !== "darwin" || !process.stdin.isTTY || !process.argv[1]) return;
  try {
    const cli = realpathSync(process.argv[1]);
    if (basename(cli) !== "cli.js") return;
    const dir = dirname(cli);
    const dist = basename(dir) === "bundle" ? dirname(dir) : dir;
    if (basename(dist) !== "dist") return;
    const manifest = JSON.parse(readFileSync(join(dirname(dist), "package.json"), "utf8"));
    if (manifest.name !== "@earendil-works/pi-coding-agent" || !manifest.bin?.pi ||
        realpathSync(join(dirname(dist), manifest.bin.pi)) !== cli) return;
  } catch { return; }
  // Let process exit release native watches. If the host stays alive,
  // still run the normal cleanup, without keeping the event loop alive.
  return cleanup => { setTimeout(cleanup, 5000).unref(); };
}
