// Generated from packages/operation-coordinator/src/private-state.ts. Do not edit directly.
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { StoreError } from "./errors.ts";

/** Enrolled stores require a protected, canonical POSIX state directory. */
export function prepareEnrolledPath(path: string): void {
    const uid = process.getuid?.();
    const refuse = () => new StoreError("coordination-compatibility", "Enrolled coordination requires a canonical private POSIX state directory and private regular SQLite files.");
    if (uid === undefined || !isAbsolute(path)) throw refuse();
    const parent = dirname(path);
    const directory = lstatSync(parent, { throwIfNoEntry: false });
    if (!directory?.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0 || realpathSync(parent) !== parent) throw refuse();
    const verifyFile = (file: string) => {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077) !== 0)) throw refuse();
    };
    try { closeSync(openSync(path, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) verifyFile(file);
}
