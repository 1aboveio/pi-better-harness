// Generated fixed launch domain from packages/pi-better-subagents/effective-settings.ts. Do not edit directly.
import { createHash } from "node:crypto";
import { delegationPrompt } from "./delegation.domain.mjs";
import { DEFAULT_TIMING_MINUTES } from "./timing.domain.mjs";
import { EXECUTION_POLICY_TEXT, publishExecutionPolicy, supportsPromptSections } from "./shared-execution-policy.domain.mjs";
export const SUBAGENT_SETTINGS_CONTEXT = "pi-better-subagents-settings";
export function subagentPromptSettings(settings) {
    const timing = settings.timing ?? {
        toolWaitMinutes: DEFAULT_TIMING_MINUTES.toolWait,
        stuckMinutes: DEFAULT_TIMING_MINUTES.stuck,
        sources: { toolWaitMinutes: "default", stuckMinutes: "default" },
    };
    const revision = createHash("sha256").update(JSON.stringify([
        settings.executionMode ?? "auto", settings.runtimeMode, settings.delegationMode, settings.maxConcurrent, settings.sources.delegationMode, settings.sources.maxConcurrent,
        timing.toolWaitMinutes, timing.stuckMinutes, timing.sources.toolWaitMinutes, timing.sources.stuckMinutes,
    ])).digest("hex").slice(0, 12);
    return {
        revision,
        executionMode: settings.executionMode ?? "auto",
        ...(settings.runtimeMode && { runtimeMode: settings.runtimeMode }),
        delegationMode: settings.delegationMode,
        maxConcurrent: settings.maxConcurrent,
        sources: settings.sources,
        toolWaitMinutes: timing.toolWaitMinutes,
        stuckMinutes: timing.stuckMinutes,
        timingSources: timing.sources,
        ...(timing.error ? { timingError: timing.error } : {}),
    };
}
export function effectiveSubagentSettings(settings, runningCount, pendingCount) {
    const occupiedSlots = runningCount + pendingCount;
    return { ...subagentPromptSettings(settings), runningCount, pendingCount, occupiedSlots,
        availableSlots: Math.max(0, settings.maxConcurrent - occupiedSlots) };
}
function alertMinutes(value) {
    return value === 0 ? "off" : `${value}m`;
}
export function formatSubagentSettings(settings) {
    const manual = settings.delegationMode === "manual";
    const capacity = manual
        ? "The limit is a ceiling, not a target. In manual mode it bounds only work the user or an active workflow explicitly delegates; no slot count is an invitation to launch work."
        : "The limit is a ceiling, not a target. Launch ready, independent, useful work when a suitable subagent is available.";
    return [
        `Subagent settings: revision ${settings.revision}`,
        settings.executionMode === "direct" ? "Execution: direct (live parent only). Continuation, parking and durable assignment outcomes require managed execution."
            : settings.executionMode === "managed" ? "Execution: managed (requires the managed runtime)."
                : "Execution: auto (managed first). Direct fallback requires a pre-submission infrastructure failure and independent Direct authorization. Direct workers require a live parent.",
        `Delegation: ${settings.delegationMode} (${settings.sources.delegationMode})`,
        `Concurrency limit: ${settings.maxConcurrent} (${settings.sources.maxConcurrent})`,
        `Timing alerts: tool wait ${alertMinutes(settings.toolWaitMinutes)} (${settings.timingSources.toolWaitMinutes}); ` +
            `no progress ${alertMinutes(settings.stuckMinutes)} (${settings.timingSources.stuckMinutes}).`,
        ...(settings.timingError ? [`Timing alert settings error: ${settings.timingError}`] : []),
        delegationPrompt(settings.delegationMode),
        capacity + " Spawn admission rechecks capacity; lower the limit without stopping existing runs.",
    ].join("\n");
}
export const SUBAGENT_SETTINGS_SECTION = "subagents";
const SUBAGENT_DELEGATION_NOTE = "Treat the Subagent settings block in this section as the authoritative delegation mode, cap, and timing-alert settings. Its delegation guidance replaces earlier mode-specific guidance, including guidance in a plan. Live occupancy is not pushed into context: inspect subagent_settings when it matters, and never treat the concurrency limit as a target number of agents.";
export function publishSubagentSettings(options, settings) {
    const target = options;
    const sections = (target.sections ??= {});
    sections[SUBAGENT_SETTINGS_SECTION] = `${SUBAGENT_DELEGATION_NOTE}\n\n${formatSubagentSettings(settings)}`;
    return options;
}
export function subagentSettingsTool(Type, read) {
    return {
        name: "subagent_settings",
        label: "Subagent Settings",
        description: "Inspect effective subagent execution and delegation modes, concurrency limit, alert times, setting sources, revision, and running/reserved/available slots. The limit is a ceiling, not a target.",
        parameters: Type.Object({}),
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        outputSchema: Type.Object({
            executionMode: Type.String(),
            runtimeMode: Type.Optional(Type.Object({ requestedMode: Type.String(), effectiveMode: Type.String(), source: Type.String() })),
            revision: Type.String(), delegationMode: Type.String(), maxConcurrent: Type.Number({ minimum: 1, multipleOf: 1 }),
            sources: Type.Object({ delegationMode: Type.String(), maxConcurrent: Type.String() }),
            toolWaitMinutes: Type.Number({ minimum: 0 }), stuckMinutes: Type.Number({ minimum: 0 }),
            timingSources: Type.Object({ toolWaitMinutes: Type.String(), stuckMinutes: Type.String() }),
            timingError: Type.Optional(Type.String()),
            runningCount: Type.Number({ minimum: 0, multipleOf: 1 }), pendingCount: Type.Number({ minimum: 0, multipleOf: 1 }),
            occupiedSlots: Type.Number({ minimum: 0, multipleOf: 1 }), availableSlots: Type.Number({ minimum: 0, multipleOf: 1 }),
        }),
        async execute() {
            const settings = read();
            return { content: [{ type: "text", text: formatSubagentSettings(settings) }],
                details: settings, structuredContent: settings };
        },
    };
}
export function deliverSubagentPrompt(event, settings, executionPolicy = EXECUTION_POLICY_TEXT) {
    if (!supportsPromptSections(event.systemPromptOptions)) {
        const policy = event.systemPrompt.includes(executionPolicy) ? "" : `${executionPolicy}\n\n`;
        const block = `${SUBAGENT_DELEGATION_NOTE}\n\n${formatSubagentSettings(settings)}`;
        const guidance = event.systemPrompt.includes(block) ? "" : block;
        return { systemPrompt: `${event.systemPrompt}\n\n${policy}${guidance}` };
    }
    const options = event.systemPromptOptions;
    publishExecutionPolicy(options, executionPolicy);
    publishSubagentSettings(options, settings);
    return undefined;
}
