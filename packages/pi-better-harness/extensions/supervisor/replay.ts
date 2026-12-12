import { classifyDeliveryDrift } from "pi-better-server/src/runtime/delivery-drift.ts";
import { SUPERVISOR_READ_TOOLS } from "pi-better-server/src/runtime/domain/catalog/supervisor-tool-policy.mjs";
import { investigationPrompt } from "pi-better-server/src/runtime/supervisor-investigation.ts";
import { eventScenario, handoffTrigger, outcomeRecoveryScenario } from "pi-better-server/src/runtime/supervisor-scenarios.ts";
import { outcomeRecoveryEvidence } from "pi-better-server/src/runtime/supervisor-outcome-recovery.ts";
import { supervisorWait, type SupervisorDependency } from "pi-better-server/src/runtime/supervisor-scope.ts";
import { readSupervisionDecision } from "pi-better-subagents/supervision-decision.mjs";
import type { SupervisorGate, SupervisorInvestigation } from "../../../operation-coordinator/src/supervisor-events.ts";
import type { EvidenceRef, Json, ReplayExecutor, ReplayJob, ReplayLimits, ReplayOutcome, Revision } from "../../lib/experiments.mjs";
import { SupervisorClassifier, type DecisionRegistry } from "./classifier.ts";
import { readFingerprint, RepeatedRead } from "./evidence.ts";
import { canClassifyObservation, observationGate, observationRule } from "./gate.ts";
import { handoffAccountsForReport, handoffEvidence } from "./handoff.ts";
import { customSupervisorProfile, verifiedSupervisorProfile, type SupervisorProfile } from "./profiles.ts";
import { supervisorReplayReconstruction, type SupervisorReplayInput, type SupervisorReplaySource } from "./replay-source.ts";
import { isDeepStrictEqual } from "node:util";

const recordedTools = new Set<string>(SUPERVISOR_READ_TOOLS);
const effects = Object.freeze({ wake: 0, recovery: 0, steering: 0, mutation: 0, targetReplay: 0 });
const noRecovery = { verification: "counterfactual", attribution: "unknown" } as const;
type Decision = NonNullable<SupervisorInvestigation["decision"]>;
type Reply = { type: "answer"; output: Json } | { type: "tool-intent"; name: string; arguments: Json };
type Exchange = { request: Extract<Reply, { type: "tool-intent" }>; result: Json };
export type SupervisorReplayProvider = {
  /** One stateless inference. Recorded tool intents are returned to the adapter for evaluation. */
  complete(input: { model: ReplayJob["controls"]["model"]; effort: ReplayJob["controls"]["effort"];
    role: SupervisorProfile["policy"]["role"]; request: Json; exchanges: Exchange[] }, signal: AbortSignal): Promise<Reply>;
  classifier?: NonNullable<DecisionRegistry["classify"]>;
};

export type SupervisorReplayStep = {
  id: string; entryId: string; at: number; trigger: string; kind: "gate" | "investigate" | "proposal" | "follow-up";
  gate?: SupervisorGate; reason?: string; decision?: Decision; proposal?: string; evidence: EvidenceRef[];
  effect?: typeof noRecovery;
};

type Candidate = {
  id: string; entryId: string; at: number; trigger: string; evidence: string; timing: string; ruleSkip: string; ruleReview?: string;
  cooldownKey?: string; priorRemedy?: string; condition?: string; evidenceEntries?: string[];
};
type FollowUp = { candidate: Candidate; revision: string; check: NonNullable<Decision["followUp"]>; key: string };

function timelineResult(job: ReplayJob, profile: SupervisorProfile, timeline: Step[], coverage: SupervisorReplayInput["coverage"]) {
  const { model, effort } = job.controls;
  const { instructions: _, ...role } = profile.policy.role;
  return { mode: "shadow", level: job.level, profile: { ...profile, policy: { ...profile.policy, role } },
    model, effort, coverage, effects, recovery: noRecovery, timeline };
}
type Step = SupervisorReplayStep;
export type SupervisorReplayResult = ReturnType<typeof timelineResult> & { decision?: Reply };

