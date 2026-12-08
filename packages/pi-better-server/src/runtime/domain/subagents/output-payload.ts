import { existsSync } from "node:fs";
import { readRetainedResult } from "./retained-result.ts";
import { worktreeDenialText } from "./worktree-feedback.ts";
import { workspaceDelivery } from "./isolated-workspace.ts";
/**
 * Model-facing subagent payloads (#312).
 *
 * One assembler path for list / output / result / raw evidence. Budgets,
 * cursors, and envelopes come from shared log-utils; incident rendering and
 * paging come from shared failure-observations; lifecycle stays with its owner
 * (ADR 0006). Ordinary tool-name sequences and usage/cost boilerplate are
 * omitted. Every cursor is bound to the selected session scope.
 */

import { assignmentFor, assignmentDiagnostic } from "./assignment-projection.mjs";
import { statSync } from "node:fs";
import {
    assemblePriorityEnvelope,
    budgetFor,
    cursorKind,
    formatUnchangedEvidence,
    inspectStatusRevision,
    lifecycleContentRevision,
    OUTPUT_PAGE_DEFAULTS,
    pageRetainedFile,
    pageRows,
    pageVerbatimText,
    readOutputInclude,
    revisionOf,
    sessionScopeKey,
    type EnvelopeFailure,
    type EvidenceGap,
    type VerbatimPage,
} from "./shared-log-utils.ts";
import { collectRunFailures, failurePath } from "./failures.ts";
import {
    formatLifecycleDiagnostics,
    formatLostResult,
    formatOrphanedResult,
    resolveLifecycle,
    type LifecycleValidation,
} from "./lifecycle.ts";
import { parseRun, parseRunForLifecycle, type ParsedRun } from "./parse.ts";
import {
    ABANDONED_LAUNCH_GRACE_MS,
    belongsToOrigin,
    effectiveStatus,
    inspectRunMeta, runDir,
    evidenceLogPath,
    originOf,
    type RunCallbackOrigin,
    type RunMeta,
} from "./registry.ts";
import {
    actionableFailures,
    failureJournalFingerprint,
    fileChangeIdentity,
    failureRevision,
    formatIncidentSummary,
    formatTerminalIncidentSummary,
    incidentCursorScope,
    incidentPageHeading,
    incidentResource as sharedIncidentResource,
    incidentVerbatimPage,
    isIncidentCursor,
    requiresAction,
    scopedFailures,
    type FailureState,
    type IncidentScope,
} from "./shared-failure-observations.ts";
import { fmtElapsed, fmtSpend } from "./widget.ts";

/**
 * Normalized request. Tool handlers resolve the public parameter names
 * (canonical `max_bytes` / `lines`, deprecated `maxBytes` / `tail_lines`)
 * with log-utils `readOutputControls` before building one of these.
 */
export interface PayloadRequest {
    cursor?: string;
    maxBytes?: unknown;
    mode?: unknown;
    all?: unknown;
    lines?: unknown;
    limit?: unknown;
    /** Explicit opt-in facts: `cost` (token/cost spend) and/or `tools` (tool-call count). */
    include?: unknown;
    /**
     * `true` lists failure history: unclassified, expected, and closed incidents as well as
     * those that need action, as an incident page. Default output lists only what needs action.
     */
    history?: unknown;
    /**
     * Raw mode only: start from the newest retained byte and page toward the
     * oldest one (#618). Without it, raw pages start at byte 0.
     */
    tail?: unknown;
}

export type LoadedRun =
    | { kind: "ok"; meta: RunMeta; retained?: true }
    | { kind: "missing" }
    | { kind: "unreadable"; detail: string };

export type SubagentListQuery = { cwd?: string; statuses?: string[]; limit: number; cursor?: string };

export type SubagentToolSession = {
    observeAssignment?: (id: string) => Promise<{ assignment: ReturnType<typeof assignmentFor> | undefined; snapshot: unknown }>;
    observeList?: (scope: SubagentListQuery) => Promise<any>;
    inspectOutcome?: (meta: RunMeta, params: Record<string, unknown>, ctx?: unknown) => unknown;
    /** Current session origin; `ctx` is the tool call's host context when available. */
    getActiveOrigin?: (ctx?: unknown) => RunCallbackOrigin | undefined;
};

/** Bytes of a continuation answer page left for the incident count line. */
const CONTINUATION_FAILURE_BYTES = 320;

function positiveInt(value: unknown): number | undefined {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return Math.max(1, Math.floor(n));
}

function isAll(value: unknown): boolean {
    return value === true || String(value ?? "").trim().toLowerCase() === "true";
}

/**
 * Distinguish a missing run from unreadable, corrupt, or absent metadata
 * beside retained run evidence (AC5). Only a run with neither metadata nor a
 * run directory is missing.
 */
export function loadRunRecord(id: string): LoadedRun {
    const live = inspectRunMeta(id);
    if (live.kind === "unreadable" || (live.kind === "ok" && existsSync(runDir(id)))) return live;
    const retained = readRetainedResult(id);
    return retained ? { kind: "ok", meta: retained, retained: true } : live;
}

export function isRawMode(mode: unknown): boolean {
    return String(mode ?? "").trim().toLowerCase() === "raw";
}

