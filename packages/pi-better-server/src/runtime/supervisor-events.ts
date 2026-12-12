import type { SupervisorEvent, SupervisorEvents, SupervisorEventFilters, SupervisorObservation } from "../../../operation-coordinator/src/supervisor-events.ts";
import type { SupervisorReviewRecord } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import { readSupervisorSettings, reviewRevision } from "./supervisor-admission.ts";
import type { SupervisorRecipientRuntime } from "./supervisor-recipient.ts";
import { eventScenario, isEventScenario, isOwnerReviewScenario, handoffTrigger, outcomeRecoveryScenario } from "./supervisor-scenarios.ts";
import { unknownSupervisorObservation } from "./supervisor-scope.ts";

const triggers = ["healthy-wait", "repeated-read", "commit-change", "tool-outcome", "no-progress", handoffTrigger, "scope-review", "commitment-followup", outcomeRecoveryScenario];
function text(value: unknown, name: string, max = 256) {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`Invalid ${name}.`);
  return value;
}

function cursor(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid Supervisor cursor.");
  return value;
}

function observation(value: unknown): SupervisorObservation {
  if (!value || typeof value !== "object") throw new Error("Invalid Supervisor observation.");
  const row = value as Partial<SupervisorObservation>;
  const gate = row.gate;
  const trigger = row.trigger;
  if (!gate || !trigger || !triggers.includes(trigger) || typeof gate.source !== "string" || !/^(Rule|Policy|Pi classifier|[\w.-]+\/[\w.\-/:@]+)$/.test(gate.source) ||
      !["skip", "review", "suppressed", "failure"].includes(gate.result) ||
      typeof row.at !== "number" || !Number.isSafeInteger(row.at) || row.at < 0) throw new Error("Invalid Supervisor observation.");
  if (gate.mode !== undefined && !["Auto", "Decision", "Rule"].includes(gate.mode)) throw new Error("Invalid Supervisor gate mode.");
  const circuit = gate.circuit;
  if (circuit && (circuit.state !== "closed" && (circuit.state !== "open" || !Number.isSafeInteger(circuit.until) || circuit.until < 0)))
    throw new Error("Invalid Supervisor circuit state.");
  const verificationPath = row.verificationPath;
  if (verificationPath !== undefined && (typeof verificationPath !== "string" || trigger !== handoffTrigger || !/^[\w.-][\w./-]{0,156}\.md$/i.test(verificationPath) ||
      verificationPath.split("/").some(part => !part || part === "." || part === ".."))) throw new Error("Invalid Supervisor verification path.");
  if (row.subjectId !== undefined && !/^[a-f0-9]{64}$/.test(row.subjectId)) throw new Error("Invalid Supervisor subject ID.");
  return { id: text(row.id, "event ID"), trigger, at: row.at, branch: text(row.branch, "branch"),
    ...(row.evidenceEntryId !== undefined && { evidenceEntryId: text(row.evidenceEntryId, "evidence entry ID") }),
    subjectId: row.subjectId,
    outcome: text(row.outcome, "Outcome"), outcomeRevision: text(row.outcomeRevision, "Outcome revision"),
    evidenceRevision: text(row.evidenceRevision, "evidence revision"), settingsRevision: text(row.settingsRevision, "settings revision"),
    evidence: text(row.evidence, "evidence", 1024), timing: text(row.timing, "timing", 500), ...(verificationPath && { verificationPath }),
    ...(isOwnerReviewScenario(trigger) && typeof row.analysisMs === "number" && Number.isSafeInteger(row.analysisMs) && row.analysisMs >= 0 && row.analysisMs <= 35_000 && { analysisMs: row.analysisMs }),
    gate: { source: text(gate.source, "gate source", 200), result: gate.result, reason: text(gate.reason, "gate rationale", 500),
      mode: gate.mode, failure: gate.failure === undefined ? undefined : text(gate.failure, "classifier failure", 200),
      circuit: circuit?.state === "open" ? { state: "open", until: circuit.until } : circuit && { state: "closed" } } };
}

