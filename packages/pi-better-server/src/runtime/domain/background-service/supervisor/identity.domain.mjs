// Generated fixed launch domain from packages/pi-better-background-tasks/src/supervisor/identity.ts. Do not edit directly.
import { processExists } from "../process.domain.mjs";
import { readLinuxStartToken, readProcessStartToken } from "../process-identity.domain.mjs";
export function readStartToken(pid) {
    return readProcessStartToken(pid);
}
export function verifyProcessIdentity(pid, recordedStartToken, reader = readStartToken) {
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0)
        return "absent";
    if (!processExists(pid))
        return "dead";
    if (!recordedStartToken)
        return "unknown";
    const current = reader(pid);
    if (!current)
        return "unknown";
    return current === recordedStartToken ? "verified" : "mismatched";
}
export function identityAlive(pid, recordedStartToken, recordedAt, reader = readStartToken) {
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0)
        return false;
    if (!processExists(pid))
        return false;
    const current = reader(pid);
    if (recordedStartToken !== undefined && current !== undefined)
        return recordedStartToken === current;
    if (recordedStartToken === undefined && current !== undefined && recordedAt !== undefined) {
        const startedAt = Date.parse(current);
        if (Number.isFinite(startedAt) && startedAt > recordedAt + 2_000)
            return false;
    }
    return true;
}
export function verifyRunnerIdentity(claim) {
    if (!claim.linuxStartToken)
        return verifyProcessIdentity(claim.pid, claim.pidStartTime);
    const current = readLinuxStartToken(claim.pid);
    if (current !== undefined) {
        const [boot, ticks] = claim.linuxStartToken.split(":");
        const [liveBoot, liveTicks] = current.split(":");
        if (boot !== "?" && liveBoot !== "?" && boot !== liveBoot)
            return "mismatched";
        if (ticks !== "?" && liveTicks !== "?" && ticks !== liveTicks)
            return "mismatched";
        if (liveTicks !== "?")
            return current === claim.linuxStartToken && boot !== "?" ? "verified" : "unknown";
    }
    try {
        process.kill(claim.pid, 0);
    }
    catch (error) {
        if (error.code === "ESRCH")
            return "dead";
    }
    return "unknown";
}
export function runnerAlive(claim, reader) {
    if (!claim.linuxStartToken)
        return identityAlive(claim.pid, claim.pidStartTime, claim.claimedAt, reader);
    const verdict = verifyRunnerIdentity(claim);
    return verdict === "verified" || verdict === "unknown";
}
export function identityAllowsSignals(verdict) {
    return verdict === "verified";
}
export function processGroupAlive(pgid) {
    if (pgid === undefined || pgid <= 0 || process.platform === "win32")
        return false;
    try {
        process.kill(-pgid, 0);
        return true;
    }
    catch (error) {
        return error.code !== "ESRCH";
    }
}
export function processGroupExitVerified(pgid, recordedEmpty = false) {
    return process.platform !== "win32" && (recordedEmpty ||
        (pgid !== undefined && Number.isSafeInteger(pgid) && pgid > 0 && !processGroupAlive(pgid)));
}
