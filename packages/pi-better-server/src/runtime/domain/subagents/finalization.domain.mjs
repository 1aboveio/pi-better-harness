// Generated fixed launch domain from packages/pi-better-subagents/finalization.ts. Do not edit directly.
import { buildCompletionDelivery } from "./completion.domain.mjs";
import { collectRunFailures, failurePath } from "./failures.domain.mjs";
import { observeFailures } from "./shared-failure-observations.domain.mjs";
import { commitAssignmentTerminal } from "./assignment-outcomes.domain.mjs";
import { classifyChildExit, } from "./lifecycle.domain.mjs";
import { assembleSubagentResult } from "./output-payload.domain.mjs";
import { parseRunForLifecycle } from "./parse.domain.mjs";
import { canExitFinalize, effectiveStatus, isFinalResultStatus, readMeta, updateParkRecord, writeMeta, } from "./registry.domain.mjs";
import { fmtElapsed, fmtSpend } from "./widget.domain.mjs";
import { evaluateParkDisposition } from "./worker-waits.domain.mjs";
import { reconcileRun } from "./health.domain.mjs";
export function reconcileInterruptedRun(meta, probe, now, hooks = {}) {
    const reconciliation = reconcileRun(meta, probe, now);
    if ((meta.status === "running" || meta.status === "orphaned") && meta.supervisionInterruptedAt !== undefined && reconciliation.status === "lost") {
        const run = parseRunForLifecycle(meta.id);
        if (run.sawEnd && run.unmatchedToolCalls.length === 0) {
            return { reconciliation, finalization: finalizeRun(meta.id, null, { ...hooks, recoveredWriterExit: true }) };
        }
    }
    return { reconciliation };
}
export function finalizeRun(id, code, hooks = {}) {
    const initial = readMeta(id);
    if (!initial || !canExitFinalize(initial.status))
        return { applied: false };
    const r = parseRunForLifecycle(id);
    const outcome = classifyChildExit(code, r);
    collectRunFailures(id, initial.cwd, true);
    const completed = outcome.status === "completed";
    if (completed && code !== null) {
        observeFailures(failurePath(id), ["orphaned", "lost"].map((status) => ({
            id: `supervision:${status}:exit-recovered`, operation: `supervision:${status}`,
            kind: "recovered", incidents: [`supervision:${status}`],
        })));
    }
    if (!completed) {
        const summary = outcome.incomplete ? "Child exit evidence is incomplete"
            : outcome.diagnostics.modelError ? `Child exited with code ${code}: ${outcome.diagnostics.modelError}`
                : `Child exited with code ${code}`;
        observeFailures(failurePath(id), [{ id: `exit:${code ?? "unknown"}:${outcome.classification}`,
                operation: "child-exit", kind: outcome.incomplete ? "incomplete" : "failure",
                category: "exit", summary }]);
    }
    const park = evaluateParkDisposition({
        runId: id,
        cleanExit: (code === 0 || (code === null && hooks.recoveredWriterExit === true))
            && completed && !outcome.incomplete && !outcome.diagnostics.modelError,
    });
    const parked = park.parked && park.record !== undefined;
    const endedAt = Date.now();
    const meta = writeMeta(initial, { patch: current => {
            if (!canExitFinalize(current.status))
                return undefined;
            const patch = {
                status: outcome.status,
                lifecycleClassification: outcome.classification,
                ...(outcome.incomplete ? { failureReason: "incomplete-stream" } : {}),
                exitCode: code,
                endedAt,
            };
            if (parked && park.record)
                patch.park = park.record;
            if (current.callback !== false
                && current.completionCallbackPendingAt === undefined
                && current.completionCallbackSentAt === undefined
                && current.completionCallbackSuppressedAt === undefined) {
                if (parked) {
                    patch.completionCallbackSuppressedAt = endedAt;
                    patch.completionCallbackSuppressedReason = `parked on wait ${park.record?.waitId} generation ${park.record?.generation}`;
                }
                else {
                    patch.completionCallbackPendingAt = endedAt;
                }
            }
            return patch;
        } });
    if (!meta)
        return { applied: false };
    const callback = meta.callback !== false;
    commitAssignmentTerminal(meta);
    if (!parked && park.record) {
        updateParkRecord(id, {
            phase: "held",
            heldReason: park.reason ?? "the exit was not a clean park",
        });
    }
    const label = meta.name ? `${meta.name} (${id})` : id;
    const verdict = parked
        ? `parked · waiting for ${park.record?.waitId ?? "its dependency"}`
        : outcome.verdict;
    const el = fmtElapsed(endedAt - meta.startedAt);
    const spend = fmtSpend(r.usage);
    const humanStat = `${el}${spend ? ` · ${spend}` : ""}`;
    const stat = el;
    hooks.renderWidget?.();
    try {
        hooks.notify?.(`Subagent ${label} ${parked ? verdict : `${verdict} · ${humanStat}`}`, meta.status === "completed" || parked ? "info" : "warning");
    }
    catch {
    }
    const delivery = buildCompletionDelivery({
        id,
        label,
        verdict,
        stat,
        callback,
        incomplete: outcome.incomplete,
        lifecycleClassification: outcome.classification,
        resultText: r.finalText || r.lastActivity || "",
    });
    if (callback && !parked) {
        hooks.sendMessage?.({ customType: "subagent-complete", content: delivery.content, display: true }, delivery.options);
    }
    return {
        applied: true,
        meta: readMeta(id),
        outcome,
        delivery,
        ...(park.parked || park.record ? { park } : {}),
    };
}
export function buildSubagentResultText(id) {
    return buildSubagentResultPayload(id);
}
export function buildSubagentResultPayload(id, request, healthLine = "", scopeKey = `parent:${process.pid}`) {
    const meta = readMeta(id);
    if (!meta)
        throw new Error(`Unknown run id: ${id}`);
    const st = effectiveStatus(meta);
    if (!isFinalResultStatus(st))
        return null;
    return assembleSubagentResult(id, meta, request ?? {}, healthLine, scopeKey);
}