function execProfile(catalog: ReadonlyMap<string, SupervisorProfile>, job: ReplayJob) {
  const lookup = (ref: Revision) => {
    const found = catalog.get(ref.revision);
    if (!found || found.id !== ref.id) throw Error("Pinned Supervisor revision is unavailable");
    return found;
  };
  const { override } = job;
  if (override?.kind === "profile") return lookup(override.value);
  const base = lookup(job.controls.settings);
  if (!override) return base;
  const other = lookup(override.value).policy;
  const policy = { ...base.policy };
  switch (override.kind) {
    case "classifier": policy.gate = { ...policy.gate, mode: other.gate.mode, classifier: other.gate.classifier }; break;
    case "role": policy.role = other.role; break;
    case "triggers": policy.thresholds = other.thresholds; policy.gate = { ...policy.gate, conditions: other.gate.conditions }; break;
    case "budgets": policy.budget = other.budget; break;
    case "follow-up": policy.followUp = other.followUp; break;
    default: throw Error("Unsupported Supervisor override");
  }
  return customSupervisorProfile(policy);
}

async function runTimeline(job: ReplayJob, limits: ReplayLimits, input: SupervisorReplayInput, profile: SupervisorProfile,
  provider: SupervisorReplayProvider | undefined): Promise<ReplayOutcome> {
  const { policy } = profile;
  const { gate } = policy;
  const cutoff = Date.parse(job.source.cutoff);
  const timeline: Step[] = [];
  const seen = new Set<string>();
  const deliveryKeys = new Set<string>();
  const cooldowns = new Map<string, number>();
  const attempts = new Map<string, number[]>();
  const followUps = new Map<string, FollowUp>();
  const questions = new Map<string, { count: number; lastAt: number }>();
  const remedies = new Map<string, Set<string>>();
  const recentReads = new RepeatedRead();
  const callArguments = new Map<string, Record<string, unknown>>();
  const toolResults = new Map<string, { revision?: string; failed: boolean }>();
  const byId = new Map(input.entries.map(entry => [entry.id, entry]));
  const eventsByAnchor = new Map(input.events.map(event => [`${event.entryId}/${event.trigger}`, event]));
  const observations = new Map<string, Candidate>();
  let clock = 0;
  let entryId = input.start;
  let waiting: SupervisorDependency | undefined;
  let turnActive = false;
  let deadline = Infinity;
  let activeRevision: string | undefined;
  let repeatedFingerprint: string | undefined;
  let analysisGap = false;
  const classifier = new SupervisorClassifier(3000, () => clock);
  const classify = provider?.classifier;
  const registry: DecisionRegistry | undefined = classify && {
    findOfType: (_type, provider, id) => `${provider}/${id}` === gate.classifier ? { provider, id } : undefined,
    classify: (model, context, options) => { limits.claim("model"); return classify(model, context, options); },
  };
  const inSelection = (id: string) => job.level === "session" || id === job.source.entryId;
  const reference = (kind: string, id: string, anchor: string, at: number): EvidenceRef => ({ kind, id,
    source: { ...job.source, entryId: anchor, cutoff: new Date(at).toISOString() } });
  const stepEvidence = (step: { entryId: string; trigger: string; at: number; evidenceEntries?: string[] }) => {
    const references = [reference("supervisor-target", step.entryId, step.entryId, step.at)];
    for (const id of step.evidenceEntries ?? []) references.push(reference("supervisor-target", id, id, step.at));
    const event = eventsByAnchor.get(`${step.entryId}/${step.trigger}`);
    if (event && event.at <= step.at) references.push(reference("supervisor-event", event.id, event.entryId, event.at));
    return references;
  };
  const add = (step: Omit<Step, "evidence">, evidence = stepEvidence(step)) => {
    timeline.push({ ...step, evidence });
  };

  async function investigate(candidate: Candidate, revision: string, next?: FollowUp) {
    const subject = input.subjects[candidate.entryId];
    if (!subject || subject.revision !== revision) return;
    const currentAttempts = (attempts.get(subject.id) ?? []).filter(at => candidate.at - at < 3_600_000);
    const step = { id: candidate.id, entryId: candidate.entryId, at: candidate.at, trigger: candidate.trigger };
    const scenario = eventScenario(next?.candidate.trigger ?? candidate.trigger);
    if (currentAttempts.length >= policy.budget.investigationsPerHour) {
      add({ ...step, kind: "investigate", reason: "Profile investigation budget exhausted" });
      return;
    }
    if (!provider || !policy.budget.modelRounds) {
      analysisGap = true;
      add({ ...step, kind: "investigate", reason: "Diagnostic inference unavailable" });
      return;
    }
    currentAttempts.push(candidate.at);
    attempts.set(subject.id, currentAttempts);
    const signal = AbortSignal.any([limits.signal, AbortSignal.timeout(policy.budget.investigationMs)]);
    const row = { evidence: candidate.evidence, trigger: candidate.trigger };
    const prompt = investigationPrompt(job.source.sessionId, subject.instruction, row, true, next?.check.question, scenario);
    const exchanges: Exchange[] = [];
    const reads = new Map<string, EvidenceRef>();
    const sessionReads = new Set<string>();
    let missingRead = false;
    let decision: Decision | undefined;
    try {
      for (let round = 0; round < policy.budget.modelRounds; round++) {
        signal.throwIfAborted();
        limits.claim("model");
        const reply = await provider.complete({ model: job.controls.model, effort: job.controls.effort, role: policy.role,
          request: prompt, exchanges: structuredClone(exchanges) }, signal);
        signal.throwIfAborted();
        if (reply.type === "answer") {
          decision = readSupervisionDecision(typeof reply.output === "string" ? reply.output : JSON.stringify(reply.output)).decision;
          break;
        }
        if (round + 1 === policy.budget.modelRounds) break;
        if (exchanges.length >= policy.budget.toolCalls || job.controls.tools.mode !== "recorded" || !recordedTools.has(reply.name) ||
            !job.controls.tools.names.includes(reply.name) || scenario === outcomeRecoveryScenario && reply.name === "supervisor_read_session" &&
            !isDeepStrictEqual(reply.arguments, { sessionId: job.source.sessionId })) {
          analysisGap = true;
          add({ ...step, kind: "investigate", reason: "Requested tool is outside the recorded investigation scope" });
          return;
        }
        limits.claim("tool", reply.name);
        const read = input.reads.find(item => item.name === reply.name && input.subjects[item.evidence.source.entryId]?.revision === revision &&
          Date.parse(item.evidence.source.cutoff) <= candidate.at && isDeepStrictEqual(item.arguments, reply.arguments));
        if (read) {
          reads.set(read.evidence.id, read.evidence);
          if (reply.name === "supervisor_read_session") sessionReads.add(read.evidence.id);
        }
        else missingRead = true;
        exchanges.push({ request: reply, result: read ? { reference: read.evidence.id, content: read.content } : { availability: "unavailable" } });
      }
    } catch {
      limits.signal.throwIfAborted();
      analysisGap = true;
      add({ ...step, kind: "investigate", reason: signal.aborted ? "Investigation time budget exhausted" : "Diagnostic inference unavailable" });
      return;
    }
    const cited = [...new Set([...(decision?.evidence ?? []), ...(decision?.followUp?.evidence ?? [])])];
    if (!decision || cited.some(id => id !== "observation" && !reads.has(id)) ||
        decision.steering && scenario === outcomeRecoveryScenario && (missingRead || decision.steering.intervention !== outcomeRecoveryScenario ||
          !decision.evidence.some(id => sessionReads.has(id))) ||
        decision.steering && (!decision.steering.intervention || !decision.evidence.some(id => reads.has(id)))) {
      analysisGap = true;
      add({ ...step, kind: "investigate", reason: "No valid diagnostic decision with scoped evidence" });
      return;
    }
    const evidence = [...stepEvidence({ ...step, evidenceEntries: candidate.evidenceEntries }), ...cited.flatMap(id => reads.get(id) ?? [])];
    analysisGap ||= missingRead;
    add({ ...step, kind: "investigate", decision, ...(missingRead && { reason: "A requested historical read was unavailable at the observation" }) }, evidence);
    const proposal = decision.steering;
    let proposed = false;
    if (proposal?.intervention && policy.scenarios.includes(proposal.intervention) && !subject.assigned &&
        (scenario === outcomeRecoveryScenario ? !next : proposal.intervention !== outcomeRecoveryScenario)) {
      const earlier = remedies.get(revision) ?? new Set();
      remedies.set(revision, earlier);
      const text = proposal.text.trim();
      if (earlier.has(text) || text === candidate.priorRemedy?.trim()) {
        add({ ...step, kind: "proposal", reason: "Repeated remedy suppressed", effect: noRecovery }, evidence);
      } else {
        earlier.add(text);
        proposed = true;
        add({ ...step, kind: "proposal", proposal: proposal.text, effect: noRecovery }, evidence);
      }
    }
    const check = decision.followUp;
    if (!check || job.level !== "session") return;
    if (proposed) {
      add({ ...step, kind: "follow-up", reason: "A check depending on proposed steering is counterfactual", effect: noRecovery }, evidence);
      return;
    }
    const key = JSON.stringify([revision, check.question.trim()]);
    if (next && key !== next.key) return;
    const prior = questions.get(key);
    if (followUps.has(key) || (prior?.count ?? 0) >= policy.followUp.perQuestion ||
        prior && candidate.at - prior.lastAt < policy.followUp.duplicateMs) return;
    followUps.set(key, { candidate, revision, key, check: { ...check, earliestAt: Math.max(candidate.at + 1, check.earliestAt) } });
    questions.set(key, { count: (prior?.count ?? 0) + 1, lastAt: candidate.at });
  }

  async function observe(candidate: Candidate, fresh = true) {
    const { id, entryId, at, trigger } = candidate;
    if (!inSelection(entryId) || seen.has(id)) return;
    seen.add(id);
    const subject = input.subjects[entryId];
    const scenario = eventScenario(trigger);
    const step = { id, entryId, at, trigger, kind: "gate" } as const;
    const scoped = !!subject && input.coverage === "observed";
    const rule = observationRule(candidate, scoped);
    if (!scoped && trigger !== "healthy-wait" || !policy.scenarios.includes(scenario) ||
        candidate.condition && !gate.conditions.includes(candidate.condition as typeof gate.conditions[number])) {
      add({ ...step, gate: { source: "Policy", mode: gate.mode, result: "suppressed", reason: !scoped && trigger !== "healthy-wait"
        ? "Historical observation coverage or subject is unknown" : "Scenario or trigger is disabled in this profile" } });
      return;
    }
    const key = JSON.stringify([subject?.revision, candidate.cooldownKey ?? trigger]);
    const mode = scenario === outcomeRecoveryScenario ? "Rule" : gate.mode;
    const decision = observationGate(rule, mode, { eligible: canClassifyObservation(trigger, rule), fresh, busy: false, at,
      prior: cooldowns.get(key), cooldownSeconds: gate.cooldownSeconds }) ?? await classifier.gate(registry, gate.mode, gate.classifier,
        candidate, rule, limits.signal, async () => async () => {});
    add({ ...step, gate: decision }, stepEvidence({ ...step, evidenceEntries: candidate.evidenceEntries }));
    if (decision.result !== "review" || !subject) return;
    cooldowns.set(key, at);
    await investigate(candidate, subject.revision);
  }

  async function advance(to: number, inclusive = true) {
    const due = (at: number) => at < to || inclusive && at === to;
    for (;;) {
      limits.signal.throwIfAborted();
      let next: FollowUp | undefined;
      for (const pending of followUps.values()) if (!next || pending.check.earliestAt < next.check.earliestAt) next = pending;
      const checkAt = next?.check.earliestAt ?? Infinity;
      if (due(deadline) && deadline <= checkAt) {
        clock = deadline;
        deadline = Infinity;
        if (!waiting) await observe({ id: `deadline:${entryId}:${clock}`, entryId, at: clock, trigger: "no-progress", condition: "no-progress",
          evidence: "No recorded progress during the active turn.", timing: "Virtual owner progress deadline.",
          ruleReview: "The owner crossed the no-progress deadline.", ruleSkip: "No authorized task instruction is available." });
      } else if (next && due(checkAt)) {
        clock = checkAt;
        followUps.delete(next.key);
        const step = { ...next.candidate, id: `${next.candidate.id}:follow-up:${checkAt}`, at: clock, entryId, trigger: "follow-up" };
        const fresh = input.subjects[entryId]?.revision === next.revision;
        add({ id: step.id, entryId, at: clock, trigger: step.trigger, kind: "follow-up",
          reason: fresh ? "Observation-only check due" : "Subject scope changed", effect: noRecovery });
        if (fresh) await investigate(step, next.revision, next);
      } else break;
    }
    clock = to;
  }

  const inputs = [
    ...input.entries.map(entry => ({ kind: "entry" as const, at: Date.parse(entry.timestamp), entry })),
    ...input.events.map(event => ({ kind: "journal" as const, at: event.at, event })),
    ...input.delivery.map(delivery => ({ kind: "delivery" as const, at: delivery.at, delivery })),
  ].sort((a, b) => a.at - b.at);
  for (const frame of inputs) {
    await advance(frame.at, false);
    if (frame.kind === "delivery") {
      const { delivery } = frame;
      if (!inSelection(delivery.entryId)) continue;
      const review = classifyDeliveryDrift({ ...delivery, asOfMs: clock, notifiedKeys: deliveryKeys });
      if (review && review.snapshot.dequeues[1].finalAttempt.candidateSha && input.coverage === "observed" && policy.scenarios.includes("delivery-drift") &&
          input.subjects[delivery.entryId]?.revision === activeRevision) {
        deliveryKeys.add(review.notificationKey);
        add({ id: review.notificationKey, at: clock, entryId: delivery.entryId, trigger: "delivery-drift", kind: "proposal",
          reason: review.timingRationale, proposal: review.draftSteering, effect: noRecovery },
        review.snapshot.dequeues.map(event => reference("delivery-observation", event.instanceId, delivery.entryId, clock)));
      }
      continue;
    }
    if (frame.kind === "journal") {
      const { event } = frame;
      const candidate = observations.get(`${event.entryId}/${event.trigger}`);
      if (candidate) continue; // Native input already reconstructed the same trigger.
      if (!inSelection(event.entryId)) continue;
      if (event.trigger === "scope-review") {
        await observe({ ...event, ruleReview: "The owner recorded a scope revision.", ruleSkip: "Scope evidence is unavailable." },
          event.outcomeRevision === activeRevision);
      } else if (event.trigger === "commit-change") {
        if (event.outcomeRevision === activeRevision && Number.isFinite(deadline)) deadline = clock + policy.thresholds.noProgressMs;
        await observe({ ...event, condition: "commit-change", ruleSkip: "A commit change is recorded as workspace progress." },
          event.outcomeRevision === activeRevision);
      } else if (event.trigger === outcomeRecoveryScenario && !policy.scenarios.includes(outcomeRecoveryScenario)) {
        continue;
      } else if (["healthy-wait", "repeated-read", "no-progress", "tool-outcome", handoffTrigger, "commitment-followup"].includes(event.trigger)) {
        // Alternate thresholds may legitimately omit a historically recorded stall.
        if (!["repeated-read", "no-progress"].includes(event.trigger)) analysisGap = true;
      } else analysisGap = true;
      continue;
    }
    const { entry } = frame;
    entryId = entry.id;
    const subject = input.subjects[entryId];
    if (subject?.revision !== activeRevision) {
      activeRevision = subject?.revision;
      waiting = undefined;
      deadline = Infinity;
      recentReads.reset();
      repeatedFingerprint = undefined;
    }
    const emit = async (candidate: Omit<Candidate, "id" | "entryId" | "at">, key?: string) => {
      const anchor = `${entryId}/${candidate.trigger}`;
      const id = key ?? anchor;
      const observation = { ...candidate, id, entryId, at: clock };
      observations.set(anchor, observation);
      await observe(observation);
    };
    if (entry.type === "custom" && entry.customType === "pi-better-harness:supervisor-commitment" && subject) {
      const data = entry.data as { id?: string; outcome?: string; status?: string; evidence?: string; action?: string; observed?: string } | undefined;
      const result = data?.evidence ? toolResults.get(data.evidence) : undefined;
      if (data?.status === "failed" && (data.outcome === subject.revision || data.outcome === subject.outcomeId) && typeof data.action === "string" &&
          result?.failed && result.revision === subject.revision) {
        const key = `commitment:${data.id}:${data.evidence}`;
        if (!seen.has(key)) {
          seen.add(key);
          await emit({ trigger: "commitment-followup", timing: "The owner recorded an attempted remedy.",
            evidence: JSON.stringify({ failedRecovery: data.action, observed: data.observed }), priorRemedy: data.action,
            ruleReview: "The attempted remedy has an observed failure.", ruleSkip: "Failed remedy evidence is unavailable." });
        }
      }
    }
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "user") {
      turnActive = true;
      deadline = clock + policy.thresholds.noProgressMs;
    }
    if (message.role === "assistant") {
      let hasToolCalls = false;
      for (const block of message.content) {
        if (block.type !== "toolCall") continue;
        hasToolCalls = true;
        callArguments.set(block.id, block.arguments);
      }
      if (message.stopReason === "aborted" || message.stopReason === "error" || !hasToolCalls) {
        turnActive = false;
        deadline = Infinity;
        const handoff = message.stopReason === "stop" && subject && policy.scenarios.includes(eventScenario(handoffTrigger))
          ? handoffEvidence({ cwd: input.workspace, sessionManager: {
            getLeafEntry: () => entry, getEntry: (id: string) => byId.get(id),
          } }, input.readAvailable) : undefined;
        if (message.stopReason === "stop" && subject?.outcomeId && !subject.assigned && policy.scenarios.includes(outcomeRecoveryScenario) &&
            !handoffAccountsForReport(handoff)) {
          const assessment = outcomeRecoveryEvidence(entry, id => byId.get(id), () => subject);
          if (assessment) await emit({ ...assessment, trigger: outcomeRecoveryScenario, timing: "Recorded terminal report.",
            evidenceEntries: [subject.outcomeId, ...assessment.identity.slice(0, 8)] },
            JSON.stringify([outcomeRecoveryScenario, subject.revision, assessment.identity]));
        }
        if (handoff) await emit({ ...handoff, timing: "Recorded terminal report.", ruleSkip: handoff.disposition,
          ...(handoff.verificationPath && { ruleReview: "A user-authorized check remains available after an unverified handoff." }) });
      }
    }
    if (message.role !== "toolResult" || message.toolName.startsWith("supervisor_")) continue;
    toolResults.set(message.toolCallId, { revision: subject?.revision, failed: message.isError });
    if (!message.isError && message.toolName === "wait_for_operations") {
      waiting = supervisorWait(message.details);
      if (waiting) {
        deadline = Infinity;
        await emit({ trigger: "healthy-wait", evidence: "The owner registered a durable wait.", timing: "Recorded wait registration.",
          ruleSkip: "A registered wait accounts for the lack of progress." });
        continue;
      }
    }
    if (!message.isError && waiting && ["acknowledge_operation_result", "bg_task_wait_cancel"].includes(message.toolName)) {
      const result = message.details as Partial<SupervisorDependency> | undefined;
      if (result?.waitId === waiting.waitId && result.generation === waiting.generation) {
        waiting = undefined;
        if (turnActive) deadline = clock + policy.thresholds.noProgressMs;
      }
    }
    if (turnActive && !message.isError && ["edit", "write", "update_todo"].includes(message.toolName)) deadline = clock + policy.thresholds.noProgressMs;
    const args = callArguments.get(message.toolCallId);
    const value = args && readFingerprint({ ...message, input: args });
    if (!value) recentReads.reset();
    if (value?.fingerprint !== repeatedFingerprint) repeatedFingerprint = undefined;
    if (!waiting && value && !repeatedFingerprint && recentReads.record(value.fingerprint, clock, policy.thresholds.repeatedReadMs) !== undefined) {
      repeatedFingerprint = value.fingerprint;
      await emit({ trigger: "repeated-read", condition: "repeated-read", cooldownKey: `read:${value.fingerprint}`,
        evidence: `Repeated successful ${value.tool} on ${value.target}.`, timing: "Recorded equivalent reads crossed the profile threshold.",
        ruleReview: "Identical successful reads crossed the stall interval.", ruleSkip: "No authorized task instruction is available." });
    }
    const condition = message.isError ? "tool-error" : "tool-success";
    if (gate.conditions.includes(condition)) await emit({ trigger: "tool-outcome", condition, cooldownKey: `${condition}:${message.toolName}`,
      evidence: `${message.toolName} ${message.isError ? "reported an error" : "completed successfully"}.`, timing: "Recorded tool result.",
      ruleSkip: message.isError ? "A tool error alone does not establish a stall." : "The tool completed successfully." });
  }
  await advance(cutoff);
  const output = timelineResult(job, profile, timeline, input.coverage) as unknown as Json;
  const evidence = timeline.flatMap(step => step.evidence);
  return input.coverage === "unknown" || analysisGap || !timeline.length
    ? { status: "partial", output, evidence, reason: "Some scoped historical observations or decisions are unavailable" }
    : { status: "completed", output, evidence };
}

