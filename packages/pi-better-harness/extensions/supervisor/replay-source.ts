import type { SessionManager, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SupervisorEvent, SupervisorEvents } from "../../../operation-coordinator/src/supervisor-events.ts";
import { supervisorSubject, type SupervisorAssignmentRef } from "pi-better-server/src/runtime/supervisor-scope.ts";
import type { DeliveryDriftInput } from "pi-better-server/src/runtime/delivery-drift.ts";
import type { EvidenceRef, Json, NativeReconstruction, NativeSource, ReconstructionRequest } from "../../lib/experiments.mjs";

type Reader = Pick<SessionManager, "getSessionId" | "getCwd" | "getEntry">;
type DecisionCapture = {
  eventId: string;
  source: NativeSource;
  /** Exact pre-answer inputs; the authorized reader verifies this on the linked investigation log. */
  input: Json;
};
type RecordedRead = { name: string; arguments: Json; content: Json; evidence: EvidenceRef };
type Delivery = Omit<DeliveryDriftInput, "asOfMs" | "notifiedKeys"> & { entryId: string; at: number };

export type SupervisorReplaySource = {
  /** Resolve only an authorized selection. No path or journal authority comes from the experiment spec. */
  open(request: ReconstructionRequest, signal: AbortSignal): Promise<{
    agentDir: string;
    workspace: string;
    target: Reader;
    assignment?: SupervisorAssignmentRef;
    journal: Pick<SupervisorEvents, "history">;
    /** Whether this is complete coverage for the requested scope and level. */
    coverage: "observed" | "unknown";
    readAvailable?: boolean;
    /** Retained, owner-bound snapshots from the existing delivery observation source. */
    delivery?: readonly Delivery[];
    /** Authorized and lineage-verified recorded tool exchanges. */
    reads?: readonly RecordedRead[];
    /** Exact captured classifier or diagnostic request, if retained. */
    decision?: DecisionCapture & { log: Reader };
  } | undefined>;
};

type Event = Pick<SupervisorEvent, "id" | "at" | "trigger" | "evidence" | "timing" | "outcomeRevision" | "settingsRevision"> & { entryId: string };
export type SupervisorReplayInput = {
  workspace: string;
  coverage: "observed" | "unknown";
  readAvailable: boolean;
  entries: SessionEntry[];
  start: string;
  events: Event[];
  subjects: Record<string, { id: string; revision: string; outcomeId?: string; instruction: string; assigned: boolean }>;
  delivery: Delivery[];
  reads: RecordedRead[];
  decision?: DecisionCapture;
};

const maxEntries = 8192;
const maxEvents = 1024;

function ancestry(reader: Reader, source: NativeSource) {
  const entries: SessionEntry[] = [];
  const seen = new Set<string>();
  let id: string | null = source.branchId;
  let selected = false;
  while (id !== null) {
    const entry: SessionEntry | undefined = reader.getEntry(id);
    if (!entry || entry.id !== id || seen.has(id) || seen.size >= maxEntries) return;
    seen.add(id);
    selected ||= id === source.entryId;
    if (selected) entries.push(entry);
    id = entry.parentId;
  }
  if (!selected) return;
  entries.reverse();
  let at = -Infinity;
  for (const entry of entries) {
    const next = Date.parse(entry.timestamp);
    if (!Number.isFinite(next) || next < at || next > Date.parse(source.cutoff)) return;
    at = next;
  }
  return entries;
}

