import { createHash } from "node:crypto";
import { closeSync, lstatSync, lutimesSync, openSync, unlinkSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { SharedBackground } from "./shared-background.ts";

type Scope = { workspace: string; sessionId: string };
type Namespace = Pick<SharedBackground, "root" | "verify">;

function marker(root: string, scope: Scope) {
  const key = createHash("sha256").update(JSON.stringify([scope.workspace, scope.sessionId])).digest("hex");
  return join(root, `subagent-${key}.wake`);
}

function privateFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && !(stat.mode & 0o077) ? stat : undefined;
}

/** Only a hint. The recipient checks branch membership and claims from SQLite. */
export function hintSubagentRecipient(shared: Namespace, scope: Scope) {
  if (process.platform === "win32") return;
  try {
    shared.verify();
    const path = marker(shared.root, scope);
    if (!privateFile(path)) return;
    const now = new Date();
    lutimesSync(path, now, now);
  } catch { /* Lost hints and older senders are covered by recovery. */ }
}

export function watchSubagentRecipient(shared: Namespace, scope: Scope, wake: () => void) {
  if (process.platform === "win32") return;
  const path = marker(shared.root, scope);
  let watcher: FSWatcher | undefined;
  let closed = false;
  let created: ReturnType<typeof privateFile>;
  function stop() {
    watcher?.close();
    watcher = undefined;
    if (!created) return;
    try {
      shared.verify();
      const current = privateFile(path);
      if (current && current.dev === created.dev && current.ino === created.ino) unlinkSync(path);
    } catch { /* Another foreground may already have replaced the marker. */ }
    created = undefined;
  }
  function listen() {
    try {
      shared.verify();
      try {
        closeSync(openSync(path, "wx", 0o600));
        created = privateFile(path);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return; }
      const original = privateFile(path);
      if (!original) return;
      const current = watcher = watch(path, { persistent: false }, event => {
        if (closed || watcher !== current) return;
        // The creating frontend may detach while another still has this session open.
        if (event === "rename") { stop(); listen(); }
        wake();
      });
      current.on("error", () => { if (current === watcher) stop(); });
      // kqueue arms watches on the next poll. Check for changes in the registration gap.
      setImmediate(() => setImmediate(() => {
        if (closed || watcher !== current) return;
        try {
          const latest = privateFile(path);
          if (latest?.ino !== original.ino || latest.ctimeMs !== original.ctimeMs) wake();
        } catch { /* Periodic recovery retries. */ }
      }));
    } catch { stop(); }
  }
  listen();
  return () => { closed = true; stop(); };
}
