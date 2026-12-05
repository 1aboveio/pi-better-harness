import { lstatSync, linkSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { checkWindowsContents, checkWindowsFile, ensureWindowsDirectory, verifiedWindowsTemp } from "./windows-directory.ts";
import { socketPathFor } from "./socket.ts";

function ensureDirectory(path: string) {
  if (process.platform === "win32") ensureWindowsDirectory(path);
  else mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** A cold daemon may recover tasks from all of these roots. The release cache
 * has its own verification immediately before executable reuse.
 */
export function verifyWindowsRuntimeState({ agentDir, serverDir }: { agentDir: string; serverDir: string }, prepare = true) {
  checkWindowsContents(serverDir);
  const databases = ["operation-coordinator.sqlite", "runtime-log-checkpoints.sqlite", "supervisor-decisions.sqlite"];
  checkWindowsContents(agentDir, [
    "catalog-host-admission", "subagent-launch-admission", "runtime-read-repair", "settings.json", "auth.json", "models.json", "models-store.json",
    ...databases.flatMap(name => [name, name + "-shm", name + "-wal", name + "-journal"]),
  ]);
  // Windows can supply an 8.3 profile name in TEMP. Use the long name from the
  // verified handle in the daemon and in workers inheriting its environment.
  const temp = verifiedWindowsTemp(tmpdir());
  if (prepare) process.env.TEMP = process.env.TMP = temp;
  for (const name of ["pi-better-background-tasks", "pi-better-subagents", "pi-better-subagent-workspaces"]) {
    const path = join(temp, name);
    if (prepare) ensureWindowsDirectory(path);
    if (lstatSync(path, { throwIfNoEntry: false })) {
      if (!prepare) ensureWindowsDirectory(path, false);
      checkWindowsContents(path);
    }
  }
  const durable = process.env.PI_SUBAGENT_DURABLE_DIR?.trim() || join(agentDir, "subagents");
  if (prepare) ensureWindowsDirectory(durable);
  if (lstatSync(durable, { throwIfNoEntry: false })) {
    if (!prepare) ensureWindowsDirectory(durable, false);
    checkWindowsContents(durable);
  }
}

/** Transport selection is durable and independent of installation or package version. */
export function runtimeRoot(agentDir: string, requestedServerDir: string): { agentDir: string; serverDir: string } {
  ensureDirectory(agentDir);
  agentDir = realpathSync(agentDir);
  const path = join(agentDir, "server-registration-v1.json");
  const read = () => {
    if (process.platform === "win32") {
      lstatSync(path); // Preserve ENOENT only for an absent registration.
      checkWindowsFile(path);
    }
    const registration = JSON.parse(readFileSync(path, "utf8"));
    if (registration.version !== 1 || registration.agentDir !== agentDir || typeof registration.serverDir !== "string"
      || resolve(registration.serverDir) !== registration.serverDir || realpathSync(registration.serverDir) !== registration.serverDir) {
      throw new Error(`runtime-unavailable: invalid registration at ${path}; inspect it before retrying`);
    }
    if (process.platform === "win32") ensureWindowsDirectory(registration.serverDir, false);
    return { agentDir, serverDir: registration.serverDir as string };
  };
  try { return read(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  ensureDirectory(requestedServerDir);
  const serverDir = realpathSync(requestedServerDir);
  socketPathFor(serverDir);
  const proposed = { version: 1, agentDir, serverDir };
  const temporary = `${path}.${randomUUID()}`;
  writeFileSync(temporary, JSON.stringify(proposed), { mode: 0o600, flag: "wx" });
  try {
    try { linkSync(temporary, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally { unlinkSync(temporary); }
  return read();
}
