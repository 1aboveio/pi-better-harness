/**
 * Serial (blocking) wait helper for `launchMode: "serial"`.
 *
 * Keeps context isolated inside the child process while returning the final
 * result inline in the spawning tool call — avoiding async callback loops or
 * parent/child GPU contention on single-slot local runners.
 */

import type { RunMeta, RunStatus } from "./registry.ts";

export type SerialWaitStatus = RunStatus | "exited" | "orphaned" | "cancelled" | "missing";

export interface SerialWaitResult {
    status: SerialWaitStatus;
    text: string;
    meta?: RunMeta;
    hasFinalAnswer?: boolean;
}

export interface SerialWaitDeps {
    readMeta(id: string): RunMeta | undefined;
    effectiveStatus(meta: RunMeta): RunStatus | "exited";
    isFinalResultStatus(status: RunStatus | "exited"): boolean;
    assembleResult(id: string, meta: RunMeta, observed?: { hasFinalAnswer?: boolean }): string;
    assembleOrphaned(id: string, meta: RunMeta): string;
    stopRun(id: string): void;
    pollMs?: number;
    signal?: AbortSignal | null;
}

export function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
    if (signal?.aborted || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

export async function waitForSubagentResult(
    id: string,
    deps: SerialWaitDeps,
): Promise<SerialWaitResult> {
    const pollMs = deps.pollMs ?? 250;

    while (true) {
        if (deps.signal?.aborted) {
            try {
                deps.stopRun(id);
            } catch {
                // Best-effort stop on abort; return cancellation status either way.
            }
            const meta = deps.readMeta(id);
            return {
                status: "cancelled",
                meta,
                text: `Subagent ${id} cancelled while waiting (parent turn aborted).`,
            };
        }

        const meta = deps.readMeta(id);
        if (!meta) {
            return {
                status: "missing",
                text: `Subagent ${id} metadata is unavailable.`,
            };
        }

        const status = deps.effectiveStatus(meta);
        if (deps.isFinalResultStatus(status)) {
            const observed: { hasFinalAnswer?: boolean } = {};
            const text = deps.assembleResult(id, meta, observed);
            return {
                status,
                meta,
                text,
                ...(observed.hasFinalAnswer !== undefined ? { hasFinalAnswer: observed.hasFinalAnswer } : {}),
            };
        }

        if (status === "orphaned") {
            return {
                status: "orphaned",
                meta,
                text: deps.assembleOrphaned(id, meta),
            };
        }

        await sleepWithAbort(pollMs, deps.signal);
    }
}