export function listScopeKey(
    all: boolean,
    origin: RunCallbackOrigin | undefined,
    parentPid: number,
    sessionAvailable = true,
): string {
    // Shared with background tasks (log-utils): an origin exists only when the
    // session is available, so the shared precedence yields the same keys.
    return sessionScopeKey({ all, unavailable: !sessionAvailable && !origin, origin, fallback: `parent:${parentPid}` });
}

export function resolveActiveOrigin(session: SubagentToolSession | undefined): {
    origin?: RunCallbackOrigin;
    wired: boolean;
    available: boolean;
} {
    const wired = typeof session?.getActiveOrigin === "function";
    if (!wired) return { wired: false, available: false };
    const origin = session.getActiveOrigin?.();
    if (!origin) return { wired: true, available: false };
    return { origin, wired: true, available: true };
}

/** Scope key for a tool call, shared by list and direct reads. */
export function requestScopeKey(request: { all?: unknown }, session: SubagentToolSession | undefined, parentPid = process.pid): string {
    const resolved = resolveActiveOrigin(session);
    return listScopeKey(isAll(request.all), resolved.origin, parentPid, !(resolved.wired && !resolved.available));
}

/**
 * Current-session list scope. When session identity is wired but unavailable,
 * no run's ownership can be verified, so none is in the default scope.
 */
export function runInListScope(
    meta: RunMeta,
    options: { all?: boolean },
    origin: RunCallbackOrigin | undefined,
    parentPid: number,
    sessionAvailable = true,
): boolean {
    if (options.all) return true;
    if (origin) return ownership(meta, origin, parentPid) === "own";
    if (!sessionAvailable) return false;
    return meta.spawnPid === parentPid;
}

/**
 * Current-session ownership. Without a current session id, ownership is only
 * verified for a run this process launched with the same sessionless origin;
 * a legacy run with no recorded origin is never assumed to be ours.
 */
export function ownership(meta: RunMeta, origin: RunCallbackOrigin, parentPid = process.pid): "own" | "foreign" | "unavailable" {
    const recorded = meta.callbackOrigin;
    if (!origin.sessionId) {
        if (!recorded) return "unavailable";
        if (recorded.cwd === origin.cwd && !recorded.sessionId && meta.spawnPid === parentPid) return "own";
        return recorded.sessionId ? "foreign" : "unavailable";
    }
    if (belongsToOrigin(meta, origin)) return "own";
    return recorded ? "foreign" : "unavailable";
}

/** Lifecycle metadata and log identity. A metadata-only transition is a change. */
function contentRevisionFor(id: string, meta: RunMeta): string {
    return lifecycleContentRevision([
        assignmentFor(meta, effectiveStatus(meta)).revision,
        meta.status,
        String(effectiveStatus(meta)),
        meta.exitCode ?? null,
        meta.endedAt ?? null,
        meta.lifecycleClassification ?? null,
        meta.failureReason ?? null,
    ], evidenceLogPath(id));
}

function assignmentLabel(meta: RunMeta): string {
    const a = assignmentFor(meta, effectiveStatus(meta));
    return a.state;
}

function projectionDiagnostic(meta: RunMeta): string {
    const assignment = assignmentFor(meta, effectiveStatus(meta));
    return meta.operations || meta.park || assignment.state !== effectiveStatus(meta)
        ? assignmentDiagnostic(assignment) : "";
}

function elapsedFor(meta: RunMeta, now = Date.now()): string {
    return fmtElapsed((meta.endedAt ?? now) - meta.startedAt);
}

function joinSections(parts: Array<string | undefined>): string | undefined {
    const text = parts.filter((part): part is string => Boolean(part && part.length > 0)).join("\n");
    return text.length > 0 ? text : undefined;
}

function resultIdentity(id: string, status: string, exitCode: string, elapsed: string, classification: string): string {
    return `[${id} · ${status} · exit ${exitCode} · ${elapsed} · lifecycle ${classification}]`;
}

function outputIdentity(id: string, status: string, elapsed: string): string {
    return `[${id} · ${status} · ${elapsed}]`;
}

function logGaps(id: string): EvidenceGap[] {
    try {
        statSync(evidenceLogPath(id));
        return [];
    } catch (error) {
        return [{ kind: "read", detail: error instanceof Error ? error.message : String(error) }];
    }
}

function parserDiagnostics(run: ParsedRun): string | undefined {
    if (!run.diagnostics.length) return undefined;
    return `[parser: ${run.diagnostics.join("; ")}]`;
}

function retrievalHint(id: string): string {
    return `Retrieve retained evidence with subagent_output id="${id}" mode="raw" (16 KiB default, up to 64 KiB, caller cursor; tail:true starts at the newest bytes).`;
}

function bestParsed(run: ParsedRun): string {
    return run.finalText || run.lastActivity || "";
}

function isRoutineComplete(lifecycle: LifecycleValidation): boolean {
    return lifecycle.classification === "complete" && !lifecycle.incomplete;
}

function streamEvidence(run: ParsedRun): string {
    const parts = [
        !run.sawEnd ? "no agent_end or agent_settled event" : "terminal event observed",
        run.unmatchedToolCalls.length
            ? `unmatched tools: ${run.unmatchedToolCalls.map((call) => call.id ? `${call.toolName} (${call.id})` : call.toolName).join(", ")}`
            : "no unmatched tools",
    ];
    return `Stream evidence: ${parts.join("; ")}.`;
}

