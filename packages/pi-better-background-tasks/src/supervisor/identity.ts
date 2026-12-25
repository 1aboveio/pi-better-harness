/**
 * Process identity rules for the local supervisor.
 *
 * Signalling a numeric pid is only safe when the process behind it is provably
 * the one this task recorded. A live pid is *not* proof: pids are recycled, and
 * "still alive" would let a stop kill an unrelated process. Two kinds of proof
 * exist here:
 *
 * - **Verified identity**: the recorded start token matches what the OS reports
 *   for that pid right now. Required before the caller signals anything.
 * - **Owned handle**: the runner still holds the `ChildProcess` object it
 *   spawned and the child has not exited. The runner may signal that child
 *   directly without a token, because the handle *is* the identity.
 *
 * When no start token is available (for example a platform or sandbox where
 * `ps` cannot run), identity is `unknown`. Callers must refuse to signal, not
 * guess.
 */

import { processExists } from "../process.ts";
import { readLinuxStartToken, readProcessStartToken } from "../process-identity.ts";
import type { SupervisorClaimRecord } from "./types.ts";

export type ProcessIdentityVerdict = "verified" | "unknown" | "mismatched" | "dead" | "absent";

export function readStartToken(pid: number): string | undefined {
  return readProcessStartToken(pid);
}

/**
 * Decide whether `pid` is provably the recorded process.
 *
 * - `dead` / `absent`: nothing to signal.
 * - `mismatched`: the pid now belongs to a different process; never signal.
 * - `unknown`: alive but unprovable (no recorded or readable start token).
 * - `verified`: safe for the caller to signal.
 */
export function verifyProcessIdentity(
  pid: number | undefined,
  recordedStartToken: string | undefined,
  reader: (pid: number) => string | undefined = readStartToken,
): ProcessIdentityVerdict {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return "absent";
  if (!processExists(pid)) return "dead";
  if (!recordedStartToken) return "unknown";
  const current = reader(pid);
  if (!current) return "unknown";
  return current === recordedStartToken ? "verified" : "mismatched";
}

/**
 * Liveness with the same reader the caller uses for signalling.
 *
 * `processIdentityAlive` in production code always reads the OS token directly.
 * A supervisor instance may be given a different reader (a portability or test
 * seam), and it must not decide "alive" with one identity source and "verified"
 * with another: on a platform where the OS token is readable, a fixture token
 * would otherwise make `inspect` call a live command dead and skip cleanup.
 *
 * With the default reader this is exactly `processIdentityAlive`.
 */
export function identityAlive(
  pid: number | undefined,
  recordedStartToken: string | undefined,
  recordedAt: number | undefined,
  reader: (pid: number) => string | undefined = readStartToken,
): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
  if (!processExists(pid)) return false;
  const current = reader(pid);
  if (recordedStartToken !== undefined && current !== undefined) return recordedStartToken === current;
  if (recordedStartToken === undefined && current !== undefined && recordedAt !== undefined) {
    const startedAt = Date.parse(current);
    if (Number.isFinite(startedAt) && startedAt > recordedAt + 2_000) return false;
  }
  return true;
}

type RunnerIdentity = Pick<SupervisorClaimRecord, "pid" | "pidStartTime" | "linuxStartToken">;

/** Never compare a Linux claim against a different clock when /proc is temporarily unreadable. */
export function verifyRunnerIdentity(claim: RunnerIdentity): ProcessIdentityVerdict {
  if (!claim.linuxStartToken) return verifyProcessIdentity(claim.pid, claim.pidStartTime);
  const current = readLinuxStartToken(claim.pid);
  if (current !== undefined) {
    const [boot, ticks] = claim.linuxStartToken.split(":");
    const [liveBoot, liveTicks] = current.split(":");
    if (boot !== "?" && liveBoot !== "?" && boot !== liveBoot) return "mismatched";
    if (ticks !== "?" && liveTicks !== "?" && ticks !== liveTicks) return "mismatched";
    // A partial match can keep a wait pending, but cannot authorize handoff.
    if (liveTicks !== "?") return current === claim.linuxStartToken && boot !== "?" ? "verified" : "unknown";
  }
  try {
    process.kill(claim.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return "dead";
  }
  return "unknown";
}

export function runnerAlive(claim: SupervisorClaimRecord, reader: (pid: number) => string | undefined): boolean {
  if (!claim.linuxStartToken) return identityAlive(claim.pid, claim.pidStartTime, claim.claimedAt, reader);
  const verdict = verifyRunnerIdentity(claim);
  return verdict === "verified" || verdict === "unknown";
}

/** True when the caller may send signals for this verdict. */
export function identityAllowsSignals(verdict: ProcessIdentityVerdict): boolean {
  return verdict === "verified";
}

/**
 * Whether the process group still has any member.
 *
 * POSIX keeps a group id reserved while the group is non-empty, which is what
 * makes a group-directed SIGKILL after the leader exited addressable at all.
 * Windows has no process groups in libuv; there the tree is removed with
 * `taskkill /T /F` and this reports false.
 */
export function processGroupAlive(pgid: number | undefined): boolean {
  if (pgid === undefined || pgid <= 0 || process.platform === "win32") return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Windows has no POSIX group probe. Older cleanup records used that probe there too. */
export function processGroupExitVerified(pgid: number | undefined, recordedEmpty = false): boolean {
  return process.platform !== "win32" && (recordedEmpty ||
    (pgid !== undefined && Number.isSafeInteger(pgid) && pgid > 0 && !processGroupAlive(pgid)));
}
