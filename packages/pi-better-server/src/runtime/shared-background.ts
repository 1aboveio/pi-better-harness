import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isPrivateRuntimePath } from "./windows-native.ts";
import type { BackgroundRequest, BackgroundRequests } from "../../../operation-coordinator/src/background-requests.ts";
// @ts-expect-error Generated canonical coordinator.
import { SHARED_BACKGROUND_DATABASE, SHARED_BACKGROUND_DIRECTORY } from "./domain/coordinator/index.mjs";
// @ts-expect-error Generated canonical admission identity implementation.
import { readAdmissionStartToken } from "./domain/background-service/process-identity.domain.mjs";

export type ExecutionOwner = { instance: string; pid: number; start: string };
export type SharedBackgroundStage = "before-admission" | "accepted" | "before-result-commit" | "after-stop-file";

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
