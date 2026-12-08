// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/private-state.ts. Do not edit directly.
// Generated from packages/operation-coordinator/src/private-state.ts. Do not edit directly.
import { closeSync, lstatSync, opendirSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { databaseSync } from "./sqlite.domain.mjs";
import { StoreError } from "./errors.domain.mjs";
import { checkWindowsSharedDirectory, checkWindowsSharedFile } from "./windows-shared-state.domain.mjs";
/** Enrolled stores require a protected, canonical POSIX state directory. */
export function prepareEnrolledPath(path) {
    const uid = process.getuid?.();
    const refuse = () => new StoreError("coordination-compatibility", "Enrolled coordination requires a canonical private POSIX state directory and private regular SQLite files.");
    if (uid === undefined || !isAbsolute(path))
        throw refuse();
    const parent = dirname(path);
    const directory = lstatSync(parent, { throwIfNoEntry: false });
    if (!directory?.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0 || realpathSync(parent) !== parent)
        throw refuse();
    const verifyFile = (file) => {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077) !== 0))
            throw refuse();
    };
    try {
        closeSync(openSync(path, "wx", 0o600));
    }
    catch (error) {
        if (error.code !== "EEXIST")
            throw error;
    }
    for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`])
        verifyFile(file);
}
export const SHARED_BACKGROUND_DIRECTORY = "embedded-shared-background-v1";
export const SHARED_BACKGROUND_DATABASE = "shared-background.sqlite";
export function assertSharedBackgroundSupervisorState(path, initializing) {
    const supervisor = join(dirname(path), "supervisor");
    const stat = lstatSync(supervisor, { throwIfNoEntry: false });
    if (!stat)
        return;
    if (!stat.isDirectory() || (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) {
        throw new StoreError("coordination-compatibility", "Shared Background requires a private Supervisor directory. Records are left in place.");
    }
    if (process.platform === "win32")
        checkWindowsSharedDirectory(supervisor);
    if (!initializing)
        return;
    const directory = opendirSync(supervisor);
    try {
        if (directory.readSync())
            throw new StoreError("coordination-compatibility", "Uninitialized coordinator has unexplained shared Supervisor state. Records are left in place.");
    }
    finally {
        directory.closeSync();
    }
}
/** The ordinary coordinator name must remain unavailable to shared execution. */
export function prepareSharedBackgroundPath(path) {
    const root = dirname(path);
    const uid = process.getuid?.();
    const windows = process.platform === "win32" && process.arch === "x64";
    const posix = uid !== undefined && (process.platform === "darwin" || process.platform === "linux");
    const refuse = () => new StoreError("coordination-compatibility", "Shared Background requires its reserved database in a canonical private namespace. Records are left in place.");
    if ((!windows && !posix)
        || !isAbsolute(path) || basename(root) !== SHARED_BACKGROUND_DIRECTORY || path !== join(root, SHARED_BACKGROUND_DATABASE))
        throw refuse();
    for (const directory of [dirname(root), root]) {
        const stat = lstatSync(directory, { throwIfNoEntry: false });
        if (!stat?.isDirectory())
            throw refuse();
        if (windows)
            checkWindowsSharedDirectory(directory);
        else if (stat.uid !== uid || (stat.mode & (directory === root ? 0o077 : 0o022)) !== 0 || realpathSync(directory) !== directory)
            throw refuse();
    }
    if (!databaseSync())
        throw new StoreError("sqlite-unavailable", "Shared Background requires node:sqlite.");
    if (lstatSync(join(root, "server-registration-v1.json"), { throwIfNoEntry: false }))
        throw refuse();
    const existing = lstatSync(path, { throwIfNoEntry: false });
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        // Preserve data from the earlier pilot and any legacy state at its old filename.
        if (lstatSync(join(root, `operation-coordinator.sqlite${suffix}`), { throwIfNoEntry: false }))
            throw refuse();
        const stat = lstatSync(path + suffix, { throwIfNoEntry: false });
        if (!stat)
            continue;
        if (!stat.isFile() || stat.nlink !== 1 || (suffix && !existing && !lstatSync(path, { throwIfNoEntry: false })))
            throw refuse();
        if (windows)
            checkWindowsSharedFile(path + suffix);
        else if (stat.uid !== uid || (stat.mode & 0o077) !== 0)
            throw refuse();
    }
    assertSharedBackgroundSupervisorState(path, !existing);
    if (!existing) {
        try {
            closeSync(openSync(path, "wx", 0o600));
        }
        catch (error) {
            if (error.code !== "EEXIST")
                throw error;
        }
        if (windows)
            checkWindowsSharedFile(path);
    }
}
