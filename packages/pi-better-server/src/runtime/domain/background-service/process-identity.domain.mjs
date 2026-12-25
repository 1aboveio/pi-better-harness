// Generated fixed launch domain from packages/pi-better-background-tasks/src/process-identity.ts. Do not edit directly.
import { windowsProcessStart } from "./shared-windows-native.mjs";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const TOKEN_MEMO_TTL_MS = 1_000;
const TOKEN_MEMO_MAX_ENTRIES = 512;
const tokenMemo = new Map();
function readTokenUncached(pid, admission = false) {
    if (!Number.isInteger(pid) || pid <= 0)
        return undefined;
    if (process.platform === "win32")
        return windowsProcessStart(pid);
    try {
        const output = execFileSync(admission ? "/bin/ps" : "ps", ["-o", "lstart=", "-p", String(pid)], {
            env: admission ? { LC_ALL: "C", TZ: "UTC0", PATH: "/usr/bin:/bin" } : process.env,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 2_000,
        }).trim();
        return output || undefined;
    }
    catch {
        return undefined;
    }
}
export function readAdmissionStartToken(pid) {
    if (process.platform !== "linux")
        return readTokenUncached(pid, true);
    if (!Number.isInteger(pid) || pid <= 0)
        return undefined;
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
        return start && /^\d+$/.test(start) ? start : undefined;
    }
    catch {
        return undefined;
    }
}
let linuxBootId;
export function readLinuxStartToken(pid) {
    if (process.platform !== "linux")
        return undefined;
    const ticks = readAdmissionStartToken(pid);
    if (!linuxBootId) {
        try {
            const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
            if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
                linuxBootId = id;
        }
        catch { }
    }
    return `${linuxBootId ?? "?"}:${ticks ?? "?"}`;
}
function remember(pid, token, now) {
    if (tokenMemo.size >= TOKEN_MEMO_MAX_ENTRIES) {
        for (const [candidate, entry] of tokenMemo) {
            if (now - entry.readAt >= TOKEN_MEMO_TTL_MS)
                tokenMemo.delete(candidate);
        }
        if (tokenMemo.size >= TOKEN_MEMO_MAX_ENTRIES) {
            const oldest = tokenMemo.keys().next();
            if (!oldest.done)
                tokenMemo.delete(oldest.value);
        }
    }
    tokenMemo.set(pid, { token, readAt: now });
}
export function readProcessStartToken(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return undefined;
    const now = Date.now();
    const entry = tokenMemo.get(pid);
    if (entry && now - entry.readAt < TOKEN_MEMO_TTL_MS)
        return entry.token;
    const token = readTokenUncached(pid);
    remember(pid, token, now);
    return token;
}
export function readProcessStartTokenFresh(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return undefined;
    const token = readTokenUncached(pid);
    remember(pid, token, Date.now());
    return token;
}
export function clearProcessIdentityMemo() {
    tokenMemo.clear();
}
let selfStartToken;
export function currentProcessStartToken() {
    if (selfStartToken === undefined)
        selfStartToken = readTokenUncached(process.pid) ?? null;
    return selfStartToken ?? undefined;
}
export function processIdentityAlive(pid, recordedStartToken, recordedAt) {
    if (!pid || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
    }
    catch (error) {
        if (error.code !== "EPERM")
            return false;
    }
    const current = readProcessStartToken(pid);
    if (recordedStartToken && current)
        return recordedStartToken === current;
    if (!recordedStartToken && current && recordedAt !== undefined) {
        const currentStartedAt = Date.parse(current);
        if (Number.isFinite(currentStartedAt) && currentStartedAt > recordedAt + 2_000)
            return false;
    }
    return true;
}
