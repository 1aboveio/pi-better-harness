// Generated fixed launch domain from packages/pi-better-sandbox/rules-page.ts. Do not edit directly.
import { chooseSettingsOption } from "./shared-harness-menu.domain.mjs";
import { basename } from "node:path";
import { DenyRuleError } from "./deny-rules.domain.mjs";
const ADD_ACTION = "+ Add a write-denied path…";
const RESTORE_ACTION = "↺ Restore the packaged defaults";
const CLOSE_ACTION = "Close";
const ADD_PROMPT = "Deny writes to";
const ADD_PLACEHOLDER = "project-relative path, ~/path, or /absolute/path";
export const RULES_PAGE_NO_UI_REJECTION = "/harness-settings sandbox rules needs an interactive UI. Use /harness-settings sandbox deny list, add, remove, or reset instead.";
export async function openSandboxRulesPage(manager, ctx) {
    if (!ctx.hasUI) {
        ctx.ui.notify(RULES_PAGE_NO_UI_REJECTION, "error");
        return;
    }
    let report = manager.report();
    for (;;) {
        const choices = new Map();
        for (const rule of report.rules)
            choices.set(describeRule(rule), { template: rule.template, label: rule.path });
        for (const rule of report.inert) {
            choices.set(`${rule.template}   (not applied in this project)`, {
                template: rule.template,
                label: rule.template,
                inertReason: rule.reason,
            });
        }
        const options = [
            ...Array.from(choices.keys(), label => ({ label, group: "Protected paths" })),
            ...[ADD_ACTION, RESTORE_ACTION, CLOSE_ACTION].map(label => ({ label, group: "Actions" })),
        ];
        const chosen = await chooseSettingsOption(ctx, pageTitle(report), options);
        if (chosen === undefined || chosen === CLOSE_ACTION)
            return;
        if (chosen === ADD_ACTION) {
            report = (await addRule(manager, ctx)) ?? report;
            continue;
        }
        if (chosen === RESTORE_ACTION) {
            report = (await restoreDefaults(manager, ctx, report)) ?? report;
            continue;
        }
        const row = choices.get(chosen);
        if (row === undefined)
            continue;
        report = (await removeRule(manager, ctx, row)) ?? report;
    }
}
function pageTitle(report) {
    const project = report.status.projectRoot;
    const count = report.rules.length;
    return [
        `${count} write-denied ${count === 1 ? "path" : "paths"}`,
        project === undefined ? undefined : basename(project),
        report.origin === "override" ? "your override" : "packaged defaults",
    ]
        .filter((part) => part !== undefined)
        .join(" · ");
}
function describeRule(rule) {
    return rule.template === rule.path ? rule.path : `${rule.path}   [${rule.template}]`;
}
async function addRule(manager, ctx) {
    const entry = await ctx.ui.input(ADD_PROMPT, ADD_PLACEHOLDER);
    if (entry === undefined || entry.trim() === "")
        return undefined;
    return applyChange(ctx, () => manager.add(entry));
}
async function removeRule(manager, ctx, row) {
    const confirmed = await ctx.ui.confirm(row.inertReason === undefined
        ? "Stop denying writes to this path?"
        : "Delete this rule from your global rule set?", row.inertReason === undefined
        ? `${row.label}\n\nOperations started after this will be able to write there again.`
        : `${row.label}\n\nIt is not applied here — ${row.inertReason} Deleting it removes it from every project.`);
    if (!confirmed)
        return undefined;
    return applyChange(ctx, () => manager.remove(row.template));
}
async function restoreDefaults(manager, ctx, report) {
    if (report.origin !== "override" && report.overrideProblem === undefined) {
        ctx.ui.notify("The packaged defaults are already in force.", "info");
        return undefined;
    }
    const confirmed = await ctx.ui.confirm("Restore the packaged write-deny defaults?", `Your override at ${report.overridePath} will be deleted and every rule you added or removed will be forgotten.`);
    if (!confirmed)
        return undefined;
    return applyChange(ctx, () => manager.reset());
}
function applyChange(ctx, change) {
    try {
        const report = change();
        ctx.ui.notify(report.summary, "info");
        return report;
    }
    catch (error) {
        if (error instanceof DenyRuleError) {
            ctx.ui.notify(error.message, "error");
            return undefined;
        }
        throw error;
    }
}
