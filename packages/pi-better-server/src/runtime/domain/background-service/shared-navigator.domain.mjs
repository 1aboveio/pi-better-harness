// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-navigator.ts. Do not edit directly.
import { stripVTControlCharacters } from "node:util";
import { truncateToWidth as piTruncateToWidth, visibleWidth as piVisibleWidth } from "@earendil-works/pi-tui";
import { readHarnessSetting, updateHarnessSetting } from "./shared-harness-settings.domain.mjs";
import { createRenderScheduler } from "./shared-render-scheduler.domain.mjs";
import { createNavigatorPointer, setNavigatorPanel } from "./shared-navigator-panels.domain.mjs";
export default function navigatorExtension() {
}
export function getNavigatorView() { return state().view ?? "flatten"; }
export function loadNavigatorView() {
    const value = readHarnessSetting("navigatorView");
    state().view = value === "tree" ? "tree" : "flatten";
}
export function setNavigatorView(value) {
    if (value !== "tree" && value !== "flatten")
        throw new Error("View must be tree or flatten.");
    updateHarnessSetting("navigatorView", () => value);
    state().view = value;
    refreshBackgroundWorkNavigator();
}
export function createTerminalRowRetention(retentionMs = 30_000) {
    const held = new Map();
    const dismissed = new Set();
    return {
        clear() { held.clear(); dismissed.clear(); },
        dismiss(id) { held.delete(id); dismissed.add(id); },
        merge(rows, now) {
            const result = [];
            const present = new Set(rows.map(row => row.id));
            for (const id of dismissed)
                if (!present.has(id))
                    dismissed.delete(id);
            for (const row of rows) {
                if (dismissed.has(row.id))
                    continue;
                const terminal = ["completed", "succeeded", "failed", "cancelled", "killed", "lost", "timed_out", "closed"].includes(row.status);
                if (!terminal) {
                    held.delete(row.id);
                    result.push(row);
                    continue;
                }
                let entry = held.get(row.id);
                if (!entry) {
                    entry = { row, until: now + retentionMs };
                    held.set(row.id, entry);
                }
                entry.row = { ...row, expiresAt: entry.until };
                if (now < entry.until)
                    result.push(entry.row);
            }
            for (const [id, entry] of held) {
                if (present.has(id))
                    continue;
                if (now < entry.until)
                    result.push(entry.row);
                else
                    held.delete(id);
            }
            return result;
        },
    };
}
export async function observeNavigatorLaunch(ctx, providerId, key, name, launch) {
    const scope = JSON.stringify([ctx.cwd, ctx.sessionManager?.getSessionId?.()]);
    const report = (error) => {
        const s = state();
        if (!isNavigatorUiAvailable(s.uiCtx) || s.observationScope !== scope)
            return;
        const id = `launch-error-${key}`;
        const primary = error instanceof Error ? error.message : String(error);
        const failures = s.launchFailures ??= new Map();
        const identity = rowKey(providerId, id);
        failures.set(identity, { providerId, id, name, status: "failed", statusTone: "failed", kind: "launch-error", elapsed: "", primary,
            secondary: "Launch failed or was not confirmed; inspect before retrying.", sortStartedAt: Date.now() });
        if (failures.size > 128)
            failures.delete(failures.keys().next().value);
        refreshBackgroundWorkNavigator();
    };
    try {
        const result = await launch();
        const response = result;
        if (response?.isError)
            report(response.content?.filter(item => item.type === "text").map(item => item.text).join("\n") || "Launch request failed");
        return result;
    }
    catch (error) {
        report(error);
        throw error;
    }
}
const GLOBAL_KEY = Symbol.for("pi-better-harness.navigator.state");
const FACTORY_MARK = "__piBetterHarnessNavigatorFactory";
const FACTORY_REFRESH = "__piBetterHarnessNavigatorRefresh";
export const NAVIGATOR_STATUS_KEY = "background-work-nav";
export const CLOSE_CONFIRM_STATUS_KEY = "background-work-close";
export const MAIN_LIST_WIDGET_KEY = "background-work-list";
export const DETAIL_TICK_MS = 10_000;
export const MAIN_LIST_REFRESH_MS = 1_000;
export const CLOSE_ARM_MS = 3000;
export const DEFAULT_LOG_TAIL_ROWS = 25;
export const LOG_TAIL_ROW_CHOICES = [10, 25];
const MAIN_LIST_FALLBACK_WIDTH = 100;
const DETAIL_OVERLAY_BOTTOM_MARGIN_ROWS = 0;
const EVIDENCE_SECTION_ID = "__evidence__";
const RUNNING_DOT_GLYPH = "●";
function state() {
    const g = globalThis;
    if (!g[GLOBAL_KEY]) {
        g[GLOBAL_KEY] = { providers: new Map(), unsubscribers: new Map() };
    }
    return g[GLOBAL_KEY];
}
export function registerBackgroundWorkProvider(provider) {
    const s = state();
    const token = Symbol(provider.id);
    (s.registrationTokens ??= new Map()).set(provider.id, token);
    unsubscribeProvider(s, provider.id);
    s.providers.set(provider.id, provider);
    subscribeProvider(s, provider);
    refreshBackgroundWorkNavigator();
    return () => {
        if (state().registrationTokens?.get(provider.id) === token)
            unregisterBackgroundWorkProvider(provider.id);
    };
}
export function unregisterBackgroundWorkProvider(id) {
    const s = state();
    unsubscribeProvider(s, id);
    s.providers.delete(id);
    s.registrationTokens?.delete(id);
    refreshBackgroundWorkNavigator();
}
function unsubscribeProvider(s, id) {
    const stop = s.unsubscribers.get(id);
    s.unsubscribers.delete(id);
    s.providerRows?.delete(id);
    s.pendingChanges?.lists.delete(id);
    try {
        stop?.();
    }
    catch { }
}
function routeChange(scope, change, apply) {
    if (scope.sessionMatches?.() === false || scope.workspace !== change.workspace
        || change.sessionId !== undefined && scope.sessionId !== change.sessionId)
        return;
    if (!change.branchId && !change.branchIds) {
        apply();
        return;
    }
    const match = () => {
        if ((!change.branchId || scope.includesBranch(change.branchId))
            && (!change.branchIds || change.branchIds.some(id => scope.includesBranch(id))))
            apply();
    };
    if (scope.currentOrDefer?.(match) !== false)
        match();
}
function pendingChanges(s) {
    if (s.pendingChanges)
        return s.pendingChanges;
    const batch = { lists: new Set() };
    s.pendingChanges = batch;
    function flush() {
        if (s.pendingChanges !== batch)
            return;
        if (s.visibleScope?.currentOrDefer?.(flush) === false)
            return;
        s.pendingChanges = undefined;
        try {
            const listChanged = batch.lists.size > 0 && refreshMainListWidget(batch.lists, false);
            if (!batch.detail?.() && listChanged)
                requestScopedRender(s.mainListRequestRender);
        }
        catch { }
    }
    queueMicrotask(flush);
    return batch;
}
function requestScopedRender(request) {
    const s = state();
    if (!request || s.scopedRenderPending)
        return;
    s.scopedRenderPending = true;
    request();
}
function subscribeProvider(s, provider) {
    const scope = s.visibleScope;
    if (!scope || !provider.onVisibleChanged)
        return;
    let active = true;
    let registering = true;
    let listRevision;
    try {
        const stop = provider.onVisibleChanged(change => {
            if (!active || registering || s.visibleScope !== scope)
                return;
            if (!change) {
                refreshBackgroundWorkNavigator();
                return;
            }
            if (!s.overlay && (change.view === "detail" || listRevision === change.revision))
                return;
            routeChange(scope, change, () => {
                if (!active || s.visibleScope !== scope)
                    return;
                if (change.view !== "detail" && listRevision !== change.revision) {
                    listRevision = change.revision;
                    pendingChanges(s).lists.add(provider.id);
                }
                if (change.view !== "list")
                    s.overlay?.notify(provider.id, change);
            });
        }, scope);
        s.unsubscribers.set(provider.id, () => { active = false; stop(); });
    }
    catch {
        active = false;
    }
    finally {
        registering = false;
    }
}
function resetVisibleScope(s) {
    s.visibleScope?.dispose?.();
    s.visibleScope = undefined;
    s.pendingChanges = undefined;
    s.scopedRenderPending = false;
    try {
        s.dispose?.();
    }
    catch { }
    for (const id of s.unsubscribers.keys())
        unsubscribeProvider(s, id);
    s.providerRows?.clear();
}
function observeSessionMutations(manager, observe) {
    if (typeof manager?.getLeafEntry !== "function" || typeof manager.getLeafId !== "function" || typeof manager.getBranch !== "function")
        return;
    const required = ["appendMessage", "appendCustomEntry", "branch", "resetLeaf", "branchWithSummary", "newSession", "setSessionFile"];
    const methods = new Map();
    try {
        for (let source = manager; source && source !== Object.prototype; source = Object.getPrototypeOf(source)) {
            for (const name of Object.getOwnPropertyNames(source)) {
                if ((/^append[A-Z]/.test(name) || required.includes(name) || name === "createBranchedSession") && !methods.has(name)) {
                    methods.set(name, Object.getOwnPropertyDescriptor(source, name));
                }
            }
        }
    }
    catch {
        return;
    }
    if (!required.every(name => methods.has(name)))
        return;
    const installed = [];
    let active = true;
    let broken = false;
    let depth = 0;
    function dispose() {
        active = false;
        for (const { name, previous, wrapper } of installed) {
            try {
                if (Object.getOwnPropertyDescriptor(manager, name)?.value !== wrapper)
                    continue;
                if (previous)
                    Object.defineProperty(manager, name, previous);
                else
                    Reflect.deleteProperty(manager, name);
            }
            catch { }
        }
    }
    try {
        for (const [name, descriptor] of methods) {
            const previous = Object.getOwnPropertyDescriptor(manager, name);
            if (typeof descriptor.value !== "function" || !descriptor.writable || (previous ? !previous.configurable : !Object.isExtensible(manager))) {
                dispose();
                return;
            }
            const original = descriptor.value;
            const wrapper = function (...args) {
                if (!active || this !== manager)
                    return Reflect.apply(original, this, args);
                let before;
                try {
                    before = manager.getLeafId();
                }
                catch {
                    broken = true;
                }
                let succeeded = false;
                let result;
                depth++;
                try {
                    result = Reflect.apply(original, this, args);
                    succeeded = true;
                    return result;
                }
                finally {
                    depth--;
                    if (active && !broken) {
                        try {
                            observe({ name, before, result, succeeded });
                        }
                        catch {
                            broken = true;
                        }
                    }
                }
            };
            Object.defineProperty(manager, name, { configurable: true, writable: true, enumerable: previous?.enumerable ?? false, value: wrapper });
            installed.push({ name, previous, wrapper });
        }
    }
    catch {
        dispose();
        return;
    }
    return {
        mutating: () => depth > 0,
        intact() {
            try {
                return !broken && installed.every(({ name, wrapper }) => Object.getOwnPropertyDescriptor(manager, name)?.value === wrapper);
            }
            catch {
                return false;
            }
        },
        dispose,
    };
}
function bindVisibleScope(s, ctx) {
    const manager = ctx.sessionManager;
    const sessionId = manager?.getSessionId?.();
    const sessionMatches = () => manager?.getSessionId?.() === sessionId;
    const getLeaf = () => manager?.getLeafId?.();
    let leaf = getLeaf() ?? null;
    let indexedLeaf = leaf;
    const readBranch = () => new Map(manager?.getBranch?.().map(entry => [entry.id, entry.parentId ?? null]));
    let parents = readBranch();
    let work;
    let scheduled;
    const deferred = new Set();
    let overflowed = false;
    const indexedManager = typeof manager?.getEntry === "function";
    let verified = leaf === null || parents.has(leaf);
    let disposed = false;
    let mounted = false;
    let resumeQueued = false;
    let observation;
    function observeMutation({ name, before, result, succeeded }) {
        if (!sessionMatches()) {
            verified = false;
            return;
        }
        if (!succeeded) {
            if (getLeaf() !== before)
                verified = false;
        }
        else if (!name.startsWith("append")) {
            const next = getLeaf() ?? null;
            if (next !== indexedLeaf || !verified || name === "setSessionFile" || name === "newSession") {
                leaf = indexedLeaf = next;
                parents = leaf === null ? new Map() : readBranch();
                verified = leaf === null || parents.has(leaf);
                s.pendingChanges = undefined;
                s.providerRows?.clear();
                s.terminalRows?.clear();
                try {
                    s.dispose?.();
                }
                catch { }
            }
        }
        else {
            const entry = manager.getLeafEntry();
            if (entry?.id !== indexedLeaf) {
                const returnedId = typeof result === "string" ? result : result?.id;
                if (verified && entry && entry.parentId === indexedLeaf && (returnedId === undefined || returnedId === entry.id)) {
                    parents.set(entry.id, entry.parentId);
                    leaf = indexedLeaf = entry.id;
                }
                else if (entry || indexedLeaf !== null)
                    verified = false;
            }
        }
        if (verified && !resumeQueued && (deferred.size || overflowed)) {
            resumeQueued = true;
            queueMicrotask(() => {
                resumeQueued = false;
                if (!disposed && isCurrent())
                    resumeDeferred();
            });
        }
    }
    function isCurrent() {
        if (observation) {
            if (observation.mutating())
                return false;
            try {
                if (getLeaf() !== indexedLeaf || !sessionMatches() || !observation.intact())
                    verified = false;
            }
            catch {
                verified = false;
            }
            return verified;
        }
        if (!sessionMatches())
            return false;
        const next = getLeaf() ?? null;
        if (!mounted && indexedManager && (work || next !== indexedLeaf)) {
            parents = next === null ? new Map() : readBranch();
            leaf = indexedLeaf = next;
            work = undefined;
        }
        if (!indexedManager && next !== indexedLeaf) {
            const entry = manager?.getLeafEntry?.();
            if (!entry || entry.id !== next || entry.parentId !== indexedLeaf)
                parents.clear();
            if (next !== null)
                parents.set(next, entry?.parentId ?? null);
            leaf = indexedLeaf = next;
        }
        return !work && next === indexedLeaf;
    }
    function advance() {
        const next = getLeaf() ?? null;
        if (!work && next === indexedLeaf)
            return;
        const update = work ??= { target: next, cursor: next, suffix: [], phase: "walk" };
        for (let budget = 8; budget > 0;) {
            if (update.phase === "walk") {
                if (!update.cursor || parents.has(update.cursor)) {
                    update.phase = "trim";
                    continue;
                }
                const entry = manager.getEntry(update.cursor);
                if (!entry) {
                    update.cursor = null;
                    update.phase = "trim";
                    continue;
                }
                update.suffix.push(update.cursor);
                update.cursor = entry.parentId;
            }
            else if (update.phase === "trim") {
                if (!leaf || leaf === update.cursor) {
                    update.phase = "append";
                    continue;
                }
                const old = leaf;
                leaf = parents.get(old) ?? null;
                parents.delete(old);
            }
            else {
                const id = update.suffix.pop();
                if (!id) {
                    indexedLeaf = update.target;
                    work = undefined;
                    return;
                }
                parents.set(id, leaf);
                leaf = id;
            }
            budget--;
        }
    }
    function resumeDeferred() {
        const callbacks = [...deferred];
        deferred.clear();
        const resync = overflowed;
        overflowed = false;
        if (resync)
            refreshBackgroundWorkNavigator(ctx);
        else
            for (const callback of callbacks) {
                try {
                    callback();
                }
                catch { }
            }
    }
    function schedule() {
        scheduled = setImmediate(() => {
            scheduled = undefined;
            if (!sessionMatches())
                return;
            advance();
            if (!isCurrent()) {
                schedule();
                return;
            }
            resumeDeferred();
        });
        scheduled.unref();
    }
    s.visibleScope = {
        workspace: ctx.cwd, sessionId, manager, sessionMatches,
        includesBranch: id => isCurrent() && parents.has(id),
        currentOrDefer(resume) {
            if (isCurrent())
                return true;
            if (!mounted)
                return !sessionMatches();
            if (!observation && !scheduled) {
                if (!sessionMatches())
                    return true;
                advance();
                if (isCurrent())
                    return true;
                schedule();
            }
            if (deferred.size < 256)
                deferred.add(resume);
            else
                overflowed = true;
            return false;
        },
        setMounted(next) {
            if (disposed || mounted === next)
                return;
            if (next) {
                if (!isCurrent())
                    return;
                verified = indexedLeaf === null || parents.has(indexedLeaf);
                mounted = true;
                observation = observeSessionMutations(manager, observeMutation);
            }
            else {
                mounted = false;
                observation?.dispose();
                observation = undefined;
                if (scheduled)
                    clearImmediate(scheduled);
                scheduled = undefined;
                if (deferred.size || overflowed)
                    resumeDeferred();
            }
        },
        dispose() {
            disposed = true;
            observation?.dispose();
            if (scheduled)
                clearImmediate(scheduled);
            deferred.clear();
        },
    };
    for (const provider of s.providers.values())
        subscribeProvider(s, provider);
}
export function refreshNavigatorScope(ctx) {
    const s = state();
    if (!isNavigatorUiAvailable(ctx) || s.uiCtx?.ui !== ctx.ui)
        return;
    resetVisibleScope(s);
    s.terminalRows?.clear();
    s.uiCtx = ctx;
    s.observationScope = JSON.stringify([ctx.cwd, ctx.sessionManager?.getSessionId?.()]);
    bindVisibleScope(s, ctx);
    refreshMainListWidget();
}
export function isNavigatorUiAvailable(ctx) {
    if (!ctx)
        return false;
    try {
        return Boolean(ctx.mode === "tui" && ctx.hasUI === true && ctx.ui);
    }
    catch {
        return false;
    }
}
export function navigatorFooterHint(_count) {
    return null;
}
export function applyNavigatorFooter(ui, count) {
    return navigatorFooterHint(count);
}
export function applyCloseConfirmFooter(ui, hint) {
    return hint ?? null;
}
function registerEditorToggle(ctx, key, toggle) {
    const s = state();
    const control = { ...toggle, ui: ctx.ui };
    const refresh = () => {
        if (s.uiCtx?.ui === ctx.ui)
            s.editorRequestRender?.();
    };
    s[key] = control;
    refresh();
    return {
        refresh() { if (s[key] === control)
            refresh(); },
        dispose() {
            if (s[key] !== control)
                return;
            s[key] = undefined;
            refresh();
        },
    };
}
export function registerNavigatorToolStyle(ctx, style) {
    return registerEditorToggle(ctx, "toolStyle", style);
}
export function registerNavigatorAutopilot(ctx, toggle) {
    return registerEditorToggle(ctx, "autopilot", toggle);
}
export function ensureBackgroundWorkNavigator(ctx, deps, owner) {
    if (!isNavigatorUiAvailable(ctx))
        return;
    const s = state();
    if (s.view === undefined) {
        try {
            loadNavigatorView();
        }
        catch {
            s.view = "flatten";
        }
    }
    const scope = JSON.stringify([ctx.cwd, ctx.sessionManager?.getSessionId?.()]);
    const scopeChanged = !s.visibleScope || s.observationScope !== scope || s.uiCtx?.ui !== ctx.ui
        || s.visibleScope.manager !== ctx.sessionManager;
    if (scopeChanged)
        resetVisibleScope(s);
    if (s.observationScope !== scope) {
        s.terminalRows?.clear();
        s.launchFailures?.clear();
    }
    s.observationScope = scope;
    s.uiCtx = ctx;
    s.uiOwner = owner;
    s.deps = {
        ...deps,
        createTranscriptComponent: deps.createTranscriptComponent ?? s.deps?.createTranscriptComponent,
    };
    try {
        setNavigatorPanel(ctx, MAIN_LIST_WIDGET_KEY, undefined);
    }
    catch { }
    s.mainListWidgetInstalled = false;
    s.mainListRequestRender = undefined;
    s.mainListRows = undefined;
    s.mainListDeadlineScheduler?.dispose();
    s.mainListDeadlineScheduler = createRenderScheduler(() => refreshMainListWidget());
    installNavigatorEditor(ctx.ui, deps);
    if (scopeChanged)
        bindVisibleScope(s, ctx);
    s.lastHint = undefined;
    refreshBackgroundWorkNavigator(ctx);
}
export function disposeBackgroundWorkNavigator(ctx, owner) {
    const s = state();
    if (owner !== undefined) {
        if (s.uiOwner !== owner)
            return;
    }
    else if (s.uiOwner !== undefined) {
        return;
    }
    else if (ctx !== undefined) {
        if (!isNavigatorUiAvailable(ctx) || (s.uiCtx && ctx.ui !== s.uiCtx.ui))
            return;
    }
    resetVisibleScope(s);
    s.dispose = undefined;
    s.overlay = undefined;
    stopMainListWidget();
    const activeCtx = ctx ?? s.uiCtx;
    s.uiCtx = undefined;
    s.terminalRows?.clear();
    s.launchFailures?.clear();
    s.observationScope = undefined;
    s.uiOwner = undefined;
    if (activeCtx && isNavigatorUiAvailable(activeCtx)) {
        try {
            setNavigatorPanel(activeCtx, MAIN_LIST_WIDGET_KEY, undefined);
        }
        catch { }
    }
    s.lastHint = undefined;
    s.lastMainListLines = undefined;
    s.lastMainListSignature = undefined;
    s.mainListRows = undefined;
    s.mainListDeadlineScheduler?.dispose();
    s.mainListDeadlineScheduler = undefined;
    s.mainListWidgetInstalled = false;
    s.mainListRequestRender = undefined;
    s.resetEditorPointer?.();
    s.resetEditorPointer = undefined;
    s.editorRequestRender = undefined;
    s.editorComponent = undefined;
    s.detailOverlayRows = undefined;
    s.mainListSelectedId = undefined;
    s.mainListFocused = false;
}
export function refreshBackgroundWorkNavigator(ctx) {
    const s = state();
    const activeCtx = isNavigatorUiAvailable(ctx) ? ctx : s.uiCtx;
    if (!isNavigatorUiAvailable(activeCtx))
        return;
    try {
        refreshMainListWidget();
        s.overlay?.refreshDetail();
    }
    catch { }
}
function providers() {
    return [...state().providers.values()].sort((a, b) => a.priority - b.priority || a.label.localeCompare(b.label));
}
function visibleCount() {
    return providers().reduce((sum, provider) => {
        try {
            return sum + Math.max(0, provider.visibleCount());
        }
        catch {
            return sum;
        }
    }, 0);
}
function stopMainListWidget() {
    clearMainListCloseArm();
}
function clearMainListCloseArm() {
    const s = state();
    if (s.mainListCloseArmTimer)
        clearTimeout(s.mainListCloseArmTimer);
    s.mainListCloseArmTimer = undefined;
    if (!s.mainListCloseArm)
        return;
    s.mainListCloseArm = undefined;
}
function refreshMainListWidget(invalidated, request = true) {
    const s = state();
    const ctx = s.uiCtx;
    const deps = s.deps;
    if (!ctx || !deps || !isNavigatorUiAvailable(ctx))
        return false;
    if (s.visibleScope?.currentOrDefer?.(() => refreshMainListWidget(invalidated)) === false)
        return false;
    const now = Date.now();
    const rows = listRows(now, invalidated);
    s.mainListRows = rows;
    s.mainListDeadlineScheduler?.cancel();
    const nextExpiry = rows.reduce((next, row) => {
        if (row.expiresAt === undefined || row.expiresAt <= now)
            return next;
        return next === undefined ? row.expiresAt : Math.min(next, row.expiresAt);
    }, undefined);
    if (rows.length) {
        s.mainListDeadlineScheduler?.schedule(Math.min(MAIN_LIST_REFRESH_MS, nextExpiry === undefined ? Infinity : nextExpiry - now));
    }
    syncMainListSelection(rows);
    refreshBackgroundCloseHint(s.mainListCloseArm, rows);
    s.overlay?.refreshCloseHint?.(rows);
    const showList = rows.length > 0;
    const nextSignature = showList ? mainListSignature(rows, {
        selectedId: s.mainListFocused ? s.mainListSelectedId : undefined,
        focused: s.mainListFocused === true,
        closeHint: rows.some(row => row.navigatorId === s.mainListCloseArm?.id) ? s.mainListCloseArm?.hint : undefined,
    }) : undefined;
    const changed = nextSignature !== s.lastMainListSignature;
    s.lastMainListSignature = nextSignature;
    s.lastMainListLines = rows.length ? ["", ...buildMainListLines(rows, MAIN_LIST_FALLBACK_WIDTH, deps.truncate, themeFg(ctx), {
            selectedId: s.mainListFocused ? s.mainListSelectedId : undefined,
            focused: s.mainListFocused === true,
        })] : undefined;
    if (!showList) {
        if (s.mainListWidgetInstalled) {
            try {
                setNavigatorPanel(ctx, MAIN_LIST_WIDGET_KEY, undefined);
            }
            catch { }
        }
        s.mainListWidgetInstalled = false;
        s.mainListRequestRender = undefined;
        s.scopedRenderPending = false;
        s.lastMainListSignature = undefined;
        s.visibleScope?.setMounted?.(Boolean(s.overlay));
        return false;
    }
    if (!s.mainListWidgetInstalled) {
        try {
            setNavigatorPanel(ctx, MAIN_LIST_WIDGET_KEY, (tui, theme, layout) => createMainListWidget(tui, theme, deps, layout), { placement: "aboveEditor" });
            s.mainListWidgetInstalled = true;
        }
        catch { }
    }
    s.visibleScope?.setMounted?.(s.mainListWidgetInstalled || Boolean(s.overlay));
    if (changed && request) {
        try {
            s.mainListRequestRender?.();
        }
        catch { }
    }
    return changed;
}
function themeFg(ctx) {
    return themeFgFromTheme(ctx.ui.theme);
}
function themeFgFromTheme(theme) {
    const maybeTheme = theme;
    return (color, value) => maybeTheme?.fg ? maybeTheme.fg(color, value) : value;
}
const BACK_TO_MAIN = "← main (Esc)";
const BACK_TARGET = "back-to-main";
function highlightPointerTarget(theme, line, width) {
    const colors = theme;
    const padded = line + " ".repeat(Math.max(0, width - piVisibleWidth(line)));
    const shaded = colors?.bg?.("selectedBg", padded);
    if (shaded && !shaded.startsWith("\x1b[49m"))
        return shaded;
    return colors?.inverse?.(padded) ?? themeFgFromTheme(theme)("accent", padded);
}
const VIEW_TARGET = "navigator-layout";
const VIEW_ICON = "≡ ";
const SWITCH_GAP = "  ";
const STYLE_TARGET = "navigator-tool-style";
const AUTOPILOT_TARGET = "navigator-autopilot";
function switchNavigatorView() {
    try {
        setNavigatorView(getNavigatorView() === "tree" ? "flatten" : "tree");
    }
    catch (error) {
        state().uiCtx?.ui.notify(`Navigator layout: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
    return true;
}
function viewSwitch(width, theme, hovered = false) {
    const tree = getNavigatorView() === "tree";
    const fg = themeFgFromTheme(theme);
    const prefix = width >= 11 ? VIEW_ICON + "View " : width >= 6 ? VIEW_ICON : "";
    const label = fg("dim", prefix) + fg("accent", tree ? "Tree" : "Flat");
    const size = piVisibleWidth(label);
    const text = hovered ? highlightPointerTarget(theme, label, size) : label;
    return { start: width - size, text };
}
function renderViewSwitch(line, width, theme, hovered) {
    const control = viewSwitch(width, theme, hovered);
    if (control.start < 0)
        return line;
    const left = control.start > 1 ? piTruncateToWidth(line, control.start - 1) : "";
    return left + " ".repeat(Math.max(0, control.start - piVisibleWidth(left))) + control.text;
}
function createPointerNavigation(host, targetAt, activate) {
    let hovered;
    let pressed;
    const setPointer = createNavigatorPointer(host, () => {
        if (!hovered)
            return;
        hovered = undefined;
        host.requestRender?.();
    });
    return {
        get hovered() { return hovered; },
        reset() { setPointer(); hovered = undefined; pressed = undefined; },
        handleMouse(event) {
            if (event.type === "move" || event.type === "leave") {
                const target = event.type === "leave" ? undefined : targetAt(event);
                const changed = hovered !== target;
                hovered = target;
                setPointer(target ? "pointer" : undefined);
                return changed || target ? { handled: true, render: changed } : undefined;
            }
            if (event.button !== "left" || event.shift || event.alt || event.ctrl) {
                pressed = undefined;
                return undefined;
            }
            if (event.type === "press") {
                const target = targetAt(event);
                pressed = target ? { target, y: event.y } : undefined;
                return target ? { handled: true, render: false } : undefined;
            }
            if (event.type !== "click")
                return undefined;
            const claim = pressed;
            pressed = undefined;
            if (!claim || claim.y !== event.y || targetAt(event) !== claim.target || !activate(claim.target))
                return undefined;
            return { handled: true, render: true };
        },
    };
}
function createMainListWidget(tui, theme, deps, panelLayout = { availableRows: () => Infinity }) {
    const requestRender = () => tui.requestRender?.();
    state().mainListRequestRender = requestRender;
    let lineOwners = [];
    let lineWidth = MAIN_LIST_FALLBACK_WIDTH;
    const rowAt = (event) => {
        const width = Number.isFinite(event.width) && event.width > 0 ? Math.floor(event.width) : lineWidth;
        if (!Number.isFinite(event.x) || event.x < 0 || event.x >= width)
            return undefined;
        if (!Number.isInteger(event.y) || event.y < 0 || event.y >= lineOwners.length)
            return undefined;
        const id = lineOwners[event.y];
        return id && state().mainListRows?.some((row) => row.navigatorId === id) ? id : undefined;
    };
    const pointer = createPointerNavigation(tui, rowAt, openNavigatorRow);
    return {
        render(width) {
            state().scopedRenderPending = false;
            const rows = state().mainListRows ?? [];
            syncMainListSelection(rows);
            if (!rows.length) {
                state().lastMainListLines = undefined;
                lineOwners = [];
                pointer.reset();
                return [];
            }
            const layout = buildMainListLayout(rows, renderWidth(width), deps.truncate, themeFgFromTheme(theme), {
                selectedId: state().mainListFocused ? state().mainListSelectedId : undefined,
                focused: state().mainListFocused === true,
            });
            const armedRow = rows.find((row) => row.navigatorId === state().mainListCloseArm?.id);
            const hint = armedRow && state().mainListCloseArm?.hint;
            if (hint) {
                layout.lines.push(deps.truncate(`   ${hint}`, renderWidth(width)));
                layout.owners.push(undefined);
            }
            lineWidth = renderWidth(width);
            let rawLines = ["", ...layout.lines];
            lineOwners = [undefined, ...layout.owners];
            const budget = Math.max(0, Math.floor(panelLayout.availableRows()));
            if (rawLines.length > budget) {
                const selected = state().mainListFocused ? lineOwners.indexOf(state().mainListSelectedId) : -1;
                const count = Math.max(0, budget - 1);
                const start = selected >= 0 ? Math.max(0, Math.min(selected - Math.floor(count / 2), rawLines.length - count)) : 2;
                rawLines = rawLines.slice(start, start + count);
                lineOwners = lineOwners.slice(start, start + count);
                const visible = new Set(lineOwners.filter(Boolean));
                if (budget > 0) {
                    const hidden = rows.length - visible.size;
                    rawLines.push(deps.truncate(hidden ? `   +${hidden} tasks` : `   ${rows.length} tasks`, renderWidth(width)));
                    lineOwners.push(undefined);
                }
            }
            const lines = rawLines.map((line, index) => {
                const id = lineOwners[index];
                return pointer.hovered && id === pointer.hovered ? highlightPointerTarget(theme, line, lineWidth) : line;
            });
            state().lastMainListLines = lines;
            return lines;
        },
        handleMouse(event) {
            return pointer.handleMouse(event);
        },
        invalidate() {
            state().lastMainListLines = undefined;
            lineOwners = [];
            pointer.reset();
        },
        dispose() {
            const s = state();
            if (s.mainListRequestRender === requestRender)
                s.mainListRequestRender = undefined;
            lineOwners = [];
            pointer.reset();
        },
    };
}
function renderWidth(width) {
    return Number.isFinite(width) && width > 0 ? Math.floor(width) : MAIN_LIST_FALLBACK_WIDTH;
}
function rowKey(providerId, id) {
    return `${providerId}:${id}`;
}
function splitRowKey(key) {
    const idx = key.indexOf(":");
    if (idx < 0)
        return { providerId: "", id: key };
    return { providerId: key.slice(0, idx), id: key.slice(idx + 1) };
}
function listRows(now = Date.now(), invalidated) {
    const rows = [];
    const cache = state().providerRows ??= new Map();
    for (const provider of providers()) {
        const cached = invalidated?.has(provider.id) === false ? cache.get(provider.id) : undefined;
        let providerRows = cached?.rows ?? [];
        if (!cached)
            try {
                providerRows = provider.listRows(now) ?? [];
            }
            catch {
                providerRows = [];
            }
        const rawRows = providerRows;
        providerRows = [...providerRows, ...[...(state().launchFailures?.values() ?? [])].filter(row => row.providerId === provider.id)];
        const retention = state().terminalRows ??= new Map();
        if (!retention.has(provider.id))
            retention.set(provider.id, createTerminalRowRetention());
        if (isNavigatorUiAvailable(state().uiCtx))
            providerRows = retention.get(provider.id).merge(providerRows, now);
        const orderedProviderRows = [...providerRows].sort((a, b) => b.sortStartedAt - a.sortStartedAt || rowDisplayName(a).localeCompare(rowDisplayName(b)));
        let showSection = cached?.showSection ?? (orderedProviderRows.length > 0 || provider.parentRow !== undefined);
        let parentRow = cached?.parent ?? null;
        if (!cached) {
            try {
                showSection = provider.showSection?.(orderedProviderRows, now) ?? showSection;
            }
            catch {
                showSection = false;
            }
            if (showSection || (getNavigatorView() === "tree" && provider.parentRow)) {
                try {
                    parentRow = provider.parentRow?.(now) ?? null;
                }
                catch {
                    parentRow = null;
                }
            }
            cache.set(provider.id, { rows: rawRows, showSection, parent: parentRow });
        }
        if (!showSection && !(getNavigatorView() === "tree" && provider.parentRow))
            continue;
        if (parentRow) {
            rows.push({
                ...parentRow,
                navigatorId: rowKey(parentRow.providerId, parentRow.id),
                providerLabel: provider.label,
                parentRow: true,
            });
        }
        for (const row of orderedProviderRows) {
            rows.push({ ...row, navigatorId: rowKey(provider.id, row.id), providerLabel: provider.label });
        }
    }
    const conversations = mergeAgentAttempts(rows);
    return getNavigatorView() === "tree" ? treeRows(conversations) : conversations;
}
export function mergeAgentAttempts(rows) {
    const latest = new Map();
    for (const row of rows) {
        if (row.providerId !== "subagents" || !row.agentId)
            continue;
        const previous = latest.get(row.agentId);
        if (!previous || row.sortStartedAt > previous.sortStartedAt
            || (row.sortStartedAt === previous.sortStartedAt && row.id > previous.id))
            latest.set(row.agentId, row);
    }
    return rows.filter(row => row.providerId !== "subagents" || !row.agentId || latest.get(row.agentId) === row);
}
export function treeRows(rows) {
    const agents = new Map();
    for (const row of rows.filter(row => row.providerId === "subagents")) {
        const key = row.agentId ?? row.id;
        const prior = agents.get(key);
        if (!prior || row.sortStartedAt > prior.sortStartedAt)
            agents.set(key, row);
    }
    const tasks = rows.filter(row => row.providerId !== "subagents");
    const ordered = [...agents.entries()].sort(([a], [b]) => a === "main" ? -1 : b === "main" ? 1 : 0);
    const result = [], attached = new Set();
    for (const [key, agent] of ordered) {
        const children = tasks.filter(row => (row.parentAgentId ?? "main") === key);
        result.push({ ...agent, treeDepth: 0 });
        children.forEach((row, i) => { result.push({ ...row, treeDepth: 1, lastChild: i === children.length - 1 }); attached.add(row); });
    }
    const missing = new Map();
    for (const row of tasks)
        if (!attached.has(row)) {
            const key = row.parentAgentId ?? "main";
            missing.set(key, [...(missing.get(key) ?? []), row]);
        }
    for (const [key, children] of missing)
        children.forEach((row, i) => result.push({ ...row,
            treeDepth: 1, lastChild: i === children.length - 1,
            ownerGroupLabel: i === 0 ? (key === "main" ? "Main" : `Agent ${key} · not running`) : undefined }));
    return result;
}
function rowDisplayName(row) {
    return singleLine(row.name || row.id);
}
function syncMainListSelection(rows) {
    const s = state();
    if (rows.length === 0) {
        s.mainListSelectedId = undefined;
        s.mainListFocused = false;
        return;
    }
    if (!s.mainListSelectedId || !rows.some((row) => row.navigatorId === s.mainListSelectedId)) {
        s.mainListSelectedId = rows[0].navigatorId;
    }
}
function selectedMainListRow() {
    const rows = listRows();
    syncMainListSelection(rows);
    return rows.find((row) => row.navigatorId === state().mainListSelectedId) ?? rows[0];
}
function moveMainListSelection(delta) {
    const rows = listRows();
    syncMainListSelection(rows);
    const s = state();
    const idx = rows.findIndex((row) => row.navigatorId === s.mainListSelectedId);
    const next = Math.min(Math.max((idx >= 0 ? idx : 0) + delta, 0), Math.max(0, rows.length - 1));
    const nextId = rows[next]?.navigatorId;
    if (!nextId || nextId === s.mainListSelectedId)
        return false;
    s.mainListSelectedId = nextId;
    return true;
}
function focusMainList() {
    const rows = listRows();
    if (rows.length === 0)
        return;
    const s = state();
    s.mainListSelectedId = rows.find((row) => row.parentRow && row.id === "main")?.navigatorId ?? rows[0].navigatorId;
    s.mainListFocused = true;
    refreshMainListWidget();
}
function unfocusMainList() {
    const s = state();
    if (!s.mainListFocused)
        return;
    s.mainListFocused = false;
    clearMainListCloseArm();
    refreshMainListWidget();
}
function buildMainListLines(rows, width, truncate, fg, options = {}) {
    return buildMainListLayout(rows, width, truncate, fg, options).lines;
}
function buildMainListLayout(rows, width, truncate, fg, options = {}) {
    const lines = [];
    const owners = [];
    const push = (line, owner) => {
        lines.push(line);
        owners.push(owner);
    };
    if (getNavigatorView() === "tree") {
        push(providerGroupLabel("work", fg));
        for (const row of rows) {
            if (row.ownerGroupLabel)
                push(`  ${dim(row.ownerGroupLabel, fg)}`);
            push(formatMainListRow(row, options.focused === true && row.navigatorId === options.selectedId, fg, width), row.navigatorId);
        }
        push("");
        push(shortcutsLine(options.focused === true, fg), VIEW_TARGET);
        return { lines: lines.map(line => safeTruncate(line, width, truncate)), owners };
    }
    const grouped = new Map();
    for (const row of rows) {
        const existing = grouped.get(row.providerLabel) ?? [];
        existing.push(row);
        grouped.set(row.providerLabel, existing);
    }
    const orderedLabels = [...new Set(providers().map((provider) => provider.label).filter((label) => grouped.has(label)))];
    for (const label of grouped.keys())
        if (!orderedLabels.includes(label))
            orderedLabels.push(label);
    for (let i = 0; i < orderedLabels.length; i += 1) {
        const label = orderedLabels[i];
        const group = grouped.get(label);
        if (i > 0)
            push("");
        push(providerGroupLabel(label, fg));
        for (const row of group) {
            const selected = options.focused && row.navigatorId === options.selectedId;
            push(formatMainListRow(row, selected === true, fg, width), row.navigatorId);
        }
    }
    push("");
    push(shortcutsLine(options.focused === true, fg), VIEW_TARGET);
    return { lines: lines.map((line) => safeTruncate(line, width, truncate)), owners };
}
function shortcutsLine(focused, fg) {
    const selected = state().mainListRows?.find(row => row.navigatorId === state().mainListSelectedId);
    const keys = focused
        ? `↑↓ switch · Enter ${selected?.enterAction ?? "detail"}${selected?.readOnly || selected?.parentRow ? "" : ` · x ${selected?.closeAction ?? "stop"}`} · Esc unfocus · v layout`
        : "← work navigator";
    return dim(keys, fg);
}
function providerGroupLabel(label, fg) {
    const normalized = singleLine(label).toLowerCase();
    return fg("warning", normalized);
}
function formatMainListRow(row, selected, fg, width) {
    const prefix = (selected ? fg("accent", "› ") : "  ") + (row.treeDepth === 1 ? dim(`    ${row.lastChild ? "└─" : "├─"} `, fg) : "");
    const name = rowDisplayName(row);
    const summary = singleLine(rowSummary(row));
    const status = fg(toneColor(row.statusTone, row.status), statusGlyph(row));
    const elapsed = singleLine(row.elapsed || "-");
    const elapsedWidth = Math.min(Math.max(piVisibleWidth(elapsed), 4), 12);
    const statusWidth = 2;
    const leftPrefixWidth = piVisibleWidth(prefix) + statusWidth + 1;
    const textWidth = Math.max(0, width - leftPrefixWidth - elapsedWidth - 2);
    const preferredNameWidth = Math.max(8, Math.ceil(textWidth / 3), textWidth - piVisibleWidth(summary));
    const nameWidth = Math.min(piVisibleWidth(name), textWidth, preferredNameWidth);
    const summaryWidth = textWidth - nameWidth;
    const left = `${prefix}${fit(status, statusWidth)} ${piTruncateToWidth(name, nameWidth)}`;
    const right = `${dim(fitRight(summary, summaryWidth), fg)} ${fitRight(elapsed, elapsedWidth)}`;
    const gap = Math.max(1, width - piVisibleWidth(left) - piVisibleWidth(right));
    return `${left}${" ".repeat(gap)}${right}`;
}
function runningGlyph(row) {
    if (row.kind === "ssh connection")
        return "∞";
    if (row.kind === "watch" || row.kind === "command_watch")
        return "👁";
    if (row.providerId !== "background-tasks")
        return RUNNING_DOT_GLYPH;
    const command = (row.command ?? "").trim().replace(/^(?:\/\S*\/)?(?:ba|z)?sh\s+-[a-z]*c\s+['"]?/, "");
    if (isPollingCommand(command))
        return "👁";
    if (isServerCommand(command) || /^(?:dev|development)[ -]server\b/i.test(row.name ?? ""))
        return "∞";
    return row.treeDepth === 1 ? ">" : RUNNING_DOT_GLYPH;
}
function isPollingCommand(command) {
    if (/^(?:watch\s|gh\s+(?:run\s+watch\b|pr\s+checks\b.*\s--watch\b))/.test(command)
        || /\/watch-pr-delivery\.mjs\s+--repo\b/.test(command))
        return true;
    if (!command.includes("sleep"))
        return false;
    const loop = /(?:^|[;&|(\n])\s*(while|until|for)\s+/.exec(command);
    if (!loop)
        return false;
    const body = command.slice(loop.index + loop[0].length).split(/\bdone\b/, 1)[0];
    if (!/\bsleep(?:\s|\()/.test(body))
        return false;
    return loop[1] === "until" || (loop[1] === "while" && body.startsWith("!"))
        || /\b(?:curl|wget|pg_isready|nc|ping|gh|kubectl|grep|test|probe|check|status|break)\b|\[\s/.test(body);
}
function isServerCommand(command) {
    const start = command.replace(/^(?:cd\s+[^;&\n]+&&\s*)?(?:\w+=\S+\s+)*(?:exec\s+)?/, "");
    return /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|serve|preview)(?:\s|$)/.test(start)
        || /^(?:npx\s+)?(?:vite(?!\s+(?:build|optimize)\b)|next\s+dev|nuxt\s+dev|webpack\s+serve|http-server|serve|uvicorn|python3?\s+-m\s+http\.server)(?:\s|$)/.test(start);
}
function statusGlyph(row) {
    if (row.statusTone === "success")
        return "✓";
    if (row.statusTone === "failed")
        return "✕";
    if (row.statusTone === "warning")
        return "◇";
    if (row.statusTone === "running")
        return runningGlyph(row);
    return "·";
}
function mainListSignature(rows, options = {}) {
    return JSON.stringify({
        view: getNavigatorView(),
        focused: options.focused === true,
        closeHint: options.closeHint ?? null,
        selectedId: options.focused === true ? options.selectedId ?? null : null,
        rows: rows.map((row) => ({
            navigatorId: row.navigatorId,
            providerLabel: row.providerLabel,
            parentAgentId: row.parentAgentId,
            agentId: row.agentId,
            parentRow: row.parentRow === true,
            providerId: row.providerId,
            id: row.id,
            name: row.name ?? null,
            model: row.model ?? null,
            effort: row.effort ?? null,
            tool: row.tool ?? null,
            tokens: row.tokens ?? null,
            command: row.command ?? null,
            status: row.status,
            statusTone: row.statusTone,
            kind: row.kind,
            primary: row.primary,
            secondary: row.secondary ?? null,
            facts: stableFacts(row.facts),
            sortStartedAt: row.sortStartedAt,
        })),
    });
}
function stableFacts(facts) {
    return (facts ?? []).filter((fact) => !/\bleft$/.test(singleLine(fact)));
}
function rowSummary(row) {
    if (getNavigatorView() === "tree" && row.providerId === "background-tasks") {
        return [singleLine(row.status).replaceAll("_", " "), ...(row.facts ?? []).map(singleLine)].join(" · ");
    }
    if (row.providerId === "subagents") {
        const attention = row.facts?.map(singleLine).filter(Boolean);
        if (attention?.length)
            return `${singleLine(row.status)} · ${attention.join(" · ")}`;
        const parts = [];
        if (row.statusTone !== "running" && row.kind !== "main agent")
            parts.push(singleLine(row.status));
        if (row.model)
            parts.push(row.effort ? `${singleLine(row.model)} ${singleLine(row.effort)}` : singleLine(row.model));
        if (row.tool)
            parts.push(singleLine(row.tool));
        if (row.tokens)
            parts.push(singleLine(row.tokens));
        else if (!row.model && !row.tool && row.primary)
            parts.push(singleLine(row.primary));
        if (parts.length)
            return parts.join(" · ");
    }
    const facts = row.facts?.map(singleLine).filter(Boolean).join(" · ");
    if (facts)
        return facts;
    if (row.providerId === "background-tasks") {
        if (row.statusTone === "running")
            return row.kind === "watch" ? "watching condition" : "process running";
        if (row.statusTone === "success")
            return "completed";
        if (row.statusTone === "failed")
            return "failed, inspect log";
        if (row.statusTone === "warning")
            return "needs attention";
        return row.kind || "background task";
    }
    if (row.tokens)
        return row.tokens;
    if (row.primary)
        return row.primary;
    if (row.tool)
        return row.tool;
    if (row.secondary)
        return row.secondary;
    return row.kind || "work item";
}
function fit(value, width) {
    const str = singleLine(value);
    const visible = piVisibleWidth(str);
    if (visible > width)
        return piTruncateToWidth(str, width);
    return str + " ".repeat(width - visible);
}
function fitRight(value, width) {
    const str = singleLine(value);
    const visible = piVisibleWidth(str);
    if (visible > width)
        return piTruncateToWidth(str, width);
    return " ".repeat(width - visible) + str;
}
function singleLine(value) {
    return String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
}
function prepareDetail(navigatorId, options) {
    const { providerId, id } = splitRowKey(navigatorId);
    try {
        state().providers.get(providerId)?.prepareDetail?.(id, options);
    }
    catch { }
}
function detailFor(navigatorId, now = Date.now(), options) {
    const { providerId, id } = splitRowKey(navigatorId);
    const failed = state().launchFailures?.get(navigatorId);
    if (failed)
        return { providerId, id, title: failed.name ?? "Launch failed", status: "failed", statusTone: "failed", metadata: [], evidence: { label: "Launch error", text: failed.primary } };
    const provider = state().providers.get(providerId);
    if (!provider)
        return null;
    try {
        return provider.detail(id, now, options);
    }
    catch {
        return null;
    }
}
function closeFor(row) {
    if (row.parentRow || row.readOnly)
        return { action: "not-closable", providerId: row.providerId, id: row.id };
    const provider = state().providers.get(row.providerId);
    if (state().launchFailures?.delete(row.navigatorId)) {
        state().terminalRows?.get(row.providerId)?.dismiss(row.id);
        return { action: "dismissed", providerId: row.providerId, id: row.id };
    }
    if (!provider)
        return { action: "missing", providerId: row.providerId, id: row.id };
    try {
        const outcome = provider.close(row.id);
        if (["dismissed", "stopped-and-dismissed"].includes(outcome.action)
            || outcome.action === "requested" && ["completed", "succeeded", "failed", "cancelled", "killed", "lost", "timed_out"].includes(row.status)) {
            state().terminalRows?.get(row.providerId)?.dismiss(row.id);
        }
        return outcome;
    }
    catch {
        return { action: "missing", providerId: row.providerId, id: row.id };
    }
}
function closeHintFor(row) {
    if (!row || row.parentRow || row.readOnly)
        return null;
    const provider = state().providers.get(row.providerId);
    if (!provider)
        return null;
    try {
        return `${provider.armCloseLabel(row)} ${row.name || row.id}`;
    }
    catch {
        return null;
    }
}
function armClose(row, armedAt) {
    return {
        id: row.navigatorId, armedAt, hint: closeHintFor(row),
        backgroundStatus: row.providerId === "background-tasks" ? row.status : undefined,
    };
}
function refreshBackgroundCloseHint(arm, rows) {
    if (arm?.backgroundStatus === undefined)
        return;
    const row = rows.find(row => row.navigatorId === arm.id);
    if (!row || row.status === arm.backgroundStatus)
        return;
    arm.backgroundStatus = row.status;
    arm.hint = closeHintFor(row);
}
function installNavigatorEditor(ui, deps) {
    const prev = typeof ui.getEditorComponent === "function" ? ui.getEditorComponent() : undefined;
    if (prev && prev[FACTORY_MARK] === true) {
        prev[FACTORY_REFRESH](deps);
        return prev;
    }
    let currentDeps = deps;
    const base = prev;
    const factory = ((tui, theme, keybindings) => {
        const inner = base ? base(tui, theme, keybindings) : currentDeps.createDefaultEditor(tui, theme, keybindings);
        return wrapEditor(inner, currentDeps, tui);
    });
    factory[FACTORY_MARK] = true;
    factory[FACTORY_REFRESH] = (next) => { currentDeps = next; };
    ui.setEditorComponent(factory);
    return factory;
}
function editorSwitches(tui = {}) {
    const s = state();
    const targets = new Map();
    let paintedWidth = 0;
    let last;
    const pointer = createPointerNavigation(tui, event => {
        if (event.y !== 0 || event.width !== paintedWidth)
            return;
        for (const [id, range] of targets)
            if (event.x >= range.start && event.x < range.end)
                return id;
    }, id => {
        if (id === VIEW_TARGET)
            return switchNavigatorView();
        const control = id === STYLE_TARGET ? last?.style : last?.pilot;
        const current = id === STYLE_TARGET ? s.toolStyle : s.autopilot;
        if (!control || control !== current || control.ui !== s.uiCtx?.ui)
            return false;
        const before = id === STYLE_TARGET ? last?.compact : last?.on;
        if (before !== control.enabled())
            return false;
        control.select(!before);
        return true;
    });
    function reset() {
        pointer.reset();
        targets.clear();
        last = undefined;
    }
    s.resetEditorPointer?.();
    s.resetEditorPointer = reset;
    s.editorRequestRender = () => tui.requestRender?.();
    function border(top, width, ui) {
        const style = s.toolStyle?.ui === ui ? s.toolStyle : undefined;
        const pilot = s.autopilot?.ui === ui ? s.autopilot : undefined;
        const compact = style?.enabled();
        const on = pilot?.enabled();
        const tree = getNavigatorView() === "tree";
        const theme = ui.theme;
        const colors = theme?.colors;
        if (last && paintedWidth === width && last.top === top && last.theme === theme && last.colors === colors &&
            last.style === style && last.pilot === pilot && last.compact === compact && last.on === on &&
            last.tree === tree && last.hover === pointer.hovered)
            return last.line;
        if (paintedWidth !== width || last?.pilot !== pilot || last?.style !== style)
            reset();
        paintedWidth = width;
        targets.clear();
        const plain = stripVTControlCharacters(top);
        const strokes = plain.startsWith("─") && piVisibleWidth(plain) === width ? /─+$/u.exec(plain)?.[0].length ?? 0 : 0;
        const room = strokes - 4;
        const fg = themeFgFromTheme(theme);
        const items = [{ id: VIEW_TARGET, icon: VIEW_ICON, name: "View ", value: tree ? "Tree" : "Flat" }];
        if (style)
            items.push({ id: STYLE_TARGET, icon: "⚒ ", name: "Tools ", value: (compact ? "Compact" : "Full").padEnd(7) });
        if (pilot)
            items.push({ id: AUTOPILOT_TARGET, icon: "✈ ", name: "Autopilot ", value: (on ? "● On" : "○ Off").padEnd(5) });
        const size = () => items.reduce((n, item) => n + piVisibleWidth(item.icon + item.name + item.value) + SWITCH_GAP.length, -SWITCH_GAP.length);
        if (size() > room)
            for (const item of items)
                if (item.id !== AUTOPILOT_TARGET)
                    item.name = "";
        while (items.length && size() > room)
            items.shift();
        if (!items.length) {
            reset();
            return top;
        }
        const start = width - size() - 2;
        let x = start;
        const labels = items.map(({ id, icon, name, value }) => {
            const text = fg("dim", icon + name) + fg(id === AUTOPILOT_TARGET && !on ? "dim" : "accent", value);
            const length = piVisibleWidth(text);
            targets.set(id, { start: x, end: x + length });
            x += length + SWITCH_GAP.length;
            return pointer.hovered === id ? highlightPointerTarget(theme, text, length) : text;
        });
        const line = piTruncateToWidth(top, start - 1, "") + " " + labels.join(SWITCH_GAP) + " " + piTruncateToWidth(top, 1, "");
        last = { top, line, theme, colors, hover: pointer.hovered, style, pilot, tree, compact, on };
        return line;
    }
    return {
        handleMouse: pointer.handleMouse,
        render(lines, width) {
            if (!lines?.[0] || !s.uiCtx || (!s.toolStyle && !s.autopilot && !s.mainListRows?.length)) {
                if (last)
                    reset();
                return lines;
            }
            const line = border(lines[0], width, s.uiCtx.ui);
            if (line === lines[0])
                return lines;
            const result = lines.slice();
            result[0] = line;
            return result;
        },
    };
}
function wrapEditor(inner, deps, tui) {
    if (inner && typeof inner.render === "function")
        state().editorComponent = inner;
    const methods = new Map();
    const replacements = new Map();
    const switches = editorSwitches(tui);
    const proxy = new Proxy(inner, {
        get(target, prop) {
            const value = Reflect.get(target, prop);
            if (typeof value !== "function" || replacements.get(prop) === value)
                return value;
            const cached = methods.get(prop);
            if (cached && cached.original === value)
                return cached.exposed;
            let exposed = value.bind(target);
            if (prop === "handleMouse") {
                exposed = (event) => {
                    if (state().editorFocusTarget === proxy && state().uiCtx) {
                        const result = switches.handleMouse(event);
                        if (result)
                            return result;
                    }
                    return value.call(target, event);
                };
            }
            if (prop === "handleInput") {
                exposed = (data) => {
                    if (target.getText?.() === "" && handleMainListInput(data, deps)) {
                        return;
                    }
                    value.call(target, data);
                };
            }
            if (prop === "render") {
                exposed = (...args) => {
                    const s = state();
                    const lines = value.apply(target, args);
                    if (s.editorFocusTarget !== proxy)
                        return lines;
                    s.editorRenders = (s.editorRenders ?? 0) + 1;
                    return switches.render(lines, args[0]);
                };
            }
            methods.set(prop, { original: value, exposed });
            return exposed;
        },
        set(target, prop, value) {
            const cached = methods.get(prop);
            const restoring = cached !== undefined && value === cached.exposed;
            if (!Reflect.set(target, prop, restoring ? cached.original : value))
                return false;
            if (!restoring && typeof value === "function")
                replacements.set(prop, value);
            else
                replacements.delete(prop);
            return true;
        },
    });
    state().editorFocusTarget = proxy;
    return proxy;
}
function activateProviderView(row) {
    return Boolean(row?.enterAction && state().providers.get(row.providerId)?.handleDetailInput?.(row.id, "enter"));
}
function handleMainListInput(data, deps) {
    const s = state();
    if (!s.mainListFocused && deps.isOpenTrigger(data)) {
        for (const provider of s.providers.values())
            provider.onOpen?.();
    }
    const rows = listRows();
    if (rows.length === 0) {
        if (s.overlay && deps.matchKey(data, "escape")) {
            unfocusMainList();
            dismissOverlay();
            return true;
        }
        return false;
    }
    if (!s.mainListFocused) {
        if (!deps.isOpenTrigger(data))
            return false;
        focusMainList();
        return true;
    }
    if (data === "v")
        return switchNavigatorView();
    if (deps.matchKey(data, "up")) {
        clearMainListCloseArm();
        if (moveMainListSelection(-1)) {
            refreshMainListWidget();
            if (!selectedMainListRow()?.parentRow)
                openNavigator();
        }
        return true;
    }
    if (deps.matchKey(data, "down")) {
        clearMainListCloseArm();
        if (moveMainListSelection(1)) {
            refreshMainListWidget();
            if (!selectedMainListRow()?.parentRow)
                openNavigator();
        }
        return true;
    }
    if (deps.matchKey(data, "enter")) {
        if (activateProviderView(selectedMainListRow())) {
            unfocusMainList();
            dismissOverlay();
            return true;
        }
        openNavigator();
        return true;
    }
    if (data === "x" || data === "X" || deps.matchKey(data, "x") || deps.matchKey(data, "X")) {
        handleMainListCloseKey();
        return true;
    }
    if (deps.matchKey(data, "escape") || deps.isOpenTrigger(data)) {
        unfocusMainList();
        dismissOverlay();
        return true;
    }
    return false;
}
function liveEditorMounted(tui) {
    const live = state().editorFocusTarget;
    const check = tui?.isComponentMounted;
    if (!live || typeof check !== "function")
        return undefined;
    try {
        return check.call(tui, live) === true;
    }
    catch {
        return undefined;
    }
}
function dismissOverlay() {
    const s = state();
    if (!s.overlay)
        return;
    try {
        s.dispose?.();
    }
    catch { }
}
function handleMainListCloseKey() {
    const row = selectedMainListRow();
    if (!row || row.parentRow || row.readOnly)
        return;
    const s = state();
    const now = Date.now();
    const arm = s.mainListCloseArm;
    if (arm?.id === row.navigatorId && now >= arm.armedAt && now < arm.armedAt + CLOSE_ARM_MS) {
        clearMainListCloseArm();
        closeFor(row);
        s.mainListSelectedId = undefined;
        refreshBackgroundWorkNavigator(s.uiCtx);
        refreshMainListWidget();
        return;
    }
    clearMainListCloseArm();
    s.mainListCloseArm = armClose(row, now);
    s.mainListCloseArmTimer = setTimeout(() => {
        clearMainListCloseArm();
        refreshMainListWidget();
    }, CLOSE_ARM_MS);
    s.mainListCloseArmTimer.unref?.();
    refreshMainListWidget();
}
function openNavigatorRow(navigatorId) {
    const rows = listRows();
    if (!rows.some((row) => row.navigatorId === navigatorId))
        return false;
    clearMainListCloseArm();
    state().mainListSelectedId = navigatorId;
    refreshMainListWidget();
    openNavigator();
    return true;
}
function openNavigator() {
    const s = state();
    const ctx = s.uiCtx;
    const deps = s.deps;
    if (!ctx || !deps || !isNavigatorUiAvailable(ctx))
        return;
    for (const provider of s.providers.values())
        provider.onOpen?.();
    const rows = listRows();
    if (rows.length === 0)
        return;
    const selectedId = selectedMainListRow()?.navigatorId ?? rows[0].navigatorId;
    const mounted = s.overlay;
    if (mounted) {
        mounted.showDetail(selectedId);
        mounted.focus();
        return;
    }
    try {
        try {
            s.dispose?.();
        }
        catch { }
        s.dispose = undefined;
        s.editorRenderedLastFrame = undefined;
        let disposeToken;
        let overlayRef;
        let handle;
        const release = () => {
            if (overlayRef && s.overlay === overlayRef) {
                s.overlay = undefined;
                s.visibleScope?.setMounted?.(s.mainListWidgetInstalled === true);
            }
        };
        const opened = ctx.ui.custom((tui, theme, _keybindings, done) => {
            const component = createOverlayComponent(rows, deps, tui, theme, (value) => {
                release();
                const liveEditor = s.editorFocusTarget;
                if (liveEditor && (liveEditorMounted(tui) !== false || s.editorRenderedLastFrame !== false)) {
                    try {
                        handle?.unfocus?.({ target: liveEditor });
                    }
                    catch { }
                }
                done(value);
            }, () => {
                s.lastHint = undefined;
                refreshBackgroundWorkNavigator(ctx);
            }, selectedId);
            overlayRef = {
                showDetail: (navigatorId) => component.showDetail(navigatorId),
                refreshDetail: () => component.refreshDetail(),
                refreshCloseHint: (rows) => component.refreshCloseHint(rows),
                notify: (providerId, change) => component.notify(providerId, change),
                focus: () => {
                    if (s.overlay !== overlayRef)
                        return;
                    try {
                        handle?.focus?.();
                    }
                    catch { }
                },
            };
            s.overlay = overlayRef;
            s.visibleScope?.setMounted?.(true);
            disposeToken = () => component.dismiss();
            s.dispose = disposeToken;
            return component;
        }, { overlay: true, overlayOptions: detailOverlayOptions, onHandle: (h) => { handle = h; } });
        const clear = () => {
            release();
            if (s.dispose === disposeToken)
                s.dispose = undefined;
        };
        void Promise.resolve(opened).then(clear, clear);
    }
    catch { }
}
function createOverlayComponent(initialRows, deps, tui, theme, done, onClosed, initialDetailId) {
    let editorRendersSeen = state().editorRenders ?? 0;
    let sawLiveEditor = liveEditorMounted(tui) === true;
    const overlayState = { rows: initialRows, selected: 0 };
    let logTailRows = DEFAULT_LOG_TAIL_ROWS;
    const expandedSections = new Set();
    const initializedSections = new Set();
    let detailId = initialDetailId;
    const initialRow = initialRows.find((row) => row.navigatorId === detailId);
    let stopObservation;
    let detailSubscription;
    function observeDetail() {
        stopObservation?.();
        const { providerId, id } = splitRowKey(detailId);
        const provider = state().providers.get(providerId);
        const subscription = detailSubscription = { providerId, id, provider };
        const scope = state().visibleScope;
        let registering = true;
        stopObservation = scope && provider?.observeDetail?.(id, change => {
            if (registering || closed || detailSubscription !== subscription || state().visibleScope !== scope)
                return;
            if (change) {
                routeChange(scope, change, () => {
                    if (detailSubscription === subscription && state().visibleScope === scope)
                        notifyDetail(providerId, change);
                });
            }
            else
                refreshDetail();
        }, scope);
        registering = false;
    }
    function notifyDetail(providerId, change) {
        const subscription = detailSubscription;
        if (closed || subscription.providerId !== providerId || (change.id && change.id !== subscription.id)
            || subscription.revision === change.revision)
            return;
        subscription.revision = change.revision;
        pendingChanges(state()).detail = () => {
            if (closed || detailSubscription !== subscription || state().providers.get(providerId) !== subscription.provider)
                return false;
            updateDetail();
            requestScopedRender(requestRender);
            return true;
        };
    }
    function updateDetail() {
        detail = detailFor(detailId, Date.now(), { logTailLines: logTailRows }) ?? detail;
        applyDefaultExpandedSections(detail, expandedSections, initializedSections);
        startDetailTimer();
    }
    function refreshDetail() {
        if (closed)
            return;
        const scope = state().visibleScope;
        if (scope?.currentOrDefer?.(refreshDetail) === false)
            return;
        const { providerId } = detailSubscription;
        if (state().providers.get(providerId) !== detailSubscription.provider)
            observeDetail();
        prepareDetail(detailId, { logTailLines: logTailRows });
        updateDetail();
        requestRender();
    }
    let detail = initialRow ? fallbackDetail(initialRow) : null;
    {
        const idx = overlayState.rows.findIndex((row) => row.navigatorId === detailId);
        if (idx >= 0)
            overlayState.selected = idx;
    }
    let closeArm;
    let closeArmTimer;
    let closed = false;
    let transcriptDetail = null;
    let transcriptComponent = null;
    let pointerTargets = [];
    let pointerWidth = 0;
    const pointer = createPointerNavigation(tui, (event) => {
        if (closed || !Number.isInteger(event.y) || !Number.isFinite(event.x) || event.x < 0 || event.x >= pointerWidth)
            return undefined;
        const target = pointerTargets[event.y];
        if (target === BACK_TARGET)
            return event.x >= 3 && event.x < 3 + visibleWidth(BACK_TO_MAIN) ? target : undefined;
        if (target === VIEW_TARGET) {
            const start = viewSwitch(pointerWidth).start;
            return start >= 0 && event.x >= start ? target : undefined;
        }
        return target && state().mainListRows?.some(row => row.navigatorId === target) ? target : undefined;
    }, (target) => {
        if (target === BACK_TARGET) {
            backToMain();
            return true;
        }
        if (target === VIEW_TARGET)
            return switchNavigatorView();
        refreshRows();
        const index = overlayState.rows.findIndex((row) => row.navigatorId === target);
        if (index < 0)
            return false;
        selectOverlayRow(index);
        openDetail();
        return true;
    });
    const fg = (color, value) => theme?.fg ? theme.fg(color, value) : value;
    function requestRender() {
        try {
            tui.requestRender();
        }
        catch { }
    }
    const detailScheduler = createRenderScheduler(() => {
        if (closed)
            return;
        detail = detailFor(detailId, Date.now(), { logTailLines: logTailRows }) ?? detail;
        applyDefaultExpandedSections(detail, expandedSections, initializedSections);
        requestRender();
        startDetailTimer();
    });
    function refreshRows(rows = listRows()) {
        const selectedId = state().mainListSelectedId ?? overlayState.rows[overlayState.selected]?.navigatorId;
        overlayState.rows = rows;
        const nextIdx = selectedId ? overlayState.rows.findIndex((row) => row.navigatorId === selectedId) : -1;
        overlayState.selected = nextIdx >= 0 ? nextIdx : Math.min(overlayState.selected, Math.max(0, overlayState.rows.length - 1));
    }
    function selectOverlayRow(next) {
        overlayState.selected = Math.min(Math.max(0, overlayState.rows.length - 1), Math.max(0, next));
        state().mainListSelectedId = overlayState.rows[overlayState.selected]?.navigatorId;
        clearCloseArm();
        refreshMainListWidget();
    }
    function activateSelectedRow() {
        openDetail();
    }
    function clearCloseArm() {
        if (closeArmTimer)
            clearTimeout(closeArmTimer);
        closeArmTimer = undefined;
        if (closeArm) {
            closeArm = undefined;
        }
    }
    function stopDetailTimer() {
        detailScheduler.cancel();
    }
    function startDetailTimer() {
        detailScheduler.cancel();
        if (detail?.status === "running" || detail?.status === "orphaned") {
            detailScheduler.schedule(DETAIL_TICK_MS);
        }
    }
    function selectedRow() {
        return overlayState.rows[overlayState.selected];
    }
    function openDetail() {
        const row = selectedRow();
        if (!row)
            return;
        clearCloseArm();
        if (detailId !== row.navigatorId) {
            detailId = row.navigatorId;
            observeDetail();
        }
        expandedSections.clear();
        initializedSections.clear();
        prepareDetail(detailId, { logTailLines: logTailRows });
        detail = detailFor(row.navigatorId, Date.now(), { logTailLines: logTailRows }) ?? fallbackDetail(row);
        applyDefaultExpandedSections(detail, expandedSections, initializedSections);
        startDetailTimer();
        requestRender();
    }
    observeDetail();
    prepareDetail(detailId, { logTailLines: logTailRows });
    detail = detailFor(detailId, Date.now(), { logTailLines: logTailRows }) ?? detail;
    applyDefaultExpandedSections(detail, expandedSections, initializedSections);
    startDetailTimer();
    function close() {
        if (closed)
            return;
        closed = true;
        state().scopedRenderPending = false;
        pointer.reset();
        stopObservation?.();
        stopObservation = undefined;
        clearCloseArm();
        detailScheduler.dispose();
        try {
            done(null);
        }
        catch { }
    }
    function backToMain() {
        unfocusMainList();
        close();
    }
    function handleCloseKey() {
        refreshRows(state().mainListRows ?? overlayState.rows);
        const row = selectedRow();
        if (!row || row.parentRow || row.readOnly)
            return;
        const now = Date.now();
        if (closeArm?.id === row.navigatorId && now >= closeArm.armedAt && now < closeArm.armedAt + CLOSE_ARM_MS) {
            clearCloseArm();
            const before = overlayState.rows;
            const closedIdx = overlayState.selected;
            closeFor(row);
            stopDetailTimer();
            const after = listRows();
            const nextId = neighbourCloseTarget(before, closedIdx, row.navigatorId, after);
            onClosed();
            if (!nextId) {
                unfocusMainList();
                close();
                return;
            }
            state().mainListSelectedId = nextId;
            overlayState.rows = after;
            overlayState.selected = Math.max(0, after.findIndex((candidate) => candidate.navigatorId === nextId));
            refreshMainListWidget();
            openDetail();
            return;
        }
        clearCloseArm();
        closeArm = armClose(row, now);
        closeArmTimer = setTimeout(() => {
            closeArmTimer = undefined;
            closeArm = undefined;
            requestRender();
        }, CLOSE_ARM_MS);
        closeArmTimer.unref?.();
        requestRender();
    }
    function closeIfEditorReplaced() {
        const renders = state().editorRenders ?? 0;
        const rendered = renders !== editorRendersSeen;
        editorRendersSeen = renders;
        state().editorRenderedLastFrame = rendered;
        if (closed)
            return;
        const mounted = liveEditorMounted(tui);
        if (rendered || mounted === true) {
            sawLiveEditor = true;
            return;
        }
        if (mounted !== false || !sawLiveEditor)
            return;
        queueMicrotask(() => {
            if (closed)
                return;
            unfocusMainList();
            close();
            requestRender();
        });
    }
    return {
        render(width) {
            state().scopedRenderPending = false;
            closeIfEditorReplaced();
            refreshRows(state().mainListRows ?? []);
            const rail = buildMainListLayout(overlayState.rows, width, deps.truncate, fg, {
                selectedId: selectedRow()?.navigatorId,
                focused: true,
            });
            const armedRow = overlayState.rows.find((row) => row.navigatorId === closeArm?.id);
            const hint = armedRow && closeArm?.hint;
            if (hint) {
                rail.lines.push(deps.truncate(`   ${hint}`, renderWidth(width)));
                rail.owners.push(undefined);
            }
            const railLines = rail.lines;
            const editorLines = renderEditorLines(width);
            const bottomLines = [...railLines, ...editorLines];
            const overlayRows = state().detailOverlayRows;
            const detailRows = overlayRows === undefined ? undefined : Math.max(1, overlayRows - bottomLines.length);
            const backControl = pointer.hovered === BACK_TARGET
                ? highlightPointerTarget(theme, BACK_TO_MAIN, visibleWidth(BACK_TO_MAIN)) : undefined;
            let contentLines;
            if (detail?.transcript && deps.createTranscriptComponent) {
                if (transcriptDetail !== detail || !transcriptComponent) {
                    transcriptDetail = detail;
                    transcriptComponent = deps.createTranscriptComponent(detail, theme);
                }
                contentLines = buildTranscriptDetailLines(detail, transcriptComponent.render(width), width, deps.truncate, fg, { minRows: detailRows, maxRows: detailRows, bottomFooter: false, logTailRows, backControl });
            }
            else {
                transcriptDetail = null;
                transcriptComponent = null;
                contentLines = buildDetailLines(detail, width, deps.truncate, fg, { expandedSections, logTailRows, minRows: detailRows, maxRows: detailRows, bottomFooter: false, backControl });
            }
            const fittedContent = detailRows === undefined ? contentLines : contentLines.slice(0, detailRows);
            if (detailRows !== undefined)
                while (fittedContent.length < detailRows)
                    fittedContent.push("");
            const contentTargets = fittedContent.map((_, index) => index === 1 ? BACK_TARGET : undefined);
            const allLines = [...fittedContent, ...bottomLines];
            const allTargets = [...contentTargets, ...rail.owners, ...editorLines.map(() => undefined)];
            const start = overlayRows === undefined ? 0 : Math.max(0, allLines.length - Math.max(1, overlayRows));
            pointerTargets = allTargets.slice(start);
            pointerWidth = renderWidth(width);
            return allLines.slice(start).map((line, index) => {
                if (pointerTargets[index] === VIEW_TARGET)
                    return renderViewSwitch(line, pointerWidth, theme, pointer.hovered === VIEW_TARGET);
                if (!pointer.hovered || pointerTargets[index] !== pointer.hovered)
                    return line;
                if (pointer.hovered === BACK_TARGET)
                    return line;
                return highlightPointerTarget(theme, line, width);
            });
        },
        handleMouse(event) {
            return pointer.handleMouse(event);
        },
        handleInput(data) {
            if (closed)
                return;
            if (data === "v") {
                switchNavigatorView();
                requestRender();
                return;
            }
            if (data === "x" || data === "X" || deps.matchKey(data, "x") || deps.matchKey(data, "X")) {
                handleCloseKey();
                return;
            }
            if (deps.matchKey(data, "up")) {
                selectOverlayRow(overlayState.selected - 1);
                activateSelectedRow();
            }
            else if (deps.matchKey(data, "down")) {
                selectOverlayRow(overlayState.selected + 1);
                activateSelectedRow();
            }
            else if (deps.matchKey(data, "left")) {
                const mainIdx = overlayState.rows.findIndex((row) => row.parentRow && row.id === "main");
                if (mainIdx >= 0)
                    selectOverlayRow(mainIdx);
                backToMain();
            }
            else if (deps.matchKey(data, "enter")) {
                const row = selectedRow();
                if (activateProviderView(row)) {
                    backToMain();
                    return;
                }
                if (row?.parentRow || row?.navigatorId !== detailId)
                    openDetail();
                else {
                    const sectionId = firstToggleableSectionId(detail);
                    if (!sectionId)
                        return;
                    if (expandedSections.has(sectionId))
                        expandedSections.delete(sectionId);
                    else
                        expandedSections.add(sectionId);
                    requestRender();
                }
            }
            else if (data === "o" || data === "m" || data === "M" || data === "\x13" || deps.matchKey(data, "ctrl+s")) {
                const row = selectedRow();
                const provider = row ? state().providers.get(row.providerId) : undefined;
                const key = data === "o" ? "o" : data === "m" || data === "M" ? "m" : "ctrl+s";
                if (!row || !provider?.handleDetailInput?.(row.id, key))
                    return;
                if (key === "o") {
                    backToMain();
                    return;
                }
                detail = detailFor(detailId, Date.now(), { logTailLines: logTailRows }) ?? detail;
                applyDefaultExpandedSections(detail, expandedSections, initializedSections);
                refreshMainListWidget();
                requestRender();
            }
            else if (data === "l" || data === "L") {
                logTailRows = cycleLogTailRows(logTailRows);
                prepareDetail(detailId, { logTailLines: logTailRows });
                if (detailId)
                    detail = detailFor(detailId, Date.now(), { logTailLines: logTailRows }) ?? detail;
                applyDefaultExpandedSections(detail, expandedSections, initializedSections);
                requestRender();
            }
            else if (deps.matchKey(data, "escape")) {
                backToMain();
            }
        },
        refreshDetail,
        refreshCloseHint(rows) { refreshBackgroundCloseHint(closeArm, rows); },
        notify: notifyDetail,
        showDetail(navigatorId) {
            if (closed)
                return;
            refreshRows();
            const idx = overlayState.rows.findIndex((row) => row.navigatorId === navigatorId);
            if (idx < 0)
                return;
            overlayState.selected = idx;
            state().mainListSelectedId = navigatorId;
            openDetail();
        },
        dismiss() { close(); },
        invalidate() { pointer.reset(); pointerTargets = []; transcriptComponent?.invalidate(); },
        dispose() {
            pointer.reset();
            pointerTargets = [];
            stopObservation?.();
            stopObservation = undefined;
            clearCloseArm();
            detailScheduler.dispose();
        },
    };
}
function neighbourCloseTarget(before, closedIdx, closedId, after) {
    const remaining = new Set(after.filter((row) => !row.parentRow && row.navigatorId !== closedId).map((row) => row.navigatorId));
    for (let i = closedIdx + 1; i < before.length; i += 1) {
        const id = before[i]?.navigatorId;
        if (id && remaining.has(id))
            return id;
    }
    for (let i = Math.min(closedIdx, before.length) - 1; i >= 0; i -= 1) {
        const id = before[i]?.navigatorId;
        if (id && remaining.has(id))
            return id;
    }
    return after.find((row) => remaining.has(row.navigatorId))?.navigatorId;
}
function buildTranscriptDetailLines(detail, transcriptLines, width, truncate, fg, options = {}) {
    const actions = [...(detail.footerActions ?? ["x close"])].join(" · ");
    const tailRows = options.logTailRows ?? DEFAULT_LOG_TAIL_ROWS;
    let shownTranscriptLines = transcriptLines.length ? transcriptLines.slice(-tailRows) : ["   (no transcript yet)"];
    const lines = [
        fg("accent", rule(detail.title, width)),
        `   ${options.backControl ?? fg("accent", BACK_TO_MAIN)}${dim(` · ${actions}`, fg)}`,
        "",
        `   status   ${fg(toneColor(detail.statusTone, detail.status), detail.status)}`,
    ];
    const optionalMetadata = [
        ...(detail.subtitle ? [`   summary  ${detail.subtitle}`] : []),
        ...detail.metadata.map((item) => `   ${item.label.padEnd(8, " ").slice(0, 8)} ${item.value}`),
    ];
    const transcriptHeader = ["", dim(section(`transcript · latest ${tailRows} rows`, width), fg)];
    if (detail.transcriptDiagnostic) {
        for (const diagnosticRow of detail.transcriptDiagnostic.split(/\r\n|\r|\n/)) {
            transcriptHeader.push(`   ${dim(diagnosticRow, fg)}`);
        }
    }
    lines.push(...optionalMetadata);
    if (options.maxRows !== undefined) {
        const transcriptBudget = Math.max(1, options.maxRows - lines.length - transcriptHeader.length - 1);
        shownTranscriptLines = shownTranscriptLines.slice(-transcriptBudget);
    }
    lines.push(...transcriptHeader);
    lines.push(...shownTranscriptLines);
    lines.push("");
    if (options.bottomFooter === false)
        return lines.map((line) => safeTruncate(line, width, truncate));
    const footerLines = [dim(`   ${BACK_TO_MAIN} · ${actions}`, fg), dim(rule("", width), fg)];
    padBeforeFooter(lines, footerLines.length, options.minRows);
    lines.push(...footerLines);
    return lines.map((line) => safeTruncate(line, width, truncate));
}
function detailOverlayOptions() {
    const marginBottom = DETAIL_OVERLAY_BOTTOM_MARGIN_ROWS;
    return {
        anchor: "top-left",
        width: "100%",
        maxHeight: "100%",
        margin: {
            top: 0,
            right: 0,
            bottom: marginBottom,
            left: 0,
        },
        visible: (_termWidth, termHeight) => {
            state().detailOverlayRows = Math.max(1, termHeight - marginBottom);
            return true;
        },
    };
}
function renderEditorLines(width) {
    try {
        const lines = state().editorComponent?.render(width);
        if (lines?.length)
            return lines;
    }
    catch { }
    const border = "─".repeat(Math.max(1, width));
    return [border, "", border];
}
function fallbackDetail(row) {
    return {
        providerId: row.providerId,
        id: row.id,
        title: row.name || row.id,
        status: row.status,
        statusTone: row.statusTone,
        subtitle: row.primary,
        metadata: [
            { label: "provider", value: row.providerLabel },
            { label: "kind", value: row.kind },
            { label: "elapsed", value: row.elapsed },
        ],
        evidence: { label: "details", text: row.secondary || "(no details)" },
    };
}
function buildDetailLines(detail, width, truncate, fg, options = {}) {
    if (!detail) {
        const lines = [rule("Work unavailable", width), `   ${options.backControl ?? fg("accent", BACK_TO_MAIN)}`, ""];
        if (options.bottomFooter === false)
            return lines.map((line) => safeTruncate(line, width, truncate));
        const footerLines = [dim(rule("", width), fg)];
        padBeforeFooter(lines, footerLines.length, options.minRows);
        lines.push(...footerLines);
        return lines.map((line) => safeTruncate(line, width, truncate));
    }
    const lines = [];
    lines.push(fg("accent", rule(detail.title, width)));
    const toggleableSectionId = firstToggleableSectionId(detail);
    const foldedAction = toggleableSectionId
        ? (options.expandedSections?.has(toggleableSectionId) ? "Enter collapse" : "Enter expand")
        : null;
    const actions = [foldedAction, ...(detail.footerActions?.length ? detail.footerActions : ["x close"]), detail.evidence.label && "l 10/25"].filter(Boolean).join(" · ");
    lines.push(`   ${options.backControl ?? fg("accent", BACK_TO_MAIN)}${dim(` · ${actions}`, fg)}`);
    lines.push("");
    lines.push(`   status   ${fg(toneColor(detail.statusTone, detail.status), detail.status)}`);
    if (detail.subtitle)
        lines.push(`   summary  ${detail.subtitle}`);
    for (const item of detail.metadata) {
        lines.push(`   ${item.label.padEnd(8, " ").slice(0, 8)} ${item.value}`);
    }
    if (detail.foldedSections?.length) {
        lines.push("");
        for (const section of detail.foldedSections) {
            const expanded = options.expandedSections?.has(section.id) === true;
            if (!expanded) {
                const label = section.label.padEnd(8, " ").slice(0, 8);
                const folded = dim("folded", fg);
                const previewWidth = Math.max(8, width - visibleWidth(`   ${label}  ${folded}`));
                const preview = truncateVisible(singleLine(section.collapsedText ?? section.text), previewWidth);
                lines.push(`   ${label} ${preview} ${folded}`);
                continue;
            }
            lines.push(dim(sectionHeader(section.label, width), fg));
            for (const raw of wrapDetailText(section.text, width - 6))
                lines.push(`   ${raw}`);
        }
    }
    lines.push("");
    const tailRows = options.logTailRows ?? DEFAULT_LOG_TAIL_ROWS;
    const body = detail.evidence.text && detail.evidence.text.trim() ? detail.evidence.text : "(no output yet)";
    if (isFoldableEvidence(detail)) {
        const expanded = options.expandedSections?.has(EVIDENCE_SECTION_ID) === true;
        if (!expanded) {
            lines.push(dim(section(`${detail.evidence.label} · folded`, width), fg));
            const folded = dim("folded", fg);
            const previewWidth = Math.max(8, width - visibleWidth(`    ${folded}`));
            const preview = truncateVisible(singleLine(body), previewWidth);
            lines.push(`   ${preview} ${folded}`);
        }
        else {
            const wrapped = wrapEvidenceText(body, width - 6);
            let shown = wrapped.slice(0, tailRows);
            if (options.maxRows !== undefined)
                shown = shown.slice(0, Math.max(1, options.maxRows - lines.length - 2));
            lines.push(dim(section(`${detail.evidence.label} · showing ${shown.length}/${wrapped.length} rows`, width), fg));
            for (const raw of shown)
                lines.push(raw ? `   ${raw}` : "   ");
        }
    }
    else if (detail.evidence.label) {
        const tailEvidence = isTailEvidence(detail);
        const evidenceLabel = tailEvidence ? `${detail.evidence.label} · latest ${tailRows} rows` : detail.evidence.label;
        lines.push(dim(section(evidenceLabel, width), fg));
        const wrapped = detail.evidence.format === "diagnostic" || /log/i.test(detail.evidence.label)
            ? wrapLogText(body, width - 6)
            : wrapEvidenceText(body, width - 6);
        let shown = tailEvidence ? wrapped.slice(-tailRows) : wrapped;
        if (tailEvidence && options.maxRows !== undefined)
            shown = shown.slice(-Math.max(1, options.maxRows - lines.length - 1));
        for (const raw of shown)
            lines.push(raw ? `   ${raw}` : "   ");
    }
    lines.push("");
    if (options.bottomFooter === false)
        return lines.map((line) => safeTruncate(line, width, truncate));
    const footerLines = [dim(`   ${BACK_TO_MAIN} · ${actions}`, fg), dim(rule("", width), fg)];
    padBeforeFooter(lines, footerLines.length, options.minRows);
    lines.push(...footerLines);
    return lines.map((line) => safeTruncate(line, width, truncate));
}
function padBeforeFooter(lines, footerLineCount, minRows) {
    if (minRows === undefined || !Number.isFinite(minRows))
        return;
    const target = Math.max(1, Math.floor(minRows));
    while (lines.length + footerLineCount < target)
        lines.push("");
}
function firstToggleableSectionId(detail) {
    const first = detail?.foldedSections?.[0];
    if (first)
        return first.id;
    return detail && isFoldableEvidence(detail) ? EVIDENCE_SECTION_ID : undefined;
}
function applyDefaultExpandedSections(detail, expandedSections, initializedSections) {
    for (const section of detail?.foldedSections ?? []) {
        if (initializedSections.has(section.id))
            continue;
        initializedSections.add(section.id);
        if (section.expandedByDefault)
            expandedSections.add(section.id);
    }
}
function isFoldableEvidence(detail) {
    return Boolean(detail.evidence.label) && detail.evidence.format !== "diagnostic" && !isTailEvidence(detail);
}
function isTailEvidence(detail) {
    return /log|transcript/i.test(detail.evidence.label);
}
function sectionHeader(label, width) {
    return section(label, width);
}
function wrapDetailText(text, width) {
    const max = Math.max(16, width);
    const words = String(text ?? "").split(/\s+/).filter(Boolean);
    const lines = [];
    let line = "";
    for (const word of words) {
        if (!line) {
            line = word;
        }
        else if (visibleWidth(`${line} ${word}`) <= max) {
            line += ` ${word}`;
        }
        else {
            lines.push(line);
            line = word;
        }
    }
    if (line)
        lines.push(line);
    return lines.length ? lines : ["(empty)"];
}
function wrapEvidenceText(text, width) {
    const rows = [];
    for (const raw of String(text ?? "").split(/\r?\n/)) {
        if (!raw.trim()) {
            rows.push("");
            continue;
        }
        rows.push(...wrapDetailText(raw, width));
    }
    return rows.length ? rows : ["(no output yet)"];
}
export function wrapLogText(text, width) {
    const max = Math.max(8, Math.floor(width));
    const rows = [];
    for (const source of String(text ?? "").split(/\r?\n/)) {
        if (!source) {
            rows.push("");
            continue;
        }
        const sourceIndent = source.match(/^[ \t]*/)?.[0] ?? "";
        const indent = sourceIndent.replace(/\t/g, "  ").slice(0, max - 2);
        let remaining = source.slice(sourceIndent.length);
        const contentWidth = Math.max(1, max - visibleWidth(indent));
        if (!remaining) {
            rows.push(indent);
            continue;
        }
        while (visibleWidth(remaining) > contentWidth) {
            let [head, tail] = splitVisiblePrefix(remaining, contentWidth);
            const minSoftBreak = Math.floor(contentWidth * 0.45);
            const delimiterBreak = lastDelimiterBreak(head);
            const whitespace = head.match(/\s+\S*$/)?.index;
            if (delimiterBreak > minSoftBreak) {
                tail = head.slice(delimiterBreak) + tail;
                head = head.slice(0, delimiterBreak);
            }
            else if (whitespace !== undefined && whitespace > minSoftBreak) {
                tail = head.slice(whitespace).trimStart() + tail;
                head = head.slice(0, whitespace).trimEnd();
            }
            rows.push(indent + head);
            remaining = tail.trimStart();
        }
        rows.push(indent + remaining);
    }
    return rows.length ? rows : [""];
}
function lastDelimiterBreak(value) {
    let last = -1;
    for (const match of value.matchAll(/[\/,}:]/g))
        last = match.index + 1;
    return last;
}
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function splitVisiblePrefix(value, width) {
    const max = Math.max(0, Math.floor(width));
    let visible = 0;
    let end = 0;
    for (const { segment, index } of GRAPHEME_SEGMENTER.segment(value)) {
        if (index < end)
            continue;
        const formatting = value.slice(index).match(FORMATTING_PREFIX_RE);
        if (formatting) {
            end = index + formatting[0].length;
            continue;
        }
        const cells = piVisibleWidth(segment);
        if (visible + cells > max)
            break;
        visible += cells;
        end = index + segment.length;
    }
    return [value.slice(0, end), value.slice(end)];
}
function cycleLogTailRows(current) {
    const idx = LOG_TAIL_ROW_CHOICES.findIndex((value) => value === current);
    return LOG_TAIL_ROW_CHOICES[(idx + 1) % LOG_TAIL_ROW_CHOICES.length];
}
function toneColor(tone, status) {
    if (tone === "success")
        return "success";
    if (tone === "failed")
        return "error";
    if (tone === "warning")
        return "warning";
    if (tone === "running")
        return "accent";
    switch (status) {
        case "completed":
        case "succeeded":
            return "success";
        case "failed":
        case "lost":
        case "timed_out":
            return "error";
        case "cancelled":
        case "killed":
        case "orphaned":
            return "warning";
        default:
            return "dim";
    }
}
function dim(value, fg) {
    return fg("dim", value);
}
function section(label, width) {
    return fill("─", label, width);
}
function rule(label, width) {
    return fill("━", label, width);
}
function fill(glyph, label, width) {
    const w = Math.max(0, Math.floor(width || 0));
    if (w <= 0)
        return "";
    if (!label)
        return glyph.repeat(w);
    const prefix = `${glyph}${glyph} ${label} `;
    if (visibleWidth(prefix) >= w)
        return truncateVisible(prefix, w);
    return prefix + glyph.repeat(w - visibleWidth(prefix));
}
function safeTruncate(line, width, truncate) {
    if (piVisibleWidth(line) <= width)
        return line;
    const cut = truncate(line, width);
    return piVisibleWidth(cut) > width ? piTruncateToWidth(cut, width) : cut;
}
const ANSI_RE = new RegExp("[\\u001B\\u009B][[\\]()#;?]*(?:(?:(?:[a-zA-Z\\d]*(?:;[a-zA-Z\\d]*)*)?\\u0007)|(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-ntqry=><~]))", "g");
const FORMATTING_PREFIX_RE = new RegExp(`^(?:${ANSI_RE.source}|<\\/?[a-zA-Z][\\w-]*>|</>)`);
function visibleWidth(value) {
    const cleaned = String(value ?? "")
        .replace(ANSI_RE, "")
        .replace(/<\/?[a-zA-Z][\w-]*>/g, "")
        .replace(/<\/>/g, "");
    return piVisibleWidth(cleaned);
}
function truncateVisible(value, width) {
    const str = String(value ?? "");
    const max = Math.max(0, Math.floor(width || 0));
    if (visibleWidth(str) <= max)
        return str;
    return piTruncateToWidth(str, max);
}
export function renderRegisteredWorkDetail(providerId, id, width = 100) {
    const s = state();
    const deps = s.deps;
    const ctx = s.uiCtx;
    const truncate = deps?.truncate ?? ((value, limit) => {
        const text = String(value ?? "");
        return text.length > limit ? text.slice(0, Math.max(0, limit)) : text;
    });
    const fg = ctx ? themeFg(ctx) : (_color, value) => value;
    const provider = s.providers.get(providerId);
    let listed = [];
    try {
        listed = provider?.listRows(Date.now()) ?? [];
    }
    catch {
        listed = [];
    }
    const detail = detailFor(rowKey(providerId, id), Date.now(), { logTailLines: 40 });
    const listLines = s.lastMainListLines ?? null;
    const listedIds = listed.map((row) => row.id);
    if (!detail)
        return { detail: null, lines: [], rowLine: null, listLines, listedIds };
    const theme = ctx?.ui?.theme;
    let lines;
    try {
        if (detail.transcript && deps?.createTranscriptComponent) {
            const transcriptLines = deps.createTranscriptComponent(detail, theme).render(width) ?? [];
            lines = buildTranscriptDetailLines(detail, transcriptLines, width, truncate, fg, { logTailRows: 12 });
        }
        else {
            lines = buildDetailLines(detail, width, truncate, fg, { logTailRows: 12 });
        }
    }
    catch {
        lines = buildDetailLines(detail, width, truncate, fg, { logTailRows: 12 });
    }
    const row = listed.find(item => item.id === id);
    return {
        detail,
        lines,
        rowLine: row ? formatMainListRow(row, true, fg, width) : null,
        listLines,
        listedIds,
    };
}
