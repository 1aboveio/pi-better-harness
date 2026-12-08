import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { isPrivateRuntimePath } from "./windows-native.ts";
// @ts-expect-error Generated canonical admission identity implementation.
import { readAdmissionStartToken } from "./domain/background-service/process-identity.domain.mjs";

export type ExecutionOwner = { instance: string; pid: number; start: string };
export type SharedBackgroundStage = "before-admission" | "accepted" | "before-result-commit" | "after-stop-file";

export function executionOwnerAbsent(owner: ExecutionOwner | undefined): boolean {
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !owner.start) return false;
  try { process.kill(owner.pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  const current = readAdmissionStartToken(owner.pid);
  return Boolean(current && current !== owner.start);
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

/** Explicit, bounded Embedded capability. Legacy task discovery never traverses this namespace. */
export function openSharedBackground(agentDir: string, instance: string, onStage?: (stage: SharedBackgroundStage) => void) {
  if (!(["darwin", "linux"].includes(process.platform)) || process.env.PI_SUBAGENT_DURABLE_DIR
      || dirname(agentDir) !== realpathSync(tmpdir())) {
    throw new Error("coordination-compatibility: shared Background requires the isolated POSIX Embedded profile");
  }
  requirePrivateDirectory(dirname(agentDir));
  requirePrivateDirectory(agentDir);
  const start = readAdmissionStartToken(process.pid);
  if (!start) throw new Error("coordination-compatibility: cannot verify shared Background host identity");
  const root = join(agentDir, "embedded-shared-background-v1");
  const supervisorDirectory = join(root, "supervisor");
  const identity = createPrivateDirectory(root);
  const supervisorPresent = lstatSync(supervisorDirectory, { throwIfNoEntry: false });
  let supervisorIdentity = supervisorPresent ? requirePrivateDirectory(supervisorDirectory) : undefined;
  const owner: ExecutionOwner = { instance, pid: process.pid, start };
  const shared = { agentDir, root, supervisorDirectory, owner, onStage, activate() {
    this.verify();
    supervisorIdentity ??= createPrivateDirectory(supervisorDirectory);
  }, verify() {
    if (requirePrivateDirectory(root) !== identity || supervisorIdentity && requirePrivateDirectory(supervisorDirectory) !== supervisorIdentity
        || lstatSync(join(root, "server-registration-v1.json"), { throwIfNoEntry: false })) {
      throw new Error("coordination-compatibility: shared Background namespace changed or is registered to a daemon");
    }
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const path = join(root, `operation-coordinator.sqlite${suffix}`);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1 || !isPrivateRuntimePath(path, stat))) {
        throw new Error("coordination-compatibility: shared Background requires private coordinator files");
      }
    }
  } };
  shared.verify();
  const database = join(root, "operation-coordinator.sqlite");
  const existingDatabase = lstatSync(database, { throwIfNoEntry: false });
  if (!existingDatabase?.size && supervisorPresent && readdirSync(supervisorDirectory).length) {
    throw new Error("coordination-compatibility: unexplained shared Supervisor state");
  }
  if (!existingDatabase) {
    try { closeSync(openSync(database, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  return shared;
}

export type SharedBackground = ReturnType<typeof openSharedBackground>;
