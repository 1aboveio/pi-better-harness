// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-harness-commands.ts. Do not edit directly.
export const settingsNames = ["harness-settings", "better-harness-settings"];
const features = [
    { name: "goal", tab: "Goals", label: "Goal execution settings", link: "goal", operations: { "Execution": [["Execution settings", "settings"]] } },
    { name: "todo", tab: "Goals", label: "Current Todo", operations: { "Display": [
                ["Show", "show"], ["Hide", "hide"], ["Expand", "expand"], ["Collapse", "collapse"],
            ], "Pinning": [
                ["Automatic pinning", "pin auto"], ["Pin", "pin on"], ["Unpin", "pin off"],
            ], "Layout": [
                ["Resize split", "split", "Left:right ratio"],
            ], "Contents": [
                ["Clear Todo", "clear"],
            ] } },
    { name: "ledger", tab: "Goals", label: "Project ledgers", operations: { "Ledgers": [
                ["List ledgers", "list"], ["Show attached ledger", "show"],
            ], "Attachment": [
                ["Attach", "attach", "Ledger ID"],
                ["Switch", "switch", "Ledger ID"], ["Detach", "detach"],
            ] } },
    { name: "workflow", tab: "Goals", label: "Skill workflow", operations: { "Ownership": [["Inspect owner", ""], ["Clear ownership", "clear"]] } },
    { name: "dynamic-workflow", tab: "Goals", label: "Start or continue dynamic workflow", operations: { "Task": [
                ["Use current task", ""], ["Give instructions", "", "Workflow instructions"],
            ] } },
    { name: "subagents", tab: "Agents", label: "Subagent settings", link: "subagents", operations: { "Settings": [["Open settings", "settings"]] } },
    { name: "subagents", tab: "Agents", label: "Historical subagent waits", operations: { "History": [["Inspect historical waits", "history"]] } },
    { name: "agents", tab: "Agents", label: "Agent catalog", link: "agents" },
    { name: "agents", tab: "Agents", label: "Initialize agent models", operations: { Catalog: [["Initialize agent models", "init"]] } },
    { name: "agents", tab: "Autopilot", label: "User Proxy model", operations: { Catalog: [["User Proxy", "show role.user-proxy"]] } },
    { name: "agents", tab: "Autopilot", label: "Suggestion Reviewer model", operations: { Catalog: [["Suggestion Reviewer", "show role.suggestion-reviewer"]] } },
    { name: "sandbox", tab: "Sandbox", label: "Sandbox settings", link: "sandbox" },
    { name: "sandbox", tab: "Sandbox", label: "Sandbox activation", operations: { "Session": [
                ["Show status", "status"], ["Enable for session", "on"], ["Disable for session", "off"],
            ], "Defaults": [
                ["Enable by default", "default on"], ["Disable by default", "default off"],
            ] } },
    { name: "sandbox", tab: "Sandbox", label: "Sandbox rules and diagnostics", operations: { "Protected paths": [
                ["Protected paths", "rules"], ["List protected paths", "deny list"], ["Protect path", "deny add", "Path"],
                ["Remove protected path", "deny remove", "Path"], ["Restore packaged rules", "deny reset"],
            ], "Diagnostics": [
                ["Diagnostics status", "diagnostics status"], ["Diagnostics summary", "diagnostics summary"],
                ["Enable diagnostics", "diagnostics on"], ["Disable diagnostics", "diagnostics off"], ["Export diagnostics", "diagnostics export"],
            ] } },
    { name: "better-activity", tab: "Background", label: "Inspect current activity" },
    { name: "tool-output", tab: "Display", label: "Tool output", link: "tool-output", operations: { "Transcript": [["Compact", "minimal"], ["Full", "normal"]] } },
    { name: "recap-prompt", tab: "Prompts", label: "Recap prompt", link: "recap-prompt" },
    { name: "prompt-capture", tab: "Prompts", label: "Capture next response" },
    { name: "prompt-task-capture", tab: "Prompts", label: "Capture task", operations: { "Capture": [["Capture", "", "Task manifest path"]] } },
    { name: "prompt-import", tab: "Prompts", label: "Load evaluation cases", operations: { "Cases": [
                ["Load bundled cases", ""], ["Import reviewed suite", "", "Suite file path"],
            ] } },
    { name: "prompt-export", tab: "Prompts", label: "Export reviewed replay", operations: { "Replay": [["Export", "", "New case file path"]] } },
    { name: "prompt-learning", tab: "Prompts", label: "Case-based proposals", operations: { "Proposals": [
                ["Enable for this session", "on"], ["Disable", "off"], ["Discard pending proposal", "discard"],
            ] } },
    { name: "remote", tab: "Remote", label: "Remote sessions", operations: { "Hosts": [
                ["Connect", "connect"], ["List hosts", "list"],
            ], "Sessions": [
                ["Pull a session", "pull"],
            ] } },
    { name: "detach", tab: "Remote", label: "Move session to host", operations: { "Session": [["Move session", "", "SSH alias and optional destination flags"]] } },
    { name: "read-aloud", tab: "Audio", label: "Read aloud", operations: { "Playback": [
                ["Read latest reply", ""], ["Read text", "", "Text to read"],
            ] } },
    { name: "read-aloud-stop", tab: "Audio", label: "Stop playback" },
];
function menuActions(commands) {
    return features.flatMap(feature => {
        const command = commands.get(feature.name);
        if (!command)
            return [];
        return [{
                id: "action:" + feature.label, label: feature.label, kind: "page", tab: feature.tab,
                ...(command.description && { description: command.description }), ...(feature.link && { link: feature.link }),
                exitsMenu: ["remote", "detach", "dynamic-workflow"].includes(feature.name),
                async run(ctx) {
                    let args = "";
                    if (feature.operations) {
                        const choices = Object.entries(feature.operations).flatMap(([group, operations]) => operations.map(operation => ({ label: operation[0], group, operation })));
                        let selected = choices[0];
                        if (choices.length > 1) {
                            const { chooseSettingsOption } = await import("./shared-harness-menu.domain.mjs");
                            const label = await chooseSettingsOption(ctx, feature.label, choices);
                            selected = choices.find(choice => choice.label === label);
                        }
                        if (!selected)
                            return false;
                        const [, argument, input] = selected.operation;
                        args = argument;
                        if (input) {
                            const text = (await ctx.ui.input(input))?.trim();
                            if (!text)
                                return false;
                            args = [args, text].filter(Boolean).join(" ");
                        }
                    }
                    await command.handler(args, ctx);
                    return true;
                },
            }];
    });
}
export function availableActions(actions, links, controls) {
    const contributed = new Set([...links, ...controls].map(item => item.id));
    return actions.filter(action => !action.link || !contributed.has(action.link));
}
async function openSettingsMenu(pi, host, ctx, selected) {
    if (ctx.mode !== "tui") {
        ctx.ui.notify("Harness settings requires the interactive TUI.", "warning");
        return;
    }
    const actions = menuActions(host.commands);
    if (host.open) {
        await host.open(ctx, actions, selected);
        return;
    }
    const { chooseHarnessSetting } = await import("./shared-harness-page.domain.mjs");
    const { createSettingsRegistry } = await import("./shared-harness-registry.domain.mjs");
    const registry = createSettingsRegistry(pi);
    try {
        while (true) {
            registry.refresh();
            const links = registry.list();
            const controls = registry.controls();
            const available = availableActions(actions, links, controls);
            selected = await chooseHarnessSetting(ctx, links, selected, undefined, controls, available);
            if (!selected)
                return;
            try {
                const action = available.find(item => item.id === selected);
                if (action) {
                    if (await action.run(ctx) && action.exitsMenu)
                        return;
                }
                else {
                    await links.find(link => `link:${link.id}` === selected)?.open(ctx);
                }
            }
            catch (error) {
                ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
            }
        }
    }
    finally {
        registry.dispose();
    }
}
export function harnessMenu(pi) {
    let found;
    const channel = "pi-better-harness:command-menu:host";
    pi.events?.emit(channel, (host) => { found = host; });
    if (found)
        return found;
    const host = { commands: new Map() };
    const stop = pi.events?.on(channel, receive => { if (typeof receive === "function")
        receive(host); });
    if (typeof stop === "function")
        pi.on("session_shutdown", stop);
    const entry = {
        description: "Open Harness settings and actions",
        async getArgumentCompletions(prefix) {
            const match = /^(\S+)\s+(.*)$/s.exec(prefix.trimStart());
            if (match) {
                const items = await host.commands.get(match[1])?.getArgumentCompletions?.(match[2]);
                return items?.map(item => ({ ...item, value: match[1] + " " + item.value })) ?? null;
            }
            const partial = prefix.trim();
            if (host.commands.has(partial))
                return null;
            return [...host.commands.keys()].filter(name => name.startsWith(partial)).sort().map(name => ({ value: name, label: name }));
        },
        async handler(args, ctx) {
            const input = args.trim();
            if (input) {
                const [name] = input.split(/\s+/, 1);
                const command = host.commands.get(name);
                if (command)
                    return command.handler(input.slice(name.length).trimStart(), ctx);
                ctx.ui.notify("Unknown Harness action: " + name, "warning");
                return;
            }
            await openSettingsMenu(pi, host, ctx);
        },
    };
    for (const name of settingsNames)
        pi.registerCommand(name, entry);
    return host;
}
export function withHarnessCommands(install) {
    return (pi, ...args) => {
        if (!pi.registerCommand)
            return install(pi, ...args);
        let host;
        const api = Object.create(pi);
        api.registerCommand = (name, command) => {
            host ??= harnessMenu(pi);
            if (host.commands.has(name))
                return;
            if (name === "goal")
                pi.registerCommand(name, command);
            if (name === "agents" || name === "subagents") {
                const menu = host;
                pi.registerCommand(name, {
                    ...(name === "subagents" ? command : { description: "Open the Agents tab at Agent catalog" }),
                    async handler(args, ctx) {
                        if (name === "subagents" && (args.trim() || ctx.mode !== "tui"))
                            return command.handler(args, ctx);
                        if (args.trim()) {
                            ctx.ui.notify("Use /agents without arguments to open the Agents tab.", "warning");
                            return;
                        }
                        await openSettingsMenu(pi, menu, ctx, `link:${name}`);
                    },
                });
            }
            host.commands.set(name, command);
        };
        return install(api, ...args);
    };
}
