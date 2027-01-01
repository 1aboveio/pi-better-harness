import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

type SessionManager = ExtensionContext["sessionManager"];

// Existing Harness consumers import the display projection by this name.
export { createBranchProjection as createDisplayBranch };

/** A session-local projection of Pi's append-only branch. */
export function createBranchProjection<T>(project: (entries: readonly SessionEntry[], previous: T | undefined, manager: SessionManager) => T) {
  let cached: { manager: SessionManager; sessionId: string; leaf: SessionEntry | null; value: T } | undefined;

  return {
    reset() { cached = undefined; },
    read(manager: SessionManager): T {
      const sessionId = manager.getSessionId?.();
      const leafId = manager.getLeafId?.();
      const leaf = leafId === null ? null : leafId === undefined ? undefined : manager.getEntry?.(leafId);
      if (!sessionId || typeof manager.getEntry !== "function" || leaf === undefined || (leaf && leaf.id !== leafId)) {
        cached = undefined;
        return project(manager.getBranch(), undefined, manager);
      }

      if (cached?.manager === manager && cached.sessionId === sessionId) {
        if (leaf === cached.leaf) return cached.value;
        // Replay only the appended suffix when it reaches the same anchor object.
        const tail: SessionEntry[] = [];
        const visited = new Set<string>();
        let entry: SessionEntry | null | undefined = leaf;
        while (entry && entry.id !== cached.leaf?.id && !visited.has(entry.id)) {
          visited.add(entry.id);
          tail.push(entry);
          const parentId: string | null = entry.parentId;
          entry = parentId === null ? null : manager.getEntry(parentId);
          if (entry && entry.id !== parentId) {
            entry = undefined;
            break;
          }
        }
        if (tail.length && entry === cached.leaf) {
          const value = project(tail.reverse(), cached.value, manager);
          cached = { manager, sessionId, leaf, value };
          return value;
        }
      }

      cached = undefined;
      const entries = manager.getBranch();
      const value = project(entries, undefined, manager);
      if ((entries.at(-1) ?? null) === leaf) cached = { manager, sessionId, leaf, value };
      return value;
    },
  };
}
