// Generated fixed launch domain from packages/pi-better-sandbox/policy.ts. Do not edit directly.
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { canonicalizePath } from "./shared-sandbox-core.domain.mjs";
export const PACKAGED_DENY_WRITE_TEMPLATES = Object.freeze([
    ".git/hooks",
    ".env",
    ".env.local",
]);
function homeOf(seams) {
    return (seams.home ?? homedir)();
}
export function resolveDenyWriteTemplate(template, projectRoot, seams = {}) {
    const trimmed = template.trim();
    if (trimmed === "")
        throw new Error("A write-denied path may not be empty.");
    const home = homeOf(seams);
    let expanded = trimmed;
    if (trimmed === "~")
        expanded = home;
    else if (trimmed.startsWith(`~${sep}`))
        expanded = resolve(home, trimmed.slice(2));
    const absolute = isAbsolute(expanded) ? expanded : resolve(projectRoot, expanded);
    return canonicalizePath(absolute, seams);
}
export function resolveDenyWriteTemplates(templates, projectRoot, seams = {}) {
    return [
        ...new Set(templates.map((template) => resolveDenyWriteTemplate(template, projectRoot, seams))),
    ].sort();
}
export function unsafeProjectRoots(seams = {}) {
    const roots = [resolve(sep), homeOf(seams)];
    return [...new Set(roots.map((root) => canonicalizePath(root, seams)))];
}
export function describeUnsafeProjectRoot(projectRoot, seams = {}) {
    if (!unsafeProjectRoots(seams).includes(projectRoot))
        return undefined;
    return [
        `The sandbox will not treat ${projectRoot} as a writable project root:`,
        "it is broad enough that confining writes to it would protect nothing.",
        "Relaunch pi from the directory you are actually working in, or disable",
        "the foreground sandbox on purpose with /harness-settings sandbox off.",
    ].join(" ");
}
