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
    { title: "Goals", ids: ["setting:goal-auto-start", "setting:dynamic-workflow", "setting:outcome-todo", "setting:outcome-todo-ledger", "link:goal"] },
    { title: "Agents", ids: ["link:catalog-web", "link:subagents", "link:agents", "link:sandbox"] },
    { title: "Background", ids: ["setting:tool-call-guard", "setting:background-review-interval", CALLBACK_SETTING_ID] },
    { title: "Display", ids: ["setting:navigator-view", "setting:navigator-sticky", "setting:outcome-todo-display", "setting:tool-output", "setting:tool-animation"] },
    { title: "Supervision", ids: ["setting:supervisor-mode", "supervisor:scenarios"] },
    { title: "OpenAI Optimization", ids: ["setting:native-compaction", "setting:model-instruction-template"] },
    { title: "Prompts", ids: ["link:prompts-web", "setting:session-recap", "link:recap-prompt", "instructions:toggle", "link:prompt-manager", "instructions:edit"] },
];
function groupSettings(items) {
    const remaining = new Map(items.map(item => [item.id, item]));
    const sections = groups.map(({ title, ids }) => ({
        title, items: ids.flatMap(id => {
            const item = remaining.get(id);
            remaining.delete(id);
            return item ? [item] : [];
        }),
    }));
    for (const item of remaining.values()) {
        const title = item.tab ?? "Extensions";
        let section = sections.find(section => section.title === title);
        if (!section) {
            section = { title, items: [] };
            sections.push(section);
        }
        section.items.push(item);
    }
    return sections.filter(section => section.items.length);
}
function presentControl(control) {
    const copy = controlCopy.get(control.id);
    const labels = copy?.values;
    const display = (raw) => labels && Object.hasOwn(labels, raw) ? labels[raw] : raw;
    const description = (typeof control.description === "string" && control.description.trim()) || copy?.description;
    const values = control.values.map(display);
    const raw = control.get();
    const item = {
        id: `setting:${control.id}`,
        label: copy?.label ?? control.label,
        kind: values.length === 2 && values.includes("On") && values.includes("Off") ? "toggle" : "choice",
        value: display(raw),
        description: [description ?? `Available values are ${values.join(", ")}.`, copy && "Saved as a user default."].filter(Boolean).join("\n"),
    };
    return { control, item, raw, display };
}
function presentLink(link) {
    const copy = linkCopy.get(link.id);
    return {
        id: `link:${link.id}`,
        label: copy?.label ?? link.label,
        kind: link.id === "recap-prompt" ? "editor" : "page",
        ...(link.target === "browser" && { value: "Browser" }),
        description: [(typeof link.description === "string" && link.description.trim()) || copy?.description, link.command && `You can also run ${link.command}.`].filter(Boolean).join("\n"),
    };
}
export async function chooseHarnessSetting(ctx, links, selected, callbacks, controls = [], navigatorView, actions = []) {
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
        const entries = (navigatorView ? [...controls, navigatorView] : controls).map(presentControl);
        const sections = groupSettings([
            ...(callbackSetting ? [callbackSetting] : []),
            ...entries.map(({ item }) => item),
            ...links.map(presentLink),
            ...actions,
        ]);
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
                    report("Setting saved.");
                }).catch(error => report(error instanceof Error ? error.message : String(error), true))
                    .finally(() => { changing = false; });
            },
        });
        return {
            render: menu.render,
            invalidate: menu.invalidate,
            handleInput(data) {
                if (changing)
                    return;
                if (callbacks && matchesKey(data, "ctrl+s")) {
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
