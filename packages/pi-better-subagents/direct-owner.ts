import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directStorage } from "./session-store.ts";
import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
import type { SpawnResult } from "./spawn.ts";

const activeChildren = new Map<string, SpawnResult>();
const launchContext = new AsyncLocalStorage<{ signal?: AbortSignal; authorize?: () => void }>();
export function stopDirectChild(id: string) {
    const child = activeChildren.get(id);
    if (!child) throw new Error("Direct worker ownership is unavailable.");
    child.stopOwnedChild!();
}

// Shared POSIX temp directories can be traversable. Their owner must still
// control every name beneath them. Individual Direct roots are owner-only.
export function ensureOwnedDirectory(path: string) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || (process.platform === "win32" ? !isPrivateRuntimePath(path, stat)
        : stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0)) {
        throw new Error(`Direct execution needs a user-owned temporary directory protected against other writers: ${path}`);
    }
}

/** A session owns capabilities (open pipes), never PIDs read from a run record. */
export class DirectOwner {
    private root?: string;
    private closed = false;
    private children = new Map<string, Promise<void>>();
    private timer?: NodeJS.Timeout;
    private launches = new Set<Promise<unknown>>();
    readonly runs = new Set<string>();
    get runningCount(): number { return this.children.size; }

    assertOpen(): void {
        if (this.closed) throw new Error("The foreground session ended during Direct launch.");
        launchContext.getStore()?.signal?.throwIfAborted();
    }

    authorizeSpawn(): void {
        this.assertOpen();
        launchContext.getStore()?.authorize?.();
    }

    run<T>(fn: () => T): T {
        this.assertOpen();
        if (!this.root) {
            const parent = join(realpathSync(tmpdir()), "pi-better-subagents");
            ensureOwnedDirectory(parent);
            const path = mkdtempSync(join(parent, "direct-"));
            if (!isPrivateRuntimePath(path, lstatSync(path))) {
                rmSync(path, { recursive: true });
                throw new Error("Direct execution needs a private temporary directory. Set the OS temp directory to a location accessible only to your account.");
            }
            this.root = path;
        }
        return directStorage.run(this.root, fn);
    }

    async launch<T>(signal: AbortSignal | undefined, fn: () => Promise<T>, authorize?: () => void): Promise<T> {
        const pending = this.run(() => launchContext.run({ signal, authorize }, fn));
        this.launches.add(pending);
        try { return await pending; }
        finally { this.launches.delete(pending); }
    }

    track(id: string, child: SpawnResult, finalized: Promise<void>, tick: (id: string) => void, interval: number) {
        this.runs.add(id);
        this.children.set(id, finalized);
        activeChildren.set(id, child);
        this.timer ??= setInterval(() => {
            for (const id of this.children.keys()) tick(id);
        }, interval).unref();
        void finalized.finally(() => {
            activeChildren.delete(id);
            this.children.delete(id);
            if (!this.children.size) { clearInterval(this.timer); this.timer = undefined; }
        }).catch(() => {});
    }

    settled(id: string) {
        return this.children.get(id);
    }

    async close() {
        this.closed = true;
        for (const id of this.children.keys()) stopDirectChild(id);
        await Promise.allSettled(this.children.values());
        await Promise.allSettled(this.launches);
        if (this.root) await rm(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        this.runs.clear();
    }
}
