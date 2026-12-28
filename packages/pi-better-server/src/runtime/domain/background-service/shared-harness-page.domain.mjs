// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-harness-page.ts. Do not edit directly.
import { matchesKey } from "@earendil-works/pi-tui";
import { controlCopy, linkCopy } from "./shared-harness-copy.domain.mjs";
import { createSettingsMenu } from "./shared-harness-menu.domain.mjs";
const CALLBACK_SETTING_ID = "callbacks:while-busy";
const callbackLabels = { hold: "When idle", steer: "During run" };
const callbackDescription = (source) => [
    "When idle holds background and subagent results until the run ends. During run can deliver them between tool calls.",
    source === "session" ? "Using this session’s setting." : "Using the default.",
    "Changes apply to this session. Ctrl+S saves your default.",
].join("\n");
const groups = [
    ["Goals", "Execution", ["setting:goal-auto-start", "link:goal", "action:Goal execution settings"]],
    ["Goals", "Workflows", ["setting:dynamic-workflow", "action:Skill workflow", "action:Start or continue dynamic workflow"]],
    ["Goals", "Todo and ledgers", ["setting:outcome-todo", "setting:outcome-todo-ledger", "action:Current Todo", "action:Project ledgers"]],
    ["Agents", "Delegation", ["link:subagents", "action:Subagent settings"]],
    ["Agents", "Catalog", ["link:catalog-web", "link:agents", "action:Agent catalog", "action:Initialize agent models"]],
    ["Agents", "History", ["action:Historical subagent waits"]],
    ["Sandbox", "Permissions", ["link:sandbox", "action:Sandbox settings", "action:Sandbox activation"]],
    ["Sandbox", "Rules and diagnostics", ["action:Sandbox rules and diagnostics"]],
    ["Background", "Waits and activity", ["setting:tool-call-guard", "setting:background-review-interval", "action:Inspect current activity"]],
    ["Background", "Results", [CALLBACK_SETTING_ID]],
    ["Display", "Work panels", ["setting:navigator-sticky", "setting:outcome-todo-display"]],
    ["Display", "Transcript", ["setting:tool-output", "action:Tool output"]],
    ["OpenAI Optimization", "Context", ["setting:native-compaction"]],
    ["Prompts", "Session recap", ["setting:session-recap", "link:recap-prompt", "action:Recap prompt"]],
    ["Prompts", "Instructions", ["link:prompts-web"]],
    ["Prompts", "Experiments", ["action:Capture next response", "action:Capture task", "action:Load evaluation cases", "action:Export reviewed replay", "action:Case-based proposals"]],
    ["Remote", "Sessions", ["action:Remote sessions", "action:Move session to host"]],
    ["Audio", "Playback", ["action:Read aloud", "action:Stop playback"]],
    ["Runtime", "Execution modes", ["setting:runtime-mode", "setting:subagents-runtime-mode", "setting:background-runtime-mode"]],
    ["Autopilot", "User Proxy", ["link:auto-mode", "action:User Proxy model"]],
    ["Autopilot", "Suggestion Reviewer", ["setting:review-suggestions", "action:Suggestion Reviewer model"]],
];
function groupSettings(items) {
    const remaining = new Map(items.map(item => [item.id, item]));
    const sections = new Map();
    function add(title, item) {
        let section = sections.get(title);
        if (!section) {
            section = { title, items: [] };
            sections.set(title, section);
        }
        section.items.push(item);
    }
    for (const [tab, group, ids] of groups) {
        for (const id of ids) {
            const item = remaining.get(id);
            if (!item)
                continue;
            remaining.delete(id);
            item.group = group;
            add(tab, item);
        }
    }
    for (const item of remaining.values())
        add(item.tab ?? "Extensions", item);
    return [...sections.values()];
}
function presentControl(control) {
    const copy = controlCopy.get(control.id);
    const labels = copy?.values;
    const display = (raw) => labels && Object.hasOwn(labels, raw) ? labels[raw] : raw;
    const values = control.values.map(display);
    const describe = () => {
        const description = control.description?.trim() || copy?.description;
        return [description ?? `Available values are ${values.join(", ")}.`, copy && "Saved as a user default."].filter(Boolean).join("\n");
    };
    const raw = control.get();
    const item = {
        id: `setting:${control.id}`,
        label: copy?.label ?? control.label,
        kind: values.length === 2 && values.includes("On") && values.includes("Off") ? "toggle" : "choice",
        value: display(raw),
        description: describe(),
    };
    return { control, item, raw, display, describe };
}
function presentLink(link) {
    const copy = linkCopy.get(link.id);
    return {
        id: `link:${link.id}`,
        label: copy?.label ?? link.label,
        kind: link.id === "recap-prompt" ? "editor" : "page",
        ...(link.value !== undefined ? { value: link.value } : link.target === "browser" && { value: "Browser" }),
        description: [(typeof link.description === "string" && link.description.trim()) || copy?.description, link.command && `You can also run ${link.command}.`].filter(Boolean).join("\n"),
    };
}
export async function chooseHarnessSetting(ctx, links, selected, callbacks, controls = [], actions = []) {
    return ctx.ui.custom((tui, theme, _kb, done) => {
        const currentCallback = callbacks?.get();
        let callbackMode = currentCallback?.mode ?? "hold";
        const callbackSetting = currentCallback && {
            id: CALLBACK_SETTING_ID,
            label: "Completion delivery",
            kind: "choice",
            value: callbackLabels[callbackMode],
            description: callbackDescription(currentCallback.source),
        };
        const entries = controls.map(presentControl);
        const sections = groupSettings([
            ...(callbackSetting ? [callbackSetting] : []),
            ...entries.map(({ item }) => item),
            ...links.map(presentLink),
            ...actions,
        ]);
        const subagents = links.find(link => link.id === "subagents");
        const agents = sections.find(section => section.title === "Agents");
        if (agents && typeof subagents?.createPane === "function") {
            const createPane = subagents.createPane;
            agents.createPane = options => createPane(ctx, {
                ...options, items: agents.items.filter(item => item.id !== "link:subagents"),
                requestRender: () => tui.requestRender?.(),
            });
        }
        let changing = false;
        const report = (message, error = false) => {
            menu.report(message, error);
            tui.requestRender?.();
        };
        const menu = createSettingsMenu({
            title: "Harness settings", theme, sections, ...(selected && { selected }), height: () => tui.terminal?.rows ?? 32,
            back: () => done(),
            activate(item) {
                if (item === callbackSetting && callbacks) {
                    try {
                        const next = callbackMode === "hold" ? "steer" : "hold";
                        callbacks.change(next);
                        callbackMode = next;
                        item.value = callbackLabels[next];
                        item.description = callbackDescription("session");
                        report("Session setting saved.");
                    }
                    catch (error) {
                        report(error instanceof Error ? error.message : String(error), true);
                    }
                    return;
                }
                const entry = entries.find(entry => entry.item === item);
                if (!entry) {
                    done(item.id);
                    return;
                }
                const { control, display } = entry;
                changing = true;
                report("Saving setting...");
                Promise.resolve().then(() => {
                    const index = control.values.indexOf(entry.raw);
                    return control.change(control.values[(index + 1) % control.values.length], ctx);
                }).then(() => {
                    entry.raw = control.get();
                    item.value = display(entry.raw);
                    for (const entry of entries)
                        entry.item.description = entry.describe();
                    report("Setting saved.");
                }).catch(error => report(error instanceof Error ? error.message : String(error), true))
                    .finally(() => { changing = false; });
            },
        });
        return {
            get focused() { return menu.focused; },
            set focused(value) { menu.focused = value; },
            render: menu.render,
            invalidate: menu.invalidate,
            handleInput(data) {
                if (changing)
                    return;
                if (callbacks && !menu.hasPane && matchesKey(data, "ctrl+s")) {
                    try {
                        callbacks.save();
                        report("Callback default saved.");
                    }
                    catch (error) {
                        report(error instanceof Error ? error.message : String(error), true);
                    }
                    return;
                }
                menu.handleInput(data);
            },
        };
    });
}
