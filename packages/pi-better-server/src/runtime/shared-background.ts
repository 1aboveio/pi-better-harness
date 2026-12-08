import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { isPrivateRuntimePath } from "./windows-native.ts";
// @ts-expect-error Generated canonical admission identity implementation.
import { readAdmissionStartToken } from "./domain/background-service/process-identity.domain.mjs";

export type ExecutionOwner = { instance: string; pid: number; start: string };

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

/** Explicit, bounded Embedded capability. Legacy task discovery never traverses this namespace. */
export function openSharedBackground(agentDir: string, instance: string) {
  if (!(["darwin", "linux"].includes(process.platform)) || process.env.PI_SUBAGENT_DURABLE_DIR
      || dirname(agentDir) !== realpathSync(tmpdir())) {
    throw new Error("coordination-compatibility: shared Background requires the isolated POSIX Embedded profile");
  }
  requirePrivateDirectory(dirname(agentDir));
  requirePrivateDirectory(agentDir);
  const root = join(agentDir, "embedded-shared-background-v1");
  const supervisorDirectory = join(root, "supervisor");
  for (const path of [root, supervisorDirectory]) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    requirePrivateDirectory(path);
  }
  const identity = requirePrivateDirectory(root), supervisorIdentity = requirePrivateDirectory(supervisorDirectory);
  const start = readAdmissionStartToken(process.pid);
  if (!start) throw new Error("coordination-compatibility: cannot verify shared Background host identity");
  const owner: ExecutionOwner = { instance, pid: process.pid, start };
  return { agentDir, root, supervisorDirectory, owner, verify() {
    if (requirePrivateDirectory(root) !== identity || requirePrivateDirectory(supervisorDirectory) !== supervisorIdentity
        || lstatSync(join(root, "server-registration-v1.json"), { throwIfNoEntry: false })) {
      throw new Error("coordination-compatibility: shared Background namespace changed or is registered to a daemon");
    }
  } };
}

export type SharedBackground = ReturnType<typeof openSharedBackground>;
