// Generated canonical coordinator. Do not edit directly.
import { closeSync, lstatSync, opendirSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { databaseSync } from "./sqlite.mjs";
import { StoreError } from "./errors.mjs";
import { windowsSharedState } from "./windows-shared-state.mjs";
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
/** Only called while initializing the SQLite schema under its writer lock. */
export function freshSharedObservationNamespace(path) {
    const databaseFiles = ["", "-wal", "-shm", "-journal"].map(suffix => basename(path) + suffix);
    const directory = opendirSync(dirname(path));
    try {
        for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
            if (!databaseFiles.includes(entry.name))
                return false;
        }
        return true;
    }
    finally {
        directory.closeSync();
    }
}
export function assertSharedBackgroundSupervisorState(path, initializing) {
    const supervisor = join(dirname(path), "supervisor");
    const stat = lstatSync(supervisor, { throwIfNoEntry: false });
    if (!stat)
        return;
    if (!stat.isDirectory() || (!windowsSharedState && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) {
        throw new StoreError("coordination-compatibility", "Shared Background requires a private Supervisor directory. Records are left in place.");
    }
    windowsSharedState?.checkChild(supervisor, true);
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
    const refuse = () => new StoreError("coordination-compatibility", `Shared Background requires its reserved database in a canonical private ${windowsSharedState ? "Windows NTFS" : "POSIX"} namespace. Records are left in place.`);
    if ((!windowsSharedState && (uid === undefined || (process.platform !== "darwin" && process.platform !== "linux")))
        || !isAbsolute(path) || basename(root) !== SHARED_BACKGROUND_DIRECTORY || path !== join(root, SHARED_BACKGROUND_DATABASE))
        throw refuse();
    if (windowsSharedState) {
        windowsSharedState.ensureDirectory(dirname(root), false);
        windowsSharedState.checkChild(root, true);
    }
    else
        for (const directory of [dirname(root), root]) {
            const stat = lstatSync(directory, { throwIfNoEntry: false });
            if (!stat?.isDirectory() || stat.uid !== uid || (stat.mode & (directory === root ? 0o077 : 0o022)) !== 0 || realpathSync(directory) !== directory)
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
        if (stat && (!stat.isFile() || stat.nlink !== 1 || (!windowsSharedState && (stat.uid !== uid || (stat.mode & 0o077) !== 0))
            || (suffix && !existing && !lstatSync(path, { throwIfNoEntry: false }))))
            throw refuse();
        if (stat)
            windowsSharedState?.checkChild(path + suffix, false, suffix !== "");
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
        if (windowsSharedState) {
            const created = lstatSync(path);
            if (!created.isFile() || created.nlink !== 1)
                throw refuse();
            windowsSharedState.checkChild(path, false);
        }
    }
}
