// Generated fixed launch domain from packages/pi-better-subagents/child-preflight.mjs. Do not edit directly.
/** Mandatory child check. Hook errors alone are nonfatal in Pi, so explicitly exit on failure. */
import { readFileSync, writeSync } from 'node:fs';
import { checkChildPreflight } from './child-dependencies.mjs';
import { activateSupervisorEvidence, registerSupervisorEvidence } from './child-supervisor-evidence.mjs';
import { registerNativeInstructionRecording } from './native-instruction-recording.mjs';
export const PREFLIGHT_ENV = 'PI_SUBAGENT_PREFLIGHT';
const supervisionDecisionInstructions = `Return one JSON object as the final answer, with no Markdown. Include disposition (no-action, insufficient-evidence, escalate, or propose-steering), a summary string, and an evidence array of reference strings. For propose-steering include steering with text, expectedResult, and verification strings. If another check is warranted, include followUp with earliestAt (Unix time in milliseconds), reason, question, and an evidence array.`;
export default function childPreflight(pi) {
    const fail = error => {
        process.stderr.write(`Subagent child preflight failed: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
    };
    let plan;
    try {
        plan = JSON.parse(readFileSync(process.env[PREFLIGHT_ENV], 'utf8'));
    }
    catch (error) {
        fail(error);
    }
    registerNativeInstructionRecording(pi);
    if (plan.supervisorEvidence) {
        try {
            registerSupervisorEvidence(pi, plan.supervisorEvidence);
        }
        catch (error) {
            fail(error);
        }
        const { modelRounds, toolCalls } = plan.supervisorBudget ?? { modelRounds: 8, toolCalls: 16 };
        let roundsSpent = 0, callsSpent = 0;
        const exhausted = limit => {
            // The worker owns this log. Flush the reason before exiting the SDK, whose
            // extension handler errors are otherwise recoverable.
            writeSync(2, `Supervisor budget exhausted: ${limit}\n`);
            process.exit(1);
        };
        pi.on('context', () => { if (++roundsSpent > modelRounds)
            exhausted('model-rounds'); });
        pi.on('tool_call', event => {
            if (!plan.tools.includes(event.toolName))
                return { block: true, reason: 'supervisor-tool-refused' };
            if (++callsSpent > toolCalls)
                exhausted('tool-calls');
        });
        // A compaction is a separate model invocation outside the turn context hook.
        pi.on('session_before_compact', () => ({ cancel: true }));
    }
    const reported = new Set();
    // The task guard activates its adapters on session_start. Check after every
    // startup handler has finished, before the first request (and subsequent runs).
    const check = async (ctx, tools) => {
        try {
            const inactive = await checkChildPreflight({ ...plan, tools }, { registry: ctx.modelRegistry,
                tools: pi.getActiveTools(), registeredTools: pi.getAllTools?.().map(tool => tool.name), model: ctx.model });
            const newlyInactive = inactive.filter(tool => !reported.has(tool));
            if (newlyInactive.length) {
                for (const tool of newlyInactive)
                    reported.add(tool);
                process.stderr.write(`Subagent child preflight: inherited trusted tools are inactive in this child: ${newlyInactive.join(', ')}. Continuing without them.\n`);
            }
        }
        catch (error) {
            fail(error);
        }
    };
    pi.on('session_start', async (_event, ctx) => check(ctx, []));
    pi.on('before_agent_start', async (event, ctx) => {
        if (plan.supervisorEvidence) {
            try {
                activateSupervisorEvidence(pi, plan.supervisorEvidence);
            }
            catch (error) {
                fail(error);
            }
        }
        await check(ctx, plan.tools);
        if (plan.supervisorEvidence)
            return { systemPrompt: `${event.systemPrompt}\n\n${supervisionDecisionInstructions}` };
    });
}
