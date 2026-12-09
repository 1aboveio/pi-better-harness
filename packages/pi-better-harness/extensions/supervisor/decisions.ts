import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { setTimeout as delay } from "node:timers/promises";
import type { openSupervisorClient } from "pi-better-subagents/supervisor-client.mjs";
import { scenarioRevision } from "../settings/supervisor.ts";
import { digest, scopeEvidence } from "./evidence.ts";

const ENTRY = "pi-better-harness:supervisor-decision";
type DecisionRecord = { owner: string; proposal: string; outcome: string; status: string; expires?: number; result?: string; successful?: boolean };

export function registerDecisionTool(pi: ExtensionAPI, connect: typeof openSupervisorClient) {
  const field = (description: string) => Type.String({ minLength: 1, maxLength: 200, description });
  pi.registerTool({
    name: "supervisor_request_decision",
    label: "Supervisor decision",
    description: "Ask the user once about a proposed action shared by owners in this trusted workspace. Reuse the same exact proposal when checking back. Apply the normal tool permission checks when acting. Once the covered effect has been checked, record its observed tool result using verifyToolCallId.",
    parameters: Type.Object({
      reference: field("Stable identifier for this proposed change, shared by the affected owners."),
      operation: field("Exact action requiring a decision."), host: field("Exact host or service."),
      verifyToolCallId: Type.Optional(field("Original tool result that verified the authorized effect in this session.")),
      resource: field("Concrete resource affected."), effect: field("Exact side effect to authorize."),
    }),
    async execute(_id, { verifyToolCallId, ...proposal }, abort, _update, ctx) {
      const reply = (status: string) => ({ content: [{ type: "text" as const, text: `Supervisor decision: ${status}` }], details: { status } });
      const session = ctx.sessionManager.getSessionId();
      const setting = scenarioRevision("shared-decisions", session);
      if (!setting) return reply("disabled");
      const branch = ctx.sessionManager.getBranch();
      const scope = scopeEvidence(ctx, branch);
      const revision = scope?.revision;
      if (!scope || !revision || !ctx.isProjectTrusted()) return reply("requires a task instruction in a trusted workspace");
      const outcome = scope.revision;
      const legacyOutcome = scope.outcomeId;
      const current = () => ctx.isProjectTrusted() && ctx.sessionManager.getSessionId() === session &&
        scopeEvidence(ctx)?.revision === revision && scenarioRevision("shared-decisions", session) === setting;
      const key = digest(JSON.stringify([proposal.reference, proposal.operation, proposal.host, proposal.resource, proposal.effect]));
      function receiptIndex(entries: typeof branch) {
        for (let i = entries.length - 1; i >= 0; i--) {
          const entry = entries[i];
          if (entry?.type !== "custom" || entry.customType !== ENTRY) continue;
          const record = entry.data as DecisionRecord;
          if (record.proposal === key && (record.outcome === outcome || record.outcome === legacyOutcome) && record.owner === session) return i;
        }
        return -1;
      }
      if (verifyToolCallId) {
        const index = receiptIndex(branch);
        const entry = branch[index];
        const last = entry?.type === "custom" ? entry.data as DecisionRecord : undefined;
        if (last?.status !== "approved") return reply("no approved decision in this Goal");
        if (last.result === verifyToolCallId) return reply(last.successful ? "verified" : "verification failed");
        const proof = branch.slice(index + 1).find(e => e.type === "message" && e.message.role === "toolResult" &&
          e.message.toolCallId === verifyToolCallId && !e.message.toolName.startsWith("supervisor_"));
        if (proof?.type !== "message" || proof.message.role !== "toolResult") return reply("missing observed result after approval");
        pi.appendEntry(ENTRY, { ...last, result: verifyToolCallId, successful: !proof.message.isError } satisfies DecisionRecord);
        return reply(proof.message.isError ? "verification failed" : "verified");
      }
      const deadline = AbortSignal.timeout(125_000);
      const signal = abort ? AbortSignal.any([deadline, abort]) : deadline;
      const client = await connect(pi, ctx, signal);
      try {
        let result = await client.decision("decision-request", proposal);
        const token = result.token;
        while (result.status === "pending" && current() && !signal.aborted) {
          if (result.expires !== undefined && Date.now() >= result.expires) return reply("expired");
          await delay(1500, undefined, { signal });
          result = await client.decision("decision-query", proposal, token);
        }
        if (!current()) return reply("stale");
        if (result.status === "approved" || result.status === "denied") {
          const latest = ctx.sessionManager.getBranch();
          const entry = latest[receiptIndex(latest)];
          const last = entry?.type === "custom" ? entry.data as DecisionRecord : undefined;
          if (last?.status !== result.status || last.expires !== result.expires)
            pi.appendEntry(ENTRY, { owner: session, proposal: key, outcome: scope.outcomeId, status: result.status, expires: result.expires } satisfies DecisionRecord);
          else if (last.result) return reply(`${result.status} · ${last.successful ? "verified" : "verification failed"}`);
        }
        return reply(result.status);
      } catch (error) {
        if (signal.aborted) return reply(abort?.aborted ? "cancelled" : "expired");
        throw error;
      } finally { client.close(); }
    },
  });
}
