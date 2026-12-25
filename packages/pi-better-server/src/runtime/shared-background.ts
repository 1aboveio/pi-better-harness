import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isPrivateRuntimePath, windowsExecutionOwnerStatus } from "./windows-native.ts";
import { ensureWindowsDirectory, checkWindowsPrivateChild, checkWindowsContents } from "./windows-directory.ts";
import type { BackgroundRequest, BackgroundRequests } from "../../../operation-coordinator/src/background-requests.ts";
import type { Store } from "../../../operation-coordinator/src/store.ts";
import { ENTITY_BUDGET } from "./work-budget.ts";
import { ExpirySweep } from "./task-expiry.ts";
// @ts-expect-error Generated canonical task fence.
import { SupervisorFenceBusyError, supervisorPaths, withStateFence } from "./domain/background/supervisor/store.mjs";
// @ts-expect-error Generated canonical coordinator.
import { SHARED_BACKGROUND_DATABASE, SHARED_BACKGROUND_DIRECTORY } from "./domain/coordinator/index.mjs";
// @ts-expect-error Generated canonical admission identity implementation.
import { readAdmissionStartToken } from "./domain/background-service/process-identity.domain.mjs";

export type ExecutionOwner = { instance: string; pid: number; start: string };
export type SharedBackgroundStage = "before-admission" | "accepted" | "before-result-commit" | "after-stop-file";
export const RESULT_OBSERVATION_INTERVAL_MS = 1000;

export function missingBackgroundReceipt(request: BackgroundRequest, absent: boolean) {
  const notLaunched = absent && request.state === "accepted";
  const text = notLaunched ? "The original host exited before dispatch."
    : "Accepted Background request has an uncertain outcome; inspect its exact operations before issuing new work.";
  return { content: [{ type: "text", text }], details: { status: notLaunched ? "not_launched" : "outcome_unknown", operations: request.operations } };
}

export function recoverSharedBackgroundReservations(journal: BackgroundRequests, limit: number) {
  if (!journal.hasPending()) return;
  for (const request of journal.sharedUnfinishedReservations(limit)) {
    if (executionOwnerAbsent(request.writerFence)) journal.recoverShared(request, missingBackgroundReceipt(request, true), executionOwnerAbsent);
  }
}

export function executionOwnerAbsent(owner: ExecutionOwner | undefined): boolean {
  return executionOwnerStatus(owner) === "absent";
}

export function executionOwnerStatus(owner: ExecutionOwner | undefined,
    normalizeStart: (token: string) => string = token => token): "verified" | "absent" | "unverified" {
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !owner.start) return "unverified";
  if (process.platform === "win32") return windowsExecutionOwnerStatus(owner.pid, owner.start);
  try { process.kill(owner.pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "absent" : "unverified"; }
  const current = readAdmissionStartToken(owner.pid);
  if (!current) return "unverified";
  return normalizeStart(current) === normalizeStart(owner.start) ? "verified" : "absent";
}

export function withSharedRecoveryFence<T>(directory: string, taskId: string, check: () => T): T | undefined {
  try { return withStateFence(directory, taskId, check, { waitMs: 1 }); }
  catch (error) {
    if (!(error instanceof SupervisorFenceBusyError) || (error as { verdict?: string }).verdict !== "busy") throw error;
  }
}

// Older layouts cannot exclude legacy writers. This hint only coalesces scans
// among upgraded peers. It never authorizes inspection or publication.
const discoveryScope = "background-result-discovery-v1";
const discoveryLifetime = 5 * RESULT_OBSERVATION_INTERVAL_MS;

export function peerScanningResults(shared: SharedBackground, store: Store) {
  const claim = store.readDiscoveryClaim(discoveryScope);
  if (!claim || claim.hostId === shared.owner.instance) return false;
  const age = Date.now() - claim.updatedAt;
  return age >= 0 && age < discoveryLifetime;
}

function scansResults(shared: SharedBackground, store: Store) {
  const current = store.readDiscoveryClaim(discoveryScope);
  const hostId = shared.owner.instance;
  if (current) {
    const age = Date.now() - current.updatedAt;
    if (age >= 0 && age < discoveryLifetime) {
      if (current.hostId !== hostId) return false;
      if (age < discoveryLifetime - RESULT_OBSERVATION_INTERVAL_MS) return true;
    }
  }
  return !!store.tryClaimDiscovery({ scope: discoveryScope, hostId, token: randomUUID(), expected: current });
}

// A running coordinator row can outlive all its runner files. Opening the
// state fence would recreate the task directory. Retry read-only so a late
// launch is still discoverable, and never infer a result from its absence.
const missingLaunches = new WeakMap<SharedBackground, Map<string, number>>();
export function hasRecoveryLaunch(shared: SharedBackground, taskId: string) {
  let missing = missingLaunches.get(shared);
  const now = Date.now();
  const retry = missing?.get(taskId);
  if (retry && retry > now && retry <= now + 30_000) return false;
  if (lstatSync(supervisorPaths(shared.supervisorDirectory, taskId).launch, { throwIfNoEntry: false })) {
    missing?.delete(taskId);
    return true;
  }
  if (!missing) missingLaunches.set(shared, missing = new Map());
  if (missing.size >= ENTITY_BUDGET * 4) missing.delete(missing.keys().next().value!);
  missing.set(taskId, now + 30_000);
  return false;
}

