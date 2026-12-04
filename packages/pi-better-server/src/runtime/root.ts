import { lstatSync, linkSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { isPrivateRuntimePath } from "./windows-native.ts";
import { socketPathFor } from "./socket.ts";

function checkWindowsStateDirectory(directory: string): void {
  if (process.platform !== "win32") return;
  const profile = realpathSync(userInfo().homedir);
  const path = resolve(directory), within = relative(profile, path);
  if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw new Error("Windows managed state must be in a private directory inside the user profile");
  }
  for (let ancestor = path; ancestor.toLowerCase() !== profile.toLowerCase(); ancestor = dirname(ancestor)) {
    const stat = lstatSync(ancestor);
    if (!stat.isDirectory() || !isPrivateRuntimePath(ancestor, stat)) throw new Error(`Unsafe Windows managed state directory: ${ancestor}`);
  }
}

/** Transport selection is durable and independent of installation or package version. */
export function runtimeRoot(agentDir: string, requestedServerDir: string): { agentDir: string; serverDir: string } {
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  checkWindowsStateDirectory(agentDir);
  agentDir = realpathSync(agentDir);
  const path = join(agentDir, "server-registration-v1.json");
  const read = () => {
    const registration = JSON.parse(readFileSync(path, "utf8"));
    if (registration.version !== 1 || registration.agentDir !== agentDir || typeof registration.serverDir !== "string"
      || resolve(registration.serverDir) !== registration.serverDir || realpathSync(registration.serverDir) !== registration.serverDir) {
      throw new Error(`runtime-unavailable: invalid registration at ${path}; inspect it before retrying`);
    }
    checkWindowsStateDirectory(registration.serverDir);
    return { agentDir, serverDir: registration.serverDir as string };
  };
  try { return read(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  mkdirSync(requestedServerDir, { recursive: true, mode: 0o700 });
  checkWindowsStateDirectory(requestedServerDir);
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