/** Per-call context: one failure-state read, scope-bound resources. */
interface CallContext {
    id: string;
    meta: RunMeta;
    request: PayloadRequest;
    scopeKey: string;
    state: FailureState;
    statusResource: string;
    statusCursor: string;
    /** Terminal runs present lifecycle-independent facts; running runs show prioritized rows (#315). */
    terminal: boolean;
}

function callContext(id: string, meta: RunMeta, request: PayloadRequest, scopeKey: string, surface: string, terminal: boolean): CallContext {
    const state = collectRunFailures(id, meta.cwd, terminal);
    const statusResource = `${surface}:${scopeKey}:${id}`;
    const statusCursor = inspectStatusRevision({
        resource: statusResource,
        contentRevision: contentRevisionFor(id, meta),
        failureRevision: failureRevision(state),
    }).nextCursor;
    return { id, meta, request, scopeKey, state, statusResource, statusCursor, terminal };
}

function incidentResource(ctx: CallContext): string {
    return sharedIncidentResource(ctx.scopeKey, ctx.id);
}

/**
 * Shared failure section: whole rows when they fit, otherwise exact counts plus a resuming cursor.
 * Terminal runs list only actionable/incomplete rows and count unclassified history (#315).
 */
function failureSection(ctx: CallContext, cap?: number, detail: "compact" | "full" = "compact"): EnvelopeFailure | undefined {
    const summarize = ctx.terminal ? formatTerminalIncidentSummary : formatIncidentSummary;
    if (!summarize(ctx.state, { maxBytes: Number.MAX_SAFE_INTEGER }).text) return undefined;
    return (budget) => summarize(ctx.state, {
        maxBytes: cap === undefined ? budget : Math.min(budget, cap),
        resource: incidentResource(ctx),
        retrieval: `pass as cursor to subagent_result/subagent_output id="${ctx.id}"`,
        detail,
    }).text || undefined;
}

/** An explicit history request: `history: true`. */
function wantsHistory(request: PayloadRequest): boolean {
    return isAll(request.history);
}

/** An incident page is served for an incident cursor or an explicit history request. */
function wantsIncidentPage(request: PayloadRequest): boolean {
    return isIncidentCursor(request.cursor) || wantsHistory(request);
}

function envelopeText(input: {
    maxBytes: number;
    identity?: string;
    failure?: EnvelopeFailure;
    decision?: string;
    diagnostics?: string;
    progress?: string;
    gaps?: EvidenceGap[];
    verbatim?: (remaining: number) => VerbatimPage;
    verbatimReserve?: number;
    statusCursor?: string;
}): string {
    return assemblePriorityEnvelope({
        maxBytes: input.maxBytes,
        sections: {
            identity: input.identity,
            failure: input.failure,
            decision: input.decision,
            diagnostics: input.diagnostics,
            progress: input.progress,
        },
        gaps: input.gaps,
        verbatim: input.verbatim,
        verbatimReserve: input.verbatimReserve,
        statusCursor: input.statusCursor,
    }).text;
}

function assembleIncidentPage(ctx: CallContext, identity: string): string {
    const cursor = isIncidentCursor(ctx.request.cursor) ? ctx.request.cursor : undefined;
    const scope: IncidentScope = wantsHistory(ctx.request) ? "all" : incidentCursorScope(cursor) ?? "actionable";
    return envelopeText({
        maxBytes: budgetFor("answer", ctx.request.maxBytes),
        identity: `${identity} ${incidentPageHeading(scopedFailures(ctx.state, scope).length, scope)}`,
        verbatim: (budget) => incidentVerbatimPage(ctx.state, { cursor, scope, maxBytes: budget, resource: incidentResource(ctx) }),
        statusCursor: ctx.statusCursor,
    });
}

/** Caller-owned status cursor: unchanged → a small no-change response. */
function maybeUnchanged(ctx: CallContext, identity: string): string | undefined {
    const cursor = ctx.request.cursor;
    if (!cursor || cursorKind(cursor) !== "s") return undefined;
    const inspected = inspectStatusRevision({
        cursor,
        resource: ctx.statusResource,
        contentRevision: contentRevisionFor(ctx.id, ctx.meta),
        failureRevision: failureRevision(ctx.state),
    });
    if (inspected.change !== "none") return undefined;
    const active = actionableFailures(ctx.state).length;
    return envelopeText({
        maxBytes: budgetFor("status", ctx.request.maxBytes),
        identity: `${identity} · unchanged`,
        failure: active ? `${active} active failure observation(s), unchanged.` : undefined,
        decision: formatUnchangedEvidence(cursor),
        statusCursor: inspected.nextCursor,
    });
}

/** Status-change facts for a status cursor that did not match. */
function changeDiagnostics(ctx: CallContext): string | undefined {
    const cursor = ctx.request.cursor;
    if (!cursor || cursorKind(cursor) !== "s") return undefined;
    const inspected = inspectStatusRevision({
        cursor,
        resource: ctx.statusResource,
        contentRevision: contentRevisionFor(ctx.id, ctx.meta),
        failureRevision: failureRevision(ctx.state),
    });
    if (inspected.change === "failure") return "change=failure";
    if (inspected.change === "reset") return "reset=stale-cursor (status cursor from another run, surface, or scope)";
    return "change=content";
}

/** Page cursor for answer/raw pagers; status cursors start a fresh page. */
function pageCursorFor(cursor: string | undefined): string | undefined {
    if (!cursor) return undefined;
    return cursorKind(cursor) === "s" ? undefined : cursor;
}

