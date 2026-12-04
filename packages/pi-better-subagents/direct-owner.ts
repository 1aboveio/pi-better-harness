import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directStorage } from "./session-store.ts";
import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
import type { SpawnResult } from "./spawn.ts";

const activeChildren = new Map<string, SpawnResult>();
export function stopDirectChild(id: string) {
    const child = activeChildren.get(id);
    if (!child) throw new Error("Direct worker ownership is unavailable.");
    child.stopOwnedChild!();
}

/** A session owns capabilities (open pipes), never PIDs read from a run record. */
export class DirectOwner {
    private root?: string;
    private closed = false;
    private children = new Map<string, Promise<void>>();
    private timer?: NodeJS.Timeout;
    private launches = new Set<Promise<unknown>>();
    readonly runs = new Set<string>();

    assertOpen(): void {
        if (this.closed) throw new Error("The foreground session ended during Direct launch.");
    }

    run<T>(fn: () => T): T {
        this.assertOpen();
        if (!this.root) {
            const path = mkdtempSync(join(realpathSync(tmpdir()), "pi-direct-"));
            if (!isPrivateRuntimePath(path, lstatSync(path))) {
                rmSync(path, { recursive: true });
                throw new Error("Direct execution needs a private temporary directory. Set the OS temp directory to a location accessible only to your account.");
            }
            this.root = path;
        }
        return directStorage.run(this.root, fn);
    }

    async launch<T>(fn: () => Promise<T>): Promise<T> {
        const pending = this.run(fn);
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
        if (this.root) rmSync(this.root, { recursive: true, force: true });
        this.runs.clear();
    }
}
