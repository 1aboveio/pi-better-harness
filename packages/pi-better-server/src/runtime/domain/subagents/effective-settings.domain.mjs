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
    // No occupancy counters here. This text is injected into the conversation and
    // may only ever be appended to, so anything volatile would force either a
    // rewrite of already-sent content (which invalidates the provider's cached
    // prefix) or one more copy per change. Admission rechecks capacity at the
    // spawn anyway; live counts stay available through the subagent_settings tool.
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
        // Mode first: the policy governs the settings that follow it.
        delegationPrompt(settings.delegationMode),
        capacity + " Spawn admission rechecks capacity; lower the limit without stopping existing runs.",
    ].join("\n");
}
/**
 * Publish the delegation policy as its own prompt section.
 *
 * A section survives a summary that rewrites the conversation without being
 * appended text, and it is part of the cached prefix, so it costs nothing per
 * request while it stays unchanged. Assignment is idempotent: a repeated turn
 * rewrites the same value and pi's section diff reports no change.
 *
 * Nothing volatile goes in here: live occupancy would rewrite the cached prefix
 * on every run, and admission rechecks capacity at spawn anyway.
 */
export const SUBAGENT_SETTINGS_SECTION = "subagents";
/**
 * Published with the settings block: the block is the authority on delegation, so
 * the sentence that says so has to sit beside it rather than in a separate section
 * whose position would depend on package load order.
 *
 * The note must not say the block is at the end of the prompt. Custom sections
 * render in publication order, so Background Tasks and Goal publish after this one;
 * naming its own section keeps the sentence true whatever the load order.
 */
const SUBAGENT_DELEGATION_NOTE = "Treat the Subagent settings block in this section as the authoritative delegation mode, cap, and timing-alert settings. Its delegation guidance replaces earlier mode-specific guidance, including guidance in a plan. Live occupancy is not pushed into context: inspect subagent_settings when it matters, and never treat the concurrency limit as a target number of agents.";
export function publishSubagentSettings(options, settings) {
    // Note first, block last inside the section: the note introduces the block it
    // describes. Section order in the prompt is a separate concern, decided by
    // publication order, so the note never claims a position in the whole prompt.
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
/**
 * Deliver the policy and the settings on both kinds of host.
 *
 * pi before 0.84.4+ renders no custom sections, so publishing alone would
 * deliver nothing on a host this package still declares support for. There the
 * guidance is appended as text, which is what those hosts did before sections.
 */
export function deliverSubagentPrompt(event, settings, executionPolicy = EXECUTION_POLICY_TEXT) {
    if (!supportsPromptSections(event.systemPromptOptions)) {
        // Both packages carry this policy, so appending blindly would print it
        // once per publisher; keep the text path idempotent as it used to be.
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