function isContinuationPage(cursor: string | undefined): boolean {
    return cursorKind(cursor) === "t";
}

/** An explicit end-anchored raw read: `tail: true`. */
function wantsTail(request: PayloadRequest): boolean {
    return isAll(request.tail);
}

function rawPage(ctx: CallContext, cursor: string | undefined, remaining: number): VerbatimPage {
    const page = pageRetainedFile(evidenceLogPath(ctx.id), {
        cursor,
        maxBytes: remaining,
        resource: `raw:${ctx.scopeKey}:${ctx.id}`,
        ...(wantsTail(ctx.request) ? { direction: "backward" as const } : {}),
    });
    // A forward raw page points at the end-anchored read: a multi-MB retained
    // log must not cost one round-trip per page to reach its newest bytes (#618).
    if (page.direction === "backward" || !page.hasMore) return page;
    return { ...page, via: "tail:true reads the newest bytes first" };
}

function answerPage(ctx: CallContext, text: string, cursor: string | undefined, remaining: number, maxLines?: number): VerbatimPage {
    return pageVerbatimText(text, {
        cursor,
        maxBytes: remaining,
        maxLines,
        resource: `answer:${ctx.scopeKey}:${ctx.id}`,
    });
}

/** Answer pages keep half the budget on first pages and nearly all on continuations. */
function answerReserve(maxBytes: number, cursor: string | undefined): number {
    return isContinuationPage(cursor) ? maxBytes - CONTINUATION_FAILURE_BYTES : Math.floor(maxBytes / 2);
}

function outputLineCap(request: PayloadRequest): number {
    return positiveInt(request.lines) ?? OUTPUT_PAGE_DEFAULTS.logLines;
}

/** Answer-page line cap for subagent_result: only an explicit `lines` request caps it. */
function answerLineCap(request: PayloadRequest): number | undefined {
    return positiveInt(request.lines);
}

/**
 * Explicit opt-in facts (#321). Ordinary payloads omit spend and tool
 * activity; `include: ["cost"]` adds one spend line and `include: ["tools"]`
 * one tool-call count line (with the distinct tool names), both computed from
 * the same parse as the rest of the payload.
 */
function optInFacts(run: ParsedRun, request: PayloadRequest): string | undefined {
    const { include, unknown } = readOutputInclude(request.include);
    const lines: string[] = [];
    if (include.has("cost")) {
        const spend = fmtSpend(run.usage);
        lines.push(`spend: ${spend || "none recorded"}`);
    }
    if (include.has("tools")) {
        const calls = run.toolCallCount ?? run.toolCalls.length;
        const distinct = [...new Set(run.toolCalls)];
        lines.push(`tools: ${calls} call${calls === 1 ? "" : "s"}${distinct.length ? ` · distinct: ${distinct.join(", ")}` : ""}`);
    }
    if (unknown.length) lines.push(`include: ignored unknown value(s) ${unknown.join(", ")}; supported: cost, tools`);
    return lines.length ? lines.join("\n") : undefined;
}

export function assembleUnreadableMetadata(id: string, detail: string, request: PayloadRequest = {}): string {
    return envelopeText({
        maxBytes: budgetFor("status", request.maxBytes),
        identity: `[${id} · metadata unreadable]`,
        diagnostics: joinSections([
            "Run metadata is missing, unreadable, or corrupt. This is not proof the run is absent or healthy.",
            `detail=${detail.replace(/[\r\n\x00-\x1f\x7f]/g, " ")}`,
            `Retained log bytes may still be read with subagent_output id="${id}" mode="raw" all:true once ownership is confirmed.`,
        ]),
        gaps: [{ kind: "read", detail }],
    });
}

export function assembleOwnershipGap(
    id: string,
    kind: "foreign" | "unavailable",
    request: PayloadRequest = {},
): string {
    const identity = kind === "foreign"
        ? `[${id} · foreign session]`
        : `[${id} · ownership unavailable]`;
    const decision = kind === "foreign"
        ? "This run belongs to another session. Pass all:true to read it. Evidence is not included."
        : "Current session identity could not be read, so this run's ownership cannot be verified. This is not proof the run is absent, and evidence is not included. Pass all:true if you intend a cross-session read.";
    return envelopeText({
        maxBytes: budgetFor("status", request.maxBytes),
        identity,
        decision,
        gaps: [{ kind: "read", detail: kind === "foreign" ? "foreign-session" : "ownership-unavailable" }],
    });
}

export function resolveRunAccess(
    id: string,
    request: PayloadRequest,
    session: SubagentToolSession | undefined,
): LoadedRun | { kind: "denied"; payload: string } {
    const loaded = loadRunRecord(id);
    if (loaded.kind === "missing") return loaded;
    if (loaded.kind === "unreadable") return loaded;
    if (isAll(request.all)) return loaded;
    const resolved = resolveActiveOrigin(session);
    // Unwired factories (no session provider) exist only for unit tests that
    // build a tool without the extension. index.ts always passes a provider,
    // so registered tools never take this branch; see the
    // "registered tools fail closed" test in subagent_output_budget.test.mjs.
    if (!resolved.wired) return loaded;
    if (!resolved.available || !resolved.origin) {
        return { kind: "denied", payload: assembleOwnershipGap(id, "unavailable", request) };
    }
    const owner = ownership(loaded.meta, resolved.origin);
    if (owner !== "own") {
        return { kind: "denied", payload: assembleOwnershipGap(id, owner, request) };
    }
    return loaded;
}