export function supervisorReplayReconstruction(scope: string, sourceReader: SupervisorReplaySource) {
  return {
    version: "supervisor-native-journal-v1",
    async resolve(request: ReconstructionRequest, signal: AbortSignal): Promise<NativeReconstruction> {
      const { source, target, level } = request;
      const incomplete = (gap: string): NativeReconstruction => ({ source, fidelity: "incomplete", evidence: [], gaps: [gap] });
      if (target !== "supervisor" || source.scope !== scope) return incomplete("Supervisor source is outside the authorized experiment scope");
      const opened = await sourceReader.open(request, signal);
      signal.throwIfAborted();
      if (!opened || opened.target.getSessionId() !== source.sessionId || opened.target.getCwd() !== opened.workspace)
        return incomplete("Authorized Supervisor target log is unavailable");
      const entries = ancestry(opened.target, source);
      if (!entries) return incomplete("Selected entry lacks a complete at-time native branch");
      const cutoff = Date.parse(source.cutoff);
      const owner = { agentDir: opened.agentDir, workspace: opened.workspace, sessionId: source.sessionId };
      const subject = supervisorSubject(owner, entries, opened.assignment);
      if (!subject) return incomplete("Selected branch has no identifiable Supervisor subject");
      const start = entries.findIndex(entry => entry.id === subject.branchAnchor);
      if (start < 0) return incomplete("Supervisor task start is unavailable");
      const window = entries.slice(start);
      const entryIndex = new Map(window.map((entry, index) => [entry.id, index + start]));
      const atEntry = (id: string, at: number) => {
        const index = entryIndex.get(id);
        return index !== undefined && Number.isSafeInteger(at) && at >= Date.parse(entries[index]!.timestamp) && at <= cutoff;
      };
      const ref = (kind: string, id: string, entryId: string, at: number): EvidenceRef => ({ kind, id,
        source: { ...source, entryId, cutoff: new Date(at).toISOString() } });
      const events: Event[] = [];
      let linked: SupervisorEvent["investigation"];
      const historical = [];
      const evidence = [ref("supervisor-target", source.entryId, source.entryId, Date.parse(entries.at(-1)!.timestamp))];
      let before: number | undefined;
      for (let scanned = 0;;) {
        signal.throwIfAborted();
        const page = opened.journal.history({ workspace: owner.workspace, sessionId: owner.sessionId, subjectId: subject.id }, before);
        scanned += page.events.length;
        if (scanned > maxEvents) return incomplete("Scoped Supervisor journal exceeds the replay limit");
        for (const row of page.events) {
          const entryId = row.targetLog.entryId;
          if (row.workspace !== owner.workspace || row.sessionId !== owner.sessionId || row.subjectId !== subject.id ||
              !atEntry(entryId, row.at) || !atEntry(row.branch, row.at) || entryIndex.get(row.branch)! > entryIndex.get(entryId)!) continue;
          if (level !== "session" && entryId !== source.entryId) continue;
          events.push({ id: row.id, trigger: row.trigger, at: row.at, entryId, evidence: row.evidence, timing: row.timing,
            outcomeRevision: row.outcomeRevision, settingsRevision: row.settingsRevision });
          if (row.id === opened.decision?.eventId) linked = row.investigation;
          evidence.push(ref("supervisor-event", row.id, entryId, row.at));
          historical.push({ eventId: row.id, at: row.at, trigger: row.trigger, gate: JSON.parse(JSON.stringify(row.gate)) });
        }
        if (page.nextCursor === undefined) break;
        if (before !== undefined && page.nextCursor >= before || !page.events.length) return incomplete("Invalid Supervisor journal cursor");
        before = page.nextCursor;
      }
      let decision: DecisionCapture | undefined;
      if (level === "request") {
        const capture = opened.decision;
        // The capture must point back to a selected, linked investigation, not a second target session.
        const event = capture && events.find(event => event.id === capture.eventId);
        const captureAt = Date.parse(capture?.source.cutoff ?? "");
        if (!capture || !event || !linked?.investigationLog || !linked.targetLog ||
            linked.targetLog.entryId !== source.entryId || linked.targetLog.workspace !== owner.workspace || linked.targetLog.sessionId !== owner.sessionId ||
            linked.investigationLog.workspace !== owner.workspace || linked.investigationLog.sessionId !== capture.source.sessionId ||
            capture.log.getSessionId() !== capture.source.sessionId || capture.log.getCwd() !== owner.workspace || !ancestry(capture.log, capture.source) ||
            capture.source.scope !== scope || captureAt < event.at || captureAt > cutoff || !Number.isFinite(captureAt))
          return incomplete("No exact scoped model request is retained at this observation");
        const { log: _, ...modelRequest } = capture;
        decision = modelRequest;
        evidence.push({ kind: "supervisor-request", id: decision.source.entryId, source: decision.source });
      }
      const subjects: SupervisorReplayInput["subjects"] = Object.create(null);
      let current: ReturnType<typeof supervisorSubject>;
      for (let index = start; index < entries.length; index++) {
        const entry = entries[index]!;
        const boundary = entry.type === "message" && entry.message.role === "user" || entry.type === "branch_summary" ||
          (entry as { type: string }).type === "context_edit" || entry.type === "custom" &&
          ["pi-better-harness:outcome", "pi-better-goal", "pi-codex-goal"].includes(entry.customType);
        if (index === start || boundary) current = supervisorSubject(owner, entries.slice(0, index + 1), opened.assignment);
        if (current?.id === subject.id) subjects[entry.id] = { id: current.id, revision: current.revision, outcomeId: current.outcomeId,
          instruction: current.instruction, assigned: !!current.assignmentId };
      }
      const delivery = (opened.delivery ?? []).filter(item => atEntry(item.entryId, item.at) &&
        item.binding.owner.workspace === owner.workspace && item.binding.owner.sessionId === owner.sessionId &&
        item.binding.owner.branch !== undefined && atEntry(item.binding.owner.branch, item.at) &&
        [subjects[item.entryId]?.revision, subjects[item.entryId]?.outcomeId].includes(item.binding.outcome.revision)).map(item => ({ ...item,
        queue: item.queue.filter(observation => observation.observedAtMs <= item.at),
        progress: item.progress.filter(observation => observation.observedAtMs <= item.at),
      }));
      const reads = (opened.reads ?? []).filter(({ evidence: item }) => item.source.scope === scope &&
        item.source.sessionId === source.sessionId && item.source.branchId === source.branchId && atEntry(item.source.entryId, Date.parse(item.source.cutoff)));
      historical.sort((a, b) => a.at - b.at || a.eventId.localeCompare(b.eventId));
      const input: SupervisorReplayInput = { workspace: owner.workspace, coverage: opened.coverage, readAvailable: opened.readAvailable === true,
        start: subject.branchAnchor, entries: decision ? [] : entries, subjects: decision ? {} : subjects, events: decision ? [] : events,
        delivery: decision ? [] : delivery, reads: decision ? [] : reads,
        ...(level === "request" && decision ? { decision } : {}) };
      // Native entries and retained payloads are wire data. Strip optional undefined fields from SDK values.
      return { source, fidelity: level === "request" ? "exact" : "reconstructed", input: JSON.parse(JSON.stringify(input)), evidence,
        gaps: opened.coverage === "observed" ? [] : ["Historical Supervisor observation coverage is unknown"],
        ...(historical.length ? { historical: { output: { mode: "historical", timeline: historical },
          evidence: evidence.filter(item => item.kind === "supervisor-event") } } : {}) };
    },
  };
}
