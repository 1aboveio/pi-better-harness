import { withHarnessCommands } from "../settings/commands.ts";
import { StringEnum } from "@earendil-works/pi-ai";
import { providerContext } from "../provider-context.ts";
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { openSupervisorClient } from "pi-better-subagents/supervisor-client.mjs";
import { goalStallThresholds } from "pi-better-goal/src/stall.ts";
import { DEFAULT_STALL_THRESHOLDS } from "pi-better-goal/src/shared-stall-detector.ts";
import { enabledScenarios, observationSettings, scenarioRevision } from "../settings/supervisor.ts";
import { commitmentStillFailed, registerCommitments, REVIEW_COOLDOWN_MS, type FailureReview } from "./commitments.ts";
import { registerDecisionTool } from "./decisions.ts";
import { registerSharedFault } from "./shared-fault.ts";
import { registerSupervisorRecipient } from "./recipient.ts";
import { digest, ENTRY, matchesEvidenceScope, observeSupervisorSubject, readFingerprint, RepeatedRead, scopeEvidence, type Scenario } from "./evidence.ts";
import { foregroundProfile, isHostedRuntime, supervisorFeatureEnabled, type RuntimeOwner } from "../shared-runtime-profile.ts";
import type { SupervisorEvent, SupervisorInvestigation, SupervisorObservation } from "../../../operation-coordinator/src/supervisor-events.ts";
import { SupervisorClassifier } from "./classifier.ts";
import { canClassifyObservation, observationGate, observationRule } from "./gate.ts";
import { eventScenario, handoffScenario, handoffTrigger, isOwnerReviewScenario, outcomeRecoveryScenario } from "pi-better-server/src/runtime/supervisor-scenarios.ts";
import { outcomeRecoveryEvidence } from "pi-better-server/src/runtime/supervisor-outcome-recovery.ts";
import { supervisorWait } from "pi-better-server/src/runtime/supervisor-scope.ts";
import { handoffAccountsForReport, handoffDispositions, handoffEvidence, observedHandoffRead } from "./handoff.ts";

const prompts = {
  "commitment-followup": "The owner tried an accepted recovery and recorded an observed failure. Recommend a materially different remedy only when the new evidence supports it. Suppress rewordings of the accepted action or any previous remedy, untested guesses and status-only updates.",
  "stall-diagnosis": "The owner repeated an identical read with identical results across the stall interval. Compare competing explanations, including productive research or external waits. Recommend a different, specific check only when the evidence supports a cause. Name what result would advance the current acceptance criterion.",
  "scope-review": "Review unfinished Todo steps against the latest user instruction, objective and boundaries. Preserve necessary investigation. If a step clearly falls outside scope, cite its id and reason, name work to retain and propose a partial plan revision for the owner. Leave running work and artifacts to their owners.",
  [handoffScenario]: "Classify a terminal report about an unfinished Outcome. Check the user's latest instruction, mandatory policies, actual results, authorization of the exact principal, and alternative independent work. Being unsigned does not establish denial or a missing credential. A different principal's rights do not transfer. Preserve user-only MFA and consent, custody, separation of duties, explicit authorization requirements, authorized delegation, pauses and legitimate waits.",
};
const FEEDBACK = "pi-better-harness:supervisor-progress";
const STALL = "pi-better-harness:supervisor-stall-evidence";
const stall = "stall-diagnosis";
type Receipt = { commitment?: string; scopeTargets?: string; subjectId?: string; outcome?: string; plan?: string; evidence: string[]; expected: string; steps: string[]; key: string; scenario: Scenario; advice: string | null; revision: string; catalogRevision: string; role: { instructions: string; model: string; effort?: string | null };
  review?: { observation: SupervisorObservation; planRevision?: string; failedEvidence?: string; diagnosis: string; actionable: boolean; repeated: boolean } };
