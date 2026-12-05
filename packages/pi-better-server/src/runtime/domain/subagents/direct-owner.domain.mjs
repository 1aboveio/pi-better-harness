// Generated fixed launch domain from packages/pi-better-subagents/direct-owner.ts. Do not edit directly.
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directStorage } from "./session-store.domain.mjs";
import { isPrivateRuntimePath } from "./shared-windows-native.mjs";
const activeChildren = new Map();
const launchContext = new AsyncLocalStorage();
export function stopDirectChild(id) {
    const child = activeChildren.get(id);
    if (!child)
        throw new Error("Direct worker ownership is unavailable.");
    child.stopOwnedChild();
}
// Shared POSIX temp directories can be traversable. Their owner must still
// control every name beneath them. Individual Direct roots are owner-only.
export function ensureOwnedDirectory(path) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || (process.platform === "win32" ? !isPrivateRuntimePath(path, stat)
        : stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0)) {
        throw new Error(`Direct execution needs a user-owned temporary directory protected against other writers: ${path}`);
    }
}
/** A session owns capabilities (open pipes), never PIDs read from a run record. */
export class DirectOwner {
    root;
    closed = false;
    children = new Map();
    timer;
    launches = new Set();
    runs = new Set();
    get runningCount() { return this.children.size; }
    assertOpen() {
        if (this.closed)
            throw new Error("The foreground session ended during Direct launch.");
        launchContext.getStore()?.signal?.throwIfAborted();
    }
    authorizeSpawn() {
        this.assertOpen();
        launchContext.getStore()?.authorize?.();
    }
    run(fn) {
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
    async launch(signal, fn, authorize) {
        const pending = this.run(() => launchContext.run({ signal, authorize }, fn));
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
            await rm(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        this.runs.clear();
    }
}
