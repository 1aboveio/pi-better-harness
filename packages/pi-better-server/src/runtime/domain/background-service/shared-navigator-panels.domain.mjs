// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-navigator-panels.ts. Do not edit directly.
import { randomUUID } from "node:crypto";
import { readHarnessSetting, updateHarnessSetting } from "./shared-harness-settings.domain.mjs";
export const NAVIGATOR_PANEL_WIDGET_KEY = "background-work-list";
export const NAVIGATOR_ENTRY_TYPE = "pi-better-harness-navigator-panels";
export const NAVIGATOR_STICKY_SETTING_ID = "navigator-sticky";
const HOVER_WATCH = Symbol.for("pi-better-harness.navigator.hover-watch");
export function createNavigatorPointer(tui, onExit) {
    const host = tui;
    function write(shape) {
        const name = shape === "col-resize" ? "ew-resize" : shape ?? (process.env.TERM_PROGRAM === "ghostty" ? "default" : "");
        host.terminal?.write?.(`\x1b]22;${name}\x1b\\`);
    }
    function leave() {
        update();
        onExit?.();
    }
    function update(shape) {
        const current = host[HOVER_WATCH];
        if (!shape) {
            if (current?.leave === leave) {
                current.stop();
                write();
            }
            return;
        }
        if (current) {
            current.claimed = true;
            current.leave = leave;
            if (current.shape !== shape) {
                current.shape = shape;
                write(shape);
            }
            return;
        }
        const dispatch = host.handleViewportInput;
        const watch = {
            leave, shape, claimed: true,
            stop() {
                if (dispatch && host.handleViewportInput === observe)
                    host.handleViewportInput = dispatch;
                delete host[HOVER_WATCH];
            },
        };
        function observe(data) {
            if (data !== "\x1b[O" && !data.startsWith("\x1b[<35;"))
                return dispatch.call(this, data);
            const previous = watch.leave;
            watch.claimed = false;
            try {
                return dispatch.call(this, data);
            }
            finally {
                if (!watch.claimed || watch.leave !== previous)
                    previous();
            }
        }
        host[HOVER_WATCH] = watch;
        if (dispatch)
            host.handleViewportInput = observe;
        write(shape);
    }
    return update;
}
const KEY = Symbol.for("pi-better-harness.navigator-panels.state");
function state() {
    const global = globalThis;
    return global[KEY] ??= { panels: new Map(), owners: new Map(), sticky: true, mounted: false, pendingAnchor: false, generation: 0, ranges: [] };
}
function parsePreference(value) {
    if (value === undefined)
        return { version: 1, sticky: true };
    const preference = value;
    if (!preference || preference.version !== 1 || typeof preference.sticky !== "boolean") {
        throw new Error("Navigator preference must contain version 1 and a boolean sticky value.");
    }
    return { version: 1, sticky: preference.sticky };
}
function canScroll(pi) {
    return typeof pi?.registerEntryRenderer === "function" && typeof pi?.appendEntry === "function";
}
function isTui(ctx) {
    return ctx?.mode === "tui" && ctx.hasUI && typeof ctx.ui?.setWidget === "function";
}
function disposePanels(s) {
    for (const panel of s.panels.values()) {
        try {
            panel.component?.dispose?.();
        }
        catch { }
        panel.component = undefined;
    }
    s.ranges = [];
    s.pointerPanel = undefined;
}
function orderedPanels(s) {
    const rank = (key) => key === "pi-better-goal" ? 0 : key === "pi-better-plan" ? 1 : 2;
    return [...s.panels.entries()].sort(([a], [b]) => rank(a) - rank(b)).map(([, panel]) => panel);
}
function buildPanels(s) {
    if (!s.tui || !s.theme)
        return;
    for (const panel of orderedPanels(s))
        panel.component ??= panel.factory(s.tui, s.theme, { availableRows: () => s.availableRows ?? Infinity });
}
function rowsAfter(root, target, width) {
    if (root === target)
        return 0;
    const children = root.children;
    if (!children)
        return undefined;
    for (let i = children.length - 1; i >= 0; i--) {
        const after = rowsAfter(children[i], target, width);
        if (after !== undefined)
            return after + children.slice(i + 1).reduce((sum, child) => sum + child.render(width).length, 0);
    }
    return undefined;
}
function renderPanels(s, width) {
    buildPanels(s);
    const lines = [];
    s.ranges = [];
    const after = s.sticky && s.tui && s.host ? rowsAfter(s.tui, s.host, width) : undefined;
    const height = s.tui?.terminal?.rows;
    const budget = after !== undefined && height ? Math.max(0, height - after) : Infinity;
    for (const panel of orderedPanels(s)) {
        if (!panel.component)
            continue;
        s.availableRows = Math.max(0, budget - lines.length);
        const rendered = panel.component.render(width);
        s.ranges.push({ start: lines.length, end: lines.length + rendered.length, component: panel.component });
        lines.push(...rendered);
    }
    return lines;
}
function mouse(s, event) {
    const range = s.ranges.find(range => event.y >= range.start && event.y < range.end);
    const panel = event.type === "leave" ? undefined : range?.component;
    const previous = s.pointerPanel;
    let cleared = false;
    if (event.type === "move" || event.type === "leave") {
        if (previous && previous !== panel)
            cleared = previous.handleMouse?.({ ...event, type: "leave" })?.render === true;
        s.pointerPanel = panel;
    }
    const result = range && panel?.handleMouse?.({ ...event, y: event.y - range.start });
    return cleared ? { handled: true, render: true } : result;
}
function restoreAnchor(ctx) {
    let anchor;
    for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
        if (entry.type !== "custom" || entry.customType !== NAVIGATOR_ENTRY_TYPE)
            continue;
        const data = entry.data;
        if (data?.version === 1 && typeof data.anchor === "string")
            anchor = data.anchor;
    }
    return anchor;
}
function appendAnchor(s) {
    if (s.sticky || s.anchor || !canScroll(s.pi))
        return;
    const anchor = randomUUID();
    s.anchor = anchor;
    try {
        s.pi.appendEntry(NAVIGATOR_ENTRY_TYPE, { version: 1, anchor });
    }
    catch (error) {
        s.anchor = undefined;
        throw error;
    }
}
function scheduleAnchor(s) {
    if (s.anchor || s.pendingAnchor || s.sticky)
        return;
    s.pendingAnchor = true;
    const generation = s.generation;
    queueMicrotask(() => {
        if (generation !== s.generation)
            return;
        s.pendingAnchor = false;
        if (!s.sticky && s.panels.size)
            appendAnchor(s);
    });
}
function clearHost(s) {
    s.generation++;
    s.pendingAnchor = false;
    try {
        if (s.mounted && isTui(s.ctx))
            s.ctx.ui.setWidget(NAVIGATOR_PANEL_WIDGET_KEY, undefined);
    }
    catch { }
    disposePanels(s);
    s.mounted = false;
    s.tui = undefined;
    s.host = undefined;
    s.theme = undefined;
}
function adoptContext(s, ctx) {
    if (s.ui && s.ui !== ctx.ui) {
        clearHost(s);
        s.panels.clear();
        s.anchor = undefined;
    }
    s.ctx = ctx;
    s.ui = ctx.ui;
}
function mountHost(s) {
    if (!isTui(s.ctx) || s.mounted || !s.panels.size)
        return;
    s.mounted = true;
    s.ctx.ui.setWidget(NAVIGATOR_PANEL_WIDGET_KEY, (tui, theme) => {
        if (s.tui !== tui || s.theme !== theme)
            disposePanels(s);
        s.tui = tui;
        s.theme = theme;
        buildPanels(s);
        const host = {
            render(width) {
                const lines = renderPanels(s, width);
                if (s.sticky)
                    return lines;
                if (lines.length)
                    scheduleAnchor(s);
                return [];
            },
            handleMouse: (event) => s.sticky ? mouse(s, event) : undefined,
            invalidate() {
                for (const panel of s.panels.values())
                    panel.component?.invalidate();
            },
            dispose() { disposePanels(s); s.mounted = false; },
        };
        s.host = host;
        return host;
    }, { placement: "aboveEditor" });
}
function changeSticky(value, ctx) {
    if (!isTui(ctx))
        return;
    if (value !== "On" && value !== "Off")
        throw new Error("Sticky navigator expects On or Off.");
    const s = state();
    if (value === "Off" && !canScroll(s.pi)) {
        throw new Error("Scrolling navigator requires a Pi version with registerEntryRenderer support.");
    }
    updateHarnessSetting("navigator", current => {
        parsePreference(current);
        return { version: 1, sticky: value === "On" };
    });
    adoptContext(s, ctx);
    if (s.sticky && value === "Off")
        s.anchor = undefined;
    s.sticky = value === "On";
    refreshNavigatorPanels(ctx);
}
export function initializeNavigatorPanels(pi) {
    const s = state();
    if (s.owners.has(pi))
        return;
    if (canScroll(pi))
        pi.registerEntryRenderer(NAVIGATOR_ENTRY_TYPE, (entry) => {
            const data = entry.data;
            if (data?.version !== 1 || !data.anchor)
                return undefined;
            return {
                render: width => !s.sticky && data.anchor === s.anchor ? renderPanels(s, width) : [],
                handleMouse: event => !s.sticky && data.anchor === s.anchor ? mouse(s, event) : undefined,
                invalidate() { for (const panel of s.panels.values())
                    panel.component?.invalidate(); },
            };
        });
    s.control ??= {
        id: NAVIGATOR_STICKY_SETTING_ID, label: "Sticky navigator", values: ["On", "Off"],
        get: () => state().sticky ? "On" : "Off", change: changeSticky,
    };
    const owner = { pi };
    s.owners.set(pi, owner);
    const register = () => pi.events?.emit?.("harness-settings:register", s.control);
    owner.stop = pi.events?.on?.("harness-settings:request", register);
    register();
    pi.on("session_start", (_event, ctx) => {
        if (!isTui(ctx))
            return;
        owner.ui = ctx.ui;
        s.pi = pi;
        try {
            s.sticky = parsePreference(readHarnessSetting("navigator")).sticky;
        }
        catch {
            s.sticky = true;
        }
        if (!canScroll(pi))
            s.sticky = true;
        adoptContext(s, ctx);
        s.anchor = restoreAnchor(ctx);
    });
    pi.on("session_tree", (_event, ctx) => {
        if (!isTui(ctx))
            return;
        adoptContext(s, ctx);
        s.anchor = restoreAnchor(ctx);
        refreshNavigatorPanels(ctx);
    });
    pi.on("session_shutdown", () => {
        owner.stop?.();
        s.owners.delete(pi);
        if (!owner.ui || owner.ui !== s.ui)
            return;
        for (const peer of s.owners.values()) {
            if (peer.ui !== s.ui)
                continue;
            if (s.pi === pi)
                s.pi = peer.pi;
            return;
        }
        clearHost(s);
        s.panels.clear();
        s.anchor = undefined;
        s.ctx = undefined;
        s.ui = undefined;
        s.pi = undefined;
    });
}
export function setNavigatorPanel(ctx, key, content, _options) {
    const s = state();
    if (!isTui(ctx))
        return;
    adoptContext(s, ctx);
    s.panels.get(key)?.component?.dispose?.();
    if (content)
        s.panels.set(key, { factory: content });
    else
        s.panels.delete(key);
    if (!s.panels.size) {
        clearHost(s);
        return;
    }
    mountHost(s);
    buildPanels(s);
    s.tui?.requestRender?.();
}
export function refreshNavigatorPanels(ctx) {
    if (ctx && !isTui(ctx))
        return;
    const s = state();
    if (ctx)
        adoptContext(s, ctx);
    mountHost(s);
    s.tui?.requestRender?.(true);
}
export function __resetNavigatorPanelsForTests() {
    const s = state();
    clearHost(s);
    for (const owner of s.owners.values())
        owner.stop?.();
    s.owners.clear();
    s.panels.clear();
    s.pi = undefined;
    s.ctx = undefined;
    s.ui = undefined;
    s.anchor = undefined;
    s.sticky = true;
    s.control = undefined;
}
