// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/background-retention-evidence.ts. Do not edit directly.
// Generated from packages/operation-coordinator/src/background-retention-evidence.ts. Do not edit directly.
import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { getRow, getRows, run } from "./sqlite.domain.mjs";
export const BACKGROUND_RETENTION_TABLE = "background_history_retention";
const PATHS = "background_history_retention_paths";
const PATH_KEYS = "background_retention_path_keys_v2";
function pathKey(path) {
    return process.platform === "win32" ? path.toLowerCase() : path;
}
/** Resolve existing aliases and follow dangling aliases to a removed file. */
function physicalPath(path, links = 0) {
    try {
        const existing = realpathSync.native(path);
        return { path: existing, existing, verified: true };
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
    }
    const parent = dirname(path);
    if (parent === path)
        return { path, existing: null, verified: false };
    if (links >= 40)
        throw new Error("Evidence path has too many symbolic links");
    let target;
    try {
        target = readlinkSync(path);
    }
    catch (error) {
        if (!["ENOENT", "EINVAL", "UNKNOWN"].includes(error.code ?? ""))
            throw error;
        const resolved = physicalPath(parent, links);
        return { ...resolved, path: join(resolved.path, basename(path)), verified: false };
    }
    // A relative link target is interpreted from its physical containing directory.
    const resolved = physicalPath(isAbsolute(target) ? target : `${physicalPath(parent, links).path}/${target}`, links + 1);
    return { ...resolved, verified: false };
}
function addPathKeys(paths, resolved) {
    paths.add(resolved.path);
    if (resolved.verified || !resolved.existing)
        return;
    const missing = relative(resolved.existing, resolved.path);
    if (missing && !isAbsolute(missing) && missing !== ".." && !missing.startsWith(`..${sep}`)) {
        paths.add(join(resolved.existing, missing.toLowerCase()));
    }
}
function unresolvedPath(error) {
    const code = error.code;
    return code === "ELOOP" || code === "ENOTDIR";
}
function evidencePaths(ref) {
    const resolved = physicalPath(ref);
    // A symlink followed by `..` can make the lexical path name a different file.
    if (resolved.verified)
        return new Set([resolved.path]);
    const lexical = normalize(ref);
    const paths = new Set([lexical]);
    addPathKeys(paths, resolved);
    if (lexical !== ref && lexical !== resolved.path) {
        // The lexical candidate can have a different existing ancestor. Resolve it
        // separately so case fallback never folds either candidate's verified prefix.
        try {
            addPathKeys(paths, physicalPath(lexical));
        }
        catch (error) {
            if (!unresolvedPath(error))
                throw error;
        }
    }
    return paths;
}
/** Resolve each active path at most once for this preview or deletion check. */
export function pinnedArtifactPaths(ctx) {
    let pinned;
    return paths => {
        if (!pinned) {
            const resolved = new Set();
            for (const row of getRows(ctx, "SELECT DISTINCT ref FROM evidence_pins WHERE released_at IS NULL")) {
                const ref = row.ref;
                if (typeof ref !== "string" || !isAbsolute(ref))
                    continue;
                try {
                    for (const path of evidencePaths(ref))
                        resolved.add(pathKey(path));
                }
                catch (error) {
                    if (!unresolvedPath(error))
                        throw error;
                    resolved.add(pathKey(normalize(ref)));
                }
            }
            pinned = resolved;
        }
        const active = pinned;
        return paths.some(path => active.has(pathKey(normalize(path))));
    };
}
export function registerEvidencePathKeys(db) {
    db.function?.(PATH_KEYS, evidencePathKeys);
}
function evidencePathKeys(ref) {
    if (typeof ref !== "string" || !isAbsolute(ref))
        return null;
    const paths = evidencePaths(ref);
    const directories = new Set();
    for (const path of paths) {
        for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent))
            directories.add(parent);
    }
    // Draft reservations made before paths were persisted cannot be recovered
    // safely after deletion. Keep their original task-ID fence.
    const legacy = new Set();
    const registry = /(?:^|\/)pi-better-background-tasks[^/]*\/supervisor\/(?:tasks\/(bgs_[0-9a-f]{20})(?:\/|$)|observed\/(bgs_[0-9a-f]{20})\.json$)/;
    for (const path of paths) {
        const match = registry.exec(path.replaceAll(sep, "/").toLowerCase());
        if (match)
            legacy.add(match[1] ?? match[2]);
    }
    return JSON.stringify({ paths: [...paths], directories: [...directories], legacy: [...legacy] });
}
function fenced(ref) {
    return `CASE WHEN EXISTS (SELECT 1 FROM ${BACKGROUND_RETENTION_TABLE}) THEN EXISTS (
        WITH keys(value) AS MATERIALIZED (SELECT ${PATH_KEYS}(${ref}))
        SELECT 1 FROM keys, json_each(keys.value, '$.paths') k JOIN ${PATHS} p ON p.path_key=k.value
        UNION ALL
        SELECT 1 FROM keys, json_each(keys.value, '$.directories') k JOIN ${PATHS} p ON p.path_key=k.value WHERE p.subtree=1
        UNION ALL
        SELECT 1 FROM keys, json_each(keys.value, '$.legacy') k JOIN ${BACKGROUND_RETENTION_TABLE} f ON f.task_id=k.value
        WHERE NOT EXISTS (SELECT 1 FROM ${PATHS} WHERE operation_id=f.operation_id)
    ) ELSE 0 END`;
}
export function recordRetainedPaths(ctx, operationId, paths) {
    run(ctx, `INSERT INTO ${PATHS} (path_key, operation_id, subtree) VALUES (?,?,1),(?,?,0)`, paths.taskDirectory, operationId, paths.sidecar, operationId);
}
/** Fence both Coordinator publication and direct SQLite pin and evidence writes. */
export function installEvidencePathFence(ctx) {
    if (getRow(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", PATHS))
        return;
    ctx.db.exec(`CREATE TABLE ${PATHS} (
        path_key TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES ${BACKGROUND_RETENTION_TABLE}(operation_id),
        subtree INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX background_retention_paths_operation ON ${PATHS}(operation_id);
    CREATE TRIGGER background_retention_path_reservation_insert BEFORE INSERT ON ${BACKGROUND_RETENTION_TABLE}
        WHEN ${PATH_KEYS}('') IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'background-history-retention: unqualified reservation writer'); END;`);
    for (const table of ["evidence_pins", "operation_evidence"])
        for (const event of ["INSERT", table === "evidence_pins" ? "UPDATE OF ref, released_at" : "UPDATE OF ref"]) {
            const active = table === "evidence_pins" ? "NEW.released_at IS NULL AND " : "";
            const name = `background_retention_path_${table}_${event === "INSERT" ? "insert" : "update"}`;
            ctx.db.exec(`DROP TRIGGER IF EXISTS ${name};
            CREATE TRIGGER ${name} BEFORE ${event} ON ${table}
            WHEN ${active}${fenced("NEW.ref")}
            BEGIN SELECT RAISE(ABORT, 'background-history-retention: evidence path is fenced'); END`);
        }
}
