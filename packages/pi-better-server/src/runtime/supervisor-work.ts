import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { SupervisorEvent, SupervisorEvents, SupervisorInvestigation } from "../../../operation-coordinator/src/supervisor-events.ts";
import type { SupervisorWork, SupervisorWorkClaim } from "../../../operation-coordinator/src/supervisor-work.ts";
// @ts-expect-error Generated canonical coordinator.
import { supervisorLaunchBudget, supervisorWorkBatch } from "./domain/coordinator/src/supervisor-work.mjs";
import { readSupervisorSettings, type SupervisorAdmission } from "./supervisor-admission.ts";
import { canonicalSupervisorSessionFile, investigationLogLinks, investigationPrompt, readInvestigationDecision, type InvestigationSources, type SupervisionRequest } from "./supervisor-investigation.ts";
import type { SupervisorRecipientRuntime } from "./supervisor-recipient.ts";
import { supervisorSubject } from "./supervisor-scope.ts";
import { eventScenario, outcomeRecoveryScenario } from "./supervisor-scenarios.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const catchUpMs = 5_000;
const scenarioFor = (row: SupervisorEvent) => row.followUpScenario ?? eventScenario(row.trigger);
const hasSubject = (row: SupervisorEvent, branch: SessionEntry[], root: string) => {
  const subject = supervisorSubject({ agentDir: root, workspace: row.workspace, sessionId: row.sessionId }, branch);
  if (!subject || subject.id !== row.subjectId || subject.revision !== row.outcomeRevision ||
      !subject.instructionId || !branch.some(entry => entry.id === row.branch)) return;
  if (scenarioFor(row) === outcomeRecoveryScenario ? !subject.outcomeId : subject.goalId || subject.outcomeId) return;
  return subject;
};

