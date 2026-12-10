import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { getAgentDir, type ExtensionContext, type ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { OUTCOME_ENTRY, type Outcome } from "../task-context/outcome-state.ts";
import { EXTENSION_NAME, type PlanEntry } from "../task-context/types.ts";
import type { handoffScenario } from "pi-better-server/src/runtime/supervisor-scenarios.ts";
import { supervisorAssignment } from "pi-better-subagents/supervisor-client.mjs";
import { supervisorSubject, supervisorSubjectOwner, supervisorWait, unknownSupervisorObservation,
  type SupervisorSubjectObservation } from "pi-better-server/src/runtime/supervisor-scope.ts";

export type Scenario = "stall-diagnosis" | "scope-review" | "commitment-followup" | typeof handoffScenario;
export const ENTRY = "pi-better-harness:supervisor-review";
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Keep the fingerprint local. File contents and raw tool output never enter a model prompt here. */
export function readFingerprint(event: Pick<ToolResultEvent, "isError" | "toolName" | "input" | "content">) {
  if (event.isError || !["read", "grep", "find", "ls"].includes(event.toolName)) return;
  const hash = createHash("sha256");
  hash.update(JSON.stringify(event.input));
  for (const block of event.content) {
    if (block.type !== "text" || block.text.length > 64_000) return;
    hash.update(JSON.stringify(block.text));
  }
  return { tool: event.toolName, target: typeof event.input.path === "string" ? event.input.path.slice(-250) : "current workspace", fingerprint: hash.digest("hex") };
}
export class RepeatedRead {
  private last?: { fingerprint: string; since: number; count: number };
  reset() { this.last = undefined; }
  record(value: string, now: number, minimumAge: number) {
    if (this.last?.fingerprint !== value) this.last = { fingerprint: value, since: now, count: 0 };
    this.last.count++;
    if (this.last.count >= 3 && now - this.last.since >= minimumAge) return this.last.since;
  }
}

export function scopeEvidence(ctx: Pick<ExtensionContext, "cwd" | "sessionManager">, branch = ctx.sessionManager.getBranch(), agentDir = getAgentDir()) {
  const owner = supervisorSubjectOwner(agentDir, ctx.cwd, ctx.sessionManager.getSessionId());
  const subject = owner && supervisorSubject(owner, branch, supervisorAssignment(owner));
  if (!subject) return;
  const newest = [...branch].reverse();
  const outcomeEntry = newest.find(entry => entry.type === "custom" && entry.customType === OUTCOME_ENTRY && entry.id === subject.outcomeId);
  const outcome = outcomeEntry?.type === "custom" ? (outcomeEntry.data as { outcome?: Outcome })?.outcome : undefined;
  const user = newest.find(entry => entry.type === "message" && entry.message.role === "user");
  const taskEntries = subject.outcomeId || subject.goalId ? newest : newest.slice(0, newest.findIndex(entry => entry.id === subject.branchAnchor) + 1);
  const plan = taskEntries.find(entry => entry.type === "custom" && entry.customType === EXTENSION_NAME &&
    ["set", "clear"].includes((entry.data as PlanEntry | undefined)?.kind ?? ""));
  const data = plan?.type === "custom" ? plan.data as PlanEntry : undefined;
  const steps = data?.kind === "set" && Array.isArray(data.plan?.steps) ? data.plan.steps.slice(0, 50).map(s => ({ id: s.id, step: s.step, status: s.status })) : [];
  const tool = taskEntries.find(entry => entry.type === "message" && entry.message.role === "toolResult" && !entry.message.toolName.startsWith("supervisor_"));
  // Evidence can change without replacing the subject or changing its authority.
  const evidenceCursor = [plan?.id, tool?.id].join("/");
  const { agentDir: _agentDir, workspace: _workspace, sessionId: _sessionId, ...scope } = subject;
  return {
    ...scope,
    planId: data?.kind === "set" ? data.plan.planId : undefined,
    planRevision: plan?.id,
    evidenceCursor,
    legacyRevision: outcomeEntry && [outcomeEntry.id, user?.id, plan?.id].join("/"),
    objective: outcome?.objective.slice(0, 2000) ?? (subject.taskInstruction || subject.instruction),
    doneWhen: outcome?.doneWhen?.slice(0, 8).map(s => s.slice(0, 400)),
    boundaries: outcome?.boundaries?.slice(0, 8).map(s => s.slice(0, 400)),
    lastInstruction: subject.instruction, steps,
  };
}

export function matchesEvidenceScope(scope: ReturnType<typeof scopeEvidence>, revision: string) {
  return !!scope && (scope.revision === revision || scope.legacyRevision === revision);
}

export function observeSupervisorSubject(ctx: Pick<ExtensionContext, "cwd" | "sessionManager" | "isIdle">, agentDir = getAgentDir()): SupervisorSubjectObservation {
  const file = ctx.sessionManager.getSessionFile();
  if (!file || !existsSync(file)) return unknownSupervisorObservation();
  const branch = ctx.sessionManager.getBranch();
  const owner = supervisorSubjectOwner(agentDir, ctx.cwd, ctx.sessionManager.getSessionId());
  const subject = owner && supervisorSubject(owner, branch, supervisorAssignment(owner));
  if (!subject) return unknownSupervisorObservation();
  let evidenceCursor: string | null = null;
  let lastActivity: number | null = null;
  let lastProgress: number | null = null;
  let dependency: SupervisorSubjectObservation["dependency"] = null;
  for (const entry of branch) {
    if (entry.id === subject.branchAnchor) {
      evidenceCursor = null;
      lastActivity = lastProgress = null;
      dependency = null;
    }
    const message = entry.type === "message" && entry.message;
    const tool = message && message.role === "toolResult" && !message.toolName.startsWith("supervisor_") ? message : undefined;
    const plan = entry.type === "custom" && entry.customType === EXTENSION_NAME && ["set", "clear"].includes((entry.data as PlanEntry | undefined)?.kind ?? "");
    if (!plan && !tool && (!message || (message.role !== "user" && message.role !== "assistant"))) continue;
    const at = Date.parse(entry.timestamp);
    if (!Number.isFinite(at)) continue;
    evidenceCursor = entry.id;
    lastActivity = at;
    if (plan || tool && !tool.isError && ["edit", "write"].includes(tool.toolName)) lastProgress = at;
    if (message && message.role === "user") dependency = null;
    if (tool?.toolName === "wait_for_operations" && !tool.isError) dependency = supervisorWait(tool.details) ?? null;
    if (tool && !tool.isError && dependency && ["acknowledge_operation_result", "bg_task_wait_cancel"].includes(tool.toolName)) {
      const result = tool.details as { waitId?: string; generation?: number } | undefined;
      if (result?.waitId === dependency.waitId && result.generation === dependency.generation) dependency = null;
    }
  }
  return { subject, evidenceCursor: evidenceCursor ?? subject.branchAnchor, lastActivity, lastProgress,
    state: dependency ? "waiting" : ctx.isIdle() ? "idle" : "running", dependency, coverage: "observed" };
}
