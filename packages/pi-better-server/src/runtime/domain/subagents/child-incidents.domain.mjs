// Generated fixed launch domain from packages/pi-better-subagents/child-incidents.ts. Do not edit directly.
import * as PiCodingAgent from "@earendil-works/pi-coding-agent";
import { emptyFailureState, reduceFailure, INTENT_ID_PATTERN, MAX_EXPECTED_EXIT_CODES, readCommandIntent, withoutAbsentIntent } from "./shared-failure-observations.domain.mjs";
import { DISPOSITION_TOOL, describeOpenTargets, foldToolEnd, foldToolStart, newIncidentModel, readDispositionRequest, resolveDisposition } from "./incident-model.domain.mjs";
const { createBashToolDefinition } = PiCodingAgent;
import { PERMISSION_RESOURCES } from "./shared-permission-blocker.domain.mjs";
const nullable = (schema) => ({ anyOf: [schema, { type: "null" }] });
const intentProperties = {
    operationId: { ...nullable({ type: "string", pattern: INTENT_ID_PATTERN }),
        description: "Optional stable id for one logical operation. Reuse it on a modified retry (changed scope, timeout, or flags) so a later success recovers the earlier failure." },
    attemptId: { ...nullable({ type: "string", pattern: INTENT_ID_PATTERN }),
        description: "Optional unique id for this execution, for use as evidence in failure_disposition." },
    expectedExitCodes: { ...nullable({ type: "array", items: { type: "integer", minimum: 0, maximum: 255 }, minItems: 1, maxItems: MAX_EXPECTED_EXIT_CODES }),
        description: "Optional distinct non-zero exit codes that are intentional for this command (for example [1] for an rg/grep no-match or git diff --exit-code probe). 0 is allowed and ignored: exit 0 is already success. Declared before the command runs; the final shell exit code is what is classified." },
};
function sessionToolCalls(ctx) {
    const manager = ctx?.sessionManager;
    const branch = (manager?.getEntries?.() ?? manager?.getBranch?.() ?? []);
    const rows = [];
    let pendingEnds = [];
    const flush = () => { rows.push(...pendingEnds); pendingEnds = []; };
    for (const entry of branch) {
        const message = entry?.type === "message" ? entry.message : undefined;
        if (!message)
            continue;
        if (message.role === "assistant") {
            flush();
            for (const part of Array.isArray(message.content) ? message.content : []) {
                if (part?.type === "toolCall" && typeof part.id === "string") {
                    rows.push({ type: "tool_execution_start", toolCallId: part.id, toolName: part.name, args: part.arguments });
                }
            }
        }
        else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
            pendingEnds.push({ type: "tool_execution_end", toolCallId: message.toolCallId, toolName: message.toolName,
                isError: message.isError === true, result: { content: message.content, details: message.details } });
        }
    }
    flush();
    return rows;
}
export function childIncidentView(ctx, cwd) {
    let state = emptyFailureState();
    let at = 0;
    const sink = {
        observe: (events) => { for (const event of events)
            state = reduceFailure(state, event, ++at); return state; },
        dispose: (event) => { state = reduceFailure(state, event, ++at); },
        state: () => state,
    };
    const model = newIncidentModel(true);
    for (const row of sessionToolCalls(ctx)) {
        if (row.type === "tool_execution_start")
            foldToolStart(model, row, cwd, sink);
        else
            foldToolEnd(model, row, cwd, "session", sink);
    }
    return { model, state };
}
export function intentBashDefinition(cwd, operations) {
    const base = createBashToolDefinition(cwd, { operations });
    const parameters = { ...base.parameters, properties: { ...base.parameters.properties, ...intentProperties } };
    return {
        ...base,
        parameters,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const { intent, error } = readCommandIntent(params);
            if (error)
                throw new Error(`Invalid command intent: ${error}. The command was not run.`);
            if (intent.attemptId) {
                const reused = sessionToolCalls(ctx).some((row) => row.type === "tool_execution_start" && row.toolName === "bash" &&
                    row.toolCallId !== toolCallId && withoutAbsentIntent(row.args)?.attemptId === intent.attemptId);
                if (reused)
                    throw new Error(`Invalid command intent: attemptId ${intent.attemptId} was already used. The command was not run.`);
            }
            const { operationId: _o, attemptId: _a, expectedExitCodes: _e, ...command } = params ?? {};
            let exitCode;
            const observed = { ...operations, exec: async (...args) => {
                    const result = await operations.exec(...args);
                    exitCode = result.exitCode;
                    return result;
                } };
            const run = createBashToolDefinition(cwd, { operations: observed });
            const expectedCode = () => typeof exitCode === "number" && intent.expectedExitCodes?.includes(exitCode) && !signal?.aborted
                ? exitCode : undefined;
            const expectedResult = (message, code) => ({
                content: [{ type: "text", text: `${message}\n(Exit code ${code} was declared expected.)` }],
                details: { exitCode: code, expectedExit: true, ...(intent.operationId ? { operationId: intent.operationId } : {}),
                    ...(intent.attemptId ? { attemptId: intent.attemptId } : {}) },
            });
            let result;
            try {
                result = await run.execute(toolCallId, command, signal, onUpdate, ctx);
            }
            catch (failure) {
                const code = expectedCode();
                if (code === undefined)
                    throw failure;
                return expectedResult(failure instanceof Error ? failure.message : String(failure), code);
            }
            if (!result.isError)
                return result;
            const message = result.content.find(block => block.type === "text")?.text ?? "Command failed";
            const code = expectedCode();
            if (code === undefined)
                throw new Error(message);
            return { ...result, ...expectedResult(message, code), isError: false };
        },
    };
}
export function failureDispositionTool(cwd) {
    return {
        name: DISPOSITION_TOOL,
        label: "Failure disposition",
        description: [
            "Classify your own earlier tool failures so the parent is not told about problems you already handled.",
            "recovered: the same operation later passed (evidence = that attempt). superseded: a different verification or remediation established the outcome (evidence = the successful attempt).",
            "expected: the failure was intentional. open: it still needs the parent's action (this asks for attention).",
            "targets: incident ids, the attemptId/operationId you declared on bash, or tool call ids. Unknown or already-disposed incidents are rejected.",
            "Never claim recovery without a successful later attempt as evidence.",
            "For open only, permissionResource optionally reports a permission blocker on the failed attempt; this is agent-reported, not a proven policy denial or remote authorization outcome.",
        ].join(" "),
        promptSnippet: "Classify handled tool failures (recovered, superseded, expected) or flag one as open for the parent.",
        parameters: {
            type: "object",
            properties: {
                disposition: { type: "string", enum: ["recovered", "superseded", "expected", "open"] },
                targets: { type: "array", items: { type: "string", minLength: 1, maxLength: 200 }, minItems: 1, maxItems: 20 },
                reason: { type: "string", minLength: 1, maxLength: 400 },
                evidence: { ...nullable({ type: "string", minLength: 1, maxLength: 200 }), description: "attemptId or tool call id of the successful later attempt; required for recovered and superseded." },
                permissionResource: { ...nullable({ type: "string", enum: [...PERMISSION_RESOURCES] }), description: "Optional permission resource for open only. Bound to an unresolved failed worker attempt; remote outcome remains unknown." },
            },
            required: ["disposition", "targets", "reason"],
            additionalProperties: false,
        },
        async execute(toolCallId, params, _signal, _onUpdate, ctx) {
            const parsed = readDispositionRequest(params);
            if (!parsed.request)
                throw new Error(`Disposition rejected: ${parsed.error}.`);
            const { model, state } = childIncidentView(ctx, cwd());
            const outcome = resolveDisposition(model, state, parsed.request, toolCallId);
            if (!outcome.event) {
                const open = describeOpenTargets(model, state);
                throw new Error(`Disposition rejected: ${outcome.error}.` + (open.length ? `\nOpen incidents:\n${open.join("\n")}` : "\nNo open incidents."));
            }
            const incidents = outcome.event.incidents ?? [];
            return {
                content: [{ type: "text", text: `Recorded ${parsed.request.disposition} for ${incidents.length} incident${incidents.length === 1 ? "" : "s"}: ${incidents.join(", ")}.` }],
                details: { disposition: parsed.request.disposition, incidents,
                    ...(outcome.event.permissionBlockers ? { permissionBlockers: outcome.event.permissionBlockers } : {}) },
            };
        },
    };
}