function defaultScope(): string {
    return listScopeKey(false, undefined, process.pid);
}

export function assembleRunningResult(
    id: string,
    meta: RunMeta,
    request: PayloadRequest = {},
    scopeKey = defaultScope(),
    timingLine?: string,
): string {
    timingLine = [timingLine, projectionDiagnostic(meta)].filter(Boolean).join("\n");
    const st = String(effectiveStatus(meta));
    const terminal = st !== "running" && st !== "orphaned";
    const ctx = callContext(id, meta, request, scopeKey, "subagent_result", terminal);
    const identity = `[${id} · ${assignmentLabel(meta)} · ${elapsedFor(meta)}]`;
    if (wantsIncidentPage(request)) return assembleIncidentPage(ctx, identity);
    const unchanged = maybeUnchanged(ctx, identity);
    if (unchanged) return unchanged;
    return envelopeText({
        maxBytes: budgetFor("answer", request.maxBytes),
        identity,
        failure: failureSection(ctx),
        decision: `Run ${id} is still running — no result yet. You'll be notified when it finishes; don't poll.`,
        diagnostics: (() => {
            const run = parseRun(id);
            return joinSections([changeDiagnostics(ctx), optInFacts(run, request), timingLine || undefined, parserDiagnostics(run)]);
        })(),
        gaps: logGaps(id),
        statusCursor: ctx.statusCursor,
    });
}

function assembleRaw(
    id: string,
    meta: RunMeta,
    status: string,
    request: PayloadRequest,
    surface: "output" | "result",
    scopeKey: string,
): string {
    const terminal = status !== "running" && status !== "orphaned";
    const ctx = callContext(id, meta, request, scopeKey, surface === "result" ? "subagent_result" : "subagent_output", terminal);
    const identity = outputIdentity(id, assignmentLabel(meta), elapsedFor(meta));
    const unchanged = maybeUnchanged(ctx, identity);
    if (unchanged) return unchanged;
    const run = parseRun(id);
    const maxBytes = budgetFor("rawPage", request.maxBytes);
    const continuing = cursorKind(request.cursor) === "f";
    return envelopeText({
        maxBytes,
        identity: `${identity} raw retained log${wantsTail(request) ? " · newest first" : ""}`,
        // Raw evidence keeps whole excerpts and evidence paths.
        failure: failureSection(ctx, continuing ? CONTINUATION_FAILURE_BYTES : 1024, "full"),
        diagnostics: joinSections([projectionDiagnostic(meta), changeDiagnostics(ctx), optInFacts(run, request), parserDiagnostics(run)]),
        gaps: logGaps(id),
        verbatim: (remaining) => rawPage(ctx, pageCursorFor(request.cursor), remaining),
        verbatimReserve: Math.floor(maxBytes / 2),
        statusCursor: ctx.statusCursor,
    });
}

export function assembleSubagentOutput(
    id: string,
    meta: RunMeta,
    request: PayloadRequest = {},
    healthLine = "",
    scopeKey = defaultScope(),
): string {
    healthLine = [healthLine, projectionDiagnostic(meta)].filter(Boolean).join("\n");
    const st = String(effectiveStatus(meta));
    if (isRawMode(request.mode) || cursorKind(request.cursor) === "f") return assembleRaw(id, meta, st, request, "output", scopeKey);
    const terminal = st !== "running" && st !== "orphaned";
    const ctx = callContext(id, meta, request, scopeKey, "subagent_output", terminal);
    const identity = outputIdentity(id, assignmentLabel(meta), elapsedFor(meta));
    if (wantsIncidentPage(request)) return assembleIncidentPage(ctx, identity);
    const unchanged = maybeUnchanged(ctx, identity);
    if (unchanged) return unchanged;
    const pageCursor = pageCursorFor(request.cursor);
    const run = parseRun(id);
    const parsed = bestParsed(run);
    const gaps = logGaps(id);
    const emptyLog = gaps.length === 0 && !parsed && !run.diagnostics.length;
    const decision = gaps.length
        ? "Child log is missing or unreadable; this is not an empty healthy result."
        : undefined;
    const diagnostics = joinSections([
        changeDiagnostics(ctx),
        optInFacts(run, request),
        healthLine || undefined,
        parserDiagnostics(run),
        emptyLog && !decision ? "(no output yet)" : undefined,
        !parsed && !emptyLog && gaps.length === 0 ? "(no parsed output yet)" : undefined,
        gaps.length || run.diagnostics.some((line) => /unreadable|truncated/i.test(line))
            ? retrievalHint(id)
            : undefined,
    ]);
    const maxBytes = budgetFor("log", request.maxBytes);
    const maxLines = outputLineCap(request);
    return envelopeText({
        maxBytes,
        identity,
        failure: failureSection(ctx, isContinuationPage(pageCursor) ? CONTINUATION_FAILURE_BYTES : undefined),
        decision,
        diagnostics,
        gaps,
        verbatim: parsed
            ? (remaining) => answerPage(ctx, parsed, pageCursor, remaining, maxLines)
            : gaps.length === 0
                ? (remaining) => rawPage(ctx, pageCursor, remaining)
                : undefined,
        verbatimReserve: answerReserve(maxBytes, pageCursor),
        statusCursor: ctx.statusCursor,
    });
}

