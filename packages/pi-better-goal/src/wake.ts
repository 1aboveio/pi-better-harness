import type { TaskContextRequest } from "./task-context.js";

/** Durable per-Goal state. A revision orders observations but is never itself a cause. */
export interface WakeState {
  sends: number;
  used: string[];
  roster?: string[];
  milestones?: { runId: string; revision: number; open: string[] };
  probe?: string;
  pending?: string[];
  nextAction?: string;
  nextActionScope?: { revision: number; criterionId: string; evidenceRef?: string | undefined };
  reason?: string;
}

export type Cause = { key: string; reason: string; keys?: string[] };

export function wakeState(saved?: WakeState): WakeState {
  return saved ? { ...saved } : { sends: 0, used: [] };
}

export function creditMilestones(state: WakeState, plan: { runId: string; revision: number; open: string[]; succeeded: string[] }): boolean {
  const { runId, revision, open } = plan;
  const prior = state.milestones;
  if (!prior) {
    state.milestones = { runId, revision, open };
    return false;
  }
  if (prior.runId !== runId || revision <= prior.revision) return false;
  const succeeded = new Set(plan.succeeded);
  const remaining = prior.open.filter(id => !succeeded.has(id));
  state.milestones = { runId, revision, open: remaining };
  if (remaining.length === prior.open.length) return false;
  state.sends = 0;
  return true;
}

export function ordinaryCause(state: WakeState, task: TaskContextRequest): Cause | undefined {
  if (state.pending?.[0]) return { key: state.pending[0], reason: "Inspect the completed background result." };
  if (task.openStepIds?.length) state.roster ??= [...task.openStepIds];
  const used = new Set(state.used);
  const initial = new Set(state.roster);
  const ready = task.readyStepIds?.find(id => initial.has(id) && !used.has(`todo:${id}`));
  if (ready) return { key: `todo:${ready}`, reason: `Continue ready Todo step ${ready}.` };
  if (task.allStepsComplete) return { key: "audit", reason: "Verify the completed checklist against the Goal." };
  if (state.nextAction) return { key: "declared", reason: state.nextAction };
  return undefined;
}