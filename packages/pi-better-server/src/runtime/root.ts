import { lstatSync, linkSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { checkWindowsContents, checkWindowsFile, ensureWindowsDirectory, verifiedWindowsTemp } from "./windows-directory.ts";
import { socketPathFor } from "./socket.ts";

export const runtimeAgentStateNames = [
  "catalog-host-admission", "runtime-read-repair", "settings.json", "auth.json", "models.json", "models-store.json",
  ...["operation-coordinator.sqlite", "runtime-log-checkpoints.sqlite", "supervisor-decisions.sqlite"]
    .flatMap(name => [name, name + "-shm", name + "-wal", name + "-journal"]),
];
export const readOnlyRuntimeAgentStateNames = [...runtimeAgentStateNames, "subagent-launch-admission"];
export const runtimeTemporaryNames = ["pi-better-background-tasks", "pi-better-subagents", "pi-better-subagent-workspaces"];
export const runtimeDurablePath = (agentDir: string) => process.env.PI_SUBAGENT_DURABLE_DIR?.trim() || join(agentDir, "subagents");

export function readRuntimeRegistration(agentDir: string, readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8")),
  beforeResolve?: (serverDir: string) => void) {
  const path = join(agentDir, "server-registration-v1.json");
  if (process.platform === "win32") {
    lstatSync(path); // Preserve ENOENT only for an absent registration.
    checkWindowsFile(path);
  }
  const registration = readJson(path) as { version?: number; agentDir?: string; serverDir?: string } | null;
  const invalid = () => new Error(`runtime-unavailable: invalid registration at ${path}; inspect it before retrying`);
  if (registration?.version !== 1 || registration.agentDir !== agentDir || typeof registration.serverDir !== "string"
    || resolve(registration.serverDir) !== registration.serverDir) {
    throw invalid();
  }
  beforeResolve?.(registration.serverDir);
  if (realpathSync(registration.serverDir) !== registration.serverDir) throw invalid();
  if (process.platform === "win32") ensureWindowsDirectory(registration.serverDir, false);
  return { agentDir, serverDir: registration.serverDir };
}

function ensureDirectory(path: string) {
  if (process.platform === "win32") ensureWindowsDirectory(path);
  else mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** A cold daemon may recover tasks from all of these roots. The release cache
 * has its own verification immediately before executable reuse.
 */
export function verifyWindowsRuntimeState({ agentDir, serverDir }: { agentDir: string; serverDir?: string }, prepare = true) {
  if (serverDir !== undefined) checkWindowsContents(serverDir);
  checkWindowsContents(agentDir, prepare ? runtimeAgentStateNames : readOnlyRuntimeAgentStateNames);
  // Windows can supply an 8.3 profile name in TEMP. Use the long name from the
  // verified handle in the daemon and in workers inheriting its environment.
  const temp = verifiedWindowsTemp(tmpdir());
  if (prepare) process.env.TEMP = process.env.TMP = temp;
  for (const path of [...runtimeTemporaryNames.map(name => join(temp, name)), runtimeDurablePath(agentDir)]) {
    if (!prepare && !lstatSync(path, { throwIfNoEntry: false })) continue;
    ensureWindowsDirectory(path, prepare);
    checkWindowsContents(path);
  }
}

function recoverTransport(serverDir: string) {
  if (lstatSync(serverDir, { throwIfNoEntry: false })) return;
  // A removed parent may have been replaced with a symlink since registration.
  let parent = dirname(serverDir);
  while (parent !== dirname(parent) && !lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
  if (realpathSync(parent) !== parent) throw new Error(`runtime-unavailable: registered transport parent changed at ${parent}`);
  ensureDirectory(serverDir);
}

/** Transport selection is durable and independent of installation or package version. */
export function runtimeRoot(agentDir: string, requestedServerDir: string): { agentDir: string; serverDir: string } {
  ensureDirectory(agentDir);
  agentDir = realpathSync(agentDir);
  const path = join(agentDir, "server-registration-v1.json");
  // Only startup may recreate a cleaned-up transport. Keep the registered path
  // even when this caller supplies a different default.
  const read = () => readRuntimeRegistration(agentDir, undefined, recoverTransport);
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
