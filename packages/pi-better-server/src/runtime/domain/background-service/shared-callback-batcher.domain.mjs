// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-callback-batcher.ts. Do not edit directly.
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { harnessSettingsPath, readHarnessSetting, updateHarnessSetting, } from "./shared-harness-settings.domain.mjs";
export const CALLBACK_SETTINGS_ENTRY = "pi-better-callback-settings";
const CALLBACK_PREFERENCES_FILE = "pi-better-callback-preferences.json";
function isDeliveryMode(mode) {
    return mode === "hold" || mode === "steer";
}
function validCallbackPreferences(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return false;
    const data = value;
    return Object.keys(data).length === 2 && Object.hasOwn(data, "version") && Object.hasOwn(data, "mode")
        && data.version === 1 && isDeliveryMode(data.mode);
}
function parseCallbackPreferences(value) {
    if (!validCallbackPreferences(value))
        throw new Error('Expected { version: 1, mode: "hold" | "steer" }');
    return value;
}
function legacyCallbackPreferencesPath(seams) {
    return join((seams.agentDir ?? getAgentDir)(), "extensions", CALLBACK_PREFERENCES_FILE);
}
export function getCallbackSettings(ctx, seams = {}) {
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry?.type === "custom" && entry.customType === CALLBACK_SETTINGS_ENTRY && validCallbackPreferences(entry.data)) {
            return { mode: entry.data.mode, source: "session" };
        }
    }
    return getSessionDefault(ctx, seams);
}
function getSessionDefault(ctx, seams) {
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const defaults = globalState().sessionDefaults ??= new WeakMap();
    const initial = ctx.sessionManager ? defaults.get(ctx.sessionManager) : undefined;
    if (initial && initial.sessionId === sessionId)
        return { mode: initial.mode, source: "default" };
    const snapshot = (mode) => {
        if (ctx.sessionManager)
            defaults.set(ctx.sessionManager, { sessionId, mode });
        return { mode, source: "default" };
    };
    const path = harnessSettingsPath(seams);
    try {
        const data = readHarnessSetting("callbacks", seams, {
            path: legacyCallbackPreferencesPath(seams),
            parse: parseCallbackPreferences,
        });
        return snapshot(data === undefined ? "hold" : parseCallbackPreferences(data).mode);
    }
    catch (error) {
        const prefix = error.code ? "Cannot read" : "Invalid";
        throw new Error(`${prefix} callback default at ${path}: ${String(error)}`, { cause: error });
    }
}
export function saveCallbackDefault(mode, seams = {}) {
    if (!isDeliveryMode(mode))
        throw new Error("Invalid callback delivery mode. Nothing saved.");
    const path = harnessSettingsPath(seams);
    try {
        updateHarnessSetting("callbacks", () => ({ version: 1, mode }), seams);
    }
    catch (error) {
        throw new Error(`Cannot save callback default at ${path}: ${String(error)}`, { cause: error });
    }
}
export function changeCallbackSetting(host, ctx, mode) {
    if (!isDeliveryMode(mode))
        throw new Error("Invalid callback delivery mode. Nothing changed.");
    const data = { version: 1, mode };
    try {
        host.appendEntry(CALLBACK_SETTINGS_ENTRY, data);
    }
    catch (error) {
        data.version = 0;
        throw error;
    }
    const batcher = bindCallbackBatcher(host, ctx);
    batcher.setWhileBusy(mode);
    batcher.setAvailability(() => ctx.isIdle());
}
const GLOBAL_STATE_KEY = Symbol.for("@1aboveio/pi-better-harness/callback-batcher");
const DEFAULT_WINDOW_MS = 100;
const DEFAULT_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const MAX_LABEL_BYTES = 160;
const MAX_ID_BYTES = 200;
const MAX_STATUS_BYTES = 160;
const MAX_FAILURE_BYTES = 400;
const MAX_DECISION_BYTES = 400;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");
export const CALLBACK_BATCH_BUDGET_BYTES = 2 * 1024;
export const CALLBACK_BATCH_MAX_BYTES = 8 * 1024;
const RETRIEVAL_FOOTER = "Retrieve durable results/status with the listed tools using cursor/limit. Full results and logs are intentionally omitted.";
export const CALLBACK_BATCH_WINDOW_ENV = "PI_BETTER_CALLBACK_BATCH_MS";
export const DEFAULT_CALLBACK_BATCH_WINDOW_MS = DEFAULT_WINDOW_MS;
export function resolveCallbackBatchWindowMs(value = process.env[CALLBACK_BATCH_WINDOW_ENV]) {
    if (value === undefined || value === null || value === "")
        return DEFAULT_WINDOW_MS;
    const parsed = Number(value);
    if (!Number.isFinite(parsed))
        return DEFAULT_WINDOW_MS;
    return Math.max(0, Math.min(5_000, Math.floor(parsed)));
}
export function utf8ByteLength(text) {
    return encoder.encode(text).byteLength;
}
export function callbackBatchBudget(requested) {
    const parsed = typeof requested === "number" ? requested
        : typeof requested === "string" && requested.trim() !== "" ? Number(requested)
            : Number.NaN;
    if (!Number.isFinite(parsed) || parsed <= 0)
        return CALLBACK_BATCH_BUDGET_BYTES;
    return Math.min(Math.max(1, Math.floor(parsed)), CALLBACK_BATCH_MAX_BYTES);
}
function completeUtf8End(bytes, to) {
    if (to <= 0)
        return 0;
    if (to >= bytes.length)
        return bytes.length;
    let seqStart = to - 1;
    while (seqStart > 0 && (bytes[seqStart] & 0xc0) === 0x80)
        seqStart -= 1;
    if ((bytes[seqStart] & 0xc0) === 0x80)
        return to;
    const lead = bytes[seqStart];
    const needed = lead <= 0x7f ? 1
        : (lead & 0xe0) === 0xc0 ? 2
            : (lead & 0xf0) === 0xe0 ? 3
                : (lead & 0xf8) === 0xf0 ? 4
                    : 1;
    return seqStart + needed > to ? seqStart : to;
}
function clipUtf8Prefix(text, maxBytes) {
    if (maxBytes <= 0)
        return "";
    const bytes = encoder.encode(text);
    if (bytes.byteLength <= maxBytes)
        return text;
    return decoder.decode(bytes.subarray(0, completeUtf8End(bytes, Math.min(maxBytes, bytes.byteLength))));
}
function boundedField(value, maxBytes) {
    const oneLine = String(value ?? "").replace(/\s+/g, " ").trim();
    if (utf8ByteLength(oneLine) <= maxBytes)
        return oneLine;
    const ellipsis = "...";
    return `${clipUtf8Prefix(oneLine, Math.max(0, maxBytes - utf8ByteLength(ellipsis)))}${ellipsis}`;
}
function boundedStatus(value) {
    const status = String(value ?? "").replace(/\s+/g, " ").trim();
    if (utf8ByteLength(status) <= MAX_STATUS_BYTES)
        return status;
    const notes = status.split(/;\s+/).filter(Boolean);
    const omission = (count) => ` (+${count} more status note${count === 1 ? "" : "s"}; see inspect)`;
    const reserve = utf8ByteLength(omission(notes.length));
    let kept = notes[0] ?? "";
    if (utf8ByteLength(kept) + reserve > MAX_STATUS_BYTES) {
        const suffix = " (clipped; see inspect)";
        return `${clipUtf8Prefix(kept, MAX_STATUS_BYTES - utf8ByteLength(suffix))}${suffix}`;
    }
    let count = 1;
    for (const note of notes.slice(1)) {
        const next = `${kept}; ${note}`;
        if (utf8ByteLength(next) + reserve > MAX_STATUS_BYTES)
            break;
        kept = next;
        count += 1;
    }
    return count < notes.length ? `${kept}${omission(notes.length - count)}` : kept;
}
function inspectFor(event) {
    const id = boundedField(event.inspectId ?? event.id, MAX_ID_BYTES);
    return event.detailTool === "bg_task_status"
        ? `bg_task_status id=${id}`
        : `subagent_result id=${JSON.stringify(id)}`;
}
function incidentLines(rows, total, maxBytes, indent) {
    const lines = [];
    let used = 0;
    let shown = 0;
    for (const row of rows) {
        const line = `${indent}${String(row).replace(/\s+/g, " ").trim()}`;
        const size = utf8ByteLength(line) + 1;
        if (used + size <= maxBytes) {
            lines.push(line);
            used += size;
            shown += 1;
            continue;
        }
        if (lines.length === 0 && maxBytes - indent.length > 48) {
            lines.push(`${indent}${boundedField(row, maxBytes - utf8ByteLength(indent) - 1)} (clipped)`);
        }
        break;
    }
    return { lines, shown, total: Math.max(total, rows.length) };
}
function countsLine(incidents, inspect) {
    if (incidents.total <= 0)
        return undefined;
    const omitted = Math.max(0, incidents.total - incidents.shown);
    return `  incidents=${incidents.total} shown=${incidents.shown}` +
        (omitted > 0 ? ` omittedIncidents=${omitted} retrieve: ${inspect} (incident pages via cursor)` : "");
}
function eventIncidents(event, failureBytes) {
    if (event.failureRows && event.failureRows.length) {
        return incidentLines(event.failureRows, event.incidentCount ?? event.failureRows.length, failureBytes, "  failure: ");
    }
    if (event.failure) {
        const total = event.incidentCount ?? 1;
        const whole = incidentLines([event.failure], 1, failureBytes, "  failure: ");
        const legacyShown = whole.shown ? Math.max(0, total - (event.omittedIncidents ?? 0)) : 0;
        return { lines: whole.lines, shown: legacyShown, total };
    }
    const total = event.incidentCount ?? 0;
    return { lines: [], shown: 0, total };
}
function formatRow(event, detailBytes = MAX_FAILURE_BYTES + MAX_DECISION_BYTES) {
    const source = boundedField(event.source, 40);
    const id = boundedField(event.id, MAX_ID_BYTES);
    const label = boundedField(event.label, MAX_LABEL_BYTES);
    const status = boundedStatus(event.status);
    const inspect = inspectFor(event);
    const lines = [
        `- source=${source} | id=${id} | label=${JSON.stringify(label)} | status=${status} | inspect: ${inspect}`,
    ];
    if (event.outcome) {
        const outcome = boundedField(event.outcome, 80);
        if (outcome && outcome !== status)
            lines.push(`  outcome=${outcome}`);
    }
    const decisionBytes = Math.min(MAX_DECISION_BYTES, Math.floor(detailBytes / 2));
    if (event.decision && decisionBytes > 24)
        lines.push(`  decision: ${boundedField(event.decision, decisionBytes)}`);
    const incidents = eventIncidents(event, Math.max(0, Math.min(MAX_FAILURE_BYTES * 2, detailBytes - decisionBytes)));
    lines.push(...incidents.lines);
    const counts = countsLine(incidents, inspect);
    if (counts)
        lines.push(counts);
    return lines.join("\n");
}
function renderBatch(represented, omitted, detailBytes) {
    const count = represented.length;
    const heading = `${count} background completion${count === 1 ? " is" : "s are"} ready:`;
    const omittedLine = omitted > 0
        ? `${omitted} more completion${omitted === 1 ? "" : "s"} omitted from this batch (not receipted; still queued).`
        : undefined;
    return [heading, ...represented.map((event) => formatRow(event, detailBytes)), omittedLine, RETRIEVAL_FOOTER]
        .filter((line) => Boolean(line))
        .join("\n");
}
function clipRendered(text, maxBytes) {
    if (utf8ByteLength(text) <= maxBytes)
        return text;
    const suffix = "\n[clipped to callback budget]";
    const budget = maxBytes - utf8ByteLength(suffix);
    if (budget < 24)
        return clipUtf8Prefix(text, maxBytes);
    return `${clipUtf8Prefix(text, budget)}${suffix}`;
}
function eventPriority(event) {
    if (event.failure || event.failureRows?.length || (event.omittedIncidents ?? 0) > 0 || (event.incidentCount ?? 0) > 0)
        return 0;
    if (event.decision)
        return 1;
    const status = String(event.status ?? "").toLowerCase();
    if (/(?:fail|orphan|lost|timed_out|timeout|unresolved|incomplete|observation incomplete)/.test(status))
        return 0;
    return 2;
}
export function formatUrgentCallback(event, options = {}) {
    const maxBytes = callbackBatchBudget(options.maxBytes);
    const target = event.inspectId ?? event.id;
    const id = boundedField(target, MAX_ID_BYTES);
    const label = boundedField(event.label, MAX_LABEL_BYTES);
    const status = boundedStatus(event.status);
    const tool = event.detailTool
        ?? (event.source === "background-task" ? "bg_task_status" : "subagent_result");
    const inspectTarget = tool === "bg_task_status" ? `bg_task_status id=${id}` : `subagent_result id=${JSON.stringify(id)}`;
    const inspect = `Inspect: ${inspectTarget}`;
    const header = `${boundedField(event.source, 40)} id=${id} label=${JSON.stringify(label)} status=${status}`;
    const source = String(event.content ?? "").trim();
    const rows = event.failureRows ?? [];
    const total = rows.length ? Math.max(rows.length, event.incidentCount ?? 0) : event.incidentCount ?? 0;
    const legacyOmitted = rows.length ? 0 : event.omittedIncidents ?? 0;
    const counts = (shown) => {
        if (total <= 0)
            return undefined;
        const omitted = rows.length ? total - shown : legacyOmitted;
        const shownPart = rows.length ? ` shown=${shown}` : "";
        return `incidents=${total}${shownPart}` +
            (omitted > 0 ? ` omittedIncidents=${omitted} retrieve: ${inspectTarget} (incident pages via cursor)` : "");
    };
    const render = (body, note, shownRows) => [header, body, note, ...shownRows, counts(shownRows.length), inspect]
        .filter((part) => Boolean(part && part.length > 0))
        .join("\n");
    const fixed = utf8ByteLength(render("", undefined, [])) + 16;
    const room = Math.max(0, maxBytes - fixed);
    const contentShare = rows.length ? Math.floor(room / 2) : room;
    let body = source;
    let note;
    if (utf8ByteLength(source) > contentShare) {
        const noteFor = (omitted) => `omittedBytes=${omitted} retrieve: ${inspectTarget}`;
        const clipped = clipUtf8Prefix(source, Math.max(0, contentShare - utf8ByteLength(noteFor(utf8ByteLength(source))) - 1));
        body = clipped;
        note = noteFor(utf8ByteLength(source) - utf8ByteLength(clipped));
    }
    const shown = [];
    for (const row of rows) {
        const line = String(row).replace(/\s+/g, " ").trim();
        if (utf8ByteLength(render(body, note, [...shown, line])) + 8 > maxBytes)
            break;
        shown.push(line);
    }
    const rendered = render(body, note, shown);
    if (utf8ByteLength(rendered) <= maxBytes)
        return rendered;
    const minimal = render("", source ? `omittedBytes=${utf8ByteLength(source)} retrieve: ${inspectTarget}` : undefined, []);
    return clipRendered(minimal, maxBytes);
}
export function packCallbackBatch(events, options = {}) {
    const maxBytes = callbackBatchBudget(options.maxBytes);
    if (events.length === 0) {
        return { text: renderBatch([], 0), represented: [], omitted: 0 };
    }
    const ranked = events.map((event, index) => ({ event, index }))
        .sort((a, b) => eventPriority(a.event) - eventPriority(b.event) || a.index - b.index);
    const selected = new Set();
    const renderSelected = () => {
        const represented = events.filter((_, index) => selected.has(index));
        return renderBatch(represented, events.length - selected.size);
    };
    for (const { index } of ranked) {
        selected.add(index);
        if (utf8ByteLength(renderSelected()) <= maxBytes)
            continue;
        selected.delete(index);
        if (selected.size === 0) {
            const event = events[index];
            for (const detail of [MAX_FAILURE_BYTES, 200, 0]) {
                const text = renderBatch([event], events.length - 1, detail);
                if (utf8ByteLength(text) <= maxBytes) {
                    return { text, represented: [event], omitted: events.length - 1 };
                }
            }
            return {
                text: clipRendered(renderBatch([event], events.length - 1, 0), maxBytes),
                represented: [event],
                omitted: events.length - 1,
            };
        }
    }
    const represented = events.filter((_, index) => selected.has(index));
    return {
        text: renderSelected(),
        represented,
        omitted: events.length - represented.length,
    };
}
export function formatCallbackBatch(events, options = {}) {
    return packCallbackBatch(events, options).text;
}
export function createCallbackRunBoundary() {
    const activeTools = new Set();
    let running = false;
    return {
        setForegroundRunning(value) { running = value; },
        reset() { running = false; activeTools.clear(); },
        canSteer: () => running && activeTools.size === 0,
        toolStarted: (id) => { activeTools.add(id); },
        toolEnded: (id) => activeTools.delete(id),
        hasActiveTools: () => activeTools.size > 0,
    };
}
export function createCallbackBatcher(host, options = {}) {
    const windowMs = options.windowMs ?? resolveCallbackBatchWindowMs();
    const retryMs = Math.max(1, options.retryMs ?? DEFAULT_RETRY_MS);
    let whileBusy = options.whileBusy ?? "hold";
    const maxBytes = callbackBatchBudget(options.maxBytes);
    const pending = new Map();
    const inFlight = new Set();
    const urgentInFlight = new Set();
    const urgentSettlements = new Set();
    const handedOff = new Map();
    const boundary = createCallbackRunBoundary();
    let sequence = 0;
    let timer;
    let timerDue = Infinity;
    let flushPromise;
    let isAvailable = options.isAvailable ?? (() => true);
    let gated = options.isAvailable !== undefined;
    let awaitingRun = false;
    let cancelled = false;
    let generation = 0;
    const deliveryMode = () => {
        if (cancelled)
            return undefined;
        try {
            if (!isAvailable()) {
                awaitingRun = false;
                return whileBusy === "steer" && boundary.canSteer() ? "steer" : undefined;
            }
            return !awaitingRun ? "followUp" : undefined;
        }
        catch {
            return undefined;
        }
    };
    const cancelTimer = () => {
        if (timer)
            clearTimeout(timer);
        timer = undefined;
        timerDue = Infinity;
    };
    const schedule = (delayMs, retryOnly = false) => {
        if (cancelled || pending.size === 0)
            return;
        const delay = deliveryMode() ? delayMs : retryOnly ? Math.max(retryMs, delayMs) : retryMs;
        const due = Date.now() + Math.max(1, delay);
        if (timerDue <= due)
            return;
        cancelTimer();
        timerDue = due;
        timer = setTimeout(() => {
            timer = undefined;
            timerDue = Infinity;
            void drain(false);
        }, Math.max(1, delay));
        timer.unref?.();
    };
    const schedulePending = () => {
        const now = Date.now();
        let retryDelay = Infinity;
        let fresh = false;
        for (const item of pending.values()) {
            if (item.retryAt === undefined)
                fresh = true;
            else
                retryDelay = Math.min(retryDelay, item.retryAt - now);
        }
        schedule(fresh ? Math.min(windowMs, retryDelay) : retryDelay, !fresh);
    };
    const enqueue = (event) => {
        if (event.callback === false)
            return false;
        const key = completionKey(event);
        if (pending.has(key) || inFlight.has(key))
            return false;
        pending.set(key, { event, sequence: sequence++ });
        schedule(windowMs);
        return true;
    };
    const performFlush = async (force, toolBoundary) => {
        cancelTimer();
        const started = generation;
        const mode = deliveryMode();
        if (!mode)
            return false;
        const now = Date.now();
        const snapshot = [...pending.entries()]
            .filter(([, item]) => force || item.retryAt === undefined || item.retryAt <= now
            || (toolBoundary && item.failures === 1))
            .sort((a, b) => a[1].sequence - b[1].sequence);
        for (const [key] of snapshot) {
            pending.delete(key);
            inFlight.add(key);
        }
        const deliverable = [];
        let deferred = false;
        const requeue = (key, item, failed) => {
            inFlight.delete(key);
            if (generation !== started)
                return;
            if (failed) {
                deferred = true;
                const cap = Math.max(retryMs, MAX_RETRY_MS);
                item.failures = (item.failures ?? 0) + 1;
                item.retryAt = Date.now() + Math.min(cap, retryMs * 2 ** (item.failures - 1));
            }
            else {
                item.retryAt = undefined;
            }
            pending.set(key, item);
        };
        for (const item of snapshot) {
            const [key, pendingEvent] = item;
            const priorHandoff = handedOff.get(key);
            if (priorHandoff !== undefined) {
                if (!invokeDelivered(pendingEvent.event, priorHandoff)) {
                    requeue(key, pendingEvent, true);
                }
                else
                    inFlight.delete(key);
                continue;
            }
            const disposition = eventDisposition(pendingEvent.event);
            if (disposition.kind === "deferred") {
                requeue(key, pendingEvent, true);
                continue;
            }
            if (disposition.kind === "delivered") {
                inFlight.delete(key);
                continue;
            }
            if (disposition.kind === "suppressed") {
                invokeSuppressed(pendingEvent.event, disposition.reason, Date.now());
                inFlight.delete(key);
                continue;
            }
            deliverable.push(item);
        }
        if (deliverable.length === 0)
            return !deferred;
        let packed = packCallbackBatch(deliverable.map(([, item]) => item.event), { maxBytes });
        const representedSet = new Set(packed.represented);
        const representedItems = deliverable.filter(([key, item]) => {
            if (!representedSet.has(item.event))
                return false;
            if (!item.event.claimDelivery)
                return true;
            try {
                if (item.event.claimDelivery())
                    return true;
            }
            catch {
                requeue(key, item, true);
                return false;
            }
            inFlight.delete(key);
            return false;
        });
        const overflowItems = deliverable.filter(([, item]) => !representedSet.has(item.event));
        if (representedItems.length !== representedSet.size) {
            packed = packCallbackBatch(representedItems.map(([, item]) => item.event), { maxBytes });
        }
        if (!representedItems.length) {
            for (const [key, item] of overflowItems)
                requeue(key, item, false);
            return false;
        }
        const receiptDetails = { completionEventIds: representedItems.map(([, item]) => item.event.receiptId).filter((id) => Boolean(id)) };
        const reservations = [];
        let handedToHost = false;
        try {
            let triggerTurn = false;
            for (const [, { event }] of representedItems) {
                const admission = event.triggerTurn?.();
                if (typeof admission === "object")
                    reservations.push(admission);
                if (admission !== false)
                    triggerTurn = true;
            }
            awaitingRun = triggerTurn && mode === "followUp" && gated;
            const handoff = host.sendMessage({
                customType: "background-completion-batch",
                content: packed.text,
                display: true,
                ...(receiptDetails.completionEventIds.length ? { details: receiptDetails } : {}),
            }, { deliverAs: mode, triggerTurn });
            handedToHost = true;
            await handoff;
        }
        catch {
            if (!handedToHost) {
                for (const reservation of reservations) {
                    try {
                        reservation.onRefused();
                    }
                    catch { }
                }
            }
            else {
                for (const [, { event }] of representedItems)
                    event.onUncertainHandoff?.();
            }
            awaitingRun = false;
            for (const [key, item] of representedItems)
                requeue(key, item, true);
            for (const [key, item] of overflowItems)
                requeue(key, item, false);
            return false;
        }
        const deliveredAt = Date.now();
        for (const [key, item] of representedItems) {
            handedOff.set(key, deliveredAt);
            if (!invokeDelivered(item.event, deliveredAt)) {
                requeue(key, item, true);
            }
            else
                inFlight.delete(key);
        }
        for (const [key, item] of overflowItems)
            requeue(key, item, false);
        return !deferred;
    };
    const drain = (force, toolBoundary = false) => {
        if (flushPromise)
            return flushPromise;
        flushPromise = performFlush(force, toolBoundary).finally(() => {
            flushPromise = undefined;
            schedulePending();
        });
        return flushPromise;
    };
    const deliverUrgent = (event) => {
        const key = eventKey(event);
        if (urgentInFlight.has(key))
            return false;
        const priorHandoff = handedOff.get(key);
        if (priorHandoff !== undefined)
            return invokeDelivered(event, priorHandoff);
        const acknowledge = () => {
            const at = Date.now();
            handedOff.set(key, at);
            return invokeDelivered(event, at);
        };
        const disposition = eventDisposition(event);
        if (disposition.kind === "deferred")
            return false;
        if (disposition.kind === "delivered")
            return true;
        if (disposition.kind === "suppressed") {
            invokeSuppressed(event, disposition.reason, Date.now());
            return true;
        }
        urgentInFlight.add(key);
        try {
            const handoff = host.sendMessage({ customType: event.customType, content: formatUrgentCallback(event, { maxBytes }), display: true,
                ...(event.receiptId ? { details: { urgentEventId: event.receiptId } } : {}) }, { deliverAs: "followUp", triggerTurn: true });
            if (isPromiseLike(handoff)) {
                const settlement = Promise.resolve(handoff).then(() => acknowledge(), () => false).finally(() => { urgentInFlight.delete(key); urgentSettlements.delete(settlement); });
                urgentSettlements.add(settlement);
                return settlement;
            }
            const acknowledged = acknowledge();
            urgentInFlight.delete(key);
            return acknowledged;
        }
        catch {
            urgentInFlight.delete(key);
            return false;
        }
    };
    const api = {
        enqueue,
        withdraw(event) {
            const key = completionKey(event);
            if (pending.get(key)?.event !== event)
                return;
            pending.delete(key);
            if (pending.size === 0)
                cancelTimer();
        },
        flush: () => drain(true),
        setHost(next) { host = next; },
        setAvailability(check) {
            gated = true;
            isAvailable = check;
            cancelled = false;
            deliveryMode();
            cancelTimer();
            schedulePending();
        },
        setWhileBusy(mode) {
            if (!isDeliveryMode(mode))
                throw new Error("Invalid callback delivery mode. Nothing changed.");
            whileBusy = mode;
            cancelTimer();
            schedulePending();
        },
        setForegroundRunning(running) {
            boundary.setForegroundRunning(running);
            cancelTimer();
            schedulePending();
        },
        toolStarted(toolCallId) {
            boundary.toolStarted(toolCallId);
        },
        async toolEnded(toolCallId) {
            const ended = boundary.toolEnded(toolCallId);
            if (boundary.hasActiveTools() || whileBusy !== "steer" || cancelled)
                return false;
            if (!ended)
                return flushPromise ?? false;
            if (flushPromise)
                await flushPromise;
            return pending.size > 0 ? drain(false, true) : true;
        },
        deliverUrgent,
        async settled() {
            await flushPromise;
            await Promise.all([...urgentSettlements]);
        },
        cancel() {
            generation++;
            cancelTimer();
            pending.clear();
            awaitingRun = false;
            boundary.reset();
            cancelled = true;
        },
        pendingCount() {
            return pending.size;
        },
    };
    return api;
}
export function getCallbackBatcher(host, options = {}) {
    const state = globalState();
    const key = host.events ?? host;
    const existing = state.byHost.get(key);
    if (existing) {
        existing.setHost(host);
        return existing;
    }
    const created = createCallbackBatcher(host, options);
    state.byHost.set(key, created);
    return created;
}
export function cancelCallbackBatch(host) {
    const batcher = globalState().byHost.get(host.events ?? host);
    batcher?.setAvailability(() => false);
    batcher?.cancel();
}
export function setCallbackBatchContext(host, ctx, seams = {}) {
    const batcher = bindCallbackBatcher(host, ctx);
    let mode = "hold";
    try {
        const settings = getCallbackSettings(ctx, seams);
        if (settings.source === "session") {
            try {
                getSessionDefault(ctx, seams);
            }
            catch {
                if (ctx.sessionManager) {
                    const defaults = globalState().sessionDefaults ??= new WeakMap();
                    defaults.set(ctx.sessionManager, { sessionId: ctx.sessionManager.getSessionId?.(), mode: "hold" });
                }
            }
        }
        mode = settings.mode;
    }
    catch (error) {
        try {
            ctx.ui?.notify(`Callback delivery restored to hold: ${String(error)}`, "error");
        }
        catch { }
    }
    batcher.setWhileBusy(mode);
    batcher.setAvailability(() => ctx.isIdle());
}
function bindCallbackBatcher(host, ctx) {
    const state = globalState();
    const bySession = state.bySession ??= new WeakMap();
    const shared = ctx.sessionManager ? bySession.get(ctx.sessionManager) : undefined;
    const batcher = shared ?? getCallbackBatcher(host);
    if (ctx.sessionManager)
        bySession.set(ctx.sessionManager, batcher);
    state.byHost.set(host.events ?? host, batcher);
    batcher.setHost(host);
    return batcher;
}
function globalState() {
    const root = globalThis;
    root[GLOBAL_STATE_KEY] ??= { byHost: new WeakMap() };
    return root[GLOBAL_STATE_KEY];
}
function eventKey(event) {
    return `${event.source}\u0000${event.id}\u0000${event.status}`;
}
function completionKey(event) {
    return `${event.source}\u0000${event.id}`;
}
function eventDisposition(event) {
    try {
        if (event.isDelivered?.())
            return { kind: "delivered" };
    }
    catch {
        return { kind: "deferred" };
    }
    try {
        const reason = event.getSuppressionReason?.();
        return reason ? { kind: "suppressed", reason } : { kind: "deliver" };
    }
    catch {
        return { kind: "deferred" };
    }
}
function invokeDelivered(event, at) {
    try {
        event.onDelivered?.(at);
        return true;
    }
    catch {
        return false;
    }
}
function invokeSuppressed(event, reason, at) {
    try {
        event.onSuppressed?.(reason, at);
    }
    catch { }
}
function isPromiseLike(value) {
    return (typeof value === "object" || typeof value === "function")
        && value !== null
        && typeof value.then === "function";
}