export function assembleOrphanedResult(
    id: string,
    meta: RunMeta,
    healthLine: string,
    request: PayloadRequest = {},
    scopeKey = defaultScope(),
): string {
    healthLine = [healthLine, projectionDiagnostic(meta)].filter(Boolean).join("\n");
    if (isRawMode(request.mode) || cursorKind(request.cursor) === "f") return assembleRaw(id, meta, "orphaned", request, "result", scopeKey);
    const ctx = callContext(id, meta, request, scopeKey, "subagent_result", false);
    const identity = `[${id} · ${assignmentLabel(meta)} · ${elapsedFor(meta)}]`;
    if (wantsIncidentPage(request)) return assembleIncidentPage(ctx, identity);
    const unchanged = maybeUnchanged(ctx, identity);
    if (unchanged) return unchanged;
    const pageCursor = pageCursorFor(request.cursor);
    const run = parseRun(id);
    const gaps = logGaps(id);
    const parsed = bestParsed(run);
    const maxBytes = budgetFor("answer", request.maxBytes);
    return envelopeText({
        maxBytes,
        identity,
        failure: failureSection(ctx, isContinuationPage(pageCursor) ? CONTINUATION_FAILURE_BYTES : undefined),
        decision: "Run is orphaned — non-final. Supervision was lost; related processes may still be alive. There is no final result yet.",
        diagnostics: joinSections([
            changeDiagnostics(ctx),
            optInFacts(run, request),
            healthLine || undefined,
            parserDiagnostics(run),
            gaps.length ? "Child log is missing or unreadable; this is not an empty healthy result." : undefined,
            formatOrphanedResult(run, "").split("\n").slice(0, 2).join("\n"),
            "--- best-current parsed output ---",
            retrievalHint(id),
        ]),
        gaps,
        verbatim: parsed
            ? (remaining) => answerPage(ctx, parsed, pageCursor, remaining, answerLineCap(request))
            : gaps.length === 0
                ? (remaining) => rawPage(ctx, pageCursor, remaining)
                : undefined,
        verbatimReserve: answerReserve(maxBytes, pageCursor),
        statusCursor: ctx.statusCursor,
    });
}

export function assembleSubagentResult(
    id: string,
    meta: RunMeta,
    request: PayloadRequest = {},
    healthLine = "",
    scopeKey = defaultScope(),
    observed?: { hasFinalAnswer?: boolean },
): string {
    healthLine = [healthLine, projectionDiagnostic(meta)].filter(Boolean).join("\n");
    const st = effectiveStatus(meta);
    if (isRawMode(request.mode) || cursorKind(request.cursor) === "f") return assembleRaw(id, meta, String(st), request, "result", scopeKey);
    const ctx = callContext(id, meta, request, scopeKey, "subagent_result", true);
    const exit = meta.exitCode === undefined ? "?" : String(meta.exitCode);
    const run = parseRunForLifecycle(id);
    const stop = meta.timing?.stopReason;
    const delivery = meta.recipe?.workspace ? workspaceDelivery(meta.recipe.workspace, meta.cwd, Boolean(meta.sandbox), id) : undefined;
    const partial = stop ? `Partial result · stopped: ${stop}. Unfinished checks remain unverified.${run.unmatchedToolCalls.length ? "\nOpen at stop: " + run.unmatchedToolCalls.map(call => call.toolName).join(", ") : ""}${delivery ? "" : "\nWorkspace: " + meta.cwd}` : undefined;
    const denial = meta.sandbox && meta.recipe?.workspace?.mode === "worktree" && run.deniedWorktreeGitOperation
        ? worktreeDenialText(run.deniedWorktreeGitOperation, meta.cwd) : undefined;
    const scratch = meta.taskScratch ? "Task scratch: " + meta.taskScratch : undefined;
    healthLine = joinSections([partial, delivery, denial, scratch, healthLine]) ?? "";
    const lifecycle = resolveLifecycle(meta, run);
    const identity = resultIdentity(id, assignmentLabel(meta), exit, elapsedFor(meta), lifecycle.classification);
    if (wantsIncidentPage(request)) return assembleIncidentPage(ctx, identity);
    const unchanged = maybeUnchanged(ctx, identity);
    if (unchanged) return unchanged;
    const pageCursor = pageCursorFor(request.cursor);
    const gaps = logGaps(id);
    const maxBytes = budgetFor("answer", request.maxBytes);
    const failure = failureSection(ctx, isContinuationPage(pageCursor) ? CONTINUATION_FAILURE_BYTES : undefined);
    const reserve = answerReserve(maxBytes, pageCursor);

    if (lifecycle.incomplete) {
        const parsed = bestParsed(run);
        return envelopeText({
            maxBytes,
            identity,
            failure,
            decision: "Run ended unexpectedly before producing a coherent final result.",
            diagnostics: joinSections([
                changeDiagnostics(ctx),
                optInFacts(run, request),
                healthLine || undefined,
                formatLifecycleDiagnostics(lifecycle),
                streamEvidence(run),
                parserDiagnostics(run),
                gaps.length ? "Child log is missing or unreadable; this is not an empty healthy result." : undefined,
                "--- best available parsed output ---",
                retrievalHint(id),
            ]),
            gaps,
            verbatim: parsed ? (remaining) => answerPage(ctx, parsed, pageCursor, remaining, answerLineCap(request)) : undefined,
            verbatimReserve: reserve,
            statusCursor: ctx.statusCursor,
        });
    }

    if (st === "lost" || lifecycle.classification === "lost") {
        const parsed = bestParsed(run);
        return envelopeText({
            maxBytes,
            identity,
            failure,
            decision: "Run is lost: no related process remains and no coherent terminal completion was observed. This is a terminal unknown outcome, not a normal failure.",
            diagnostics: joinSections([
                changeDiagnostics(ctx),
                optInFacts(run, request),
                healthLine || undefined,
                formatLifecycleDiagnostics(lifecycle),
                parserDiagnostics(run),
                formatLostResult(run, "").split("\n").slice(0, 2).join("\n"),
                "--- best-available parsed output ---",
                retrievalHint(id),
            ]),
            gaps,
            verbatim: parsed
                ? (remaining) => answerPage(ctx, parsed, pageCursor, remaining, answerLineCap(request))
                : gaps.length === 0
                    ? (remaining) => rawPage(ctx, pageCursor, remaining)
                    : undefined,
            verbatimReserve: reserve,
            statusCursor: ctx.statusCursor,
        });
    }

    const exceptional = isRoutineComplete(lifecycle) ? undefined : formatLifecycleDiagnostics(lifecycle);
    const answer = run.finalText || "";
    if (observed) observed.hasFinalAnswer = Boolean(answer.trim());
    const fallback = !answer
        ? (run.lastActivity
            ? `(no final answer parsed; latest activity)\n${run.lastActivity}`
            : undefined)
        : undefined;
    return envelopeText({
        maxBytes,
        identity,
        failure,
        diagnostics: joinSections([
            changeDiagnostics(ctx),
            optInFacts(run, request),
            healthLine || undefined,
            exceptional,
            parserDiagnostics(run),
            !answer && gaps.length ? "Child log is missing or unreadable; this is not an empty healthy result." : undefined,
            !answer ? retrievalHint(id) : undefined,
        ]),
        gaps,
        verbatim: (remaining) => answerPage(ctx, answer || fallback || "(no final answer parsed)", pageCursor, remaining, answerLineCap(request)),
        verbatimReserve: reserve,
        statusCursor: ctx.statusCursor,
    });
}