export function sharedResultSupervisionPage(shared: SharedBackground, store: Store, journal: BackgroundRequests,
    after: number | string, alreadyTracking?: (operationId: string) => boolean) {
  if (!journal.hasSharedRecoveryWork() || !scansResults(shared, store)) return { eligible: [], next: 0, scanning: false };
  for (const op of shared.expiry.due(store, true, shared.log)) shared.expiry.run(store, op, shared.log, shared.supervisorDirectory);
  const page = store.activeResultSupervisionPage(ENTITY_BUDGET, after);
  const absentByOwner = new Map<string, boolean>();
  const eligible = page.grants.filter(({ grant, taskId }) => {
    if (alreadyTracking?.(grant.operationId)) return false;
    if (grant.epoch === shared.owner.instance && grant.hostId === `server:${shared.owner.instance}`) return true;
    if (grant.directory !== shared.supervisorDirectory || grant.capability?.adapter !== "background-results-v1"
        || !grant.capability.captured || !grant.capability.current) return false;
    if (!hasRecoveryLaunch(shared, taskId)) return false;
    const owner = journal.executionOwner(grant.operationId);
    if (!owner || grant.epoch !== owner.instance || grant.hostId !== `server:${owner.instance}`) return false;
    const key = JSON.stringify([owner.pid, owner.start]);
    if (!absentByOwner.has(key)) absentByOwner.set(key, executionOwnerAbsent(owner));
    return absentByOwner.get(key)!;
  }).map(({ grant }) => grant);
  return { eligible, next: page.next, scanning: true };
}

export function sharedDirectoryIdentity(path: string, description = "shared Background requires private canonical directories", allowMissing = false) {
  const stat = allowMissing ? lstatSync(path, { bigint: true, throwIfNoEntry: false }) : lstatSync(path, { bigint: true });
  if (!stat) return undefined;
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o077n) !== 0n || realpathSync(path) !== path))) {
    throw new Error(`coordination-compatibility: ${description}`);
  }
  if (process.platform === "win32") checkWindowsPrivateChild(path, true);
  return `${stat.dev}:${stat.ino}`;
}

function createPrivateDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return sharedDirectoryIdentity(path);
}

/** Legacy task discovery never traverses this namespace. */
export function openSharedBackground(agentDir: string, instance: string, onStage?: (stage: SharedBackgroundStage) => void,
    log: (message: string) => void = () => {}) {
  const windows = process.platform === "win32" && process.arch === "x64";
  if (!windows && process.platform !== "darwin" && process.platform !== "linux") {
    throw Object.assign(new Error("Shared Embedded Background requires macOS, Linux, or Windows x64"), { code: "EMBEDDED_UNSUPPORTED" });
  }
  if (process.env.PI_SUBAGENT_DURABLE_DIR) throw new Error("coordination-compatibility: shared Background cannot use a custom durable directory");
  const agent = lstatSync(agentDir);
  if (!agent.isDirectory() || (!windows && (agent.uid !== process.getuid?.() || (agent.mode & 0o022) || realpathSync(agentDir) !== agentDir))) {
    throw new Error("coordination-compatibility: shared Background requires a canonical agent directory protected from other writers");
  }
  const start = readAdmissionStartToken(process.pid);
  if (!start) throw new Error("coordination-compatibility: cannot verify shared Background host identity");
  const root = join(agentDir, SHARED_BACKGROUND_DIRECTORY);
  const database = join(root, SHARED_BACKGROUND_DATABASE);
  const supervisorDirectory = join(root, "supervisor");
  if (windows) {
    ensureWindowsDirectory(agentDir, false);
    ensureWindowsDirectory(root);
    checkWindowsContents(root, undefined, undefined, true);
  }
  const identity = windows ? sharedDirectoryIdentity(root) : createPrivateDirectory(root);
  const supervisorPresent = lstatSync(supervisorDirectory, { throwIfNoEntry: false });
  let supervisorIdentity = supervisorPresent ? sharedDirectoryIdentity(supervisorDirectory) : undefined;
  const owner: ExecutionOwner = { instance, pid: process.pid, start };
  const shared = { agentDir, root, database, supervisorDirectory, owner, onStage, log, expiry: new ExpirySweep(), activate() {
    this.verify();
    supervisorIdentity ??= createPrivateDirectory(supervisorDirectory);
  }, verify() {
    if (sharedDirectoryIdentity(root) !== identity || supervisorIdentity && sharedDirectoryIdentity(supervisorDirectory) !== supervisorIdentity
        || lstatSync(join(root, "server-registration-v1.json"), { throwIfNoEntry: false })) {
      throw new Error("coordination-compatibility: shared Background namespace changed or is registered to a daemon");
    }
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const path = database + suffix;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1 || (!windows && !isPrivateRuntimePath(path, stat)))) {
        throw new Error("coordination-compatibility: shared Background requires private coordinator files");
      }
      if (windows && stat) checkWindowsPrivateChild(path, false, suffix !== "");
    }
  } };
  shared.verify();
  return shared;
}

export type SharedBackground = ReturnType<typeof openSharedBackground>;
