// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-operation-coordinator/src/background-retention-evidence.ts. Do not edit directly.
// Generated from packages/operation-coordinator/src/background-retention-evidence.ts. Do not edit directly.
import { readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { getRow, getRows } from "./sqlite.domain.mjs";
export const BACKGROUND_RETENTION_TABLE = "background_history_retention";
function pathKey(path) {
    return process.platform === "win32" ? path.toLowerCase() : path;
}
/** Resolve existing aliases and follow dangling aliases to a removed file. */
function physicalPath(path, links = 0) {
    try {
        const existing = realpathSync.native(path);
        return { path: existing, existing };
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
    }
    const parent = dirname(path);
    if (parent === path)
        return { path, existing: null };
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
        return { ...resolved, path: join(resolved.path, basename(path)) };
    }
    // A relative link target is interpreted from its physical containing directory.
    return physicalPath(isAbsolute(target) ? target : `${physicalPath(parent, links).path}/${target}`, links + 1);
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
                resolved.add(pathKey(normalize(ref)));
                try {
                    resolved.add(pathKey(physicalPath(ref).path));
                }
                catch (error) {
                    // Unresolvable aliases make physical ownership of a pin uncertain.
                    if (!["ELOOP", "ENOTDIR"].includes(error.code ?? ""))
                        throw error;
                }
            }
            pinned = resolved;
        }
        const active = pinned;
        return paths.some(path => active.has(pathKey(normalize(path))));
    };
}
const registry = /(?:^|\/)pi-better-background-tasks(?:-vitest-\d+)?\/supervisor\/(?:tasks\/(bgs_[0-9a-f]{20})\/|observed\/(bgs_[0-9a-f]{20})\.json$)/;
/** Must run in the same write transaction that publishes the evidence or pin. */
export function assertEvidencePathAvailable(ctx, ref) {
    if (!isAbsolute(ref) || !getRow(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", BACKGROUND_RETENTION_TABLE))
        return;
    if (!getRow(ctx, `SELECT 1 FROM ${BACKGROUND_RETENTION_TABLE} LIMIT 1`))
        return;
    const fenced = (path) => {
        const normalized = pathKey(path);
        const match = registry.exec(process.platform === "win32" ? normalized.replaceAll("\\", "/") : normalized);
        return match && getRow(ctx, `SELECT 1 FROM ${BACKGROUND_RETENTION_TABLE} WHERE task_id=?`, match[1] ?? match[2]);
    };
    if (fenced(normalize(ref)))
        throw new Error("background-history-retention: evidence path is fenced");
    const resolved = physicalPath(ref);
    if (fenced(resolved.path))
        throw new Error("background-history-retention: evidence path is fenced");
    // A removed task has no directory entry from which realpath can recover
    // casing. Match the ASCII registry names in that missing tail against the
    // tombstone, preserving the verified spelling of every existing component.
    if (!resolved.existing)
        return;
    const missing = relative(resolved.existing, resolved.path);
    if (missing && !isAbsolute(missing) && missing !== ".." && !missing.startsWith(`..${sep}`)
        && fenced(join(resolved.existing, missing.toLowerCase()))) {
        throw new Error("background-history-retention: evidence path is fenced");
    }
}
/** Keep canonical absolute file references fenced for older/direct SQLite writers too. */
export function installEvidencePathFence(ctx) {
    if (getRow(ctx, "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='background_retention_path_evidence_pins_insert'"))
        return;
    const path = "lower(replace(NEW.ref,char(92),'/'))";
    const parts = `json_each('[' || replace(json_quote(${path}), '/', '\",\"') || ']')`;
    const fenced = `EXISTS (SELECT 1 FROM ${parts} part JOIN ${BACKGROUND_RETENTION_TABLE} f
        ON f.task_id=substr(part.value,1,24) WHERE (
            part.value=f.task_id AND instr(${path}, '/supervisor/tasks/' || f.task_id || '/')>0
            OR part.value=f.task_id || '.json' AND substr(${path}, -length(f.task_id)-26)='/supervisor/observed/' || f.task_id || '.json'
        ))`;
    for (const table of ["evidence_pins", "operation_evidence"])
        for (const event of ["INSERT", table === "evidence_pins" ? "UPDATE OF ref, released_at" : "UPDATE OF ref"]) {
            const active = table === "evidence_pins" ? "NEW.released_at IS NULL AND " : "";
            const name = `background_retention_path_${table}_${event === "INSERT" ? "insert" : "update"}`;
            ctx.db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} BEFORE ${event} ON ${table}
            WHEN ${active}(${path} GLOB '/*' OR ${path} GLOB '[a-z]:/*')
                AND ${path} GLOB '*/pi-better-background-tasks*/supervisor/*' AND ${fenced}
            BEGIN SELECT RAISE(ABORT, 'background-history-retention: evidence path is fenced'); END`);
        }
}
