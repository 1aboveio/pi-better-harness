// Generated fixed launch domain from packages/pi-better-subagents/health-observation.ts. Do not edit directly.
import { statSync } from "node:fs";
import { DEFAULT_MAX_READ_BYTES, readAppendedLines, parseLogEvent, logReadMetrics } from "./log-cursor.domain.mjs";
import { logPathFor } from "./registry.domain.mjs";
import { loadConfig } from "./config.domain.mjs";
import { observeStall } from "./shared-stall-detector.domain.mjs";
export const DEFAULT_HEALTH_THRESHOLDS = Object.freeze({
    quietMs: 60_000,
    staleMs: 5 * 60_000,
    longToolMs: 2 * 60_000,
    longCompactionMs: 2 * 60_000,
});
function positiveMs(n, fallback) {
    const v = Number(n);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}
function envDuration(name) {
    const raw = process.env[name];
    if (!raw || raw.trim() === "")
        return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}
export function resolveHealthThresholds(partial) {
    const p = (partial ?? {});
    return {
        quietMs: positiveMs(p.quietMs ?? p.healthQuietMs, DEFAULT_HEALTH_THRESHOLDS.quietMs),
        staleMs: positiveMs(p.staleMs ?? p.healthStaleMs, DEFAULT_HEALTH_THRESHOLDS.staleMs),
        longToolMs: positiveMs(p.longToolMs ?? p.healthLongToolMs, DEFAULT_HEALTH_THRESHOLDS.longToolMs),
        longCompactionMs: positiveMs(p.longCompactionMs ?? p.healthLongCompactionMs, DEFAULT_HEALTH_THRESHOLDS.longCompactionMs),
    };
}
export function loadHealthThresholdsFromConfig(config = loadConfig()) {
    return healthThresholdsForConfig(config);
}
export function healthThresholdsForConfig(config) {
    return resolveHealthThresholds({
        ...config,
        healthQuietMs: config.healthQuietMs ?? envDuration("PI_BETTER_STALL_QUIET_MS"),
        healthStaleMs: config.healthStaleMs ?? envDuration("PI_BETTER_STALL_MS"),
    });
}
function emptyFacts() {
    return {
        activeTools: [],
        compacting: false,
        model: { state: "ok", errorHistory: [] },
        sawAgentSettled: false,
        longModelCallSupported: false,
    };
}
function eventTime(e) {
    if (typeof e.at === "number" && Number.isFinite(e.at))
        return e.at;
    if (typeof e.timestamp === "number" && Number.isFinite(e.timestamp))
        return e.timestamp;
    const msg = e.message;
    if (msg && typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
        return msg.timestamp;
    }
    return undefined;
}
function markRecovered(state) {
    if (state.lastError || state.errorHistory.length > 0 || state.retrying || state.willRetry === true) {
        state.recoveredAfterError = true;
    }
    state.retrying = false;
    if (state.willRetry === true)
        state.willRetry = false;
}
function bumpMeaningful(state, at) {
    if (typeof at !== "number" || !Number.isFinite(at))
        return;
    if (state.last === undefined || at >= state.last)
        state.last = at;
}
function isAssistantMessage(msg) {
    return !!msg && typeof msg === "object" && msg.role === "assistant";
}
function assistantIsError(msg) {
    return msg.stopReason === "error" || typeof msg.errorMessage === "string";
}
function pushError(history, entry, max = 8) {
    if (!entry.message)
        return;
    history.push(entry);
    while (history.length > max)
        history.shift();
}
export const CHILD_EVENT_FACT_TYPES = new Set([
    "tool_execution_start",
    "tool_execution_update",
    "tool_execution_end",
    "compaction_start",
    "compaction_end",
    "auto_retry_start",
    "auto_retry_end",
    "message_end",
    "turn_end",
    "agent_end",
    "agent_settled",
]);
const LEADING_TYPE = /^\s*\{\s*"type"\s*:\s*"([A-Za-z0-9_.-]+)"/;
export function mayAffectChildEventFacts(line) {
    const match = LEADING_TYPE.exec(line);
    if (!match)
        return true;
    return CHILD_EVENT_FACT_TYPES.has(match[1]);
}
export function extractChildEventFacts(events) {
    return createChildEventFactFold()(events);
}
function createChildEventFactFold(saved) {
    const openTools = new Map(saved?.openTools);
    let anonymous = saved?.anonymous ?? 0;
    const meaningful = saved?.meaningful ?? {};
    let lastToolAt = saved?.lastToolAt;
    let compacting = saved?.compacting ?? false;
    let compactionStartedAt = saved?.compactionStartedAt;
    let lastCompaction = saved?.lastCompaction;
    let sawAgentSettled = saved?.sawAgentSettled ?? false;
    let retry = saved?.retry;
    const recovery = saved?.recovery ?? {
        recoveredAfterError: false,
        retrying: false,
        willRetry: undefined,
        lastError: undefined,
        errorHistory: [],
    };
    const fold = (events) => {
        for (const raw of events) {
            logReadMetrics.healthFolded++;
            if (!raw || typeof raw !== "object")
                continue;
            const e = raw;
            const type = typeof e.type === "string" ? e.type : undefined;
            if (!type)
                continue;
            const at = eventTime(e);
            if (type === "tool_execution_start") {
                const toolName = typeof e.toolName === "string" ? e.toolName : "unknown";
                const toolCallId = typeof e.toolCallId === "string" ? e.toolCallId : undefined;
                const key = toolCallId ?? `anonymous:${anonymous++}`;
                openTools.set(key, { toolCallId, toolName, startedAt: at });
                lastToolAt = at ?? lastToolAt;
                bumpMeaningful(meaningful, at);
                continue;
            }
            if (type === "tool_execution_update") {
                lastToolAt = at ?? lastToolAt;
                bumpMeaningful(meaningful, at);
                continue;
            }
            if (type === "tool_execution_end") {
                const toolCallId = typeof e.toolCallId === "string" ? e.toolCallId : undefined;
                if (toolCallId) {
                    openTools.delete(toolCallId);
                }
                else if (typeof e.toolName === "string") {
                    const match = [...openTools].find(([, t]) => t.toolName === e.toolName);
                    if (match)
                        openTools.delete(match[0]);
                }
                lastToolAt = at ?? lastToolAt;
                bumpMeaningful(meaningful, at);
                if (e.isError !== true)
                    markRecovered(recovery);
                continue;
            }
            if (type === "compaction_start") {
                compacting = true;
                compactionStartedAt = at;
                bumpMeaningful(meaningful, at);
                continue;
            }
            if (type === "compaction_end") {
                compacting = false;
                lastCompaction = {
                    reason: typeof e.reason === "string" ? e.reason : undefined,
                    aborted: typeof e.aborted === "boolean" ? e.aborted : undefined,
                    willRetry: typeof e.willRetry === "boolean" ? e.willRetry : undefined,
                    errorMessage: typeof e.errorMessage === "string" ? e.errorMessage : undefined,
                    at,
                };
                compactionStartedAt = undefined;
                bumpMeaningful(meaningful, at);
                continue;
            }
            if (type === "auto_retry_start") {
                recovery.retrying = true;
                recovery.recoveredAfterError = false;
                recovery.willRetry = true;
                retry = {
                    attempt: typeof e.attempt === "number" ? e.attempt : undefined,
                    maxAttempts: typeof e.maxAttempts === "number" ? e.maxAttempts : undefined,
                    startedAt: at,
                };
                const msg = typeof e.errorMessage === "string" ? e.errorMessage : "model retry";
                recovery.lastError = { message: msg, at };
                pushError(recovery.errorHistory, recovery.lastError);
                bumpMeaningful(meaningful, at);
                continue;
            }
            if (type === "auto_retry_end") {
                recovery.retrying = false;
                const success = e.success === true;
                if (success) {
                    markRecovered(recovery);
                }
                else {
                    const msg = typeof e.finalError === "string"
                        ? e.finalError
                        : (recovery.lastError?.message ?? "model retry exhausted");
                    recovery.lastError = { message: msg, at };
                    pushError(recovery.errorHistory, recovery.lastError);
                    recovery.recoveredAfterError = false;
                }
                bumpMeaningful(meaningful, at);
                continue;
            }
            if (type === "message_end") {
                const msg = e.message;
                if (isAssistantMessage(msg)) {
                    if (assistantIsError(msg)) {
                        const message = typeof msg.errorMessage === "string"
                            ? msg.errorMessage
                            : "assistant stopReason=error";
                        recovery.lastError = { message, at };
                        pushError(recovery.errorHistory, recovery.lastError);
                        recovery.recoveredAfterError = false;
                        bumpMeaningful(meaningful, at);
                    }
                    else {
                        bumpMeaningful(meaningful, at);
                        markRecovered(recovery);
                    }
                }
                continue;
            }
            if (type === "turn_end") {
                const msg = e.message;
                if (isAssistantMessage(msg) && !assistantIsError(msg)) {
                    bumpMeaningful(meaningful, at);
                    markRecovered(recovery);
                }
                continue;
            }
            if (type === "agent_end") {
                if (typeof e.willRetry === "boolean")
                    recovery.willRetry = e.willRetry;
                if (recovery.willRetry === true) {
                    recovery.retrying = true;
                    recovery.recoveredAfterError = false;
                    bumpMeaningful(meaningful, at);
                }
                continue;
            }
            if (type === "agent_settled") {
                sawAgentSettled = true;
                recovery.retrying = false;
                if (recovery.willRetry === true)
                    recovery.willRetry = false;
                bumpMeaningful(meaningful, at);
                continue;
            }
        }
        let modelState = "ok";
        if (recovery.retrying || recovery.willRetry === true)
            modelState = "retrying";
        else if (recovery.lastError && !recovery.recoveredAfterError)
            modelState = "error";
        else
            modelState = "ok";
        return {
            lastMeaningfulAt: meaningful.last,
            activeTools: [...openTools.values()],
            lastToolAt,
            compacting,
            compactionStartedAt,
            lastCompaction,
            model: {
                state: modelState,
                lastError: recovery.lastError,
                errorHistory: [...recovery.errorHistory],
                retry,
            },
            sawAgentSettled,
            willRetry: recovery.willRetry,
            longModelCallSupported: false,
        };
    };
    return Object.assign(fold, { snapshot: () => ({ openTools: [...openTools], anonymous,
            meaningful, lastToolAt, compacting, compactionStartedAt, lastCompaction,
            sawAgentSettled, retry, recovery }) });
}
export function encodeHealthLogState(state) {
    return { cursor: state.cursor, truncated: state.truncated, fold: state.fold.snapshot() };
}
export function decodeHealthLogState(saved) {
    if (!saved?.fold?.recovery || !Array.isArray(saved.fold.openTools)
        || !Number.isSafeInteger(saved.cursor?.offset) || saved.cursor.offset < 0)
        throw new Error("Invalid health checkpoint");
    return { cursor: saved.cursor, truncated: saved.truncated, fold: createChildEventFactFold(saved.fold) };
}
function parseFactEvents(lines) {
    const events = [];
    const sizes = [];
    for (const line of lines) {
        const s = line.trim();
        if (!s || s[0] !== "{")
            continue;
        if (!mayAffectChildEventFacts(s))
            continue;
        try {
            events.push(parseLogEvent(s));
            sizes.push(s.length);
        }
        catch {
        }
    }
    return { events, sizes };
}
function maxHealthReadBytes() {
    const raw = process.env.PI_SUBAGENT_MAX_HEALTH_READ_BYTES;
    if (!raw)
        return DEFAULT_MAX_READ_BYTES;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_READ_BYTES;
}
const MAX_TRACKED_RUNS = 64;
const factLogStates = new Map();
export function resetChildEventLogCursor(id) {
    if (id === undefined)
        factLogStates.clear();
    else
        factLogStates.delete(id);
}
function rememberState(id, state) {
    factLogStates.delete(id);
    factLogStates.set(id, state);
    while (factLogStates.size > MAX_TRACKED_RUNS) {
        const oldest = factLogStates.keys().next();
        if (oldest.done)
            break;
        factLogStates.delete(oldest.value);
    }
}
export function extractChildEventFactsFromLog(id, opts = {}) {
    const path = opts.logPath ?? logPathFor(id);
    const rawLog = {};
    try {
        const st = statSync(path);
        rawLog.mtimeMs = Math.trunc(st.mtimeMs);
        rawLog.sizeBytes = st.size;
    }
    catch (err) {
        rawLog.error = err instanceof Error ? err.message : String(err);
    }
    void opts.now;
    if (opts.logText !== undefined) {
        const { events } = parseFactEvents(opts.logText.split("\n"));
        return { facts: extractChildEventFacts(events), rawLog };
    }
    const key = opts.logPath ?? id;
    const states = opts.states ?? factLogStates;
    const previous = states.get(key);
    const read = readAppendedLines(path, previous?.cursor, maxHealthReadBytes());
    if (read.error !== undefined) {
        rawLog.error = rawLog.error ?? read.error;
        if (!previous)
            return { facts: emptyFacts(), rawLog };
    }
    const state = read.restarted || !previous
        ? { cursor: read.cursor, fold: createChildEventFactFold(), truncated: false }
        : previous;
    state.cursor = read.cursor;
    state.truncated = state.truncated || read.truncated;
    const parsed = parseFactEvents(read.lines);
    const facts = state.fold(parsed.events);
    if (opts.states)
        states.set(key, state);
    else
        rememberState(key, state);
    if (state.truncated)
        rawLog.windowTruncated = true;
    return { facts, rawLog };
}
function processLiveness(status, supervised) {
    if (status === "orphaned")
        return "orphaned";
    if (status === "lost")
        return "lost";
    if (status === "completed" || status === "failed" || status === "killed" || status === "exited") {
        return "terminal";
    }
    if (status === "running")
        return supervised === false ? "unknown" : "supervised";
    return "unknown";
}
function fmtAge(ms) {
    let value = ms;
    if (!Number.isFinite(value) || value < 0)
        value = 0;
    const s = Math.floor(value / 1000);
    if (s < 60)
        return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60)
        return `${m}m`;
    const h = Math.floor(m / 60);
    return `${h}h${m % 60}m`;
}
export function observeRunHealth(input) {
    const thresholds = resolveHealthThresholds(input.thresholds);
    const now = input.now;
    const facts = input.facts;
    const rawLog = input.rawLog ?? {};
    const active = facts.activeTools[facts.activeTools.length - 1];
    let toolState = "idle";
    let toolAge;
    if (active) {
        const start = active.startedAt ?? facts.lastToolAt ?? facts.lastMeaningfulAt;
        toolAge = typeof start === "number" ? Math.max(0, now - start) : undefined;
        toolState = toolAge !== undefined && toolAge >= thresholds.longToolMs
            ? "long_running"
            : "running";
    }
    let compactionState = "idle";
    let compactionAge;
    if (facts.compacting) {
        const start = facts.compactionStartedAt ?? facts.lastMeaningfulAt;
        compactionAge = typeof start === "number" ? Math.max(0, now - start) : undefined;
        compactionState = compactionAge !== undefined && compactionAge >= thresholds.longCompactionMs
            ? "long_compacting"
            : "compacting";
    }
    const modelState = facts.model.state;
    let listWarning;
    if (modelState === "retrying")
        listWarning = "model retrying";
    else if (modelState === "error")
        listWarning = "model error";
    const anchor = facts.lastMeaningfulAt ?? input.startedAt;
    const meaningfulAgeMs = typeof anchor === "number" ? Math.max(0, now - anchor) : undefined;
    const explainedByPhase = toolState !== "idle"
        || compactionState !== "idle"
        || modelState === "retrying"
        || modelState === "error";
    const terminal = input.status === "failed"
        || input.status === "completed"
        || input.status === "killed"
        || input.status === "lost"
        || input.status === "exited";
    const stall = observeStall({
        now,
        lastProgressAt: facts.lastMeaningfulAt,
        startedAt: input.startedAt,
        exempt: terminal || explainedByPhase,
        thresholds: { quietMs: thresholds.quietMs, stallMs: thresholds.staleMs },
    });
    const activity = stall.state === "stalled"
        ? "stale"
        : stall.state === "quiet"
            ? "quiet"
            : stall.state === "unknown" && !terminal && !explainedByPhase
                ? "stale"
                : "healthy";
    const process = {
        liveness: processLiveness(input.status, input.process?.supervised),
        supervised: input.process?.supervised,
    };
    const compaction = {
        state: compactionState,
        startedAt: facts.compactionStartedAt,
        ageMs: compactionAge,
        last: facts.lastCompaction,
    };
    const tool = {
        state: toolState,
        active,
        ageMs: toolAge,
    };
    const model = {
        state: modelState,
        listWarning,
        lastError: facts.model.lastError,
        errorHistory: [...facts.model.errorHistory],
        retry: facts.model.retry,
    };
    const compactFacts = buildCompactFacts({
        activity,
        compaction,
        tool,
        model,
    });
    return {
        status: input.status,
        process,
        activity,
        lastMeaningfulAt: facts.lastMeaningfulAt,
        meaningfulAgeMs,
        compaction,
        tool,
        model,
        rawLog,
        compactFacts,
        thresholds,
    };
}
function buildCompactFacts(p) {
    const facts = [];
    if (p.compaction.state === "long_compacting") {
        const age = p.compaction.ageMs !== undefined ? ` ${fmtAge(p.compaction.ageMs)}` : "";
        facts.push(`long compacting${age}`.trim());
    }
    else if (p.compaction.state === "compacting") {
        const age = p.compaction.ageMs !== undefined ? ` ${fmtAge(p.compaction.ageMs)}` : "";
        facts.push(`compacting${age}`.trim());
    }
    if (p.tool.state !== "idle" && p.tool.active) {
        const age = p.tool.ageMs !== undefined ? ` ${fmtAge(p.tool.ageMs)}` : "";
        const name = p.tool.active.toolName;
        facts.push(p.tool.state === "long_running" ? `long ${name}${age}`.trim() : `${name}${age}`.trim());
    }
    if (p.model.listWarning)
        facts.push(p.model.listWarning);
    if (p.activity === "stale" && facts.length === 0)
        facts.push("stale");
    return facts.slice(0, 2);
}
