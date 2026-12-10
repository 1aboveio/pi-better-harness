// Generated fixed launch domain from packages/pi-better-subagents/skills.ts. Do not edit directly.
import { isAbsolute, resolve } from "node:path";
export function configuredSkillExposure(value) {
    if (value === undefined)
        return { mode: "inherit", paths: [], source: "default" };
    const paths = normalizeSkillExposure(value, "config defaultSkills");
    if (paths === undefined)
        return { mode: "inherit", paths: [], source: "config" };
    if (paths.length === 0)
        return { mode: "none", paths: [], source: "config" };
    return { mode: "explicit", paths, source: "config" };
}
const LABELS = {
    launch: "skills",
    catalog: "the catalog definition's skills",
    session: "session skills default",
    config: "config defaultSkills",
};
export function normalizeSkillExposure(value, label) {
    if (value === undefined || value === null)
        return undefined;
    if (!Array.isArray(value)) {
        throw new Error(`${label} must be an array of absolute paths to a SKILL.md file or a skill directory. ` +
            `Omit it to inherit skill discovery, or pass [] to load no skills.`);
    }
    return value.map((entry, index) => {
        if (typeof entry !== "string" || entry.trim() === "") {
            throw new Error(`${label}[${index}] must be a non-empty path to a SKILL.md file or a skill directory.`);
        }
        return entry.trim();
    });
}
export function absolutizeSkillPaths(paths, cwd) {
    return paths.map((path) => {
        if (cwd === undefined)
            return isAbsolute(path) ? resolve(path) : path;
        return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
    });
}
export function resolveSkillExposure(input) {
    if (input.saved) {
        if (input.saved.paths === undefined)
            return { mode: "inherit", paths: [], source: "recipe" };
        return exposureFrom([...input.saved.paths], "recipe");
    }
    for (const source of ["launch", "catalog"]) {
        const value = source === "launch" ? input.requested : input.catalog;
        const normalized = normalizeSkillExposure(value, LABELS[source]);
        if (normalized === undefined)
            continue;
        return exposureFrom(absolutizeSkillPaths(normalized, input.cwd), source);
    }
    if (input.session) {
        const normalized = normalizeSkillExposure(input.session.value, LABELS.session);
        if (normalized === undefined)
            return { mode: "inherit", paths: [], source: "session" };
        return exposureFrom(absolutizeSkillPaths(normalized, input.cwd), "session");
    }
    const configured = normalizeSkillExposure(input.configured, LABELS.config);
    if (configured !== undefined)
        return exposureFrom(absolutizeSkillPaths(configured, input.cwd), "config");
    return { mode: "inherit", paths: [], source: "default" };
}
function exposureFrom(paths, source) {
    if (paths.length === 0)
        return { mode: "none", paths: [], source };
    return { mode: "explicit", paths, source };
}
export function skillLaunchArgs(exposure) {
    if (exposure.mode === "inherit")
        return [];
    return ["--no-skills", ...exposure.paths.flatMap((path) => ["--skill", path])];
}
export function describeSkillExposure(exposure) {
    if (exposure.mode === "inherit") {
        const source = exposure.source === "session" ? " · source session" : "";
        return `Skills: discovery (user catalog)${source}`;
    }
    const detail = exposure.mode === "none"
        ? "none (--no-skills)"
        : `${exposure.paths.length} explicit (${exposure.paths.join(", ")})`;
    return `Skills: ${detail} · source ${exposure.source}`;
}