export function supervisorEventRuntime(root: string, journal: SupervisorEvents, recipients: SupervisorRecipientRuntime,
    review: (id: string) => SupervisorReviewRecord | null, allowed: (id: string) => boolean,
    recovery: (event: SupervisorEvent) => Promise<unknown>) {
  const setting = (sessionId: string, trigger: string) => reviewRevision(root, eventScenario(trigger), sessionId);
  function linkedReview(row: SupervisorEvent, id: string | null) {
    const linked = id ? review(id) : null;
    if (linked && linked.owner.workspace === row.workspace && linked.owner.sessionId === row.sessionId &&
        linked.owner.branchId === row.branch && linked.subject === row.id && linked.outcomeRevision === row.outcome &&
        linked.evidenceRevision === row.evidenceRevision) return linked;
  }
  function withoutExcerpts(row: SupervisorEvent) {
    const { investigation } = row;
    return { ...row, investigation: investigation && { ...investigation,
      evidence: investigation.evidence?.map(({ id, source, target }) => ({ id, source, target })) } };
  }
  function publicEvent(row: SupervisorEvent, detailed = false) {
    const linked = linkedReview(row, row.reviewId);
    const missed = detailed ? linkedReview(row, row.missedId) : undefined;
    const { settingsRevision: _, effectFeedback, ...visible } = withoutExcerpts(row);
    const delivery = linked?.delivery;
    return { ...visible, decisionId: `${row.id}:gate`, disposition: linked?.decision ?? null,
      reviewId: linked?.id ?? null, missedId: detailed ? missed?.id ?? null : row.missedId,
      delivery: delivery ? { id: delivery.deliveryId, status: delivery.status, receipt: delivery.receipt,
        ...(detailed && { approvedText: delivery.approvedText, attempts: delivery.attempts, approvedAt: linked?.decidedAt }) } : null,
      ...(detailed && { feedback: linked && { timing: linked.timing, advice: linked.advice },
        remedy: linked && { originalText: linked.originalText, verification: linked.verification },
        effect: delivery?.receipt ? { ...(row.progress && { id: `${row.id}:progress`, ...row.progress }),
          behavior: row.progress ? "observed" : effectFeedback?.behavior ?? "unknown",
          verification: row.progress ? "verified" : "unverified", attribution: "unknown", evidence: row.progress,
          operatorFeedback: effectFeedback ?? null } : null }) };
  }
  return {
    async current(record: SupervisorReviewRecord) {
      const row = journal.get(record.owner, record.subject);
      if (!row || row.reviewId !== record.id || !allowed(row.sessionId)) return;
      const stale = { outcomeRevision: row.outcome, evidenceRevision: "event-superseded" };
      const intervention = row.investigation?.decision?.steering?.intervention;
      const enabled = () => setting(row.sessionId, row.trigger) === row.settingsRevision &&
        (!intervention || reviewRevision(root, intervention, row.sessionId) === row.settingsRevision);
      if (!enabled()) return stale;
      const fresh = await (row.trigger === "follow-up" ? recipients.verifyScope(row, row.branch, row.outcomeRevision) : recipients.verifyEvent(row, row.id, row.branch, record.scenario));
      if (!allowed(row.sessionId)) return;
      if (!enabled() || fresh === false) return stale;
      if (fresh) return { outcomeRevision: row.outcome, evidenceRevision: row.evidenceRevision };
    },
    async owner(socket: object, command: Record<string, unknown>) {
      const scope = recipients.eventScope(socket);
      if (command.action === "event-lookup") {
        const row = journal.get(scope, text(command.eventId, "event ID"));
        if (!row) return null;
        return withoutExcerpts(row);
      }
      if (command.action === "event-record") {
        const row = observation(command.observation);
        if (setting(scope.sessionId, row.trigger) !== row.settingsRevision) throw new Error("Supervisor settings changed before observation.");
        const saved = journal.record(scope, row);
        if (!saved) throw new Error("Supervisor event unavailable for this owner.");
        return withoutExcerpts(saved);
      }
      if (command.action === "event-requests") {
        const after = cursor(command.after);
        return { events: setting(scope.sessionId, "repeated-read") && allowed(scope.sessionId) ? journal.requested(scope, after) : [] };
      }
      const row = journal.get(scope, text(command.eventId, "event ID"));
      if (command.action === "event-progress" || command.action === "event-progress-target") {
        if (row?.trigger !== handoffTrigger || !setting(scope.sessionId, row.trigger) || !allowed(scope.sessionId)) return;
        const deliveryId = text(command.deliveryId, "delivery ID");
        const receiptEntryId = text(command.receiptEntryId, "receipt entry ID");
        if (command.action === "event-progress-target") return { outcome: row.outcome, progress: row.progress,
          path: !row.progress ? journal.progressTarget(row, deliveryId, receiptEntryId) : undefined };
        const at = cursor(command.at);
        if (at === undefined) throw new Error("Invalid progress time.");
        return journal.recordProgress(row, deliveryId, receiptEntryId, text(command.path, "progress path"),
          { entryId: text(command.entryId, "progress entry ID"), at });
      }
      if (command.action !== "event-diagnose") throw new Error("Unknown Supervisor event action.");
      if (!row || row.gate.result !== "review" && !row.requested) throw new Error("Supervisor event is unavailable for diagnosis.");
      const diagnosis = text(command.diagnosis, "diagnosis", 500);
      const draft = command.originalText === undefined ? undefined : {
        originalText: text(command.originalText, "draft", 8192), verification: text(command.verification, "verification", 2048),
      };
      if (row.trigger === outcomeRecoveryScenario) throw new Error("Outcome recovery requires a scoped investigation.");
      if (draft && row.trigger === handoffTrigger && (!row.verificationPath || row.gate.result !== "review"))
        throw new Error("The blocker handoff has no supported verification step.");
      const revision = setting(scope.sessionId, row.trigger);
      if (!allowed(row.sessionId) || !revision || revision !== row.settingsRevision && (draft || !row.requested))
        return withoutExcerpts(journal.diagnose(row, "Evidence or settings changed"));
      if (draft && isOwnerReviewScenario(row.trigger)) {
        const { writerId } = recipients.eventBinding(socket);
        const fresh = await recipients.verifyEvent(scope, row.id, row.branch, row.trigger);
        if (fresh === undefined) throw new Error("Supervisor review owner evidence unavailable.");
        if (!fresh || !allowed(row.sessionId) || setting(scope.sessionId, row.trigger) !== revision)
          return withoutExcerpts(journal.diagnose(row, "Evidence or settings changed"));
        const saved = recipients.withScopeWriter(scope, () => journal.diagnose(row, diagnosis, draft), writerId);
        if (!saved) throw new Error("Supervisor recipient writer changed before review publication.");
        return withoutExcerpts(saved);
      }
      return withoutExcerpts(journal.diagnose(row, diagnosis, draft, undefined, isOwnerReviewScenario(row.trigger) && command.repeated === true));
    },
    async console(command: Record<string, unknown>) {
      const filters: SupervisorEventFilters = {};
      if (command.workspace !== undefined) filters.workspace = text(command.workspace, "workspace", 4096);
      if (command.sessionId !== undefined) filters.sessionId = text(command.sessionId, "session ID");
      if (command.op === "pilot-metrics") {
        const from = cursor(command.from), through = cursor(command.through);
        if (!filters.workspace || !filters.sessionId || from === undefined || through === undefined || from > through)
          throw new Error("Select an owner and valid observation window.");
        return journal.pilotMetrics({ workspace: filters.workspace, sessionId: filters.sessionId }, from, through);
      }
      if (command.trigger !== undefined) filters.trigger = text(command.trigger, "trigger type");
      if (command.result !== undefined) filters.result = text(command.result, "gate result");
      let history;
      if (command.subjectId !== undefined || command.eventBranch !== undefined) {
        history = { workspace: text(filters.workspace, "workspace", 4096), sessionId: text(filters.sessionId, "session ID"),
          subjectId: text(command.subjectId, "subject ID"), branch: command.eventBranch === undefined ? undefined : text(command.eventBranch, "branch") };
      }
      if (command.op === "event-history") {
        if (!history) throw new Error("Select a subject for Supervisor history.");
        const page = journal.history(history, cursor(command.cursor));
        return { ...page, events: page.events.map(row => publicEvent(row, history.branch !== undefined)) };
      }
      if (command.op === "events") {
        if (history) throw new Error("Use Supervisor history for a subject selection.");
        const page = journal.page(filters, { before: cursor(command.cursor), after: cursor(command.after) });
        const settings = readSupervisorSettings(root);
        const enabled = settings?.scenarios.some(scenario => typeof scenario === "string" && (filters.trigger ? scenario === eventScenario(filters.trigger) : isEventScenario(scenario))) && (settings.sessionIds === undefined ||
          (filters.sessionId === undefined ? settings.sessionIds.size > 0 : settings.sessionIds.has(filters.sessionId)));
        const covered = filters.workspace && filters.sessionId ? recipients.observing({ workspace: filters.workspace, sessionId: filters.sessionId }) : null;
        const subjectObservation = command.includeSubject === true && filters.workspace && filters.sessionId ? enabled && allowed(filters.sessionId) && covered
          ? await recipients.observeSubject({ workspace: filters.workspace, sessionId: filters.sessionId }) : unknownSupervisorObservation() : undefined;
        return { ...page, events: page.events.map(row => publicEvent(row)), subjectObservation, coverage: !enabled ? "Supervisor observations are off." :
          covered === null ? "Observation coverage depends on the owning Pi connection." : !covered ? "Owning Pi disconnected. Showing saved observations." :
          subjectObservation?.coverage === "unknown" ? "Current subject observation unavailable. Showing saved observations." : "Owning Pi connected." };
      }
      if (!filters.workspace || !filters.sessionId) throw new Error("Select a workspace and session for this event.");
      const id = text(command.eventId, "event ID");
      const row = history ? journal.historyEvent({ ...history, branch: text(history.branch, "branch") }, id) : journal.get(filters, id);
      if (!row) throw new Error("Supervisor event unavailable for this owner.");
      if (command.op === "event-detail") return publicEvent(row, !!history);
      if (command.op === "event-effect") {
        if (!history) throw new Error("Select a subject and branch for effect feedback.");
        const { behavior } = command;
        if (behavior !== "observed" && behavior !== "unchanged" && behavior !== "unknown") throw new Error("Invalid observed behavior.");
        const evidence = command.effectEvidence === undefined ? undefined : text(command.effectEvidence, "effect evidence", 500);
        if (behavior !== "unknown" && !evidence) throw new Error("Describe the observed evidence.");
        const saved = journal.recordEffectFeedback(row, { behavior, evidence, at: Date.now() });
        if (!saved) throw new Error("A recipient receipt is required for effect feedback.");
        return publicEvent(saved, true);
      }
      if (command.op === "event-evidence" || command.op === "event-recovery") {
        if (!history) throw new Error("Select a subject and branch for this reference.");
        if (command.op === "event-recovery") return recovery(row);
        const evidenceId = text(command.evidenceId, "evidence ID");
        const investigation = row.investigation;
        const reference = investigation?.evidence?.find(item => item.id === evidenceId) ?? (evidenceId === "observation" &&
          [...(investigation?.decision?.evidence ?? []), ...(investigation?.decision?.followUp?.evidence ?? [])].includes(evidenceId)
          ? { id: evidenceId, source: "observation", target: row.id, excerpt: row.evidence } : undefined);
        if (!reference || !investigation) throw new Error("Supervisor evidence unavailable for this event.");
        return { ...reference, eventId: row.id, runId: investigation.runId, attemptId: investigation.attemptId,
          scopeRevision: row.outcomeRevision, evidenceRevision: row.evidenceRevision,
          availability: reference.excerpt === undefined ? "unavailable" : "retained",
          ...(reference.excerpt === undefined && { reason: "This reference has no retained excerpt from the original run." }) };
      }
      if (command.op === "event-missed") return publicEvent(journal.reportMissed(row));
      if (command.op !== "event-review") throw new Error("Unknown Supervisor event operation.");
      if (row.trigger === handoffTrigger || row.trigger === outcomeRecoveryScenario || isOwnerReviewScenario(row.trigger)) throw new Error("A new owner observation is required to reconsider this event.");
      if (row.work && row.investigation?.status !== "accepted") return publicEvent(row);
      if (row.investigation) return publicEvent(row.investigation.status === "accepted" && !row.reviewId
        ? journal.publishInvestigationReview(row, row.id) ?? row : row);
      if (!setting(row.sessionId, row.trigger) || !allowed(row.sessionId)) throw new Error("Supervisor observations are off for this session.");
      journal.request(row);
      recipients.notifyEvent(row);
      return publicEvent(journal.get(row, row.id)!);
    },
  };
}
