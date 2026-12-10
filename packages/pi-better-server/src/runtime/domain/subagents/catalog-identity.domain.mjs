// Generated fixed launch domain from packages/pi-better-subagents/catalog-identity.ts. Do not edit directly.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { baseDir } from "./registry.domain.mjs";
export const CATALOG_LABEL_DIRECTORY = "labels";
const MAX_ATTEMPTS = 100_000;
export function resolveCatalogRegistryRoot(registryDir) {
    if (typeof registryDir === "string" && registryDir.length > 0)
        return registryDir;
    return baseDir();
}
export function roleDisplaySlug(roleName, roleId) {
    const fromName = slugify(roleName);
    if (fromName)
        return fromName;
    const fromId = slugify(roleId.trim().replace(/^role\./i, ""));
    if (fromId)
        return fromId;
    throw new Error("allocateCatalogLabel requires a roleName or roleId that yields a display slug");
}
export function allocateCatalogLabel(input) {
    if (typeof input?.roleId !== "string" || input.roleId.trim() === "") {
        throw new Error("allocateCatalogLabel requires roleId");
    }
    const root = resolveCatalogRegistryRoot(input.registryDir);
    const slug = roleDisplaySlug(input.roleName ?? "", input.roleId);
    const aliasSlug = qualifyAlias(slug, input.alias);
    const persisted = readPersistedLabels(root);
    adoptPersistedLabels(root, persisted);
    const reserved = readReservedLabels(root);
    const allocatedAt = Date.now();
    if (!aliasSlug) {
        return claimSeries(root, reserved, persisted, (n) => `${slug}-${n}`, 1, {
            kind: "numeric",
            roleId: input.roleId,
            roleName: input.roleName,
            alias: null,
            allocatedAt,
        });
    }
    const base = `${slug}-${aliasSlug}`;
    if (claim(root, base, reserved, persisted, {
        label: base,
        kind: "alias",
        roleId: input.roleId,
        roleName: input.roleName,
        alias: aliasSlug,
        allocatedAt,
    }))
        return base;
    return claimSeries(root, reserved, persisted, (n) => `${base}-${n}`, 2, {
        kind: "alias",
        roleId: input.roleId,
        roleName: input.roleName,
        alias: aliasSlug,
        allocatedAt,
    });
}
function claimSeries(root, reserved, persisted, format, start, template) {
    for (let n = start; n < start + MAX_ATTEMPTS; n += 1) {
        const label = format(n);
        if (claim(root, label, reserved, persisted, { ...template, label }))
            return label;
    }
    throw new Error(`allocateCatalogLabel exhausted reservations after ${MAX_ATTEMPTS} attempts`);
}
function claim(root, label, reserved, persisted, record) {
    if (reserved.has(label) || persisted.has(label))
        return false;
    try {
        writeReservation(root, record);
    }
    catch (error) {
        if (error.code === "EEXIST") {
            reserved.add(label);
            return false;
        }
        throw error;
    }
    reserved.add(label);
    if (readPersistedLabels(root).has(label)) {
        persisted.add(label);
        return false;
    }
    return true;
}
function writeReservation(root, record) {
    const directory = join(root, CATALOG_LABEL_DIRECTORY);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, reservationFileName(record.label)), `${JSON.stringify(record)}\n`, { flag: "wx" });
}
function adoptPersistedLabels(root, labels) {
    const allocatedAt = Date.now();
    for (const label of labels) {
        try {
            writeReservation(root, {
                label,
                kind: "adopted",
                adopted: true,
                allocatedAt,
            });
        }
        catch (error) {
            if (error.code !== "EEXIST")
                throw error;
        }
    }
}
function readReservedLabels(root) {
    const labels = new Set();
    let names;
    try {
        names = readdirSync(join(root, CATALOG_LABEL_DIRECTORY));
    }
    catch {
        return labels;
    }
    for (const name of names) {
        if (/^~[0-9a-f]{64}$/.test(name))
            continue;
        try {
            labels.add(decodeURIComponent(name));
        }
        catch {
        }
    }
    return labels;
}
function readPersistedLabels(root) {
    const labels = new Set();
    let ids;
    try {
        ids = readdirSync(join(root, "runs"));
    }
    catch {
        return labels;
    }
    for (const id of ids) {
        try {
            const meta = JSON.parse(readFileSync(join(root, "runs", id, "meta.json"), "utf8"));
            if (typeof meta.name === "string" && meta.name.length > 0)
                labels.add(meta.name);
            const identity = meta.catalog?.identity;
            if (identity && typeof identity === "object" && !Array.isArray(identity)) {
                const snapshotLabel = identity.label;
                if (typeof snapshotLabel === "string" && snapshotLabel.length > 0)
                    labels.add(snapshotLabel);
            }
        }
        catch {
        }
    }
    return labels;
}
function qualifyAlias(roleSlug, alias) {
    if (typeof alias !== "string")
        return undefined;
    let aliasSlug = slugify(alias);
    if (!aliasSlug)
        return undefined;
    const roleParts = roleSlug.split("-");
    const aliasParts = aliasSlug.split("-");
    if (aliasParts.length > roleParts.length
        && roleParts.every((part, index) => aliasParts[index] === part)) {
        aliasSlug = aliasParts.slice(roleParts.length).join("-");
    }
    return aliasSlug || undefined;
}
function slugify(value) {
    return value
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .replace(/-{2,}/g, "-");
}
function reservationFileName(label) {
    const encoded = encodeURIComponent(label);
    if (!encoded || encoded === "." || encoded === "..") {
        return `~${createHash("sha256").update(label).digest("hex")}`;
    }
    return encoded;
}