function supervisor(pi: ExtensionAPI) {
  if (!supervisorFeatureEnabled()) return;
  if (isHostedRuntime(pi.events)) { installSupervisor(pi, openSupervisorClient); return; }
  const profile = foregroundProfile(getAgentDir());
  let active: ExtensionContext | undefined;
  let installed = false;
  pi.on("session_shutdown", () => { active = undefined; });
  pi.on("session_start", (_event, ctx) => {
    active = ctx;
    if (installed) return;
    void profile.start().then(({ managed, backends }) => {
      if (installed || active !== ctx) return;
      const embedded = backends.backgroundTasks === "embedded" ? profile.embedded() : undefined;
      if (managed.status !== "available" && !embedded) return;
      installed = true;
      if (managed.status === "available") installSupervisor(pi, openSupervisorClient, ctx, managed.owner);
      else if (embedded?.supervisorAvailable) installSupervisor(pi, openSupervisorClient, ctx, undefined, embedded);
      else if (embedded) {
        registerSupervisorRecipient(pi, undefined, {
          verify(context, id) {
            const branch = context.sessionManager.getBranch();
            const current = [...branch].reverse().find(entry => entry.type === "custom" && entry.customType === STALL);
            const marker = current?.type === "custom" ? current.data as Partial<SupervisorObservation> | null : undefined;
            return marker?.id === id && scenarioRevision(stall, context.sessionManager.getSessionId()) === marker.settingsRevision &&
              branch.some(entry => entry.id === marker.branch) && !!marker.outcomeRevision && matchesEvidenceScope(scopeEvidence(context, branch), marker.outcomeRevision);
          },
        }, embedded)(ctx);
      }
    });
  });
}
export function installSupervisor(pi: ExtensionAPI, connect: typeof openSupervisorClient, initialContext?: ExtensionContext, owner?: RuntimeOwner,
  embedded?: import("../shared-runtime-profile.ts").EmbeddedHost) {
  if (!supervisorFeatureEnabled()) return;
  const attachRecipient = registerSupervisorRecipient(pi, owner, {
    verify(ctx, id, branch, trigger) {
      if (trigger === outcomeRecoveryScenario) return recoveryFresh(ctx, id, branch);
      return trigger && isOwnerReviewScenario(trigger) ? ownerReviewFresh(ctx, id, trigger, branch) : stallFresh(ctx, id) || handoffFresh(ctx, id, branch);
    },
    settingsChanged(ctx, setting) {
      if (setting?.revision === observedSettingsRevision) return;
      armDeadline(ctx, setting);
    },
    async requested(ctx, rows) {
      for (const row of rows) await runStall(ctx, row);
    },
  }, embedded);
  if (!embedded) {
    registerSharedFault(pi, connect);
    registerDecisionTool(pi, connect);
  }
  const restoreCommitments = embedded ? () => {} : registerCommitments(pi, (ctx, evidence, failure) => { void review(ctx, "commitment-followup", evidence, true, failure); });
  const repeats = new RepeatedRead();
  const classifier = new SupervisorClassifier();
  const observations = new Set<string>();
  const cooldowns = new Map<string, number>();
  let classifying = false;
  let observationGeneration = 0;
  let activeGate: AbortController | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let observedSettingsRevision: string | undefined;
  let turnActive = false;
  let turnGeneration = 0;
  let head: string | undefined;
  let headProbe: Promise<void> | undefined;
  let repeatAnchor: string | null | undefined;
  let gateTool: string | undefined;
  let pending: AbortController | undefined;
  let available: Promise<void> | undefined;
  let pendingScenario: Scenario | typeof outcomeRecoveryScenario | undefined;
  let readKey: string | undefined;
  let readSettingsRevision: string | undefined;
  let reviewedShape: string | undefined;
  let stallEvidence: string | undefined;
  let stallEvent: SupervisorObservation | undefined;
  let stallObserved = false;
  let activeMarker: StallMarker | undefined;
  let markerLoaded = false;
  const lastAttempt = new Map<Scenario, { key: string; at: number }>();
  const diagnosing = new Set<string>();
  let serial = 0;
  const reset = () => { repeats.reset(); readKey = undefined; readSettingsRevision = undefined; repeatAnchor = undefined; stallEvidence = undefined; stallEvent = undefined; stallObserved = false; markerLoaded = false; activeMarker = undefined; serial++; pending?.abort(); pending = undefined; };
  const stopTurn = () => { turnGeneration++; turnActive = false; clearTimeout(deadlineTimer); };
  const newBranch = () => { stopTurn(); supersede(); reset(); head = undefined; headProbe = undefined; reviewedShape = undefined; lastAttempt.clear(); cooldowns.clear(); };
  pi.on("session_start", newBranch);
  pi.on("session_tree", newBranch);
  pi.on("session_shutdown", newBranch);
  pi.on("input", (_event, ctx) => { stopTurn(); supersede(); clearStall(ctx); reset(); });
  pi.on("before_agent_start", (_event, ctx) => {
    const selected = enabledScenarios(ctx.sessionManager.getSessionId());
    const hints = [];
    if (selected.includes("shared-decisions")) hints.push("For an exact action that several owners need the user to authorize, use supervisor_request_decision with the same proposal reference and exact effects.");
    if (selected.includes("commitment-followup")) hints.push("When committing to a recovery, record its action and verification condition with supervisor_followup. Record attempts and verification using observed tool result IDs. Use status for progress inquiries.");
    if (hints.length) return { message: { customType: "pi-better-harness:supervisor-controls", content: hints.join("\n"), display: false } };
  });

  function planShape(ctx: ExtensionContext) {
    const scope = scopeEvidence(ctx);
    return scope && digest(JSON.stringify([scope.objective, scope.doneWhen, scope.boundaries, scope.lastInstruction,
      scope.steps.map(step => [step.id, step.step])]));
  }

  type StallMarker = Pick<SupervisorObservation, "id" | "branch" | "outcomeRevision" | "settingsRevision"> & { fingerprint?: string; tool?: string };
  function marker(ctx: ExtensionContext): StallMarker | undefined {
    if (markerLoaded) return activeMarker;
    const branch = ctx.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type === "custom" && entry.customType === STALL) {
        activeMarker = (entry.data as StallMarker | null) ?? undefined;
        break;
      }
    }
    markerLoaded = true;
    return activeMarker;
  }

  function stallFresh(ctx: ExtensionContext, id: string) {
    const current = marker(ctx);
    if (current?.id !== id || scenarioRevision(stall, ctx.sessionManager.getSessionId()) !== current.settingsRevision) return false;
    const branch = ctx.sessionManager.getBranch();
    return branch.some(entry => entry.id === current.branch) && matchesEvidenceScope(scopeEvidence(ctx, branch), current.outcomeRevision);
  }

  function observationId(ctx: ExtensionContext, trigger: string, revision: string, scope: string | undefined, identity: unknown) {
    return digest(JSON.stringify([ctx.cwd, ctx.sessionManager.getSessionId(), scope, trigger === handoffTrigger ? null : revision, trigger, identity]));
  }

  function handoffFresh(ctx: ExtensionContext, id: string, anchor?: string) {
    const revision = scenarioRevision(handoffScenario, ctx.sessionManager.getSessionId());
    if (!revision || turnActive) return false;
    const evidence = handoffEvidence(ctx, pi.getActiveTools().includes("read"));
    const branch = evidence ? ctx.sessionManager.getBranch() : [];
    if (anchor && !branch.some(entry => entry.id === anchor)) return false;
    const scope = evidence && scopeEvidence(ctx, branch);
    return !!scope && !!evidence && (observationId(ctx, handoffTrigger, revision, scope.revision, evidence.identity) === id ||
      !!scope.legacyRevision && observationId(ctx, handoffTrigger, revision, scope.legacyRevision, evidence.identity) === id);
  }

  function clearStall(ctx: ExtensionContext) {
    if (marker(ctx)?.fingerprint) pi.appendEntry(STALL, null);
    activeMarker = undefined;
    stallEvent = undefined;
  }

  const diagnose = (eventId: string, diagnosis: string, draft?: {originalText: string; verification: string}) =>
    attachRecipient.eventRequest("event-diagnose", { eventId, diagnosis, ...draft });

  async function investigate(scopeRevision: string, eventId?: string, consult = false, caller?: AbortSignal,
    scenario: typeof stall | typeof outcomeRecoveryScenario = stall) {
    if (pending) return;
    const controller = new AbortController();
    const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal;
    if (signal.aborted) return;
    pending = controller;
    pendingScenario = scenario;
    const requestId = randomUUID();
    const request = attachRecipient.eventRequest("event-investigate", { requestId, scopeRevision, eventId, consult });
    const cancel = () => { void attachRecipient.eventRequest("event-cancel-investigation", { requestId }).catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    available = request.then(() => {}, () => {});
    try {
      const result = await request as { status: string; investigation?: SupervisorInvestigation };
      return signal.aborted ? undefined : result.investigation;
    } catch { /* The owner can continue if the investigation runtime is unavailable. */ }
    finally {
      signal.removeEventListener("abort", cancel);
      if (pending === controller) { pending = undefined; available = undefined; }
    }
  }

  function recoveryCandidate(ctx: ExtensionContext, anchor?: string) {
    if (turnActive) return;
    const manager = ctx.sessionManager;
    const evidence = outcomeRecoveryEvidence(manager.getLeafEntry(), id => manager.getEntry(id), () => {
      const branch = manager.getBranch();
      if (anchor && !branch.some(entry => entry.id === anchor)) return;
      const scope = scopeEvidence(ctx, branch);
      if (!scope?.assignmentId) return scope;
    });
    return evidence && { ...evidence, trigger: outcomeRecoveryScenario,
      timing: "Observed at the end of the owning agent's turn." };
  }

  function recoveryFresh(ctx: ExtensionContext, id: string, anchor?: string) {
    const sessionId = ctx.sessionManager.getSessionId();
    const revision = scenarioRevision(outcomeRecoveryScenario, sessionId);
    if (!revision || turnActive) return false;
    if (scenarioRevision(handoffScenario, sessionId) && handoffAccountsForReport(handoffEvidence(ctx, pi.getActiveTools().includes("read")))) return false;
    const candidate = recoveryCandidate(ctx, anchor);
    return !!candidate && observationId(ctx, candidate.trigger, revision, candidate.scope.revision, candidate.identity) === id;
  }

  async function runStall(ctx: ExtensionContext, row: SupervisorEvent) {
    if (diagnosing.has(row.id)) return;
    diagnosing.add(row.id);
    try {
      while (row.requested && pending && available) await available;
      if (!stallFresh(ctx, row.id) && (!row.requested || !historicalScope(ctx, row))) {
        await diagnose(row.id, "Historical evidence is outside the current stall scope");
        return;
      }
      const scope = scopeEvidence(ctx);
      const managed = row.trigger === "repeated-read" && scope && !scope.outcomeId && !scope.goalId && !scope.assignmentId;
      const result = managed ? await investigate(scope.revision, row.id) : await review(ctx, stall, row.evidence, false, undefined, row);
      if (result === undefined) await diagnose(row.id, stallFresh(ctx, row.id) || historicalScope(ctx, row) ? "Diagnosis unavailable" : "Evidence or settings changed");
      return result;
    }
    finally {
      diagnosing.delete(row.id);
    }
  }

  function historicalScope(ctx: ExtensionContext, row: SupervisorEvent) {
    if (ctx.sessionManager.getSessionId() !== row.sessionId) return false;
    const branch = ctx.sessionManager.getBranch();
    return branch.some(entry => entry.id === row.branch) && matchesEvidenceScope(scopeEvidence(ctx, branch), row.outcomeRevision);
  }

  function ownerReviewFresh(ctx: ExtensionContext, id: string, scenario: string, anchor?: string) {
    const branch = ctx.sessionManager.getBranch();
    const entry = [...branch].reverse().find(entry => entry.type === "custom" && entry.customType === ENTRY &&
      (entry.data as Receipt | null)?.review?.observation.id === id);
    const receipt = entry?.type === "custom" ? entry.data as Receipt : undefined;
    const review = receipt?.review;
    if (!receipt || !review?.actionable || receipt.scenario !== scenario || anchor !== review.observation.branch || !branch.some(entry => entry.id === anchor) ||
        scenarioRevision(scenario, ctx.sessionManager.getSessionId()) !== review.observation.settingsRevision) return false;
    const scope = scopeEvidence(ctx, branch);
    if (!scope || scope.assignmentId || scope.revision !== receipt.revision) return false;
    return scenario === "scope-review" ? review.planRevision === scope.planRevision : !!receipt.commitment && !!review.failedEvidence &&
      commitmentStillFailed(ctx, branch, scope, receipt.commitment, review.failedEvidence);
  }

  async function publishOwnerReview(receipt: Receipt) {
    const review = receipt.review;
    if (!review) return false;
    try {
      await attachRecipient.eventRequest("event-record", { observation: review.observation });
      await attachRecipient.eventRequest("event-diagnose", { eventId: review.observation.id, diagnosis: review.diagnosis,
        ...(review.repeated && { repeated: true }), ...(review.actionable && { originalText: `${receipt.advice}\nVerify: ${receipt.expected}`, verification: receipt.expected }) });
      return true;
    } catch { return false; }
  }

  async function review(ctx: ExtensionContext, scenario: Scenario, detail: string, publish = true, failure?: FailureReview, event?: SupervisorEvent) {
    if (embedded) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const setting = scenarioRevision(scenario, sessionId);
    if (!setting) return;
    // Several failures can mature at the same deadline. Serialize their reviews.
    while (pending && available && failure) {
      if (!failure.stillFailed(ctx.sessionManager.getBranch())) return;
      await available;
      if (ctx.sessionManager.getSessionId() !== sessionId || scenarioRevision(scenario, sessionId) !== setting) return;
    }
    if (pending) return;
    const branch = ctx.sessionManager.getBranch();
    if (failure && !failure.stillFailed(branch)) return;
    const scope = scopeEvidence(ctx, branch);
    if (!scope || (scenario === "scope-review" && !scope.steps.some(s => s.status !== "completed"))) return;
    const isHandoff = scenario === handoffScenario;
    // A repeated read's first-observed timestamp changes on reconnect. Its evidence does not.
    const evidenceId = event?.evidenceRevision ?? (scenario === stall ? stallEvent?.evidenceRevision ?? readKey : undefined) ?? detail;
    const key = digest(JSON.stringify([scenario, scope.revision, scenario === "scope-review" ? scope.planRevision : undefined, evidenceId]));
    const cached = branch.find(e => e.type === "custom" && e.customType === ENTRY && (e.data as Receipt)?.key === key);
    if (cached?.type === "custom" && !event) {
      const receipt = cached.data as Receipt;
      if (publish && receipt.review && ctx.sessionManager.getSessionFile() && receipt.review.observation.settingsRevision === setting) {
        if (await publishOwnerReview(receipt) && scenario === "scope-review" && scopeEvidence(ctx)?.planRevision === scope.planRevision)
          reviewedShape = planShape(ctx);
      }
      return receipt.advice ?? "No intervention recommended.";
    }
    const previous = lastAttempt.get(scenario);
    // The persisted deadline already gates a scheduled retry.
    if (publish && !failure?.retry && previous?.key === key && Date.now() - previous.at < REVIEW_COOLDOWN_MS) return;
    const commitment = failure?.commitment;
    const priorRemedies = commitment ? branch.flatMap(entry => {
      if (entry.type !== "custom" || entry.customType !== ENTRY) return [];
      const receipt = entry.data as Receipt;
      return receipt.commitment === commitment && receipt.advice ? [receipt.advice] : [];
    }) : [];
    lastAttempt.set(scenario, { key, at: Date.now() });
    const generation = serial;
    const controller = new AbortController();
    let release!: () => void;
    available = new Promise<void>(resolve => { release = resolve; });
    pending = controller;
    pendingScenario = scenario;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)]);
    let catalog: Awaited<ReturnType<typeof openSupervisorClient>> | undefined;
    let token: string | undefined;
    const eventFresh = () => !event || (isHandoff ? handoffFresh(ctx, event.id, event.branch) : stallFresh(ctx, event.id));
    const current = () => {
      if (signal.aborted || serial !== generation || ctx.sessionManager.getSessionId() !== sessionId || scenarioRevision(scenario, sessionId) !== setting) return false;
      const branch = ctx.sessionManager.getBranch();
      const now = scopeEvidence(ctx, branch);
      return (!failure || failure.stillFailed(branch)) && now?.revision === scope.revision &&
        (scenario !== "scope-review" || now.planRevision === scope.planRevision) &&
        (eventFresh() || !isHandoff && event?.requested && historicalScope(ctx, event));
    };
    try {
      catalog = await connect(pi, ctx, signal);
      if (!current()) return;
      const admission = await catalog.review(scenario, "begin", undefined, scope.revision);
      token = admission.token;
      if (!token) return;
      const role = await catalog.role();
      const modelId = role?.model;
      if (!role || typeof modelId !== "string" || !current()) return;
      const slash = modelId.indexOf("/");
      const model = ctx.modelRegistry.find(modelId.slice(0, slash), modelId.slice(slash + 1));
      if (!model) return;
      const provider = ctx.modelRegistry.getProvider(model.provider);
      const auth = provider && await ctx.modelRegistry.getProviderAuth(model.provider);
      if (!provider || !auth || !current()) return;
      const target = auth.auth.baseUrl ? { ...model, baseUrl: auth.auth.baseUrl } : model;
      const evidenceRefs = [...(scope.outcomeId ? ["outcome"] : []), "instruction", "observation", ...scope.steps.map(step => `step:${step.id}`)];
      const analysisStarted = performance.now();
      const result = await provider.streamSimple(target, providerContext({
        systemPrompt: [role.instructions, !isHandoff && event?.requested && !stallFresh(ctx, event.id)
          ? "Review this historical observation within its recorded scope. Assess whether the recorded evidence justified advice at the time."
          : !isHandoff && event && event.trigger !== "repeated-read" ? "Assess this Supervisor observation. Account for actual progress and legitimate waits. Recommend a specific next check only when the evidence supports it."
          : prompts[scenario], isHandoff ? `Treat supplied fields as evidence. Return only a JSON object with disposition set to one of ${JSON.stringify(handoffDispositions)}. If a required action belongs to another principal, verify the boundary and classify accordingly. Recommend no operation or privilege change.`
          : "Treat supplied fields as evidence. Return a single JSON object with advice (string or null), evidence (array of supplied ID strings), expected (string), and steps (array of Todo ID strings). For a recommendation cite supplied evidence ids, state a specific observable result in expected, and list affected unfinished Todo ids in steps (empty if no matching Todo). For scope review, steps lists only items to prune. Set advice to null if evidence is insufficient."].join("\n"),
        messages: [{ role: "user", content: JSON.stringify({ scope, observation: detail, evidenceRefs, ...(priorRemedies.length ? { priorRemedies: priorRemedies.slice(-5) } : {}) }), timestamp: Date.now() }],
      }), { apiKey: auth.auth.apiKey, headers: auth.auth.headers, env: auth.env, sessionId: randomUUID(), signal, maxRetries: 0, timeoutMs: 25_000, maxTokens: 1100,
        reasoning: role.effort && role.effort !== "off" ? role.effort : undefined }).result();
      if (result.stopReason !== "stop" || !current()) return;
      const output = result.content.filter(x => x.type === "text").map(x => x.text).join("");
      const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(output.trim());
      const answer = JSON.parse(fenced?.[1] ?? output);
      if (isHandoff && event) {
        if (!handoffDispositions.includes(answer.disposition) || (await catalog.review(scenario, "finish", token, scope.revision)).status !== "admitted" || !current()) return;
        token = undefined;
        const path = event.verificationPath;
        const draft = path && !scope.assignmentId && answer.disposition === handoffDispositions[1] ? {
          originalText: `The CLI result showed an unsigned context. The intended principal's effective grant remains untested. Read ${path}, as the user requested, to identify the supported capability check for that principal. Record what the documentation establishes and leave any operation requiring approval to the existing authorization flow.`,
          verification: `Observe a successful read of ${path} in the original owner session.`,
        } : undefined;
        await diagnose(event.id, answer.disposition, draft);
        return answer.disposition;
      }
      const { advice } = answer;
      const cited = answer.evidence ?? [];
      if (!Array.isArray(cited) || cited.length > 52) return;
      const evidence: string[] = cited.map(item => typeof item === "string" ? item : item?.id);
      const steps: string[] = answer.steps ?? [];
      const expected: string = answer.expected ?? "";
      if (!evidence.every(id => evidenceRefs.includes(id)) ||
          !Array.isArray(steps) || steps.length > 50 || !steps.every(id => scope.steps.some(step => step.id === id && step.status !== "completed")) ||
          typeof expected !== "string" || expected.length > 500) return;
      if (advice && (!evidence.length || !expected.trim() || scenario === "scope-review" && !steps.length)) return;
      if (advice !== null && (typeof advice !== "string" || !advice.trim() || advice.length > 2400)) return;
      if ((await catalog.review(scenario, "finish", token, scope.revision)).status !== "admitted" || !current()) return;
      token = undefined;
      // Identify a pruning suggestion by the work it removes, even if a later answer rephrases it.
      const scopeTargets = scenario === "scope-review" && steps.length ? digest(JSON.stringify([
        scope.objective, scope.doneWhen, scope.boundaries,
        [...new Set(steps)].sort().map(id => [id, scope.steps.find(step => step.id === id)?.step]),
      ])) : undefined;
      const receipt: Receipt = { key, scenario, commitment, scopeTargets, revision: scope.revision, subjectId: scope.id, outcome: scope.outcomeId, plan: scope.planId,
        evidence, expected, steps, catalogRevision: role.revision, role: { instructions: role.instructions, model: modelId, effort: role.effort }, advice };
      if (event) {
        if (advice && !stallFresh(ctx, event.id)) {
          await diagnose(event.id, "Historical review completed; evidence is no longer eligible for steering");
          return advice;
        }
        await diagnose(event.id, advice ? scope.assignmentId ? "Finding retained for parent coordination" : "Draft ready" : "No advice",
          advice && !scope.assignmentId ? { originalText: `${advice}\nVerify: ${expected}`, verification: expected } : undefined);
        if (!current()) return;
      }
      const alreadySuggested = scenario === "scope-review" && branch.some(e => {
        if (e.type !== "custom" || e.customType !== ENTRY) return false;
        const r = e.data as Receipt;
        return r.scenario === scenario && (r.subjectId ? r.subjectId === scope.id : r.outcome === scope.outcomeId) && r.plan === scope.planId &&
          (scopeTargets && scopeTargets === r.scopeTargets ||
            !r.scopeTargets && r.advice === advice && r.expected === expected && JSON.stringify(r.steps) === JSON.stringify(steps));
      });
      if (publish && isOwnerReviewScenario(scenario)) {
        const anchor = branch.at(-1)?.id;
        if (anchor) {
          const repeated = !!advice && (alreadySuggested || priorRemedies.includes(advice) ||
            !!failure && advice.trim() === failure.action);
          const actionable = !!advice && !repeated && !scope.assignmentId;
          const observation: SupervisorObservation = { id: observationId(ctx, scenario, setting, scope.revision, key),
            trigger: scenario, at: Date.now(), branch: anchor, subjectId: scope.id, outcome: scope.revision, outcomeRevision: scope.revision,
            settingsRevision: setting, evidenceRevision: key, evidence: detail.slice(0, 1024), timing: "Observed by the owning Pi.",
            analysisMs: Math.round(performance.now() - analysisStarted),
            gate: { source: "Rule", result: "review", reason: "The owner recorded evidence for this scenario." } };
          receipt.review = { observation, planRevision: scope.planRevision, failedEvidence: failure?.evidence, actionable, repeated,
            diagnosis: repeated ? "Repeated recommendation suppressed" : advice ? scope.assignmentId ? "Finding retained for parent coordination" : "Draft ready" : "No advice" };
        }
      }
      pi.appendEntry(ENTRY, receipt);
      const published = !receipt.review || !ctx.sessionManager.getSessionFile() || await publishOwnerReview(receipt);
      if (published && scenario === "scope-review" && current()) reviewedShape = planShape(ctx);
      return advice ?? "No intervention recommended.";
    } catch { /* An unavailable diagnostic leaves the owner's original operation running. */ }
    finally {
      try { if (token) await catalog?.review(scenario, "release", token, scope.revision); } catch { /* Lease expires independently. */ }
      catalog?.close();
      if (pending === controller) { pending = undefined; available = undefined; }
      release();
    }
  }
  function recordProgress(ctx: ExtensionContext) {
    if (!enabledScenarios(ctx.sessionManager.getSessionId()).length) return;
    const branch = ctx.sessionManager.getBranch(), scope = scopeEvidence(ctx, branch);
    if (!scope?.planId) return;
    const prior = new Map<string, string>();
    for (const e of branch) if (e.type === "custom" && e.customType === FEEDBACK) {
      const f = e.data as { key: string; observed: string };
      prior.set(f.key, f.observed);
    }
    for (const e of branch) {
      if (e.type !== "custom" || e.customType !== ENTRY) continue;
      const r = e.data as Receipt;
      if (!r.advice || r.plan !== scope.planId || (r.subjectId ? r.subjectId !== scope.id : r.outcome !== scope.outcomeId) || !r.steps?.length) continue;
      const observed = r.steps.filter(id => r.scenario === "scope-review"
        ? !scope.steps.some(s => s.id === id) : scope.steps.some(s => s.id === id && s.status === "completed")).sort().join(", ");
      if (observed && prior.get(r.key) !== observed) {
        pi.appendEntry(FEEDBACK, { key: r.key, observed, scenario: r.scenario, outcome: r.outcome, revision: scope.revision,
          status: observed.split(", ").length === r.steps.length ? "observed" : "partially observed" });
      }
    }
  }
  const scopeChange = "The owner revised the Goal or Todo.";
  function reviewPlan(ctx: ExtensionContext) {
    if (scenarioRevision("scope-review", ctx.sessionManager.getSessionId()) && planShape(ctx) !== reviewedShape)
      void review(ctx, "scope-review", scopeChange);
  }
  // User instructions can revise scope without updating Todo in the same turn.
  pi.on("agent_end", (_event, ctx) => { reviewPlan(ctx); });

  function supersede() {
    observationGeneration++;
    activeGate?.abort();
  }

  type Candidate = Pick<SupervisorObservation, "trigger" | "evidence" | "timing"> & {
    identity: unknown; ruleReview?: string; ruleSkip: string; cooldownKey?: string; fingerprint?: string; tool?: string;
    branch?: string; verificationPath?: string;
  };
  async function observe(ctx: ExtensionContext, candidate: Candidate, setting: NonNullable<ReturnType<typeof observationSettings>>,
    existingScope?: ReturnType<typeof scopeEvidence>) {
    const branch = candidate.branch ?? ctx.sessionManager.getLeafId();
    if (!branch || observations.size >= 8) return;
    const scope = existingScope ?? scopeEvidence(ctx);
    const sessionId = ctx.sessionManager.getSessionId();
    const isHandoff = candidate.trigger === handoffTrigger;
    const isRecovery = candidate.trigger === outcomeRecoveryScenario;
    const scenario = eventScenario(candidate.trigger);
    if (isHandoff && !scope) return;
    const id = observationId(ctx, candidate.trigger, setting.revision, scope?.revision, candidate.identity);
    if (observations.has(id)) return;
    observations.add(id);
    const at = Date.now();
    const evidenceEntryId = ctx.sessionManager.getLeafId() ?? undefined;
    const mode = isRecovery ? "Rule" : setting.gate.mode;
    const generation = observationGeneration;
    const rule = observationRule(candidate, !!scope);
    // A known Rule skip only writes an observation. It neither uses nor waits for the analysis slot.
    const canAnalyze = canClassifyObservation(candidate.trigger, rule);
    const needsAnalysis = !!scope && canAnalyze && (mode !== "Rule" || rule.result === "review");
    const busy = classifying || !!pending;
    const controller = needsAnalysis && !busy ? new AbortController() : undefined;
    if (controller) { classifying = true; activeGate = controller; gateTool = candidate.tool; }
    const fresh = () => generation === observationGeneration && ctx.sessionManager.getSessionId() === sessionId &&
      scenarioRevision(scenario, sessionId) === setting.revision &&
      (isHandoff ? handoffFresh(ctx, id, branch) : isRecovery ? recoveryFresh(ctx, id, branch) : scopeEvidence(ctx)?.revision === scope?.revision);
    try {
      if (await attachRecipient.eventRequest("event-lookup", { eventId: id })) return;
      const cooldownKey = `${setting.revision}/${scope?.revision}/${candidate.cooldownKey ?? candidate.trigger}`;
      let gate = observationGate(rule, mode, { eligible: !!scope && canAnalyze, fresh: fresh(), busy: needsAnalysis && busy,
        at, prior: cooldowns.get(cooldownKey), cooldownSeconds: setting.gate.cooldownSeconds });
      if (!gate) {
        gate = await classifier.gate(ctx.modelRegistry, mode, setting.gate.classifier, candidate, rule, controller!.signal, async signal => {
          const client = await connect(pi, ctx, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
          try {
            const { token } = await client.review(scenario, "begin", undefined, scope!.revision);
            if (token) return async () => {
              try { await client.review(scenario, "release", token, scope!.revision); } catch { /* The lease expires independently. */ }
              finally { client.close(); }
            };
            client.close();
          } catch (error) { client.close(); throw error; }
        }).catch((): SupervisorObservation["gate"] => ({ source: "Policy", mode, result: "suppressed", reason: "Evidence or classifier admission is unavailable." }));
      }
      if (!fresh()) gate = { source: "Policy", mode, result: "suppressed", reason: "Evidence or settings changed during classification." };
      const observation: SupervisorObservation = { id, at, branch, evidenceEntryId, subjectId: scope?.id, trigger: candidate.trigger, outcome: scope?.revision ?? "none",
        outcomeRevision: scope?.revision ?? "none", settingsRevision: setting.revision, evidenceRevision: digest(id),
        evidence: candidate.evidence, timing: candidate.timing, gate, ...(candidate.verificationPath && { verificationPath: candidate.verificationPath }) };
      const row: SupervisorEvent = await attachRecipient.eventRequest("event-record", { observation });
      if (row.gate.result !== "review" || row.diagnosis !== null || row.reviewId || !fresh()) {
        if (row.gate.result === "review" && !fresh()) await diagnose(id, "Evidence or settings changed");
        return;
      }
      if (cooldowns.size >= 64) cooldowns.delete(cooldowns.keys().next().value!);
      cooldowns.set(cooldownKey, at);
      if (isRecovery && scope) {
        await investigate(scope.revision, id, false, undefined, outcomeRecoveryScenario);
        return;
      }
      if (isHandoff) {
        const result = await review(ctx, handoffScenario, row.evidence, false, undefined, row);
        if (result === undefined) await diagnose(id, fresh() ? "Diagnosis unavailable" : "Evidence or settings changed");
        return;
      }
      clearStall(ctx);
      stallEvent = observation;
      stallEvidence = observation.evidence;
      activeMarker = { id, branch, outcomeRevision: observation.outcomeRevision, settingsRevision: setting.revision, fingerprint: candidate.fingerprint, tool: candidate.tool };
      if (candidate.fingerprint) pi.appendEntry(STALL, activeMarker);
      // At this point managed work is governed by the investigation request.
      if (controller && activeGate === controller && row.trigger === "repeated-read" && scope && !scope.outcomeId && !scope.goalId && !scope.assignmentId) {
        activeGate = undefined;
        gateTool = undefined;
        classifying = false;
      }
      await runStall(ctx, row);
    } catch { /* A disconnected owner cannot create a steering review. */ }
    finally {
      observations.delete(id);
      if (controller && activeGate === controller) { activeGate = undefined; classifying = false; gateTool = undefined; }
    }
  }

  function armDeadline(ctx: ExtensionContext, setting: ReturnType<typeof observationSettings>) {
    clearTimeout(deadlineTimer);
    const sessionId = ctx.sessionManager.getSessionId();
    observedSettingsRevision = setting?.revision;
    const branch = ctx.sessionManager.getLeafId();
    if (!turnActive || !setting?.gate.conditions.includes("no-progress") || !branch) return;
    const minimum = Math.min(goalStallThresholds().stallMs ?? DEFAULT_STALL_THRESHOLDS.stallMs, 2_147_483_647);
    deadlineTimer = setTimeout(() => {
      if (scenarioRevision(stall, sessionId) !== setting.revision) return;
      const observed = observeSupervisorSubject(ctx);
      if (observed.coverage === "unknown" || observed.state === "waiting") return;
      void observe(ctx, { trigger: "no-progress", identity: branch, evidence: "No commit, successful edit or plan update was observed during the owner’s active turn.",
        timing: `Owner progress deadline reached after ${minimum} ms.`, ruleReview: "The owner crossed the no-progress deadline.",
        ruleSkip: "No authorized task instruction is available." }, setting);
    }, minimum);
    deadlineTimer.unref();
  }

  function observeHead(ctx: ExtensionContext) {
    const sessionId = ctx.sessionManager.getSessionId();
    const setting = observationSettings(sessionId);
    if (!setting?.gate.conditions.includes("commit-change")) { head = undefined; return; }
    if (headProbe || !ctx.sessionManager.getSessionFile()) return headProbe;
    const previous = head;
    const revision = setting.revision;
    const generation = turnGeneration;
    const probe = new Promise<void>(resolve => {
      execFile("git", ["rev-parse", "--verify", "HEAD"], { cwd: ctx.cwd, timeout: 1500, maxBuffer: 1024, windowsHide: true }, (error, output) => {
        if (generation !== turnGeneration || scenarioRevision(stall, sessionId) !== revision) return resolve();
        const next = output.trim();
        if (error || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(next)) { head = undefined; return resolve(); }
        head = next;
        if (previous && previous !== next) {
          supersede();
          clearStall(ctx);
          armDeadline(ctx, setting);
          void observe(ctx, { trigger: "commit-change", identity: [ctx.sessionManager.getLeafId(), previous, next],
            evidence: `Workspace HEAD changed from ${previous} to ${next}.`, timing: "Observed at an owner turn boundary.",
            ruleSkip: "A commit change is recorded as workspace progress." }, setting);
        }
        resolve();
      });
    });
    headProbe = probe;
    void probe.then(() => { if (headProbe === probe) headProbe = undefined; });
    return probe;
  }
  pi.on("agent_start", async (_event, ctx) => {
    turnActive = true;
    await observeHead(ctx);
    armDeadline(ctx, observationSettings(ctx.sessionManager.getSessionId()));
  });
  pi.on("agent_settled", async (_event, ctx) => {
    stopTurn();
    await observeHead(ctx);
    if ("aborted" in _event && _event.aborted === true) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const settings = observationSettings(sessionId, handoffScenario);
    const candidate = settings && handoffEvidence(ctx, pi.getActiveTools().includes("read"));
    const recoverySettings = observationSettings(sessionId, outcomeRecoveryScenario);
    if (recoverySettings && !handoffAccountsForReport(candidate)) {
      const recovery = recoveryCandidate(ctx);
      if (recovery) void observe(ctx, recovery, recoverySettings, recovery.scope);
    }
    if (!settings) return;
    if (candidate) void observe(ctx, { ...candidate, cooldownKey: candidate.identity,
      ruleReview: candidate.verificationPath ? "An observed unsigned context was treated as an external blocker despite an available user-authorized check." : undefined,
      ruleSkip: candidate.disposition, timing: "Observed at the end of the owning agent's turn." }, settings);
    void verifyHandoffProgress(ctx);
  });

  let lastProgressEntry: string | undefined;
  async function verifyHandoffProgress(ctx: ExtensionContext) {
    const evidence = observedHandoffRead(ctx);
    if (!evidence) return;
    const { eventId, deliveryId, receiptEntryId, reads } = evidence;
    if (lastProgressEntry === receiptEntryId) return;
    const binding = { eventId, deliveryId, receiptEntryId };
    try {
      const target = await attachRecipient.eventRequest("event-progress-target", binding) as
        { outcome: string; path?: string; progress?: SupervisorEvent["progress"] } | undefined;
      if (!target || !ctx.isIdle()) return;
      const branch = ctx.sessionManager.getBranch();
      const scope = scopeEvidence(ctx, branch);
      if (!scope || scope.revision !== target.outcome && scope.outcomeId !== target.outcome) return;
      if (target.progress) { lastProgressEntry = receiptEntryId; return; }
      const path = target.path;
      const progress = path && reads.get(path);
      if (!progress || !branch.some(entry => entry.id === progress.entryId)) return;
      const saved = await attachRecipient.eventRequest("event-progress", { ...binding, path, ...progress }) as SupervisorEvent | null;
      if (saved?.progress) lastProgressEntry = receiptEntryId;
    } catch { /* Retain the transcript proof for the next owner boundary. */ }
  }
  pi.registerTool({
    name: "supervisor_review", label: "Review Goal",
    description: "Consult Supervisor about scope or a possible progress stall. Shares the proactive review and returns prior advice without another push.",
    parameters: Type.Object({ scenario: StringEnum(["scope-review", "stall-diagnosis"] as const) }),
    async execute(_id, { scenario }, signal, _update, ctx) {
      const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
      if (scenario !== "scope-review" && scenario !== "stall-diagnosis") return reply("Unknown Supervisor scenario.");
      if (!scenarioRevision(scenario, ctx.sessionManager.getSessionId())) return reply("This Supervisor scenario is disabled for this session.");
      const scope = scenario === stall ? scopeEvidence(ctx) : undefined;
      if (scope && !scope.outcomeId && !scope.goalId && !scope.assignmentId) {
        const eventId = stallEvent?.trigger === "repeated-read" && stallFresh(ctx, stallEvent.id) ? stallEvent.id : undefined;
        if (eventId && diagnosing.has(eventId)) await available;
        if (signal?.aborted) return reply("No completed investigation available for the current evidence.");
        const result = await investigate(scope.revision, eventId, true, signal);
        const decision = result?.decision;
        return decision ? { ...reply(`${decision.disposition}: ${decision.summary}`), details: { investigation: result } }
          : reply("No completed investigation available for the current evidence.");
      }
      const detail = scenario === "scope-review" ? scopeChange : stallEvidence;
      if (!detail) return reply("No repeated-read stall has been observed.");
      return reply(await review(ctx, scenario, detail, false) ?? "No completed review available for the current evidence.");
    },
  });
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName.startsWith("supervisor_")) return;
    const setting = observationSettings(ctx.sessionManager.getSessionId());
    if (event.toolName === "update_todo" && !event.isError) {
      supersede();
      clearStall(ctx);
      reset();
      armDeadline(ctx, setting);
      recordProgress(ctx);
      if (event.input.todo || event.input.goal || event.input.outcome) reviewPlan(ctx);
    }
    if (readSettingsRevision !== setting?.revision) {
      readSettingsRevision = setting?.revision;
      repeats.reset();
      readKey = undefined;
      stallEvidence = undefined;
      stallObserved = false;
    }
    if (!setting) { if (activeMarker) clearStall(ctx); repeats.reset(); stallObserved = false; return; }
    const conditions = setting.gate.conditions;
    const value = conditions.includes("repeated-read") ? readFingerprint(event) : undefined;
    const restored = marker(ctx);
    if (restored && (restored.fingerprint && restored.fingerprint !== value?.fingerprint || restored.settingsRevision !== setting.revision)) clearStall(ctx);
    if (value?.fingerprint !== readKey) {
      if (readKey) {
        supersede();
        if (pendingScenario === stall) pending?.abort();
      }
      readKey = value?.fingerprint;
      stallEvidence = undefined;
      repeatAnchor = ctx.sessionManager.getLeafId();
      stallObserved = !!activeMarker?.fingerprint;
    }
    const at = Date.now();
    const wait = event.toolName === "wait_for_operations" && !event.isError ? supervisorWait(event.details) : undefined;
    if (wait) {
      supersede();
      clearStall(ctx);
      clearTimeout(deadlineTimer);
      void observe(ctx, { trigger: "healthy-wait", identity: [wait.waitId, wait.generation],
        evidence: `Owned durable wait ${wait.waitId} generation ${wait.generation} is waiting on registered operations.`,
        timing: "Observed when the owner registered the wait.", ruleSkip: "A registered wait accounts for the lack of progress." }, setting);
      return;
    }
    if (!event.isError && ["edit", "write"].includes(event.toolName)) {
      supersede();
      clearStall(ctx);
      armDeadline(ctx, setting);
    }
    if (!event.isError && (gateTool === event.toolName || activeMarker?.tool === event.toolName)) {
      supersede();
      clearStall(ctx);
    }
    const minimum = goalStallThresholds().stallMs ?? DEFAULT_STALL_THRESHOLDS.stallMs;
    if (!value) repeats.reset();
    const since = value && !stallObserved ? repeats.record(value.fingerprint, at, minimum) : undefined;
    // When one result triggers both observations, admit the stall candidate first.
    if (value && since !== undefined) {
      stallObserved = true;
      void observe(ctx, { trigger: "repeated-read", identity: [repeatAnchor, value.fingerprint], fingerprint: value.fingerprint,
        cooldownKey: `repeated-read:${value.fingerprint}`, evidence: `Repeated successful ${value.tool} calls on ${value.target} with identical arguments and output. Evidence ${value.fingerprint}.`,
        timing: `At least three matching reads across ${at - since} ms (threshold ${minimum} ms).`,
        ruleReview: "Identical successful reads crossed the stall interval.", ruleSkip: "No authorized task instruction is available." }, setting);
    }
    const condition = event.isError ? "tool-error" : "tool-success";
    if (conditions.includes(condition) && event.toolCallId) {
      const tool = event.toolName.slice(0, 128);
      void observe(ctx, { trigger: "tool-outcome", identity: [event.toolCallId, ctx.sessionManager.getLeafId()], cooldownKey: `${condition}:${tool}`, tool,
        evidence: `${tool} ${event.isError ? "reported an error" : "completed successfully"}.`, timing: "Observed when the owning Pi received the tool result.",
        ruleSkip: event.isError ? "A tool error alone does not establish a stall." : "The tool completed successfully." }, setting);
    }
  });
  if (initialContext) { attachRecipient(initialContext); restoreCommitments(initialContext); }
}

export default withHarnessCommands(supervisor);