// ---- list ----------------------------------------------------------------

export interface SubagentListItem {
    meta: RunMeta;
    status: string;
}

export interface ListIncidentCount { count: number; actionRequired: number; revision: string }

/**
 * Per-run incident counts for list rows, cached by a fingerprint of everything
 * they derive from: the child log's identity (a scan source), the failure
 * journal's fingerprint (appends, truncation, deletion, pending in-process
 * records), and the terminal flag. A list call recomputes only runs whose log
 * or journal changed, so an idle registry is not rescanned on every call.
 */
const listIncidentCache = new Map<string, { key: string; value: ListIncidentCount }>();
const LIST_INCIDENT_CACHE_MAX = 4096;
let listIncidentComputations = 0;

function listIncidentKey(id: string, terminal: boolean): string {
    return JSON.stringify([terminal, fileChangeIdentity(evidenceLogPath(id)), failureJournalFingerprint(failurePath(id))]);
}

export function listIncidentCount(id: string, cwd: string, terminal: boolean): ListIncidentCount {
    const cacheId = `${id}\0${cwd}`;
    const before = listIncidentKey(id, terminal);
    const hit = listIncidentCache.get(cacheId);
    if (hit && hit.key === before) return hit.value;
    const state = collectRunFailures(id, cwd, terminal);
    listIncidentComputations += 1;
    // List rows count what needs action; unclassified and expected failures are history.
    const active = actionableFailures(state);
    const value = { count: active.length, actionRequired: active.filter(requiresAction).length, revision: failureRevision(state) };
    // Cache only a stable read: when the scan (or a concurrent writer) changed
    // the log or journal meanwhile, the next call recomputes and caches then.
    listIncidentCache.delete(cacheId);
    if (listIncidentKey(id, terminal) !== before) return value;
    listIncidentCache.set(cacheId, { key: before, value });
    while (listIncidentCache.size > LIST_INCIDENT_CACHE_MAX) listIncidentCache.delete(listIncidentCache.keys().next().value!);
    return value;
}

/** Test seam: how many list incident counts were computed rather than served from cache. */
export function listIncidentComputationCount(): number {
    return listIncidentComputations;
}

/** Drop cached list incident counts (all, or one run). */
export function resetListIncidentCache(id?: string): void {
    if (id === undefined) listIncidentCache.clear();
    else for (const key of [...listIncidentCache.keys()]) if (key.startsWith(`${id}\0`)) listIncidentCache.delete(key);
}

export function formatIncidentLabel(count: number, actionRequired = 0): string {
    if (count <= 0) return "";
    return `${count} incident${count === 1 ? "" : "s"}${actionRequired ? ` · ${actionRequired} action required` : ""}`;
}

export function listIncidentLabel(id: string, cwd: string, terminal: boolean): string {
    const { count, actionRequired } = listIncidentCount(id, cwd, terminal);
    return formatIncidentLabel(count, actionRequired);
}

/**
 * Status revisions for a list: every row's lifecycle facts (content) and
 * every row's full failure signature (failure-only changes).
 */
