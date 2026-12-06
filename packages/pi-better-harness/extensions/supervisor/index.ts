import { withHarnessCommands } from "../settings/commands.ts";
import { StringEnum } from "@earendil-works/pi-ai";
import { providerContext } from "../provider-context.ts";
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { openSupervisorClient } from "pi-better-subagents/supervisor-client.mjs";
import { goalStallThresholds } from "pi-better-goal/src/stall.ts";
import { DEFAULT_STALL_THRESHOLDS } from "pi-better-goal/src/shared-stall-detector.ts";
import { enabledScenarios, scenarioRevision } from "../settings/supervisor.ts";
import { commitmentHistory, registerCommitments, REVIEW_COOLDOWN_MS, type FailureReview } from "./commitments.ts";
import { registerDecisionTool } from "./decisions.ts";
import { registerSharedFault } from "./shared-fault.ts";
import { registerDeliveryProgress } from "./delivery-progress.ts";
import { registerSupervisorRecipient } from "./recipient.ts";
import { digest, ENTRY, readFingerprint, RepeatedRead, scopeEvidence, type Scenario } from "./evidence.ts";
import { foregroundProfile, isHostedRuntime, managedUnavailable, type RuntimeOwner } from "../shared-runtime-profile.ts";
import type { SupervisorEvent, SupervisorObservation } from "../../../operation-coordinator/src/supervisor-events.ts";

