// Generated fixed launch domain from packages/pi-better-subagents/timing.ts. Do not edit directly.
import { taskDeadline } from "./shared-operation-coordinator/src/task-lifetime.domain.mjs";
import { createHash } from "node:crypto";
export const DEFAULT_TIMING_MINUTES = Object.freeze({
    deadline: 0,
    grace: 5,
    max: 60,
    toolWait: 5,
    stuck: 10,
});
export function continuationTimingParams(timing, now) {
    const remaining = (at) => Math.max(1, at - now) / 60_000;
    return {
        ...(timing.deadlineAt !== undefined ? { deadline_minutes: remaining(timing.deadlineAt) } : {}),
        max_minutes: timing.ceilingAt === undefined ? 0 : remaining(timing.ceilingAt),
        grace_minutes: timing.graceMs / 60_000,
        ...(timing.toolWaitMs !== undefined ? { tool_wait_minutes: timing.toolWaitMs / 60_000 } : {}),
        ...(timing.stuckMs !== undefined ? { stuck_minutes: timing.stuckMs / 60_000 } : {}),
    };
}
export const TIMING_ENV = Object.freeze({
    deadline: "PI_SUBAGENT_DEADLINE_MINUTES",
    grace: "PI_SUBAGENT_GRACE_MINUTES",
    max: "PI_SUBAGENT_MAX_MINUTES",
    toolWait: "PI_SUBAGENT_TOOL_WAIT_MINUTES",
    stuck: "PI_SUBAGENT_STUCK_MINUTES",
});
const PARAM_KEYS = ["deadline_minutes", "grace_minutes", "max_minutes", "tool_wait_minutes", "stuck_minutes"];
const MAX_MINUTES = 7 * 24 * 60;
const MINUTE = 60_000;
export const MAX_TIMING_MINUTES = MAX_MINUTES;
export function isTimingMinutes(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_MINUTES;
}
export function validatedTimingMinutes(value, label = "minutes") {
    const parsed = minutes(value, label);
    if (parsed === undefined) {
        throw new Error(`${label} must be a number of minutes from 0 to ${MAX_MINUTES} (0 disables); got ${JSON.stringify(value)}.`);
    }
    return parsed;
}
function minutes(value, label) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value === "string") {
        if (value.trim() === "")
            return undefined;
        value = Number(value);
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_MINUTES) {
        throw new Error(`${label} must be a number of minutes from 0 to ${MAX_MINUTES} (0 disables); got ${JSON.stringify(value)}.`);
    }
    return value;
}
export function assertTimingParams(params, label = "") {
    for (const key of PARAM_KEYS)
        minutes(params?.[key], `${label}${key}`);
}
function pick(param, env, setting, fallback, names) {
    return minutes(param, names[0]) ?? minutes(env, names[1]) ?? minutes(setting, names[2]) ?? fallback;
}
export function configuredMaxMinutes(params, settings, env) {
    return pick(params.max_minutes, env[TIMING_ENV.max], settings.maxMinutes, DEFAULT_TIMING_MINUTES.max, ["max_minutes", TIMING_ENV.max, "maxMinutes"]);
}
export function resolveRunTiming(input) {
    const p = input.params ?? {};
    const s = input.settings ?? {};
    const env = input.env ?? {};
    const deadline = pick(p.deadline_minutes, env[TIMING_ENV.deadline], s.deadlineMinutes, DEFAULT_TIMING_MINUTES.deadline, ["deadline_minutes", TIMING_ENV.deadline, "deadlineMinutes"]);
    const grace = pick(p.grace_minutes, env[TIMING_ENV.grace], s.graceMinutes, DEFAULT_TIMING_MINUTES.grace, ["grace_minutes", TIMING_ENV.grace, "graceMinutes"]);
    const max = configuredMaxMinutes(p, s, env);
    const toolWait = pick(p.tool_wait_minutes, env[TIMING_ENV.toolWait], s.toolWaitMinutes, DEFAULT_TIMING_MINUTES.toolWait, ["tool_wait_minutes", TIMING_ENV.toolWait, "toolWaitMinutes"]);
    const stuck = pick(p.stuck_minutes, env[TIMING_ENV.stuck], s.stuckMinutes, DEFAULT_TIMING_MINUTES.stuck, ["stuck_minutes", TIMING_ENV.stuck, "stuckMinutes"]);
    return {
        ...(deadline > 0 ? { deadlineAt: input.startedAt + Math.round(deadline * MINUTE) } : {}),
        graceMs: Math.round(grace * MINUTE),
        ceilingAt: taskDeadline(input.startedAt, max > 0 ? input.startedAt + Math.round(max * MINUTE) : undefined),
        ...(toolWait > 0 ? { toolWaitMs: Math.round(toolWait * MINUTE) } : {}),
        ...(stuck > 0 ? { stuckMs: Math.round(stuck * MINUTE) } : {}),
    };
}
const TIMING_DESCRIPTIONS = {
    deadline_minutes: "Optional soft deadline in minutes (default: none; 0 = none; null or omitted = inherit: in a batch job the shared value, otherwise the default). At the deadline the child is told to stop starting new work, commit what is done, and report, and you get one wake. Grace starts when the message reaches the child (after its current tool call); if it has not finished by then, the harness stops it with reason deadline.",
    grace_minutes: "Minutes after the wrap-up message reaches the child before the run is stopped (default 5; null or omitted = inherit).",
    max_minutes: "Optional hard ceiling in minutes (default: 60; 0 uses the 24-hour maximum; null or omitted = inherit). The run is stopped at once, without grace, with reason ceiling.",
    tool_wait_minutes: "Tool-call wait alert in minutes (default 5; 0 = off; null or omitted = inherit). While a tool call stays open this long you get one factual wake for that call, including a normal long test. Parallel calls alert independently. The alert does not stop or cancel the run.",
    stuck_minutes: "No-progress window in minutes (default 10; 0 = off; null or omitted = inherit). Progress is any successful tool call that is not an exact repeat of an earlier one (same tool, same arguments); edits, writes, commits, and a success after a failure always count. Time inside a running tool call does not count. Wakes you once per stuck spell; never stops the run.",
};
export function timingParameterSchemas(Type) {
    const raw = (schema) => (typeof Type.Unsafe === "function" ? Type.Unsafe(schema) : schema);
    const field = (description) => Type.Optional(raw({ anyOf: [{ type: "null" }, { type: "number", minimum: 0 }], description }));
    return {
        deadline_minutes: field(TIMING_DESCRIPTIONS.deadline_minutes),
        grace_minutes: field(TIMING_DESCRIPTIONS.grace_minutes),
        max_minutes: field(TIMING_DESCRIPTIONS.max_minutes),
        tool_wait_minutes: field(TIMING_DESCRIPTIONS.tool_wait_minutes),
        stuck_minutes: field(TIMING_DESCRIPTIONS.stuck_minutes),
    };
}
export function emptyProgress(startedAt, inFlight) {
    const state = { startedAt, open: new Map(), seen: new Set(), pausedMs: 0, lastToolFailed: false };
    const seeds = Array.isArray(inFlight) ? inFlight : [inFlight ?? {}];
    const sinceValues = [];
    for (const seed of seeds) {
        if (typeof seed?.id !== "string" || seed.id === "" || typeof seed.since !== "number" || !Number.isFinite(seed.since))
            continue;
        const since = Math.max(startedAt, seed.since);
        state.open.set(seed.id, {
            name: typeof seed.name === "string" ? seed.name : "",
            ...(typeof seed.command === "string" ? { command: seed.command } : {}),
            novel: false, seeded: true, startedAt: since,
        });
        sinceValues.push(since);
    }
    if (sinceValues.length > 0) {
        state.inFlightSince = Math.min(...sinceValues);
    }
    return state;
}
const GIT_COMMIT = /(^|[\s;&|(])git(\s+-[cC]\s+\S+)*\s+commit\b/;
export const MAX_SEEN_CALLS = 4096;
function normalizeArgs(value) {
    if (Array.isArray(value))
        return value.map(normalizeArgs);
    if (value && typeof value === "object") {
        const out = {};
        for (const key of Object.keys(value).sort()) {
            const v = value[key];
            if (v === null || v === undefined)
                continue;
            out[key] = normalizeArgs(v);
        }
        return out;
    }
    return value;
}
export function callKey(name, args) {
    return createHash("sha256").update(name).update("\u0000").update(JSON.stringify(normalizeArgs(args ?? {})) ?? "").digest("base64url").slice(0, 22);
}
function remember(state, key) {
    if (state.seen.has(key))
        return false;
    state.seen.add(key);
    if (state.seen.size > MAX_SEEN_CALLS) {
        const oldest = state.seen.values().next().value;
        if (oldest !== undefined)
            state.seen.delete(oldest);
    }
    return true;
}
export function isMutatingTool(name) {
    return /(?:^|[_-])(?:edit|write|patch|replace)(?:$|[_-])|^multi_?edit$/i.test(name);
}
function isProgressResult(name, command, afterFailure, novel) {
    if (afterFailure || novel)
        return true;
    if (isMutatingTool(name))
        return true;
    return name === "bash" && typeof command === "string" && GIT_COMMIT.test(command);
}
export function isProgressRelevantLine(line) {
    const head = line.slice(0, 160);
    return head.includes('"tool_execution_start"') || head.includes('"tool_execution_end"') || head.includes('"message_end"');
}
export function foldProgress(state, event) {
    const type = event.type;
    if (type === "tool_execution_start") {
        const id = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
        if (!id)
            return;
        const args = event.args;
        const name = String(event.toolName ?? "");
        const seedSince = state.inFlightSince;
        let supersededSeed = false;
        const boundary = state.lastEventAt;
        for (const [openId, call] of state.open) {
            if (call.seeded && openId !== id && boundary !== undefined && boundary > call.startedAt) {
                state.open.delete(openId);
                supersededSeed = true;
            }
        }
        if (supersededSeed && state.open.size === 0 && seedSince !== undefined) {
            state.pausedMs += Math.max(0, (state.lastEventAt ?? state.startedAt) - seedSince);
            state.inFlightSince = undefined;
        }
        if (state.open.size === 0)
            state.inFlightSince = state.lastEventAt ?? state.startedAt;
        const startedAt = state.open.get(id)?.startedAt ?? state.lastEventAt ?? state.startedAt;
        state.open.set(id, {
            name,
            command: typeof args?.command === "string" ? args.command : undefined,
            novel: remember(state, callKey(name, event.args)),
            startedAt,
        });
        return;
    }
    if (type === "tool_execution_end" && typeof event.parentToolCallId === "string") {
        const id = event.toolCallId;
        if (typeof id === "string" && state.open.delete(id) && state.open.size === 0) {
            state.inFlightSince = undefined;
        }
        return;
    }
    if (type !== "message_end")
        return;
    const message = event.message;
    const at = typeof message?.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : undefined;
    if (at === undefined)
        return;
    state.lastEventAt = Math.max(state.lastEventAt ?? at, at);
    if (message?.role !== "toolResult")
        return;
    const id = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
    const started = id ? state.open.get(id) : undefined;
    if (id)
        state.open.delete(id);
    if (state.open.size === 0 && state.inFlightSince !== undefined) {
        state.pausedMs += Math.max(0, at - state.inFlightSince);
        state.inFlightSince = undefined;
    }
    const failed = message.isError === true;
    const name = String(message.toolName ?? started?.name ?? "");
    if (!failed && isProgressResult(name, started?.command, state.lastToolFailed, started?.novel === true)) {
        state.lastProgressAt = Math.max(state.lastProgressAt ?? at, at);
        state.pausedMs = 0;
        if (state.open.size > 0)
            state.inFlightSince = at;
    }
    state.lastToolFailed = failed;
}
export function stuckAge(state, now, durableProgressAt) {
    if (state.open.size > 0)
        return undefined;
    return Math.max(0, now - progressAnchor(state, durableProgressAt) - state.pausedMs);
}
export function progressAnchor(state, durableProgressAt) {
    return Math.max(state.startedAt, state.lastProgressAt ?? 0, durableProgressAt ?? 0);
}
export function decideTiming(timing, progress, now) {
    if (!timing || timing.stopReason)
        return {};
    if (timing.ceilingAt !== undefined && now >= timing.ceilingAt)
        return { stop: "ceiling" };
    const actions = {};
    if (timing.deadlineAt !== undefined && now >= timing.deadlineAt) {
        if (timing.steerRequestedAt === undefined)
            actions.steer = true;
        if (timing.deadlineWakeSentAt === undefined)
            actions.deadlineWake = true;
        const deliveredAt = timing.steerDeliveredAt;
        if (deliveredAt !== undefined) {
            if (now >= deliveredAt + timing.graceMs)
                actions.stop = "deadline";
        }
        else if (timing.steerRequestedAt !== undefined && !(progress && progress.open.size > 0)
            && now >= timing.steerRequestedAt + timing.graceMs) {
            actions.stop = "deadline";
        }
        return actions;
    }
    if (timing.toolWaitMs !== undefined && timing.toolWaitMs > 0 && progress) {
        const alerted = new Set(timing.toolWaitAlerted ?? []);
        const due = [...progress.open.entries()]
            .filter(([id]) => !alerted.has(id))
            .map(([callId, call]) => ({
            callId, startedAt: call.startedAt,
            ageMs: Math.max(0, now - call.startedAt),
            ...(call.name ? { name: call.name } : {}),
            ...(call.command !== undefined ? { command: call.command } : {}),
        }))
            .filter((call) => call.ageMs >= timing.toolWaitMs)
            .sort((a, b) => a.startedAt - b.startedAt || a.callId.localeCompare(b.callId));
        if (due.length > 0)
            actions.toolWaitWakes = due;
    }
    if (timing.stuckMs !== undefined && progress) {
        const age = stuckAge(progress, now, timing.lastProgressAt);
        const anchorAt = progressAnchor(progress, timing.lastProgressAt);
        const alreadyWoken = timing.stuckWakeSentAt !== undefined && (timing.stuckAnchorAt ?? 0) >= anchorAt;
        if (age !== undefined && age >= timing.stuckMs && !alreadyWoken)
            actions.stuckWake = { anchorAt, ageMs: age };
    }
    return actions;
}
function fmtMinutes(ms) {
    const m = ms / MINUTE;
    return Number.isInteger(m) ? `${m}m` : m >= 1 ? `${m.toFixed(1)}m` : `${Math.max(1, Math.round(ms / 1000))}s`;
}
function oneLine(value, max = 160) {
    const compact = value.replace(/\s+/g, " ").trim();
    return compact.length <= max ? compact : `${compact.slice(0, Math.max(0, max - 3))}...`;
}
function lastProgressLine(now, lastProgressAt) {
    return lastProgressAt === undefined
        ? "Last progress: none observed since the run started."
        : `Last progress: ${fmtMinutes(Math.max(0, now - lastProgressAt))} ago.`;
}
function evidenceLine(id, logPath) {
    return `Evidence: subagent_output id=${JSON.stringify(id)}${logPath ? `; log ${logPath}` : ""}.`;
}
export function toolWaitAlertText(facts) {
    const operation = facts.toolName
        ? `${facts.toolName}${facts.command ? `: ${oneLine(facts.command)}` : ""}`
        : "unknown tool";
    return [
        `Subagent ${facts.label} · tool wait`,
        `Tool call ${facts.callId} (${operation}) has been open for ${fmtMinutes(facts.openMs)} (threshold ${fmtMinutes(facts.thresholdMs)}).`,
        `Run ${facts.id}. Current operation: ${operation}. ${lastProgressLine(facts.now, facts.lastProgressAt)}`,
        evidenceLine(facts.id, facts.logPath),
        "The run continues; this alert does not stop, cancel, or restart it.",
    ].join("\n");
}
export function stuckAlertText(facts) {
    return [
        `Subagent ${facts.label} · no progress`,
        `No progress for ${fmtMinutes(facts.ageMs)} (threshold ${fmtMinutes(facts.windowMs)}). Successful tool calls, if any, only repeated earlier calls ` +
            "(same tool, same arguments); time inside running tool calls is not counted.",
        `Run ${facts.id}. Current operation: none (no tool call open). ${lastProgressLine(facts.now, facts.lastProgressAt)}`,
        evidenceLine(facts.id, facts.logPath),
        "The run continues; this alert does not stop, cancel, or restart it.",
    ].join("\n");
}
export function steerText(timing, startedAt) {
    const limit = timing.deadlineAt !== undefined ? fmtMinutes(timing.deadlineAt - startedAt) : "the";
    const grace = timing.graceMs > 0 ? `about ${fmtMinutes(timing.graceMs)}` : "no time";
    return `[harness] You have reached this run's ${limit} soft deadline. Do not start new work. ` +
        `Finish or stop the step you are on, commit or save what is done, and end with a short report: ` +
        `what is complete, what is not, and where the work is (branch, commit, files). ` +
        `You have ${grace} before this run is stopped.`;
}
export function timingReason(meta) {
    const t = meta.timing;
    if (!t)
        return undefined;
    if (t.stopReason)
        return t.stopReason;
    if (t.steerRequestedAt !== undefined)
        return "deadline";
    if (t.stuckWakeSentAt !== undefined && (t.stuckAnchorAt ?? 0) >= (t.lastProgressAt ?? 0))
        return "stuck";
    return undefined;
}
export function describeTiming(meta) {
    const t = meta.timing;
    const reason = timingReason(meta);
    if (!t || !reason)
        return undefined;
    const deadline = t.deadlineAt !== undefined ? fmtMinutes(t.deadlineAt - meta.startedAt) : undefined;
    const ceiling = t.ceilingAt !== undefined ? fmtMinutes(t.ceilingAt - meta.startedAt) : undefined;
    const grace = fmtMinutes(t.graceMs);
    if (reason === "ceiling") {
        return { reason, short: "stopped: ceiling", line: `Timing: stopped: ceiling — the harness stopped this run at its ${ceiling} hard ceiling, without grace.` };
    }
    if (reason === "deadline" && t.stopReason === "deadline") {
        return { reason, short: "stopped: deadline", line: `Timing: stopped: deadline — the run passed its ${deadline} soft deadline, was told to wrap up, and had not finished ${grace} after the message reached it, so the harness stopped it.` };
    }
    if (reason === "deadline") {
        if (meta.status === undefined || meta.status === "running") {
            const pending = t.steerDeliveredAt === undefined ? " once the message reaches it (after its current tool call)" : "";
            return { reason, short: "deadline: wrapping up", line: `Timing: deadline — past its ${deadline} soft deadline; the child was told to wrap up and will be stopped ${grace} later${pending} if it has not finished.` };
        }
        if (meta.status === "completed") {
            return { reason, short: "deadline: finished in grace", line: `Timing: deadline — passed its ${deadline} soft deadline and finished within the ${grace} grace.` };
        }
        return { reason, short: "deadline: passed", line: `Timing: deadline — passed its ${deadline} soft deadline and was told to wrap up; it then ended ${meta.status} before the harness stopped it.` };
    }
    const window = t.stuckMs !== undefined ? fmtMinutes(t.stuckMs) : "?";
    return { reason, short: "stuck", line: `Timing: stuck — no progress (a successful tool call that is not an exact repeat of an earlier one) for ${window} outside running tool calls.` };
}
export function formatTimingLimits(timing, startedAt) {
    const parts = [
        timing.deadlineAt !== undefined ? `soft deadline ${fmtMinutes(timing.deadlineAt - startedAt)} (+${fmtMinutes(timing.graceMs)} grace)` : "no soft deadline",
        timing.ceilingAt !== undefined ? `ceiling ${fmtMinutes(timing.ceilingAt - startedAt)}` : "no ceiling",
        timing.toolWaitMs !== undefined ? `tool wait after ${fmtMinutes(timing.toolWaitMs)}` : "no tool-wait alert",
        timing.stuckMs !== undefined ? `stuck wake after ${fmtMinutes(timing.stuckMs)} without progress` : "no stuck wake",
    ];
    return `Timing: ${parts.join(", ")}.`;
}
