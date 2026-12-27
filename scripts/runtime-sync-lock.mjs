import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { checkPublicationPaths, publicationPending, recoverPublication } from "./runtime-publication.mjs";

// SQLite's OS lock dies with its owner, including on TerminateProcess/SIGKILL.
// Never unlink this database: a second inode would admit a second writer.
// runtime-build.lock is only the pending publication marker, not the mutex.
export async function lockRuntimeBuild(root, { reader = false, signal } = {}) {
  checkPublicationPaths();
  const work = join(root, ".work");
  mkdirSync(work, { recursive: true });
  const db = new DatabaseSync(join(work, "runtime-build.sqlite"));
  const deadline = Date.now() + (reader ? 5000 : 120000);
  try {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      if (reader && !publicationPending()) {
        db.close();
        return;
      }
      try { db.exec("BEGIN IMMEDIATE"); break; }
      catch (error) {
        if (error.errcode !== 5 /* SQLITE_BUSY */ || Date.now() >= deadline) throw error;
        // Don't block the event loop: a writer may be in this same process.
        await delay(Math.min(25 * (attempt + 1), reader ? 100 : 500), undefined, { signal });
      }
    }
    await recoverPublication();
    return () => db.close();
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function recoverRuntimeBuild(root, signal) {
  const release = await lockRuntimeBuild(root, { reader: true, signal });
  release?.();
}
