import type { SupervisorEvents, SupervisorEventFilters, SupervisorObservation } from "../../../operation-coordinator/src/supervisor-events.ts";
import type { SupervisorReviewRecord } from "../../../operation-coordinator/src/supervisor-reviews.ts";
import { readSupervisorSettings, reviewOwnerRevision, reviewRevision, stallObservationSettings } from "./supervisor-admission.ts";
import type { SupervisorRecipientRuntime } from "./supervisor-recipient.ts";

const scenario = "stall-diagnosis";
const triggers = ["healthy-wait", "repeated-read", "commit-change", "tool-outcome", "no-progress"];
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
  return { id: text(row.id, "event ID"), trigger, at: row.at, branch: text(row.branch, "branch"),
    outcome: text(row.outcome, "Outcome"), outcomeRevision: text(row.outcomeRevision, "Outcome revision"),
    evidenceRevision: text(row.evidenceRevision, "evidence revision"), settingsRevision: text(row.settingsRevision, "settings revision"),
    evidence: text(row.evidence, "evidence", 1024), timing: text(row.timing, "timing", 500),
    gate: { source: text(gate.source, "gate source", 200), result: gate.result, reason: text(gate.reason, "gate rationale", 500),
      mode: gate.mode, failure: gate.failure === undefined ? undefined : text(gate.failure, "classifier failure", 200),
      circuit: circuit?.state === "open" ? { state: "open", until: circuit.until } : circuit && { state: "closed" } } };
}

export function supervisorEventRuntime(root: string, journal: SupervisorEvents, recipients: SupervisorRecipientRuntime,
    review: (id: string) => SupervisorReviewRecord | null, allowed: (id: string) => boolean) {
  const setting = (sessionId: string) => reviewRevision(root, scenario, sessionId);
  function publicEvent(row: NonNullable<ReturnType<SupervisorEvents["get"]>>) {
    const linked = row.reviewId ? review(row.reviewId) : null;
    const { settingsRevision: _, ...visible } = row;
    return { ...visible, decisionId: `${row.id}:gate`, disposition: linked?.decision ?? null,
      delivery: linked?.delivery ? { id: linked.delivery.deliveryId, status: linked.delivery.status, receipt: linked.delivery.receipt } : null };
  }
  return {
    async current(record: SupervisorReviewRecord) {
      const row = journal.get(record.owner, record.subject);
      if (!row || row.reviewId !== record.id || !allowed(row.sessionId)) return;
      const stale = { outcomeRevision: row.outcome, evidenceRevision: "stall-superseded" };
      if (setting(row.sessionId) !== row.settingsRevision) return stale;
      const fresh = await recipients.verifyEvent(row, row.id);
      if (!allowed(row.sessionId)) return;
      if (setting(row.sessionId) !== row.settingsRevision || fresh === false) return stale;
      if (fresh) return { outcomeRevision: row.outcome, evidenceRevision: row.evidenceRevision };
    },
    owner(socket: object, command: Record<string, unknown>) {
      const scope = recipients.eventScope(socket);
      if (command.action === "event-lookup") return journal.get(scope, text(command.eventId, "event ID")) ?? null;
      if (command.action === "event-record") {
        const row = observation(command.observation);
        const settings = stallObservationSettings(root, scope.sessionId);
        if (settings?.revision !== row.settingsRevision) throw new Error("Supervisor settings changed before observation.");
        if (!settings.enabled && row.gate.result === "review") {
          row.gate = { source: "Policy", result: "suppressed", reason: "Supervisor mode is disabled." };
        }
        const saved = journal.record(scope, row);
        if (!saved) throw new Error("Supervisor event unavailable for this owner.");
        return saved;
      }
      if (command.action === "event-requests") {
        const after = cursor(command.after);
        return { events: setting(scope.sessionId) && allowed(scope.sessionId) ? journal.requested(scope, after) : [] };
      }
      if (command.action !== "event-diagnose") throw new Error("Unknown Supervisor event action.");
      const row = journal.get(scope, text(command.eventId, "event ID"));
      if (!row || row.gate.result !== "review" && !row.requested) throw new Error("Supervisor event is unavailable for diagnosis.");
      const settings = readSupervisorSettings(root);
      // An in-flight result arriving after Supervisor was disabled cannot change the event.
      if (!settings) return row;
      const diagnosis = text(command.diagnosis, "diagnosis", 500);
      const draft = command.originalText === undefined ? undefined : {
        originalText: text(command.originalText, "draft", 8192), verification: text(command.verification, "verification", 2048),
      };
      const revision = reviewOwnerRevision(settings, scenario, scope.sessionId);
      if (!allowed(row.sessionId) || !revision || revision !== row.settingsRevision && (draft || !row.requested))
        return journal.diagnose(row, "Evidence or settings changed");
      return journal.diagnose(row, diagnosis, draft);
    },
    console(command: Record<string, unknown>) {
      const filters: SupervisorEventFilters = {};
      if (command.workspace !== undefined) filters.workspace = text(command.workspace, "workspace", 4096);
      if (command.sessionId !== undefined) filters.sessionId = text(command.sessionId, "session ID");
      if (command.trigger !== undefined) filters.trigger = text(command.trigger, "trigger type");
      if (command.result !== undefined) filters.result = text(command.result, "gate result");
      if (command.op === "events") {
        const page = journal.page(filters, { before: cursor(command.cursor), after: cursor(command.after) });
        const collecting = stallObservationSettings(root, filters.sessionId) !== undefined;
        const covered = filters.workspace && filters.sessionId ? recipients.observing({ workspace: filters.workspace, sessionId: filters.sessionId }) : null;
        return { ...page, events: page.events.map(publicEvent), coverage: !collecting ? "Supervisor observations are off." :
          covered === null ? "Observation coverage depends on the owning Pi connection." : covered ? "Owning Pi connected." : "Owning Pi disconnected. Showing saved observations." };
      }
      if (!filters.workspace || !filters.sessionId) throw new Error("Select a workspace and session for this event.");
      const row = journal.get(filters, text(command.eventId, "event ID"));
      if (!row) throw new Error("Supervisor event unavailable for this owner.");
      if (command.op === "event-detail") return publicEvent(row);
      if (command.op === "event-missed") return publicEvent(journal.reportMissed(row));
      if (command.op !== "event-review") throw new Error("Unknown Supervisor event operation.");
      if (!setting(row.sessionId) || !allowed(row.sessionId)) throw new Error("Supervisor diagnosis is off for this session.");
      journal.request(row);
      recipients.notifyEvent(row);
      return publicEvent(journal.get(row, row.id)!);
    },
  };
}
