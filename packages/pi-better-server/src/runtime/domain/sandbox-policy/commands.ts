/**
 * The `/harness-settings sandbox` slash command.
 *
 * Sandbox state is human-only by construction: this is a slash command, and the
 * package registers no tool that can read or change it, so the model has no way
 * to disable its own confinement or edit its own deny rules. Turning protection
 * off additionally requires an interactive confirmation and is refused outright
 * without an interactive UI.
 *
 * The `deny` subcommands and the `rules` page are two front ends over one
 * `DenyRuleManager`; this module only parses arguments and renders outcomes.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

import {
    DenyRuleError,
    type DenyRuleManager,
    type DenyRuleReport,
    formatDenyRuleReport,
} from "./deny-rules.ts";
import { openSandboxRulesPage } from "./rules-page.ts";
import { formatSandboxReport } from "./status.ts";
import type { ForegroundSandboxController, ForegroundSandboxStatus } from "./state.ts";
import { DIAGNOSTICS_ACTIONS, handleDiagnosticsCommand } from "./diagnostics-command.ts";

export const SANDBOX_COMMAND_NAME = "sandbox";

export const SANDBOX_COMMAND_DESCRIPTION =
    "Configure Main, Subagents, and Background tasks sandbox permissions, activation defaults, and protected paths";

const USAGE = [
    "Usage:",
    "  /harness-settings sandbox",
    "  /harness-settings sandbox status",
    "  /harness-settings sandbox on",
    "  /harness-settings sandbox off",
    "  /harness-settings sandbox default on",
    "  /harness-settings sandbox default off",
    "  /harness-settings sandbox deny list",
    "  /harness-settings sandbox deny add <path>",
    "  /harness-settings sandbox deny remove <path>",
    "  /harness-settings sandbox deny reset",
    "  /harness-settings sandbox rules",
    "  /harness-settings sandbox diagnostics [status|on|off|summary|export]",
].join("\n");

const DENY_USAGE = [
    "Usage:",
    "  /harness-settings sandbox deny list",
    "  /harness-settings sandbox deny add <path>",
    "  /harness-settings sandbox deny remove <path>",
    "  /harness-settings sandbox deny reset",
].join("\n");

const DISABLE_TITLE = "Disable the foreground write sandbox?";

const DISABLE_MESSAGE = [
    "The built-in bash, write, and edit tools and user-entered ! / !! commands",
    "will run with normal host write access on this session branch, including",
    "after resume or reload. New sessions apply your saved sandbox default.",
].join("\n");

const NO_UI_REJECTION =
    "/harness-settings sandbox off needs an interactive confirmation and there is no interactive UI here, so the sandbox state is unchanged.";

const DEFAULT_OFF_TITLE = "Keep the foreground write sandbox off by default?";

const DEFAULT_OFF_MESSAGE = [
    "This session and future sessions will run foreground tools with normal host",
    "write access until you run /harness-settings sandbox on or change the persistent default.",
    "Subagents and Background tasks keep their independent settings.",
].join("\n");

const RESET_TITLE = "Restore the packaged write-deny defaults?";

export type SandboxCommandDeps = {
    controller: ForegroundSandboxController;
    /** The one validation and persistence path for write-deny rules. */
    denyRules: DenyRuleManager;
    /** Called after any state change so the footer and consumers stay truthful. */
    onStateChange: (status: ForegroundSandboxStatus) => void;
    /** Persist a default and apply it to the current session. */
    setDefault: (enabled: boolean) => ForegroundSandboxStatus;
    /** Persist the session change before mutating enforcement. */
    setSessionEnabled?: (enabled: boolean) => ForegroundSandboxStatus;
    describeProcessAccess?: (status: ForegroundSandboxStatus) => string;
    openPermissions?: (ctx: ExtensionCommandContext) => Promise<void>;
};

