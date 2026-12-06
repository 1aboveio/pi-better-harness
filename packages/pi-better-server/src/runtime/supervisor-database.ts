import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { isPrivateRuntimePath } from "./windows-native.ts";

/** These journals contain exact operator scope and owner transcript locations. */
export function openSupervisorDatabase(root: string, name: "decisions" | "recovery") {
  const path = join(root, `supervisor-${name}.sqlite`);
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const file = fstatSync(fd), located = lstatSync(path);
    if (!file.isFile() || !located.isFile() || file.ino !== located.ino || file.dev !== located.dev) throw new Error("Supervisor journal is unavailable.");
    // Earlier decision journals stored only proposal hashes and may have been readable.
    if (name === "decisions" && process.platform !== "win32" && file.uid === process.getuid?.() &&
        !(file.mode & 0o022) && file.mode & 0o077) fchmodSync(fd, 0o600);
    if (!isPrivateRuntimePath(path, fstatSync(fd))) throw new Error("Supervisor journal is not private.");
  } finally { closeSync(fd); }
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  return new DatabaseSync(path);
}
