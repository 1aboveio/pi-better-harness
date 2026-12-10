// Generated fixed launch domain from packages/pi-better-subagents/lifecycle.ts. Do not edit directly.
function unmatchedToolLabels(run) {
    return run.unmatchedToolCalls.map((call) => call.id ? `${call.toolName} (${call.id})` : call.toolName);
}
function buildDiagnostics(run, exitCode, status) {
    return {
        sawTerminalEvent: run.sawEnd,
        unmatchedToolCount: run.unmatchedToolCalls.length,
        unmatchedTools: unmatchedToolLabels(run),
        exitCode,
        modelError: run.modelError,
        status,
    };
}
export function classifyChildExit(code, run) {
    const diagnostics = buildDiagnostics(run, code);
    const exitedSuccessfully = code === 0 || code === null;
    if (!exitedSuccessfully) {
        return {
            status: "failed",
            incomplete: false,
            classification: "failed_exit",
            diagnostics,
            verdict: `✗ failed (exit ${code})`,
        };
    }
    if (!run.sawEnd) {
        return {
            status: "failed",
            incomplete: true,
            classification: "incomplete_no_terminal_event",
            diagnostics,
            verdict: `! incomplete child exit (exit ${code})`,
        };
    }
    if (run.unmatchedToolCalls.length > 0) {
        return {
            status: "failed",
            incomplete: true,
            classification: "incomplete_open_tools",
            diagnostics,
            verdict: `! incomplete child exit (exit ${code})`,
        };
    }
    if (run.modelError) {
        return {
            status: "failed",
            incomplete: false,
            classification: "failed_model_error",
            diagnostics,
            verdict: "✗ failed (model error)",
        };
    }
    return {
        status: "completed",
        incomplete: false,
        classification: "complete",
        diagnostics,
        verdict: "✓ completed",
    };
}
export function resolveLifecycle(meta, run) {
    const diagnostics = buildDiagnostics(run, meta.exitCode, meta.status);
    if (meta.status === "killed") {
        return {
            classification: "killed",
            incomplete: false,
            diagnostics,
            summary: "run was stopped (killed)",
        };
    }
    if (meta.lifecycleClassification) {
        if (meta.lifecycleClassification === "complete") {
            const exitCode = meta.exitCode === undefined ? 0 : meta.exitCode;
            const outcome = classifyChildExit(exitCode, run);
            return {
                classification: outcome.classification,
                incomplete: outcome.incomplete,
                diagnostics,
                summary: summaryFor(outcome.classification),
            };
        }
        const classification = meta.lifecycleClassification;
        const incomplete = classification === "incomplete_no_terminal_event"
            || classification === "incomplete_open_tools";
        return {
            classification,
            incomplete,
            diagnostics,
            summary: summaryFor(classification),
        };
    }
    if (meta.failureReason === "incomplete-stream") {
        const classification = !run.sawEnd
            ? "incomplete_no_terminal_event"
            : "incomplete_open_tools";
        return {
            classification,
            incomplete: true,
            diagnostics,
            summary: summaryFor(classification),
        };
    }
    if (meta.status === "completed" || meta.status === "failed") {
        const exitCode = meta.exitCode === undefined ? 0 : meta.exitCode;
        const outcome = classifyChildExit(exitCode, run);
        return {
            classification: outcome.classification,
            incomplete: outcome.incomplete,
            diagnostics,
            summary: summaryFor(outcome.classification),
        };
    }
    return {
        classification: "lost",
        incomplete: false,
        diagnostics,
        summary: summaryFor("lost"),
    };
}
function summaryFor(classification) {
    switch (classification) {
        case "complete":
            return "lifecycle complete";
        case "incomplete_no_terminal_event":
            return "lifecycle incomplete_no_terminal_event — no agent_end/agent_settled";
        case "incomplete_open_tools":
            return "lifecycle incomplete_open_tools — unmatched tool executions remain";
        case "failed_exit":
            return "lifecycle failed_exit";
        case "failed_model_error":
            return "lifecycle failed_model_error — the last model request failed";
        case "killed":
            return "lifecycle killed";
        case "timed_out":
            return "lifecycle timed_out";
        case "orphaned":
            return "lifecycle orphaned";
        case "lost":
            return "lifecycle lost";
    }
}
export function formatLifecycleDiagnostics(lifecycle) {
    const d = lifecycle.diagnostics;
    const unmatched = d.unmatchedTools.length
        ? d.unmatchedTools.join(", ")
        : "none";
    const modelError = d.modelError ? [`Model error: ${d.modelError}`] : [];
    return [
        `Lifecycle: ${lifecycle.classification}`,
        `Lifecycle diagnostics: terminal event: ${d.sawTerminalEvent ? "yes" : "no"}; unmatched tools: ${unmatched}; exit: ${d.exitCode === undefined ? "?" : String(d.exitCode)}`,
        ...modelError,
    ].join("\n");
}
export function formatIncompleteResult(run, rawLogTail, lifecycle) {
    const validation = lifecycle ?? {
        classification: !run.sawEnd ? "incomplete_no_terminal_event" : "incomplete_open_tools",
        incomplete: true,
        diagnostics: buildDiagnostics(run, undefined),
        summary: !run.sawEnd
            ? summaryFor("incomplete_no_terminal_event")
            : summaryFor("incomplete_open_tools"),
    };
    const evidence = [
        !run.sawEnd ? "no agent_end or agent_settled event" : "terminal event observed",
        run.unmatchedToolCalls.length
            ? `unmatched tools: ${unmatchedToolLabels(run).join(", ")}`
            : "no unmatched tools",
    ].join("; ");
    const bestAvailable = run.finalText || run.lastActivity || "(no parsed assistant output)";
    return [
        "Run ended unexpectedly before producing a coherent final result.",
        formatLifecycleDiagnostics(validation),
        `Stream evidence: ${evidence}.`,
        "",
        "--- best available parsed output ---",
        bestAvailable,
        "",
        "--- raw log tail ---",
        rawLogTail,
    ].join("\n");
}
function bestParsedOutput(run) {
    return run.finalText || run.lastActivity || "(no parsed assistant output)";
}
export function formatOrphanedResult(run, rawLogTail) {
    return [
        "Run is orphaned — non-final. Supervision was lost; related processes may still be alive.",
        "There is no final result yet. Best-current artifacts below (output may still change).",
        "",
        "--- best-current parsed output ---",
        bestParsedOutput(run),
        "",
        "--- raw log tail ---",
        rawLogTail,
    ].join("\n");
}
export function formatLostResult(run, rawLogTail) {
    return [
        "Run is lost: no related process remains and no coherent terminal completion was observed.",
        "This is a terminal unknown outcome, not a normal failure. Best-available artifacts below.",
        "",
        "--- best-available parsed output ---",
        bestParsedOutput(run),
        "",
        "--- raw log tail ---",
        rawLogTail,
    ].join("\n");
}
export function formatSubagentResult(input) {
    const { id, status, exitCode, statSeg, run, rawLogTail, lifecycle } = input;
    const head = `[${id} · ${status} · exit ${exitCode}${statSeg} · lifecycle ${lifecycle.classification}]`;
    if (lifecycle.incomplete) {
        return `${head}\n${formatIncompleteResult(run, rawLogTail, lifecycle)}`;
    }
    if (status === "lost" || lifecycle.classification === "lost") {
        return `${head}\n${formatLostResult(run, rawLogTail)}`;
    }
    const body = run.finalText
        || (run.lastActivity
            ? `(no final answer parsed; latest activity)\n${run.lastActivity}`
            : `(no final answer parsed)\n\n--- raw log tail ---\n${rawLogTail}`);
    const exceptional = lifecycle.classification !== "complete" || lifecycle.incomplete;
    return exceptional
        ? [head, formatLifecycleDiagnostics(lifecycle), body].join("\n")
        : [head, body].join("\n");
}
