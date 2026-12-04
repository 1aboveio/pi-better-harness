// Generated fixed launch domain from packages/pi-better-subagents/direct-owner.ts. Do not edit directly.
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directStorage } from "./session-store.domain.mjs";
import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
const activeChildren = new Map();
export function stopDirectChild(id) {
    const child = activeChildren.get(id);
    if (!child)
        throw new Error("Direct worker ownership is unavailable.");
    child.stopOwnedChild();
}
/** A session owns capabilities (open pipes), never PIDs read from a run record. */
export class DirectOwner {
    root;
    closed = false;
    children = new Map();
    timer;
    launches = new Set();
    runs = new Set();
    assertOpen() {
        if (this.closed)
            throw new Error("The foreground session ended during Direct launch.");
    }
    run(fn) {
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
    async launch(fn) {
        const pending = this.run(fn);
        this.launches.add(pending);
        try {
            return await pending;
        }
        finally {
            this.launches.delete(pending);
        }
    }
    track(id, child, finalized, tick, interval) {
        this.runs.add(id);
        this.children.set(id, finalized);
        activeChildren.set(id, child);
        this.timer ??= setInterval(() => {
            for (const id of this.children.keys())
                tick(id);
        }, interval).unref();
        void finalized.finally(() => {
            activeChildren.delete(id);
            this.children.delete(id);
            if (!this.children.size) {
                clearInterval(this.timer);
                this.timer = undefined;
            }
        }).catch(() => { });
    }
    settled(id) {
        return this.children.get(id);
    }
    async close() {
        this.closed = true;
        for (const id of this.children.keys())
            stopDirectChild(id);
        await Promise.allSettled(this.children.values());
        await Promise.allSettled(this.launches);
        if (this.root)
            rmSync(this.root, { recursive: true, force: true });
        this.runs.clear();
    }
}
