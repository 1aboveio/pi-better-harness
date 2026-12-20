import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

type SessionManager = ExtensionContext["sessionManager"];
const MAX_APPEND_ENTRIES = 128;

/** A display-only projection of Pi's append-only session branch. */
export function createDisplayBranch<T>(project: (entries: readonly SessionEntry[], previous?: T) => T) {
  let cached: { manager: SessionManager; sessionId: string; leaf: SessionEntry | null; value: T } | undefined;

  return {
    reset() { cached = undefined; },
    read(manager: SessionManager): T {
      const sessionId = manager.getSessionId?.();
      const leafId = manager.getLeafId?.();
      const leaf = leafId === null ? null : leafId === undefined ? undefined : manager.getEntry?.(leafId);
      if (!sessionId || typeof manager.getEntry !== "function" || leaf === undefined || (leaf && leaf.id !== leafId)) {
        cached = undefined;
        return project(manager.getBranch());
      }

      if (cached?.manager === manager && cached.sessionId === sessionId) {
        if (leaf === cached.leaf) return cached.value;
        // Require the same anchor object to rule out reused ids after reload.
        const tail: SessionEntry[] = [];
        let entry: SessionEntry | null | undefined = leaf;
        while (entry && entry !== cached.leaf && tail.length < MAX_APPEND_ENTRIES) {
          tail.push(entry);
          const parentId: string | null = entry.parentId;
          entry = parentId === null ? null : manager.getEntry(parentId);
          if (entry && entry.id !== parentId) break;
        }
        if (tail.length && entry === cached.leaf) {
          const value = project(tail.reverse(), cached.value);
          cached = { manager, sessionId, leaf, value };
          return value;
        }
      }

      cached = undefined;
      const entries = manager.getBranch();
      const value = project(entries);
      if ((entries.at(-1) ?? null) === leaf) cached = { manager, sessionId, leaf, value };
      return value;
    },
  };
}
