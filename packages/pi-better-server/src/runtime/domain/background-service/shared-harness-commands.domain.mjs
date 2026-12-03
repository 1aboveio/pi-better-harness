// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-harness-commands.ts. Do not edit directly.
export const settingsNames = ["harness-settings", "better-harness-settings"];
const features = [
    { name: "goal", tab: "Goals", label: "Goal execution settings", link: "goal", operations: [["Execution settings", "settings"]] },
    { name: "todo", tab: "Goals", label: "Current Todo", operations: [
            ["Show", "show"], ["Hide", "hide"], ["Expand", "expand"], ["Collapse", "collapse"],
            ["Automatic pinning", "pin auto"], ["Pin", "pin on"], ["Unpin", "pin off"], ["Resize split", "split", "Left:right ratio"], ["Clear Todo", "clear"],
        ] },
    { name: "ledger", tab: "Goals", label: "Project ledgers", operations: [
            ["List ledgers", "list"], ["Show attached ledger", "show"], ["Attach", "attach", "Ledger ID"],
            ["Switch", "switch", "Ledger ID"], ["Detach", "detach"],
        ] },
    { name: "workflow", tab: "Goals", label: "Skill workflow", operations: [["Inspect owner", ""], ["Clear ownership", "clear"]] },
    { name: "dynamic-workflow", tab: "Goals", label: "Start or continue dynamic workflow", operations: [
            ["Use current task", ""], ["Give instructions", "", "Workflow instructions"],
        ] },
    { name: "subagents", tab: "Agents", label: "Subagent settings", link: "subagents", operations: [["Open settings", "settings"]] },
    { name: "subagents", tab: "Agents", label: "Historical subagent waits", operations: [["Inspect historical waits", "history"]] },
    { name: "agents", tab: "Agents", label: "Agent catalog", link: "agents" },
    { name: "agents", tab: "Agents", label: "Manage agent definitions", operations: [
            ["List definitions", "list"], ["Inspect definition", "show", "Agent ID"], ["Create definition", "create"],
            ["Import from Codex", "import-codex"], ["Reload catalog", "reload"],
        ] },
    { name: "sandbox", tab: "Agents", label: "Sandbox settings", link: "sandbox" },
    { name: "sandbox", tab: "Agents", label: "Sandbox activation", operations: [
            ["Show status", "status"], ["Enable for session", "on"], ["Disable for session", "off"],
            ["Enable by default", "default on"], ["Disable by default", "default off"],
        ] },
    { name: "sandbox", tab: "Agents", label: "Sandbox rules and diagnostics", operations: [
            ["Protected paths", "rules"], ["List protected paths", "deny list"], ["Protect path", "deny add", "Path"],
            ["Remove protected path", "deny remove", "Path"], ["Restore packaged rules", "deny reset"],
            ["Diagnostics status", "diagnostics status"], ["Diagnostics summary", "diagnostics summary"],
            ["Enable diagnostics", "diagnostics on"], ["Disable diagnostics", "diagnostics off"], ["Export diagnostics", "diagnostics export"],
        ] },
    { name: "better-activity", tab: "Background", label: "Inspect current activity" },
    { name: "tool-output", tab: "Display", label: "Tool output", link: "tool-output", operations: [["Compact", "minimal"], ["Normal", "normal"]] },
    { name: "supervisor-followup", tab: "Supervision", label: "Recovery commitments", operations: [
            ["View commitments", ""], ["Schedule a reminder", "remind", "Commitment ID and minutes"],
        ] },
    { name: "recap-prompt", tab: "Prompts", label: "Recap prompt", link: "recap-prompt" },
    { name: "prompt-manager", tab: "Prompts", label: "Prompt manager", link: "prompt-manager" },
    { name: "prompt-capture", tab: "Prompts", label: "Capture next response" },
    { name: "prompt-task-capture", tab: "Prompts", label: "Capture task", operations: [["Capture", "", "Task manifest path"]] },
    { name: "prompt-import", tab: "Prompts", label: "Load evaluation cases", operations: [
            ["Load bundled cases", ""], ["Import reviewed suite", "", "Suite file path"],
        ] },
    { name: "prompt-export", tab: "Prompts", label: "Export reviewed replay", operations: [["Export", "", "New case file path"]] },
    { name: "prompt-learning", tab: "Prompts", label: "Case-based proposals", operations: [
            ["Enable for this session", "on"], ["Disable", "off"], ["Discard pending proposal", "discard"],
        ] },
    { name: "remote", tab: "Remote", label: "Remote sessions", operations: [
            ["Connect", "connect"], ["List hosts", "list"], ["Pull a session", "pull"],
        ] },
    { name: "detach", tab: "Remote", label: "Move session to host", operations: [["Move session", "", "SSH alias and optional destination flags"]] },
    { name: "read-aloud", tab: "Audio", label: "Read aloud", operations: [
            ["Read latest reply", ""], ["Read text", "", "Text to read"],
        ] },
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
                        const choices = feature.operations;
                        let operation = choices[0];
                        if (choices.length > 1) {
                            const label = await ctx.ui.select(feature.label, choices.map(([label]) => label));
                            operation = choices.find(choice => choice[0] === label);
                        }
                        if (!operation)
                            return false;
                        args = operation[1];
                        if (operation[2]) {
                            const text = (await ctx.ui.input(operation[2]))?.trim();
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
// Pi may give each extension its own events facade. Discover the owner through
// the session event bus, including when standalone packages load before Harness.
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
            // An exact suggestion would consume Enter in Pi instead of running the action.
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
            if (ctx.mode !== "tui") {
                ctx.ui.notify("Harness settings requires the interactive TUI.", "warning");
                return;
            }
            const actions = menuActions(host.commands);
            if (host.open) {
                await host.open(ctx, actions);
                return;
            }
            // A standalone installation uses the same grouped controls as the full bundle.
            const { chooseHarnessSetting } = await import("./shared-harness-page.domain.mjs");
            const { createSettingsRegistry } = await import("./shared-harness-registry.domain.mjs");
            const registry = createSettingsRegistry(pi);
            let selected;
            try {
                while (true) {
                    registry.refresh();
                    const links = registry.list();
                    const controls = registry.controls();
                    const available = availableActions(actions, links, controls);
                    selected = await chooseHarnessSetting(ctx, links, selected, undefined, controls, undefined, available);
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
        },
    };
    for (const name of settingsNames)
        pi.registerCommand(name, entry);
    return host;
}
/** Preserve package tools and hooks. Only the package's own command registration is routed. */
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
            if (name === "goal" || name === "subagents")
                pi.registerCommand(name, command);
            host.commands.set(name, command);
        };
        return install(api, ...args);
    };
}