export function supervisorWorkRuntime(root: string, queue: SupervisorWork, events: SupervisorEvents, recipients: SupervisorRecipientRuntime,
  admission: SupervisorAdmission, sources: InvestigationSources & { available(): boolean;
    scopes?(): readonly { workspace: string; sessionId: string }[] }) {
  const owner = randomUUID();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  const shutdown = new AbortController();
  const requests = new Map<string, { socket: object; eventId: string; controller: AbortController }>();
  const settingsFor = (row: SupervisorEvent) => {
    const settings = readSupervisorSettings(root);
    if (settings?.revision === row.settingsRevision && settings.scenarios.includes(scenarioFor(row)) &&
        (settings.sessionIds?.has(row.sessionId) ?? true) && sources.allowed(row.sessionId)) return settings;
  };

  async function current(claim: SupervisorWorkClaim) {
    const row = claim.event;
    if (!settingsFor(row)) return;
    if (canonicalSupervisorSessionFile(claim.sessionFile) !== claim.sessionFile) {
      sources.log(`Supervisor work ${claim.id} transcript path could not be verified`);
      return;
    }
    const writerId = recipients.scopeWriter(row);
    if (writerId === undefined) return;
    const scopeOnly = !!claim.parent || row.gate.result !== "review";
    const verified = scopeOnly ? recipients.verifyScope(row, row.branch, row.outcomeRevision) : recipients.verifyEvent(row, row.id, row.branch,
      row.trigger === outcomeRecoveryScenario ? outcomeRecoveryScenario : undefined);
    if (sources.scopes && !verified) return;
    if (verified && await verified !== true) {
      sources.log(`Supervisor work ${claim.id} was not verified by the current recipient`);
      return;
    }
    const branch = await sources.branch(row, claim.sessionFile);
    const subject = branch && hasSubject(row, branch, root);
    if (!branch || !subject) {
      sources.log(`Supervisor work ${claim.id} subject or branch could not be verified`);
      return;
    }
    return { branch, subject, writerId };
  }

  async function execute(claim: SupervisorWorkClaim) {
    const row = claim.event;
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(39_000)]);
    const phase = () => queue.check(claim);
    const assertCurrent = () => {
      signal.throwIfAborted();
      const state = phase();
      if (state !== "current") throw new Error(`Supervisor work claim ${state}`);
      if (!settingsFor(row)) throw new Error("Supervisor work settings or selection changed");
    };
    const settleInvalid = () => {
      if (stopped || !sources.available()) { queue.defer(claim, 0); return true; }
      const state = phase();
      if (state === "lost") return true;
      if (state === "expired") { queue.finish(claim, "expired", "Investigation expired"); return true; }
      if (state === "superseded") { queue.finish(claim, "cancelled", "A newer finding superseded this question"); return true; }
      if (!settingsFor(row)) { queue.finish(claim, "cancelled", "Supervisor settings or session selection changed", runningResult && { ...runningResult, status: "stale" }); return true; }
      return false;
    };
    let release: (() => void) | undefined;
    let runningResult: SupervisorInvestigation | undefined;
    let stopRun: (() => unknown) | undefined;
    let host: Awaited<ReturnType<InvestigationSources["launch"]>> | undefined;
    const renew = setInterval(() => {
      try { queue.renew(claim); } catch (error) { sources.log(`Supervisor work lease renewal failed: ${String(error)}`); }
    }, 2_500);
    renew.unref();
    try {
      const scope = { cwd: row.workspace, sessionId: row.sessionId };
      const scenario = scenarioFor(row);
      const admissionFields = { scenario, scopeRevision: row.outcomeRevision };
      if (settleInvalid()) return;
      const admitted = admission.request(scope, { ...admissionFields, action: "begin" });
      if (!admitted.token) { queue.defer(claim, 500); return; }
      release = () => { admission.request(scope, { ...admissionFields, action: "release", token: admitted.token }); };
      const live = await current(claim);
      if (settleInvalid()) return;
      if (!live) { queue.finish(claim, "cancelled", "Investigation scope changed or is unavailable"); return; }
      assertCurrent();
      const launchedBy = host = await sources.launch();
      const branch = claim.parent ? live.branch.at(-1)!.id : row.branch;
      let attempt = queue.attempt(claim) ?? queue.reserve(claim, branch);
      while (attempt) {
        assertCurrent();
        if (!live.branch.some(entry => entry.id === attempt!.branch)) {
          queue.finish(claim, "cancelled", "The original investigation branch is no longer active"); return;
        }
        const input: SupervisionRequest = { requestId: `work:${claim.id}:${attempt.slot}`,
          subject: { workspace: row.workspace, sessionId: row.sessionId, branchId: attempt.branch, sessionFile: claim.sessionFile, assertCurrent() {
            assertCurrent();
            if (sources.scopes && recipients.scopeWriter(row) !== live.writerId) throw new Error("Supervisor recipient writer was replaced");
          } } };
        let launch = host.reconcileSupervision(input);
        if (launch.state === "absent") {
          if (attempt.launch) throw new Error("The original managed launch evidence is missing");
          const parent = claim.parent && events.get(row, claim.parent);
          const question = parent && parent.investigation?.decision?.followUp;
          const prompt = investigationPrompt(row.sessionId, live.subject.instruction, row, !claim.parent && row.gate.result !== "review",
            question ? { ...question, evidence: parent.investigation?.evidence?.filter(ref => question.evidence.includes(ref.id)) } : undefined, scenario);
          try { await host.launchSupervision({ ...input, prompt, maxMinutes: 0.5, limits: supervisorLaunchBudget }); }
          catch (error) {
            launch = host.reconcileSupervision(input);
            if (launch.state === "absent") throw error;
            sources.log(`Supervisor launch reply failed for ${claim.id}: ${String(error)}`);
          }
          launch = host.reconcileSupervision(input);
        }
        if (launch.state === "pending") { queue.defer(claim, 500); return; }
        if (launch.state === "not_launched") {
          if (queue.reserve(claim, branch, attempt.slot)) { queue.defer(claim, 500); return; }
          break;
        }
        if (launch.state !== "attempt" || launch.sessionFile !== claim.sessionFile) {
          throw new Error("Supervisor launch evidence does not match the original request");
        }
        const { runId, attemptId } = launch;
        stopRun = () => launchedBy.stopSupervision(input, runId);
        const links = investigationLogLinks({ workspace: row.workspace, sessionId: row.sessionId }, attempt.branch, launch.sessionId);
        if (!queue.recordLaunch(claim, attempt.slot, launch, links)) {
          if (settleInvalid()) return;
          throw new Error("Supervisor launch evidence does not match the original request");
        }
        runningResult = { version: 1, runId, attemptId, status: "running", ...links };
        while (["running", "orphaned"].includes(host.readSupervisionStatus(input, runId))) {
          await delay(300, undefined, { signal });
          assertCurrent();
        }
        stopRun = undefined;
        const result = host.readSupervisionResult(input, runId);
        if (result.interrupted && result.status !== "completed") {
          attempt = queue.reserve(claim, branch, attempt.slot);
          continue;
        }
        if (result.status !== "completed" || result.timingStop) throw new Error(`Managed investigation ${result.status}${result.timingStop ? ` (${result.timingStop})` : ""}`);
        const accepted = readInvestigationDecision(result, row);
        if (!accepted) {
          queue.finish(claim, "failed", "Investigation returned an invalid decision or unverified evidence", { ...runningResult, status: "invalid" });
          return;
        }
        const fresh = await current(claim);
        if (settleInvalid()) return;
        if (!fresh?.branch.some(entry => entry.id === attempt!.branch)) {
          queue.finish(claim, "cancelled", "Investigation scope changed", { ...runningResult, status: "stale" }); return;
        }
        const saved = recipients.withScopeWriter(row, () => {
          assertCurrent();
          const intervention = accepted.decision.steering?.intervention;
          return queue.accept(claim, { ...runningResult!, status: "accepted", ...accepted },
            (!!claim.parent || row.gate.result === "review") && !!intervention &&
            (scenario === outcomeRecoveryScenario ? !claim.parent : intervention !== outcomeRecoveryScenario) &&
            settingsFor(row)?.scenarios.includes(intervention) === true);
        }, fresh.writerId);
        if (!saved) { queue.defer(claim, 500); return; }
        try { events.publishInvestigationReview(saved, saved.id); }
        catch (error) { sources.log(`Supervisor review publication failed for ${saved.id}: ${String(error)}`); }
        return;
      }
      if (!settleInvalid()) queue.finish(claim, "cancelled", "Investigation chain budget exhausted");
    } catch (error) {
      if (!settleInvalid()) {
        sources.log(`Supervisor work ${claim.id} failed: ${String(error)}`);
        queue.finish(claim, "failed", "Managed investigation failed", runningResult && { ...runningResult, status: "unavailable" });
      }
    } finally {
      clearInterval(renew);
      if (stopRun && !stopped && queue.isLatestFence(claim)) {
        try { stopRun(); } catch (error) { sources.log(`Supervisor investigation cleanup failed: ${String(error)}`); }
      }
      host?.release?.();
      release?.();
    }
  }

  async function drain() {
    for (let i = 0; i < supervisorWorkBatch && !stopped && sources.available(); i++) {
      const claim = queue.claim(owner, undefined, sources.scopes?.());
      if (!claim) return;
      await execute(claim);
    }
  }

  function wake() {
    if (stopped || running) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      running = drain().catch(error => sources.log(`Supervisor work catch-up failed: ${String(error)}`)).finally(() => {
        running = undefined;
        if (stopped) return;
        let after = catchUpMs;
        try {
          const due = sources.available() ? queue.nextAt(sources.scopes?.()) : undefined;
          if (due !== undefined) after = Math.max(25, Math.min(after, due - Date.now()));
        } catch (error) { sources.log(`Supervisor next due check failed: ${String(error)}`); }
        timer = setTimeout(wake, after);
        timer.unref();
      });
    }, 0);
    timer.unref();
  }

  return {
    start: wake,
    get busy() { return requests.size > 0 || !!running; },
    async stop() { stopped = true; clearTimeout(timer); shutdown.abort(); await running; },
    cancel(socket: object, requestId: string) {
      const request = requests.get(requestId);
      if (request?.socket === socket) {
        request.controller.abort();
        queue.cancel(request.eventId);
      }
    },
    async request(socket: object, requestId: string, row: SupervisorEvent, path: string) {
      if (requests.has(requestId) || requests.size >= 32) return { status: "busy" };
      const controller = new AbortController();
      requests.set(requestId, { socket, eventId: row.id, controller });
      const signal = AbortSignal.any([shutdown.signal, controller.signal, AbortSignal.timeout(39_000)]);
      try {
        const file = canonicalSupervisorSessionFile(path);
        const branch = file && await sources.branch(row, file);
        const subject = branch && hasSubject(row, branch, root);
        if (!file || !subject || !settingsFor(row) || signal.aborted) return { status: "stale" };
        recipients.eventBinding(socket);
        if (!queue.enqueue(row, file, subject.id)) return { status: "unavailable" };
        wake();
        while (!signal.aborted) {
          const saved = events.get(row, row.id);
          if (saved?.work && !["queued", "running"].includes(saved.work.status)) {
            return { status: saved.investigation?.status ?? saved.work.status, investigation: saved.investigation };
          }
          await delay(200, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally { requests.delete(requestId); }
      return { status: "unavailable" };
    },
  };
}
