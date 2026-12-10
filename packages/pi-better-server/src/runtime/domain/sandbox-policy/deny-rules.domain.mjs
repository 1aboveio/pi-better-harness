// Generated fixed launch domain from packages/pi-better-sandbox/deny-rules.ts. Do not edit directly.
import { existsSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { harnessSettingsPath, readHarnessSetting, updateHarnessSetting } from "./shared-harness-settings.domain.mjs";
import { PACKAGED_DENY_WRITE_TEMPLATES, resolveDenyWriteTemplate, } from "./policy.domain.mjs";
import { evaluateWriteAccess, } from "./shared-sandbox-core.domain.mjs";
export const DENY_RULES_FILE_NAME = "pi-better-sandbox.json";
export const DENY_RULES_FORMAT_VERSION = 1;
export class DenyRuleError extends Error {
    kind;
    constructor(kind, message) {
        super(message);
        this.name = "DenyRuleError";
        this.kind = kind;
    }
}
export function denyRuleOverridePath(seams = {}) {
    return harnessSettingsPath(seams);
}
function legacyDenyRuleOverridePath(seams) {
    return join((seams.agentDir ?? getAgentDir)(), "extensions", DENY_RULES_FILE_NAME);
}
export function normalizeDenyRuleTemplate(entry) {
    const trimmed = entry.trim();
    if (trimmed === "") {
        throw new DenyRuleError("malformed", "A write-denied path may not be empty.");
    }
    if (/[\0\r\n]/.test(trimmed)) {
        throw new DenyRuleError("malformed", "A write-denied path may not contain line breaks or null bytes.");
    }
    if (/[*?[\]{}]/.test(trimmed)) {
        throw new DenyRuleError("malformed", `Deny rules are concrete paths, not patterns, so "${trimmed}" would never match anything. Add the specific file or directory instead.`);
    }
    if (trimmed === "~")
        return "~";
    if (trimmed.startsWith(`~${sep}`)) {
        const tail = trimTrailingSeparator(trimmed.slice(2));
        return tail === "." || tail === sep ? "~" : `~${sep}${tail}`;
    }
    return trimTrailingSeparator(trimmed);
}
function trimTrailingSeparator(value) {
    const normalized = normalize(value);
    if (normalized === sep || normalized === "")
        return sep;
    return normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
}
function ruleDenies(canonicalRule, canonicalTarget, seams) {
    const policy = {
        writableRoot: sep,
        denyWrite: [canonicalRule],
        home: sep,
    };
    return !evaluateWriteAccess(canonicalTarget, policy, seams).allowed;
}
export function describeDenyRules(templates, projectRoot, seams = {}) {
    return templates
        .map((template) => ({
        template,
        path: resolveDenyWriteTemplate(template, projectRoot, seams),
    }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
export function partitionDenyRules(templates, projectRoot, seams = {}) {
    const applicable = [];
    const inert = [];
    for (const template of templates) {
        let path;
        try {
            path = resolveDenyWriteTemplate(template, projectRoot, seams);
        }
        catch (error) {
            inert.push({ template, reason: messageOf(error) });
            continue;
        }
        if (ruleDenies(path, projectRoot, seams)) {
            inert.push({
                template,
                reason: `it resolves to ${path}, which contains this project root, so applying it would make the whole project unwritable.`,
            });
            continue;
        }
        applicable.push(template);
    }
    return { applicable, inert };
}
export function planDenyRuleAddition(entry, templates, projectRoot, seams = {}) {
    const template = normalizeDenyRuleTemplate(entry);
    const path = resolveDenyWriteTemplate(template, projectRoot, seams);
    if (ruleDenies(path, projectRoot, seams)) {
        throw new DenyRuleError("unsafe", `${template} resolves to ${path}, which contains the project root ${projectRoot}. Denying it would make every write in the project fail. Deny a path inside the project instead, or use /harness-settings sandbox off if you meant to turn protection off.`);
    }
    for (const existing of describeDenyRules(templates, projectRoot, seams)) {
        if (existing.path === path) {
            throw new DenyRuleError("duplicate", existing.template === template
                ? `${path} is already write-denied by the rule ${template}.`
                : `${template} resolves to ${path}, which the rule ${existing.template} already denies.`);
        }
        if (ruleDenies(existing.path, path, seams)) {
            throw new DenyRuleError("overlapping", `${path} is already inside the write-denied directory ${existing.path} (rule ${existing.template}), so the new rule would change nothing.`);
        }
        if (ruleDenies(path, existing.path, seams)) {
            throw new DenyRuleError("overlapping", `${path} would cover the narrower rule ${existing.template} (${existing.path}). Remove that rule first with /harness-settings sandbox deny remove ${existing.template}, then add this one.`);
        }
    }
    return { template, path, templates: [...templates, template].sort() };
}
export function planDenyRuleRemoval(entry, templates, projectRoot, seams = {}) {
    const wanted = normalizeDenyRuleTemplate(entry);
    const rules = describeDenyRules(templates, projectRoot, seams);
    const wantedPath = tryResolve(wanted, projectRoot, seams);
    const match = rules.find((rule) => rule.template === wanted) ??
        (wantedPath === undefined ? undefined : rules.find((rule) => rule.path === wantedPath));
    if (match === undefined) {
        const known = rules.length === 0 ? "none" : rules.map((rule) => rule.template).join(", ");
        throw new DenyRuleError("unknown", `${wanted} is not a write-deny rule. Current rules: ${known}.`);
    }
    return {
        template: match.template,
        path: match.path,
        templates: templates.filter((template) => template !== match.template).sort(),
    };
}
function tryResolve(template, projectRoot, seams) {
    try {
        return resolveDenyWriteTemplate(template, projectRoot, seams);
    }
    catch {
        return undefined;
    }
}
export function readDenyRuleOverride(seams = {}) {
    const path = denyRuleOverridePath(seams);
    try {
        const stored = readHarnessSetting("sandboxDenyRules", seams, {
            path: legacyDenyRuleOverridePath(seams),
            parse: (value) => ({ version: DENY_RULES_FORMAT_VERSION, denyWrite: parseDenyRuleOverride(value, path) }),
        });
        return stored === undefined || stored === null ? undefined : parseDenyRuleOverride(stored, path);
    }
    catch (error) {
        if (error instanceof DenyRuleError)
            throw error;
        throw new DenyRuleError("unreadable-override", `The write-deny override at ${path} could not be read: ${messageOf(error)}`);
    }
}
function parseDenyRuleOverride(parsed, path) {
    const denyWrite = parsed?.denyWrite;
    if (!Array.isArray(denyWrite) || denyWrite.some((entry) => typeof entry !== "string")) {
        throw new DenyRuleError("unreadable-override", `The write-deny override at ${path} must contain a "denyWrite" array of path strings.`);
    }
    try {
        return denyWrite.map((entry) => normalizeDenyRuleTemplate(entry)).sort();
    }
    catch (error) {
        throw new DenyRuleError("unreadable-override", `The write-deny override at ${path} contains an entry that is not a usable path: ${messageOf(error)}`);
    }
}
export function writeDenyRuleOverride(templates, seams = {}) {
    const path = denyRuleOverridePath(seams);
    const value = { version: DENY_RULES_FORMAT_VERSION, denyWrite: [...templates].sort() };
    updateHarnessSetting("sandboxDenyRules", () => value, seams);
    return path;
}
export function clearDenyRuleOverride(seams = {}) {
    const path = denyRuleOverridePath(seams);
    try {
        const current = readHarnessSetting("sandboxDenyRules", seams);
        const legacyExists = existsSync(legacyDenyRuleOverridePath(seams));
        if (current === null || (current === undefined && !legacyExists))
            return false;
        let removed = false;
        updateHarnessSetting("sandboxDenyRules", (value) => {
            removed = value !== null && (value !== undefined || legacyExists);
            return null;
        }, seams);
        return removed;
    }
    catch (error) {
        throw new DenyRuleError("unreadable-override", `The write-deny override at ${path} could not be removed: ${messageOf(error)}`);
    }
}
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
export class DenyRuleManager {
    #controller;
    #onStateChange;
    #seams;
    #templates = PACKAGED_DENY_WRITE_TEMPLATES;
    #origin = "packaged";
    #overrideProblem;
    constructor({ controller, onStateChange, seams = {} }) {
        this.#controller = controller;
        this.#onStateChange = onStateChange;
        this.#seams = seams;
    }
    load() {
        try {
            const stored = readDenyRuleOverride(this.#seams);
            this.#templates = stored ?? PACKAGED_DENY_WRITE_TEMPLATES;
            this.#origin = stored === undefined ? "packaged" : "override";
            this.#overrideProblem = undefined;
        }
        catch (error) {
            this.#templates = PACKAGED_DENY_WRITE_TEMPLATES;
            this.#origin = "packaged";
            this.#overrideProblem = messageOf(error);
        }
        return this.#apply(this.#origin === "override"
            ? "Loaded the write-deny rules from your override."
            : "Using the packaged write-deny defaults.");
    }
    report() {
        return this.#describe(this.#summaryForListing());
    }
    add(entry) {
        this.#requireWritableOverride();
        const projectRoot = this.#requireProjectRoot();
        const plan = planDenyRuleAddition(entry, this.#templates, projectRoot, this.#seams);
        this.#persist(plan.templates);
        return this.#apply(`Write-denied ${plan.path} (rule ${plan.template}).`);
    }
    remove(entry) {
        this.#requireWritableOverride();
        const projectRoot = this.#requireProjectRoot();
        const plan = planDenyRuleRemoval(entry, this.#templates, projectRoot, this.#seams);
        this.#persist(plan.templates);
        return this.#apply(`Removed the write-deny rule ${plan.template} (${plan.path}).`);
    }
    reset() {
        const removed = clearDenyRuleOverride(this.#seams);
        this.#templates = PACKAGED_DENY_WRITE_TEMPLATES;
        this.#origin = "packaged";
        this.#overrideProblem = undefined;
        return this.#apply(removed
            ? "Removed your write-deny override and restored the packaged defaults."
            : "There was no write-deny override; the packaged defaults were already in force.");
    }
    hasOverride() {
        return this.#origin === "override";
    }
    #persist(templates) {
        writeDenyRuleOverride(templates, this.#seams);
        this.#templates = templates;
        this.#origin = "override";
    }
    #requireWritableOverride() {
        if (this.#overrideProblem === undefined)
            return;
        throw new DenyRuleError("unreadable-override", `${this.#overrideProblem} The packaged defaults are in force. Fix that file by hand, or run /harness-settings sandbox deny reset to discard it.`);
    }
    #requireProjectRoot() {
        const projectRoot = this.#controller.status().projectRoot;
        if (projectRoot === undefined) {
            throw new DenyRuleError("no-project", "No session has captured a project root yet, so a rule cannot be resolved or displayed.");
        }
        return projectRoot;
    }
    #apply(summary) {
        const status = this.#controller.setDenyWriteTemplates(this.#partition().applicable);
        this.#onStateChange(status);
        return this.#describe(summary);
    }
    #describe(summary) {
        const status = this.#controller.status();
        const partition = this.#partition();
        return Object.freeze({
            templates: Object.freeze([...this.#templates].sort()),
            rules: Object.freeze(status.projectRoot === undefined
                ? []
                : describeDenyRules(partition.applicable, status.projectRoot, this.#seams)),
            inert: Object.freeze(partition.inert),
            origin: this.#origin,
            overridePath: denyRuleOverridePath(this.#seams),
            status,
            summary,
            overrideProblem: this.#overrideProblem,
        });
    }
    #partition() {
        const projectRoot = this.#controller.status().projectRoot;
        return projectRoot === undefined
            ? { applicable: [...this.#templates], inert: [] }
            : partitionDenyRules(this.#templates, projectRoot, this.#seams);
    }
    #summaryForListing() {
        return this.#origin === "override"
            ? `Write-deny rules from your override at ${denyRuleOverridePath(this.#seams)}.`
            : "Write-deny rules from the packaged defaults; no override has been created.";
    }
}
export function formatDenyRuleReport(report) {
    const lines = [report.summary, ""];
    if (report.rules.length === 0)
        lines.push("  (no write-denied paths)");
    else
        for (const rule of report.rules) {
            lines.push(rule.template === rule.path ? `  ${rule.path}` : `  ${rule.path}   [${rule.template}]`);
        }
    if (report.inert.length > 0) {
        lines.push("", "Not applied in this project:");
        for (const rule of report.inert)
            lines.push(`  ${rule.template} — ${rule.reason}`);
    }
    if (report.overrideProblem !== undefined)
        lines.push("", report.overrideProblem);
    return lines.join("\n");
}