export function supervisorExperimentAdapters(options: {
  scope: string; source: SupervisorReplaySource; profiles: readonly SupervisorProfile[]; provider?: SupervisorReplayProvider;
}) {
  const catalog = new Map(options.profiles.map(verifiedSupervisorProfile).map(profile => [profile.revision, profile]));
  const execution: ReplayExecutor = {
    version: "supervisor-shadow-v2",
    async execute(job, limits) {
      if (job.target !== "supervisor" || job.source.scope !== options.scope) throw Error("Supervisor replay is outside the experiment scope");
      if (job.controls.tools.mode === "isolated") throw Error("Supervisor replay supports only recorded tool evidence");
      const input = job.input as unknown as SupervisorReplayInput;
      const profile = execProfile(catalog, job);
      if (job.level !== "request") return runTimeline(job, limits, input, profile, options.provider);
      if (!input.decision || !options.provider) return { status: "unscorable", reason: "Exact decision or inference is unavailable", evidence: [] };
      limits.claim("model");
      const result = await options.provider.complete({ model: job.controls.model, effort: job.controls.effort,
        role: profile.policy.role, request: input.decision.input, exchanges: [] }, limits.signal);
      limits.signal.throwIfAborted();
      return { status: "completed", evidence: job.evidence.filter(item => item.kind === "supervisor-request"),
        output: { ...timelineResult(job, profile, [], input.coverage), decision: result } as unknown as Json };
    },
  };
  return { reconstruction: supervisorReplayReconstruction(options.scope, options.source), execution };
}
