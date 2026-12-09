// Generated fixed launch domain from packages/pi-better-subagents/supervision-decision.mjs. Do not edit directly.
import { Type } from "typebox";
import { Value } from "typebox/value";
export const supervisionDecisionInstructions = `Return one JSON object as the final answer, with no Markdown. Include disposition (no-action, insufficient-evidence, escalate, or propose-steering), a summary string, and an evidence array of reference strings. For propose-steering include steering with text, expectedResult, and verification strings. If another check is warranted, include followUp with earliestAt (Unix time in milliseconds), reason, question, and an evidence array.`;
const text = Type.String({ minLength: 1, maxLength: 2400, pattern: "\\S" });
const evidence = Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 32 });
const decision = Type.Object({
    disposition: Type.Union([Type.Literal("no-action"), Type.Literal("insufficient-evidence"), Type.Literal("escalate"), Type.Literal("propose-steering")]),
    summary: text,
    evidence,
    steering: Type.Optional(Type.Object({ text, expectedResult: text, verification: text,
        intervention: Type.Optional(Type.Union([Type.Literal("stall-diagnosis"), Type.Literal("scope-review")])) }, { additionalProperties: false })),
    followUp: Type.Optional(Type.Object({ earliestAt: Type.Integer({ minimum: 0, maximum: 8_640_000_000_000_000 }), reason: text, question: text, evidence }, { additionalProperties: false })),
}, { additionalProperties: false });
/** Decode a candidate. Applying policy, checking evidence references and committing effects belong to the consumer. */
export function readSupervisionDecision(answer) {
    try {
        const value = JSON.parse(answer);
        if (Value.Check(decision, value) && (value.disposition === "propose-steering") === Boolean(value.steering)) {
            return { decision: value };
        }
    }
    catch { /* Invalid worker output stays in the retained log. */ }
    return { decisionError: "invalid-supervision-decision" };
}