const prompts = {
  "commitment-followup": "The owner tried an accepted recovery and recorded an observed failure. Recommend a materially different remedy only when the new evidence supports it. Suppress rewordings of the accepted action or any previous remedy, untested guesses and status-only updates.",
  "stall-diagnosis": "The owner repeated an identical read with identical results across the stall interval. Compare competing explanations, including productive research or external waits. Recommend a different, specific check only when the evidence supports a cause. Name what result would advance the current acceptance criterion.",
  "scope-review": "Review unfinished Todo steps against the latest user instruction, objective and boundaries. Preserve necessary investigation. If a step clearly falls outside scope, cite its id and reason, name work to retain and propose a partial plan revision for the owner. Leave running work and artifacts to their owners.",
};
const FEEDBACK = "pi-better-harness:supervisor-progress";
const STALL = "pi-better-harness:supervisor-stall-evidence";
const stall = "stall-diagnosis";
type Receipt = { commitment?: string; scopeTargets?: string; outcome: string; plan?: string; evidence: string[]; expected: string; steps: string[]; key: string; scenario: Scenario; advice: string | null; revision: string; catalogRevision: string; role: { instructions: string; model: string; effort?: string | null } };
function supervisor(pi: ExtensionAPI) {
  if (isHostedRuntime(pi.events)) { installSupervisor(pi, openSupervisorClient); return; }
  const profile = foregroundProfile(getAgentDir());
  const unavailable = () => managedUnavailable(profile.snapshot().managed).message;
  type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
  const commands = new Map<string, Command>();
  const api: ExtensionAPI = Object.create(pi);
  api.registerCommand = (name, command) => {
    if (!commands.has(name)) pi.registerCommand(name, { ...command, handler: (args, ctx) => commands.get(name)!.handler(args, ctx) });
    commands.set(name, command);
  };
  api.registerCommand("supervisor-followup", {
    description: "Inspect recorded recovery commitments",
    handler: async (args, ctx) => ctx.ui.notify(args.trim() ? unavailable() : commitmentHistory(ctx), args.trim() ? "warning" : "info"),
  });
  registerDeliveryProgress(api, unavailable);
  let active: ExtensionContext | undefined;
  let installed = false;
  pi.on("session_shutdown", () => { active = undefined; });
  pi.on("session_start", (_event, ctx) => {
    active = ctx;
    if (installed) return;
    void profile.start().then(({ managed }) => {
      if (installed || active !== ctx || managed.status !== "available") return;
      installed = true;
      installSupervisor(api, openSupervisorClient, ctx, managed.owner);
    });
  });
}
export function installSupervisor(pi: ExtensionAPI, connect: typeof openSupervisorClient, initialContext?: ExtensionContext, owner?: RuntimeOwner) {
  const attachRecipient = registerSupervisorRecipient(pi, owner, {
    verify: stallFresh,
    async requested(ctx, rows) {
      for (const row of rows) await runStall(ctx, row);
    },
  });
  registerDeliveryProgress(pi);
  registerSharedFault(pi, connect);
  registerDecisionTool(pi, connect);
  const restoreCommitments = registerCommitments(pi, (ctx, evidence, failure) => { void review(ctx, "commitment-followup", evidence, true, failure); });
  if (initialContext) { attachRecipient(initialContext); restoreCommitments(initialContext); }
  const repeats = new RepeatedRead();
  let pending: AbortController | undefined;
  let available: Promise<void> | undefined;
  let pendingScenario: Scenario | undefined;
  let readKey: string | undefined;
  let reviewedShape: string | undefined;
  let stallEvidence: string | undefined;
  let stallEvent: SupervisorObservation | undefined;
  let stallObserved = false;
  let activeMarker: StallMarker | undefined;
  let markerLoaded = false;
  const lastAttempt = new Map<Scenario, { key: string; at: number }>();
  const diagnosing = new Set<string>();
  let serial = 0;
  const reset = () => { repeats.reset(); readKey = undefined; stallEvidence = undefined; stallEvent = undefined; stallObserved = false; markerLoaded = false; activeMarker = undefined; serial++; pending?.abort(); pending = undefined; };
  const newBranch = () => { reset(); reviewedShape = undefined; lastAttempt.clear(); };
  pi.on("session_start", newBranch);
  pi.on("session_tree", newBranch);
  pi.on("session_shutdown", reset);
  pi.on("input", (_event, ctx) => { clearStall(ctx); reset(); });
  pi.on("before_agent_start", () => {
    const selected = enabledScenarios();
    const hints = [];
    if (selected.includes("shared-decisions")) hints.push("For an exact action that several owners need the user to authorize, use supervisor_request_decision with the same proposal reference and exact effects.");
    if (selected.includes("commitment-followup")) hints.push("When committing to a recovery, record its action and verification condition with supervisor_followup. Record attempts and verification using observed tool result IDs. Use status for progress inquiries.");
    if (hints.length) return { message: { customType: "pi-better-harness:supervisor-controls", content: hints.join("\n"), display: false } };
  });

  function planShape(ctx: ExtensionContext) {
    const scope = scopeEvidence(ctx.sessionManager.getBranch());
    return scope && digest(JSON.stringify([scope.objective, scope.doneWhen, scope.boundaries, scope.lastInstruction,
      scope.steps.map(step => [step.id, step.step])]));
  }

  type StallMarker = Pick<SupervisorObservation, "id" | "branch" | "outcomeRevision" | "settingsRevision"> & { fingerprint: string };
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
    if (current?.id !== id || scenarioRevision(stall) !== current.settingsRevision) return false;
    const branch = ctx.sessionManager.getBranch();
    return branch.some(entry => entry.id === current.branch) && scopeEvidence(branch)?.revision === current.outcomeRevision;
  }

  function clearStall(ctx: ExtensionContext) {
    if (marker(ctx)) pi.appendEntry(STALL, null);
    activeMarker = undefined;
    stallEvent = undefined;
  }

  const diagnose = (eventId: string, diagnosis: string, draft?: {originalText: string; verification: string}) =>
    attachRecipient.eventRequest("event-diagnose", { eventId, diagnosis, ...draft });

  async function runStall(ctx: ExtensionContext, row: SupervisorEvent) {
    if (diagnosing.has(row.id)) return;
    diagnosing.add(row.id);
    try {
      while (row.requested && pending && available) await available;
      if (!stallFresh(ctx, row.id) && (!row.requested || !historicalScope(ctx, row))) {
        await diagnose(row.id, "Historical evidence is outside the current stall scope");
        return;
      }
      const result = await review(ctx, stall, row.evidence, false, undefined, row);
      if (result === undefined) await diagnose(row.id, stallFresh(ctx, row.id) || historicalScope(ctx, row) ? "Diagnosis unavailable" : "Evidence or settings changed");
      return result;
    }
    finally {
      diagnosing.delete(row.id);
    }
  }

  function historicalScope(ctx: ExtensionContext, row: SupervisorEvent) {
    if (ctx.sessionManager.getSessionId() !== row.sessionId || scenarioRevision(stall) !== row.settingsRevision) return false;
    const branch = ctx.sessionManager.getBranch();
    return branch.some(entry => entry.id === row.branch) && scopeEvidence(branch)?.revision === row.outcomeRevision;
  }

  async function review(ctx: ExtensionContext, scenario: Scenario, detail: string, publish = true, failure?: FailureReview, event?: SupervisorEvent) {
    const setting = scenarioRevision(scenario);
    if (!setting) return;
    // Several failures can mature at the same deadline. Serialize their reviews.
    while (pending && available && failure) {
      if (!failure.stillFailed(ctx.sessionManager.getBranch())) return;
      await available;
      if (scenarioRevision(scenario) !== setting) return;
    }
    if (pending) return;
    const branch = ctx.sessionManager.getBranch();
    if (failure && !failure.stillFailed(branch)) return;
    const scope = scopeEvidence(branch);
    if (!scope || (scenario === "scope-review" && !scope.steps.some(s => s.status !== "completed"))) return;
    // A repeated read's first-observed timestamp changes on reconnect. Its evidence does not.
    const observationId = scenario === stall ? event?.evidenceRevision ?? stallEvent?.evidenceRevision ?? readKey ?? detail : detail;
    const key = digest(JSON.stringify([scenario, scope.revision, observationId]));
    const cached = branch.find(e => e.type === "custom" && e.customType === ENTRY && (e.data as Receipt)?.key === key);
    if (cached?.type === "custom" && !event) return (cached.data as Receipt).advice ?? "No intervention recommended.";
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
    const sessionId = ctx.sessionManager.getSessionId();
    const controller = new AbortController();
    let release!: () => void;
    available = new Promise<void>(resolve => { release = resolve; });
    pending = controller;
    pendingScenario = scenario;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)]);
    let catalog: Awaited<ReturnType<typeof openSupervisorClient>> | undefined;
    let token: string | undefined;
    const current = () => {
      if (signal.aborted || serial !== generation || ctx.sessionManager.getSessionId() !== sessionId || scenarioRevision(scenario) !== setting) return false;
      const branch = ctx.sessionManager.getBranch();
      return (!failure || failure.stillFailed(branch)) && scopeEvidence(branch)?.revision === scope.revision &&
        (!event || stallFresh(ctx, event.id) || event.requested && historicalScope(ctx, event));
    };
    try {
      catalog = await connect(pi, ctx, signal);
      if (!current()) return;
      const admission = await catalog.review(scenario, "begin");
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
      const evidenceRefs = ["outcome", "observation", ...scope.steps.map(step => `step:${step.id}`)];
      const result = await provider.streamSimple(target, providerContext({
        systemPrompt: [role.instructions, event?.requested && !stallFresh(ctx, event.id)
          ? "Review this historical observation within its recorded scope. Assess whether the recorded evidence justified stall advice at the time."
          : prompts[scenario], "Treat supplied fields as evidence. Return a single JSON object with advice (string or null), evidence (array of supplied ID strings), expected (string), and steps (array of Todo ID strings). For a recommendation cite supplied evidence ids, state a specific observable result in expected, and list affected unfinished Todo ids in steps (empty if no matching Todo). For scope review, steps lists only items to prune. Set advice to null if evidence is insufficient."].join("\n"),
        messages: [{ role: "user", content: JSON.stringify({ scope, observation: detail, evidenceRefs, ...(priorRemedies.length ? { priorRemedies: priorRemedies.slice(-5) } : {}) }), timestamp: Date.now() }],
      }), { apiKey: auth.auth.apiKey, headers: auth.auth.headers, env: auth.env, sessionId: randomUUID(), signal, maxRetries: 0, timeoutMs: 25_000, maxTokens: 1100,
        reasoning: role.effort && role.effort !== "off" ? role.effort : undefined }).result();
      if (result.stopReason !== "stop" || !current()) return;
      const output = result.content.filter(x => x.type === "text").map(x => x.text).join("");
      const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(output.trim());
      const answer = JSON.parse(fenced?.[1] ?? output);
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
      if ((await catalog.review(scenario, "finish", token)).status !== "admitted" || !current()) return;
      token = undefined;
      // Identify a pruning suggestion by the work it removes, even if a later answer rephrases it.
      const scopeTargets = scenario === "scope-review" && steps.length ? digest(JSON.stringify([
        scope.objective, scope.doneWhen, scope.boundaries,
        [...new Set(steps)].sort().map(id => [id, scope.steps.find(step => step.id === id)?.step]),
      ])) : undefined;
      const receipt: Receipt = { key, scenario, commitment, scopeTargets, revision: scope.revision, outcome: scope.outcomeId, plan: scope.planId,
        evidence, expected, steps, catalogRevision: role.revision, role: { instructions: role.instructions, model: modelId, effort: role.effort }, advice };
      if (event) {
        if (advice && !stallFresh(ctx, event.id)) {
          await diagnose(event.id, "Historical review completed; evidence is no longer eligible for steering");
          return advice;
        }
        await diagnose(event.id, advice ? "Draft ready" : "No advice", advice ? { originalText: `${advice}\nVerify: ${expected}`, verification: expected } : undefined);
        if (!current()) return;
      }
      pi.appendEntry(ENTRY, receipt);
      if (scenario === "scope-review") reviewedShape = planShape(ctx);
      const alreadySuggested = scenario === "scope-review" && branch.some(e => {
        if (e.type !== "custom" || e.customType !== ENTRY) return false;
        const r = e.data as Receipt;
        return r.scenario === scenario && r.outcome === scope.outcomeId && r.plan === scope.planId &&
          (scopeTargets && scopeTargets === r.scopeTargets ||
            !r.scopeTargets && r.advice === advice && r.expected === expected && JSON.stringify(r.steps) === JSON.stringify(steps));
      });
      if (advice && publish && scenario !== stall && !alreadySuggested && !priorRemedies.includes(advice)) pi.sendMessage({ customType: ENTRY, content: `${advice}\nVerify: ${expected}`, details: { evidence, key }, display: true }, { deliverAs: "steer", triggerTurn: false });
      return advice ?? "No intervention recommended.";
    } catch { /* An unavailable diagnostic leaves the owner's original operation running. */ }
    finally {
      try { if (token) await catalog?.review(scenario, "release", token); } catch { /* Lease expires independently. */ }
      catalog?.close();
      if (pending === controller) { pending = undefined; available = undefined; }
      release();
    }
  }
  function recordProgress(ctx: ExtensionContext) {
    if (!enabledScenarios().length) return;
    const branch = ctx.sessionManager.getBranch(), scope = scopeEvidence(branch);
    if (!scope?.planId) return;
    const prior = new Map<string, string>();
    for (const e of branch) if (e.type === "custom" && e.customType === FEEDBACK) {
      const f = e.data as { key: string; observed: string };
      prior.set(f.key, f.observed);
    }
    for (const e of branch) {
      if (e.type !== "custom" || e.customType !== ENTRY) continue;
      const r = e.data as Receipt;
      if (!r.advice || r.plan !== scope.planId || r.outcome !== scope.outcomeId || !r.steps?.length) continue;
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
    if (enabledScenarios().includes("scope-review") && planShape(ctx) !== reviewedShape)
      void review(ctx, "scope-review", scopeChange);
  }
  // User instructions can revise scope without updating Todo in the same turn.
  pi.on("agent_end", (_event, ctx) => { reviewPlan(ctx); });
  pi.registerTool({
    name: "supervisor_review", label: "Review Goal",
    description: "Consult Supervisor about scope or a possible progress stall. Shares the proactive review and returns prior advice without another push.",
    parameters: Type.Object({ scenario: StringEnum(["scope-review", "stall-diagnosis"] as const) }),
    async execute(_id, { scenario }, _signal, _update, ctx) {
      const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
      if (scenario !== "scope-review" && scenario !== "stall-diagnosis") return reply("Unknown Supervisor scenario.");
      if (!enabledScenarios().includes(scenario)) return reply("This Supervisor scenario is disabled.");
      const detail = scenario === "scope-review" ? scopeChange : stallEvidence;
      if (!detail) return reply("No repeated-read stall has been observed.");
      return reply(await review(ctx, scenario, detail, false) ?? "No completed review available for the current evidence.");
    },
  });
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName.startsWith("supervisor_")) return;
    if (event.toolName === "update_todo" && !event.isError) {
      clearStall(ctx);
      reset();
      recordProgress(ctx);
      if (event.input.todo || event.input.goal || event.input.outcome) reviewPlan(ctx);
      return;
    }
    const settingsRevision = scenarioRevision(stall);
    if (!settingsRevision) { if (activeMarker) clearStall(ctx); repeats.reset(); stallObserved = false; return; }
    const value = readFingerprint(event);
    const restored = marker(ctx);
    if (restored && (restored.fingerprint !== value?.fingerprint || restored.settingsRevision !== settingsRevision)) clearStall(ctx);
    if (value?.fingerprint !== readKey) {
      if (pendingScenario === stall) pending?.abort();
      readKey = value?.fingerprint;
      stallEvidence = undefined;
      stallObserved = !!activeMarker;
    }
    const at = Date.now();
    const wait = event.toolName === "wait_for_operations" && !event.isError ? event.details as { waitId?: string; generation?: number; phase?: string; ownerKind?: string; settled?: boolean } : undefined;
    const healthy = wait?.ownerKind === "parent-session" && wait.phase === "waiting" && wait.settled === false && typeof wait.waitId === "string";
    const minimum = goalStallThresholds().stallMs ?? DEFAULT_STALL_THRESHOLDS.stallMs;
    if (!value) repeats.reset();
    const since = value && !stallObserved ? repeats.record(value.fingerprint, at, minimum) : undefined;
    if (!healthy && since === undefined) return;

    const branch = ctx.sessionManager.getLeafId();
    if (!branch) return;
    const scope = scopeEvidence(ctx.sessionManager.getBranch());
    const evidence = healthy ? `Owned durable wait ${wait.waitId?.slice(0, 128)} generation ${wait.generation} is waiting on registered operations.` :
      `Repeated successful ${value!.tool} calls on ${value!.target} since ${new Date(since!).toISOString()} with identical arguments and output. Evidence ${value!.fingerprint}.`;
    const cooldown = lastAttempt.get(stall);
    const signature = digest(JSON.stringify([scope?.revision, value?.fingerprint, settingsRevision]));
    const suppressed = !healthy && cooldown?.key === signature && at - cooldown.at < REVIEW_COOLDOWN_MS;
    const gate: SupervisorObservation["gate"] = healthy ? { source: "Rule", result: "skip", reason: "A registered wait accounts for the lack of progress." } :
      !scope ? { source: "Rule", result: "skip", reason: "No active Outcome is available." } :
      suppressed ? { source: "Rule", result: "suppressed", reason: "This evidence is within the review cooldown." } :
      { source: "Rule", result: "review", reason: "Identical successful reads crossed the stall interval." };
    const id = healthy ? digest(JSON.stringify([ctx.sessionManager.getSessionId(), wait.waitId, wait.generation])) : randomUUID();
    const observation: SupervisorObservation = { id, at, branch, trigger: healthy ? "healthy-wait" : "repeated-read", outcome: scope?.outcomeId ?? "none",
      outcomeRevision: scope?.revision ?? "none", settingsRevision, evidenceRevision: digest(JSON.stringify([id, value?.fingerprint])),
      evidence, gate, timing: healthy ? "Observed when the owner registered the wait." : `At least three matching reads across ${at - since!} ms (threshold ${minimum} ms).` };
    if (!healthy) stallObserved = true;
    if (gate.result === "review" && value) {
      stallEvent = observation;
      stallEvidence = evidence;
      activeMarker = { id, branch, outcomeRevision: observation.outcomeRevision, settingsRevision, fingerprint: value.fingerprint };
      pi.appendEntry(STALL, activeMarker);
    }
    void attachRecipient.eventRequest("event-record", { observation }).then(async (row: SupervisorEvent) => {
      if (gate.result !== "review") return;
      const analysis = runStall(ctx, row);
      lastAttempt.set(stall, { key: signature, at });
      await analysis;
    }).catch(() => { if (!healthy && stallEvent?.id === id) stallObserved = false; });
  });
}

export default withHarnessCommands(supervisor);