/** Build the `/harness-settings sandbox` handler. Exported so its behaviour is directly testable. */
export function createSandboxCommandHandler({
    controller,
    denyRules,
    onStateChange,
    setDefault,
    setSessionEnabled,
    describeProcessAccess,
    openPermissions,
}: SandboxCommandDeps) {
    return async function handleSandboxCommand(
        args: string,
        ctx: ExtensionCommandContext,
    ): Promise<void> {
        // Only the verbs are case-folded. Everything after them is a path, and
        // paths are case-sensitive on the filesystems this package supports.
        const trimmed = args.trim();
        const [verb = "", ...tail] = trimmed.split(/\s+/);
        const subcommand = verb.toLowerCase();
        const rest = trimmed.slice(verb.length).trim();

        if (subcommand === "workspace" && controller.status().platform === "win32") {
            if (rest === "strict") {
                controller.selectStrictWorkspace();
            } else if (rest === "codex" && ctx.hasUI && controller.isUserEnabled()) {
                const accepted = await controller.selectWindowsWorkspace(root => ctx.ui.confirm(
                    "Use the Codex workspace boundary for this Main session?",
                    `Commands can create, replace and delete writable files in ${root}. Outside this project, folders granting write access to Everyone may remain writable. Credentials, protected paths and network settings still apply.`,
                ));
                if (!accepted) {
                    ctx.ui.notify("Codex workspace selection was canceled.", "info");
                    return;
                }
            } else {
                ctx.ui.notify("Use workspace strict, or request Main confinement and select workspace codex in an interactive session.", "warning");
                return;
            }
            const status = controller.status();
            onStateChange(status);
            ctx.ui.notify(formatSandboxReport(status), status.state === "enabled" ? "info" : "warning");
            return;
        }

        if (subcommand === "diagnostics") {
            await handleDiagnosticsCommand(rest, ctx);
            return;
        }

        if (subcommand === "" && openPermissions && ctx.mode === "tui") {
            await openPermissions(ctx);
            return;
        }
        if (subcommand === "" || subcommand === "status") {
            const status = controller.status();
            ctx.ui.notify([formatSandboxReport(status), describeProcessAccess?.(status)].filter(Boolean).join("\n\n"), "info");
            return;
        }

        if (subcommand === "on") {
            let status: ForegroundSandboxStatus;
            try { status = setSessionEnabled ? setSessionEnabled(true) : controller.enable(); }
            catch (error) {
                ctx.ui.notify(`Sandbox state unchanged: ${error instanceof Error ? error.message : String(error)}`, "error");
                return;
            }
            onStateChange(status);
            ctx.ui.notify(
                status.state === "enabled"
                    ? `Foreground sandbox on. ${status.reason}`
                    : `Foreground sandbox requested but not active: ${status.reason}`,
                status.state === "enabled" ? "info" : "warning",
            );
            return;
        }

        if (subcommand === "off") {
            if (controller.status().state === "inactive") {
                ctx.ui.notify(
                    "Foreground sandbox is already inactive by default. Use /harness-settings sandbox default on to opt in persistently.",
                    "info",
                );
                return;
            }
            if (!ctx.hasUI) {
                ctx.ui.notify(NO_UI_REJECTION, "error");
                return;
            }
            const confirmed = await ctx.ui.confirm(DISABLE_TITLE, DISABLE_MESSAGE);
            if (!confirmed) {
                ctx.ui.notify("Foreground sandbox left on.", "info");
                return;
            }
            let status: ForegroundSandboxStatus;
            try { status = setSessionEnabled ? setSessionEnabled(false) : controller.disable(); }
            catch (error) {
                ctx.ui.notify(`Sandbox state unchanged: ${error instanceof Error ? error.message : String(error)}`, "error");
                return;
            }
            onStateChange(status);
            ctx.ui.notify(
                "Foreground sandbox OFF for this session. Shell commands can now write anywhere.",
                "warning",
            );
            return;
        }

        if (subcommand === "default") {
            const mode = tail[0]?.toLowerCase();
            if (mode !== "on" && mode !== "off") {
                ctx.ui.notify("/harness-settings sandbox default needs on or off.\n\n" + USAGE, "error");
                return;
            }
            if (mode === "off") {
                if (!ctx.hasUI) {
                    ctx.ui.notify(
                        "/harness-settings sandbox default off needs an interactive confirmation and there is no interactive UI here.",
                        "error",
                    );
                    return;
                }
                const confirmed = await ctx.ui.confirm(DEFAULT_OFF_TITLE, DEFAULT_OFF_MESSAGE);
                if (!confirmed) {
                    ctx.ui.notify("The sandbox default was left unchanged.", "info");
                    return;
                }
            }
            try {
                const status = setDefault(mode === "on");
                onStateChange(status);
                ctx.ui.notify(
                    mode === "on"
                        ? `Foreground sandbox default is ON. ${status.reason}`
                        : "Foreground sandbox default is off. Foreground tools are unconfined; Background tasks settings are unchanged.",
                    mode === "on" && status.state !== "enabled" ? "warning" : "info",
                );
            } catch (error) {
                ctx.ui.notify(
                    `Could not save the sandbox default: ${error instanceof Error ? error.message : String(error)}`,
                    "error",
                );
            }
            return;
        }

        if (subcommand === "deny") {
            await handleDeny(denyRules, ctx, tail[0]?.toLowerCase() ?? "list", rest);
            return;
        }

        if (subcommand === "rules") {
            await openSandboxRulesPage(denyRules, ctx);
            return;
        }

        ctx.ui.notify(`Unknown /harness-settings sandbox subcommand: ${subcommand}\n\n${USAGE}`, "error");
    };
}

