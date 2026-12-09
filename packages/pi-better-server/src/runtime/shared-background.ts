import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isPrivateRuntimePath } from "./windows-native.ts";
import type { BackgroundRequest, BackgroundRequests } from "../../../operation-coordinator/src/background-requests.ts";
import type { Store } from "../../../operation-coordinator/src/store.ts";
import { ENTITY_BUDGET } from "./work-budget.ts";
// @ts-expect-error Generated canonical task fence.
import { SupervisorFenceBusyError, supervisorPaths, withStateFence, writeTextAtomic } from "./domain/background/supervisor/store.mjs";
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

export function executionOwnerStatus(owner: ExecutionOwner | undefined): "verified" | "absent" | "unverified" {
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !owner.start) return "unverified";
  try { process.kill(owner.pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "absent" : "unverified"; }
  const current = readAdmissionStartToken(owner.pid);
  if (!current) return "unverified";
  return current === owner.start ? "verified" : "absent";
}

// A live owner's recheck is shared across peers. An absent owner found during
// discovery leaves the fence available for the supervisor's own verification.
export function sharedRecoveryCheck(directory: string, taskId: string, ownerAbsent: () => boolean, discovering = false) {
  const path = join(supervisorPaths(directory, taskId).dir, "result-observation-v1");
  const pending = () => {
    const now = Date.now();
    let deadline: number;
    try { deadline = Number(readFileSync(path, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    return deadline > now && deadline <= now + RESULT_OBSERVATION_INTERVAL_MS ? { due: deadline, absent: false } : undefined;
  };
  const deferred = pending();
  if (deferred) return deferred;
  try {
    return withStateFence(directory, taskId, () => {
      const deferred = pending();
      if (deferred) return deferred;
      const absent = ownerAbsent();
      const due = Date.now() + RESULT_OBSERVATION_INTERVAL_MS;
      if (!discovering || !absent) writeTextAtomic(path, String(due));
      return { due, absent };
    }, { waitMs: 1 }) as { due: number; absent: boolean };
  } catch (error) {
    if (!(error instanceof SupervisorFenceBusyError) || (error as { verdict?: string }).verdict !== "busy") throw error;
    return { due: Date.now() + RESULT_OBSERVATION_INTERVAL_MS, absent: false };
  }
}

export function sharedResultSupervisionPage(shared: SharedBackground, store: Store, journal: BackgroundRequests,
    after: number, alreadyTracking?: (operationId: string) => boolean) {
  const page = store.activeResultSupervisionPage(ENTITY_BUDGET, after);
  const absentByOwner = new Map<string, boolean>();
  const eligible = page.grants.filter(({ grant, taskId }) => {
    if (alreadyTracking?.(grant.operationId)) return false;
    if (grant.epoch === shared.owner.instance && grant.hostId === `server:${shared.owner.instance}`) return true;
    if (grant.directory !== shared.supervisorDirectory || grant.capability?.adapter !== "background-results-v1"
        || !grant.capability.captured || !grant.capability.current) return false;
    const owner = journal.executionOwner(grant.operationId);
    if (!owner || grant.epoch !== owner.instance) return false;
    const key = JSON.stringify([owner.pid, owner.start]);
    return sharedRecoveryCheck(grant.directory, taskId, () => {
      if (!absentByOwner.has(key)) absentByOwner.set(key, executionOwnerAbsent(owner));
      return absentByOwner.get(key)!;
    }, true).absent;
  }).map(({ grant }) => grant);
  return { eligible, next: page.next };
}

function requirePrivateDirectory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || !isPrivateRuntimePath(path, stat) || realpathSync(path) !== path) {
    throw new Error("coordination-compatibility: shared Background requires private canonical directories");
  }
  return `${stat.dev}:${stat.ino}`;
}

function createPrivateDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return requirePrivateDirectory(path);
}

/** Legacy task discovery never traverses this namespace. */
export function openSharedBackground(agentDir: string, instance: string, onStage?: (stage: SharedBackgroundStage) => void) {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw Object.assign(new Error("Shared Embedded Background requires macOS or Linux"), { code: "EMBEDDED_UNSUPPORTED" });
  }
  if (process.env.PI_SUBAGENT_DURABLE_DIR) throw new Error("coordination-compatibility: shared Background cannot use a custom durable directory");
  const agent = lstatSync(agentDir);
  if (!agent.isDirectory() || agent.uid !== process.getuid?.() || (agent.mode & 0o022) || realpathSync(agentDir) !== agentDir) {
    throw new Error("coordination-compatibility: shared Background requires a canonical agent directory protected from other writers");
  }
  const start = readAdmissionStartToken(process.pid);
  if (!start) throw new Error("coordination-compatibility: cannot verify shared Background host identity");
  const root = join(agentDir, SHARED_BACKGROUND_DIRECTORY);
  const database = join(root, SHARED_BACKGROUND_DATABASE);
  const supervisorDirectory = join(root, "supervisor");
  const identity = createPrivateDirectory(root);
  const supervisorPresent = lstatSync(supervisorDirectory, { throwIfNoEntry: false });
  let supervisorIdentity = supervisorPresent ? requirePrivateDirectory(supervisorDirectory) : undefined;
  const owner: ExecutionOwner = { instance, pid: process.pid, start };
  const shared = { agentDir, root, database, supervisorDirectory, owner, onStage, activate() {
    this.verify();
    supervisorIdentity ??= createPrivateDirectory(supervisorDirectory);
  }, verify() {
    if (requirePrivateDirectory(root) !== identity || supervisorIdentity && requirePrivateDirectory(supervisorDirectory) !== supervisorIdentity
        || lstatSync(join(root, "server-registration-v1.json"), { throwIfNoEntry: false })) {
      throw new Error("coordination-compatibility: shared Background namespace changed or is registered to a daemon");
    }
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const path = database + suffix;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1 || !isPrivateRuntimePath(path, stat))) {
        throw new Error("coordination-compatibility: shared Background requires private coordinator files");
      }
    }
  } };
  shared.verify();
  return shared;
}

export type SharedBackground = ReturnType<typeof openSharedBackground>;
