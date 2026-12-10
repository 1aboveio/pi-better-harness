// Generated fixed launch domain from packages/pi-better-subagents/health.ts. Do not edit directly.
import { windowsProcessStart } from "./shared-windows-native.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { processExists } from "./spawn.domain.mjs";
import { ownedByThisParent } from "./registry.domain.mjs";
export const OLD_METADATA_LOST_CONFIRM_TICKS = 2;
export function captureProcessIdentity(pid, probe = realProcessProbe) {
    const identity = {};
    try {
        const pgid = probe.groupId(pid);
        if (typeof pgid === "number" && pgid > 0)
            identity.pgid = pgid;
    }
    catch { }
    try {
        const token = probe.startToken(pid);
        if (typeof token === "string" && token !== "")
            identity.pidStartTime = token;
    }
    catch { }
    return identity;
}
function isSupervised(meta, probe) {
    if (!probe.pidExists(meta.pid))
        return false;
    if (meta.pidStartTime === undefined)
        return true;
    const token = probe.startToken(meta.pid);
    if (token === undefined)
        return true;
    return token === meta.pidStartTime;
}
function hasProcessGroupEvidence(meta, probe) {
    const pgid = meta.pgid ?? meta.pid;
    return typeof pgid === "number" && pgid > 0 && probe.groupAlive(pgid);
}
export function reconcileRun(meta, probe, now) {
    const stay = (reason) => ({ status: meta.status, changed: false, transition: false, patch: {}, reason });
    if (meta.status !== "running" && meta.status !== "orphaned") {
        return stay("terminal-untouched");
    }
    if (meta.status === "orphaned") {
        if (isSupervised(meta, probe) || hasProcessGroupEvidence(meta, probe)) {
            return stay("orphaned-kept");
        }
        return {
            status: "lost", changed: true, transition: true,
            patch: { lostAt: now, endedAt: now, probeMisses: 0 },
            reason: "lost-no-evidence",
        };
    }
    if (isSupervised(meta, probe)) {
        if ((meta.probeMisses ?? 0) > 0) {
            return {
                status: "running", changed: true, transition: false,
                patch: { probeMisses: 0 }, reason: "supervised",
            };
        }
        return stay("supervised");
    }
    if (hasProcessGroupEvidence(meta, probe)) {
        return {
            status: "orphaned", changed: true, transition: true,
            patch: { orphanedAt: now, probeMisses: 0 },
            reason: "orphaned-group-alive",
        };
    }
    const hasIdentity = meta.pgid !== undefined || meta.pidStartTime !== undefined;
    if (hasIdentity) {
        return {
            status: "lost", changed: true, transition: true,
            patch: { lostAt: now, endedAt: now, probeMisses: 0 },
            reason: "lost-no-evidence",
        };
    }
    const misses = (meta.probeMisses ?? 0) + 1;
    if (misses >= OLD_METADATA_LOST_CONFIRM_TICKS) {
        return {
            status: "lost", changed: true, transition: true,
            patch: { lostAt: now, endedAt: now, probeMisses: misses },
            reason: "lost-confirmed-old-metadata",
        };
    }
    return {
        status: "running", changed: true, transition: false,
        patch: { probeMisses: misses },
        reason: "lost-suspected-old-metadata",
    };
}
export function isAbandonedByParent(meta, probe, parentPid = process.pid) {
    const spawnPid = meta.spawnPid;
    if (typeof spawnPid !== "number" || spawnPid <= 0)
        return false;
    if (spawnPid === parentPid)
        return false;
    if (!probe.pidExists(spawnPid))
        return true;
    const recorded = meta.spawnPidStartTime;
    if (recorded === undefined)
        return false;
    const current = probe.startToken(spawnPid);
    if (current === undefined)
        return false;
    return current !== recorded;
}
export function needsMonitoring(metas, parentPid = process.pid) {
    return metas.some((m) => ownedByThisParent(m, parentPid) && (m.status === "running"
        || m.status === "orphaned"));
}
function linuxStartToken(pid) {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
        const close = stat.lastIndexOf(") ");
        if (close < 0)
            return undefined;
        const rest = stat.slice(close + 2).split(" ");
        const starttime = rest[19];
        return starttime && /^\d+$/.test(starttime) ? starttime : undefined;
    }
    catch {
        return undefined;
    }
}
function psStartToken(pid) {
    try {
        const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
            encoding: "utf-8",
            timeout: 3000,
            env: { ...process.env, LC_ALL: "C" },
            stdio: ["ignore", "pipe", "ignore"],
        }).trim().replace(/\s+/g, " ");
        return out === "" ? undefined : out;
    }
    catch {
        return undefined;
    }
}
function psNumber(args) {
    try {
        const out = execFileSync("ps", args, {
            encoding: "utf-8",
            timeout: 3000,
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        const n = Number(out);
        return Number.isInteger(n) && n > 0 ? n : undefined;
    }
    catch {
        return undefined;
    }
}
export { CHILD_EVENT_FACT_TYPES, DEFAULT_HEALTH_THRESHOLDS, extractChildEventFacts, extractChildEventFactsFromLog, loadHealthThresholdsFromConfig, mayAffectChildEventFacts, observeRunHealth, resetChildEventLogCursor, resolveHealthThresholds, } from "./health-observation.domain.mjs";
export const realProcessProbe = {
    pidExists: (pid) => processExists(pid),
    startToken: (pid) => process.platform === "win32" ? windowsProcessStart(pid) : linuxStartToken(pid) ?? psStartToken(pid),
    groupId: (pid) => {
        if (process.platform === "win32")
            return undefined;
        try {
            if (typeof process.getpgid === "function")
                return process.getpgid(pid);
        }
        catch {
            return undefined;
        }
        return psNumber(["-o", "pgid=", "-p", String(pid)]);
    },
    groupAlive: (pgid) => {
        if (typeof pgid !== "number" || pgid <= 0)
            return false;
        try {
            process.kill(-pgid, 0);
            return true;
        }
        catch (err) {
            return err.code === "EPERM";
        }
    },
};
