import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const outcomeType = "pi-better-harness:outcome";
const scopePrefix = "subject-v1:";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export type SupervisorSubjectOwner = { agentDir: string; workspace: string; sessionId: string };
export type SupervisorAssignmentRef = { assignmentId: string; attemptId?: string };

export function supervisorSubjectOwner(agentDir: string, workspace: string, sessionId: string): SupervisorSubjectOwner | undefined {
  try { return { agentDir: realpathSync(agentDir), workspace: realpathSync(workspace), sessionId }; }
  catch { return undefined; }
}

type OutcomeScope = { objective?: string; status?: string; doneWhen?: string[]; boundaries?: string[]; goalId?: string; source?: string };
type GoalScope = { goalId: string; status?: string; objective?: string; command?: unknown; workflowBinding?: unknown; tokenBudget?: number | null };

function activeOutcome(entry: SessionEntry) {
  if (entry.type !== "custom" || entry.customType !== outcomeType) return;
  const data = entry.data as { version?: number; outcome?: OutcomeScope; newTask?: boolean } | undefined;
  if (data?.version === 1 && data.outcome?.status === "active" && typeof data.outcome.objective === "string" && data.outcome.objective.trim()) return data;
}

function instructionText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
}

// Pi supplies ancestry, with no semantic distinction between replacement and clarification.
// Preserve instruction-only history when the user explicitly identifies the same task.
const sameTask = /^for\s+(?:this|that|the)\s+same\s+(?:task|review|work|request|assignment)(?=\s|[:,]|$)/i;

export function supervisorSubject(owner: SupervisorSubjectOwner, branch: readonly SessionEntry[], assignment?: SupervisorAssignmentRef) {
  let instruction: { id: string; content: unknown } | undefined;
  let task: typeof instruction;
  let anchor: string | undefined;
  let summary: string | undefined;
  let outcomeId: string | undefined;
  let outcome: OutcomeScope | undefined;
  let outcomeRevision: string | undefined;
  let goal: GoalScope | undefined;
  let goalScope: string | undefined;
  let goalRevision: string | undefined;
  let instructionEdit: string | undefined;
  function startTask(entryId: string) {
    task = instruction;
    anchor = entryId;
    summary = undefined;
  }
  for (const entry of branch) {
    if (entry.type === "message" && entry.message.role === "user") {
      instruction = { id: entry.id, content: entry.message.content };
      instructionEdit = undefined;
      if (!anchor || (!outcomeId && !goal && !assignment && !sameTask.test(instructionText(instruction.content).trimStart()))) startTask(entry.id);
      else task ??= instruction;
    } else if (entry.type === "custom" && entry.customType === outcomeType) {
      const data = activeOutcome(entry);
      if (data && (!anchor || data.newTask)) startTask(entry.id);
      outcome = data?.outcome;
      outcomeId = data && entry.id;
      outcomeRevision = entry.id;
    } else if (entry.type === "custom" && (entry.customType === "pi-better-goal" || entry.customType === "pi-codex-goal")) {
      const data = entry.data as { kind?: string; goal?: GoalScope; status?: string } | undefined;
      if (data?.kind === "set" && typeof data.goal?.goalId === "string") {
        if (!anchor || (goal && goal.goalId !== data.goal.goalId)) startTask(entry.id);
        goal = data.goal;
      } else if (data?.kind === "clear") goal = undefined;
      else if (data?.kind === "usage" && goal && data.status && goal.status !== data.status) goal = { ...goal, status: data.status };
      else continue;
      const semantic = JSON.stringify(goal && [goal.goalId, goal.status, goal.objective, goal.command, goal.workflowBinding, goal.tokenBudget]);
      if (semantic !== goalScope) {
        goalScope = semantic;
        goalRevision = entry.id;
      }
    } else if (entry.type === "branch_summary") {
      summary = entry.id;
    } else if ((entry as { type: string }).type === "context_edit") {
      // The edit is branch-relative. Older Pi versions do not include it in their entry union.
      const edit = entry as SessionEntry & { targetId: string; replacement: unknown };
      if (instruction && edit.targetId === instruction.id) {
        instruction = { ...instruction, content: edit.replacement };
        instructionEdit = entry.id;
      }
    }
  }
  if (!anchor || (!outcomeId && !goal && !instructionText(instruction?.content).trim())) return;
  const id = hash([owner.agentDir, owner.workspace, owner.sessionId, anchor, summary, assignment?.assignmentId]);
  return { id, ...owner, branchAnchor: summary ?? anchor, instructionId: task?.id, outcomeId, goalId: goal?.goalId ?? outcome?.goalId,
    assignmentId: assignment?.assignmentId, attemptId: assignment?.attemptId,
    revision: scopePrefix + hash([id, instruction?.id, instructionEdit, outcomeRevision, goalRevision, assignment?.attemptId]),
    taskInstruction: instructionText(task?.content).slice(-2000),
    instruction: instructionText(instruction?.content).slice(-2000) };
}

export function isSupervisorScopeRevision(value: unknown): value is string {
  return typeof value === "string" && /^subject-v1:[a-f0-9]{64}$/.test(value);
}

/** Shared by pre-send eligibility and transcript replay. The latter supplies the receipt's parent path. */
export function matchesSupervisorScope(owner: SupervisorSubjectOwner | undefined, branch: readonly SessionEntry[],
  approval: { branchId: string; outcomeId: string }, assignment?: SupervisorAssignmentRef) {
  if (!branch.some(entry => entry.id === approval.branchId)) return false;
  if (isSupervisorScopeRevision(approval.outcomeId)) return !!owner && supervisorSubject(owner, branch, assignment)?.revision === approval.outcomeId;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "custom" && entry.customType === outcomeType) return entry.id === approval.outcomeId && !!activeOutcome(entry);
  }
  return false;
}

export type SupervisorDependency = { waitId: string; generation: number };

export function supervisorWait(details: unknown): SupervisorDependency | undefined {
  if (!details || typeof details !== "object") return;
  const wait = details as { waitId?: unknown; generation?: unknown; phase?: unknown; ownerKind?: unknown; settled?: unknown };
  if (wait.ownerKind === "parent-session" && wait.phase === "waiting" && wait.settled === false &&
    typeof wait.waitId === "string" && wait.waitId.length > 0 && wait.waitId.length <= 128 &&
    typeof wait.generation === "number" && Number.isSafeInteger(wait.generation) && wait.generation >= 1) {
    return { waitId: wait.waitId, generation: wait.generation };
  }
}

export type SupervisorSubjectObservation = {
  subject: ReturnType<typeof supervisorSubject>;
  evidenceCursor: string | null;
  lastActivity: number | null;
  lastProgress: number | null;
  state: "running" | "idle" | "waiting" | "unknown";
  dependency: SupervisorDependency | null;
  coverage: "observed" | "unknown";
};

export function unknownSupervisorObservation(): SupervisorSubjectObservation {
  return { subject: undefined, evidenceCursor: null, lastActivity: null, lastProgress: null, state: "unknown", dependency: null, coverage: "unknown" };
}
