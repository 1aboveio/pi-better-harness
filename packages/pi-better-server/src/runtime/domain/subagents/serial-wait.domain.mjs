// Generated fixed launch domain from packages/pi-better-subagents/serial-wait.ts. Do not edit directly.
export function sleepWithAbort(ms, signal) {
    if (signal?.aborted || ms <= 0)
        return Promise.resolve();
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
export async function waitForSubagentResult(id, deps) {
    const pollMs = deps.pollMs ?? 250;
    while (true) {
        if (deps.signal?.aborted) {
            try {
                deps.stopRun(id);
            }
            catch {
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
            const observed = {};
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