async function handleDeny(
    denyRules: DenyRuleManager,
    ctx: ExtensionCommandContext,
    action: string,
    rest: string,
): Promise<void> {
    // `rest` still carries the action word; the path is whatever follows it,
    // verbatim, so a path containing spaces survives intact.
    const argument = rest.slice(action.length).trim();

    if (action === "list") {
        ctx.ui.notify(formatDenyRuleReport(denyRules.report()), "info");
        return;
    }

    if (action === "add" || action === "remove") {
        if (argument === "") {
            ctx.ui.notify(`/harness-settings sandbox deny ${action} needs a path.\n\n${DENY_USAGE}`, "error");
            return;
        }
        announce(ctx, () =>
            action === "add" ? denyRules.add(argument) : denyRules.remove(argument),
        );
        return;
    }

    if (action === "reset") {
        // Resetting discards rules the human wrote, so it is confirmed wherever
        // there is someone to confirm it.
        if (ctx.hasUI && denyRules.hasOverride()) {
            const confirmed = await ctx.ui.confirm(
                RESET_TITLE,
                "Every write-deny rule you added or removed will be forgotten.",
            );
            if (!confirmed) {
                ctx.ui.notify("Your write-deny rules were left as they are.", "info");
                return;
            }
        }
        announce(ctx, () => denyRules.reset());
        return;
    }

    ctx.ui.notify(`Unknown /harness-settings sandbox deny action: ${action}\n\n${DENY_USAGE}`, "error");
}

/** Run one rule change and show either the new rule set or why it was refused. */
function announce(ctx: ExtensionCommandContext, change: () => DenyRuleReport): void {
    try {
        ctx.ui.notify(formatDenyRuleReport(change()), "info");
    } catch (error) {
        if (error instanceof DenyRuleError) {
            ctx.ui.notify(error.message, "error");
            return;
        }
        throw error;
    }
}

const SUBCOMMANDS = ["on", "off", "default", "deny", "rules", "diagnostics", "status"] as const;
const DENY_ACTIONS = ["list", "add", "remove", "reset"] as const;

const COMPLETION_DESCRIPTIONS: Readonly<Record<string, string>> = {
    status: "Show effective Main sandbox and process-tool access",
    on: "Enable confinement for this session",
    off: "Disable confinement for this session",
    default: "Change the persistent activation default",
    "default on": "Enable confinement by default",
    "default off": "Disable confinement by default",
    deny: "Manage write-denied paths",
    "deny list": "Show configured write-denied paths",
    "deny add": "Add a write-denied path",
    "deny remove": "Remove a write-denied path",
    "deny reset": "Restore packaged write-deny defaults",
    rules: "Open the write-deny rule manager",
    diagnostics: "Collect and analyze local redacted permission observations",
};

/** Argument completions for `/harness-settings sandbox`, including the `deny` actions. */
export function sandboxArgumentCompletions(argumentPrefix: string): AutocompleteItem[] {
    const prefix = argumentPrefix.trimStart().toLowerCase();
    const denyPrefix = /^deny(\s|$)/.test(prefix) ? prefix.replace(/^deny\s*/, "") : undefined;
    const defaultPrefix = /^default(\s|$)/.test(prefix)
        ? prefix.replace(/^default\s*/, "")
        : undefined;
    const diagnosticsPrefix = /^diagnostics(\s|$)/.test(prefix) ? prefix.replace(/^diagnostics\s*/, "") : undefined;

    const values =
        diagnosticsPrefix !== undefined
            ? DIAGNOSTICS_ACTIONS.filter(value => value.startsWith(diagnosticsPrefix)).map(value => `diagnostics ${value}`)
            : denyPrefix !== undefined
            ? DENY_ACTIONS.filter((value) => value.startsWith(denyPrefix)).map(
                  (value) => `deny ${value}`,
              )
            : defaultPrefix !== undefined
              ? ["on", "off"]
                    .filter((value) => value.startsWith(defaultPrefix))
                    .map((value) => `default ${value}`)
              : SUBCOMMANDS.filter((value) => value.startsWith(prefix));

    return values.map((value) => {
        const description = COMPLETION_DESCRIPTIONS[value];
        return {
            value,
            label: value,
            ...(description === undefined ? {} : { description }),
        };
    });
}