export function listRevisions(
    items: Array<{ id: string; status: string; meta?: RunMeta }>,
    failureSignatures: string[],
    assignmentOf = (meta: RunMeta) => assignmentFor(meta, effectiveStatus(meta)),
): { contentRevision: string; failureRevision: string } {
    return {
        contentRevision: revisionOf(items.map((item) => [
            item.id,
            item.status,
            item.meta ? assignmentOf(item.meta).revision : null,
            item.meta?.status ?? null,
            item.meta?.exitCode ?? null,
            item.meta?.endedAt ?? null,
        ])),
        failureRevision: revisionOf(items.map((item, index) => [item.id, failureSignatures[index] ?? ""])),
    };
}

export function assembleSubagentListPayload(input: {
    warnings: string[];
    items: SubagentListItem[];
    render: (item: SubagentListItem) => string;
    limit: number;
    cursor?: string;
    maxBytes?: unknown;
    contentRevision: string;
    failureRevision: string;
    scopeKey: string;
    statusesKey?: string;
    sessionWarning?: string;
    unreadable?: Array<{ id: string; detail: string }>;
    /**
     * Launch attempts that never produced a supervised run (no metadata, no
     * log). They are not run evidence, so they are reported separately from
     * `unreadable` and never counted as runs (#623).
     */
    abandonedLaunches?: string[];
    indexError?: string;
    incidentRuns?: number;
}): string {
    const maxBytes = budgetFor("list", input.maxBytes);
    const resource = `subagent_list:${input.scopeKey}:${input.statusesKey ?? ""}`;
    const statusCursorInput = cursorKind(input.cursor) === "s" ? input.cursor : undefined;
    const status = inspectStatusRevision({
        cursor: statusCursorInput,
        resource,
        contentRevision: input.contentRevision,
        failureRevision: input.failureRevision,
    });
    const matching = input.items.length;
    const scopeLabel = input.scopeKey === "all" ? "all" : input.scopeKey;
    if (statusCursorInput && status.change === "none") {
        return envelopeText({
            maxBytes,
            identity: `subagent_list · ${matching} matching · scope ${scopeLabel} · unchanged`,
            decision: formatUnchangedEvidence(statusCursorInput),
            statusCursor: status.nextCursor,
        });
    }
    const unreadable = input.unreadable ?? [];
    const abandonedLaunches = input.abandonedLaunches ?? [];
    const abandonedGrace = describeAbandonedLaunchGrace();
    const pageCursor = input.cursor && !statusCursorInput ? input.cursor : undefined;
    const identity = input.indexError
        ? "subagent_list · run index unreadable"
        : matching === 0
            ? "No subagent runs match filters."
            : `subagent_list · ${matching} matching · scope ${scopeLabel} · newest first`;
    const diagnostics = joinSections([
        input.sessionWarning,
        ...input.warnings,
        input.indexError ? `Run index could not be read: ${input.indexError}. Cannot treat the registry as empty.` : undefined,
        unreadable.length
            ? `${unreadable.length} run record(s) with missing or unreadable metadata (ownership unknown; not counted as absent or healthy): ${unreadable.slice(0, 3).map((item) => item.id).join(", ")}${unreadable.length > 3 ? ", …" : ""}`
            : undefined,
        abandonedLaunches.length
            ? `${abandonedLaunches.length} abandoned launch record(s), not run evidence and not counted: the launch stopped before any child started (prompt written, no metadata, no log): ${abandonedLaunches.slice(0, 3).join(", ")}${abandonedLaunches.length > 3 ? ", …" : ""}. Cleanup reclaims them after ${abandonedGrace}; remove one now with subagent_stop <id>.`
            : undefined,
        statusCursorInput && status.change === "failure" ? "change=failure" : undefined,
        statusCursorInput && status.change === "reset" ? "reset=stale-cursor (status cursor from another scope or filter)" : undefined,
    ]);
    const gaps: EvidenceGap[] = [
        ...(input.indexError ? [{ kind: "read" as const, detail: input.indexError }] : []),
        ...(unreadable.length ? [{ kind: "read" as const, detail: `${unreadable.length} unreadable run metadata record(s)` }] : []),
    ];
    return envelopeText({
        maxBytes,
        identity,
        failure: input.incidentRuns
            ? `${input.incidentRuns} listed run${input.incidentRuns === 1 ? "" : "s"} with active failure observations; inspect with subagent_result`
            : undefined,
        diagnostics,
        gaps,
        verbatim: matching === 0 && !pageCursor
            ? undefined
            : (remaining) => pageRows(input.items, {
                cursor: pageCursor,
                resource,
                limit: input.limit,
                maxBytes: remaining,
                keyOf: (item) => ({ time: item.meta.startedAt, id: item.meta.id }),
                render: input.render,
            }),
        // List rows always get half the page; the lead-in is a pointer.
        verbatimReserve: Math.floor(maxBytes / 2),
        statusCursor: status.nextCursor,
    });
}

export function unknownRunError(id: string): Error {
    return new Error(`Unknown run id: ${id}`);
}

/** Human-readable grace period for abandoned launch records. */
function describeAbandonedLaunchGrace(): string {
    const minutes = Math.round(ABANDONED_LAUNCH_GRACE_MS / 60_000);
    if (minutes % 60 === 0) {
        const hours = minutes / 60;
        return `${hours} hour${hours === 1 ? "" : "s"}`;
    }
    return `${minutes} minutes`;
}

export { originOf };
