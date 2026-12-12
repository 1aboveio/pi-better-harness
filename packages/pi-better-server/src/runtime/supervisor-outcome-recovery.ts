import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { supervisorWait, type SupervisorDependency } from "./supervisor-scope.ts";

const passiveTools = new Set(["read", "grep", "find", "ls", "update_todo", "wait_for_operations",
  "acknowledge_operation_result", "bg_task_wait_cancel"]);
const limit = 100;

/** A bounded admission hint. The investigation determines what the results actually verified. */
export function outcomeRecoveryEvidence<Scope extends { outcomeId?: string; revision: string }>(
  leaf: SessionEntry | undefined, entryById: (id: string) => SessionEntry | undefined, resolveScope: () => Scope | undefined) {
  let report: string | undefined;
  const results: string[] = [];
  const commitments = new Set<string>();
  const finishedWaits = new Map<string, Set<number>>();
  let successfulWork = false;
  for (let entry = leaf, visited = 0; entry && visited < limit;
    entry = entry.parentId ? entryById(entry.parentId) : undefined, visited++) {
    if (entry.type === "branch_summary" || (entry as { type: string }).type === "context_edit") return;
    if (entry.type === "custom" && entry.customType === "pi-better-harness:supervisor-commitment") {
      const commitment = entry.data as { outcome?: string; status?: string } | undefined;
      if (typeof commitment?.outcome === "string" && ["accepted", "attempted", "failed", "verified"].includes(commitment.status ?? "")) {
        commitments.add(commitment.outcome);
      }
    }
    if (entry.type === "custom" && entry.customType === "pi-better-harness:outcome") {
      const outcome = (entry.data as { outcome?: { objective?: unknown; doneWhen?: unknown; boundaries?: unknown } })?.outcome;
      if (!report || !successfulWork || typeof outcome?.objective !== "string" ||
          !Array.isArray(outcome.doneWhen) || !outcome.doneWhen.some(value => typeof value === "string" && value.trim())) return;
      // Only materialize the owner's full branch after the bounded evidence check finds a candidate.
      const scope = resolveScope();
      const outcomeId = entry.id;
      if (scope?.outcomeId !== outcomeId || commitments.has(outcomeId) || commitments.has(scope.revision)) return;
      const criteria = outcome.doneWhen.filter(value => typeof value === "string").join(" | ");
      const boundaries = Array.isArray(outcome.boundaries) ? outcome.boundaries.filter(value => typeof value === "string").join(" | ") : "";
      return { scope, branch: report, identity: results, ruleReview: "Check whether recorded work satisfied the original Outcome's acceptance criteria.",
        ruleSkip: "Outcome acceptance evidence is unavailable.",
        evidence: `Outcome ${outcomeId}: ${outcome.objective.slice(0, 240)}\nAcceptance: ${criteria.slice(0, 320)}${boundaries ? `\nBoundaries: ${boundaries.slice(0, 240)}` : ""}\nTerminal report: ${report}. Recent result entries: ${results.slice(0, 8).join(", ")}.`.slice(0, 1024) };
    }
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (!report && (message as { role: string }).role !== "system") {
      if (message.role !== "assistant" || message.stopReason !== "stop" ||
          message.content.some(block => block.type === "toolCall")) return;
      report = entry.id;
    }
    if (message.role !== "toolResult") continue;
    if (!message.isError && ["acknowledge_operation_result", "bg_task_wait_cancel"].includes(message.toolName)) {
      const wait = message.details as Partial<SupervisorDependency> | undefined;
      if (typeof wait?.waitId === "string" && typeof wait.generation === "number") {
        const generations = finishedWaits.get(wait.waitId) ?? new Set<number>();
        generations.add(wait.generation);
        finishedWaits.set(wait.waitId, generations);
      }
    }
    if (!message.isError && message.toolName === "wait_for_operations") {
      const wait = supervisorWait(message.details);
      if (wait && !finishedWaits.get(wait.waitId)?.has(wait.generation)) return;
    }
    if (passiveTools.has(message.toolName) || message.toolName.startsWith("supervisor_")) continue;
    results.push(entry.id);
    successfulWork ||= !message.isError;
  }
}
