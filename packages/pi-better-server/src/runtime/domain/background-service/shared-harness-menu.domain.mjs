// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-harness-menu.ts. Do not edit directly.
import { getKeybindings, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
const verbs = { toggle: "toggle", choice: "change", page: "open", editor: "edit" };
export function createSettingsMenu(options) {
    const { theme } = options;
    const tabs = options.sections.filter(section => section.items.length);
    let tab = Math.max(0, tabs.findIndex(section => section.items.some(item => item.id === options.selected)));
    const positions = tabs.map(section => Math.max(0, section.items.findIndex(item => item.id === options.selected)));
    const activeItem = () => tabs[tab]?.items[positions[tab] ?? 0];
    let feedback = "";
    function tabBar(width) {
        const labels = tabs.map((section, i) => i === tab ? theme.inverse(` ${section.title} `) : theme.fg("muted", section.title));
        let start = tab, end = tab + 1;
        const line = () => [start > 0 ? "‹" : "", ...labels.slice(start, end), end < tabs.length ? "›" : ""].filter(Boolean).join("  ");
        while (start > 0) {
            start--;
            if (visibleWidth(line()) > width) {
                start++;
                break;
            }
        }
        while (end < tabs.length) {
            end++;
            if (visibleWidth(line()) > width) {
                end--;
                break;
            }
        }
        return truncateToWidth(line(), width, "…");
    }
    function renderItem(item, active, width, labelWidth) {
        const value = item.kind === "page" ? [item.value, "›"].filter(Boolean).join(" ")
            : item.kind === "editor" ? "Edit…" : item.value ?? "";
        const link = item.kind === "page" || item.kind === "editor";
        const trailing = active && !link ? theme.inverse(value) : theme.fg(active ? "accent" : "muted", value);
        const label = (active ? "> " : "  ") + theme.fg(active ? "accent" : "text", item.label);
        if (labelWidth + visibleWidth(value) + 4 <= width) {
            return [label + " ".repeat(labelWidth - visibleWidth(item.label) + 2) + trailing];
        }
        return [truncateToWidth(label, width, "…"), truncateToWidth("    " + trailing, width, "…")];
    }
    return {
        report(text, error = false) { feedback = theme.fg(error ? "error" : "text", text); },
        invalidate() { },
        handleInput(data) {
            const kb = getKeybindings();
            if (kb.matches(data, "tui.select.cancel")) {
                options.back();
                return;
            }
            const section = tabs[tab];
            if (!section)
                return;
            const cursor = positions[tab];
            if (matchesKey(data, "left") || matchesKey(data, "shift+tab"))
                tab = (tab + tabs.length - 1) % tabs.length;
            else if (matchesKey(data, "right") || matchesKey(data, "tab"))
                tab = (tab + 1) % tabs.length;
            else if (kb.matches(data, "tui.select.up"))
                positions[tab] = (cursor + section.items.length - 1) % section.items.length;
            else if (kb.matches(data, "tui.select.down"))
                positions[tab] = (cursor + 1) % section.items.length;
            else if (kb.matches(data, "tui.select.confirm") || matchesKey(data, "space")) {
                options.activate(section.items[cursor]);
                return;
            }
            else
                return;
            feedback = "";
        },
        render(width) {
            const w = Math.max(1, width);
            const title = theme.bold(theme.fg("text", options.title));
            const item = activeItem();
            const section = tabs[tab];
            const cursor = positions[tab] ?? 0;
            if (!item || !section)
                return [title, "  No settings available"].map(line => truncateToWidth(line, w));
            // Inline settings share the terminal with the conversation, work panels and Pi footer.
            const height = Math.max(1, Math.floor(options.height() * 2 / 3));
            const labelWidth = Math.max(...section.items.map(row => visibleWidth(row.label)));
            const lines = section.items.map((row, i) => renderItem(row, i === cursor, w, labelWidth));
            const focused = lines[cursor];
            if (height < focused.length + 2)
                return focused.slice(0, height);
            const indent = "  ";
            const wrap = (s) => wrapTextWithAnsi(s, Math.max(1, w - indent.length)).map(line => indent + line);
            const help = item.description ? wrap(item.description) : [];
            const kb = getKeybindings();
            const key = (binding) => {
                const name = kb.getKeys(binding)[0] ?? "";
                return name === "escape" ? "Esc" : name.length > 1 ? name.charAt(0).toUpperCase() + name.slice(1) : name;
            };
            const confirm = key("tui.select.confirm");
            const cancel = key("tui.select.cancel");
            const action = [confirm, confirm === "Space" ? "" : "Space"].filter(Boolean).join("/");
            const hint = wrap([tabs.length > 1 ? "←/→ tab" : "", action + " to " + verbs[item.kind], cancel && cancel + " back"].filter(Boolean).join(" · "));
            const status = feedback ? wrap(feedback) : [];
            const header = [title, tabBar(w)];
            const footRoom = Math.max(0, height - header.length - focused.length - 1);
            const keys = [...status, ...hint.map(line => theme.fg("dim", line))].slice(0, footRoom);
            const details = help.slice(0, Math.max(0, Math.min(Math.floor(height / 3), footRoom - keys.length - 1)));
            const footer = [...details, ...(details.length ? [""] : []), ...keys];
            if (footer.length)
                footer.unshift("");
            const budget = Math.max(focused.length, height - header.length - footer.length);
            let first = cursor, used = focused.length;
            while (first > 0 && used + lines[first - 1].length <= budget)
                used += lines[--first].length;
            const body = lines.slice(first).flat().slice(0, budget);
            return [...header, ...body, ...footer]
                .map(line => truncateToWidth(line, w, "…"));
        },
    };
}
