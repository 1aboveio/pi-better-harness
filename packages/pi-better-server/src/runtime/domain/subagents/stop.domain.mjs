// Generated fixed launch domain from packages/pi-better-subagents/stop.ts. Do not edit directly.
import { taskDeadline } from "./shared-operation-coordinator/src/task-lifetime.domain.mjs";
import { realProcessProbe } from "./health.domain.mjs";
import { classifyChildExit } from "./lifecycle.domain.mjs";
import { parseRunForLifecycle } from "./parse.domain.mjs";
import { effectiveStatus, launchAttemptInProgress, purgeAbandonedLaunch, readMeta, writeMeta, } from "./registry.domain.mjs";
import { stopWindowsProcess } from "./shared-windows-native.mjs";
import { killProcessTree } from "./spawn.domain.mjs";
import { directStorage } from "./session-store.domain.mjs";
import { stopDirectChild } from "./direct-owner.domain.mjs";
export function relatedProcessGroupId(meta) {
    const pgid = meta.pgid ?? meta.pid;
    return typeof pgid === "number" && pgid > 0 ? pgid : undefined;
}
export function isStoppableStatus(status) {
    return status === "running" || status === "orphaned";
}
function terminateRelatedWork(meta) {
    if (process.platform === "win32") {
        stopWindowsProcess(meta.pid, meta.pidStartTime);
        return meta.pid;
    }
    const pgid = relatedProcessGroupId(meta);
    if (pgid === undefined)
        return undefined;
    killProcessTree(pgid, "SIGTERM");
    return pgid;
}
function oweTerminalCompletion(meta, now) {
    if (meta.callback === false)
        return;
    if (meta.completionCallbackPendingAt !== undefined
        || meta.completionCallbackSentAt !== undefined
        || meta.completionCallbackSuppressedAt !== undefined)
        return;
    meta.completionCallbackPendingAt = now;
}
function recordStopped(meta, now) {
    const expired = meta.timing?.stopReason === "ceiling" && now >= (meta.timing.lifetimeAt ?? taskDeadline(meta.startedAt));
    meta.status = expired ? "failed" : "killed";
    meta.lifecycleClassification = expired ? "timed_out" : "killed";
    meta.endedAt = now;
    oweTerminalCompletion(meta, now);
    writeMeta(meta);
    return { action: "stopped", id: meta.id };
}
function finalizeOrphanedWithoutProcess(meta, now) {
    const run = parseRunForLifecycle(meta.id);
    if (run.sawEnd && run.unmatchedToolCalls.length === 0) {
        const outcome = classifyChildExit(meta.exitCode ?? 0, run);
        meta.status = outcome.status;
        meta.lifecycleClassification = outcome.classification;
        if (meta.exitCode === undefined)
            meta.exitCode = 0;
        meta.endedAt = now;
        oweTerminalCompletion(meta, now);
        writeMeta(meta);
        return { action: "finalized", id: meta.id, status: outcome.status };
    }
    if (run.sawEnd && run.unmatchedToolCalls.length > 0) {
        meta.status = "failed";
        meta.lifecycleClassification = "incomplete_open_tools";
        meta.failureReason = "incomplete-stream";
        meta.endedAt = now;
        oweTerminalCompletion(meta, now);
        writeMeta(meta);
        return { action: "finalized", id: meta.id, status: "failed" };
    }
    meta.status = "lost";
    meta.lifecycleClassification = "lost";
    meta.lostAt = now;
    meta.endedAt = now;
    writeMeta(meta);
    return { action: "finalized", id: meta.id, status: "lost" };
}
function cleanupOrphanedRun(meta, probe, now) {
    const pgid = relatedProcessGroupId(meta);
    if (pgid !== undefined && probe.groupAlive(pgid)) {
        terminateRelatedWork(meta);
        return recordStopped(meta, now);
    }
    return finalizeOrphanedWithoutProcess(meta, now);
}
export function stopRun(id, deps = {}) {
    const meta = readMeta(id);
    if (!meta) {
        const purge = purgeAbandonedLaunch(id);
        if (purge === "purged")
            return { action: "purged", id };
        const published = readMeta(id);
        if (published)
            return { action: "preserved", id, status: effectiveStatus(published) };
        if (purge === "retained" || launchAttemptInProgress(id)) {
            return { action: "preserved", id, status: "launching" };
        }
        throw new Error(`Unknown run id: ${id}`);
    }
    const probe = deps.probe ?? realProcessProbe;
    const now = typeof deps.now === "function" ? deps.now() : Date.now();
    const status = effectiveStatus(meta);
    if (directStorage.getStore() && isStoppableStatus(meta.status)) {
        stopDirectChild(id);
        return recordStopped(meta, now);
    }
    if (status === "running") {
        terminateRelatedWork(meta);
        const { pid, pidStartTime } = meta;
        if (process.platform !== "win32" && meta.management && Number.isSafeInteger(pid) && pid > 0 && pidStartTime) {
            setTimeout(() => {
                if (!realProcessProbe.pidExists(pid) || realProcessProbe.startToken(pid) !== pidStartTime)
                    return;
                try {
                    process.kill(pid, "SIGTERM");
                }
                catch { }
            }, 2_000).unref();
        }
        return recordStopped(meta, now);
    }
    if (status === "orphaned") {
        return cleanupOrphanedRun(meta, probe, now);
    }
    return { action: "not-running", id, status };
}
